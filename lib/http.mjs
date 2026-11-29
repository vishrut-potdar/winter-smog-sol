import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BODY_BYTES = 16384;

const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript'
};

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const CSP_POLICY =
  "default-src 'self'; script-src 'self' https://unpkg.com; style-src 'self' https://fonts.googleapis.com https://unpkg.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://server.arcgisonline.com https://*.basemaps.cartocdn.com https://unpkg.com; connect-src 'self' https://air-quality-api.open-meteo.com https://geocoding-api.open-meteo.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";

/** HTTP error carrying an explicit status code for route error handling. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Recursively loads `.html`, `.css`, and `.js` assets from `publicDir` with
 * SHA-256 ETags, rejecting symlinks and path traversal outside the root.
 * @param {string | URL} [publicDir]
 * @returns {Map<string, [Buffer, string, string]>}
 */
export function loadAssets(publicDir = new URL('../public', import.meta.url)) {
  const map = new Map();
  const rawRoot = publicDir instanceof URL ? fileURLToPath(publicDir) : resolve(publicDir);

  let rootReal;
  try {
    const rootStat = lstatSync(rawRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return map;
    rootReal = realpathSync(rawRoot);
  } catch {
    // On serverless deployments, static files may be served directly by CDN
    return map;
  }

  function walk(dirPath, relPrefix) {
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      // Skip unreadable asset directories without crashing startup
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.includes('..') || entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = join(dirPath, entry.name);
      let realPath;
      try {
        realPath = realpathSync(fullPath);
      } catch {
        // Ignore dangling entries during directory traversal
        continue;
      }
      if (!realPath.startsWith(rootReal + sep)) continue;

      if (entry.isDirectory()) {
        walk(fullPath, relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
        continue;
      }
      if (!entry.isFile()) continue;

      const mime = MIME_TYPES[extname(entry.name).toLowerCase()];
      if (!mime) continue;

      const content = readFileSync(realPath);
      const etag = '"' + createHash('sha256').update(content).digest('base64url').slice(0, 16) + '"';
      const route = '/' + (relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
      map.set(route, [content, mime, etag]);
      if (route === '/index.html') {
        map.set('/', [content, mime, etag]);
      }
    }
  }

  walk(rootReal, '');
  return map;
}

/**
 * Checks whether the incoming request arrived over HTTPS or an HTTPS proxy.
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isHttpsRequest(req) {
  if (req.socket?.encrypted === true) return true;
  const proto = req.headers?.['x-forwarded-proto'];
  if (typeof proto !== 'string') return false;
  return proto.split(',')[0].trim().toLowerCase() === 'https';
}

/**
 * Sets strict browser security headers on the HTTP response.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
export function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Origin-Agent-Cluster', '?1');
  res.setHeader('Content-Security-Policy', CSP_POLICY);
  if (isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

/**
 * Detects cross-site API requests via Sec-Fetch-Site or cross-origin Origin on mutations.
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isCrossSiteMutation(req) {
  if (req.headers?.['sec-fetch-site'] === 'cross-site') {
    return true;
  }
  if (!MUTATION_METHODS.has(req.method)) {
    return false;
  }
  const origin = req.headers?.origin;
  if (typeof origin !== 'string' || !origin) {
    return false;
  }
  try {
    const originUrl = new URL(origin);
    const host = req.headers?.host;
    return !host || originUrl.host !== host;
  } catch {
    // Opaque or malformed Origin header cannot match the current host
    return true;
  }
}

/**
 * Reads and parses a JSON request body capped at 16 KB.
 * @param {import('node:http').IncomingMessage & { body?: unknown }} req
 * @returns {Promise<Record<string, any>>}
 */
export async function readInput(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body) > MAX_BODY_BYTES) {
        throw new HttpError(413, 'Request payload is too large.');
      }
      return req.body ? JSON.parse(req.body) : {};
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > MAX_BODY_BYTES) {
        throw new HttpError(413, 'Request payload is too large.');
      }
      return req.body.length ? JSON.parse(req.body.toString('utf8')) : {};
    }
    if (typeof req.body === 'object' && req.body !== null) {
      if (Buffer.byteLength(JSON.stringify(req.body)) > MAX_BODY_BYTES) {
        throw new HttpError(413, 'Request payload is too large.');
      }
      return req.body;
    }
  }

  let size = 0;
  const buffers = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request payload is too large.');
    }
    buffers.push(chunk);
  }
  if (!buffers.length) return {};
  return JSON.parse(Buffer.concat(buffers).toString('utf8'));
}

