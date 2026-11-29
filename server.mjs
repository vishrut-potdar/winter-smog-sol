import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AQI_BANDS, CITIES, CITY_ALIASES, COMMUNITY_TEMPLATES, DEFAULT_PROFILE,
  MODES, SDGS, SMOG_SCIENCE, SOURCES, VULNERABLE_GROUPS
} from './lib/data.mjs';
import { buildCommuteMatrix, estimateTrip } from './lib/calculator.mjs';
import { analyzeForecast, buildDailyPlan, buildDemoForecast, buildIndoorPlan, resolveReading } from './lib/engine.mjs';
import { createStore } from './lib/store.mjs';
import {
  HttpError, applySecurityHeaders, checkRateLimit, createRateLimiter, getClientIp,
  isCrossSiteMutation, isHttpsRequest, loadAssets, readInput, sendJson, sendRateLimitError, serveAsset
} from './lib/http.mjs';
import { answerQuestion } from './lib/ai.mjs';
import { fetchForecast, normalizeProfile, searchCities, validateProfile } from './lib/forecast.mjs';

const ASSETS = loadAssets(new URL('./public', import.meta.url));
const COOKIE_NAME = 'saans_session';
const VALID_COMMUNITY_IDS = new Set(Object.values(COMMUNITY_TEMPLATES).flatMap(g => g.actions.map(a => a.id)));
const META_PAYLOAD = {
  cities: CITIES, aliases: CITY_ALIASES, modes: MODES, aqiBands: AQI_BANDS,
  vulnerableGroups: VULNERABLE_GROUPS, communityTemplates: COMMUNITY_TEMPLATES,
  sources: SOURCES, sdgs: SDGS, smogScience: SMOG_SCIENCE
};

/** Builds shared handler options from environment variables. */
function envHandlerOptions(database) {
  return {
    database,
    live: process.env.LIVE_FORECAST === '1',
    geminiApiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-flash-latest',
    apiKey: process.env.OPENAI_API_KEY || '',
    model: process.env.OPENAI_MODEL || 'gpt-4.1-mini'
  };
}

/** Resolves or initializes the persistent session row and Set-Cookie headers. */
function resolveSession(req, res, store, method) {
  let sessionId = req.headers.cookie?.match(/(?:^|;\s*)saans_session=([0-9a-f-]{36})(?:;|$)/)?.[1];
  let row = sessionId && store.getProfile(sessionId);
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  const cookiesToSet = [];

  let cookieProfile = null;
  if (process.env.VERCEL === '1') {
    const encoded = req.headers.cookie?.match(/(?:^|;\s*)saans_profile=([^;]+)/)?.[1];
    if (encoded) {
      try { cookieProfile = validateProfile(JSON.parse(decodeURIComponent(encoded))); } catch { /* Ignore invalid profile cookie */ }
    }
  }

  if (!row) {
    sessionId = randomUUID();
    const defaultSettings = JSON.stringify(cookieProfile || DEFAULT_PROFILE);
    store.insertProfile(sessionId, defaultSettings, '{}', '[]');
    row = { settings: defaultSettings, checklist: '{}', pledges: '[]' };
    cookiesToSet.push(`${COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secureFlag}`);
    res.setHeader('Set-Cookie', cookiesToSet);
  } else if (cookieProfile && method !== 'PUT') {
    const serialized = JSON.stringify(cookieProfile);
    if (row.settings !== serialized) {
      store.updateSettings(serialized, sessionId);
      row = { ...row, settings: serialized };
    }
  }
  return { sessionId, row, secureFlag, cookiesToSet };
}

/**
 * Creates the core Node HTTP request handler for Saans v2 static assets and API routes.
 * @param {object} [options]
 */
