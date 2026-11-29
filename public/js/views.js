/**
 * @fileoverview Dashboard tab rendering, notifications, city search, commute impact, community, offline pack, and profile modal.
 */

import {
  $,
  el,
  sourceLink,
  toast,
  todayKey,
  getCompletedIds,
  saveOfflineCache,
  state,
  BAND_COLORS,
  HOTSPOT_TYPES
} from './state.js';
import { api } from './api.js';
import { drawSkyFrame } from './sky.js';
import {
  buildDonutChart,
  renderTimeline,
  renderAirPanel,
  renderCommuteGraph,
  renderImpactPie
} from './charts.js';
import { renderRadarMap } from './map.js';
import { renderChat } from './assistant.js';

let forecastAbort;
let impactAbort;
let geocodeAbort;
let geocodeTimer;
let searchMatches = [];
let searchHl = 0;

/**
 * Switches active dashboard tab, updates ARIA tab states and roving tabindex, and renders map when needed.
 * @param {string} tabId - Tab identifier suffix (e.g., `now`, `radar`, `indoor`).
 * @param {{ focusTab?: boolean }} [opts={}] - Navigation options.
 */
export function switchTab(tabId, { focusTab = false } = {}) {
  for (const sec of document.querySelectorAll('.tab')) {
    sec.classList.toggle('on', sec.id === 'tab-' + tabId);
  }
  let activeLink = null;
  for (const link of document.querySelectorAll('#navLinks a[data-tab]')) {
    const isActive = link.dataset.tab === tabId;
    link.classList.toggle('active', isActive);
    link.setAttribute('aria-selected', String(isActive));
    link.setAttribute('tabindex', isActive ? '0' : '-1');
    if (isActive) activeLink = link;
  }
  if (focusTab && activeLink) activeLink.focus();
  if (tabId === 'radar' && state.meta && state.session) {
    setTimeout(() => renderRadarMap(switchCity), 50);
  }
  window.scrollTo({ top: 0, behavior: 'auto' });
}

/**
 * Starts the Asia/Kolkata live clock in the navbar and footer.
 */
export function startClock() {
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

/**
 * Opens or closes the notification popover and syncs #btnBell aria-expanded.
 * @param {boolean} isOpen - Target open state.
 * @param {{ returnFocus?: boolean }} [opts={}] - Focus restoration option.
 */
export function setNotifOpen(isOpen, { returnFocus = false } = {}) {
  $('notifPanel').classList.toggle('open', isOpen);
  $('btnBell').setAttribute('aria-expanded', String(isOpen));
  if (!isOpen && returnFocus) $('btnBell').focus();
}

/**
 * Collects active AQI, inversion, commute trade-off, and local hotspot alerts.
 * @returns {Array<{ title: string, body: string, time: string, tab: string }>}
 */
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

/**
 * Renders the notification bell badge, nav alert dot, and #notifList items.
 */
export function renderNotifications() {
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
      setNotifOpen(false);
      switchTab(item.tab);
    });
    box.append(el('div', 'a-time', item.time), el('div', 'a-t', item.title), el('div', 'a-b', item.body));
    return box;
  });
  $('notifList').replaceChildren(...nodes);
}

/**
 * Opens or closes the city search dropdown and syncs #searchInput aria-expanded.
 * @param {boolean} isOpen - Target open state.
 * @param {{ returnFocus?: boolean }} [opts={}] - Focus restoration option.
 */
export function setSearchOpen(isOpen, { returnFocus = false } = {}) {
  $('searchList').classList.toggle('show', isOpen);
  $('searchInput').setAttribute('aria-expanded', String(isOpen));
  if (!isOpen && returnFocus) $('searchInput').focus();
}

/**
 * Moves the highlighted option inside #searchList by delta steps.
 * @param {number} delta - Direction offset (+1 or -1).
 */
function moveSearchHighlight(delta) {
  if (!searchMatches.length) return;
  searchHl = (searchHl + delta + searchMatches.length) % searchMatches.length;
  [...$('searchList').children].forEach((n, i) => {
    const active = i === searchHl;
    n.classList.toggle('hl', active);
    if (n.getAttribute('role') === 'option') {
      n.setAttribute('aria-selected', String(active));
    }
  });
}

/**
 * Returns the currently highlighted search candidate (or first match).
 * @returns {Record<string, any> | null}
 */
function getHighlightedSearchMatch() {
  return searchMatches[searchHl] || searchMatches[0] || null;
}

/**
 * Cancels any pending debounced geocode lookup.
 */
function clearSearchPending() {
  clearTimeout(geocodeTimer);
  geocodeAbort?.abort();
}

/**
 * Filters built-in cities and aliases matching the user query.
 * @param {string} q - Lowercased trimmed search string.
 * @returns {Array<Record<string, any>>}
 */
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

/**
 * Populates #searchList listbox options from candidate cities.
 * @param {Array<Record<string, any>>} list - Matching city items.
 */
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
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(idx === searchHl));
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', async e => {
      e.preventDefault();
      setSearchOpen(false);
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

