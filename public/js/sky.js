/**
 * @fileoverview Atmospheric sky canvas backdrop and paper grain texture renderer.
 */

import { $, state } from './state.js';

const SKY = { W: 0, H: 0, dpr: 1, clouds: [], ridges: [], animId: null };

/**
 * Generates a subtle 96x96 monochrome noise pattern for #grain.
 */
function initGrain() {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 96;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(96, 96);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = Math.floor(Math.random() * 255);
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 28;
  }
  ctx.putImageData(img, 0, 0);
  $('grain').style.backgroundImage = `url(${c.toDataURL()})`;
}

/**
 * Computes canvas dimensions, ridge silhouettes, and cloud particles for current viewport.
 */
function buildSkyScene() {
  SKY.dpr = Math.min(2, window.devicePixelRatio || 1);
  SKY.W = window.innerWidth;
  SKY.H = window.innerHeight;
  const c = $('sky');
  c.width = SKY.W * SKY.dpr;
  c.height = SKY.H * SKY.dpr;

  SKY.ridges = [0.62, 0.7, 0.78].map((baseY, layer) => {
    const pts = [];
    const steps = 16;
    for (let i = 0; i <= steps; i++) {
      const x = (i / steps) * SKY.W;
      const bump = Math.sin(i * 0.9 + layer * 2.1) * (18 - layer * 4) + Math.cos(i * 1.7 + layer) * 10;
      pts.push({ x, y: SKY.H * baseY + bump });
    }
    return pts;
  });

  SKY.clouds = Array.from({ length: 7 }, (_, i) => ({
    x: (i / 7) * SKY.W,
    y: SKY.H * (0.14 + (i % 3) * 0.11),
    w: 160 + (i % 4) * 55,
    h: 34 + (i % 3) * 12,
    v: 0.14 + (i % 3) * 0.06
  }));
}

/**
 * Renders one atmospheric sky frame tinted by the active AQI reading.
 * @param {number} [t=0] - Animation timestamp in milliseconds.
 */
export function drawSkyFrame(t = 0) {
  const c = $('sky');
  const ctx = c.getContext('2d');
  const { W, H, dpr } = SKY;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const aqi = state.session?.reading?.value ?? 250;
  const severe = aqi > 300;
  const poor = aqi > 180;

  const topCol = severe ? '#c9c1b4' : poor ? '#d4cfc5' : '#ced8df';
  const midCol = severe ? '#ddd2bf' : poor ? '#e6dfd0' : '#e6e4dc';
  const botCol = severe ? '#e6dbc8' : '#edece7';

  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, topCol);
  g.addColorStop(0.55, midCol);
  g.addColorStop(1, botCol);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  const sx = W * 0.78;
  const sy = H * 0.22;
  const halo = ctx.createRadialGradient(sx, sy, 4, sx, sy, severe ? 220 : 180);
  halo.addColorStop(0, severe ? 'rgba(234,178,74,0.34)' : 'rgba(255,244,214,0.65)');
  halo.addColorStop(1, 'rgba(234,178,74,0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, W, H);

  for (const cl of SKY.clouds) {
    cl.x = (cl.x + cl.v) % (W + 240);
    const drawX = cl.x - 120;
    const cg = ctx.createRadialGradient(drawX, cl.y, 4, drawX, cl.y, cl.w * 0.65);
    cg.addColorStop(0, severe ? 'rgba(232,223,210,0.42)' : 'rgba(255,255,255,0.45)');
    cg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.ellipse(drawX, cl.y, cl.w, cl.h, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  const ridgeAlphas = [0.06, 0.09, 0.13];
  SKY.ridges.forEach((pts, idx) => {
    ctx.beginPath();
    ctx.moveTo(0, H);
    for (const p of pts) ctx.lineTo(p.x, p.y);
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fillStyle = `rgba(45, 52, 66, ${ridgeAlphas[idx]})`;
    ctx.fill();
  });

  const waterY = H * 0.84;
  ctx.fillStyle = 'rgba(237, 236, 231, 0.35)';
  ctx.fillRect(0, waterY, W, H - waterY);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
  ctx.lineWidth = 1;
  for (let i = 0; i < 6; i++) {
    const ry = waterY + 12 + i * 14;
    const rx = W * (0.2 + ((i * 0.17 + t * 0.00001) % 0.6));
    ctx.beginPath();
    ctx.moveTo(rx - 40, ry);
    ctx.lineTo(rx + 40, ry);
    ctx.stroke();
  }
}

/**
 * Starts grain overlay, resize listener, and reduced-motion-aware sky loop.
 */
export function startSky() {
  initGrain();
  buildSkyScene();
  window.addEventListener('resize', () => {
    buildSkyScene();
    drawSkyFrame();
  });

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  drawSkyFrame(0);
  if (!reduced) {
    const tick = ts => {
      drawSkyFrame(ts);
      SKY.animId = requestAnimationFrame(tick);
    };
    SKY.animId = requestAnimationFrame(tick);
  }
}
