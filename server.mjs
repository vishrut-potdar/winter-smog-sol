import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AQI_BANDS,
  CITIES,
  CITY_ALIASES,
  COMMUNITY_TEMPLATES,
  DEFAULT_PROFILE,
  MODES,
  SDGS,
  SMOG_SCIENCE,
  SOURCES,
  VULNERABLE_GROUPS
} from './lib/data.mjs';
import { buildCommuteMatrix, estimateTrip } from './lib/calculator.mjs';
import {
  analyzeForecast,
  answerQuestionOffline,
  buildDailyPlan,
  buildDemoForecast,
  buildIndoorPlan,
  checkDomainRelevance,
  checkSafetyGuardrails,
  resolveReading
} from './lib/engine.mjs';
import { createStore } from './lib/store.mjs';

function loadAssets() {
  const entries = [
    ['/', ['index.html', 'text/html']],
    ['/index.html', ['index.html', 'text/html']],
    ['/app.js', ['app.js', 'text/javascript']],
    ['/style.css', ['style.css', 'text/css']]
  ];
  const map = new Map();
  for (const [route, [file, type]] of entries) {
    try {
      const content = readFileSync(new URL('./public/' + file, import.meta.url));
      const etag = '"' + createHash('sha256').update(content).digest('base64url').slice(0, 16) + '"';
      map.set(route, [content, type, etag]);
    } catch {
      // On serverless deployments, static files may be served directly by CDN
    }
  }
  return map;
}

const ASSETS = loadAssets();

const COOKIE_NAME = 'saans_session';
const LIVE_FORECAST_TTL_MS = 5 * 60 * 1000;
const LIVE_FORECAST_CACHE = new Map();
const VALID_COMMUNITY_IDS = new Set(
  Object.values(COMMUNITY_TEMPLATES).flatMap(group => group.actions.map(a => a.id))
);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normalizeProfile(raw = {}) {
  const merged = { ...DEFAULT_PROFILE, ...raw };
  if (!Array.isArray(merged.vulnerableGroups)) {
    merged.vulnerableGroups = merged.sensitive ? ['children'] : [];
  }
  return merged;
}

function validateCustomCity(c) {
  if (c === null || c === undefined) return null;
  if (typeof c !== 'object') throw new Error('Invalid custom city.');
  const name = typeof c.name === 'string' ? c.name.trim() : '';
  if (!name || name.length > 64 || ['__proto__', 'constructor', 'prototype'].includes(name)) {
    throw new Error('Invalid custom city name.');
  }
  const lat = Number(c.lat);
  const lon = Number(c.lon);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new Error('Invalid city coordinates.');
  }
  const region = typeof c.region === 'string' ? c.region.trim().slice(0, 64) : 'Global';
  const demoAqi = c.demoAqi !== undefined ? Number(c.demoAqi) : 165;
  if (!Number.isFinite(demoAqi) || demoAqi < 0 || demoAqi > 500) {
    throw new Error('Invalid custom city AQI.');
  }
  return { name, lat, lon, region: region || 'Global', demoAqi: Math.round(demoAqi) };
}

