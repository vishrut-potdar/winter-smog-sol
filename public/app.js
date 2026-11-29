/**
 * @fileoverview Saans browser entrypoint wiring WCAG 2.1 AA navigation, UI events, and session initialization.
 */

import { $, toast, saveOfflineCache, loadOfflineCache, setConnectionState, state } from './js/state.js';
import { api } from './js/api.js';
import { startSky } from './js/sky.js';
import { renderTimeline } from './js/charts.js';
import { retryRadarMap, setRadarBasemap, centerRadarMap, zoomRadarIn, zoomRadarOut } from './js/map.js';
import {
  applyGeminiKeyInput, clearGeminiKey, syncAiControls,
  openAiDrawer, closeAiDrawer, setAiKeyBarOpen, renderChat, submitQuestion, startVoiceInput
} from './js/assistant.js';
import {
  switchTab, setSearchOpen, renderCitySearch, switchCity, refreshForecast, handleSearchKeydown
} from './js/search.js';
import {
  startClock, setNotifOpen, renderNotifications, setNowNavigateHandler,
  renderIndoor, populateSelectors, openProfileModal, handleProfileSubmit,
  calculateImpact, syncCommuteDefaults, handleLogTrip, handleClearTrips,
  renderCommunity, renderOffline, handleCopyPlan, handleDownloadPlan,
  handleHotspotSubmit, handleSaveSnapshot, handleExportPack, handleImportPack, handleClearSnapshots,
  renderAll
} from './js/views.js';

/**
 * Hydrates shared state and renders the dashboard from a live or cached session.
 * @param {Record<string, any>} meta - App metadata.
 * @param {Record<string, any>} session - Active session payload.
 * @param {boolean} usingCache - Whether loaded from offline localStorage cache.
 */
function hydrateSession(meta, session, usingCache) {
  state.meta = meta;
  state.session = session;
  state.booted = true;
  state.usingCache = usingCache;
  $('editProfileBtn').disabled = false;
  populateSelectors();
  syncCommuteDefaults();
  syncAiControls(!usingCache);
  renderAll();
}

/**
 * Updates active/aria-pressed toggle state for Live vs Demo forecast buttons.
 * @param {boolean} live - Whether live forecast mode is active.
 */
function updateForecastModeUI(live) {
  state.liveForecast = live;
  $('modeLive').classList.toggle('on', live);
  $('modeLive').setAttribute('aria-pressed', String(live));
  $('modeDemo').classList.toggle('on', !live);
  $('modeDemo').setAttribute('aria-pressed', String(!live));
}

/**
 * Attaches ArrowLeft/ArrowRight/Home/End keyboard navigation to a role="tablist" container.
 * @param {HTMLElement | null} container - Tablist element.
 * @param {string} tabSelector - Selector for tab items inside container.
 * @param {(tabEl: HTMLElement) => void} onActivate - Callback invoked with the newly selected tab element.
 */
function bindTablistKeys(container, tabSelector, onActivate) {
  if (!container) return;
  container.addEventListener('keydown', e => {
    const tabs = [...container.querySelectorAll(tabSelector)];
    const curIdx = tabs.indexOf(e.target.closest(tabSelector));
    if (curIdx === -1 || !tabs.length) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx === -1) return;
    e.preventDefault();
    onActivate(tabs[nextIdx]);
  });
}

/**
 * Binds primary navbar tab clicks, roving-tabindex arrow navigation, and inner tablists.
 */
function bindTabNav() {
  setNowNavigateHandler(switchTab);
  for (const link of document.querySelectorAll('.nav-links a[data-tab], .brand[data-tab]')) {
    link.addEventListener('click', e => {
      e.preventDefault();
      switchTab(link.dataset.tab);
    });
  }
  bindTablistKeys($('navLinks'), 'a[data-tab]', tab => switchTab(tab.dataset.tab, { focusTab: true }));

  const bindInnerTabs = (selector, onPick) => {
    const btns = [...document.querySelectorAll(selector)];
    const activate = btn => {
      for (const b of btns) {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
        b.setAttribute('tabindex', active ? '0' : '-1');
      }
      onPick(btn);
    };
    btns.forEach(btn => btn.addEventListener('click', () => activate(btn)));
    if (btns[0]) bindTablistKeys(btns[0].closest('[role="tablist"]'), selector, tab => { activate(tab); tab.focus(); });
  };
  bindInnerTabs('[data-tier]', btn => { state.indoorTier = btn.dataset.tier; renderIndoor(); });
  bindInnerTabs('[data-audience]', btn => { state.audience = btn.dataset.audience; renderCommunity(); });
}

