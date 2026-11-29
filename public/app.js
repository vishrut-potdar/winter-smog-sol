'use strict';

const $ = id => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';

const state = {
  meta: null,
  session: null,
  lastImpact: null,
  indoorTier: 'all',
  audience: 'rwa',
  liveForecast: false,
  scrubIdx: null,
  messages: [],
  dismissedNotifs: false,
  hotspotType: 'Waste Burning',
  hotspotSev: 2,
  hotspots: JSON.parse(localStorage.getItem('saans_hotspots') || '[]'),
  snapshots: JSON.parse(localStorage.getItem('saans_snapshots') || '[]'),
  basemap: 'street',
  online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  usingCache: false,
  booted: false,
  eventsBound: false
};

let forecastAbort;
let impactAbort;
let askAbort;
let geocodeAbort;
let geocodeTimer;
let leafletMap = null;
let leafletTileLayer = null;
let leafletMarkers = [];
let tileErrorCount = 0;

const CACHE_META_KEY = 'saans_cached_meta';
const CACHE_SESSION_KEY = 'saans_cached_session';
const CACHE_TIME_KEY = 'saans_cached_at';

function saveOfflineCache(meta, session) {
  if (!meta || !session) return;
  try {
    localStorage.setItem(CACHE_META_KEY, JSON.stringify(meta));
    localStorage.setItem(CACHE_SESSION_KEY, JSON.stringify(session));
    localStorage.setItem(
      CACHE_TIME_KEY,
      new Date().toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }) + ' IST'
    );
  } catch {
    // Ignore storage quota errors cleanly
  }
}

function loadOfflineCache() {
  try {
    const meta = JSON.parse(localStorage.getItem(CACHE_META_KEY) || 'null');
    const session = JSON.parse(localStorage.getItem(CACHE_SESSION_KEY) || 'null');
    const savedAt = localStorage.getItem(CACHE_TIME_KEY) || 'earlier';
    if (meta?.cities && session?.profile?.city) return { meta, session, savedAt };
  } catch {}
  return null;
}

function setConnectionState(mode, customMsg = '') {
  const banner = $('netBanner');
  if (!banner) return;
  if (mode === 'online') {
    state.online = true;
    state.usingCache = false;
    banner.hidden = true;
    banner.classList.remove('offline', 'error');
    return;
  }
  state.online = mode !== 'offline';
  banner.classList.remove('offline', 'error');
  banner.classList.add(mode === 'offline' ? 'offline' : 'error');
  const city = state.session?.profile?.city;
  $('netMsg').textContent =
    customMsg ||
    (mode === 'offline'
      ? city
        ? `Offline — Mobile data or network unavailable. Showing cached data for ${city}; live updates resume when back online.`
        : 'Offline — No network connection. Check mobile data or Wi-Fi and tap Retry.'
      : 'Could not reach the Saans server. Showing last available data.');
  banner.hidden = false;
}

const BAND_COLORS = {
  good: '#4e9a3b',
  satisfactory: '#6d9a2e',
  moderate: '#b8940d',
  poor: '#c97b22',
  'very-poor': '#c74a35',
  severe: '#8f2f52'
};

const CATEGORICAL_COLORS = ['#a06f10', '#46748c', '#4e9a3b', '#c97b22', '#8f2f52'];

const HOTSPOT_TYPES = [
  'Waste Burning',
  'Leaf Bonfire',
  'Construction Dust',
  'Vehicle Idling',
  'Diesel Generator',
  'Biomass Smoke'
];

const BASEMAPS = {
  street: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
  terrain: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
  satellite: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
};