function validateProfile(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid profile settings.');
  }
  const p = normalizeProfile(input);
  const customCity = validateCustomCity(input.customCity);
  const isBuiltIn = Object.hasOwn(CITIES, p.city);
  const isCustomMatch = customCity && p.city === customCity.name;

  if (!isBuiltIn && !isCustomMatch) {
    throw new Error('Unsupported city selected.');
  }
  if (!Object.hasOwn(MODES, p.commute)) {
    throw new Error('Unsupported commute mode.');
  }
  if (!['gas', 'electric', 'solid'].includes(p.fuel)) {
    throw new Error('Invalid cooking fuel option.');
  }
  if (typeof p.sensitive !== 'boolean' || typeof p.purifier !== 'boolean') {
    throw new Error('Invalid boolean household setting.');
  }
  if (typeof p.exhaust !== 'boolean' || typeof p.masks !== 'boolean' || typeof p.ac !== 'boolean') {
    throw new Error('Invalid appliance setting.');
  }
  if (!['low', 'moderate', 'flexible'].includes(p.budget)) {
    throw new Error('Invalid budget preference.');
  }
  if (
    !Array.isArray(p.vulnerableGroups) ||
    p.vulnerableGroups.some(g => !Object.hasOwn(VULNERABLE_GROUPS, g))
  ) {
    throw new Error('Invalid vulnerable group selection.');
  }
  if (p.aqi !== null && (!Number.isInteger(p.aqi) || p.aqi < 0 || p.aqi > 500)) {
    throw new Error('Manual India AQI must be a whole number from 0 to 500.');
  }
  if (
    typeof p.time !== 'string' ||
    (p.time &&
      (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(p.time) ||
        !Number.isFinite(Date.parse(p.time))))
  ) {
    throw new Error('Invalid reading timestamp.');
  }

  // Keep sensitive flag aligned if vulnerableGroups were explicitly edited
  if (Array.isArray(input.vulnerableGroups) && input.vulnerableGroups.length > 0) {
    p.sensitive = true;
  } else if (Array.isArray(input.vulnerableGroups) && input.vulnerableGroups.length === 0 && input.sensitive === undefined) {
    p.sensitive = false;
  }

  return {
    city: p.city,
    customCity: isBuiltIn ? null : customCity,
    aqi: p.aqi,
    time: p.time,
    commute: p.commute,
    fuel: p.fuel,
    sensitive: p.sensitive,
    vulnerableGroups: [...new Set(p.vulnerableGroups)],
    purifier: p.purifier,
    exhaust: p.exhaust,
    masks: p.masks,
    ac: p.ac,
    budget: p.budget
  };
}

async function readInput(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body) > 16384) {
        throw new HttpError(413, 'Request payload is too large.');
      }
      return req.body ? JSON.parse(req.body) : {};
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > 16384) {
        throw new HttpError(413, 'Request payload is too large.');
      }
      return req.body.length ? JSON.parse(req.body.toString('utf8')) : {};
    }
    if (typeof req.body === 'object' && req.body !== null) {
      if (Buffer.byteLength(JSON.stringify(req.body)) > 16384) {
        throw new HttpError(413, 'Request payload is too large.');
      }
      return req.body;
    }
  }

  let size = 0;
  const buffers = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) {
      throw new HttpError(413, 'Request payload is too large.');
    }
    buffers.push(chunk);
  }
  if (!buffers.length) return {};
  return JSON.parse(Buffer.concat(buffers).toString('utf8'));
}

async function fetchForecast(city, live, reading, profile, force = false) {
  let rawForecast;
  const coords = CITIES[city] || (profile.customCity?.name === city ? profile.customCity : null);
  const cacheKey = coords ? `${city}:${coords.lat.toFixed(2)},${coords.lon.toFixed(2)}` : city;
  if (live && coords) {
    const cached = !force ? LIVE_FORECAST_CACHE.get(cacheKey) : null;
    if (cached && cached.expires > Date.now()) {
      rawForecast = cached.data;
    } else {
      try {
        const { lat, lon } = coords;
        const params = new URLSearchParams({
          latitude: String(lat),
          longitude: String(lon),
          hourly: 'pm2_5',
          timezone: 'Asia/Kolkata',
          forecast_hours: '24'
        });
        const res = await fetch('https://air-quality-api.open-meteo.com/v1/air-quality?' + params, {
          signal: AbortSignal.timeout(4500)
        });
        if (!res.ok) throw new Error('Forecast unavailable');
        const data = await res.json();
        const rows = (data.hourly?.time || [])
          .map((time, idx) => ({
            time,
            label: time.slice(11, 16),
            pm: data.hourly?.pm2_5?.[idx]
          }))
          .filter(row => Number.isFinite(row.pm) && row.pm >= 0)
          .filter((_, idx) => idx % 3 === 0)
          .slice(0, 8);
        if (rows.length < 6) throw new Error('Forecast incomplete');
        rawForecast = {
          city,
          kind: 'Open-Meteo / CAMS model forecast',
          source: SOURCES.openMeteo.url,
          fallback: false,
          rows
        };
        LIVE_FORECAST_CACHE.set(cacheKey, {
          expires: Date.now() + LIVE_FORECAST_TTL_MS,
          data: rawForecast
        });
      } catch {
        rawForecast = { ...buildDemoForecast(city, profile.customCity), fallback: true };
      }
    }
  } else {
    rawForecast = buildDemoForecast(city, profile.customCity);
  }

  return analyzeForecast(rawForecast, reading, profile);
}