/**
 * Updates local search matches immediately and debounces remote geocoding for >=2 chars.
 * @param {string} [query=''] - Current search input text.
 */
export function renderCitySearch(query = '') {
  const q = query.trim().toLowerCase();
  const local = getLocalCityMatches(q);
  drawSearchDropdown(local);

  clearSearchPending();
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

/**
 * Switches the active city profile on the server and refreshes views, map, and forecast.
 * @param {string} city - Target city name.
 * @param {Record<string, any> | null} [customCity=null] - Custom geocoded coordinates when not built-in.
 */
export async function switchCity(city, customCity = null) {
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
      renderRadarMap(switchCity);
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

/**
 * Renders the Tab 1 hero AQI header and household summary.
 */
export function renderHero() {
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

/**
 * Renders the scrollable Household & Conditions card wheel and pagination dots.
 */
export function renderConditionWheel() {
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

/**
 * Toggles completion state of a daily action item and persists to the server.
 * @param {string} actionId - Daily action identifier.
 */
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

/**
 * Renders the personalized daily routine strip and action checklist.
 */
export function renderPlanner() {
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

/**
 * Renders the Smog Map alert banner, telemetry cards, and triage signals.
 */
export function renderRadarAlerts() {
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

/**
 * Renders Tab 3 indoor readiness donut chart and tiered advisor cards.
 */
export function renderIndoor() {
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

/**
 * Returns the active commute comparison form payload.
 * @returns {{ from: string, to: string, km: number, occupants: number }}
 */
export const currentTripPayload = () => ({
  from: $('fromMode').value,
  to: $('toMode').value,
  km: $('tripKm').valueAsNumber,
  occupants: $('tripOccupants').valueAsNumber
});

const formatDelta = val =>
  val > 0.005 ? `−${val.toFixed(2)} kg avoided` : val < -0.005 ? `+${Math.abs(val).toFixed(2)} kg added` : '0.00 kg';

/**
 * Evaluates dual-impact CO2 and PM2.5 exposure comparison via `/api/impact`.
 */
export async function calculateImpact() {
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
      renderCommuteGraph(selectCommuteMode);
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

/**
 * Applies a mode selection from the commute comparison SVG bar chart.
 * @param {string} baseline - Baseline commute mode key.
 * @param {string} targetMode - Selected alternative mode key.
 */
function selectCommuteMode(baseline, targetMode) {
  $('fromMode').value = baseline;
  $('toMode').value = targetMode;
  calculateImpact();
}

/**
 * Renders the logged commute switches list and updates the impact pie chart.
 */
export function renderTrips() {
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

/**
 * Fetches latest logged trips from `/api/trips` and re-renders the tracker.
 */
export async function reloadTrips() {
  const data = await api('trips');
  state.session.trips = data.trips;
  state.session.tripStats = data.stats;
  renderTrips();
}

/**
 * Builds the plain-text shareable collective clean-air plan for copy/download.
 * @returns {string}
 */
export function buildCommunityShareText() {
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

/**
 * Renders Tab 5 collective clean-air pledges, hotspot type chips, and recent reports.
 */
export function renderCommunity() {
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

/**
 * Renders Tab 6 reviewed scientific sources, winter smog science, and SDG alignment cards.
 */
export function renderSourcesAndScience() {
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

/**
 * Renders Tab 7 offline field pack summary and saved local snapshot history.
 */
export function renderOffline() {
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
    ...state.snapshots.map(snap => {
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

/**
 * Populates city, commute mode, and vulnerable group selectors from metadata.
 */
export function populateSelectors() {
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

/**
 * Aligns commute calculator defaults with the active household commute mode.
 */
export function syncCommuteDefaults() {
  const { commute } = state.session.profile;
  $('fromMode').value = commute === 'remote' ? 'car' : commute;
  $('toMode').value = commute === 'metro' ? 'remote' : 'metro';
}

/**
 * Opens the Household Profile modal pre-filled with the active profile.
 * @param {boolean} [focusManual=false] - Whether to focus the manual CPCB AQI input immediately.
 */
export function openProfileModal(focusManual = false) {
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

/**
 * Re-renders all dashboard sections, charts, alerts, assistant transcript, and sky backdrop.
 */
export function renderAll() {
  renderHero();
  renderTimeline(state.session.forecast);
  renderAirPanel();
  renderConditionWheel();
  renderPlanner();
  renderRadarAlerts();
  renderIndoor();
  renderCommuteGraph(selectCommuteMode);
  renderTrips();
  renderCommunity();
  renderSourcesAndScience();
  renderOffline();
  renderNotifications();
  renderChat();
  drawSkyFrame();
}

/**
 * Refreshes session profile and 24-hour PM2.5 forecast (demo or live Open-Meteo).
 * @param {{ force?: boolean, silent?: boolean, onUnbooted?: (() => Promise<void>) | null }} [opts={}] - Refresh options.
 */
export async function refreshForecast({ force = false, silent = false, onUnbooted = null } = {}) {
  if (!state.session) {
    if (onUnbooted) await onUnbooted();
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
      renderRadarMap(switchCity);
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

/**
 * Handles keyboard navigation, Escape closing, and Enter city selection inside #searchInput.
 * @param {KeyboardEvent} e - Keydown event on #searchInput.
 */
export async function handleSearchKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    setSearchOpen(false, { returnFocus: true });
    return;
  }
  if (e.key !== 'Tab' && !$('searchList').classList.contains('show')) {
    renderCitySearch($('searchInput').value);
    setSearchOpen(true);
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    moveSearchHighlight(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    moveSearchHighlight(-1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    let chosen = getHighlightedSearchMatch();
    const qVal = $('searchInput').value.trim();
    if (!chosen && qVal.length >= 2) {
      try {
        const data = await api('geocode?q=' + encodeURIComponent(qVal));
        chosen = data.results?.[0] || null;
      } catch {
        // Proceed without remote geocode fallback when offline or request fails
      }
    }
    if (chosen) {
      clearSearchPending();
      setSearchOpen(false);
      $('searchInput').value = '';
      $('searchInput').blur();
      await switchCity(chosen.name, chosen.builtIn ? null : chosen);
    }
  }
}

/**
 * Submits the household profile dialog form and persists updated settings.
 * @param {SubmitEvent} event - Form submit event.
 * @param {() => Promise<void>} onUnbooted - Fallback initializer if session is missing.
 */
export async function handleProfileSubmit(event, onUnbooted) {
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
    if (state.liveForecast) refreshForecast({ onUnbooted });
    calculateImpact();
    toast('Profile saved');
  } catch (err) {
    $('profileError').textContent = err?.isNetwork
      ? 'Offline — connect to mobile data or Wi-Fi to save profile changes.'
      : err.message;
  } finally {
    submitBtn.disabled = false;
  }
}

/**
 * Logs the active commute mode switch via `/api/trips` and refreshes totals.
 */
export async function handleLogTrip() {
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
}

/**
 * Clears all logged commute switches for the current session after confirmation.
 */
export async function handleClearTrips() {
  if (!confirm('Clear all logged commute switches for this session?')) return;
  try {
    await api('trips', 'DELETE');
    await reloadTrips();
    saveOfflineCache(state.meta, state.session);
    $('tripStatus').textContent = 'CLEARED';
  } catch {
    toast('Could not clear history.');
  }
}

/**
 * Copies the formatted community clean-air plan to clipboard.
 */
export async function handleCopyPlan() {
  try {
    await navigator.clipboard.writeText(buildCommunityShareText());
    $('shareStatus').textContent = 'COPIED';
    toast('Community plan copied');
  } catch {
    $('shareStatus').textContent = 'UNAVAILABLE';
  }
}

/**
 * Triggers download of a file built from text content.
 * @param {string} filename - Download filename.
 * @param {string} content - File body.
 * @param {string} mimeType - MIME type string.
 */
function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Downloads the community clean-air plan as a `.txt` file.
 */
export function handleDownloadPlan() {
  triggerDownload(
    `saans-community-plan-${state.session.profile.city.toLowerCase()}.txt`,
    buildCommunityShareText(),
    'text/plain;charset=utf-8'
  );
  $('shareStatus').textContent = 'DOWNLOADED';
}

/**
 * Records a local 3 km smog hotspot report in localStorage and updates alerts.
 */
export function handleHotspotSubmit() {
  const sevMap = { 1: 'Low', 2: 'Moderate', 3: 'High' };
  state.hotspots.unshift({
    city: state.session.profile.city,
    type: state.hotspotType,
    sevLabel: sevMap[state.hotspotSev] || 'Moderate',
    note: $('cNote').value.trim(),
    time:
      new Date().toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }) + ' IST'
  });
  state.hotspots = state.hotspots.slice(0, 20);
  localStorage.setItem('saans_hotspots', JSON.stringify(state.hotspots));
  $('cNote').value = '';
  state.dismissedNotifs = false;
  renderCommunity();
  renderNotifications();
  toast('Hotspot report filed');
}

/**
 * Saves an offline field pack snapshot of the active profile and AQI reading.
 */
export function handleSaveSnapshot() {
  state.snapshots.unshift({
    savedAt: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST',
    profile: state.session.profile,
    reading: state.session.reading
  });
  state.snapshots = state.snapshots.slice(0, 10);
  localStorage.setItem('saans_snapshots', JSON.stringify(state.snapshots));
  renderOffline();
  toast('Field pack snapshot saved');
}

/**
 * Exports the active session state as a portable JSON field pack file.
 */
export function handleExportPack() {
  triggerDownload(
    `saans-field-pack-${state.session.profile.city.toLowerCase()}.json`,
    JSON.stringify(state.session, null, 2),
    'application/json'
  );
  toast('Exported field pack .json');
}

/**
 * Imports a JSON field pack file selected via `#offImport` and restores its profile.
 */
export async function handleImportPack() {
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
}

/**
 * Clears all locally saved field pack snapshots.
 */
export function handleClearSnapshots() {
  state.snapshots = [];
  localStorage.removeItem('saans_snapshots');
  renderOffline();
  toast('Snapshots cleared');
}