async function api(path, method = 'GET', body, signal, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const reqSignal = signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined);

  let res;
  try {
    res = await fetch('/api/' + path, {
      method,
      signal: reqSignal,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
  } catch (err) {
    if (err?.name === 'AbortError' && signal?.aborted) throw err;
    const isOff = typeof navigator !== 'undefined' && navigator.onLine === false;
    const netErr = new Error(
      isOff
        ? 'You are offline — check mobile data or Wi-Fi.'
        : 'Connection timed out or server unreachable.'
    );
    netErr.isNetwork = true;
    setConnectionState(isOff ? 'offline' : 'error');
    throw netErr;
  }

  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }

  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status}).`);
    err.status = res.status;
    if (data.retryAfterSeconds) err.retryAfterSeconds = data.retryAfterSeconds;
    throw err;
  }

  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    if (!state.online || state.usingCache || !$('netBanner')?.hidden) {
      setConnectionState('online');
    }
  }
  return data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function svgEl(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function sourceLink(source) {
  const a = document.createElement('a');
  a.href = source.url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = (source.short || source.name) + ' ↗';
  return a;
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._tm);
  toast._tm = setTimeout(() => t.classList.remove('show'), 2600);
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getCompletedIds() {
  const cl = state.session?.checklist;
  if (!cl || cl.date !== todayKey() || !Array.isArray(cl.completed)) return [];
  return cl.completed;
}

/* ================= ATMOSPHERIC SKY CANVAS + GRAIN ================= */
const SKY = { W: 0, H: 0, dpr: 1, clouds: [], ridges: [], animId: null };

function initGrain() {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 96;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(96, 96);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = Math.floor(Math.random() * 255);
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 28;
  }
  ctx.putImageData(img, 0, 0);
  $('grain').style.backgroundImage = `url(${c.toDataURL()})`;
}

function buildSkyScene() {
  SKY.dpr = Math.min(2, window.devicePixelRatio || 1);
  SKY.W = window.innerWidth;
  SKY.H = window.innerHeight;
  const c = $('sky');
  c.width = SKY.W * SKY.dpr;
  c.height = SKY.H * SKY.dpr;

  SKY.ridges = [0.62, 0.7, 0.78].map((baseY, layer) => {
    const pts = [];
    const steps = 16;
    for (let i = 0; i <= steps; i++) {
      const x = (i / steps) * SKY.W;
      const bump = Math.sin(i * 0.9 + layer * 2.1) * (18 - layer * 4) + Math.cos(i * 1.7 + layer) * 10;
      pts.push({ x, y: SKY.H * baseY + bump });
    }
    return pts;
  });

  SKY.clouds = Array.from({ length: 7 }, (_, i) => ({
    x: (i / 7) * SKY.W,
    y: SKY.H * (0.14 + (i % 3) * 0.11),
    w: 160 + (i % 4) * 55,
    h: 34 + (i % 3) * 12,
    v: 0.14 + (i % 3) * 0.06
  }));
}

function drawSkyFrame(t = 0) {
  const c = $('sky');
  const ctx = c.getContext('2d');
  const { W, H, dpr } = SKY;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const aqi = state.session?.reading?.value ?? 250;
  const severe = aqi > 300;
  const poor = aqi > 180;

  const topCol = severe ? '#c9c1b4' : poor ? '#d4cfc5' : '#ced8df';
  const midCol = severe ? '#ddd2bf' : poor ? '#e6dfd0' : '#e6e4dc';
  const botCol = severe ? '#e6dbc8' : '#edece7';

  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, topCol);
  g.addColorStop(0.55, midCol);
  g.addColorStop(1, botCol);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // Soft sun / haze halo
  const sx = W * 0.78;
  const sy = H * 0.22;
  const halo = ctx.createRadialGradient(sx, sy, 4, sx, sy, severe ? 220 : 180);
  halo.addColorStop(0, severe ? 'rgba(234,178,74,0.34)' : 'rgba(255,244,214,0.65)');
  halo.addColorStop(1, 'rgba(234,178,74,0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, W, H);

  // Drifting haze / clouds
  for (const cl of SKY.clouds) {
    cl.x = (cl.x + cl.v) % (W + 240);
    const drawX = cl.x - 120;
    const cg = ctx.createRadialGradient(drawX, cl.y, 4, drawX, cl.y, cl.w * 0.65);
    cg.addColorStop(0, severe ? 'rgba(232,223,210,0.42)' : 'rgba(255,255,255,0.45)');
    cg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.ellipse(drawX, cl.y, cl.w, cl.h, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Layered distant ridges
  const ridgeAlphas = [0.06, 0.09, 0.13];
  SKY.ridges.forEach((pts, idx) => {
    ctx.beginPath();
    ctx.moveTo(0, H);
    for (const p of pts) ctx.lineTo(p.x, p.y);
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fillStyle = `rgba(45, 52, 66, ${ridgeAlphas[idx]})`;
    ctx.fill();
  });

  // Calm water shimmer band near bottom
  const waterY = H * 0.84;
  ctx.fillStyle = 'rgba(237, 236, 231, 0.35)';
  ctx.fillRect(0, waterY, W, H - waterY);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
  ctx.lineWidth = 1;
  for (let i = 0; i < 6; i++) {
    const ry = waterY + 12 + i * 14;
    const rx = W * (0.2 + ((i * 0.17 + t * 0.00001) % 0.6));
    ctx.beginPath();
    ctx.moveTo(rx - 40, ry);
    ctx.lineTo(rx + 40, ry);
    ctx.stroke();
  }
}

function startSky() {
  initGrain();
  buildSkyScene();
  window.addEventListener('resize', () => {
    buildSkyScene();
    drawSkyFrame();
  });

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  drawSkyFrame(0);
  if (!reduced) {
    const tick = ts => {
      drawSkyFrame(ts);
      SKY.animId = requestAnimationFrame(tick);
    };
    SKY.animId = requestAnimationFrame(tick);
  }
}

/* ================= TAB ROUTER & CLOCK ================= */
function switchTab(tabId) {
  for (const sec of document.querySelectorAll('.tab')) {
    sec.classList.toggle('on', sec.id === 'tab-' + tabId);
  }
  for (const link of document.querySelectorAll('.nav-links a[data-tab]')) {
    link.classList.toggle('active', link.dataset.tab === tabId);
  }
  if (tabId === 'radar' && state.meta && state.session) {
    setTimeout(() => renderRadarMap(), 50);
  }
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function startClock() {
  const update = () => {
    $('clock').textContent = new Date().toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour12: false
    });
    $('footUp').textContent =
      'UPDATED ' +
      new Date().toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }) +
      ' · ASIA/KOLKATA';
  };
  update();
  setInterval(update, 1000);
}

/* ================= NOTIFICATIONS & CITY SEARCH ================= */
function collectNotifications() {
  const { reading, forecast, profile } = state.session;
  const items = [];

  if (reading.value > 300) {
    items.push({
      title: `${reading.band.label} Air Quality in ${profile.city} (AQI ${reading.value})`,
      body: 'Avoid outdoor exertion and seal outer windows during peak morning/evening inversions.',
      time: 'ACTIVE ALERT',
      tab: 'now'
    });
  } else if (reading.value > 200) {
    items.push({
      title: `Poor Air Quality Advisory (${reading.value})`,
      body: 'Sensitive groups should move strenuous activities indoors.',
      time: 'ADVISORY',
      tab: 'now'
    });
  }

  if (reading.stale) {
    items.push({
      title: 'Manual CPCB reading is stale',
      body: 'Timestamp is older than 2 hours. Enter a fresh local CPCB reading.',
      time: 'STALE ENTRY',
      tab: 'now'
    });
  }

  if (forecast?.peakSlot) {
    items.push({
      title: `Peak Inversion Window around ${forecast.peakSlot.label}`,
      body: `Expected PM2.5 ~${Math.round(forecast.peakSlot.pm)} µg/m³. Cleanest window near ${forecast.bestSlot?.label || '14:00'}.`,
      time: 'FORECAST',
      tab: 'now'
    });
  }

  if (state.lastImpact?.exposure?.tradeoffWarning) {
    items.push({
      title: 'Commute Exposure Trade-off Detected',
      body: state.lastImpact.exposure.tradeoffWarning,
      time: 'DUAL IMPACT',
      tab: 'commute'
    });
  }

  for (const h of state.hotspots.slice(0, 4)) {
    items.push({
      title: `${h.type} (${h.sevLabel}) · ${h.city}`,
      body: h.note || 'Reported in local 3 km community fence.',
      time: h.time,
      tab: 'community'
    });
  }

  return items;
}

function renderNotifications() {
  const items = state.dismissedNotifs ? [] : collectNotifications();
  const badge = $('bellBadge');
  badge.textContent = String(items.length);
  badge.hidden = items.length === 0;
  $('navAlertDot').hidden = state.session.reading.value <= 200;

  if (!items.length) {
    $('notifList').replaceChildren(el('div', 'n-empty', 'No active alerts.'));
    return;
  }

  const nodes = items.map(item => {
    const box = el('div', 'n-item');
    box.style.cursor = 'pointer';
    box.addEventListener('click', () => {
      $('notifPanel').classList.remove('open');
      switchTab(item.tab);
    });
    box.append(el('div', 'a-time', item.time), el('div', 'a-t', item.title), el('div', 'a-b', item.body));
    return box;
  });
  $('notifList').replaceChildren(...nodes);
}

let searchMatches = [];
let searchHl = 0;

function getLocalCityMatches(q) {
  const results = [];
  const seen = new Set();
  const aliasTarget = state.meta.aliases?.[q];
  if (aliasTarget && state.meta.cities[aliasTarget]) {
    const info = state.meta.cities[aliasTarget];
    results.push({ name: aliasTarget, region: info.region, lat: info.lat, lon: info.lon, demoAqi: info.demoAqi, builtIn: true });
    seen.add(aliasTarget.toLowerCase());
  }
  for (const [name, info] of Object.entries(state.meta.cities)) {
    if (seen.has(name.toLowerCase())) continue;
    if (!q || name.toLowerCase().includes(q) || info.region.toLowerCase().includes(q)) {
      results.push({ name, region: info.region, lat: info.lat, lon: info.lon, demoAqi: info.demoAqi, builtIn: true });
      seen.add(name.toLowerCase());
    }
  }
  return results;
}

function drawSearchDropdown(list) {
  searchMatches = list;
  searchHl = 0;
  if (!searchMatches.length) {
    $('searchList').replaceChildren(el('div', 'n-empty', 'No matching city.'));
    return;
  }
  const items = searchMatches.map((item, idx) => {
    const btn = el('button', 's-item' + (idx === searchHl ? ' hl' : ''));
    btn.type = 'button';
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', async e => {
      e.preventDefault();
      $('searchList').classList.remove('show');
      $('searchInput').value = '';
      $('searchInput').blur();
      await switchCity(item.name, item.builtIn ? null : item);
    });
    const left = el('div');
    left.append(el('div', 'a-t', item.name), el('div', 'a-time', item.region));
    btn.append(left, el('span', 'a-time', item.builtIn ? `AQI ${item.demoAqi}` : 'Search'));
    return btn;
  });
  $('searchList').replaceChildren(...items);
}

function renderCitySearch(query = '') {
  const q = query.trim().toLowerCase();
  const local = getLocalCityMatches(q);
  drawSearchDropdown(local);

  clearTimeout(geocodeTimer);
  geocodeAbort?.abort();
  if (q.length < 2) return;

  geocodeTimer = setTimeout(async () => {
    geocodeAbort = new AbortController();
    try {
      const data = await api('geocode?q=' + encodeURIComponent(query.trim()), 'GET', undefined, geocodeAbort.signal);
      if (!geocodeAbort.signal.aborted && Array.isArray(data.results) && data.results.length) {
        drawSearchDropdown(data.results);
      }
    } catch {
      // Keep local matches if offline or aborted
    }
  }, 240);
}

async function switchCity(city, customCity = null) {
  if (!state.session) {
    toast('Offline — city switching requires a connection.');
    return;
  }
  try {
    const nextProfile = {
      ...state.session.profile,
      city,
      customCity: customCity
        ? { name: customCity.name, lat: customCity.lat, lon: customCity.lon, region: customCity.region, demoAqi: customCity.demoAqi }
        : null,
      aqi: null,
      time: ''
    };
    state.session = await api('profile', 'PUT', nextProfile);
    saveOfflineCache(state.meta, state.session);
    state.dismissedNotifs = false;
    state.scrubIdx = null;
    if (state.messages.length === 1 && state.messages[0].role === 'bot') {
      state.messages = [];
    }
    syncCommuteDefaults();
    renderAll();
    if ($('tab-radar').classList.contains('on')) {
      renderRadarMap();
    }
    if (state.liveForecast) {
      await refreshForecast({ force: true, silent: true });
    }
    calculateImpact();
    toast(`Switched to ${city}`);
  } catch (err) {
    toast(err?.isNetwork ? 'Offline — cannot switch city until back online.' : (err?.message || 'Could not switch city.'));
  }
}

/* ================= SHARED SVG DONUT BUILDER ================= */
function buildDonutChart({ size = 164, strokeWidth = 22, slices, centerBig, centerSub, ariaLabel }) {
  const svg = svgEl('svg', {
    viewBox: `0 0 ${size} ${size}`,
    width: size,
    height: size,
    role: 'img',
    'aria-label': ariaLabel
  });
  const cx = size / 2;
  const cy = size / 2;
  const r = (size - strokeWidth) / 2;
  const circ = 2 * Math.PI * r;
  const total = slices.reduce((acc, s) => acc + Math.max(0, s.value), 0) || 1;

  svg.append(
    svgEl('circle', {
      cx,
      cy,
      r,
      fill: 'none',
      stroke: 'rgba(27,30,36,0.1)',
      'stroke-width': strokeWidth
    })
  );

  let offset = 0;
  for (const slice of slices) {
    if (slice.value <= 0) continue;
    const len = (slice.value / total) * circ;
    const seg = svgEl('circle', {
      cx,
      cy,
      r,
      fill: 'none',
      stroke: slice.color,
      'stroke-width': strokeWidth,
      'stroke-dasharray': `${len} ${circ}`,
      'stroke-dashoffset': -offset,
      transform: `rotate(-90 ${cx} ${cy})`
    });
    seg.append(svgEl('title', {}, `${slice.label}: ${slice.display || slice.value}`));
    svg.append(seg);
    offset += len;
  }

  svg.append(
    svgEl(
      'text',
      { x: cx, y: centerSub ? cy - 2 : cy + 6, 'text-anchor': 'middle', fill: '#1b1e24', 'font-size': 21, 'font-weight': 700 },
      centerBig
    )
  );
  if (centerSub) {
    svg.append(
      svgEl(
        'text',
        { x: cx, y: cy + 15, 'text-anchor': 'middle', fill: 'rgba(27,30,36,0.58)', 'font-size': 10.5, 'font-weight': 600 },
        centerSub
      )
    );
  }

  const legend = el('div', 'pie-legend');
  for (const slice of slices) {
    const row = el('div', 'legend-row');
    const left = el('span', 'legend-label');
    const sw = el('span', 'legend-swatch');
    sw.style.backgroundColor = slice.color;
    left.append(sw, el('span', '', slice.label));
    row.append(left, el('strong', '', slice.display || `${Math.round(slice.value)}%`));
    legend.append(row);
  }

  return [svg, legend];
}

/* ================= TAB 1: NOW ================= */
function renderHero() {
  const { profile, reading, forecast } = state.session;
  const { vulnerableGroups, modes } = state.meta;
  const bandCol = BAND_COLORS[reading.band.key] || '#8f2f52';

  $('tCity').textContent = profile.city;
  $('tSub').textContent = `${reading.cityInfo.region} · India`;
  $('tDate').textContent = reading.manual
    ? reading.stale
      ? 'MANUAL CPCB ENTRY (STALE) · ASIA/KOLKATA'
      : 'MANUAL CPCB STATION · ASIA/KOLKATA'
    : 'WINTER SMOG DEMO · ASIA/KOLKATA';

  $('tAqi').textContent = reading.value;
  $('tBandBadge').textContent = reading.band.label;
  $('tBandBadge').style.backgroundColor = bandCol;
  $('tBandBadge').style.color = '#ffffff';

  const groups = (profile.vulnerableGroups || [])
    .map(g => vulnerableGroups[g]?.split(' ')[0])
    .filter(Boolean);
  const fuelMap = { gas: 'Gas', electric: 'Electric', solid: 'Solid fuel' };
  $('tHousehold').textContent = [
    groups.length ? groups.join(', ') : 'General household',
    modes[profile.commute]?.label || profile.commute,
    fuelMap[profile.fuel] || profile.fuel,
    profile.purifier ? 'HEPA purifier' : 'No HEPA'
  ].join(' · ');

  $('readNote').textContent = reading.manual
    ? reading.stale
      ? 'Entered reading is over 2 hours old or missing timestamp. Check live CPCB.'
      : 'CPCB reading · ' + new Date(reading.ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST'
    : 'Simulated winter smog scenario · ' + reading.band.summary;

  $('tHiLo').textContent = `Best ${forecast.bestSlot?.label || '14:00'} · Peak ${forecast.peakSlot?.label || '06:00'}`;
}

function catmullRomPath(pts) {
  if (pts.length < 2) return '';
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function renderTimeline(data) {
  const rows = data.rows || [];
  $('nowSum').textContent = data.windowAdvice || '';
  if (!rows.length) return;

  const svg = $('tlSvg');
  const w = 1040;
  const h = 224;
  const padL = 46;
  const padR = 30;
  const padT = 36;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const maxPm = Math.max(40, Math.ceil(Math.max(...rows.map(r => r.pm)) / 50) * 50);

  const pts = rows.map((r, i) => ({
    ...r,
    x: padL + (rows.length === 1 ? plotW / 2 : (i / (rows.length - 1)) * plotW),
    y: padT + plotH - (r.pm / maxPm) * plotH
  }));

  const children = [];
  // Baseline & horizontal grid
  for (let i = 0; i <= 3; i++) {
    const y = padT + (plotH / 3) * i;
    const val = Math.round(maxPm * (1 - i / 3));
    children.push(
      svgEl('line', { x1: padL, y1: y, x2: w - padR, y2: y, stroke: 'rgba(27,30,36,0.09)', 'stroke-width': 1 }),
      svgEl('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', fill: 'rgba(27,30,36,0.45)', 'font-size': 10 }, String(val))
    );
  }

  // Soft amber fill under curve + stroke
  const curveD = catmullRomPath(pts);
  const areaD = `${curveD} L ${pts[pts.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
  children.push(
    svgEl('path', { d: areaD, fill: 'rgba(234,178,74,0.16)' }),
    svgEl('path', { d: curveD, fill: 'none', stroke: '#c78b18', 'stroke-width': 2.6, 'stroke-linecap': 'round' })
  );

  // Best & Peak markers + x-axis ticks
  const bestPm = data.bestSlot?.pm;
  const peakPm = data.peakSlot?.pm;
  for (const pt of pts) {
    const isBest = pt.pm === bestPm;
    const isPeak = pt.pm === peakPm;
    const dotCol = isBest ? '#4e9a3b' : isPeak ? '#c74a35' : '#a06f10';
    children.push(
      svgEl('circle', { cx: pt.x, cy: pt.y, r: isBest || isPeak ? 5 : 3.5, fill: dotCol, stroke: '#fff', 'stroke-width': 1.5 }),
      svgEl('text', { x: pt.x, y: h - 10, 'text-anchor': 'middle', fill: isBest ? '#2f6920' : 'rgba(27,30,36,0.55)', 'font-size': 10.5, 'font-weight': isBest ? '700' : '500' }, pt.label)
    );
  }

  const activeIdx = state.scrubIdx !== null && pts[state.scrubIdx] ? state.scrubIdx : 0;
  const activePt = pts[activeIdx];

  // Playhead line + dot
  const playLine = svgEl('line', { x1: activePt.x, y1: padT - 10, x2: activePt.x, y2: padT + plotH, stroke: 'rgba(160,111,16,0.55)', 'stroke-width': 1.5, 'stroke-dasharray': '3 3' });
  const playRing = svgEl('circle', { cx: activePt.x, cy: activePt.y, r: 7, fill: '#eab24a', stroke: '#fff', 'stroke-width': 2 });
  children.push(playLine, playRing);

  svg.replaceChildren(...children);

  const updateScrubUI = idx => {
    const p = pts[idx];
    if (!p) return;
    const leftPct = (p.x / w) * 100;
    $('tlChip').style.left = `clamp(64px, ${leftPct}%, calc(100% - 64px))`;
    $('tlChip').replaceChildren(
      el('b', '', `${Math.round(p.pm)} µg/m³`),
      el('span', '', p.label + ' IST')
    );

    const readNode = $('tlRead');
    readNode.replaceChildren(
      el('span', 'livedot'),
      el('span', '', state.scrubIdx === null ? 'LIVE · ' : 'SCRUB · '),
      el('b', '', `${Math.round(p.pm)} µg/m³ · ${p.label}`)
    );
    $('tScrub').textContent = state.scrubIdx !== null ? `${p.label} · ${Math.round(p.pm)} µg/m³` : '';
    $('tScrub').classList.toggle('show', state.scrubIdx !== null);
    $('nowBtn').classList.toggle('show', state.scrubIdx !== null);
  };

  updateScrubUI(activeIdx);

  const pickNearest = clientX => {
    const rect = svg.getBoundingClientRect();
    const xSvg = ((clientX - rect.left) / rect.width) * w;
    let bestI = 0;
    let bestDist = Infinity;
    pts.forEach((p, idx) => {
      const d = Math.abs(p.x - xSvg);
      if (d < bestDist) {
        bestDist = d;
        bestI = idx;
      }
    });
    state.scrubIdx = bestI;
    const p = pts[bestI];
    playLine.setAttribute('x1', p.x);
    playLine.setAttribute('x2', p.x);
    playRing.setAttribute('cx', p.x);
    playRing.setAttribute('cy', p.y);
    updateScrubUI(bestI);
  };

  svg.onpointerdown = e => {
    svg.setPointerCapture(e.pointerId);
    pickNearest(e.clientX);
  };
  svg.onpointermove = e => {
    if (e.buttons > 0 || e.pointerType === 'mouse') pickNearest(e.clientX);
  };
}

function renderAirPanel() {
  const { reading, forecast, indoor } = state.session;
  const val = reading.value;
  const bandCol = BAND_COLORS[reading.band.key] || '#8f2f52';

  $('readingSourceTag').textContent = reading.manual ? 'CPCB MANUAL' : 'DEMO SCENARIO';
  $('aqiNum').textContent = val;
  $('aqiCat').textContent = reading.band.label.toUpperCase();
  $('aqiCat').style.color = bandCol;
  $('aqiAdv').textContent = reading.band.summary;

  // Semicircular 6-segment CPCB gauge (0 to 500)
  const gSvg = $('gaugeSvg');
  const cx = 120;
  const cy = 114;
  const r = 88;
  const segments = [
    { from: 0, to: 50, color: '#4e9a3b' },
    { from: 50, to: 100, color: '#84cc16' },
    { from: 100, to: 200, color: '#b8940d' },
    { from: 200, to: 300, color: '#c97b22' },
    { from: 300, to: 400, color: '#c74a35' },
    { from: 400, to: 500, color: '#8f2f52' }
  ];

  const polar = (deg, rad) => {
    const a = (deg * Math.PI) / 180;
    return [cx + Math.cos(a) * rad, cy + Math.sin(a) * rad];
  };

  const gNodes = [];
  for (const s of segments) {
    const startDeg = 180 + (s.from / 500) * 180;
    const endDeg = 180 + (s.to / 500) * 180;
    const [x1, y1] = polar(startDeg + 1, r);
    const [x2, y2] = polar(endDeg - 1, r);
    gNodes.push(
      svgEl('path', {
        d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`,
        fill: 'none',
        stroke: s.color,
        'stroke-width': 11,
        'stroke-linecap': 'round'
      })
    );
  }

  const needleDeg = 180 + (Math.min(500, Math.max(0, val)) / 500) * 180;
  const [nx, ny] = polar(needleDeg, r - 14);
  gNodes.push(
    svgEl('line', { x1: cx, y1: cy, x2: nx.toFixed(1), y2: ny.toFixed(1), stroke: '#1b1e24', 'stroke-width': 2.5, 'stroke-linecap': 'round' }),
    svgEl('circle', { cx, cy, r: 5, fill: '#1b1e24' }),
    svgEl('text', { x: 24, y: 134, fill: 'rgba(27,30,36,0.45)', 'font-size': 9.5 }, '0'),
    svgEl('text', { x: 120, y: 18, 'text-anchor': 'middle', fill: 'rgba(27,30,36,0.45)', 'font-size': 9.5 }, '250'),
    svgEl('text', { x: 216, y: 134, 'text-anchor': 'end', fill: 'rgba(27,30,36,0.45)', 'font-size': 9.5 }, '500')
  );
  gSvg.replaceChildren(...gNodes);

  // Sparkline
  const rows = forecast.rows || [];
  if (rows.length) {
    const sw = 420;
    const sh = 44;
    const maxPm = Math.max(40, ...rows.map(r => r.pm));
    const sPts = rows.map((row, idx) => ({
      x: 8 + (idx / Math.max(1, rows.length - 1)) * (sw - 16),
      y: sh - 6 - (row.pm / maxPm) * (sh - 12)
    }));
    $('sparkSvg').setAttribute('viewBox', `0 0 ${sw} ${sh}`);
    $('sparkSvg').replaceChildren(
      svgEl('polyline', {
        fill: 'none',
        stroke: '#9d4fbd',
        'stroke-width': 2,
        points: sPts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
      })
    );
    $('sparkPeak').textContent = `Peak ${Math.round(forecast.peakSlot?.pm || 0)} µg/m³ · ${forecast.peakSlot?.label || ''}`;
  }

  // 4 Meters
  const pm25Now = Math.round(forecast.rows?.[0]?.pm || val * 0.52);
  const pm10Est = Math.round(pm25Now * 1.45);
  const invPct = Math.min(100, Math.round((val / 500) * 100));
  const meterData = [
    { label: 'PM2.5', val: `${pm25Now} µg/m³`, pct: Math.min(100, (pm25Now / 250) * 100), col: bandCol },
    { label: 'PM10 est.', val: `${pm10Est} µg/m³`, pct: Math.min(100, (pm10Est / 350) * 100), col: '#c97b22' },
    { label: 'Inversion Load', val: `${invPct}%`, pct: invPct, col: '#9d4fbd' },
    { label: 'Indoor Ready', val: `${indoor.readinessScore}%`, pct: indoor.readinessScore, col: '#4e9a3b' }
  ];

  $('meters').replaceChildren(
    ...meterData.map(m => {
      const box = el('div', 'meter');
      const mr = el('div', 'mr');
      mr.append(el('span', '', m.label), el('span', '', m.val));
      const bar = el('div', 'bar');
      const fill = el('i');
      fill.style.width = `${Math.round(m.pct)}%`;
      fill.style.backgroundColor = m.col;
      bar.append(fill);
      box.append(mr, bar);
      return box;
    })
  );
}

function renderConditionWheel() {
  const { profile, reading, forecast, indoor, commuteMatrix } = state.session;
  const bestLabel = forecast.bestSlot?.label || '14:00';
  const poor = !reading.stale && reading.value > 200;
  const baselineExp = commuteMatrix?.rows?.[0]
    ? `${state.meta.modes[profile.commute]?.label || profile.commute}`
    : profile.commute;

  const cards = [
    {
      k: 'Indoor Readiness',
      v: `${indoor.readinessScore}% · ${indoor.readinessLabel}`,
      s: indoor.summary,
      pct: indoor.readinessScore
    },
    {
      k: 'Outdoor Activity',
      v: poor ? 'Shift Indoors' : `Window near ${bestLabel}`,
      s: poor
        ? 'Avoid strenuous outdoor exertion; keep children and sensitive groups indoors.'
        : 'Prefer quieter streets away from traffic during midday dispersion.',
      pct: Math.min(100, (reading.value / 500) * 100)
    },
    {
      k: 'Ventilation Timing',
      v: poor ? 'Keep Sealed at Peaks' : `Cross-Air at ${bestLabel}`,
      s: poor
        ? `Keep windows shut near ${forecast.peakSlot?.label || '06:00'} inversions; air briefly around ${bestLabel} only if haze lifts.`
        : `Open opposite windows for 20 min around ${bestLabel}.`,
      pct: 65
    },
    {
      k: 'Cooking Fuel',
      v: profile.fuel === 'solid' ? 'High Smoke Risk' : profile.fuel === 'gas' ? 'Use Kitchen Exhaust' : 'Low Indoor Smoke',
      s: profile.exhaust
        ? 'Vented kitchen exhaust active — run 2 min prior to cooking.'
        : 'No vented exhaust set — crack kitchen window while closing bedroom doors.',
      pct: profile.fuel === 'electric' ? 90 : profile.fuel === 'gas' ? 60 : 20
    },
    {
      k: 'Baseline Commute',
      v: baselineExp,
      s: poor
        ? 'Balance CO₂ savings with inhaled PM2.5 — avoid open-roadside cycling in Severe smog.'
        : 'Low-emission transit keeps both exposure and carbon low.',
      pct: 55
    },
    {
      k: 'Winter Inversion',
      v: reading.cityInfo.region,
      s: reading.cityInfo.winterNote,
      pct: Math.min(100, Math.round((reading.value / 500) * 100))
    }
  ];

  $('wheelStrip').replaceChildren(
    ...cards.map(c => {
      const card = el('div', 'wcard');
      card.append(el('div', 'card-k', c.k), el('div', 'stat-v', c.v), el('div', 'stat-s', c.s));
      const bar = el('div', 'sbar');
      const fill = el('i');
      fill.style.width = `${Math.round(c.pct)}%`;
      bar.append(fill);
      card.append(bar);
      return card;
    })
  );

  const dots = cards.map((_, idx) => {
    const dot = el('button', 'w-dot' + (idx === 0 ? ' on' : ''));
    dot.type = 'button';
    dot.setAttribute('aria-label', `Card ${idx + 1}`);
    dot.addEventListener('click', () => {
      const target = $('wheelStrip').children[idx];
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    return dot;
  });
  $('wheelDots').replaceChildren(...dots);

  $('wheelStrip').onscroll = () => {
    const strip = $('wheelStrip');
    const idx = Math.min(cards.length - 1, Math.round(strip.scrollTop / Math.max(1, strip.scrollHeight / cards.length)));
    [...$('wheelDots').children].forEach((d, i) => d.classList.toggle('on', i === idx));
  };
}

async function toggleActionDone(actionId) {
  const current = new Set(getCompletedIds());
  if (current.has(actionId)) current.delete(actionId);
  else current.add(actionId);
  try {
    const res = await api('checklist', 'PUT', { date: todayKey(), completed: [...current] });
    state.session.checklist = res.checklist;
    saveOfflineCache(state.meta, state.session);
  } catch (err) {
    toast(err?.isNetwork ? 'Offline — checklist change cannot sync right now.' : 'Could not save checklist.');
  }
  renderPlanner();
}

function renderPlanner() {
  const { plan } = state.session;
  const completed = new Set(getCompletedIds());
  $('checklistProgress').textContent = `${completed.size} / ${plan.actions.length} DONE TODAY`;

  $('timelineList').replaceChildren(
    ...plan.timeline.map(block => {
      const item = el('div', 'routine-item');
      item.append(el('div', 'routine-slot', block.slot), el('div', 'a-t', block.headline), el('div', 'a-b', block.detail));
      return item;
    })
  );

  $('actionCards').replaceChildren(
    ...plan.actions.map(action => {
      const isDone = completed.has(action.id);
      const card = el('article', 'action-card' + (isDone ? ' done' : ''));
      const top = el('div', 'card-top');
      top.append(el('div', 'a-t', action.title));

      const lbl = el('label', 'done-toggle');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = isDone;
      cb.addEventListener('change', () => toggleActionDone(action.id));
      lbl.append(cb, el('span', '', 'DONE'));
      top.append(lbl);

      const tags = el('div', 'impact-tags');
      tags.append(
        el('span', 'tag-exp', 'Exposure: ' + action.exposureImpact),
        el('span', 'tag-emi', 'Emissions: ' + action.emissionsImpact)
      );
      card.append(top, el('div', 'a-b', action.step), tags, sourceLink(action.source));
      return card;
    })
  );
}

/* ================= TAB 2: SMOG MAP & ALERTS ================= */
function renderRadarAlerts() {
  const { reading, forecast, profile } = state.session;
  const banner = $('radarAlertBanner');
  banner.className = 'rad-alert-banner ' + (reading.value > 300 ? 'bad' : reading.value > 150 ? 'warn' : 'nom');
  $('radAlertBannerTit').textContent = `${profile.city}: ${reading.band.label} Air Quality (AQI ${reading.value})`;
  $('radAlertBannerDesc').textContent = `${reading.band.summary}. Cleanest window near ${forecast.bestSlot?.label || '14:00'}.`;

  const signals = [
    {
      title: 'Temperature Inversion & Dispersion',
      body: reading.cityInfo.winterNote,
      meta: `PEAK ${forecast.peakSlot?.label || '06:00'}`
    },
    {
      title: 'Vulnerable Household Protection',
      body: profile.sensitive
        ? 'Children, seniors, or sensitive household members flagged — prioritize indoor clean-air room.'
        : 'General household profile — limit prolonged exertion when AQI exceeds 200.',
      meta: profile.sensitive ? 'SENSITIVE' : 'GENERAL'
    },
    {
      title: 'Dual-Impact Commute Signal',
      body: reading.value > 200
        ? 'Avoid open-air cycling/scootering near arterial diesel corridors; prefer enclosed Metro or carpool.'
        : 'Active low-emission commutes carry lower particulate penalty today.',
      meta: 'TRANSPORT'
    }
  ];

  $('sevList').replaceChildren(
    ...signals.map(s => {
      const card = el('div', 'sev-card');
      card.append(el('div', 'a-time', s.meta), el('div', 'a-t', s.title), el('div', 'a-b', s.body));
      return card;
    })
  );

  const tele = [
    { k: 'Active AQI', v: `${reading.value} (${reading.band.label})`, s: profile.city },
    { k: 'Cleanest Slot', v: forecast.bestSlot?.label || '14:00', s: `${Math.round(forecast.bestSlot?.pm || 0)} µg/m³` },
    { k: 'Peak Inversion', v: forecast.peakSlot?.label || '06:00', s: `${Math.round(forecast.peakSlot?.pm || 0)} µg/m³` },
    { k: 'Stations Tracked', v: `${Object.keys(state.meta.cities).length} Cities`, s: 'Click marker to switch' }
  ];
  $('mapTelemetry').replaceChildren(
    ...tele.map(t => {
      const box = el('div', 'rstat-card');
      box.append(el('div', 'rstat-k', t.k), el('div', 'rstat-v', t.v), el('div', 'rstat-s', t.s));
      return box;
    })
  );
}

function renderRadarMap() {
  const { profile, reading } = state.session;
  const activeInfo = state.meta.cities[profile.city] || profile.customCity || state.meta.cities.Delhi;
  const allCities = {
    ...state.meta.cities,
    ...(profile.customCity && !state.meta.cities[profile.customCity.name]
      ? { [profile.customCity.name]: profile.customCity }
      : {})
  };
  $('radarStatusTxt').textContent = `${Object.keys(state.meta.cities).length} CPCB SCENARIO STATIONS`;

  if (!window.L) {
    // Offline fallback SVG map of India cities
    const notice = $('radarMapNotice');
    if (notice) {
      $('radarMapNoticeText').textContent = 'Map library unavailable offline — schematic station map shown below.';
      notice.hidden = false;
    }
    const w = 680;
    const h = 340;
    const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, style: 'width:100%;height:100%;display:block;background:#e4e1d7' });
    const proj = (lat, lon) => [
      ((lon - 68) / 26) * (w - 100) + 50,
      h - (((lat - 8) / 26) * (h - 60) + 30)
    ];

    for (const [name, info] of Object.entries(allCities)) {
      const [x, y] = proj(info.lat, info.lon);
      const isCur = name === profile.city;
      const aqi = isCur ? reading.value : info.demoAqi;
      const col = aqi > 400 ? '#8f2f52' : aqi > 300 ? '#c74a35' : aqi > 200 ? '#c97b22' : aqi > 100 ? '#b8940d' : '#4e9a3b';
      const g = svgEl('g', { style: 'cursor:pointer' });
      g.addEventListener('click', () => switchCity(name, state.meta.cities[name] ? null : info));
      g.append(
        svgEl('circle', { cx: x, cy: y, r: isCur ? 11 : 7, fill: col, stroke: '#fff', 'stroke-width': isCur ? 3 : 1.5 }),
        svgEl('text', { x: x + 11, y: y + 4, fill: '#1b1e24', 'font-size': isCur ? 12 : 10.5, 'font-weight': isCur ? '700' : '500' }, `${name} (${aqi})`)
      );
      svg.append(g);
    }
    $('radarMap').replaceChildren(svg);
    return;
  }

  const notice = $('radarMapNotice');
  if (notice) {
    if (navigator.onLine === false) {
      $('radarMapNoticeText').textContent = 'Map tiles unavailable offline — station pins & alerts remain interactive.';
      notice.hidden = false;
    } else {
      notice.hidden = true;
    }
  }

  if (!leafletMap) {
    leafletMap = window.L.map('radarMap', { zoomControl: false }).setView([activeInfo.lat, activeInfo.lon], 5);
    leafletTileLayer = window.L.tileLayer(BASEMAPS[state.basemap] || BASEMAPS.street, {
      attribution: 'Tiles &copy; Esri'
    }).addTo(leafletMap);
    leafletTileLayer.on('tileload', () => {
      tileErrorCount = 0;
      if ($('radarMapNotice')) $('radarMapNotice').hidden = true;
    });
    leafletTileLayer.on('tileerror', () => {
      tileErrorCount++;
      if ((tileErrorCount >= 3 || navigator.onLine === false) && $('radarMapNotice')) {
        $('radarMapNoticeText').textContent =
          navigator.onLine === false
            ? 'Map tiles unavailable offline — station pins & alerts remain interactive.'
            : 'Map tiles failed to load — tap Retry Map or inspect station alerts below.';
        $('radarMapNotice').hidden = false;
      }
    });
  } else {
    leafletMap.invalidateSize();
    leafletMap.setView([activeInfo.lat, activeInfo.lon], 6);
  }

  for (const m of leafletMarkers) m.remove();
  leafletMarkers = [];

  for (const [name, info] of Object.entries(allCities)) {
    const isCur = name === profile.city;
    const aqi = isCur ? reading.value : info.demoAqi;
    const col = aqi > 400 ? '#8f2f52' : aqi > 300 ? '#c74a35' : aqi > 200 ? '#c97b22' : aqi > 100 ? '#b8940d' : '#4e9a3b';

    const marker = window.L.circleMarker([info.lat, info.lon], {
      radius: isCur ? 11 : 8,
      color: '#ffffff',
      weight: isCur ? 3 : 2,
      fillColor: col,
      fillOpacity: 0.92
    }).addTo(leafletMap);

    marker.bindTooltip(`${name}: AQI ${aqi}`, { direction: 'top' });
    marker.on('click', () => switchCity(name, state.meta.cities[name] ? null : info));
    leafletMarkers.push(marker);
  }
}

/* ================= TAB 3: INDOOR AIR ================= */
function renderIndoor() {
  const { indoor, profile } = state.session;
  $('readinessLabel').textContent = `${indoor.readinessScore}% · ${indoor.readinessLabel.toUpperCase()}`;
  $('indoorSummary').textContent = indoor.summary;

  const fuelScore = profile.fuel === 'electric' ? 20 : profile.fuel === 'gas' ? 10 : 0;
  const exhaustScore = profile.exhaust ? 15 : 0;
  const purifierScore = profile.purifier ? 20 : 0;
  const masksAcScore = (profile.masks ? 5 : 0) + (profile.ac ? 5 : 0);
  const gapScore = Math.max(0, 100 - indoor.readinessScore);

  const slices = [
    { label: 'Core habits', value: 35, color: '#4e9a3b', display: '35%' },
    { label: 'Cooking fuel', value: fuelScore, color: '#46748c', display: `${fuelScore}%` },
    { label: 'Kitchen exhaust', value: exhaustScore, color: '#a06f10', display: `${exhaustScore}%` },
    { label: 'HEPA purifier', value: purifierScore, color: '#9d4fbd', display: `${purifierScore}%` },
    { label: 'Masks & AC', value: masksAcScore, color: '#eab24a', display: `${masksAcScore}%` },
    { label: 'Gap', value: gapScore, color: 'rgba(27,30,36,0.14)', display: `${gapScore}%` }
  ];

  $('indoorPie').replaceChildren(
    ...buildDonutChart({
      slices,
      centerBig: `${indoor.readinessScore}%`,
      centerSub: 'Ready',
      ariaLabel: `Indoor air readiness ${indoor.readinessScore} percent`
    })
  );

  const filtered =
    state.indoorTier === 'all'
      ? indoor.recommendations
      : indoor.recommendations.filter(item => item.tier === state.indoorTier);

  $('indoorCards').replaceChildren(
    ...filtered.map(item => {
      const row = el('article', 'indoor-row');
      const top = el('div', 'card-top');
      top.append(el('div', 'a-t', item.title), el('span', 'a-time', item.tierLabel));
      const tags = el('div', 'impact-tags');
      tags.append(
        el('span', 'tag-exp', 'Exposure: ' + item.exposureImpact),
        el('span', 'tag-emi', 'Emissions: ' + item.emissionsImpact)
      );
      row.append(top, el('div', 'a-b', item.step), tags, sourceLink(item.source));
      return row;
    })
  );
}

/* ================= TAB 4: COMMUTE & IMPACT ================= */
function renderCommuteGraph() {
  const matrix = state.session.commuteMatrix;
  if (!matrix || !matrix.rows.length) return;

  const rows = matrix.rows.slice(0, 6);
  const maxKg = Math.max(0.5, ...rows.map(r => r.toKg));
  const rowH = 36;
  const w = 520;
  const h = rows.length * rowH + 8;
  const labelW = 178;
  const barMaxW = 190;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${w} ${h}`,
    role: 'img',
    'aria-label': 'Commute modes daily CO2 and exposure comparison'
  });

  rows.forEach((row, idx) => {
    const y = idx * rowH + 4;
    const fill = row.tradeoffWarning
      ? '#c97b22'
      : row.recommended || row.badge === 'Win-win'
        ? '#4e9a3b'
        : '#46748c';
    const barW = Math.max(4, Math.round((row.toKg / maxKg) * barMaxW));

    const g = svgEl('g', {
      class: 'svg-bar-row',
      tabindex: '0',
      role: 'button',
      'aria-label': `Compare ${row.label}: ${row.toKg.toFixed(2)} kg CO2 per day, ${row.exposureLevel} exposure`
    });
    const pick = () => {
      $('fromMode').value = matrix.baseline;
      $('toMode').value = row.mode;
      calculateImpact();
    };
    g.addEventListener('click', pick);
    g.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        pick();
      }
    });

    g.append(
      svgEl('rect', { x: 0, y, width: w, height: rowH - 4, rx: 10, fill: row.recommended ? 'rgba(78,154,59,0.12)' : 'rgba(255,255,255,0.45)' }),
      svgEl('text', { x: 10, y: y + 20, fill: '#1b1e24', 'font-size': 12, 'font-weight': row.recommended ? '700' : '600' }, row.label),
      svgEl('rect', { x: labelW, y: y + 10, width: barMaxW, height: 11, rx: 5, fill: 'rgba(27,30,36,0.1)' }),
      svgEl('rect', { x: labelW, y: y + 10, width: barW, height: 11, rx: 5, fill }),
      svgEl('text', { x: labelW + barMaxW + 10, y: y + 20, fill: '#1b1e24', 'font-size': 11, 'font-weight': '600' }, `${row.toKg.toFixed(2)} kg · ${row.exposureLevel}`)
    );
    svg.append(g);
  });

  $('commuteGraph').replaceChildren(svg);
}