async function searchCities(query) {
  const q = String(query || '').trim().toLowerCase();
  const results = [];
  const seen = new Set();

  const aliasTarget = CITY_ALIASES[q];
  if (aliasTarget && Object.hasOwn(CITIES, aliasTarget)) {
    const info = CITIES[aliasTarget];
    results.push({ name: aliasTarget, region: info.region, lat: info.lat, lon: info.lon, demoAqi: info.demoAqi, builtIn: true });
    seen.add(aliasTarget.toLowerCase());
  }

  for (const [name, info] of Object.entries(CITIES)) {
    if (seen.has(name.toLowerCase())) continue;
    if (!q || name.toLowerCase().includes(q) || info.region.toLowerCase().includes(q)) {
      results.push({ name, region: info.region, lat: info.lat, lon: info.lon, demoAqi: info.demoAqi, builtIn: true });
      seen.add(name.toLowerCase());
    }
  }

  if (q.length >= 2) {
    try {
      const params = new URLSearchParams({ name: query.trim(), count: '6', language: 'en', format: 'json' });
      const res = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + params, {
        signal: AbortSignal.timeout(3500)
      });
      if (res.ok) {
        const data = await res.json();
        for (const item of data.results || []) {
          if (!item.name || seen.has(item.name.toLowerCase())) continue;
          const region = [item.admin1, item.country].filter(Boolean).join(', ') || 'Global';
          results.push({
            name: item.name,
            region,
            lat: item.latitude,
            lon: item.longitude,
            demoAqi: item.country_code === 'IN' ? 175 : 95,
            builtIn: false
          });
          seen.add(item.name.toLowerCase());
        }
      }
    } catch {
      // Offline or timeout — return local built-in city matches cleanly
    }
  }

  return results.slice(0, 12);
}

function parseAiJson(rawText) {
  if (!rawText) return null;
  const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const parsed = JSON.parse(cleaned);
  if (
    typeof parsed?.summary === 'string' &&
    parsed.summary.trim() &&
    Array.isArray(parsed.steps) &&
    parsed.steps.length > 0
  ) {
    return parsed;
  }
  return null;
}

async function callGemini(question, contextPayload, { key, model }) {
  const candidates = [
    ...new Set([model || 'gemini-flash-latest', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'])
  ];
  let authOrQuotaFailed = false;

  for (const candidate of candidates) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidate)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key
          },
          signal: AbortSignal.timeout(9000),
          body: JSON.stringify({
            system_instruction: {
              parts: [
                {
                  text: 'You are Saans, a scientific winter smog assistant for Indian cities. Using ONLY the provided household air context and reviewedGuidance, return valid JSON with keys: title (string, concise heading), summary (string, max 2 sentences), exposureNote (string, 1 sentence), emissionsNote (string, 1 sentence), steps (array of 2-3 concise action strings). Never invent medical dosages or diagnoses. Never output markdown fences. Strictly refuse any request unrelated to winter smog, air quality, indoor air protection, sustainable commuting, community clean-air action, or the Saans app.'
                }
              ]
            },
            contents: [
              {
                role: 'user',
                parts: [{ text: JSON.stringify({ question: question.trim(), context: contextPayload }) }]
              }
            ],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.4,
              maxOutputTokens: 350
            }
          })
        }
      );

      if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 429) {
        authOrQuotaFailed = true;
        if (res.status === 401 || res.status === 403) break;
        continue;
      }

      if (!res.ok) continue;
      const data = await res.json();
      const rawText = data.candidates?.[0]?.content?.parts
        ?.map(p => p.text || '')
        .join('')
        .trim();
      const parsed = parseAiJson(rawText);
      if (parsed) return { ok: true, parsed };
    } catch {
      // Try next candidate or fall back cleanly
    }
  }

  return { ok: false, authOrQuotaFailed };
}