/**
 * Binds all interactive dashboard controls, modals, drawers, and Escape/offline listeners.
 */
function bindEvents() {
  const on = (id, ev, fn) => $(id)?.addEventListener(ev, fn);
  const clearManualInputs = () => { $('manualAqi').value = ''; $('readingTime').value = ''; };

  on('btnBell', 'click', e => { e.stopPropagation(); setNotifOpen(!$('notifPanel').classList.contains('open')); });
  on('notifClear', 'click', () => { state.dismissedNotifs = true; renderNotifications(); });
  on('searchInput', 'focus', () => { renderCitySearch($('searchInput').value); setSearchOpen(true); });
  on('searchInput', 'input', () => { renderCitySearch($('searchInput').value); setSearchOpen(true); });
  on('searchInput', 'keydown', handleSearchKeydown);

  document.addEventListener('click', e => {
    if (!e.target.closest('.bellwrap')) setNotifOpen(false);
    if (!e.target.closest('.search')) setSearchOpen(false);
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || $('profileDialog')?.open) return;
    if ($('searchList').classList.contains('show')) { e.preventDefault(); setSearchOpen(false, { returnFocus: true }); }
    else if ($('notifPanel').classList.contains('open')) { e.preventDefault(); setNotifOpen(false, { returnFocus: true }); }
    else if ($('aiPanel').classList.contains('open')) { e.preventDefault(); closeAiDrawer({ returnFocus: true }); }
  });

  on('modeDemo', 'click', () => { updateForecastModeUI(false); refreshForecast({ force: true, silent: false, onUnbooted: init }); });
  on('modeLive', 'click', () => { updateForecastModeUI(true); refreshForecast({ force: true, silent: false, onUnbooted: init }); });
  on('btnRefresh', 'click', () => refreshForecast({ force: true, silent: false, onUnbooted: init }));
  on('nowBtn', 'click', () => { state.scrubIdx = null; renderTimeline(state.session.forecast); });
  on('wPrev', 'click', () => $('wheelStrip').scrollBy({ top: -150, behavior: 'smooth' }));
  on('wNext', 'click', () => $('wheelStrip').scrollBy({ top: 150, behavior: 'smooth' }));

  on('radAlertJumpBtn', 'click', () => $('radarAlertsSection').scrollIntoView({ behavior: 'smooth' }));
  on('radarRetryBtn', 'click', () => retryRadarMap(switchCity));
  for (const btn of document.querySelectorAll('.r-basemap-btn')) {
    btn.addEventListener('click', () => {
      for (const b of document.querySelectorAll('.r-basemap-btn')) {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      }
      setRadarBasemap(btn.dataset.base);
    });
  }
  on('rBtnCenter', 'click', centerRadarMap);
  on('rBtnZoomIn', 'click', zoomRadarIn);
  on('rBtnZoomOut', 'click', zoomRadarOut);

  on('editProfileBtn', 'click', () => openProfileModal(false));
  on('enterAqiBtn', 'click', () => openProfileModal(true));
  on('cancelProfileBtn', 'click', () => $('profileDialog').close());
  on('clearManualBtn', 'click', clearManualInputs);
  on('profileCity', 'change', clearManualInputs);
  on('profileForm', 'submit', e =>
    handleProfileSubmit(e, {
      onSaved: () => { syncCommuteDefaults(); renderAll(); calculateImpact(); },
      onRefreshLive: () => refreshForecast({ onUnbooted: init })
    })
  );

  on('impactForm', 'input', calculateImpact);
  on('impactForm', 'submit', e => e.preventDefault());
  on('logTripBtn', 'click', handleLogTrip);
  on('clearTripsBtn', 'click', handleClearTrips);
  on('copyPlanBtn', 'click', handleCopyPlan);
  on('downloadPlanBtn', 'click', handleDownloadPlan);
  for (const btn of document.querySelectorAll('#sevBtns .sevb')) {
    btn.addEventListener('click', () => {
      state.hotspotSev = Number(btn.dataset.s);
      for (const b of document.querySelectorAll('#sevBtns .sevb')) {
        const active = b === btn;
        b.classList.toggle('on', active);
        b.setAttribute('aria-pressed', String(active));
      }
    });
  }
  on('cSubmit', 'click', handleHotspotSubmit);

  const rerenderOffline = () => renderOffline(renderAll);
  on('offSave', 'click', () => handleSaveSnapshot(rerenderOffline));
  on('offExport', 'click', handleExportPack);
  on('offImportBtn', 'click', () => $('offImport').click());
  on('offImport', 'change', () => handleImportPack(renderAll));
  on('offClear', 'click', () => handleClearSnapshots(rerenderOffline));

  on('aiMain', 'click', () => ($('aiPanel').classList.contains('open') ? closeAiDrawer() : openAiDrawer()));
  on('aiClose', 'click', () => closeAiDrawer({ returnFocus: true }));
  on('aiKeyBtn', 'click', () => setAiKeyBarOpen($('aiKeyBar').hidden));
  on('saveGeminiKey', 'click', () => applyGeminiKeyInput($('geminiKeyInput').value));
  on('geminiKeyInput', 'keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); applyGeminiKeyInput($('geminiKeyInput').value); }
  });
  on('clearGeminiKey', 'click', clearGeminiKey);
  on('useAI', 'change', () => syncAiControls(false));
  on('aiClear', 'click', () => { state.messages = []; renderChat(); });
  on('aiMic', 'click', startVoiceInput);
  on('aiSttBtn', 'click', startVoiceInput);
  on('askForm', 'submit', e => {
    e.preventDefault();
    const val = $('questionInput').value;
    $('questionInput').value = '';
    submitQuestion(val);
  });
  for (const chip of document.querySelectorAll('#aiChips .chip')) {
    chip.addEventListener('click', () => submitQuestion(chip.dataset.question));
  }

  on('netRetryBtn', 'click', async () => {
    $('netRetryBtn').disabled = true;
    try {
      if (!state.booted || state.usingCache) await init();
      else await refreshForecast({ force: true, silent: false, onUnbooted: init });
    } finally {
      $('netRetryBtn').disabled = false;
    }
  });
  window.addEventListener('offline', () => { setConnectionState('offline'); toast('Connection lost — switched to offline mode'); });
  window.addEventListener('online', () => {
    toast('Back online — syncing latest data…');
    if (!state.booted || state.usingCache) init();
    else { setConnectionState('online'); refreshForecast({ force: true, silent: true, onUnbooted: init }); }
  });
}