function renderImpactPie() {
  const { trips, tripStats } = state.session;
  const { modes } = state.meta;

  $('trackerTotals').textContent = `${(tripStats?.totalAvoidedKg || 0).toFixed(2)} kg avoided · ${Math.round(tripStats?.totalKm || 0)} km · ${tripStats?.count || 0} switches`;

  if (trips && trips.length > 0) {
    const byMode = new Map();
    for (const t of trips) {
      if (t.delta > 0) byMode.set(t.to, (byMode.get(t.to) || 0) + t.delta);
    }
    const entries = [...byMode.entries()].sort((a, b) => b[1] - a[1]);
    const totalAvoided = entries.reduce((sum, [, v]) => sum + v, 0);

    if (totalAvoided > 0) {
      const slices = entries.map(([mode, kg], i) => ({
        label: modes[mode]?.label || mode,
        value: kg,
        color: CATEGORICAL_COLORS[i % CATEGORICAL_COLORS.length],
        display: `${kg.toFixed(2)} kg`
      }));
      $('impactPie').replaceChildren(
        ...buildDonutChart({
          slices,
          centerBig: `${totalAvoided.toFixed(1)} kg`,
          centerSub: 'Avoided',
          ariaLabel: `Logged CO2 avoided breakdown totaling ${totalAvoided.toFixed(2)} kilograms`
        })
      );
      return;
    }
  }

  const calc = state.lastImpact;
  const avoided = calc && calc.delta > 0 ? calc.delta : 0;
  const remaining = calc ? Math.max(0, calc.toKg) : 1;
  const pctSaved = avoided + remaining > 0 ? Math.round((avoided / (avoided + remaining)) * 100) : 0;

  $('impactPie').replaceChildren(
    ...buildDonutChart({
      slices: [
        { label: 'CO₂ avoided (daily)', value: avoided, color: '#4e9a3b', display: `${avoided.toFixed(2)} kg` },
        { label: 'Remaining CO₂ (daily)', value: remaining, color: 'rgba(27,30,36,0.16)', display: `${remaining.toFixed(2)} kg` }
      ],
      centerBig: `${pctSaved}%`,
      centerSub: 'Cut/day',
      ariaLabel: `Current switch saves ${pctSaved} percent daily CO2`
    })
  );
}

