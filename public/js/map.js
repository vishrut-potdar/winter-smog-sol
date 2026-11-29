/**
 * @fileoverview Interactive Leaflet + Esri Smog Map with SVG station fallback and offline notice handling.
 */

import { $, svgEl, state, BASEMAPS } from './state.js';

let leafletMap = null;
let leafletTileLayer = null;
let leafletMarkers = [];
let tileErrorCount = 0;

/**
 * Returns the AQI band fill color for a map station marker.
 * @param {number} aqi - AQI numeric value.
 * @returns {string} Hex color string.
 */
function markerColor(aqi) {
  if (aqi > 400) return '#8f2f52';
  if (aqi > 300) return '#c74a35';
  if (aqi > 200) return '#c97b22';
  if (aqi > 100) return '#b8940d';
  return '#4e9a3b';
}

/**
 * Renders an interactive SVG schematic map when Leaflet is unavailable offline.
 * @param {Record<string, any>} allCities - Map of city names to coordinate/AQI records.
 * @param {Record<string, any>} profile - Active household profile.
 * @param {Record<string, any>} reading - Active AQI reading.
 * @param {(city: string, customInfo: any) => void} onSwitchCity - Callback when a marker is selected.
 */
function renderFallbackSvgMap(allCities, profile, reading, onSwitchCity) {
  const notice = $('radarMapNotice');
  if (notice) {
    $('radarMapNoticeText').textContent = 'Map library unavailable offline — schematic station map shown below.';
    notice.hidden = false;
  }

  const w = 680;
  const h = 340;
  const svg = svgEl('svg', {
    viewBox: `0 0 ${w} ${h}`,
    style: 'width:100%;height:100%;display:block;background:#e4e1d7',
    role: 'img',
    'aria-label': 'Interactive Indian CPCB station schematic map'
  });
  const proj = (lat, lon) => [
    ((lon - 68) / 26) * (w - 100) + 50,
    h - (((lat - 8) / 26) * (h - 60) + 30)
  ];

  for (const [name, info] of Object.entries(allCities)) {
    const [x, y] = proj(info.lat, info.lon);
    const isCur = name === profile.city;
    const aqi = isCur ? reading.value : info.demoAqi;
    const col = markerColor(aqi);
    const g = svgEl('g', {
      style: 'cursor:pointer',
      tabindex: '0',
      role: 'button',
      'aria-label': `Switch to ${name}, AQI ${aqi}`
    });
    const activate = () => onSwitchCity(name, state.meta.cities[name] ? null : info);
    g.addEventListener('click', activate);
    g.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activate();
      }
    });
    g.append(
      svgEl('circle', { cx: x, cy: y, r: isCur ? 11 : 7, fill: col, stroke: '#fff', 'stroke-width': isCur ? 3 : 1.5 }),
      svgEl('text', { x: x + 11, y: y + 4, fill: '#1b1e24', 'font-size': isCur ? 12 : 10.5, 'font-weight': isCur ? '700' : '500' }, `${name} (${aqi})`)
    );
    svg.append(g);
  }
  $('radarMap').replaceChildren(svg);
}

/**
 * Renders or updates the Leaflet smog map and station pins, or falls back to SVG when offline.
 * @param {(city: string, customInfo: any) => void} onSwitchCity - Callback invoked when clicking a city pin.
 */
export function renderRadarMap(onSwitchCity) {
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
    renderFallbackSvgMap(allCities, profile, reading, onSwitchCity);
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
    const col = markerColor(aqi);

    const marker = window.L.circleMarker([info.lat, info.lon], {
      radius: isCur ? 11 : 8,
      color: '#ffffff',
      weight: isCur ? 3 : 2,
      fillColor: col,
      fillOpacity: 0.92
    }).addTo(leafletMap);

    marker.bindTooltip(`${name}: AQI ${aqi}`, { direction: 'top' });
    marker.on('click', () => onSwitchCity(name, state.meta.cities[name] ? null : info));
    leafletMarkers.push(marker);
  }
}

/**
 * Retries loading Esri basemap tiles or re-renders the fallback map.
 * @param {(city: string, customInfo: any) => void} onSwitchCity - City selection callback.
 */
export function retryRadarMap(onSwitchCity) {
  tileErrorCount = 0;
  if ($('radarMapNotice')) $('radarMapNotice').hidden = true;
  if (leafletTileLayer) {
    leafletTileLayer.setUrl(BASEMAPS[state.basemap] || BASEMAPS.street);
  } else {
    renderRadarMap(onSwitchCity);
  }
}

/**
 * Switches the active Esri basemap style (`street`, `terrain`, or `satellite`).
 * @param {string} base - Basemap key in `BASEMAPS`.
 */
export function setRadarBasemap(base) {
  state.basemap = base;
  if (leafletMap && leafletTileLayer) {
    leafletTileLayer.setUrl(BASEMAPS[base] || BASEMAPS.street);
  }
}

/**
 * Re-centers the Leaflet map on the active city.
 */
export function centerRadarMap() {
  const p = state.session?.profile;
  if (!p) return;
  const info = state.meta.cities[p.city] || p.customCity;
  if (leafletMap && info) leafletMap.setView([info.lat, info.lon], 6);
}

/**
 * Zooms the Leaflet map in by one level.
 */
export function zoomRadarIn() {
  leafletMap?.zoomIn();
}

/**
 * Zooms the Leaflet map out by one level.
 */
export function zoomRadarOut() {
  leafletMap?.zoomOut();
}