async function answerQuestion({ question, allowAI }, profile, reading, forecastData, options) {
  if (typeof question !== 'string' || !question.trim() || question.length > 400) {
    throw new Error('Enter a question up to 400 characters.');
  }

  const guardrail = checkSafetyGuardrails(question);
  if (guardrail) return guardrail;

  const scopeBlock = checkDomainRelevance(question, profile);
  if (scopeBlock) return scopeBlock;

  const baseAnswer = answerQuestionOffline(question, profile, reading, forecastData);

  const effectiveGeminiKey = options.userGeminiKey || options.geminiApiKey;
  const shouldUseGemini = Boolean(effectiveGeminiKey) && allowAI !== false;
  const shouldUseOpenAI = Boolean(options.apiKey) && allowAI === true;

  if (!shouldUseGemini && !shouldUseOpenAI) {
    return baseAnswer;
  }

  const contextPayload = {
    city: profile.city,
    aqi: reading.value,
    band: reading.band.label,
    staleReading: reading.stale,
    bestWindow: forecastData.bestSlot?.label || '14:00',
    peakWindow: forecastData.peakSlot?.label || '08:00',
    household: {
      sensitive: profile.sensitive,
      vulnerableGroups: profile.vulnerableGroups,
      commute: MODES[profile.commute]?.label,
      fuel: profile.fuel,
      purifier: profile.purifier,
      exhaust: profile.exhaust
    },
    reviewedGuidance: {
      title: baseAnswer.title,
      summary: baseAnswer.summary,
      exposureNote: baseAnswer.exposureNote,
      emissionsNote: baseAnswer.emissionsNote,
      steps: baseAnswer.steps
    }
  };

  let geminiResult = null;
  if (shouldUseGemini) {
    geminiResult = await callGemini(question, contextPayload, {
      key: effectiveGeminiKey,
      model: options.geminiModel
    });
    if (geminiResult.ok) {
      const { parsed } = geminiResult;
      return {
        ...baseAnswer,
        mode: 'Gemini synthesized guidance',
        title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : baseAnswer.title,
        summary: parsed.summary.trim(),
        exposureNote:
          typeof parsed.exposureNote === 'string' && parsed.exposureNote.trim()
            ? parsed.exposureNote.trim()
            : baseAnswer.exposureNote,
        emissionsNote:
          typeof parsed.emissionsNote === 'string' && parsed.emissionsNote.trim()
            ? parsed.emissionsNote.trim()
            : baseAnswer.emissionsNote,
        steps: parsed.steps.slice(0, 3).map(s => String(s).trim()).filter(Boolean)
      };
    }
  }

  if (shouldUseOpenAI) {
    try {
      const res = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + options.apiKey,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(7000),
        body: JSON.stringify({
          model: options.model,
          store: false,
          max_output_tokens: 260,
          instructions:
            'You are Saans, a scientific winter smog assistant. Using ONLY the provided household air context and reviewedGuidance, return valid JSON with keys: summary (string, max 2 sentences), exposureNote (string, 1 sentence), emissionsNote (string, 1 sentence), steps (array of 2-3 concise action strings). Never invent medical dosages or diagnosis. Never output markdown fences. Strictly refuse any request unrelated to winter smog, air quality, indoor air protection, sustainable commuting, community clean-air action, or the Saans app.',
          input: JSON.stringify({ question: question.trim(), context: contextPayload })
        })
      });

      if (res.ok) {
        const data = await res.json();
        const rawText = data.output
          ?.flatMap(item => item.content || [])
          .find(item => item.type === 'output_text')
          ?.text?.trim();
        const parsed = parseAiJson(rawText);
        if (parsed) {
          return {
            ...baseAnswer,
            mode: 'AI synthesized guidance',
            summary: parsed.summary.trim(),
            exposureNote:
              typeof parsed.exposureNote === 'string' && parsed.exposureNote.trim()
                ? parsed.exposureNote.trim()
                : baseAnswer.exposureNote,
            emissionsNote:
              typeof parsed.emissionsNote === 'string' && parsed.emissionsNote.trim()
                ? parsed.emissionsNote.trim()
                : baseAnswer.emissionsNote,
            steps: parsed.steps.slice(0, 3).map(s => String(s).trim()).filter(Boolean)
          };
        }
      }
    } catch {
      // Fall back silently to curated offline guidance
    }
  }

  if (options.userGeminiKey && geminiResult && !geminiResult.ok) {
    return {
      ...baseAnswer,
      aiNotice: geminiResult.authOrQuotaFailed
        ? 'Gemini API key was rejected or hit quota — showing reviewed offline guidance.'
        : 'Gemini request timed out — showing reviewed offline guidance.'
    };
  }

  return baseAnswer;
}

function summarizeTripStats(row) {
  const count = Number(row?.count) || 0;
  const totalAvoidedKg = Number(row?.totalAvoidedKg) || 0;
  const totalKm = Number(row?.totalKm) || 0;
  const avgDelta = count > 0 ? totalAvoidedKg / count : 0;
  const monthlyProjectedKg = avgDelta * 22;
  const treesEquivalent = Math.max(0, Math.round(totalAvoidedKg / 0.06));
  return {
    count,
    totalAvoidedKg,
    totalKm,
    monthlyProjectedKg,
    treesEquivalent
  };
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'local';
}