const currentTripPayload = () => ({
  from: $('fromMode').value,
  to: $('toMode').value,
  km: $('tripKm').valueAsNumber,
  occupants: $('tripOccupants').valueAsNumber
});

const formatDelta = val =>
  val > 0.005 ? `−${val.toFixed(2)} kg avoided` : val < -0.005 ? `+${Math.abs(val).toFixed(2)} kg added` : '0.00 kg';

async function calculateImpact() {
  impactAbort?.abort();
  impactAbort = new AbortController();
  $('logTripBtn').disabled = true;

  if (!$('impactForm').checkValidity()) {
    $('dailyDelta').textContent = '--';
    $('monthlyDelta').textContent = '--';
    $('annualDelta').textContent = '--';
    $('exposureCompare').textContent = 'Enter distance (1–300 km) and occupants (1–7).';
    $('tradeoffBanner').hidden = true;
    return;
  }

  try {
    const data = await api('impact', 'POST', currentTripPayload(), impactAbort.signal);
    if (impactAbort.signal.aborted) return;

    state.lastImpact = data;
    $('dailyDelta').textContent = formatDelta(data.delta);
    $('monthlyDelta').textContent = formatDelta(data.monthlyDelta);
    $('annualDelta').textContent = formatDelta(data.annualDelta);

    const exp = data.exposure;
    $('exposureCompare').textContent = `Exposure: ${exp.from.level} → ${exp.to.level}. ${exp.summary}`;

    if (exp.tradeoffWarning) {
      $('tradeoffBanner').textContent = exp.tradeoffWarning;
      $('tradeoffBanner').hidden = false;
    } else {
      $('tradeoffBanner').hidden = true;
    }

    if (data.matrix) {
      state.session.commuteMatrix = data.matrix;
      renderCommuteGraph();
    }

    renderImpactPie();
    renderNotifications();
    $('logTripBtn').disabled = false;
  } catch (err) {
    if (!impactAbort.signal.aborted) {
      $('exposureCompare').textContent = err?.isNetwork
        ? 'Offline — live commute recalculation resumes when connected.'
        : 'Comparison unavailable.';
    }
  }
}