/**
 * Extracts the client IP address from X-Forwarded-For or socket metadata.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string}
 */
export function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'local';
}

/**
 * Creates a sliding-window in-memory rate limiter keyed by session/IP tokens.
 * @param {{ max?: number, windowMs?: number }} [options]
 */
export function createRateLimiter({ max = 12, windowMs = 60000 } = {}) {
  const buckets = new Map();

  function prune(list, cutoff) {
    let i = 0;
    while (i < list.length && list[i] <= cutoff) i++;
    if (i > 0) list.splice(0, i);
  }

  return {
    check(keys) {
      const now = Date.now();
      const cutoff = now - windowMs;
      const resetEpoch = Math.ceil((now + windowMs) / 1000);

      if (buckets.size > 500) {
        for (const [k, list] of buckets.entries()) {
          prune(list, cutoff);
          if (list.length === 0) buckets.delete(k);
        }
      }

      let maxCount = 0;
      let oldestInFull = now;
      const lists = [];
      for (const key of keys) {
        let list = buckets.get(key);
        if (!list) {
          list = [];
          buckets.set(key, list);
        } else {
          prune(list, cutoff);
        }
        lists.push(list);
        if (list.length >= max && list[0] < oldestInFull) {
          oldestInFull = list[0];
        }
        if (list.length > maxCount) maxCount = list.length;
      }

      if (maxCount >= max) {
        const retryAfterSeconds = Math.max(1, Math.ceil((oldestInFull + windowMs - now) / 1000));
        return {
          allowed: false,
          limit: max,
          remaining: 0,
          retryAfterSeconds,
          resetEpoch: Math.ceil((oldestInFull + windowMs) / 1000)
        };
      }

      for (const list of lists) list.push(now);
      const remaining = Math.max(0, max - (maxCount + 1));
      return {
        allowed: true,
        limit: max,
        remaining,
        retryAfterSeconds: 0,
        resetEpoch
      };
    }
  };
}

/**
 * Writes a JSON response with no-store caching.
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} data
 */
export function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

/**
 * Serves a preloaded static asset with ETag 304 validation if matched.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {Map<string, [Buffer, string, string]>} assets
 * @param {string} path
 * @returns {boolean} True when the asset existed and the response was sent.
 */
export function serveAsset(req, res, assets, path) {
  if (req.method !== 'GET' || !assets.has(path)) return false;
  const [file, type, etag] = assets.get(path);
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    res.end();
    return true;
  }
  res.writeHead(200, {
    'Content-Type': type + '; charset=utf-8',
    'Cache-Control': 'no-cache',
    ETag: etag
  });
  res.end(file);
  return true;
}

/**
 * Applies rate-limit headers and returns the check result.
 * @param {import('node:http').ServerResponse} res
 * @param {ReturnType<typeof createRateLimiter>} limiter
 * @param {string[]} keys
 */
export function checkRateLimit(res, limiter, keys) {
  const rate = limiter.check(keys);
  res.setHeader('X-RateLimit-Limit', String(rate.limit));
  res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
  res.setHeader('X-RateLimit-Reset', String(rate.resetEpoch));
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSeconds));
  }
  return rate;
}

/**
 * Sends a standard HTTP 429 JSON error response when a rate limit is exceeded.
 * @param {import('node:http').ServerResponse} res
 * @param {{ limit: number, retryAfterSeconds: number }} rate
 * @param {string} message
 */
export function sendRateLimitError(res, rate, message) {
  return sendJson(res, 429, {
    error: message,
    retryAfterSeconds: rate.retryAfterSeconds,
    limit: rate.limit,
    remaining: 0
  });
}
