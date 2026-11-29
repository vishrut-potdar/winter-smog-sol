/**
 * @fileoverview Tab 1 (Now) hero, condition wheel, daily planner, Smog Map alerts, notifications, and live clock.
 */

import { $, el, sourceLink, toast, todayKey, getCompletedIds, saveOfflineCache, state, BAND_COLORS } from './state.js';
import { api } from './api.js';

let navigateTab = null;

/**
 * Registers the tab switcher callback used by interactive alert notifications.
 * @param {(tabId: string) => void} fn - Tab switch function.
 */
export function setNowNavigateHandler(fn) {
  navigateTab = fn;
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
 * Opens or closes the notification popover and syncs `#btnBell` aria-expanded.
 * @param {boolean} isOpen - Target open state.
 * @param {{ returnFocus?: boolean }} [opts={}] - Focus restoration option.
 */
export function setNotifOpen(isOpen, { returnFocus = false } = {}) {
  $('notifPanel').classList.toggle('open', isOpen);
  $('btnBell').setAttribute('aria-expanded', String(isOpen));
  if (!isOpen && returnFocus) $('btnBell').focus();
}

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
 * Renders the notification bell badge, nav alert dot, and `#notifList` items.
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
    const btn = el('button', 'n-item');
    btn.type = 'button';
    btn.addEventListener('click', () => {
      setNotifOpen(false);
      if (navigateTab) navigateTab(item.tab);
    });
    btn.append(el('div', 'a-time', item.time), el('div', 'a-t', item.title), el('div', 'a-b', item.body));
    return btn;
  });
  $('notifList').replaceChildren(...nodes);
}

/**
 * Renders the Tab 1 hero AQI header and household summary.
 */
export function renderHero() {
  const { profile, reading, forecast } = state.session;
  const { vulnerableGroups, modes } = state.meta;
  const bandCol = BAND_COLORS[reading.band.key] || '#8f2f52';

  $('tCity').textContent = profile.city;
  const region = reading.cityInfo.region || '';
  $('tSub').textContent = /india/i.test(region) || profile.customCity ? region : `${region} · India`;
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
      top.append(el('h3', 'a-t', action.title));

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
      card.append(el('div', 'a-time', s.meta), el('h3', 'a-t', s.title), el('div', 'a-b', s.body));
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