function renderTrips() {
  const { trips } = state.session;
  const { modes } = state.meta;
  $('clearTripsBtn').disabled = !trips || trips.length === 0;

  if (!trips || !trips.length) {
    $('tripsList').replaceChildren(el('li', 'trip-item', 'No commute switches logged yet.'));
    renderImpactPie();
    return;
  }

  $('tripsList').replaceChildren(
    ...trips.map(trip => {
      const li = el('li', 'trip-item');
      li.append(
        el('span', '', `${modes[trip.from]?.label || trip.from} → ${modes[trip.to]?.label || trip.to} · ${trip.km} km · ${formatDelta(trip.delta)}`)
      );
      const delBtn = el('button', 'n-clear', 'REMOVE');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        delBtn.disabled = true;
        try {
          await api(`trips/${trip.id}`, 'DELETE');
          await reloadTrips();
          $('tripStatus').textContent = 'REMOVED';
        } catch {
          delBtn.disabled = false;
        }
      });
      li.append(delBtn);
      return li;
    })
  );
  renderImpactPie();
}

async function reloadTrips() {
  const data = await api('trips');
  state.session.trips = data.trips;
  state.session.tripStats = data.stats;
  renderTrips();
}

/* ================= TAB 5: COMMUNITY & HOTSPOTS ================= */
function buildCommunityShareText() {
  const template = state.meta.communityTemplates[state.audience];
  const selected = new Set(state.session.pledges || []);
  const chosen = template.actions.filter(a => selected.has(a.id));
  const list = chosen.length ? chosen : template.actions.slice(0, 3);

  return [
    `Saans Clean-Air Plan · ${state.session.profile.city} (${template.label})`,
    `Active AQI: ${state.session.reading.value} (${state.session.reading.band.label})`,
    '',
    ...list.map(a => `- ${a.title}: ${a.detail}`),
    '',
    `CPCB live readings: ${state.meta.sources.cpcb.url}`
  ].join('\n');
}

function renderCommunity() {
  const template = state.meta.communityTemplates[state.audience];
  const selected = new Set(state.session.pledges || []);

  $('communityChecklist').replaceChildren(
    ...template.actions.map(action => {
      const lbl = el('label', 'pledge-item');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selected.has(action.id);
      cb.addEventListener('change', async () => {
        const next = new Set(state.session.pledges || []);
        if (cb.checked) next.add(action.id);
        else next.delete(action.id);
        try {
          const res = await api('pledges', 'PUT', { pledges: [...next] });
          state.session.pledges = res.pledges;
          saveOfflineCache(state.meta, state.session);
          $('communityPreview').textContent = buildCommunityShareText();
        } catch (err) {
          $('shareStatus').textContent = err?.isNetwork ? 'OFFLINE' : 'SAVE ERROR';
          toast(err?.isNetwork ? 'Offline — pledges will sync when back online.' : 'Could not save pledges.');
        }
      });
      const wrap = el('div');
      wrap.append(el('strong', '', action.title), el('span', '', action.detail));
      lbl.append(cb, wrap);
      return lbl;
    })
  );

  $('communityPreview').textContent = buildCommunityShareText();
  $('geoInfo').textContent = `Fence: 3 km around ${state.session.profile.city}`;

  $('typeChips').replaceChildren(
    ...HOTSPOT_TYPES.map(type => {
      const btn = el('button', 'cchip' + (state.hotspotType === type ? ' on' : ''), type);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        state.hotspotType = type;
        renderCommunity();
      });
      return btn;
    })
  );

  if (!state.hotspots.length) {
    $('commFeed').replaceChildren(el('div', 'n-empty', 'No hotspot reports filed in this browser yet.'));
  } else {
    $('commFeed').replaceChildren(
      ...state.hotspots.slice(0, 6).map(h => {
        const box = el('div', 'fitem');
        box.append(
          el('div', 'a-time', `${h.city} · ${h.sevLabel} · ${h.time}`),
          el('div', 'a-t', h.type),
          ...(h.note ? [el('div', 'a-b', h.note)] : [])
        );
        return box;
      })
    );
  }
}