export function createHandler({
  database = ':memory:', forceMemory = false, live = false,
  geminiApiKey = '', geminiModel = 'gemini-flash-latest', apiKey = '', model = 'gpt-4.1-mini',
  aiRateLimitMax = Number(process.env.AI_RATE_LIMIT_MAX || 12),
  aiRateLimitWindowMs = Number(process.env.AI_RATE_LIMIT_WINDOW_MS || 60000),
  apiRateLimitMax = Number(process.env.API_RATE_LIMIT_MAX || 60),
  apiRateLimitWindowMs = Number(process.env.API_RATE_LIMIT_WINDOW_MS || 60000)
} = {}) {
  const store = createStore(database, { forceMemory });
  const askLimiter = createRateLimiter({ max: Math.max(1, aiRateLimitMax), windowMs: Math.max(1000, aiRateLimitWindowMs) });
  const apiLimiter = createRateLimiter({ max: Math.max(1, apiRateLimitMax), windowMs: Math.max(1000, apiRateLimitWindowMs) });

  function getSessionTrips(sessionId) {
    const agg = store.tripStatsAgg(sessionId);
    const count = Number(agg?.count) || 0;
    const totalAvoidedKg = Number(agg?.totalAvoidedKg) || 0;
    return {
      trips: store.listTrips(sessionId).map(r => ({ id: r.id, created: r.created, ...JSON.parse(r.details) })),
      stats: {
        count, totalAvoidedKg, totalKm: Number(agg?.totalKm) || 0,
        monthlyProjectedKg: (count > 0 ? totalAvoidedKg / count : 0) * 22,
        treesEquivalent: Math.max(0, Math.round(totalAvoidedKg / 0.06))
      }
    };
  }

  function hydrateSession(sessionId, row) {
    const profile = normalizeProfile(JSON.parse(row.settings));
    const reading = resolveReading(profile);
    const forecast = analyzeForecast(buildDemoForecast(profile.city, profile.customCity), reading, profile);
    const { trips, stats: tripStats } = getSessionTrips(sessionId);
    return {
      profile, reading, forecast,
      plan: buildDailyPlan(profile, reading, forecast),
      indoor: buildIndoorPlan(profile, reading),
      commuteMatrix: buildCommuteMatrix(profile, reading.value),
      checklist: JSON.parse(row.checklist || '{}'),
      pledges: JSON.parse(row.pledges || '[]'),
      trips, tripStats,
      aiAvailable: Boolean(geminiApiKey || apiKey),
      aiProvider: geminiApiKey ? 'gemini' : apiKey ? 'openai' : 'none',
      geminiModel, liveForecastDefault: Boolean(live)
    };
  }

  const handler = async (req, res) => {
    applySecurityHeaders(req, res);
    const url = new URL(req.url || '/', 'http://localhost');
    let path = url.pathname;
    if ((path === '/api/index.mjs' || path === '/api/index') && url.searchParams.has('__path')) {
      path = '/api/' + url.searchParams.get('__path').replace(/^\/+/, '');
    }
    const method = req.method;

    if (serveAsset(req, res, ASSETS, path)) return;
    if (!path.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found.' });
    if (isCrossSiteMutation(req)) return sendJson(res, 403, { error: 'Cross-site request blocked.' });
    if (method === 'GET' && path === '/api/meta') return sendJson(res, 200, META_PAYLOAD);

    if (method === 'GET' && path === '/api/geocode') {
      const rate = checkRateLimit(res, apiLimiter, [`ip:${getClientIp(req)}`]);
      if (!rate.allowed) return sendRateLimitError(res, rate, `Rate limit exceeded. Try again in ${rate.retryAfterSeconds}s.`);
      const q = (url.searchParams.get('q') || '').trim();
      if (q.length > 120) return sendJson(res, 400, { error: 'Search query too long (max 120 characters).' });
      return sendJson(res, 200, { results: await searchCities(q) });
    }

    const session = resolveSession(req, res, store, method);
    const { sessionId, secureFlag, cookiesToSet } = session;
    let { row } = session;
    const currentProfile = normalizeProfile(JSON.parse(row.settings));
    const currentReading = resolveReading(currentProfile);

    try {
      if (method === 'GET' && path === '/api/profile') return sendJson(res, 200, hydrateSession(sessionId, row));

      if (method === 'PUT' && path === '/api/profile') {
        const serialized = JSON.stringify(validateProfile(await readInput(req)));
        store.updateSettings(serialized, sessionId);
        row = { ...row, settings: serialized };
        if (process.env.VERCEL === '1') {
          cookiesToSet.push(`saans_profile=${encodeURIComponent(serialized)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secureFlag}`);
          res.setHeader('Set-Cookie', cookiesToSet);
        }
        return sendJson(res, 200, hydrateSession(sessionId, row));
      }

      if (method === 'GET' && path === '/api/forecast') {
        const city = (url.searchParams.get('city') || currentProfile.city).trim();
        if (city.length > 80) return sendJson(res, 400, { error: 'City parameter too long.' });
        if (!Object.hasOwn(CITIES, city) && currentProfile.customCity?.name !== city) return sendJson(res, 400, { error: 'Unsupported city.' });
        const force = url.searchParams.get('force') === '1';
        if (force) {
          const rate = checkRateLimit(res, apiLimiter, [`session:${sessionId}`, `ip:${getClientIp(req)}`]);
          if (!rate.allowed) return sendRateLimitError(res, rate, `Rate limit exceeded. Try again in ${rate.retryAfterSeconds}s.`);
        }
        const liveParam = url.searchParams.get('live');
        const useLive = liveParam === null ? Boolean(live) : liveParam === '1';
        const cityReading = city === currentProfile.city ? currentReading : resolveReading({ ...currentProfile, city, customCity: null, aqi: null, time: '' });
        return sendJson(res, 200, await fetchForecast(city, useLive, cityReading, currentProfile, force));
      }

      if (method === 'POST' && path === '/api/impact') {
        const { from, to, km, occupants } = await readInput(req);
        const result = estimateTrip({ from, to, km, occupants, aqi: currentReading.value, sensitive: currentProfile.sensitive });
        return sendJson(res, 200, { ...result, matrix: buildCommuteMatrix(currentProfile, currentReading.value, km, occupants) });
      }

      if (method === 'GET' && path === '/api/trips') return sendJson(res, 200, getSessionTrips(sessionId));

      if (method === 'POST' && path === '/api/trips') {
        const { from, to, km, occupants } = await readInput(req);
        const estimated = estimateTrip({ from, to, km, occupants, aqi: currentReading.value, sensitive: currentProfile.sensitive });
        const details = { ...estimated, city: currentProfile.city, aqi: currentReading.value };
        const created = new Date().toISOString();
        const info = store.addTrip(sessionId, created, JSON.stringify(details));
        return sendJson(res, 201, { trip: { id: Number(info.lastInsertRowid), created, ...details }, stats: getSessionTrips(sessionId).stats });
      }

      if (method === 'DELETE' && path.startsWith('/api/trips/')) {
        const idRaw = path.slice('/api/trips/'.length);
        if (!/^\d+$/.test(idRaw)) return sendJson(res, 400, { error: 'Invalid trip ID.' });
        const info = store.deleteTripById(Number(idRaw), sessionId);
        if (info.changes === 0) return sendJson(res, 404, { error: 'Trip not found.' });
        return sendJson(res, 200, { deleted: true, stats: getSessionTrips(sessionId).stats });
      }

      if (method === 'DELETE' && path === '/api/trips') {
        store.clearTrips(sessionId);
        return sendJson(res, 200, { cleared: true, stats: getSessionTrips(sessionId).stats });
      }

      if (method === 'PUT' && path === '/api/checklist') {
        const body = await readInput(req);
        if (!body || typeof body.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.date) ||
            !Array.isArray(body.completed) || body.completed.length > 30 ||
            body.completed.some(item => typeof item !== 'string' || item.length > 64)) {
          throw new Error('Invalid checklist payload.');
        }
        const checklist = { date: body.date, completed: [...new Set(body.completed)] };
        store.updateChecklist(JSON.stringify(checklist), sessionId);
        return sendJson(res, 200, { checklist });
      }

      if (method === 'PUT' && path === '/api/pledges') {
        const body = await readInput(req);
        if (!body || !Array.isArray(body.pledges) || body.pledges.length > 30 ||
            body.pledges.some(id => typeof id !== 'string' || !VALID_COMMUNITY_IDS.has(id))) {
          throw new Error('Invalid community pledges payload.');
        }
        const pledges = [...new Set(body.pledges)];
        store.updatePledges(JSON.stringify(pledges), sessionId);
        return sendJson(res, 200, { pledges });
      }

      if (method === 'POST' && path === '/api/ask') {
        const rate = checkRateLimit(res, askLimiter, [`session:${sessionId}`, `ip:${getClientIp(req)}`]);
        if (!rate.allowed) {
          return sendRateLimitError(res, rate, `Rate limit exceeded. You can ask up to ${rate.limit} questions per minute. Please wait ${rate.retryAfterSeconds}s and try again.`);
        }
        const body = await readInput(req);
        const rawUserKey = typeof req.headers['x-gemini-api-key'] === 'string' ? req.headers['x-gemini-api-key'].trim() : '';
        const userGeminiKey = rawUserKey.length > 0 && rawUserKey.length <= 200 ? rawUserKey : '';
        const forecastData = analyzeForecast(buildDemoForecast(currentProfile.city, currentProfile.customCity), currentReading, currentProfile);
        const reply = await answerQuestion(body, currentProfile, currentReading, forecastData, {
          geminiApiKey, geminiModel, userGeminiKey, apiKey, model
        });
        return sendJson(res, 200, reply);
      }

      return sendJson(res, 404, { error: 'Not found.' });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 400;
      return sendJson(res, status, { error: error instanceof SyntaxError ? 'Invalid JSON.' : error.message });
    }
  };

  handler.close = () => store.close();
  return handler;
}

/** Creates a Node HTTP server wired to the Saans request handler and store lifecycle. */
export function createApp(options = {}) {
  const handler = createHandler(options);
  const server = createServer(handler);
  server.on('close', () => handler.close());
  return server;
}

let cachedServerlessHandler = null;

/** Lazy-initialized Vercel serverless entrypoint handler. */
export default function handler(req, res) {
  if (!cachedServerlessHandler) {
    cachedServerlessHandler = createHandler(envHandlerOptions(process.env.VERCEL ? '/tmp/saans.sqlite' : ':memory:'));
  }
  return cachedServerlessHandler(req, res);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp(envHandlerOptions(fileURLToPath(new URL('./data/saans.sqlite', import.meta.url))));
  app.listen(port, '127.0.0.1', () => console.log(`Saans v2 running at http://localhost:${port}`));
}
