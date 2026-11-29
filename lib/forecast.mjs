import {
  CITIES,
  CITY_ALIASES,
  DEFAULT_PROFILE,
  MODES,
  SOURCES,
  VULNERABLE_GROUPS
} from './data.mjs';
import { analyzeForecast, buildDemoForecast } from './engine.mjs';

const LIVE_FORECAST_TTL_MS = 15 * 60 * 1000;
const LIVE_FORECAST_CACHE = new Map();
const RESERVED_CITY_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Merges raw profile settings with defaults and backfills vulnerable groups.
 * @param {Record<string, any>} [raw]
 */
export function normalizeProfile(raw = {}) {
  const merged = { ...DEFAULT_PROFILE, ...raw };
  if (!Array.isArray(merged.vulnerableGroups)) {
    merged.vulnerableGroups = merged.sensitive ? ['children'] : [];
  }
  return merged;
}

/**
 * Validates an optional custom geocoded city object.
 * @param {unknown} c
 */
function validateCustomCity(c) {
  if (c === null || c === undefined) return null;
  if (typeof c !== 'object') throw new Error('Invalid custom city.');
  const name = typeof c.name === 'string' ? c.name.trim() : '';
  if (!name || name.length > 64 || RESERVED_CITY_NAMES.has(name)) {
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

/**
 * Validates and sanitizes an incoming household air profile payload.
 * @param {unknown} input
 */
export function validateProfile(input) {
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
  } else if (
    Array.isArray(input.vulnerableGroups) &&
    input.vulnerableGroups.length === 0 &&
    input.sensitive === undefined
  ) {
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

/**
 * Fetches and analyzes a 24-hour PM2.5 forecast using a 15-minute cache for live
 * Open-Meteo data, falling back cleanly to the deterministic city demo curve.
 * @param {string} city
 * @param {boolean} live
 * @param {Record<string, any>} reading
 * @param {Record<string, any>} profile
 * @param {boolean} [force]
 */
export async function fetchForecast(city, live, reading, profile, force = false) {
  let rawForecast;
  const coords = CITIES[city] || (profile.customCity?.name === city ? profile.customCity : null);
  const cacheKey = coords ? `${city}:${coords.lat.toFixed(2)},${coords.lon.toFixed(2)}` : city;

  if (live && coords) {
    const cached = !force ? LIVE_FORECAST_CACHE.get(cacheKey) : null;
    if (cached && cached.expires > Date.now()) {
      rawForecast = cached.data;
    } else {
      try {
        const params = new URLSearchParams({
          latitude: String(coords.lat),
          longitude: String(coords.lon),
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
        // Timeout or upstream outage: serve deterministic demo forecast marked as fallback
        rawForecast = { ...buildDemoForecast(city, profile.customCity), fallback: true };
      }
    }
  } else {
    rawForecast = buildDemoForecast(city, profile.customCity);
  }

  return analyzeForecast(rawForecast, reading, profile);
}

/**
 * Searches built-in Indian cities, aliases, and Open-Meteo geocoding results.
 * @param {string} query
 */
export async function searchCities(query) {
  const q = String(query || '').trim().toLowerCase();
  const results = [];
  const seen = new Set();

  const aliasTarget = CITY_ALIASES[q];
  if (aliasTarget && Object.hasOwn(CITIES, aliasTarget)) {
    const info = CITIES[aliasTarget];
    results.push({
      name: aliasTarget,
      region: info.region,
      lat: info.lat,
      lon: info.lon,
      demoAqi: info.demoAqi,
      builtIn: true
    });
    seen.add(aliasTarget.toLowerCase());
  }

  for (const [name, info] of Object.entries(CITIES)) {
    if (seen.has(name.toLowerCase())) continue;
    if (!q || name.toLowerCase().includes(q) || info.region.toLowerCase().includes(q)) {
      results.push({
        name,
        region: info.region,
        lat: info.lat,
        lon: info.lon,
        demoAqi: info.demoAqi,
        builtIn: true
      });
      seen.add(name.toLowerCase());
    }
  }

  if (q.length >= 2) {
    try {
      const params = new URLSearchParams({
        name: query.trim(),
        count: '6',
        language: 'en',
        format: 'json'
      });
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
