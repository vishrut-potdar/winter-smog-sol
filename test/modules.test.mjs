import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

import { createApp } from '../server.mjs';
import { applySecurityHeaders, isCrossSiteMutation, loadAssets } from '../lib/http.mjs';
import { answerQuestion, parseAiJson } from '../lib/ai.mjs';
import { fetchForecast, validateProfile } from '../lib/forecast.mjs';
import { analyzeForecast, buildDemoForecast, resolveReading } from '../lib/engine.mjs';
import { DEFAULT_PROFILE } from '../lib/data.mjs';
import { createStore } from '../lib/store.mjs';

test('lib/http.mjs enforces HSTS/COOP/CORP, cross-origin CSRF, /js/*.js ETag 304, traversal rejection, and /api/geocode rate limit', async () => {
  const app = createApp({ database: ':memory:', apiRateLimitMax: 2, apiRateLimitWindowMs: 60000 });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;

  try {
    // Plain HTTP omits HSTS, includes COOP/CORP/CSP
    const plainRes = await fetch(origin + '/');
    assert.equal(plainRes.status, 200);
    assert.equal(plainRes.headers.get('strict-transport-security'), null);
    assert.equal(plainRes.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(plainRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(plainRes.headers.get('x-permitted-cross-domain-policies'), 'none');
    assert.equal(plainRes.headers.get('origin-agent-cluster'), '?1');
    assert.match(plainRes.headers.get('content-security-policy') || '', /script-src 'self' https:\/\/unpkg\.com/);

    const cssModRes = await fetch(origin + '/css/tokens.css');
    assert.equal(cssModRes.status, 200);
    assert.equal((await fetch(origin + '/css/tokens.css', { headers: { 'If-None-Match': cssModRes.headers.get('etag') } })).status, 304);

    // Forwarded HTTPS includes HSTS
    const httpsRes = await fetch(origin + '/api/meta', {
      headers: { 'x-forwarded-proto': 'https' }
    });
    assert.equal(httpsRes.status, 200);
    assert.equal(httpsRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    assert.equal(httpsRes.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(httpsRes.headers.get('cross-origin-resource-policy'), 'same-origin');

    // Cross-origin Origin CSRF check on POST/PUT/DELETE
    for (const [method, path] of [['POST', '/api/ask'], ['PUT', '/api/profile'], ['DELETE', '/api/trips']]) {
      const blocked = await fetch(origin + path, {
        method,
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: method === 'DELETE' ? undefined : '{}'
      });
      assert.equal(blocked.status, 403, `${method} ${path} with cross-origin Origin must be blocked`);
    }

    // Same-origin Origin is permitted on mutations
    const sameOriginBoot = await fetch(origin + '/api/profile');
    const cookie = sameOriginBoot.headers.get('set-cookie').split(';')[0];
    const allowedPost = await fetch(origin + '/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify({ question: 'When should we open windows today?' })
    });
    assert.equal(allowedPost.status, 200);

    // Direct unit check on isCrossSiteMutation and applySecurityHeaders
    assert.equal(isCrossSiteMutation({ method: 'PUT', headers: { host: 'localhost:3000', origin: 'https://attacker.test' } }), true);
    assert.equal(isCrossSiteMutation({ method: 'PUT', headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } }), false);
    assert.equal(isCrossSiteMutation({ method: 'GET', headers: { host: 'localhost:3000', origin: 'https://attacker.test' } }), false);
    const mockHeaders = new Map();
    applySecurityHeaders(
      { headers: { 'x-forwarded-proto': 'https' }, socket: {} },
      { setHeader: (k, v) => mockHeaders.set(k.toLowerCase(), v) }
    );
    assert.equal(mockHeaders.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

    // Recursive serving of /js/*.js + ETag 304 + traversal rejection
    const jsFiles = readdirSync('public/js').filter(f => f.endsWith('.js'));
    assert.ok(jsFiles.length >= 7);
    for (const file of jsFiles) {
      const res = await fetch(origin + '/js/' + file);
      assert.equal(res.status, 200, `/js/${file} should return 200`);
      assert.match(res.headers.get('content-type') || '', /^text\/javascript/);
      const etag = res.headers.get('etag');
      assert.ok(etag, `/js/${file} should include ETag`);
      const notModified = await fetch(origin + '/js/' + file, { headers: { 'If-None-Match': etag } });
      assert.equal(notModified.status, 304, `/js/${file} should return 304 on matching ETag`);
    }

    assert.equal((await fetch(origin + '/js/../server.mjs')).status, 404);
    assert.equal((await fetch(origin + '/%2e%2e/server.mjs')).status, 404);

    // loadAssets rejects dotfiles, traversal, and symlinks outside root
    const tempDir = mkdtempSync(join(tmpdir(), 'saans-assets-'));
    try {
      const pubDir = join(tempDir, 'public');
      const outside = join(tempDir, 'secret.js');
      mkdirSync(join(pubDir, 'js'), { recursive: true });
      writeFileSync(join(pubDir, 'index.html'), '<h1>ok</h1>');
      writeFileSync(join(pubDir, 'js', 'ok.js'), 'export const x = 1;');
      writeFileSync(join(pubDir, '.hidden.js'), 'export const h = 1;');
      writeFileSync(outside, 'export const secret = 1;');
      try {
        symlinkSync(outside, join(pubDir, 'js', 'leak.js'));
      } catch {
        // Windows without Developer Mode may disallow symlinks; remaining checks still run
      }
      const loaded = loadAssets(pubDir);
      assert.ok(loaded.has('/'));
      assert.ok(loaded.has('/js/ok.js'));
      assert.equal(loaded.has('/.hidden.js'), false);
      assert.equal(loaded.has('/js/leak.js'), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    // Rate limiting on /api/geocode (max 2 in test instance)
    assert.equal((await fetch(origin + '/api/geocode?q=del')).status, 200);
    assert.equal((await fetch(origin + '/api/geocode?q=mum')).status, 200);
    const geoLimited = await fetch(origin + '/api/geocode?q=pat');
    assert.equal(geoLimited.status, 429);
    assert.equal(geoLimited.headers.get('x-ratelimit-limit'), '2');
    assert.equal(geoLimited.headers.get('x-ratelimit-remaining'), '0');
    assert.ok(Number(geoLimited.headers.get('retry-after')) >= 1);
  } finally {
    await new Promise((resolve, reject) => app.close(err => (err ? reject(err) : resolve())));
  }
});

test('lib/ai.mjs handles Gemini 500 secondary-model fallback, malformed JSON fallback, and OpenAI fallback', async () => {
  const origFetch = globalThis.fetch;
  const profile = { ...DEFAULT_PROFILE };
  const reading = resolveReading(profile);
  const forecastData = analyzeForecast(buildDemoForecast(profile.city), reading, profile);

  assert.equal(parseAiJson('{bad json'), null);
  assert.equal(parseAiJson(JSON.stringify({ summary: 'Only summary' })), null);

  try {
    // 1. Primary Gemini 500 -> secondary model succeeds
    const calledUrls = [];
    globalThis.fetch = async url => {
      const urlStr = String(url);
      calledUrls.push(urlStr);
      if (urlStr.includes('gemini-flash-latest')) {
        return new Response('upstream error', { status: 500 });
      }
      if (urlStr.includes('gemini-3.8-flash')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        title: 'Secondary Model Guidance',
                        summary: 'Keep windows closed until mid-afternoon dispersion improves.',
                        exposureNote: 'Peak inversion traps fine particulates.',
                        emissionsNote: 'Prefer metro over private car.',
                        steps: ['Seal outer doors.', 'Run HEPA purifier on medium.']
                      })
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const secondaryRes = await answerQuestion(
      { question: 'When should we open windows today?', allowAI: true },
      profile,
      reading,
      forecastData,
      { geminiApiKey: 'test-gemini', geminiModel: 'gemini-flash-latest' }
    );
    assert.equal(secondaryRes.mode, 'Gemini synthesized guidance');
    assert.equal(secondaryRes.title, 'Secondary Model Guidance');
    assert.equal(calledUrls.length, 2);
    assert.match(calledUrls[0], /gemini-flash-latest/);
    assert.match(calledUrls[1], /gemini-3\.8-flash/);

    // 2. Malformed JSON across all Gemini models falls back cleanly to offline guidance
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{not-valid-json' }] } }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const malformedRes = await answerQuestion(
      { question: 'When should we open windows today?', allowAI: true },
      profile,
      reading,
      forecastData,
      { userGeminiKey: 'user-key', geminiModel: 'gemini-flash-latest' }
    );
    assert.equal(malformedRes.mode, 'Evidence-grounded assistant');
    assert.match(malformedRes.aiNotice || '', /showing reviewed offline guidance/);

    // 3. Gemini failure + OpenAI key falls back to OpenAI Responses API
    const providerCalls = [];
    globalThis.fetch = async url => {
      const urlStr = String(url);
      providerCalls.push(urlStr);
      if (urlStr.startsWith('https://generativelanguage.googleapis.com/')) {
        return new Response('server error', { status: 500 });
      }
      if (urlStr === 'https://api.openai.com/v1/responses') {
        return new Response(
          JSON.stringify({
            output: [
              {
                content: [
                  {
                    type: 'output_text',
                    text: JSON.stringify({
                      summary: 'OpenAI fallback recommends keeping children indoors during Severe smog.',
                      exposureNote: 'PM2.5 stays elevated in morning hours.',
                      emissionsNote: 'Use electric or metro transport.',
                      steps: ['Keep play indoors.', 'Wear fitted N95 outdoors.']
                    })
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const openAiRes = await answerQuestion(
      { question: 'Can children play outside today?', allowAI: true },
      profile,
      reading,
      forecastData,
      { geminiApiKey: 'test-gemini', apiKey: 'test-openai', model: 'gpt-4.1-mini' }
    );
    assert.equal(openAiRes.mode, 'AI synthesized guidance');
    assert.match(openAiRes.summary, /OpenAI fallback/);
    assert.ok(providerCalls.some(u => u === 'https://api.openai.com/v1/responses'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('lib/forecast.mjs covers Open-Meteo fetch, cache hit vs force=1 bypass, timeout fallback, and validateProfile edge cases', async () => {
  const origFetch = globalThis.fetch;
  const profile = { ...DEFAULT_PROFILE, city: 'Lucknow' };
  const reading = resolveReading(profile);

  const times = Array.from({ length: 24 }, (_, h) => `2026-11-29T${String(h).padStart(2, '0')}:00`);
  const pm25 = times.map((_, h) => (h >= 12 && h <= 16 ? 110 : 240));
  let fetchCount = 0;

  try {
    globalThis.fetch = async () => {
      fetchCount++;
      return new Response(JSON.stringify({ hourly: { time: times, pm2_5: pm25 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const first = await fetchForecast('Lucknow', true, reading, profile, true);
    assert.equal(first.fallback, false);
    assert.equal(first.kind, 'Open-Meteo / CAMS model forecast');
    assert.equal(first.rows.length, 8);
    assert.equal(fetchCount, 1);

    // Cache hit avoids second fetch
    const cached = await fetchForecast('Lucknow', true, reading, profile, false);
    assert.equal(cached.fallback, false);
    assert.equal(fetchCount, 1);

    // force=1 bypasses cache
    const forced = await fetchForecast('Lucknow', true, reading, profile, true);
    assert.equal(forced.fallback, false);
    assert.equal(fetchCount, 2);

    // Timeout / rejection falls back cleanly to demo forecast
    globalThis.fetch = async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const fallback = await fetchForecast('Lucknow', true, reading, profile, true);
    assert.equal(fallback.fallback, true);
    assert.equal(fallback.rows.length, 8);
  } finally {
    globalThis.fetch = origFetch;
  }

  // validateProfile edge cases
  const validBuiltIn = validateProfile({
    city: 'Delhi',
    commute: 'metro',
    fuel: 'electric',
    vulnerableGroups: ['children'],
    sensitive: false,
    purifier: true,
    exhaust: true,
    masks: true,
    ac: false,
    budget: 'moderate',
    aqi: 250,
    time: '2026-11-29T10:00:00.000Z'
  });
  assert.equal(validBuiltIn.sensitive, true);
  assert.equal(validBuiltIn.customCity, null);

  const clearedGroups = validateProfile({ city: 'Delhi', vulnerableGroups: [] });
  assert.equal(clearedGroups.sensitive, false);

  const validCustom = validateProfile({
    city: 'Kargil',
    customCity: { name: 'Kargil', lat: 34.55, lon: 76.13, region: 'Ladakh, India', demoAqi: 85 }
  });
  assert.equal(validCustom.customCity.name, 'Kargil');
  assert.equal(validCustom.customCity.demoAqi, 85);

  assert.throws(() => validateProfile(null), /Invalid profile/);
  assert.throws(() => validateProfile({ city: 'Atlantis' }), /Unsupported city/);
  assert.throws(
    () => validateProfile({ city: '__proto__', customCity: { name: '__proto__', lat: 28, lon: 77 } }),
    /Invalid custom city name/
  );
  assert.throws(
    () => validateProfile({ city: 'BadLat', customCity: { name: 'BadLat', lat: 95, lon: 77 } }),
    /Invalid city coordinates/
  );
  assert.throws(() => validateProfile({ city: 'Delhi', aqi: 120.5 }), /Manual India AQI/);
  assert.throws(() => validateProfile({ city: 'Delhi', aqi: -1 }), /Manual India AQI/);
  assert.throws(() => validateProfile({ city: 'Delhi', time: '2026-11-29' }), /Invalid reading timestamp/);
  assert.throws(() => validateProfile({ city: 'Delhi', fuel: 'nuclear' }), /Invalid cooking fuel/);
  assert.throws(() => validateProfile({ city: 'Delhi', budget: 'unlimited' }), /Invalid budget/);
  assert.throws(() => validateProfile({ city: 'Delhi', vulnerableGroups: ['aliens'] }), /Invalid vulnerable group/);
});

test('lib/store.mjs sqlite and memory implementations maintain API parity', () => {
  const sqliteStore = createStore(':memory:');
  const memStore = createStore(':memory:', { forceMemory: true });

  try {
    for (const store of [sqliteStore, memStore]) {
      assert.equal(store.getProfile('s1'), undefined);
      store.insertProfile('s1', '{"city":"Delhi"}', '{}', '[]');
      assert.deepEqual({ ...store.getProfile('s1') }, {
        settings: '{"city":"Delhi"}',
        checklist: '{}',
        pledges: '[]'
      });

      store.updateSettings('{"city":"Patna"}', 's1');
      store.updateChecklist('{"date":"2026-11-29","completed":["outdoor"]}', 's1');
      store.updatePledges('["rwa_no_idling"]', 's1');
      assert.equal(store.getProfile('s1').settings, '{"city":"Patna"}');
      assert.equal(store.getProfile('s1').pledges, '["rwa_no_idling"]');

      const t1 = store.addTrip('s1', '2026-11-29T08:00:00.000Z', JSON.stringify({ delta: 2.5, km: 15 }));
      const t2 = store.addTrip('s1', '2026-11-29T09:00:00.000Z', JSON.stringify({ delta: 1.5, km: 5 }));
      const trips = store.listTrips('s1');
      assert.equal(trips.length, 2);
      assert.equal(trips[0].id, Number(t2.lastInsertRowid));

      const agg = store.tripStatsAgg('s1');
      assert.equal(Number(agg.count), 2);
      assert.ok(Math.abs(Number(agg.totalAvoidedKg) - 4.0) < 1e-6);
      assert.ok(Math.abs(Number(agg.totalKm) - 20) < 1e-6);

      assert.equal(store.deleteTripById(Number(t1.lastInsertRowid), 'other').changes, 0);
      assert.equal(store.deleteTripById(Number(t1.lastInsertRowid), 's1').changes, 1);
      assert.equal(Number(store.tripStatsAgg('s1').count), 1);

      store.clearTrips('s1');
      assert.equal(store.listTrips('s1').length, 0);
    }
  } finally {
    sqliteStore.close();
    memStore.close();
  }
});

test('static HTML/CSS/JS assertions enforce ARIA, Leaflet SRI, module entrypoint, DOM ID parity, and zero innerHTML', () => {
  const html = readFileSync('public/index.html', 'utf8');
  const css = [
    readFileSync('public/style.css', 'utf8'),
    readFileSync('public/css/tokens.css', 'utf8'),
    readFileSync('public/css/layout.css', 'utf8'),
    readFileSync('public/css/features.css', 'utf8'),
    readFileSync('public/css/responsive.css', 'utf8')
  ].join('\n');

  assert.match(html, /<script type="module" src="app\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="css\/tokens\.css">/);
  assert.match(html, /<link rel="stylesheet" href="css\/responsive\.css">/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /role="tab"/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /id="toast"\s+role="status"/);

  // Accessibility: top-level header/footer outside main, single h1, labelled file input, aria-hidden canvas
  assert.equal((html.match(/<h1\b/g) || []).length, 1, 'Expected exactly one <h1> heading');
  assert.ok((html.match(/<h2\b/g) || []).length >= 10, 'Expected section <h2> headings across views');
  assert.match(html, /<canvas id="sky" aria-hidden="true">/);
  assert.match(html, /<input type="file" id="offImport"[^>]*aria-label="Import field pack JSON file"/);
  assert.match(html, /id="aiPanel"[^>]*\binert\b/);
  assert.match(html, /id="tlRead"[^>]*aria-live="polite"/);
  assert.match(html, /tabindex="0"[^>]*data-tier="all"/);
  const mainStart = html.indexOf('<main ');
  const mainEnd = html.indexOf('</main>');
  const headerIdx = html.indexOf('<header class="site-header">');
  const footerIdx = html.indexOf('<footer class="foot">');
  assert.ok(headerIdx !== -1 && headerIdx < mainStart, '<header> landmark must precede <main>');
  assert.ok(footerIdx !== -1 && footerIdx > mainEnd, '<footer> landmark must follow </main>');

  // Both Leaflet CSS and JS must carry valid sha256 SRI and crossorigin="anonymous"
  assert.match(
    html,
    /<link rel="stylesheet" href="https:\/\/unpkg\.com\/leaflet@1\.9\.4\/dist\/leaflet\.css" integrity="sha256-[A-Za-z0-9+/=]{43,44}" crossorigin="anonymous">/
  );
  assert.match(
    html,
    /<script defer src="https:\/\/unpkg\.com\/leaflet@1\.9\.4\/dist\/leaflet\.js" integrity="sha256-[A-Za-z0-9+/=]{43,44}" crossorigin="anonymous"><\/script>/
  );

  // CSS accessibility & mobile polish tokens
  assert.match(css, /--text-2:\s*rgba\(27,\s*30,\s*36,\s*0\.76\)/);
  assert.match(css, /--text-3:\s*rgba\(27,\s*30,\s*36,\s*0\.62\)/);
  assert.match(css, /:focus-visible\s*\{[^}]*#8a5c08/);
  assert.match(css, /\.ai-msg-box input\s*\{[^}]*padding:\s*4px 8px 4px 0/);

  // Strict security checks: zero innerHTML, zero window.confirm(), zero inline style= attrs, zero dynamic new RegExp in qa checks
  const htmlIds = new Set([...html.matchAll(/\bid=['"]([^'"]+)['"]/g)].map(m => m[1]));
  const jsFiles = ['public/app.js', ...readdirSync('public/js').filter(f => f.endsWith('.js')).map(f => 'public/js/' + f)];
  for (const file of jsFiles) {
    const src = readFileSync(file, 'utf8');
    assert.equal(/\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(/.test(src), false, `${file} must not use innerHTML`);
    assert.equal(/\bconfirm\s*\(/.test(src), false, `${file} must not use blocking window.confirm()`);
    assert.equal(/setAttribute\(\s*['"]style['"]|\bstyle\s*:/.test(src), false, `${file} must not set inline style attributes`);
    for (const m of src.matchAll(/\$\(['"]([^'"]+)['"]\)/g)) {
      assert.ok(htmlIds.has(m[1]), `${file} references missing DOM ID #${m[1]}`);
    }
  }

  // Request handlers in lib/qa.mjs must avoid per-request new RegExp compilation
  const qaSrc = readFileSync('lib/qa.mjs', 'utf8');
  const qaFnPart = qaSrc.slice(qaSrc.indexOf('export function checkSafetyGuardrails'));
  assert.equal(/new\s+RegExp\b/.test(qaFnPart), false, 'Request-time functions in lib/qa.mjs must not construct new RegExp');
});
