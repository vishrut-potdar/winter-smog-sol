/**
 * @fileoverview Shared client state, constants, DOM utilities, and offline cache helpers.
 */

export const SVG_NS = 'http://www.w3.org/2000/svg';

export const CACHE_META_KEY = 'saans_cached_meta';
export const CACHE_SESSION_KEY = 'saans_cached_session';
export const CACHE_TIME_KEY = 'saans_cached_at';

export const BAND_COLORS = {
  good: '#4e9a3b',
  satisfactory: '#6d9a2e',
  moderate: '#b8940d',
  poor: '#c97b22',
  'very-poor': '#c74a35',
  severe: '#8f2f52'
};

export const CATEGORICAL_COLORS = ['#a06f10', '#46748c', '#4e9a3b', '#c97b22', '#8f2f52'];

export const HOTSPOT_TYPES = [
  'Waste Burning',
  'Leaf Bonfire',
  'Construction Dust',
  'Vehicle Idling',
  'Diesel Generator',
  'Biomass Smoke'
];

export const BASEMAPS = {
  street: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
  terrain: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
  satellite: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
};

/**
 * Safely parses a JSON array stored in localStorage.
 * @param {string} key - Storage key to read.
 * @returns {Array<unknown>} Parsed array or empty array on failure.
 */
function readStoredArray(key) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // Ignore storage access or malformed JSON errors and start empty
    return [];
  }
}

/** @type {Record<string, any>} */
export const state = {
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
  hotspots: readStoredArray('saans_hotspots'),
  snapshots: readStoredArray('saans_snapshots'),
  basemap: 'street',
  online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  usingCache: false,
  booted: false,
  eventsBound: false
};

/**
 * Shorthand element lookup by DOM ID.
 * @param {string} id - Element ID.
 * @returns {HTMLElement | null}
 */
export const $ = id => document.getElementById(id);

/**
 * Creates an HTML element with optional class name and text content.
 * @param {string} tag - HTML tag name.
 * @param {string} [className] - Space-separated CSS classes.
 * @param {string | number | null} [text] - Safe textContent (never innerHTML).
 * @returns {HTMLElement}
 */
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/**
 * Creates an SVG namespaced element with attributes and optional text.
 * @param {string} tag - SVG tag name.
 * @param {Record<string, string | number>} [attrs] - Attributes map.
 * @param {string | number} [text] - Optional textContent.
 * @returns {SVGElement}
 */
export function svgEl(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  if (text !== undefined) node.textContent = String(text);
  return node;
}

/**
 * Builds an external reference anchor for a reviewed scientific source.
 * @param {{ url: string, short?: string, name: string }} source - Source metadata.
 * @returns {HTMLAnchorElement}
 */
export function sourceLink(source) {
  const a = document.createElement('a');
  a.href = source.url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = (source.short || source.name) + ' ↗';
  return a;
}

/**
 * Displays a transient status toast message.
 * @param {string} msg - Message to announce in #toast.
 */
export function toast(msg) {
  const t = $('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._tm);
  toast._tm = setTimeout(() => t.classList.remove('show'), 2600);
}

/**
 * Returns local calendar date key formatted as YYYY-MM-DD.
 * @returns {string}
 */
export function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Returns today's completed daily action IDs from session checklist.
 * @returns {string[]}
 */
export function getCompletedIds() {
  const cl = state.session?.checklist;
  if (!cl || cl.date !== todayKey() || !Array.isArray(cl.completed)) return [];
  return cl.completed;
}

/**
 * Persists metadata and active session to localStorage for offline recovery.
 * @param {Record<string, any>} meta - App metadata payload.
 * @param {Record<string, any>} session - Active session payload.
 */
export function saveOfflineCache(meta, session) {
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

/**
 * Loads the last cached metadata and session snapshot from localStorage.
 * @returns {{ meta: Record<string, any>, session: Record<string, any>, savedAt: string } | null}
 */
export function loadOfflineCache() {
  try {
    const meta = JSON.parse(localStorage.getItem(CACHE_META_KEY) || 'null');
    const session = JSON.parse(localStorage.getItem(CACHE_SESSION_KEY) || 'null');
    const savedAt = localStorage.getItem(CACHE_TIME_KEY) || 'earlier';
    if (meta?.cities && session?.profile?.city) return { meta, session, savedAt };
  } catch {
    // Ignore invalid JSON or storage restrictions when offline cache is unreadable
  }
  return null;
}

/**
 * Updates the #netBanner connectivity indicator and state flags.
 * @param {'online' | 'offline' | 'error'} mode - Connection status mode.
 * @param {string} [customMsg] - Optional override message.
 */
export function setConnectionState(mode, customMsg = '') {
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
