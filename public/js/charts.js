/**
 * @fileoverview SVG data visualizations: donut charts, 24h PM2.5 scrubbable curve, CPCB gauge, and commute comparison bars.
 */

import { $, el, svgEl, state, BAND_COLORS, CATEGORICAL_COLORS } from './state.js';

/**
 * Builds an accessible SVG donut chart paired with a legend container.
 * @param {Object} opts - Chart configuration.
 * @param {number} [opts.size=164] - SVG width/height in viewBox units.
 * @param {number} [opts.strokeWidth=22] - Ring stroke width.
 * @param {Array<{ label: string, value: number, color: string, display?: string }>} opts.slices - Donut segments.
 * @param {string} opts.centerBig - Primary center text.
 * @param {string} [opts.centerSub] - Secondary center subtitle.
 * @param {string} opts.ariaLabel - Accessible chart label.
 * @returns {[SVGElement, HTMLElement]} Tuple of SVG element and legend element.
 */
export function buildDonutChart({ size = 164, strokeWidth = 22, slices, centerBig, centerSub, ariaLabel }) {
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

/**
 * Converts an array of 2D points into a smooth Catmull-Rom cubic Bezier SVG path.
 * @param {Array<{ x: number, y: number }>} pts - Ordered curve points.
 * @returns {string} SVG path `d` string.
 */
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

/**
 * Renders the 24-hour scrubbable PM2.5 timeline curve and interactive pointer scrub overlay.
 * @param {{ rows?: Array<{ pm: number, label: string }>, windowAdvice?: string, bestSlot?: { pm: number, label: string }, peakSlot?: { pm: number, label: string } }} data - Forecast data.
 */
export function renderTimeline(data) {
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
  for (let i = 0; i <= 3; i++) {
    const y = padT + (plotH / 3) * i;
    const val = Math.round(maxPm * (1 - i / 3));
    children.push(
      svgEl('line', { x1: padL, y1: y, x2: w - padR, y2: y, stroke: 'rgba(27,30,36,0.09)', 'stroke-width': 1 }),
      svgEl('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', fill: 'rgba(27,30,36,0.45)', 'font-size': 10 }, String(val))
    );
  }

  const curveD = catmullRomPath(pts);
  const areaD = `${curveD} L ${pts[pts.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
  children.push(
    svgEl('path', { d: areaD, fill: 'rgba(234,178,74,0.16)' }),
    svgEl('path', { d: curveD, fill: 'none', stroke: '#c78b18', 'stroke-width': 2.6, 'stroke-linecap': 'round' })
  );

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

  const playLine = svgEl('line', {
    x1: activePt.x,
    y1: padT - 10,
    x2: activePt.x,
    y2: padT + plotH,
    stroke: 'rgba(160,111,16,0.55)',
    'stroke-width': 1.5,
    'stroke-dasharray': '3 3'
  });
  const playRing = svgEl('circle', {
    cx: activePt.x,
    cy: activePt.y,
    r: 7,
    fill: '#eab24a',
    stroke: '#fff',
    'stroke-width': 2
  });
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

    $('tlRead').replaceChildren(
      el('span', 'livedot'),
      el('span', '', state.scrubIdx === null ? 'LIVE · ' : 'SCRUB · '),
      el('b', '', `${Math.round(p.pm)} µg/m³ · ${p.label}`)
    );
    $('tScrub').textContent = state.scrubIdx !== null ? `${p.label} · ${Math.round(p.pm)} µg/m³` : '';
    $('tScrub').classList.toggle('show', state.scrubIdx !== null);
    $('nowBtn').classList.toggle('show', state.scrubIdx !== null);
  };

  updateScrubUI(activeIdx);

  svg.setAttribute('tabindex', '0');

  const scrubToIndex = idx => {
    const clamped = Math.max(0, Math.min(pts.length - 1, idx));
    state.scrubIdx = clamped;
    const p = pts[clamped];
    playLine.setAttribute('x1', p.x);
    playLine.setAttribute('x2', p.x);
    playRing.setAttribute('cx', p.x);
    playRing.setAttribute('cy', p.y);
    updateScrubUI(clamped);
  };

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
    scrubToIndex(bestI);
  };

  svg.onpointerdown = e => {
    svg.setPointerCapture(e.pointerId);
    pickNearest(e.clientX);
  };
  svg.onpointermove = e => {
    if (e.buttons > 0 || e.pointerType === 'mouse') pickNearest(e.clientX);
  };
  svg.onkeydown = e => {
    const cur = state.scrubIdx === null ? activeIdx : state.scrubIdx;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      scrubToIndex(cur + 1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      scrubToIndex(cur - 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      scrubToIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      scrubToIndex(pts.length - 1);
    }
  };
}

/**
 * Renders the CPCB semicircular gauge, 24h sparkline, and 4 pollutant/readiness meters.
 */
export function renderAirPanel() {
  const { reading, forecast, indoor } = state.session;
  const val = reading.value;
  const bandCol = BAND_COLORS[reading.band.key] || '#8f2f52';

  $('readingSourceTag').textContent = reading.manual ? 'CPCB MANUAL' : 'DEMO SCENARIO';
  $('aqiNum').textContent = val;
  $('aqiCat').textContent = reading.band.label.toUpperCase();
  $('aqiCat').style.color = bandCol;
  $('aqiAdv').textContent = reading.band.summary;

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

  const rows = forecast.rows || [];
  if (rows.length) {
    const sw = 420;
    const sh = 44;
    const maxPm = Math.max(40, ...rows.map(row => row.pm));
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

/**
 * Renders the interactive horizontal SVG bar chart ranking commute modes for today's AQI.
 * @param {(baseline: string, targetMode: string) => void} onSelectMode - Callback when a mode bar is activated.
 */
export function renderCommuteGraph(onSelectMode) {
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
    const pick = () => onSelectMode(matrix.baseline, row.mode);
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

/**
 * Renders the CO2 avoided donut chart from logged trips or the active comparison estimate.
 */
export function renderImpactPie() {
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