/* ================= TAB 6 & 7: SOURCES + OFFLINE ================= */
function renderSourcesAndScience() {
  $('sourceList').replaceChildren(
    ...Object.values(state.meta.sources).map(src => {
      const row = el('div', 'src-row');
      const left = el('div');
      left.append(el('div', 'a-t', src.name), el('div', 'a-time', src.short));
      row.append(left, sourceLink(src));
      return row;
    })
  );

  const items = [
    ...state.meta.smogScience.map(s => ({ k: 'WINTER SMOG RESEARCH', title: s.title, body: s.detail })),
    ...state.meta.sdgs.map(s => ({ k: s.code, title: s.title, body: s.detail }))
  ];
  $('scienceAndSdgList').replaceChildren(
    ...items.map(item => {
      const card = el('div', 'sev-card');
      card.append(el('div', 'a-time', item.k), el('div', 'a-t', item.title), el('div', 'a-b', item.body));
      return card;
    })
  );
}

function renderOffline() {
  const { profile, reading, tripStats } = state.session;
  const rows = [
    ['Active City', `${profile.city} (${reading.cityInfo.region})`],
    ['Active AQI', `${reading.value} · ${reading.band.label}`],
    ['Commute Mode', state.meta.modes[profile.commute]?.label || profile.commute],
    ['Logged Switches', `${tripStats?.count || 0} (${(tripStats?.totalAvoidedKg || 0).toFixed(2)} kg CO₂ avoided)`],
    ['Saved Snapshots', String(state.snapshots.length)]
  ];

  $('offRows').replaceChildren(
    ...rows.map(([k, v]) => {
      const r = el('div', 'off-row');
      r.append(el('span', 'a-time', k), el('strong', '', v));
      return r;
    })
  );

  if (!state.snapshots.length) {
    $('histList').replaceChildren(el('div', 'n-empty', 'No offline snapshots saved yet.'));
    return;
  }

  $('histList').replaceChildren(
    ...state.snapshots.map((snap, idx) => {
      const box = el('div', 'fitem');
      box.style.display = 'flex';
      box.style.justifyContent = 'space-between';
      box.style.alignItems = 'center';
      const left = el('div');
      left.append(el('div', 'a-t', `${snap.profile.city} · AQI ${snap.reading.value}`), el('div', 'a-time', snap.savedAt));
      const restore = el('button', 'obtn', 'Restore');
      restore.type = 'button';
      restore.addEventListener('click', async () => {
        try {
          state.session = await api('profile', 'PUT', snap.profile);
          renderAll();
          toast('Snapshot restored');
        } catch {
          toast('Could not restore snapshot.');
        }
      });
      box.append(left, restore);
      return box;
    })
  );
}

/* ================= ASK SAANS DRAWER & VOICE STT ================= */
function speakText(text) {
  if (!window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-IN';
  window.speechSynthesis.speak(u);
}

function renderChat() {
  if (!state.messages.length) {
    const { profile, reading } = state.session;
    state.messages.push({
      role: 'bot',
      data: {
        mode: 'Assistant',
        title: `Saans ready for ${profile.city} (AQI ${reading.value})`,
        summary: 'Ask about children’s outdoor play, indoor smoke on a budget, N95 masks, or commute exposure.',
        exposureNote: '',
        emissionsNote: '',
        steps: [],
        sources: [],
        followUps: []
      }
    });
  }

  $('aiMsgs').replaceChildren(
    ...state.messages.map(msg => {
      if (msg.role === 'user') return el('div', 'msg msg-user', msg.text);

      const d = msg.data;
      const isSafety = d.mode === 'Safety guidance';
      const isBlocked = Boolean(d.blocked || d.mode === 'Scope guard');
      const box = el(
        'div',
        'msg msg-bot' + (isSafety ? ' msg-safety' : isBlocked ? ' msg-blocked' : '')
      );

      const top = el('div', 'card-top');
      top.append(el('div', 'a-t', d.title));
      const speakBtn = el('button', 'n-clear', 'READ');
      speakBtn.type = 'button';
      speakBtn.addEventListener('click', () => speakText(`${d.title}. ${d.summary}`));
      top.append(speakBtn);

      box.append(top, el('div', 'a-b', d.summary));

      if (d.exposureNote || d.emissionsNote) {
        const tags = el('div', 'impact-tags');
        tags.style.marginTop = '8px';
        if (d.exposureNote) tags.append(el('span', 'tag-exp', 'Exposure: ' + d.exposureNote));
        if (d.emissionsNote) tags.append(el('span', 'tag-emi', 'Emissions: ' + d.emissionsNote));
        box.append(tags);
      }

      if (d.steps && d.steps.length) {
        const ul = el('ul', 'msg-steps');
        for (const s of d.steps) ul.append(el('li', '', s));
        box.append(ul);
      }

      if (d.sources && d.sources.length) {
        const srcRow = el('div', 'msg-sources');
        for (const src of d.sources) srcRow.append(sourceLink(src));
        box.append(srcRow);
      }

      if (d.followUps && d.followUps.length) {
        const fRow = el('div', 'quick-prompts');
        fRow.style.display = 'flex';
        fRow.style.flexWrap = 'wrap';
        fRow.style.gap = '6px';
        fRow.style.marginTop = '8px';
        for (const q of d.followUps) {
          const b = el('button', 'chip', q);
          b.type = 'button';
          b.addEventListener('click', () => submitQuestion(q));
          fRow.append(b);
        }
        box.append(fRow);
      }
      return box;
    })
  );
  $('aiMsgs').scrollTop = $('aiMsgs').scrollHeight;
}

function getGeminiKey() {
  try {
    return (sessionStorage.getItem('saans_gemini_key') || '').trim();
  } catch {
    return '';
  }
}

function syncAiControls(autoCheck = false) {
  const userKey = getGeminiKey();
  const hasUserKey = Boolean(userKey);
  const provider = state.session?.aiProvider || 'none';
  const hasServerAi = Boolean(state.session?.aiAvailable);
  const geminiActive = hasUserKey || provider === 'gemini';

  $('aiChoice').hidden = !(hasUserKey || hasServerAi);
  if (autoCheck && (hasUserKey || hasServerAi)) {
    $('useAI').checked = true;
  }

  const keyBtn = $('aiKeyBtn');
  keyBtn.classList.toggle('has-key', geminiActive);
  keyBtn.textContent = hasUserKey ? 'GEMINI ✓' : provider === 'gemini' ? 'GEMINI ENV' : 'API KEY';

  $('aiChoiceLabel').textContent = geminiActive
    ? 'Use Gemini synthesis (city, AQI & setup only)'
    : 'Use AI synthesis (city, AQI & setup only)';

  if ($('useAI').checked && geminiActive) {
    $('aiModeLabel').textContent = 'Gemini Ready';
  } else if ($('useAI').checked && hasServerAi) {
    $('aiModeLabel').textContent = 'AI Ready';
  } else {
    $('aiModeLabel').textContent = 'Evidence-Grounded';
  }

  $('geminiKeyNote').textContent = hasUserKey
    ? 'Gemini key active in this tab (sessionStorage). Clear anytime.'
    : provider === 'gemini'
      ? 'Server GEMINI_API_KEY is active. Paste a key here to override for this tab.'
      : 'Stored only in this browser tab (sessionStorage) — never saved on the server.';
}

function openAiDrawer() {
  $('aiPanel').classList.add('open');
  $('aiPanel').setAttribute('aria-hidden', 'false');
  $('questionInput').focus();
}

function closeAiDrawer() {
  $('aiPanel').classList.remove('open');
  $('aiPanel').setAttribute('aria-hidden', 'true');
}

function buildLocalOfflineReply(question) {
  const q = String(question || '').trim();
  if (/chest pain|struggl.*breath|cannot breathe|can.t breathe|difficulty breathing|shortness of breath|fainting/i.test(q)) {
    return {
      mode: 'Safety guidance',
      topic: 'urgent_medical',
      title: 'Seek urgent medical care immediately',
      summary: 'Chest pain, severe wheezing, fainting, or difficulty breathing requires immediate in-person medical evaluation — call local emergency services right away.',
      exposureNote: 'Stay indoors in the cleanest smoke-free room while seeking help.',
      emissionsNote: '',
      steps: [
        'Call emergency medical services or visit the nearest clinic immediately.',
        'Follow any existing doctor-prescribed rescue plan while seeking care.'
      ],
      sources: [],
      followUps: []
    };
  }

  const profile = state.session?.profile;
  const reading = state.session?.reading;
  const forecast = state.session?.forecast;
  const city = profile?.city || 'your city';
  const aqi = reading?.value ?? '--';
  const band = reading?.band?.label || 'Unknown';
  const best = forecast?.bestSlot?.label || '14:00';
  const peak = forecast?.peakSlot?.label || '06:00';
  const planSteps = (state.session?.plan?.actions || []).slice(0, 2).map(a => a.step);

  return {
    mode: 'Device Offline Fallback',
    topic: 'offline_fallback',
    title: `Offline cached guidance for ${city} (AQI ${aqi})`,
    summary: `Mobile data or the Saans server is unreachable right now. Based on your last cached ${city} snapshot (AQI ${aqi} · ${band}), avoid peak haze around ${peak} and aim for brief outdoor/ventilation activity near ${best}.`,
    exposureNote: reading?.band?.summary || 'Keep indoor rooms sealed during smog peaks.',
    emissionsNote: 'Avoid idling engines and open waste burning.',
    steps: planSteps.length
      ? planSteps
      : [
          `Limit outdoor exertion near busy roads until ${best}.`,
          'Reconnect to mobile data or Wi-Fi for live Gemini/server guidance.'
        ],
    sources: [],
    followUps: ['Can children play outside today?', 'When should we open windows today?']
  };
}

async function submitQuestion(text) {
  const question = text.trim();
  if (!question) return;
  openAiDrawer();

  askAbort?.abort();
  askAbort = new AbortController();
  state.messages.push({ role: 'user', text: question });
  renderChat();

  const loading = el('div', 'msg msg-bot', 'Reviewing scientific guidance…');
  $('aiMsgs').append(loading);
  $('aiMsgs').scrollTop = $('aiMsgs').scrollHeight;

  try {
    const key = getGeminiKey();
    const extraHeaders = key ? { 'x-gemini-api-key': key } : {};
    const reply = await api(
      'ask',
      'POST',
      { question, allowAI: $('useAI').checked },
      askAbort.signal,
      extraHeaders
    );
    if (askAbort.signal.aborted) return;
    $('aiModeLabel').textContent = reply.mode || 'Evidence-Grounded';
    if (reply.aiNotice) toast(reply.aiNotice);
    state.messages.push({ role: 'bot', data: reply });
    renderChat();
  } catch (err) {
    if (!askAbort.signal.aborted) {
      if (err?.status === 429) {
        loading.classList.add('msg-blocked');
        loading.textContent = err.message;
        $('aiModeLabel').textContent = 'Rate limited';
        toast(err.message);
      } else if (err?.isNetwork || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        const offlineReply = buildLocalOfflineReply(question);
        $('aiModeLabel').textContent = offlineReply.mode;
        state.messages.push({ role: 'bot', data: offlineReply });
        renderChat();
        toast('Offline — showing cached device guidance');
      } else {
        loading.classList.add('msg-blocked');
        loading.textContent = err?.message || 'Answer unavailable. Please try again.';
      }
    }
  }
}

function startVoiceInput() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    openAiDrawer();
    toast('Voice input unavailable in this browser — type your question.');
    return;
  }
  const rec = new SR();
  rec.lang = 'en-IN';
  rec.interimResults = false;
  $('aiBtn').classList.add('listening');
  rec.onresult = e => {
    const transcript = e.results?.[0]?.[0]?.transcript || '';
    $('aiBtn').classList.remove('listening');
    if (transcript) submitQuestion(transcript);
  };
  rec.onerror = () => {
    $('aiBtn').classList.remove('listening');
    toast('Voice capture failed.');
  };
  rec.onend = () => $('aiBtn').classList.remove('listening');
  rec.start();
}

