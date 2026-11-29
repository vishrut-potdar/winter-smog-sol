/**
 * @fileoverview Tabs 5–7: Community clean-air plan, Hotspot reporter, Sources/SDG research, and Offline field pack.
 */

import { $, el, sourceLink, toast, saveOfflineCache, state, HOTSPOT_TYPES } from './state.js';
import { api } from './api.js';
import { renderNotifications } from './views-now.js';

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
      btn.setAttribute('aria-pressed', String(state.hotspotType === type));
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
      left.append(el('h3', 'a-t', src.name), el('div', 'a-time', src.short));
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
      card.append(el('div', 'a-time', item.k), el('h3', 'a-t', item.title), el('div', 'a-b', item.body));
      return card;
    })
  );
}

/**
 * Renders Tab 7 offline field pack summary and saved local snapshot history.
 * @param {() => void} onRestored - Callback to re-render the full dashboard after restoring a snapshot.
 */
export function renderOffline(onRestored) {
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
      const box = el('div', 'fitem fitem-row');
      const left = el('div');
      left.append(el('div', 'a-t', `${snap.profile.city} · AQI ${snap.reading.value}`), el('div', 'a-time', snap.savedAt));
      const restore = el('button', 'obtn', 'Restore');
      restore.type = 'button';
      restore.addEventListener('click', async () => {
        try {
          state.session = await api('profile', 'PUT', snap.profile);
          onRestored();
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
 * @param {() => void} onSaved - Re-render offline view callback.
 */
export function handleSaveSnapshot(onSaved) {
  state.snapshots.unshift({
    savedAt: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST',
    profile: state.session.profile,
    reading: state.session.reading
  });
  state.snapshots = state.snapshots.slice(0, 10);
  localStorage.setItem('saans_snapshots', JSON.stringify(state.snapshots));
  onSaved();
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
 * @param {() => void} onImported - Callback to re-render dashboard after import.
 */
export async function handleImportPack(onImported) {
  const file = $('offImport').files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (!parsed?.profile?.city) throw new Error('Invalid file');
    state.session = await api('profile', 'PUT', parsed.profile);
    onImported();
    toast('Field pack imported');
  } catch {
    toast('Invalid field pack JSON.');
  }
}

/**
 * Clears all locally saved field pack snapshots.
 * @param {() => void} onCleared - Re-render offline view callback.
 */
export function handleClearSnapshots(onCleared) {
  state.snapshots = [];
  localStorage.removeItem('saans_snapshots');
  onCleared();
  toast('Snapshots cleared');
}
