/**
 * @fileoverview Tab 4 (Commute & Impact Tracker) dual-impact CO2/PM2.5 calculator and accessible trip log.
 */

import { $, el, toast, saveOfflineCache, state } from './state.js';
import { api } from './api.js';
import { renderCommuteGraph, renderImpactPie } from './charts.js';
import { renderNotifications } from './views-now.js';

let impactAbort;
let clearConfirmTimer;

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
 * Aligns commute calculator defaults with the active household commute mode.
 */
export function syncCommuteDefaults() {
  const { commute } = state.session.profile;
  $('fromMode').value = commute === 'remote' ? 'car' : commute;
  $('toMode').value = commute === 'metro' ? 'remote' : 'metro';
}

/**
 * Applies a mode selection from the commute comparison SVG bar chart.
 * @param {string} baseline - Baseline commute mode key.
 * @param {string} targetMode - Selected alternative mode key.
 */
export function selectCommuteMode(baseline, targetMode) {
  $('fromMode').value = baseline;
  $('toMode').value = targetMode;
  calculateImpact();
}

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

function resetClearTripsConfirm() {
  clearTimeout(clearConfirmTimer);
  const btn = $('clearTripsBtn');
  if (!btn) return;
  delete btn.dataset.confirm;
  btn.textContent = 'CLEAR HISTORY';
}

/**
 * Renders the logged commute switches list and updates the impact pie chart.
 */
export function renderTrips() {
  const { trips } = state.session;
  const { modes } = state.meta;
  resetClearTripsConfirm();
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
          // Restore button state on failed deletion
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
 * Clears all logged commute switches using non-blocking two-step inline confirmation.
 */
export async function handleClearTrips() {
  const btn = $('clearTripsBtn');
  if (btn.dataset.confirm !== '1') {
    btn.dataset.confirm = '1';
    btn.textContent = 'CONFIRM CLEAR?';
    toast('Tap again within 4s to confirm clearing commute history.');
    clearTimeout(clearConfirmTimer);
    clearConfirmTimer = setTimeout(resetClearTripsConfirm, 4000);
    return;
  }

  resetClearTripsConfirm();
  try {
    await api('trips', 'DELETE');
    await reloadTrips();
    saveOfflineCache(state.meta, state.session);
    $('tripStatus').textContent = 'CLEARED';
  } catch {
    toast('Could not clear history.');
  }
}