/* ================= FORECAST & PROFILE MODAL ================= */
async function refreshForecast({ force = false, silent = false } = {}) {
  if (!state.session) {
    await init();
    return;
  }
  forecastAbort?.abort();
  forecastAbort = new AbortController();
  $('btnRefresh').querySelector('.ic').classList.add('spin');
  const started = performance.now();
  try {
    const city = state.session.profile.city;
    const [freshSession, forecastData] = await Promise.all([
      api('profile', 'GET', undefined, forecastAbort.signal),
      api(
        `forecast?city=${encodeURIComponent(city)}&live=${state.liveForecast ? '1' : '0'}${force ? '&force=1' : ''}`,
        'GET',
        undefined,
        forecastAbort.signal
      )
    ]);
    const elapsed = performance.now() - started;
    if (elapsed < 320) {
      await new Promise(r => setTimeout(r, 320 - elapsed));
    }
    if (forecastAbort.signal.aborted) return;

    state.session = freshSession;
    state.session.forecast = forecastData;
    saveOfflineCache(state.meta, state.session);
    state.scrubIdx = null;
    renderAll();
    if ($('tab-radar').classList.contains('on')) {
      renderRadarMap();
    }
    if (!silent) {
      if (state.liveForecast && !forecastData.fallback) {
        toast(`Live CAMS forecast updated for ${city}`);
      } else if (state.liveForecast && forecastData.fallback) {
        toast(`Live feed unavailable — showing simulated forecast for ${city}`);
      } else {
        toast(`Data refreshed (${city} · Demo mode)`);
      }
    }
  } catch (err) {
    if (!forecastAbort.signal.aborted) {
      toast(
        err?.isNetwork
          ? 'Offline — showing last cached forecast.'
          : 'Refresh failed — check server connection.'
      );
    }
  } finally {
    $('btnRefresh').querySelector('.ic').classList.remove('spin');
  }
}

function populateSelectors() {
  const { cities, modes, vulnerableGroups } = state.meta;
  $('profileCity').replaceChildren(...Object.keys(cities).map(c => new Option(c, c)));

  const modeEntries = Object.entries(modes);
  $('profileCommute').replaceChildren(...modeEntries.map(([k, m]) => new Option(m.label, k)));
  $('fromMode').replaceChildren(...modeEntries.map(([k, m]) => new Option(m.label, k)));
  $('toMode').replaceChildren(...modeEntries.map(([k, m]) => new Option(m.label, k)));

  $('vulnerableCheckboxes').replaceChildren(
    ...Object.entries(vulnerableGroups).map(([key, label]) => {
      const lbl = el('label', 'checkbox-item');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.name = 'vulnerable';
      cb.value = key;
      lbl.append(cb, el('span', '', label));
      return lbl;
    })
  );
}

function syncCommuteDefaults() {
  const { commute } = state.session.profile;
  $('fromMode').value = commute === 'remote' ? 'car' : commute;
  $('toMode').value = commute === 'metro' ? 'remote' : 'metro';
}

function openProfileModal(focusManual = false) {
  const p = state.session.profile;
  const cityNames = Object.keys(state.meta.cities);
  if (p.customCity && !state.meta.cities[p.city]) {
    cityNames.unshift(p.city);
  }
  $('profileCity').replaceChildren(...cityNames.map(c => new Option(c, c)));
  $('profileCity').value = p.city;
  $('profileCommute').value = p.commute;
  $('profileFuel').value = p.fuel;
  $('profileBudget').value = p.budget || 'low';
  $('manualAqi').value = p.aqi ?? '';

  if (p.time) {
    const dt = new Date(p.time);
    $('readingTime').value = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  } else {
    $('readingTime').value = '';
  }

  for (const cb of $('vulnerableCheckboxes').querySelectorAll('input[type="checkbox"]')) {
    cb.checked = (p.vulnerableGroups || []).includes(cb.value);
  }
  $('hasPurifier').checked = Boolean(p.purifier);
  $('hasExhaust').checked = Boolean(p.exhaust);
  $('hasMasks').checked = Boolean(p.masks);
  $('hasAc').checked = Boolean(p.ac);
  $('profileError').textContent = '';

  $('profileDialog').showModal();
  if (focusManual) $('manualAqi').focus();
}

function renderAll() {
  renderHero();
  renderTimeline(state.session.forecast);
  renderAirPanel();
  renderConditionWheel();
  renderPlanner();
  renderRadarAlerts();
  renderIndoor();
  renderCommuteGraph();
  renderTrips();
  renderCommunity();
  renderSourcesAndScience();
  renderOffline();
  renderNotifications();
  renderChat();
  drawSkyFrame();
}

function bindTabNav() {
  for (const link of document.querySelectorAll('.nav-links a[data-tab], .brand[data-tab]')) {
    link.addEventListener('click', e => {
      e.preventDefault();
      switchTab(link.dataset.tab);
    });
  }
}

