/**
 * @fileoverview City search, Open-Meteo geocoding, tab switching, and live/demo forecast refreshing.
 */

import { $, el, toast, saveOfflineCache, state } from './state.js';
import { api } from './api.js';
import { renderRadarMap } from './map.js';
import { renderAll } from './views.js';
import { calculateImpact, syncCommuteDefaults } from './views-commute.js';

let forecastAbort;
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
 * Opens or closes the city search dropdown and syncs `#searchInput` aria-expanded.
 * @param {boolean} isOpen - Target open state.
 * @param {{ returnFocus?: boolean }} [opts={}] - Focus restoration option.
 */
export function setSearchOpen(isOpen, { returnFocus = false } = {}) {
  $('searchList').classList.toggle('show', isOpen);
  $('searchInput').setAttribute('aria-expanded', String(isOpen));
  if (!isOpen && returnFocus) $('searchInput').focus();
}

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

function clearSearchPending() {
  clearTimeout(geocodeTimer);
  geocodeAbort?.abort();
}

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
 * Handles keyboard navigation, Escape closing, and Enter city selection inside `#searchInput`.
 * @param {KeyboardEvent} e - Keydown event on `#searchInput`.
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
    let chosen = searchMatches[searchHl] || searchMatches[0] || null;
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