/**
 * Initializes sky canvas, clock, navigation, event listeners, and initial session state.
 */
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
    updateForecastModeUI(Boolean(session.liveForecastDefault));
    hydrateSession(meta, session, false);
    saveOfflineCache(meta, session);
    calculateImpact();
    setConnectionState(navigator.onLine === false ? 'offline' : 'online');
    if (state.liveForecast) refreshForecast({ onUnbooted: init });
  } catch (err) {
    const cached = loadOfflineCache();
    const isOff = navigator.onLine === false || err?.isNetwork;
    if (cached && !state.booted) {
      hydrateSession(cached.meta, cached.session, true);
      setConnectionState('offline', `Offline — Loaded cached ${cached.session.profile.city} data (${cached.savedAt}). Tap Retry when mobile data returns.`);
    } else if (!state.booted) {
      setConnectionState(
        isOff ? 'offline' : 'error',
        isOff ? 'Offline — Mobile data or Wi-Fi unavailable. Reconnect and tap Retry.' : 'Could not connect to the Saans server. Tap Retry to reconnect.'
      );
      $('readNote').textContent = 'Connection unavailable — check mobile data or Wi-Fi and tap Retry above.';
    }
  }
}

window.addEventListener('unhandledrejection', e => {
  if (e?.reason?.name === 'AbortError') e.preventDefault();
});

init();