function bindEvents() {
  // Bell notifications
  $('btnBell').addEventListener('click', e => {
    e.stopPropagation();
    $('notifPanel').classList.toggle('open');
  });
  $('notifClear').addEventListener('click', () => {
    state.dismissedNotifs = true;
    renderNotifications();
  });

  // Search city dropdown + keyboard Enter/Arrow navigation
  $('searchInput').addEventListener('focus', () => {
    renderCitySearch($('searchInput').value);
    $('searchList').classList.add('show');
  });
  $('searchInput').addEventListener('input', () => {
    renderCitySearch($('searchInput').value);
    $('searchList').classList.add('show');
  });
  $('searchInput').addEventListener('keydown', async e => {
    if (!$('searchList').classList.contains('show')) {
      renderCitySearch($('searchInput').value);
      $('searchList').classList.add('show');
    }
    if (e.key === 'ArrowDown' && searchMatches.length) {
      e.preventDefault();
      searchHl = (searchHl + 1) % searchMatches.length;
      [...$('searchList').children].forEach((n, i) => n.classList.toggle('hl', i === searchHl));
    } else if (e.key === 'ArrowUp' && searchMatches.length) {
      e.preventDefault();
      searchHl = (searchHl - 1 + searchMatches.length) % searchMatches.length;
      [...$('searchList').children].forEach((n, i) => n.classList.toggle('hl', i === searchHl));
    } else if (e.key === 'Escape') {
      $('searchList').classList.remove('show');
      $('searchInput').blur();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      let chosen = searchMatches[searchHl] || searchMatches[0];
      const qVal = $('searchInput').value.trim();
      if (!chosen && qVal.length >= 2) {
        try {
          const data = await api('geocode?q=' + encodeURIComponent(qVal));
          chosen = data.results?.[0] || null;
        } catch {}
      }
      if (chosen) {
        clearTimeout(geocodeTimer);
        geocodeAbort?.abort();
        $('searchList').classList.remove('show');
        $('searchInput').value = '';
        $('searchInput').blur();
        await switchCity(chosen.name, chosen.builtIn ? null : chosen);
      }
    }
  });

  document.addEventListener('click', e => {
    if (!e.target.closest('.bellwrap')) $('notifPanel').classList.remove('open');
    if (!e.target.closest('.search')) $('searchList').classList.remove('show');
  });

  // Demo / Live toggle
  $('modeDemo').addEventListener('click', () => {
    state.liveForecast = false;
    $('modeDemo').classList.add('on');
    $('modeLive').classList.remove('on');
    refreshForecast({ force: true, silent: false });
  });
  $('modeLive').addEventListener('click', () => {
    state.liveForecast = true;
    $('modeLive').classList.add('on');
    $('modeDemo').classList.remove('on');
    refreshForecast({ force: true, silent: false });
  });
  $('btnRefresh').addEventListener('click', () => refreshForecast({ force: true, silent: false }));

  // Scrub reset
  $('nowBtn').addEventListener('click', () => {
    state.scrubIdx = null;
    renderTimeline(state.session.forecast);
  });

  // Wheel prev/next
  $('wPrev').addEventListener('click', () => {
    $('wheelStrip').scrollBy({ top: -150, behavior: 'smooth' });
  });
  $('wNext').addEventListener('click', () => {
    $('wheelStrip').scrollBy({ top: 150, behavior: 'smooth' });
  });

  // Radar controls
  $('radAlertJumpBtn').addEventListener('click', () => {
    $('radarAlertsSection').scrollIntoView({ behavior: 'smooth' });
  });
  $('radarRetryBtn')?.addEventListener('click', () => {
    tileErrorCount = 0;
    if ($('radarMapNotice')) $('radarMapNotice').hidden = true;
    if (leafletTileLayer) {
      leafletTileLayer.setUrl(BASEMAPS[state.basemap] || BASEMAPS.street);
    } else {
      renderRadarMap();
    }
  });
  for (const btn of document.querySelectorAll('.r-basemap-btn')) {
    btn.addEventListener('click', () => {
      state.basemap = btn.dataset.base;
      for (const b of document.querySelectorAll('.r-basemap-btn')) b.classList.toggle('active', b === btn);
      if (leafletMap && leafletTileLayer) {
        leafletTileLayer.setUrl(BASEMAPS[state.basemap]);
      }
    });
  }
  $('rBtnCenter').addEventListener('click', () => {
    const p = state.session.profile;
    const info = state.meta.cities[p.city] || p.customCity;
    if (leafletMap && info) leafletMap.setView([info.lat, info.lon], 6);
  });
  $('rBtnZoomIn').addEventListener('click', () => leafletMap?.zoomIn());
  $('rBtnZoomOut').addEventListener('click', () => leafletMap?.zoomOut());

  // Profile modal
  $('editProfileBtn').addEventListener('click', () => openProfileModal(false));
  $('enterAqiBtn').addEventListener('click', () => openProfileModal(true));
  $('cancelProfileBtn').addEventListener('click', () => $('profileDialog').close());
  $('clearManualBtn').addEventListener('click', () => {
    $('manualAqi').value = '';
    $('readingTime').value = '';
  });
  $('profileCity').addEventListener('change', () => {
    $('manualAqi').value = '';
    $('readingTime').value = '';
  });

  $('profileForm').addEventListener('submit', async event => {
    event.preventDefault();
    const submitBtn = event.submitter;
    submitBtn.disabled = true;
    $('profileError').textContent = '';

    const aqiNum = $('manualAqi').valueAsNumber;
    const timeVal = $('readingTime').value;
    const vulnerableGroups = [...$('vulnerableCheckboxes').querySelectorAll('input:checked')].map(cb => cb.value);

    const selectedCity = $('profileCity').value;
    const prevCustom = state.session.profile.customCity;
    const payload = {
      city: selectedCity,
      customCity: selectedCity === state.session.profile.city && prevCustom ? prevCustom : null,
      aqi: Number.isFinite(aqiNum) ? aqiNum : null,
      time: timeVal ? new Date(timeVal).toISOString() : '',
      commute: $('profileCommute').value,
      fuel: $('profileFuel').value,
      budget: $('profileBudget').value,
      vulnerableGroups,
      sensitive: vulnerableGroups.length > 0,
      purifier: $('hasPurifier').checked,
      exhaust: $('hasExhaust').checked,
      masks: $('hasMasks').checked,
      ac: $('hasAc').checked
    };

    try {
      state.session = await api('profile', 'PUT', payload);
      saveOfflineCache(state.meta, state.session);
      $('profileDialog').close();
      state.dismissedNotifs = false;
      syncCommuteDefaults();
      renderAll();
      if (state.liveForecast) refreshForecast();
      calculateImpact();
      toast('Profile saved');
    } catch (err) {
      $('profileError').textContent = err?.isNetwork
        ? 'Offline — connect to mobile data or Wi-Fi to save profile changes.'
        : err.message;
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Indoor tabs
  for (const btn of document.querySelectorAll('[data-tier]')) {
    btn.addEventListener('click', () => {
      state.indoorTier = btn.dataset.tier;
      for (const b of document.querySelectorAll('[data-tier]')) {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      }
      renderIndoor();
    });
  }

  // Commute calculator & trips
  $('impactForm').addEventListener('input', calculateImpact);
  $('impactForm').addEventListener('submit', e => e.preventDefault());
  $('logTripBtn').addEventListener('click', async () => {
    $('logTripBtn').disabled = true;
    try {
      await api('trips', 'POST', currentTripPayload());
      await reloadTrips();
      saveOfflineCache(state.meta, state.session);
      $('tripStatus').textContent = 'LOGGED';
      toast('Commute switch logged');
    } catch (err) {
      $('tripStatus').textContent = err?.isNetwork ? 'OFFLINE' : 'FAILED';
      if (err?.isNetwork) toast('Offline — cannot log trip until back online.');
    } finally {
      calculateImpact();
    }
  });
  $('clearTripsBtn').addEventListener('click', async () => {
    if (!confirm('Clear all logged commute switches for this session?')) return;
    try {
      await api('trips', 'DELETE');
      await reloadTrips();
      saveOfflineCache(state.meta, state.session);
      $('tripStatus').textContent = 'CLEARED';
    } catch {
      toast('Could not clear history.');
    }
  });

  // Community tabs & hotspot reporter
  for (const btn of document.querySelectorAll('[data-audience]')) {
    btn.addEventListener('click', () => {
      state.audience = btn.dataset.audience;
      for (const b of document.querySelectorAll('[data-audience]')) {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      }
      renderCommunity();
    });
  }
  $('copyPlanBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(buildCommunityShareText());
      $('shareStatus').textContent = 'COPIED';
      toast('Community plan copied');
    } catch {
      $('shareStatus').textContent = 'UNAVAILABLE';
    }
  });
  $('downloadPlanBtn').addEventListener('click', () => {
    const blob = new Blob([buildCommunityShareText()], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `saans-community-plan-${state.session.profile.city.toLowerCase()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    $('shareStatus').textContent = 'DOWNLOADED';
  });

  for (const btn of document.querySelectorAll('#sevBtns .sevb')) {
    btn.addEventListener('click', () => {
      state.hotspotSev = Number(btn.dataset.s);
      for (const b of document.querySelectorAll('#sevBtns .sevb')) b.classList.toggle('on', b === btn);
    });
  }
  $('cSubmit').addEventListener('click', () => {
    const sevMap = { 1: 'Low', 2: 'Moderate', 3: 'High' };
    state.hotspots.unshift({
      city: state.session.profile.city,
      type: state.hotspotType,
      sevLabel: sevMap[state.hotspotSev] || 'Moderate',
      note: $('cNote').value.trim(),
      time: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }) + ' IST'
    });
    state.hotspots = state.hotspots.slice(0, 20);
    localStorage.setItem('saans_hotspots', JSON.stringify(state.hotspots));
    $('cNote').value = '';
    state.dismissedNotifs = false;
    renderCommunity();
    renderNotifications();
    toast('Hotspot report filed');
  });

  // Offline field pack
  $('offSave').addEventListener('click', () => {
    const snap = {
      savedAt: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST',
      profile: state.session.profile,
      reading: state.session.reading
    };
    state.snapshots.unshift(snap);
    state.snapshots = state.snapshots.slice(0, 10);
    localStorage.setItem('saans_snapshots', JSON.stringify(state.snapshots));
    renderOffline();
    toast('Field pack snapshot saved');
  });
  $('offExport').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state.session, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `saans-field-pack-${state.session.profile.city.toLowerCase()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast('Exported field pack .json');
  });
  $('offImportBtn').addEventListener('click', () => $('offImport').click());
  $('offImport').addEventListener('change', async () => {
    const file = $('offImport').files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed?.profile?.city) throw new Error('Invalid file');
      state.session = await api('profile', 'PUT', parsed.profile);
      renderAll();
      toast('Field pack imported');
    } catch {
      toast('Invalid field pack JSON.');
    }
  });
  $('offClear').addEventListener('click', () => {
    state.snapshots = [];
    localStorage.removeItem('saans_snapshots');
    renderOffline();
    toast('Snapshots cleared');
  });

  // Floating Ask Saans drawer & voice
  $('aiMain').addEventListener('click', () => {
    if ($('aiPanel').classList.contains('open')) closeAiDrawer();
    else openAiDrawer();
  });
  $('aiClose').addEventListener('click', closeAiDrawer);
  $('aiKeyBtn').addEventListener('click', () => {
    const bar = $('aiKeyBar');
    bar.hidden = !bar.hidden;
    if (!bar.hidden) {
      $('geminiKeyInput').value = getGeminiKey();
      $('geminiKeyInput').focus();
    }
  });
  $('saveGeminiKey').addEventListener('click', () => {
    const val = $('geminiKeyInput').value.trim();
    if (val) {
      try {
        sessionStorage.setItem('saans_gemini_key', val);
      } catch {
        toast('Could not store key in sessionStorage.');
        return;
      }
      $('aiKeyBar').hidden = true;
      syncAiControls(true);
      toast('Gemini API key saved for this tab');
    } else {
      try {
        sessionStorage.removeItem('saans_gemini_key');
      } catch {}
      syncAiControls(false);
      toast('Gemini API key cleared');
    }
  });
  $('geminiKeyInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('saveGeminiKey').click();
    }
  });
  $('clearGeminiKey').addEventListener('click', () => {
    try {
      sessionStorage.removeItem('saans_gemini_key');
    } catch {}
    $('geminiKeyInput').value = '';
    syncAiControls(false);
    toast('Gemini API key cleared');
  });
  $('useAI').addEventListener('change', () => syncAiControls(false));
  $('aiClear').addEventListener('click', () => {
    state.messages = [];
    renderChat();
  });
  $('aiMic').addEventListener('click', startVoiceInput);
  $('aiSttBtn').addEventListener('click', startVoiceInput);

  $('askForm').addEventListener('submit', e => {
    e.preventDefault();
    const val = $('questionInput').value;
    $('questionInput').value = '';
    submitQuestion(val);
  });
  for (const chip of document.querySelectorAll('#aiChips .chip')) {
    chip.addEventListener('click', () => submitQuestion(chip.dataset.question));
  }

  $('netRetryBtn')?.addEventListener('click', async () => {
    $('netRetryBtn').disabled = true;
    try {
      if (!state.booted || state.usingCache) {
        await init();
      } else {
        await refreshForecast({ force: true, silent: false });
      }
    } finally {
      $('netRetryBtn').disabled = false;
    }
  });

  window.addEventListener('offline', () => {
    setConnectionState('offline');
    toast('Connection lost — switched to offline mode');
  });

  window.addEventListener('online', () => {
    toast('Back online — syncing latest data…');
    if (!state.booted || state.usingCache) {
      init();
    } else {
      setConnectionState('online');
      refreshForecast({ force: true, silent: true });
    }
  });
}

async function init() {
  if (!state.eventsBound) {
    startSky();
    startClock();
    bindTabNav();
    bindEvents();
    state.eventsBound = true;
  }

  try {
    const [meta, session] = await Promise.all([api('meta'), api('profile')]);
    state.meta = meta;
    state.session = session;
    state.booted = true;
    state.usingCache = false;
    state.liveForecast = Boolean(session.liveForecastDefault);
    $('modeLive').classList.toggle('on', state.liveForecast);
    $('modeDemo').classList.toggle('on', !state.liveForecast);
    syncAiControls(true);
    $('editProfileBtn').disabled = false;

    populateSelectors();
    syncCommuteDefaults();
    renderAll();
    saveOfflineCache(meta, session);
    calculateImpact();
    setConnectionState(navigator.onLine === false ? 'offline' : 'online');

    if (state.liveForecast) {
      refreshForecast();
    }
  } catch (err) {
    const cached = loadOfflineCache();
    const isOff = navigator.onLine === false || err?.isNetwork;
    if (cached && !state.booted) {
      state.meta = cached.meta;
      state.session = cached.session;
      state.booted = true;
      state.usingCache = true;
      $('editProfileBtn').disabled = false;
      populateSelectors();
      syncCommuteDefaults();
      syncAiControls(false);
      renderAll();
      setConnectionState(
        'offline',
        `Offline — Loaded cached ${cached.session.profile.city} data (${cached.savedAt}). Tap Retry when mobile data returns.`
      );
    } else if (!state.booted) {
      setConnectionState(
        isOff ? 'offline' : 'error',
        isOff
          ? 'Offline — Mobile data or Wi-Fi unavailable. Reconnect and tap Retry.'
          : 'Could not connect to the Saans server. Tap Retry to reconnect.'
      );
      $('readNote').textContent = 'Connection unavailable — check mobile data or Wi-Fi and tap Retry above.';
    }
  }
}

window.addEventListener('unhandledrejection', e => {
  if (e?.reason?.name === 'AbortError') e.preventDefault();
});

init();
