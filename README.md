# Saans — GenAI-Powered Winter Smog Assistant (v2)

**Saans** transforms air quality readings and household profiles into personalized, scientifically grounded daily decisions — balancing **personal exposure** (what you breathe) against **environmental emissions** (what you contribute).

Built with a zero-dependency modular full-stack architecture (**Node.js 24+ ESM**, built-in `node:sqlite` with serverless memory fallback, native HTML/CSS/SVG/JS modules, Leaflet + Esri ArcGIS map tiles, Open-Meteo/CAMS feeds, and the Google Gemini API), Saans runs reliably offline out of the box and deploys seamlessly to Vercel.

---

## Quick Start

1. Ensure **Node.js 24 or newer** is installed (`node -v`).
2. Copy `.env.example` to `.env` if you want to enable optional live Gemini synthesis (`GEMINI_API_KEY`) or live forecasts (`LIVE_FORECAST=1`).
3. Run syntax checks and the automated test suite:
   ```bash
   npm run check
   npm test
   ```
   *(Or `node --test`.)*
4. Start the local server:
   ```bash
   npm start
   ```
   *(Or `node --env-file-if-exists=.env server.mjs`.)*
5. Open [http://localhost:3000](http://localhost:3000).

No `npm install` or external build step is required. SQLite automatically initializes `data/saans.sqlite` locally.

---

## Key Features

- **Air Quality Dashboard (`Now`)**: CPCB 6-band scale & semicircular gauge across **38 built-in Indian cities** (plus 14 common aliases and live Open-Meteo geocoding search), manual CPCB AQI override with 2-hour staleness detection, scrubbable 24-hour PM2.5 curve (`Demo` or `Live` CAMS), condition wheel, 4-block daily routine, and 5 persistent daily action cards.
- **Interactive Smog Map & Alerts (`Smog Map`)**: Esri ArcGIS basemaps (`Street`, `Terrain`, `Satellite`) loaded via SHA-256 Subresource Integrity (SRI) with clickable CPCB station pins, multi-factor smog signals, and an interactive SVG schematic fallback when offline.
- **Indoor Air Advisor (`Indoor Air`)**: Clean-air readiness donut chart and tiered recommendations (`₹0 Habits`, `Low-Cost / DIY`, `Appliances`) tailored to cooking fuel, exhaust, HEPA purifiers, masks, and AC.
- **Sustainable Commute Calculator & Tracker (`Commute`)**:
  - Deterministic India GHG Program operating CO₂ math (daily, 22-day monthly, 240-day annual) across 9 modes and carpool occupancy (`1–7`).
  - Dual-impact **smog exposure trade-off warnings** when zero-emission open travel (e.g., cycling) increases inhaled PM2.5 during Poor/Severe AQI.
  - Interactive comparison bar chart, CO₂ donut chart, and persistent SQLite/session trip log with two-step inline clear confirmation.
- **Ask Saans Assistant (Gemini + Guardrails + Voice I/O)**:
  - Synthesizes concise JSON guidance grounded strictly in non-PII household air context and reviewed scientific baselines via **Google Gemini** (`gemini-flash-latest` with fallback to `gemini-3.8-flash` and `gemini-3.5-flash-lite`), configurable via server `GEMINI_API_KEY` or the in-drawer **API KEY** bar (`sessionStorage` only).
  - Protected by deterministic medical safety guardrails, an off-topic & prompt-injection scope guard (`checkDomainRelevance`), a per-session/IP sliding-window rate limiter (`12 req/min`), and offline fallback (`answerQuestionOffline` + on-device cache).
- **Community Clean-Air Action & Hotspot Reporter (`Community`)**: Templates for `RWA`, `School`, and `Workplace` with clipboard copy / `.txt` export plus local 3 km hotspot reporting.
- **Offline Field Pack & Accessibility**: JSON snapshot save/export/import, `localStorage` offline boot cache + `#netBanner` reconnect banner, responsive mobile layout (`390×844` verified), and full WCAG 2.1 AA landmarks, headings (`<h1>`/`<h2>`/`<h3>`), ARIA tablists, roving `tabindex`, `Escape` focus return, and keyboard curve scrubbing.

---

## Architecture

- **Backend (`server.mjs`, `api/index.mjs`, `lib/`)**:
  - `server.mjs` — Lean HTTP/Vercel router and handler composition.
  - `lib/http.mjs` — Strict security headers (`HSTS`, `CSP`, `COOP`, `CORP`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `X-Permitted-Cross-Domain-Policies`, `Origin-Agent-Cluster`), CSRF checks, safe recursive asset loader with ETag `304`, streaming 16 KB body limit, and rate limiters.
  - `lib/ai.mjs` — Gemini/OpenAI API adapters, JSON fence stripping, and fallback cascade.
  - `lib/qa.mjs` & `lib/engine.mjs` — Safety guardrails, scope guard, topic classifier, offline Q&A, forecast analysis, daily planner, and indoor advisor.
  - `lib/forecast.mjs` — Profile validation, 15-minute live CAMS cache, and Open-Meteo geocoding.
  - `lib/calculator.mjs`, `lib/data.mjs`, `lib/store.mjs` — India GHG emission factors, 38-city dataset, and SQLite/memory storage adapter.
- **Frontend (`public/`)**:
  - Modular browser ES modules (`public/app.js` + `public/js/{state,api,sky,charts,map,assistant,search,views,views-now,views-indoor,views-commute,views-community}.js`).
  - Modular CSS (`public/css/{tokens,layout,features,responsive}.css`).

---

## Optional Live Integrations

Copy `.env.example` to `.env` and restart (or set in **Vercel Project Settings → Environment Variables**):

- `LIVE_FORECAST=1` — Fetches 24-hour PM2.5 forecasts from **Open-Meteo / CAMS** (`Asia/Kolkata`).
- `GEMINI_API_KEY=...` — Enables server-side **Google Gemini API** synthesis (`GEMINI_MODEL=gemini-flash-latest` default, fallback to `gemini-3.8-flash` & `gemini-3.5-flash-lite`). Users can also click **API KEY** inside **Ask Saans** to supply a per-tab key (`sessionStorage` + `x-gemini-api-key` header).
- `OPENAI_API_KEY=...` — Optional fallback **OpenAI Responses API** (`OPENAI_MODEL=gpt-4.1-mini`).
- `AI_RATE_LIMIT_MAX=12` & `AI_RATE_LIMIT_WINDOW_MS=60000` — Sliding-window rate limit for `/api/ask`.
- `API_RATE_LIMIT_MAX=60` — Sliding-window rate limit for `/api/geocode` & `/api/forecast?force=1`.
- `PORT=3000` — Local server port.