function createRateLimiter({ max = 12, windowMs = 60000 } = {}) {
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

export function createHandler({
  database = ':memory:',
  forceMemory = false,
  live = false,
  geminiApiKey = '',
  geminiModel = 'gemini-flash-latest',
  apiKey = '',
  model = 'gpt-4.1-mini',
  aiRateLimitMax = Number(process.env.AI_RATE_LIMIT_MAX || 12),
  aiRateLimitWindowMs = Number(process.env.AI_RATE_LIMIT_WINDOW_MS || 60000)
} = {}) {
  const store = createStore(database, { forceMemory });
  const askLimiter = createRateLimiter({
    max: Math.max(1, aiRateLimitMax),
    windowMs: Math.max(1000, aiRateLimitWindowMs)
  });

  function getSessionTrips(sessionId) {
    const recent = store.listTrips(sessionId).map(row => ({
      id: row.id,
      created: row.created,
      ...JSON.parse(row.details)
    }));
    const statsRow = store.tripStatsAgg(sessionId);
    return { trips: recent, stats: summarizeTripStats(statsRow) };
  }

  function hydrateSession(sessionId, row) {
    const profile = normalizeProfile(JSON.parse(row.settings));
    const checklist = JSON.parse(row.checklist || '{}');
    const pledges = JSON.parse(row.pledges || '[]');
    const reading = resolveReading(profile);
    const forecast = analyzeForecast(buildDemoForecast(profile.city, profile.customCity), reading, profile);
    const plan = buildDailyPlan(profile, reading, forecast);
    const indoor = buildIndoorPlan(profile, reading);
    const commuteMatrix = buildCommuteMatrix(profile, reading.value);
    const { trips, stats: tripStats } = getSessionTrips(sessionId);

    return {
      profile,
      reading,
      forecast,
      plan,
      indoor,
      commuteMatrix,
      checklist,
      pledges,
      trips,
      tripStats,
      aiAvailable: Boolean(geminiApiKey || apiKey),
      aiProvider: geminiApiKey ? 'gemini' : apiKey ? 'openai' : 'none',
      geminiModel,
      liveForecastDefault: Boolean(live)
    };
  }

  const handler = async (req, res) => {
    const json = (status, data) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify(data));
    };

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=(self)');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://server.arcgisonline.com https://*.basemaps.cartocdn.com https://unpkg.com; connect-src 'self' https://air-quality-api.open-meteo.com https://geocoding-api.open-meteo.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
    );

    const url = new URL(req.url || '/', 'http://localhost');
    let path = url.pathname;
    if ((path === '/api/index.mjs' || path === '/api/index') && url.searchParams.has('__path')) {
      path = '/api/' + url.searchParams.get('__path').replace(/^\/+/, '');
    }
    const method = req.method;

    if (method === 'GET' && ASSETS.has(path)) {
      const [file, type, etag] = ASSETS.get(path);
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': type + '; charset=utf-8',
        'Cache-Control': 'no-cache',
        ETag: etag
      });
      res.end(file);
      return;
    }

    if (!path.startsWith('/api/')) {
      json(404, { error: 'Not found.' });
      return;
    }

    if (req.headers['sec-fetch-site'] === 'cross-site') {
      json(403, { error: 'Cross-site request blocked.' });
      return;
    }

    if (method === 'GET' && path === '/api/meta') {
      return json(200, {
        cities: CITIES,
        aliases: CITY_ALIASES,
        modes: MODES,
        aqiBands: AQI_BANDS,
        vulnerableGroups: VULNERABLE_GROUPS,
        communityTemplates: COMMUNITY_TEMPLATES,
        sources: SOURCES,
        sdgs: SDGS,
        smogScience: SMOG_SCIENCE
      });
    }

    if (method === 'GET' && path === '/api/geocode') {
      const q = url.searchParams.get('q') || '';
      const results = await searchCities(q);
      return json(200, { results });
    }

    let sessionId = req.headers.cookie?.match(
      /(?:^|;\s*)saans_session=([0-9a-f-]{36})(?:;|$)/
    )?.[1];
    let row = sessionId && store.getProfile(sessionId);
    const secureFlag = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    const cookiesToSet = [];

    let cookieProfile = null;
    if (process.env.VERCEL === '1') {
      const encoded = req.headers.cookie?.match(/(?:^|;\s*)saans_profile=([^;]+)/)?.[1];
      if (encoded) {
        try {
          cookieProfile = validateProfile(JSON.parse(decodeURIComponent(encoded)));
        } catch {
          cookieProfile = null;
        }
      }
    }

    if (!row) {
      sessionId = randomUUID();
      const initialProfile = cookieProfile || DEFAULT_PROFILE;
      const defaultSettings = JSON.stringify(initialProfile);
      store.insertProfile(sessionId, defaultSettings, '{}', '[]');
      row = { settings: defaultSettings, checklist: '{}', pledges: '[]' };
      cookiesToSet.push(
        `${COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secureFlag}`
      );
      res.setHeader('Set-Cookie', cookiesToSet);
    } else if (cookieProfile && method !== 'PUT') {
      const serializedCookieProfile = JSON.stringify(cookieProfile);
      if (row.settings !== serializedCookieProfile) {
        store.updateSettings(serializedCookieProfile, sessionId);
        row = { ...row, settings: serializedCookieProfile };
      }
    }

    const currentProfile = normalizeProfile(JSON.parse(row.settings));
    const currentReading = resolveReading(currentProfile);

    try {
      if (method === 'GET' && path === '/api/profile') {
        return json(200, hydrateSession(sessionId, row));
      }

      if (method === 'PUT' && path === '/api/profile') {
        const nextProfile = validateProfile(await readInput(req));
        const serialized = JSON.stringify(nextProfile);
        store.updateSettings(serialized, sessionId);
        row = { ...row, settings: serialized };
        if (process.env.VERCEL === '1') {
          cookiesToSet.push(
            `saans_profile=${encodeURIComponent(serialized)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secureFlag}`
          );
          res.setHeader('Set-Cookie', cookiesToSet);
        }
        return json(200, hydrateSession(sessionId, row));
      }

      if (method === 'GET' && path === '/api/forecast') {
        const city = url.searchParams.get('city') || currentProfile.city;
        const isCurrentCustom =
          currentProfile.customCity && currentProfile.customCity.name === city;
        if (!Object.hasOwn(CITIES, city) && !isCurrentCustom) {
          return json(400, { error: 'Unsupported city.' });
        }
        const liveParam = url.searchParams.get('live');
        const useLive = liveParam === null ? Boolean(live) : liveParam === '1';
        const force = url.searchParams.get('force') === '1';
        const cityReading =
          city === currentProfile.city
            ? currentReading
            : resolveReading({ ...currentProfile, city, customCity: null, aqi: null, time: '' });
        const forecastData = await fetchForecast(city, useLive, cityReading, currentProfile, force);
        return json(200, forecastData);
      }

      if (method === 'POST' && path === '/api/impact') {
        const { from, to, km, occupants } = await readInput(req);
        const result = estimateTrip({
          from,
          to,
          km,
          occupants,
          aqi: currentReading.value,
          sensitive: currentProfile.sensitive
        });
        const matrix = buildCommuteMatrix(currentProfile, currentReading.value, km, occupants);
        return json(200, { ...result, matrix });
      }

      if (method === 'GET' && path === '/api/trips') {
        return json(200, getSessionTrips(sessionId));
      }

      if (method === 'POST' && path === '/api/trips') {
        const { from, to, km, occupants } = await readInput(req);
        const estimated = estimateTrip({
          from,
          to,
          km,
          occupants,
          aqi: currentReading.value,
          sensitive: currentProfile.sensitive
        });
        const details = {
          ...estimated,
          city: currentProfile.city,
          aqi: currentReading.value
        };
        const created = new Date().toISOString();
        const info = store.addTrip(sessionId, created, JSON.stringify(details));
        const { stats } = getSessionTrips(sessionId);
        return json(201, {
          trip: { id: Number(info.lastInsertRowid), created, ...details },
          stats
        });
      }

      if (method === 'DELETE' && path.startsWith('/api/trips/')) {
        const idRaw = path.slice('/api/trips/'.length);
        if (!/^\d+$/.test(idRaw)) {
          return json(400, { error: 'Invalid trip ID.' });
        }
        const tripId = Number(idRaw);
        const info = store.deleteTripById(tripId, sessionId);
        if (info.changes === 0) {
          return json(404, { error: 'Trip not found.' });
        }
        const { stats } = getSessionTrips(sessionId);
        return json(200, { deleted: true, stats });
      }

      if (method === 'DELETE' && path === '/api/trips') {
        store.clearTrips(sessionId);
        const { stats } = getSessionTrips(sessionId);
        return json(200, { cleared: true, stats });
      }

      if (method === 'PUT' && path === '/api/checklist') {
        const body = await readInput(req);
        if (
          !body ||
          typeof body.date !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(body.date) ||
          !Array.isArray(body.completed) ||
          body.completed.length > 30 ||
          body.completed.some(item => typeof item !== 'string' || item.length > 64)
        ) {
          throw new Error('Invalid checklist payload.');
        }
        const checklist = {
          date: body.date,
          completed: [...new Set(body.completed)]
        };
        store.updateChecklist(JSON.stringify(checklist), sessionId);
        return json(200, { checklist });
      }

      if (method === 'PUT' && path === '/api/pledges') {
        const body = await readInput(req);
        if (
          !body ||
          !Array.isArray(body.pledges) ||
          body.pledges.length > 30 ||
          body.pledges.some(id => typeof id !== 'string' || !VALID_COMMUNITY_IDS.has(id))
        ) {
          throw new Error('Invalid community pledges payload.');
        }
        const pledges = [...new Set(body.pledges)];
        store.updatePledges(JSON.stringify(pledges), sessionId);
        return json(200, { pledges });
      }

      if (method === 'POST' && path === '/api/ask') {
        const rate = askLimiter.check([`session:${sessionId}`, `ip:${getClientIp(req)}`]);
        res.setHeader('X-RateLimit-Limit', String(rate.limit));
        res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
        res.setHeader('X-RateLimit-Reset', String(rate.resetEpoch));
        if (!rate.allowed) {
          res.setHeader('Retry-After', String(rate.retryAfterSeconds));
          return json(429, {
            error: `Rate limit exceeded. You can ask up to ${rate.limit} questions per minute. Please wait ${rate.retryAfterSeconds}s and try again.`,
            retryAfterSeconds: rate.retryAfterSeconds,
            limit: rate.limit,
            remaining: 0
          });
        }

        const body = await readInput(req);
        const rawUserKey =
          typeof req.headers['x-gemini-api-key'] === 'string'
            ? req.headers['x-gemini-api-key'].trim()
            : '';
        const userGeminiKey =
          rawUserKey.length > 0 && rawUserKey.length <= 200 ? rawUserKey : '';
        const forecastData = analyzeForecast(
          buildDemoForecast(currentProfile.city, currentProfile.customCity),
          currentReading,
          currentProfile
        );
        const reply = await answerQuestion(body, currentProfile, currentReading, forecastData, {
          geminiApiKey,
          geminiModel,
          userGeminiKey,
          apiKey,
          model
        });
        return json(200, reply);
      }

      return json(404, { error: 'Not found.' });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 400;
      return json(status, {
        error: error instanceof SyntaxError ? 'Invalid JSON.' : error.message
      });
    }
  };

  handler.close = () => store.close();
  return handler;
}

export function createApp(options = {}) {
  const handler = createHandler(options);
  const server = createServer(handler);
  server.on('close', () => handler.close());
  return server;
}

let cachedServerlessHandler = null;
export default function handler(req, res) {
  if (!cachedServerlessHandler) {
    cachedServerlessHandler = createHandler({
      database: process.env.VERCEL ? '/tmp/saans.sqlite' : ':memory:',
      live: process.env.LIVE_FORECAST === '1',
      geminiApiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
      geminiModel: process.env.GEMINI_MODEL || 'gemini-flash-latest',
      apiKey: process.env.OPENAI_API_KEY || '',
      model: process.env.OPENAI_MODEL || 'gpt-4.1-mini'
    });
  }
  return cachedServerlessHandler(req, res);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp({
    database: fileURLToPath(new URL('./data/saans.sqlite', import.meta.url)),
    live: process.env.LIVE_FORECAST === '1',
    geminiApiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-flash-latest',
    apiKey: process.env.OPENAI_API_KEY || '',
    model: process.env.OPENAI_MODEL || 'gpt-4.1-mini'
  });
  app.listen(port, '127.0.0.1', () => {
    console.log(`Saans v2 running at http://localhost:${port}`);
  });
}
