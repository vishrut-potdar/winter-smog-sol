/**
 * @fileoverview Tab 3 (Indoor Air Advisor) rendering and Household Profile modal management.
 */

import { $, el, sourceLink, toast, saveOfflineCache, state } from './state.js';
import { api } from './api.js';
import { buildDonutChart } from './charts.js';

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
      top.append(el('h3', 'a-t', item.title), el('span', 'a-time', item.tierLabel));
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
 * Submits the household profile dialog form and persists updated settings.
 * @param {SubmitEvent} event - Form submit event.
 * @param {{ onSaved: () => void, onRefreshLive: () => void }} callbacks - Post-save render hooks.
 */
export async function handleProfileSubmit(event, { onSaved, onRefreshLive }) {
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
    onSaved();
    if (state.liveForecast) onRefreshLive();
    toast('Profile saved');
  } catch (err) {
    $('profileError').textContent = err?.isNetwork
      ? 'Offline — connect to mobile data or Wi-Fi to save profile changes.'
      : err.message;
  } finally {
    submitBtn.disabled = false;
  }
}
