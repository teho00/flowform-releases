import {beginActivity} from '/activity.js';
import {captureLength, createViewport, formatCount, formatDisplayNumber as format, niceStep, parseBinaryPayload, sectionEntry, shortRunId} from '/cad-view.js';

import {MAX_PLAYBACK_SECONDS, blendPosition, blendScenes, playbackPlan} from '/contour-playback.js';
import {encodeWebm, sweepPlan, webmAvailable} from '/contour-webm.js';
import {setChartPublication} from '/publication-export.js';

const colors = [
  [31, 41, 98], [33, 90, 170], [18, 153, 172],
  [84, 189, 110], [242, 213, 75], [243, 137, 51], [184, 44, 56],
];
const viridis = [
  [68, 1, 84], [72, 40, 120], [62, 73, 137], [49, 104, 142], [38, 130, 142],
  [31, 158, 137], [53, 183, 121], [110, 206, 88], [181, 222, 43], [253, 231, 37],
];
const colorBins = 64;
const viewForAxis = {x: 'right', y: 'front', z: 'top', '': 'iso'};
const byId = (id) => document.getElementById(id);
const SLICE_MODE_KEY = 'flowform-slice-mode-v1';
const PRELOAD_STEPS = 200;

function readSliceMode() {
  try {
    const mode = localStorage.getItem(SLICE_MODE_KEY);
    return mode === 'fast' || mode === 'preload' ? mode : 'standard';
  } catch {
    return 'standard';
  }
}

function writeSliceMode(mode) {
  try { localStorage.setItem(SLICE_MODE_KEY, mode); } catch {}
  window.dispatchEvent(new CustomEvent('flowform:slice-mode', {detail: mode}));
}

const SUPERSCRIPT = {'-': '⁻', '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹'};
const superscript = n => String(n).replace(/./g, ch => SUPERSCRIPT[ch] ?? ch);

function contourScale(unit, low, high) {
  const magnitude = Math.max(Math.abs(low), Math.abs(high));
  if (!Number.isFinite(magnitude) || magnitude === 0) return {factor: 1, unit};
  if (unit === 'Pa') {
    if (magnitude >= 1e9) return {factor: 1e9, unit: 'GPa'};
    if (magnitude >= 1e6) return {factor: 1e6, unit: 'MPa'};
    if (magnitude >= 1e3) return {factor: 1e3, unit: 'kPa'};
    if (magnitude >= 1e-3 && magnitude < 1) return {factor: 1e-3, unit: 'mPa'};
    if (magnitude >= 1) return {factor: 1, unit};
  } else if (unit === 'm/s') {
    if (magnitude >= 1e3) return {factor: 1e3, unit: 'km/s'};
    if (magnitude >= 1) return {factor: 1, unit};
    if (magnitude >= 0.01) return {factor: 0.01, unit: 'cm/s'};
    if (magnitude >= 1e-4) return {factor: 1e-3, unit: 'mm/s'};
  }
  if (magnitude >= 1e4 || magnitude < 1e-3) {
    const exp = Math.floor(Math.log10(magnitude) / 3) * 3;
    if (exp !== 0) return {factor: 10 ** exp, unit: `×10${superscript(exp)} ${unit}`};
  }
  return {factor: 1, unit};
}

function defaultExponent(unit, low, high) {
  const factor = contourScale(unit, low, high).factor;
  return Number.isFinite(factor) && factor > 0 ? Math.round(Math.log10(factor)) : 0;
}

function colorAt(fraction, alpha = 1, palette = colors) {
  const t = Math.max(0, Math.min(1, fraction)) * (palette.length - 1);
  const index = Math.min(Math.floor(t), palette.length - 2);
  const blend = t - index;
  return palette[index].map((value, channel) => (value + blend * (palette[index + 1][channel] - value)) / 255).concat(alpha);
}

// Build solid 3D arrows (round cylinder shaft + cone head) with outward normals;
// segment count adapts to arrow count so zoomed views stay round while fine density stays fast.
const ARROW_RINGS = new Map([16, 20, 24].map((sides) => [
  sides,
  Array.from({length: sides}, (_, i) => {
    const a = (i * 2 * Math.PI) / sides;
    return [Math.cos(a), Math.sin(a)];
  }),
]));

function vectorArrowFaces(vectors, axis, opts, speedRange, palette = colors) {
  if (!vectors?.origins_mm?.length || !axis) return [];
  const sides = vectors.origins_mm.length <= 700 ? 24 : vectors.origins_mm.length <= 1800 ? 20 : 16;
  const ring = ARROW_RINGS.get(sides);
  const axisIdx = 'xyz'.indexOf(axis);
  const baseLen = Math.max(vectors.spacing_mm || 0.5, 1e-4) * 0.95 * opts.scale;
  const refSpeed = vectors.p98_speed_m_s > 0 ? vectors.p98_speed_m_s : (vectors.max_speed_m_s || 1);
  const [cLow, cHigh] = speedRange;
  const cSpan = cHigh - cLow;
  const mono = opts.colorMode === 'white' ? [0.96, 0.98, 1, 1]
    : opts.colorMode === 'dark' ? [0.09, 0.13, 0.19, 1] : null;
  const bins = mono ? [[]] : Array.from({length: colorBins}, () => []);
  const pushArrow = (out, ox, oy, oz, dx, dy, dz, len) => {
    // Orthonormal basis (p1, p2, d) with p1 x p2 = d for outward-facing 3D normals.
    let ux = 0, uy = 0, uz = 0;
    if (Math.abs(dx) < 0.85) ux = 1; else uy = 1;
    let p1x = dy * uz - dz * uy, p1y = dz * ux - dx * uz, p1z = dx * uy - dy * ux;
    const n1 = Math.hypot(p1x, p1y, p1z) || 1;
    p1x /= n1; p1y /= n1; p1z /= n1;
    const p2x = dy * p1z - dz * p1y, p2y = dz * p1x - dx * p1z, p2z = dx * p1y - dy * p1x;
    const half = len * 0.5;
    const sx = ox - dx * half, sy = oy - dy * half, sz = oz - dz * half;
    const neck = len * 0.64;
    const nx = sx + dx * neck, ny = sy + dy * neck, nz = sz + dz * neck;
    const tx = sx + dx * len, ty = sy + dy * len, tz = sz + dz * len;
    const sr = len * 0.068;
    const hr = len * 0.20;
    for (let k = 0; k < sides; k++) {
      const [c0, s0] = ring[k];
      const [c1, s1] = ring[(k + 1) % sides];
      const r0x = c0 * p1x + s0 * p2x, r0y = c0 * p1y + s0 * p2y, r0z = c0 * p1z + s0 * p2z;
      const r1x = c1 * p1x + s1 * p2x, r1y = c1 * p1y + s1 * p2y, r1z = c1 * p1z + s1 * p2z;
      const s0x = sx + r0x * sr, s0y = sy + r0y * sr, s0z = sz + r0z * sr;
      const s1x = sx + r1x * sr, s1y = sy + r1y * sr, s1z = sz + r1z * sr;
      const n0x = nx + r0x * sr, n0y = ny + r0y * sr, n0z = nz + r0z * sr;
      const n1x = nx + r1x * sr, n1y = ny + r1y * sr, n1z = nz + r1z * sr;
      const h0x = nx + r0x * hr, h0y = ny + r0y * hr, h0z = nz + r0z * hr;
      const h1x = nx + r1x * hr, h1y = ny + r1y * hr, h1z = nz + r1z * hr;
      out.push(
        // Shaft quad (2 triangles)
        s0x, s0y, s0z, s1x, s1y, s1z, n1x, n1y, n1z,
        s0x, s0y, s0z, n1x, n1y, n1z, n0x, n0y, n0z,
        // Cone side triangle
        h0x, h0y, h0z, h1x, h1y, h1z, tx, ty, tz,
        // Cone base cap (facing -d)
        nx, ny, nz, h1x, h1y, h1z, h0x, h0y, h0z,
      );
    }
  };
  const origins = vectors.origins_mm;
  const vels = vectors.velocities_m_s;
  for (let i = 0; i < origins.length; i++) {
    const [ox, oy, oz] = origins[i];
    let [vx, vy, vz] = vels[i];
    const speed3d = Math.hypot(vx, vy, vz);
    if (opts.mode === 'inplane') {
      if (axisIdx === 0) vx = 0; else if (axisIdx === 1) vy = 0; else vz = 0;
    }
    const mag = Math.hypot(vx, vy, vz);
    if (mag < 1e-12) continue;
    const dx = vx / mag, dy = vy / mag, dz = vz / mag;
    const len = opts.lengthMode === 'uniform'
      ? baseLen * 0.85
      : baseLen * Math.max(0.18, Math.min(1.8, (opts.mode === 'inplane' ? mag : speed3d) / refSpeed));
    const bucket = mono ? 0
      : Math.round(Math.max(0, Math.min(1, cSpan > 0 ? (speed3d - cLow) / cSpan : 0.5)) * (colorBins - 1));
    pushArrow(bins[bucket], ox, oy, oz, dx, dy, dz, len);
  }
  if (mono) {
    return bins[0].length ? [{id: 'vec-mono', positions: bins[0], color: mono, bias: -0.00035}] : [];
  }
  return bins.flatMap((positions, idx) => positions.length
    ? [{id: 'vec-' + idx, positions, color: colorAt(idx / (colorBins - 1), 1, palette), bias: -0.00035}] : []);
}

// low/high: color limits; values outside them take the end colors.
// ports: inlet/outlet/GDL overlay faces (flow.js portsForRun) whose toggles are on.
export function contourModel(data, axis, wireframe, low, high, ports = [], opacity = 1, vectorFaces = [], smooth = true, palette = colors) {
  const alpha = axis ? Math.max(0, Math.min(1, opacity)) : 1;
  const faces = [];
  const hasPolys = data.binary ? data.nPolys > 0 : data.polygons.length > 0;
  const flatNormal = axis === 'x' ? [1, 0, 0] : axis === 'y' ? [0, 1, 0] : axis === 'z' ? [0, 0, 1] : null;
  if (alpha > 0.001 && hasPolys) {
    const span = high - low;
    if (data.binary) {
      const {nPoints: nPts, nPolys, pointsF32, polyOffsets, polyIndices, valuesF32} = data;
      if (smooth) {
        const sum = new Float64Array(nPts);
        const cnt = new Uint32Array(nPts);
        let triCount = 0;
        for (let i = 0; i < nPolys; i++) {
          const s = polyOffsets[i], e = polyOffsets[i + 1];
          const len = e - s;
          if (len >= 3) triCount += len - 2;
          const v = valuesF32[i];
          for (let k = s; k < e; k++) {
            const n = polyIndices[k];
            sum[n] += v;
            cnt[n] += 1;
          }
        }
        const nodeRgb = new Float32Array(nPts * 3);
        for (let n = 0; n < nPts; n++) {
          if (!cnt[n]) continue;
          const frac = span > 0 ? (sum[n] / cnt[n] - low) / span : 0.5;
          const c = colorAt(frac, 1, palette);
          const o = n * 3;
          nodeRgb[o] = c[0]; nodeRgb[o + 1] = c[1]; nodeRgb[o + 2] = c[2];
        }
        const positions = new Float32Array(triCount * 9);
        const vertColors = new Float32Array(triCount * 9);
        let pOff = 0;
        for (let i = 0; i < nPolys; i++) {
          const s = polyOffsets[i], e = polyOffsets[i + 1];
          if (e - s < 3) continue;
          const n0 = polyIndices[s], p0 = n0 * 3;
          const x0 = pointsF32[p0], y0 = pointsF32[p0 + 1], z0 = pointsF32[p0 + 2];
          const r0 = nodeRgb[p0], g0 = nodeRgb[p0 + 1], b0 = nodeRgb[p0 + 2];
          for (let k = s + 1; k + 1 < e; k++) {
            const n1 = polyIndices[k], n2 = polyIndices[k + 1];
            const p1 = n1 * 3, p2 = n2 * 3;
            positions[pOff] = x0; positions[pOff + 1] = y0; positions[pOff + 2] = z0;
            positions[pOff + 3] = pointsF32[p1]; positions[pOff + 4] = pointsF32[p1 + 1]; positions[pOff + 5] = pointsF32[p1 + 2];
            positions[pOff + 6] = pointsF32[p2]; positions[pOff + 7] = pointsF32[p2 + 1]; positions[pOff + 8] = pointsF32[p2 + 2];
            vertColors[pOff] = r0; vertColors[pOff + 1] = g0; vertColors[pOff + 2] = b0;
            vertColors[pOff + 3] = nodeRgb[p1]; vertColors[pOff + 4] = nodeRgb[p1 + 1]; vertColors[pOff + 5] = nodeRgb[p1 + 2];
            vertColors[pOff + 6] = nodeRgb[p2]; vertColors[pOff + 7] = nodeRgb[p2 + 1]; vertColors[pOff + 8] = nodeRgb[p2 + 2];
            pOff += 9;
          }
        }
        if (triCount) faces.push({id: 'contour-smooth', positions, colors: vertColors, color: [1, 1, 1, alpha], flatNormal});
      } else {
        const binTriCounts = new Uint32Array(colorBins);
        const buckets = new Uint8Array(nPolys);
        for (let i = 0; i < nPolys; i++) {
          const len = polyOffsets[i + 1] - polyOffsets[i];
          if (len < 3) continue;
          const fraction = span > 0 ? (valuesF32[i] - low) / span : 0.5;
          const bucket = Math.round(Math.max(0, Math.min(1, fraction)) * (colorBins - 1));
          buckets[i] = bucket;
          binTriCounts[bucket] += len - 2;
        }
        const binArrays = Array.from({length: colorBins}, (_, id) => binTriCounts[id] ? new Float32Array(binTriCounts[id] * 9) : null);
        const binOff = new Uint32Array(colorBins);
        for (let i = 0; i < nPolys; i++) {
          const s = polyOffsets[i], e = polyOffsets[i + 1];
          if (e - s < 3) continue;
          const b = buckets[i];
          const out = binArrays[b];
          let off = binOff[b];
          const p0 = polyIndices[s] * 3;
          const x0 = pointsF32[p0], y0 = pointsF32[p0 + 1], z0 = pointsF32[p0 + 2];
          for (let k = s + 1; k + 1 < e; k++) {
            const p1 = polyIndices[k] * 3, p2 = polyIndices[k + 1] * 3;
            out[off] = x0; out[off + 1] = y0; out[off + 2] = z0;
            out[off + 3] = pointsF32[p1]; out[off + 4] = pointsF32[p1 + 1]; out[off + 5] = pointsF32[p1 + 2];
            out[off + 6] = pointsF32[p2]; out[off + 7] = pointsF32[p2 + 1]; out[off + 8] = pointsF32[p2 + 2];
            off += 9;
          }
          binOff[b] = off;
        }
        for (let id = 0; id < colorBins; id++) {
          if (binArrays[id]) faces.push({id, positions: binArrays[id], color: colorAt(id / (colorBins - 1), alpha, palette), flatNormal});
        }
      }
    } else {
      const points = data.points_mm;
      if (smooth) {
        const nPts = points.length;
        const sum = new Float64Array(nPts);
        const cnt = new Uint32Array(nPts);
        let triCount = 0;
        for (let i = 0; i < data.polygons.length; i++) {
          const nodes = data.polygons[i];
          if (nodes.length >= 3) triCount += nodes.length - 2;
          const v = data.values[i];
          for (let k = 0; k < nodes.length; k++) {
            const n = nodes[k];
            sum[n] += v;
            cnt[n] += 1;
          }
        }
        const nodeRgb = new Float32Array(nPts * 3);
        for (let n = 0; n < nPts; n++) {
          if (!cnt[n]) continue;
          const frac = span > 0 ? (sum[n] / cnt[n] - low) / span : 0.5;
          const c = colorAt(frac, 1, palette);
          const o = n * 3;
          nodeRgb[o] = c[0]; nodeRgb[o + 1] = c[1]; nodeRgb[o + 2] = c[2];
        }
        const positions = new Float32Array(triCount * 9);
        const vertColors = new Float32Array(triCount * 9);
        let pOff = 0;
        for (let i = 0; i < data.polygons.length; i++) {
          const nodes = data.polygons[i];
          if (nodes.length < 3) continue;
          const n0 = nodes[0], p0 = points[n0], c0 = n0 * 3;
          for (let t = 1; t + 1 < nodes.length; t++) {
            const n1 = nodes[t], n2 = nodes[t + 1];
            const p1 = points[n1], p2 = points[n2];
            const c1 = n1 * 3, c2 = n2 * 3;
            positions[pOff] = p0[0]; positions[pOff + 1] = p0[1]; positions[pOff + 2] = p0[2];
            positions[pOff + 3] = p1[0]; positions[pOff + 4] = p1[1]; positions[pOff + 5] = p1[2];
            positions[pOff + 6] = p2[0]; positions[pOff + 7] = p2[1]; positions[pOff + 8] = p2[2];
            vertColors[pOff] = nodeRgb[c0]; vertColors[pOff + 1] = nodeRgb[c0 + 1]; vertColors[pOff + 2] = nodeRgb[c0 + 2];
            vertColors[pOff + 3] = nodeRgb[c1]; vertColors[pOff + 4] = nodeRgb[c1 + 1]; vertColors[pOff + 5] = nodeRgb[c1 + 2];
            vertColors[pOff + 6] = nodeRgb[c2]; vertColors[pOff + 7] = nodeRgb[c2 + 1]; vertColors[pOff + 8] = nodeRgb[c2 + 2];
            pOff += 9;
          }
        }
        if (triCount) faces.push({id: 'contour-smooth', positions, colors: vertColors, color: [1, 1, 1, alpha], flatNormal});
      } else {
        const bins = Array.from({length: colorBins}, () => []);
        for (let index = 0; index < data.polygons.length; index++) {
          const nodes = data.polygons[index];
          const fraction = span > 0 ? (data.values[index] - low) / span : 0.5;
          const bucket = Math.round(Math.max(0, Math.min(1, fraction)) * (colorBins - 1));
          for (let triangle = 1; triangle + 1 < nodes.length; triangle++) {
            bins[bucket].push(...points[nodes[0]], ...points[nodes[triangle]], ...points[nodes[triangle + 1]]);
          }
        }
        for (let id = 0; id < bins.length; id++) {
          if (bins[id].length) faces.push({id, positions: bins[id], color: colorAt(id / (colorBins - 1), alpha, palette), flatNormal});
        }
      }
    }
  }
  const bounds = [...data.bounds_mm];
  if (axis) {
    const index = 'xyz'.indexOf(axis);
    bounds[index] = bounds[index + 3] = data.position_mm;
  }
  const allFaces = [...faces, ...ports, ...vectorFaces];
  return {domain: allFaces.length ? {faces: allFaces, edges: [], bounds} : null, wireframe};
}

const SURFACE_ONLY = new Set(['wall_shear']);

export function createContourPanel(request, wireframeForRun, portsForRun, saveThumbnail) {
  let thumbnailRun, captureRun;
  let pathOverlay = null;
  let thumbnailReady = false;
  const thumbnailButton = byId('contour-thumbnail');
  const thumbnailStatus = byId('contour-thumbnail-status');
  thumbnailButton.onclick = () => {
    if (thumbnailReady && document.body.dataset.step === 'results') {
      saveThumbnail(thumbnailRun, viewport, canvas, thumbnailStatus);
    }
  };
  const roleToggles = {inlet: byId('contour-inlet'), outlet: byId('contour-outlet'), gdl: byId('contour-gdl')};
  let gdl = null;
  const panel = byId('results-contour');
  const controls = byId('contour-controls');
  const menus = [...controls.querySelectorAll('.contour-menu')];
  const closeMenus = (except) => {
    for (const menu of menus) {
      if (menu !== except) menu.open = false;
    }
  };
  for (const menu of menus) {
    menu.addEventListener('toggle', () => {
      if (menu.open) closeMenus(menu);
    });
  }
  document.addEventListener('pointerdown', (event) => {
    closeMenus(event.target.closest('.contour-menu'));
  });
  panel.addEventListener('keydown', (event) => {
    const menu = menus.find((item) => item.open);
    if (event.key === 'Escape' && menu) {
      menu.open = false;
      menu.querySelector('summary').focus();
    }
  });
  const canvas = byId('contour-canvas');
  const field = byId('contour-field');
  const axis = byId('contour-axis');
  const position = byId('contour-position');
  const status = byId('contour-status');
  const legend = byId('contour-legend');
  const colorsBar = byId('contour-colors');
  const legendTicks = byId('contour-ticks');
  // Round values between the two ends of the colour bar (max 42 -> 10 20 30 40). The step rule
  // matches the PNG capture legend in cad-view.js (niceStep of span / 5).
  function drawLegendTicks(low, high) {
    legendTicks.replaceChildren();
    const span = high - low;
    if (!Number.isFinite(span) || span <= 0) return;
    const step = niceStep(span / 5);
    if (!Number.isFinite(step) || step <= 0) return;
    for (let value = Math.ceil(low / step) * step; value < high; value += step) {
      const at = (value - low) / span;
      if (at < 0.04 || at > 0.96) continue;  // keep clear of the end labels
      const tick = document.createElement('span');
      tick.style.left = (at * 100).toFixed(3) + '%';
      tick.textContent = format(Math.abs(value) < step * 1e-9 ? 0 : value);
      legendTicks.append(tick);
    }
  }
  const gradient = 'linear-gradient(90deg, ' + colors.map(rgb => 'rgb(' + rgb.join(', ') + ')').join(', ') + ')';
  let viewport;
  let runId;
  let liveRun = false;
  let frame;
  let transient;
  let sliceBusy = false;
  let sliceQueued = false;
  let lastLegendKey = '';
  let preloadAbort = null;
  const sliceModeSelect = byId('contour-slice-mode');
  if (sliceModeSelect) {
    sliceModeSelect.value = readSliceMode();
    sliceModeSelect.onchange = () => {
      writeSliceMode(sliceModeSelect.value);
    };
  }
  window.addEventListener('flowform:slice-mode', (event) => {
    const mode = event.detail;
    if (sliceModeSelect && sliceModeSelect.value !== mode) sliceModeSelect.value = mode;
    if (mode === 'preload') startContourPreload();
    else stopContourPreload();
  });
  const slider = byId('frame-index');
  const play = byId('play-frames');
  const length = byId('playback-length');
  const fpsInput = byId('playback-fps');
  const timingMode = byId('playback-timing');
  const interpolate = byId('playback-interpolate');
  const details = byId('playback-details');
  const playbackStatus = byId('playback-status');
  const exportButton = byId('export-contour');
  let frames = [], timelineId = null, playback, playbackTimer, exporting;
  let saveStart = 0;
  let changingInlet = false;  // The inlet flow changes during the run.
  let frameFields = new Set();
  const canScrub = () => frames.length > 0 && frameFields.has(field.value);

  function playbackMessage(message = '', warning = false) {
    // The line keeps its place when empty (flow.css): hiding it would resize the 3D view on every message.
    playbackStatus.textContent = playbackStatus.title = message;
    playbackStatus.dataset.tone = warning ? 'warning' : '';
  }

  function selectedPlan() {
    const seconds = length.valueAsNumber;
    if (!canScrub() || frames.length < 2 || !length.validity.valid || !Number.isFinite(seconds)) return null;
    return playbackPlan(frames, seconds, timingMode.value === 'uniform');
  }

  function syncPlayback() {
    const enabled = canScrub() && frames.length > 1;
    const plan = selectedPlan();
    slider.disabled = !enabled || !!exporting;
    length.disabled = timingMode.disabled = interpolate.disabled = !enabled || !!exporting;
    if (fpsInput) fpsInput.disabled = !enabled || !!exporting;
    play.disabled = !plan || !!exporting;
    exportButton.disabled = exporting ? exporting.signal.aborted : !plan || !webmAvailable();
    exportButton.title = enabled && !webmAvailable()
      ? '영상 저장은 최신 Chrome 또는 Edge에서 사용할 수 있습니다.' : '';
    exportButton.textContent = exporting ? 'Cancel Export (영상 저장 취소)' : 'Download WebM (영상 저장)';
    if (plan) {
      const seconds = length.valueAsNumber;
      if (fpsInput && document.activeElement !== fpsInput) {
        fpsInput.value = String(Number(plan.fps.toFixed(1)));
      }
      const speedRatio = plan.span > 0 ? plan.span / seconds : 0;
      const speedLabel = speedRatio > 0
        ? (Math.abs(speedRatio - 1) <= 0.05 ? '1.0× 실시간'
          : speedRatio < 1 ? format(speedRatio) + '× 슬로모션'
            : format(speedRatio) + '× 배속')
        : '';
      const timing = plan.span > 0 ? ' · 해석 ' + format(plan.span) + ' s · ' + speedLabel : '';
      const target = Math.ceil(seconds * 24);
      const hint = frames.length < target ? ' · 24 fps 권장 장면 ' + formatCount(target) + '장' : '';
      const modeHint = timingMode.value === 'uniform' ? ' · 균등 장면' : '';
      details.textContent = formatCount(frames.length) + '장 저장 · ' + format(plan.fps) + ' fps' + timing + modeHint +
        (interpolate.checked ? ' · 장면 보간 켬(화면 최대 60 fps, 영상 30 fps) · 사이 그림은 해석 결과가 아닙니다' : hint);
    } else {
      details.textContent = enabled ? '재생 길이를 1~' + MAX_PLAYBACK_SECONDS + '초로 입력하세요.'
        : frames.length === 1 ? '저장 장면이 한 장입니다. 재생과 영상 저장에는 두 장 이상이 필요합니다.'
          : '이 물리량은 마지막 저장 시점에서 볼 수 있습니다.';
    }
  }

  function pause() {
    clearTimeout(playbackTimer);
    if (playback) {
      cancelAnimationFrame(playback.raf);
      stopPrefetch();
      playbackMessage();
    }
    playback = null;
    play.textContent = '재생';
  }

  const graph = byId('response-plot');
  const responsePanel = byId('contour-response');
  const responseLeft = 108;
  const responseRight = 380;
  const responseX = time => responseLeft + (responseRight - responseLeft) * Number(time) / Number(frames.at(-1).time);
  function svg(tag, attrs, text) {
    const el = document.createElementNS('http://www.w3.org/2000/svg',tag);
    for (const [k,v] of Object.entries(attrs)) el.setAttribute(k,v);
    if (text !== undefined) el.textContent=text;
    graph.append(el);
    return el;
  }
  // Channel flows read well in mL/min; a wind tunnel would show 12 digits. From 1,000 L/min on, use the unit
  // the inlet speed was entered in (factors as inletUnits.speed in flow.js), or m³/s for a flow-rate inlet.
  function inletUnit(mlMin = 0) {
    if (Math.max(mlMin, ...frames.map(frame => frame.ml_min)) < 1e6) return {unit: 'mL/min', factor: 1, speed: false};
    const setup = captureRun?.setup ?? {};
    const perUnit = {'m/s': 1, 'km/h': 1 / 3.6, 'cm/s': 0.01, 'mm/s': 0.001}[setup.inlet_unit ?? 'm/s'];
    const area = setup.inlet?.area_mm2;
    return (setup.inlet_kind ?? 'speed') === 'speed' && perUnit && area > 0
      ? {unit: setup.inlet_unit ?? 'm/s', factor: 60 * area * perUnit, speed: true}
      : {unit: 'm³/s', factor: 6e7, speed: false};
  }
  function inletText(mlMin) {
    const {unit, factor} = inletUnit(mlMin);
    return format(mlMin / factor) + ' ' + unit;
  }

  function plotResponse() {
    graph.replaceChildren();
    const inlet = inletUnit();
    const end = Number(frames.at(-1).time);
    for (const [key,label,base,color] of [['ml_min',(inlet.speed ? '입구 속도 (' : '유량 (') + inlet.unit + ')',53,'#81ddd3'],['pressure_drop_pa','압력차 (Pa)',120,'#ffbd79']]) {
      const values=frames.map(f=>key==='ml_min' ? f[key] / inlet.factor : f[key]);
      const lo=Math.min(...values), hi=Math.max(...values);
      const y=v=>base-32*(v-lo)/(hi-lo||1);
      svg('text',{x:4,y:base-16,fill:color},label);
      svg('text',{x:responseLeft - 6,y:base-31,'text-anchor':'end'},format(hi));
      if(hi!==lo) svg('text',{x:responseLeft - 6,y:base,'text-anchor':'end'},format(lo));
      svg('path',{d:'M' + responseLeft + ' ' + base + ' H' + responseRight,stroke:'#53616a',fill:'none'});
      let path=key==='ml_min' ? `M${saveStart > 0 ? responseX(frames[0].time) : responseLeft} ${y(values[0])}` : '';
      frames.forEach((f,i)=>{
        if(key==='ml_min') path+=' V'+y(values[i])+' H'+responseX(f.time);
        else path+=(i?' L':'M')+responseX(f.time)+' '+y(values[i]);
      });
      svg('path',{d:path,fill:'none',stroke:color,'stroke-width':2});
    }
    svg('text',{x:responseLeft,y:149},'0 s'); svg('text',{x:responseRight,y:149,'text-anchor':'end'},format(end)+' s');
    svg('line',{id:'response-cursor',x1:responseRight,x2:responseRight,y1:12,y2:125,stroke:'#fff','stroke-dasharray':'3 3'});
    setChartPublication(graph, {name: 'flow-response', project: captureRun?.setup?.project_name || captureRun?.label,
      id: runId, xLabel: 'Time', xUnit: 's', xDomain: [0, end],
      panels: [['ml_min', inlet.speed ? 'Inlet Speed' : 'Inlet Flow', inlet.unit], ['pressure_drop_pa', 'Pressure Drop', 'Pa']].map(([key, name, unit]) => ({
        yLabel: name, yUnit: unit, series: [{name, points: frames.map(frame => [Number(frame.time), key === 'ml_min' ? frame[key] / inlet.factor : frame[key]]),
          step: key === 'ml_min' ? 'before' : null}],
      }))});
  }
  graph.onclick = event => {
    if (!canScrub() || exporting) return;
    const point = new DOMPoint(event.clientX,event.clientY).matrixTransform(graph.getScreenCTM().inverse());
    const time=(point.x - responseLeft) / (responseRight - responseLeft)*Number(frames.at(-1).time);
    slider.value=frames.reduce((best,f,i)=>Math.abs(f.time-time)<Math.abs(frames[best].time-time)?i:best,0);
    pause(); draw(false);
  };
  async function openTimeline(id) {
    try {
      const data = await request('/api/flow/runs/' + id + '/timeline');
      if (timelineId !== id || !data.frames.length) return;
      frames = data.frames;
      frameFields = new Set(data.frame_fields);
      plotResponse();
      slider.max = frames.length - 1;
      slider.value = slider.max;
      const changes = frames.flatMap((item, i) => i && Math.abs(item.ml_min - frames[i-1].ml_min) > 1e-8 ? [i] : []);
      byId('frame-marks').replaceChildren(...changes.map(i => new Option('', String(i))));
      byId('rate-transitions').textContent = changes.map(i => format(Number(frames[i-1].time)) + ' s부터 ' +
        inletText(frames[i].ml_min)).join(' · ');
      changingInlet = changes.length > 0;
      byId('playback').hidden = responsePanel.hidden = false;
      syncPlayback();
      draw(false);
    } catch (error) {
      if (timelineId === id) status.textContent = error.message;
    }
  }

  slider.oninput = () => { pause(); draw(false); };
  timingMode.onchange = interpolate.onchange = length.oninput = () => {
    if (playback) { pause(); draw(false); }
    syncPlayback();
  };
  if (fpsInput) {
    fpsInput.oninput = () => {
      const fps = fpsInput.valueAsNumber;
      if (!(fps > 0) || frames.length < 2) return;
      const clampedFps = Math.min(30, fps);
      const rawSec = frames.length / clampedFps;
      const clampedSec = Math.min(MAX_PLAYBACK_SECONDS, Math.max(1, rawSec));
      length.value = String(Number(clampedSec.toFixed(2)));
      if (playback) { pause(); draw(false); }
      syncPlayback();
    };
  }
  play.onclick = () => {
    if (exporting) return;
    if (playback) { pause(); draw(false); return; }
    const plan = selectedPlan();
    if (plan) startPlayback(plan);
  };
  let bounds;
  let requestInFlight;
  let timer;

  const entry = sectionEntry(position, byId('contour-position-value'), () => {
    pause();
    clearTimeout(timer);
    requestInFlight?.abort();
    stopContourPreload();
    stopContourSweep();
    sweepExporting?.abort();
    lastLegendKey = '';
    sliceBusy = false;
    sliceQueued = false;
    updatePosition();
    draw(false);
  });
  const selectedFraction = () => entry.fraction();

  const vectorBar = byId('contour-vector-bar');
  const vectorsToggle = byId('contour-vectors');
  const vectorOptions = byId('vector-options');
  const vectorDensity = byId('vector-density');
  const vectorMode = byId('vector-mode');
  const vectorLengthMode = byId('vector-length-mode');
  const vectorScale = byId('vector-scale');
  const vectorScaleOut = byId('vector-scale-value');
  const vectorColorMode = byId('vector-color-mode');
  const opacitySlider = byId('contour-opacity');
  const opacityOut = byId('contour-opacity-value');
  const smoothToggle = byId('contour-smooth');
  const wireframeOpacitySlider = byId('contour-wireframe-opacity');
  const wireframeOpacityOut = byId('contour-wireframe-opacity-value');
  let opacityTouchedByUser = false;

  function syncVectorControls() {
    const hasSection = Boolean(axis.value);
    if (vectorBar) vectorBar.hidden = !hasSection;
    if (vectorOptions) vectorOptions.hidden = !hasSection || !vectorsToggle?.checked;
    if (opacityOut && opacitySlider) opacityOut.textContent = opacitySlider.value + ' %';
    if (vectorScaleOut && vectorScale) vectorScaleOut.textContent = Number(vectorScale.value).toFixed(1) + '×';
  }

  function updatePosition() {
    byId('contour-slice').hidden = !axis.value;
    byId('contour-section-view').hidden = !axis.value;
    syncVectorControls();
    if (!axis.value || !bounds) return;
    const index = 'xyz'.indexOf(axis.value);
    entry.show(axis.value.toUpperCase(), bounds[index], bounds[index + 3]);
  }

  // Manual color limits per quantity, kept while the page is open so that runs, sections and
  // playback frames share one scale. Auto uses the server's range (flow_contours.contour).
  const manualRanges = new Map();
  const manualExponents = new Map();
  const rangeMode = byId('color-range-mode');
  const rangeMin = byId('color-range-min');
  const rangeMax = byId('color-range-max');
  const rangeExp = byId('color-range-exp');
  const rangeExpDown = byId('color-range-exp-down');
  const rangeExpUp = byId('color-range-exp-up');
  const rangeNote = byId('color-range-note');
  let shown = null;

  function note(text, warning) {
    rangeNote.textContent = text;
    if (warning) rangeNote.dataset.tone = 'warning';
    else delete rangeNote.dataset.tone;
  }

  function syncRangeControls() {
    const manual = manualRanges.get(field.value);
    rangeMode.value = manual ? 'manual' : 'auto';
    byId('color-range-inputs').hidden = !manual;
    const active = document.activeElement;
    if (manual && active !== rangeMin && active !== rangeMax && active !== rangeExp) {
      const exp = manualExponents.get(field.value) ?? 0;
      const factor = 10 ** exp;
      rangeMin.value = String(Number((manual[0] / factor).toPrecision(6)));
      rangeMax.value = String(Number((manual[1] / factor).toPrecision(6)));
      if (rangeExp) rangeExp.value = String(exp);
    }
  }

  function paint() {
    const {data, axis: shownAxis, wireframe, ports} = shown;
    const manual = manualRanges.get(field.value);
    const [low, high] = manual ?? [data.minimum, data.maximum];
    const opacity = shownAxis && opacitySlider ? Number(opacitySlider.value) / 100 : 1;
    let vectorFaces = [];
    shown.vectorDisplay = null;
    if (shownAxis && vectorsToggle?.checked && data.vectors) {
      const speedManual = manualRanges.get('speed');
      const speedRange = speedManual ?? (field.value === 'speed' ? [low, high] : [0, data.vectors.p98_speed_m_s || data.vectors.max_speed_m_s || 1]);
      const options = {
        mode: vectorMode?.value ?? '3d',
        lengthMode: vectorLengthMode?.value ?? 'proportional',
        scale: Number(vectorScale?.value ?? 1),
        colorMode: vectorColorMode?.value ?? 'speed',
      };
      vectorFaces = vectorArrowFaces(data.vectors, shownAxis, options, speedRange);
      if (vectorFaces.length) shown.vectorDisplay = {...options, range: speedRange, manual: Boolean(speedManual)};
    }
    const smooth = smoothToggle ? smoothToggle.checked : true;
    const visiblePorts = ports.filter(face => roleToggles[face.id]?.checked);
    shown.publication = {low, high, opacity, smooth, visiblePorts};
    const model = contourModel(data, shownAxis, wireframe, low, high, visiblePorts, opacity, vectorFaces, smooth);
    viewport.setModel(model);
    legend.hidden = !model.domain;
    byId('contour-legend-label').textContent = field.selectedOptions[0].textContent;
    const polyCount = data.binary ? data.nPolys : data.polygons.length;
    const valueList = data.binary ? data.valuesF32 : data.values;
    const below = manual ? valueList.some(value => value < low) : data.clipped && data.range_minimum < data.minimum;
    const above = manual ? valueList.some(value => value > high) : data.clipped && data.range_maximum > data.maximum;
    shown.legend = opacity > 0.001 && polyCount ? {low, high, below, above, manual: Boolean(manual)} : null;
    const scale = contourScale(data.unit, low, high);
    const sLow = low / scale.factor;
    const sHigh = high / scale.factor;
    const legendKey = [
      field.value, low, high, below, above, Boolean(manual), Boolean(data.clipped),
      data.unit, data.range_minimum, data.range_maximum,
    ].join('|');
    if (legendKey !== lastLegendKey) {
      lastLegendKey = legendKey;
      const wholeScale = contourScale(data.unit, data.range_minimum, data.range_maximum);
      byId('contour-min').textContent = (below ? '≤ ' : '') + format(sLow) + ' ' + scale.unit;
      byId('contour-max').textContent = (above ? '≥ ' : '') + format(sHigh) + ' ' + scale.unit;
      const whole = '전체 범위 ' + format(data.range_minimum / wholeScale.factor) + ' ~ ' + format(data.range_maximum / wholeScale.factor) + ' ' + wholeScale.unit;
      const range = byId('contour-range');
      range.hidden = !manual && !data.clipped;
      range.textContent = manual ? '직접 입력한 범위 · 벗어난 값은 양 끝 색 · ' + whole
        : data.clipped ? (field.value === 'vorticity' || field.value === 'q' ? '색 범위는 셀 값의 1–99 백분위입니다. '
          : '극소수 셀(0.1 %)의 극단값은 끝 색으로 표시합니다. ') + whole : '';
      colorsBar.style.background = low === high
        ? 'rgba(' + colorAt(0.5).slice(0, 3).map(component => Math.round(component * 255)).join(', ') + ', 1)'
        : gradient;
      byId('color-range-unit').textContent = data.unit;
      drawLegendTicks(sLow, sHigh);
    }
    syncRangeControls();
    return model;
  }

  // short: beside the heading, where a constant inlet would only take the room of the buttons.
  function sceneTime(data, short = false) {
    return (short ? 't = ' : '해석 시간 ') + format(Number(data.time_directory)) + ' s' + (data.interpolated ? ' · 보간' : '') +
      (data.frame_ml_min == null || (short && !changingInlet) ? '' : ' · 입구 ' + inletText(data.frame_ml_min));
  }

  function captureLegend(title, unit, {low, high, below, above, manual}, palette, physicalTitle) {
    const scale = contourScale(unit, low, high);
    const sLow = low / scale.factor;
    const sHigh = high / scale.factor;
    return {
      title: title + (manual ? ' · 고정 범위' : ''),
      low: sLow, high: sHigh,
      min: (below ? '≤ ' : '') + format(sLow) + ' ' + scale.unit,
      max: (above ? '≥ ' : '') + format(sHigh) + ' ' + scale.unit,
      publicationTitle: physicalTitle + (scale.unit ? ' (' + scale.unit + ')' : ''),
      colors: palette.map(rgb => 'rgb(' + rgb.join(', ') + ')'),
      flat: low === high ? 'rgb(' + colorAt(0.5, 1, palette).slice(0, 3).map(c => Math.round(c * 255)).join(', ') + ')' : '',
    };
  }

  function captureDetails(colorMap) {
    const palette = colorMap === 'viridis' ? viridis : colors;
    if (!shown) return {title: 'Contours (유동 컨투어)'};
    const {data, axis, fieldKey = field.value, fieldTitle = field.selectedOptions[0].textContent, vectorDisplay} = shown;
    const setup = captureRun?.setup ?? {};
    const placement = axis ? '단면 ' + axis.toUpperCase() + ' = ' + captureLength(data.position_mm) : '전체 표면';
    const source = data.source === 'sample' ? '시험용 데이터' : '실행 ' + shortRunId(runId);
    const geometry = captureRun?.label || setup.project_name || 'CAD 프로젝트';
    const model = setup.flow_model === 'kOmegaSST' ? 'k-ω SST' : '층류';
    const condition = [transient ? '비정상' : '정상', model];
    if (!transient && Number.isFinite(setup.inlet_speed_m_s)) condition.push('입구 속도 ' + format(setup.inlet_speed_m_s) + ' m/s');
    if (colorMap) {
      if (setup.fluid) condition.push('유체 ' + setup.fluid.replaceAll('_', ' '));
      if (Number.isFinite(setup.temperature_c)) condition.push(format(setup.temperature_c) + ' °C');
      const phi = captureRun?.summary?.inlet_phi_m3_s;
      if (!transient && Number.isFinite(phi)) condition.push('입구 ' + inletText(Math.abs(phi) * 6e7));
    }
    const lines = [geometry + ' · ' + condition.join(' · '), placement + ' · ' + source, transient && sceneTime(data)];
    const scalar = shown.legend;
    const vectorRange = vectorDisplay?.colorMode === 'speed' ? vectorDisplay.range : null;
    const shared = vectorRange && scalar && fieldKey === 'speed' && vectorRange[0] === scalar.low && vectorRange[1] === scalar.high;
    const legends = [];
    if (scalar) legends.push(captureLegend(shared ? '컨투어·벡터 색' : '컨투어 색', data.unit, scalar,
      palette, fieldTitle.split(' (')[0]));
    if (vectorRange && !shared) {
      const [low, high] = vectorRange;
      legends.push(captureLegend('벡터 색 · 속력', 'm/s', {low, high, manual: vectorDisplay.manual}, palette, 'Vector Speed'));
    }
    if (vectorDisplay) {
      const direction = vectorDisplay.mode === 'inplane' ? '단면 투영' : '3D 방향';
      const lengths = vectorDisplay.lengthMode === 'uniform' ? '길이 고정' : '길이 ∝ 속력';
      lines.push('속도 벡터 · ' + direction + ' · ' + lengths + (vectorRange ? '' : ' · 단색'));
    }
    const outward = setup.inlet?.normal;
    const inletDirection = outward?.length === 3 && outward.every(Number.isFinite) ? outward.map(value => -value) : null;
    return {title: fieldTitle, lines, legends, inletDirection, project: geometry, id: runId,
      subject: colorMap ? ['contour', fieldKey, colorMap].join('-') : null};
  }

  function publicationModel() {
    if (!shown?.publication) return null;
    const {data, axis, wireframe, vectorDisplay} = shown;
    const {low, high, opacity, smooth, visiblePorts} = shown.publication;
    const vectors = vectorDisplay ? vectorArrowFaces(data.vectors, axis, vectorDisplay, vectorDisplay.range, viridis) : [];
    return contourModel(data, axis, wireframe, low, high, visiblePorts, opacity, vectors, smooth, viridis);
  }

  function videoCanvas() {
    const output = document.createElement('canvas');
    const scale = Math.min(1, 960 / canvas.clientWidth, 640 / canvas.clientHeight);
    output.width = Math.max(2, 2 * Math.round(canvas.clientWidth * scale / 2));
    output.height = 2 * Math.round(canvas.clientHeight * scale / 2) + 104;
    return output;
  }

  function captureScene(context, data, title, placement, subtitle = null) {
    const {width, height} = context.canvas;
    context.fillStyle = '#101923';
    context.fillRect(0, 0, width, height);
    if (!viewport.captureTo(context, 0, 46, width, height - 104)) {
      throw new Error('컨투어를 화면에 표시한 상태에서 다시 영상으로 저장해 주세요.');
    }
    context.fillStyle = '#eef5fc';
    context.font = '600 15px system-ui, sans-serif';
    context.fillText(title + ' · ' + placement, 14, 20, width - 28);
    context.font = '13px system-ui, sans-serif';
    context.fillText(subtitle ?? sceneTime(data), 14, 39, width - 28);
    if (legend.hidden) {
      context.fillText('선택한 위치를 지나는 메쉬 셀이 없습니다.', 14, height - 26, width - 28);
      return;
    }
    const [low, high] = manualRanges.get(field.value) ?? [data.minimum, data.maximum];
    const bar = context.createLinearGradient(14, 0, width - 14, 0);
    for (const [i, rgb] of colors.entries()) {
      bar.addColorStop(i / (colors.length - 1), 'rgb(' + rgb.join(',') + ')');
    }
    context.fillStyle = low === high ? 'rgb(' + colors[3].join(',') + ')' : bar;
    context.fillRect(14, height - 44, width - 28, 12);
    context.fillStyle = '#eef5fc';
    context.fillText(byId('contour-min').textContent, 14, height - 14, (width - 28) / 2);
    context.textAlign = 'right';
    context.fillText(byId('contour-max').textContent, width - 14, height - 14, (width - 28) / 2);
    context.textAlign = 'left';
  }

  exportButton.onclick = async () => {
    if (exporting) { exporting.abort(); syncPlayback(); return; }
    const saved = selectedPlan();
    const blended = interpolate.checked;
    const uniform = timingMode.value === 'uniform';
    const plan = saved && blended ? interpolatedPlan(saved) : saved;
    if (!plan || !viewport || !canvas.clientWidth || !canvas.clientHeight) return;
    pause();
    clearTimeout(timer);
    requestInFlight?.abort();
    stopContourPreload();
    stopContourSweep();
    sweepExporting?.abort();
    lastLegendKey = '';
    sliceBusy = false;
    sliceQueued = false;
    const id = runId;
    const exportField = field.value;
    const currentAxis = axis.value;
    const title = (byId('contour-sample').hidden ? '' : '시험용 데이터 · ') + field.selectedOptions[0].textContent;
    const placement = currentAxis ? entry.label() : '유체 체적 표면';
    const keys = blended ? frames.map((_, index) => contourParameters(index, {binary: true}))
      : plan.samples.map(index => contourParameters(index, {binary: true}));
    const total = plan.samples.length;
    const controller = new AbortController();
    exporting = controller;
    const {signal} = controller;
    const locked = [field, axis, position, rangeMode, rangeMin, rangeMax, rangeExp, rangeExpDown, rangeExpUp,
      ...['contour-fit', 'contour-iso', 'contour-section-view'].map(byId)].filter(Boolean);
    const wasDisabled = locked.map(control => control.disabled);
    locked.forEach(control => { control.disabled = true; });
    canvas.inert = true;
    syncPlayback();
    playbackMessage('영상 저장을 준비하는 중…');
    try {
      const output = videoCanvas();
      const context = output.getContext('2d', {alpha: false});
      const wireframe = currentAxis ? await wireframeForRun(id) : null;
      const ports = await portsForRun(id, gdl);
      let previous;
      const blob = await encodeWebm(output, plan, async (index, slot) => {
        if (index !== previous) {
          let data;
          if (blended) {
            const {from, to, mix} = blendPosition(frames, slot / (total - 1), uniform);
            data = blendScenes(...await Promise.all([from, to].map(i => fetchContour(keys[i], signal, true))), mix);
          } else data = await fetchContour(keys[slot], signal, true);
          signal.throwIfAborted();
          shown = {data, axis: currentAxis, wireframe, ports};
          paint();
          viewport.setFocus('domain');
          byId('frame-time').textContent = sceneTime(data, true);
          captureScene(context, data, title, placement);
          previous = index;
        }
        if (slot % 5 === 0 || slot + 1 === total) {
          playbackMessage('영상 저장 중 · ' + (slot + 1) + ' / ' + total + '장');
        }
      }, signal);
      signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'FlowForm-' + id + '-' + exportField + (blended ? '-interpolated' : '') + '.webm';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      playbackMessage('영상 다운로드 · ' + total + '장 · ' + format(plan.fps) + ' fps' + (blended ? ' · 보간 장면 포함' : ''));
    } catch (error) {
      if (runId === id) playbackMessage(signal.aborted ? '영상 저장을 취소했습니다.'
        : '영상을 저장하지 못했습니다. ' + error.message, !signal.aborted);
    } finally {
      exporting = null;
      locked.forEach((control, i) => { control.disabled = wasDisabled[i]; });
      canvas.inert = false;
      syncPlayback();
      draw(runId !== id);
    }
  };

  function applyRange() {
    const coeffLow = rangeMin.valueAsNumber;
    const coeffHigh = rangeMax.valueAsNumber;
    const rawExp = rangeExp ? rangeExp.valueAsNumber : 0;
    if (!Number.isFinite(coeffLow) || !Number.isFinite(coeffHigh)) {
      note('최소와 최대에 숫자를 입력하세요.', true);
      return;
    }
    if (coeffLow >= coeffHigh) {
      note('최대는 최소보다 커야 합니다. 값을 고치면 바로 적용됩니다.', true);
      return;
    }
    if (!Number.isFinite(rawExp)) {
      note('지수는 정수로 입력하세요.', true);
      return;
    }
    const exp = Math.max(-15, Math.min(15, Math.round(rawExp)));
    const factor = 10 ** exp;
    manualExponents.set(field.value, exp);
    manualRanges.set(field.value, [coeffLow * factor, coeffHigh * factor]);
    if (rangeExp) rangeExp.value = String(exp);
    note('');
    if (shown) paint();
  }

  function stepExponent(delta) {
    if (!rangeExp) return;
    const current = Number.isFinite(rangeExp.valueAsNumber) ? Math.round(rangeExp.valueAsNumber) : (manualExponents.get(field.value) ?? 0);
    const next = Math.max(-15, Math.min(15, current + delta));
    rangeExp.value = String(next);
    applyRange();
  }

  rangeMode.onchange = () => {
    note('');
    if (rangeMode.value === 'auto') {
      manualRanges.delete(field.value);
      manualExponents.delete(field.value);
    } else if (shown) {
      // Start from the range on screen using its display exponent, rounded to 3 significant digits.
      const exp = defaultExponent(shown.data.unit, shown.data.minimum, shown.data.maximum);
      const factor = 10 ** exp;
      const round = value => Number(value.toPrecision(3));
      const cLow = round(shown.data.minimum / factor);
      let cHigh = round(shown.data.maximum / factor);
      if (!(cLow < cHigh)) cHigh = round(cLow + (Math.abs(cLow) || 1) * 0.1);
      manualExponents.set(field.value, exp);
      manualRanges.set(field.value, [cLow * factor, cHigh * factor]);
      rangeMin.value = String(cLow);
      rangeMax.value = String(cHigh);
      if (rangeExp) rangeExp.value = String(exp);
    } else {
      rangeMode.value = 'auto';
      return;
    }
    if (shown) paint();
    else syncRangeControls();
  };
  rangeMin.onchange = applyRange;
  rangeMax.onchange = applyRange;
  if (rangeExp) rangeExp.onchange = applyRange;
  if (rangeExpDown) rangeExpDown.onclick = () => stepExponent(-1);
  if (rangeExpUp) rangeExpUp.onclick = () => stepExponent(1);

  // Contours already received, so scrubbing back and replaying do not ask the server again.
  // Playback also asks for the next few frames ahead while the current one is shown.
  const CACHE_FRAMES = 220;
  const CACHE_BYTES = 96 * 1024 * 1024;
  const LOOKAHEAD = 4;
  const contourCache = new Map();
  let cachedBytes = 0;
  const pending = new Map();
  let prefetchController = new AbortController();

  function contourParameters(index, {omitVectors = false, binary = false, fractionOverride = null, draft = false} = {}) {
    const parameters = new URLSearchParams({field: field.value});
    if (canScrub()) parameters.set('time', frames[index].time);
    if (binary) parameters.set('format', 'bin');
    if (axis.value) {
      parameters.set('axis', axis.value);
      parameters.set('fraction', fractionOverride ?? selectedFraction());
      if (!omitVectors && vectorsToggle?.checked) parameters.set('vectors', vectorDensity?.value || 'medium');
      if (draft) parameters.set('draft', '1');
    }
    return runId + '/contour?' + parameters;
  }

  function stopContourPreload() {
    preloadAbort?.abort();
    preloadAbort = null;
  }

  async function startContourPreload() {
    stopContourPreload();
    if (readSliceMode() !== 'preload' || !runId || !axis.value || liveRun || exporting) return;
    const controller = new AbortController();
    preloadAbort = controller;
    const index = +slider.value;
    const curSlot = Math.round(selectedFraction() * (PRELOAD_STEPS - 1));
    const slots = Array.from({length: PRELOAD_STEPS}, (_, i) => i)
      .sort((a, b) => Math.abs(a - curSlot) - Math.abs(b - curSlot));
    const keys = slots
      .map(s => contourParameters(index, {omitVectors: true, binary: true, fractionOverride: s / (PRELOAD_STEPS - 1)}))
      .filter(key => !contourCache.has(key));
    let cursor = 0;
    const worker = async () => {
      while (cursor < keys.length && !controller.signal.aborted) {
        const key = keys[cursor++];
        try {
          await fetchContour(key, controller.signal, true, true);
        } catch {
          if (controller.signal.aborted) return;
        }
      }
    };
    await Promise.all([worker(), worker()]);
  }

  // Saved times of one view have the same polygons: keep one copy, so a whole playback fits in the cache.
  const sharedGeometries = [];  // The last few views, newest first.
  const sameArray = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

  function shareGeometry(data) {
    const known = sharedGeometries.find(other => sameArray(other.polyOffsets, data.polyOffsets)
      && sameArray(other.polyIndices, data.polyIndices) && sameArray(other.pointsF32, data.pointsF32));
    if (known) {
      return {...data, pointsF32: known.pointsF32, polyOffsets: known.polyOffsets, polyIndices: known.polyIndices,
        valuesF32: data.valuesF32.slice(), sharesGeometry: true};
    }
    sharedGeometries.unshift(data);
    sharedGeometries.length = Math.min(4, sharedGeometries.length);
    return data;
  }

  // quiet: fetched ahead of time, so the activity bar does not blink for every scene.
  async function requestContourPayload(key, signal, binary, quiet) {
    if (!binary) return request('/api/flow/runs/' + key, undefined, signal);
    const response = await fetch('/api/flow/runs/' + key, quiet ? {signal, activity: false} : {signal});
    if (!response.ok) {
      let message = '컨투어 결과를 읽을 수 없습니다.';
      try {
        const body = await response.json();
        if (body?.error) message = body.error;
      } catch {}
      throw new Error(message);
    }
    const {meta, buffer, dataOffset} = parseBinaryPayload(await response.arrayBuffer());
    const nPts = meta.n_points;
    const nPolys = meta.n_polys;
    const nIndices = meta.n_poly_indices;
    let off = dataOffset;
    const pointsF32 = new Float32Array(buffer, off, nPts * 3);
    off += pointsF32.byteLength;
    const polyOffsets = new Uint32Array(buffer, off, nPolys + 1);
    off += polyOffsets.byteLength;
    const polyIndices = new Uint32Array(buffer, off, nIndices);
    off += polyIndices.byteLength;
    const valuesF32 = new Float32Array(buffer, off, nPolys);
    return shareGeometry({...meta, binary: true, nPoints: nPts, nPolys, pointsF32, polyOffsets, polyIndices, valuesF32});
  }

  function fetchContour(key, signal, binary = false, quiet = false) {
    if (contourCache.has(key)) {
      const entry = contourCache.get(key);
      contourCache.delete(key);  // Most recently used last.
      contourCache.set(key, entry);
      return Promise.resolve(entry.data);
    }
    const current = pending.get(key);
    if (current && !current.signal.aborted) return current.promise;
    // Cache immutable saved frames and completed runs; live running frames change.
    const cacheable = key.includes('time=') || !liveRun;
    const promise = requestContourPayload(key, signal, binary, quiet).then(data => {
      if (!cacheable || signal.aborted) return data;
      const bytes = frameBytes(data);
      if (bytes > CACHE_BYTES) return data;
      cachedBytes += bytes - (contourCache.get(key)?.bytes ?? 0);
      contourCache.set(key, {data, bytes});
      while (contourCache.size > CACHE_FRAMES || cachedBytes > CACHE_BYTES) {
        const oldest = contourCache.keys().next().value;
        cachedBytes -= contourCache.get(oldest).bytes;
        contourCache.delete(oldest);
      }
      return data;
    }).finally(() => {
      if (pending.get(key)?.promise === promise) pending.delete(key);
    });
    pending.set(key, {signal, promise});
    return promise;
  }

  function frameBytes(data) {
    // Approximate JS arrays and coordinates, including the small outer arrays.
    const vecBytes = data.vectors ? data.vectors.origins_mm.length * 144 : 0;
    if (data.sharesGeometry) return 1024 + vecBytes + data.valuesF32.byteLength;
    if (data.binary) {
      return 1024 + vecBytes + data.pointsF32.byteLength + data.polyOffsets.byteLength +
        data.polyIndices.byteLength + data.valuesF32.byteLength;
    }
    return 1024 + vecBytes + data.points_mm.length * 72 + data.polygons.length * 72 +
      data.polygons.reduce((sum, nodes) => sum + nodes.length * 8, 0);
  }

  // One video frame per 1/30 s, whatever the number of saved scenes.
  function interpolatedPlan({stepMs, samples, span}) {
    const seconds = stepMs * samples.length / 1000;
    const count = Math.max(2, Math.round(seconds * 30));
    return {samples: Array.from({length: count}, (_, slot) => slot), stepMs: seconds * 1000 / count, fps: count / seconds, span};
  }

  // Draws as often as the screen allows; the clock, not the frame count, decides what is shown.
  async function playInterpolated(session) {
    const uniform = timingMode.value === 'uniform';
    const seconds = session.plan.stepMs * session.plan.samples.length / 1000;
    const start = Number(frames[0].time), span = Number(frames.at(-1).time) - start;
    const begin = uniform ? +slider.value / (frames.length - 1) : (Number(frames[+slider.value].time) - start) / span;
    const signal = prefetchController.signal;
    const scene = index => fetchContour(contourParameters(index, {binary: true}), signal, true, true);
    const currentAxis = axis.value;
    try {
      const [wireframe, ports] = await Promise.all([currentAxis ? wireframeForRun(runId) : null, portsForRun(runId, gdl)]);
      let clock = performance.now();
      const tick = async () => {
        try {
          const position = begin + (performance.now() - clock) / 1000 / seconds;
          const {from, to, mix} = blendPosition(frames, position, uniform);
          const asked = performance.now();
          const [a, b] = await Promise.all([scene(from), scene(to)]);
          if (playback !== session) return;
          const waited = performance.now() - asked;
          if (waited > 50) clock += waited;  // Buffering stops the clock instead of skipping scenes.
          for (let next = to + 1; next <= Math.min(to + LOOKAHEAD, frames.length - 1); next++) scene(next).catch(() => {});
          slider.value = mix < 0.5 ? from : to;
          if (position >= 1) { pause(); draw(false); return; }
          const data = blendScenes(a, b, mix);
          bounds = data.bounds_mm;
          shown = {data, axis: currentAxis, wireframe, ports, fieldKey: field.value, fieldTitle: field.selectedOptions[0].textContent};
          paint();
          viewport.setFocus('domain');
          const x = responseX(data.time_directory), cursor = byId('response-cursor');
          cursor.setAttribute('x1', x); cursor.setAttribute('x2', x);
          byId('frame-time').textContent = sceneTime(data, true);
          session.raf = requestAnimationFrame(tick);
        } catch (error) { fail(error); }
      };
      if (playback === session) await tick();
    } catch (error) { fail(error); }
    function fail(error) {
      if (playback !== session || error.name === 'AbortError') return;
      pause();
      playbackMessage(error.message, true);
    }
  }

  async function startPlayback(plan) {
    const startingIndex = +slider.value < frames.length - 1 ? +slider.value : 0;
    const firstSlot = plan.samples.findIndex(index => index >= startingIndex);
    const session = {plan, slot: firstSlot, firstSlot, start: null, blended: interpolate.checked};
    playback = session;
    play.textContent = '일시정지';
    const signal = prefetchController.signal;
    const indices = session.blended ? frames.map((_, index) => index).slice(startingIndex)
      : [...new Set(plan.samples.slice(firstSlot))];
    // The same request as draw(), or the frames prepared here would never be used.
    const keys = indices.map(index => contourParameters(index, {binary: true}));
    let preparing = null;
    try {
      if (keys.some(key => !contourCache.has(key))) {
        playbackMessage('재생 장면을 준비하는 중…');
        preparing = beginActivity('재생 장면을 준비하는 중');
        preparing.progress(0);
        const first = await fetchContour(keys[0], signal, true, true);
        signal.throwIfAborted();
        // The mesh is counted once: later frames reuse it (shareGeometry).
        const total = frameBytes(first) + (first.vectors ? frameBytes(first) : first.valuesF32.byteLength + 1024) * keys.length <= CACHE_BYTES * 0.8 ? keys.length : LOOKAHEAD;
        for (let at = 1; at < Math.min(total, keys.length); at += LOOKAHEAD) {
          signal.throwIfAborted();
          await Promise.all(keys.slice(at, Math.min(at + LOOKAHEAD, total)).map(key => fetchContour(key, signal, true, true)));
          if (playback !== session) return;
          preparing.progress(Math.min(at + LOOKAHEAD, total) / total);
          playbackMessage('재생 장면을 준비하는 중 · ' + Math.round(Math.min(at + LOOKAHEAD, total) / total * 100) + '%');
        }
      }
      if (playback !== session) return;
      if (session.blended) {
        slider.value = startingIndex;
        thumbnailButton.disabled = true;  // Thumbnails show a saved scene.
        playbackMessage('보간 장면 포함(보기용) · 일시정지하면 저장된 장면 표시');
        playInterpolated(session);
        return;
      }
      playbackMessage();
      slider.value = plan.samples[firstSlot];
      draw(false);
    } catch (error) {
      if (playback !== session) return;
      pause();
      playbackMessage(error.message, true);
    } finally {
      preparing?.end();
    }
  }

  function schedulePlayback(session, started) {
    if (session.blended) return;  // playInterpolated() keeps its own clock.
    const {plan, slot, firstSlot} = session;
    const now = performance.now();
    if (session.start === null) session.start = now;
    // Let a slow fetch buffer without rushing through subsequent saved scenes.
    else if (now - started > plan.stepMs) session.start = now - (slot - firstSlot) * plan.stepMs;
    let next = slot + 1;
    while (plan.samples[next] === plan.samples[slot]) next++;
    const wait = session.start + (next - firstSlot) * plan.stepMs - now;
    playbackTimer = setTimeout(() => {
      if (playback !== session) return;
      if (next >= plan.samples.length) { pause(); return; }
      session.slot = next;
      slider.value = plan.samples[next];
      draw(false);
    }, Math.max(0, wait));
  }

  function stopPrefetch() {
    prefetchController.abort();
    prefetchController = new AbortController();
    pending.clear();
  }

  async function draw(resetView, {interactive = false} = {}) {
    if (!runId || !viewport || exporting) return;
    if (!interactive) {
      thumbnailReady = false;
      thumbnailButton.disabled = true;
    }
    const session = playback;
    clearTimeout(playbackTimer);
    if (!interactive) requestInFlight?.abort();
    const controller = new AbortController();
    requestInFlight = controller;
    const started = performance.now();
    const currentAxis = axis.value;
    const useBinary = true;
    const index = +slider.value;
    if (canScrub()) {
      slider.setAttribute('aria-valuetext', format(Number(frames[index].time)) + ' s');
    }
    const draftMode = interactive && readSliceMode() === 'fast';
    const key = contourParameters(index, {omitVectors: interactive, binary: useBinary, draft: draftMode});
    const buffered = contourCache.has(key);
    if (!buffered && !interactive) {
      if (!session) status.textContent = '컨투어 불러오는 중';
    }
    const signal = session ? prefetchController.signal : controller.signal;
    try {
      const [data, wireframe, ports] = await Promise.all([
        fetchContour(key, signal, useBinary),
        currentAxis ? wireframeForRun(runId) : null,
        portsForRun(runId, gdl),
      ]);
      if (controller.signal.aborted || (session && playback !== session)) return;
      if (session) {
        const ahead = [...new Set(session.plan.samples.slice(session.slot + 1))].filter(next => next !== index);
        for (const next of ahead.slice(0, LOOKAHEAD)) fetchContour(contourParameters(next, {binary: useBinary}), signal, useBinary, true).catch(() => {});
      }
      if(frames.length) {
        const cursor = byId('response-cursor');
        const x = responseX(data.time_directory);
        cursor.setAttribute('x1',x); cursor.setAttribute('x2',x);
      }
      bounds = data.bounds_mm;
      updatePosition();
      shown = {data, axis: currentAxis, wireframe, ports, fieldKey: field.value, fieldTitle: field.selectedOptions[0].textContent};
      let drawing = null;
      if (!interactive && !session && data.count > 150000) {
        // Drawing a big contour blocks the page: show the bar first, since a timer could not fire then.
        drawing = beginActivity('컨투어를 화면에 그리는 중');
        drawing.now();
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)));
      }
      let model;
      try { model = paint(); } finally { drawing?.end(); }
      if (model.domain || model.wireframe) {
        viewport.setFocus('domain');
        if (resetView) {
          viewport.setView('iso');
          viewport.fit();
        }
      }
      thumbnailReady = Boolean(model.domain || model.wireframe);
      thumbnailButton.disabled = !thumbnailReady;
      const title = field.selectedOptions[0].textContent;
      const placement = currentAxis ? entry.label() : '유체 체적 표면';
      canvas.setAttribute('aria-label', title + ' 컨투어 · ' + placement);
      byId('frame-time').textContent = transient ? sceneTime(data, true) : '';
      const description = model.domain
        ? (currentAxis ? '단면의 셀 중심값' : '표면의 경계면 값') + ' · ' + formatCount(data.count) + '개'
        : '선택한 위치를 지나는 메쉬 셀이 없습니다.';
      status.textContent = description + (wireframe ? ' · 전체 외곽 와이어프레임' : '') +
        (data.truncated || wireframe?.truncated ? ' · 화면에 일부 요소 표시' : '') +
        (frames.length && !canScrub() ? ' · 마지막 저장 시점' : '');
      if (session) {
        playbackMessage();
        schedulePlayback(session, buffered ? performance.now() : started);
      }
    } catch (error) {
      // Pausing cancels the playback requests; a newer draw cancels this one.
      if (controller.signal.aborted || error.name === 'AbortError') return;
      pause();
      shown = null;
      viewport.setModel(null);
      legend.hidden = true;
      status.textContent = error.message;
    }
  }

  async function triggerSlice(interactive) {
    if (sliceBusy) {
      sliceQueued = true;
      return;
    }
    sliceBusy = true;
    try {
      await draw(false, {interactive});
    } finally {
      sliceBusy = false;
    }
    if (sliceQueued) {
      sliceQueued = false;
      triggerSlice(true);
    }
  }

  function setRun(run) {
    captureRun = run;
    const next = run?.contours ? run.id : null;
    liveRun = Boolean(next && run?.frame && run?.status === 'running');
    thumbnailRun = next && run.status === 'complete' ? run : null;
    thumbnailButton.hidden = !thumbnailRun;
    const nextFrame = run?.frame;
    transient = run?.setup?.mode === 'transient';
    saveStart = run?.setup?.save_start_s ?? 0;
    gdl = run?.setup?.gdl ?? null;
    byId('contour-gdl-toggle').hidden = !gdl;
    const completed = next && transient && run.status === 'complete' ? next : null;
    if (timelineId !== completed || runId !== next) {
      closeMenus();
      pause();
      exporting?.abort();
      if (!exporting) playbackMessage();
      frames = [];
      frameFields.clear();
      byId('playback').hidden = responsePanel.hidden = true;
      timelineId = completed;
      if (completed) openTimeline(completed);
    }
    const before = field.value;
    if (next) {
      const available = new Set(run.contour_fields ?? ['pressure', 'speed']);
      for (const option of field.options) {
        option.disabled = !available.has(option.value);
        option.title = option.disabled ? '이 실행에 저장된 필드가 없습니다.' : '';
      }
      if (field.selectedOptions[0]?.disabled) field.value = available.has('speed') ? 'speed' : 'pressure';
      syncPlayback();
    }
    if (next === runId) {
      if (next && (frame !== nextFrame || before !== field.value)) { frame = nextFrame; draw(false); }
      return;
    }
    frame = nextFrame;
    byId('frame-time').textContent = '';
    runId = next;
    thumbnailReady = false;
    thumbnailButton.disabled = true;
    thumbnailStatus.textContent = '';
    clearTimeout(timer);
    requestInFlight?.abort();
    stopContourPreload();
    stopContourSweep();
    sweepExporting?.abort();
    lastLegendKey = '';
    sliceBusy = false;
    sliceQueued = false;
    viewport?.setModel(null);
    shown = null;
    bounds = null;
    panel.hidden = !runId;
    legend.hidden = true;
    if (!runId) return;
    byId('contour-sample').hidden = run.result_source !== 'sample';
    if (!viewport) {
      try {
        viewport = createViewport(canvas, {inspectMesh: true, captureFrames: true, captureName: 'Contour', captureDetails, publicationModel});
        if (wireframeOpacitySlider) viewport.setWireframeOpacity(Number(wireframeOpacitySlider.value) / 100);
        viewport.setPathOverlay(pathOverlay);
      } catch {
        controls.hidden = true;
        status.textContent = '이 브라우저에서 3D 컨투어를 열 수 없습니다.';
        return;
      }
    }
    const surface = SURFACE_ONLY.has(field.value);
    axis.value = surface ? '' : 'z';
    for (const option of axis.options) option.disabled = surface && option.value !== '';
    position.value = 500;
    updatePosition();
    if (location.hash === '#results-contour') panel.scrollIntoView();
    draw(true).then(() => startContourPreload());
  }

  field.onchange = () => {
    clearTimeout(timer);
    stopContourPreload();
    pause();
    playbackMessage();
    note('');
    syncRangeControls();
    syncPlayback();
    const surface = SURFACE_ONLY.has(field.value);
    if (surface && axis.value) {
      axis.value = '';
      updatePosition();
    }
    for (const option of axis.options) option.disabled = surface && option.value !== '';
    draw(surface).then(() => startContourPreload());
  };
  axis.onchange = () => { clearTimeout(timer); stopContourPreload(); pause(); updatePosition(); draw(true).then(() => startContourPreload()); };
  const sweepPlayBtn = byId('contour-sweep-play');
  const sweepSecondsInput = byId('contour-sweep-seconds');
  const sweepLoopCheck = byId('contour-sweep-loop');
  const sweepExportBtn = byId('contour-sweep-export');
  const sweepStatusEl = byId('contour-sweep-status');
  let sweepRaf = 0;
  let sweepExporting = null;

  if (sweepExportBtn && !webmAvailable()) {
    sweepExportBtn.disabled = true;
    sweepExportBtn.title = '영상 저장은 최신 Chrome 또는 Edge에서 사용할 수 있습니다.';
  }

  function stopContourSweep() {
    if (sweepRaf) {
      cancelAnimationFrame(sweepRaf);
      sweepRaf = 0;
    }
    if (sweepPlayBtn) sweepPlayBtn.textContent = '스윕 재생';
  }

  function applySweepFraction(frac) {
    position.value = String(Math.round(Math.max(0, Math.min(1, frac)) * 1000));
    updatePosition();
    if (readSliceMode() === 'preload' && shown && axis.value) {
      const snapFrac = Math.round(selectedFraction() * (PRELOAD_STEPS - 1)) / (PRELOAD_STEPS - 1);
      const snapKey = contourParameters(+slider.value, {omitVectors: true, binary: true, fractionOverride: snapFrac});
      const cached = contourCache.get(snapKey);
      if (cached) {
        shown = {...shown, data: cached.data};
        paint();
        return;
      }
    }
    triggerSlice(true);
  }

  function startContourSweep() {
    if (sweepRaf) { stopContourSweep(); return; }
    if (!runId || !axis.value || exporting || sweepExporting) return;
    pause();
    const durationMs = Math.min(30, Math.max(1, Number(sweepSecondsInput?.value) || 6)) * 1000;
    const bounce = Boolean(sweepLoopCheck?.checked);
    let startFrac = selectedFraction();
    if (startFrac >= 0.999) startFrac = 0;
    const startedAt = performance.now() - startFrac * durationMs;
    if (sweepPlayBtn) sweepPlayBtn.textContent = '스윕 정지';
    if (sweepStatusEl) sweepStatusEl.textContent = '';
    const tick = (now) => {
      if (!sweepRaf) return;
      const elapsed = now - startedAt;
      let frac;
      if (bounce) {
        const cycle = (elapsed % (durationMs * 2)) / durationMs;
        frac = cycle <= 1 ? cycle : 2 - cycle;
      } else {
        frac = elapsed / durationMs;
        if (frac >= 1) {
          applySweepFraction(1);
          stopContourSweep();
          if (vectorsToggle?.checked || readSliceMode() !== 'standard') draw(false, {interactive: false});
          return;
        }
      }
      applySweepFraction(frac);
      sweepRaf = requestAnimationFrame(tick);
    };
    sweepRaf = requestAnimationFrame(tick);
  }

  if (sweepPlayBtn) sweepPlayBtn.onclick = startContourSweep;
  if (sweepExportBtn) {
    sweepExportBtn.onclick = async () => {
      if (sweepExporting) { sweepExporting.abort(); return; }
      if (!runId || !axis.value || !viewport || !canvas.clientWidth || !canvas.clientHeight || exporting) return;
      stopContourSweep();
      pause();
      stopContourPreload();
      const plan = sweepPlan(sweepSecondsInput?.value, 24, Boolean(sweepLoopCheck?.checked));
      const controller = new AbortController();
      sweepExporting = controller;
      sweepExportBtn.textContent = '저장 취소';
      if (sweepPlayBtn) sweepPlayBtn.disabled = true;
      const savedPos = position.value;
      const id = runId;
      const currentAxis = axis.value;
      const exportField = field.value;
      const title = (byId('contour-sample').hidden ? '' : '시험용 데이터 · ') + field.selectedOptions[0].textContent;
      const output = videoCanvas();
      const context = output.getContext('2d');
      try {
        const [wireframe, ports] = await Promise.all([wireframeForRun(id), portsForRun(id, gdl)]);
        controller.signal.throwIfAborted();
        const blob = await encodeWebm(output, plan, async (_index, slot) => {
          const frac = plan.fractions[slot];
          const key = contourParameters(+slider.value, {binary: true, fractionOverride: frac});
          const data = await fetchContour(key, controller.signal, true);
          controller.signal.throwIfAborted();
          position.value = String(Math.round(frac * 1000));
          updatePosition();
          shown = {data, axis: currentAxis, wireframe, ports, fieldKey: exportField, fieldTitle: field.selectedOptions[0].textContent};
          paint();
          viewport.setFocus('domain');
          const placement = currentAxis.toUpperCase() + ' = ' + captureLength(data.position_mm);
          const subtitle = transient ? sceneTime(data) : '정상 해석 · ' + formatCount(data.count) + '개 셀';
          captureScene(context, data, title, placement, subtitle);
          if (sweepStatusEl && (slot % 5 === 0 || slot + 1 === plan.samples.length)) {
            sweepStatusEl.textContent = '스윕 저장 중 · ' + (slot + 1) + ' / ' + plan.samples.length + '장';
          }
        }, controller.signal);
        controller.signal.throwIfAborted();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `flowform-${id}-${exportField}-${currentAxis}-sweep.webm`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        if (sweepStatusEl) sweepStatusEl.textContent = 'WebM 저장 완료';
      } catch (error) {
        if (!controller.signal.aborted && error.name !== 'AbortError' && sweepStatusEl) {
          sweepStatusEl.textContent = error.message;
        } else if (sweepStatusEl) {
          sweepStatusEl.textContent = '저장이 취소되었습니다.';
        }
      } finally {
        if (sweepExporting === controller) sweepExporting = null;
        sweepExportBtn.textContent = 'WebM 저장';
        if (sweepPlayBtn) sweepPlayBtn.disabled = false;
        position.value = savedPos;
        updatePosition();
        draw(false);
      }
    };
  }

  position.oninput = () => {
    stopContourSweep();
    pause();
    updatePosition();
    clearTimeout(timer);
    if (readSliceMode() === 'preload' && shown && axis.value) {
      const snapFrac = Math.round(selectedFraction() * (PRELOAD_STEPS - 1)) / (PRELOAD_STEPS - 1);
      const snapKey = contourParameters(+slider.value, {omitVectors: true, binary: true, fractionOverride: snapFrac});
      const cached = contourCache.get(snapKey);
      if (cached) {
        shown = {...shown, data: cached.data};
        paint();
        return;
      }
    }
    triggerSlice(true);
  };
  position.onchange = () => {
    if (vectorsToggle?.checked || readSliceMode() !== 'standard') {
      pause();
      draw(false, {interactive: false});
    }
  };
  for (const toggle of Object.values(roleToggles)) toggle.onchange = () => { if (shown && viewport) paint(); };
  if (smoothToggle) smoothToggle.onchange = () => { if (shown && viewport) paint(); };
  if (vectorsToggle) {
    vectorsToggle.onchange = () => {
      if (!opacityTouchedByUser && opacitySlider) {
        opacitySlider.value = vectorsToggle.checked ? '40' : '100';
      }
      syncVectorControls();
      if (vectorsToggle.checked) {
        pause();
        draw(false);
      } else if (shown && viewport) {
        paint();
      }
    };
  }
  if (vectorDensity) {
    vectorDensity.onchange = () => {
      if (vectorsToggle?.checked) {
        pause();
        draw(false);
      }
    };
  }
  for (const el of [vectorMode, vectorLengthMode, vectorColorMode]) {
    if (el) el.onchange = () => { if (shown && viewport) paint(); };
  }
  if (vectorScale) {
    vectorScale.oninput = () => {
      syncVectorControls();
      if (shown && viewport) paint();
    };
  }
  if (opacitySlider) {
    opacitySlider.oninput = () => {
      opacityTouchedByUser = true;
      syncVectorControls();
      if (shown && viewport) paint();
    };
  }
  if (wireframeOpacitySlider) {
    wireframeOpacitySlider.oninput = () => {
      if (wireframeOpacityOut) wireframeOpacityOut.textContent = wireframeOpacitySlider.value + ' %';
      viewport?.setWireframeOpacity(Number(wireframeOpacitySlider.value) / 100);
    };
  }
  byId('contour-fit').onclick = () => viewport?.fit();
  byId('contour-iso').onclick = () => viewport?.setView('iso');
  byId('contour-section-view').onclick = () => {
    viewport?.setView(viewForAxis[axis.value]);
    viewport?.fit();
  };
  // flow.js Path Pressure draws the centerline and the graph's hover point on the contour.
  function setPathOverlay(overlay) {
    pathOverlay = overlay;
    viewport?.setPathOverlay(overlay);
  }
  return {setRun, setPathOverlay};
}

// Two independent WebGL scenes. Transfer normalized camera coordinates, never mesh coordinates.
export function pairedContours(request) {
  const dialog=document.createElement('dialog');
  dialog.id='paired';
  dialog.innerHTML='<div class="work-tools"><strong>Contour Comparison · 최종 결과 비교</strong>'
    + '<select id="pair-field"><option value="speed">속력 (m/s)</option><option value="pressure">압력 (Pa)</option></select>'
    + '<select id="pair-axis"><option value="z">Z 단면</option><option value="x">X 단면</option><option value="y">Y 단면</option><option value="">표면</option></select>'
    + '<label><input type="checkbox" id="pair-camera" checked> 카메라 동기화</label>'
    + '<label><input type="checkbox" id="pair-range" checked> 공통 범례</label>'
    + '<label><input type="checkbox" id="pair-sync" checked> 단면 동기화</label>'
    + '<select id="pair-unit"><option value="%">상대 위치 (%)</option><option value="mm">절대 좌표 (mm)</option></select>'
    + '<button id="pair-fit">화면 맞춤</button><button id="pair-png">PNG 저장</button><button id="pair-close">닫기 ×</button></div>'
    + '<p role="status" id="pair-status"></p><div class="pair-grid">'+[0,1].map(i=>
      '<section><strong></strong><p></p><label>위치 <input type="number" step="any" value="50" aria-label="단면 위치 '+(i+1)+'"></label>'
      +'<canvas></canvas><div class="pair-scale"></div><div class="pair-values"></div></section>').join('')+'</div>';
  document.body.append(dialog);
  const el=id=>dialog.querySelector('#pair-'+id);
  const panels=[...dialog.querySelectorAll('section')], views=[];
  const positions=panels.map(p=>p.querySelector('input'));
  const gradient=colors.map(rgb=>'rgb('+rgb.join(',')+')');
  const each=(fn)=>panels.forEach((p,i)=>fn(p,i));
  let runs=[],bounds=[],controller,painting=false;
  const sync=i=>{
    if(!painting && views.length===2 && el('camera').checked) views[1-i].applyRelativeCamera(views[i].relativeCamera());
  };
  function fit(){
    painting=true;
    try { for(const v of views){v.setView(viewForAxis[el('axis').value]);v.fit();} }
    finally {painting=false;}
    sync(0);
  }
  function resetPosition(){
    const j='xyz'.indexOf(el('axis').value);
    const mm=el('unit').value==='mm';
    each((p,i)=>{
      positions[i].value=mm && bounds[i] && j>=0 ? Number(((bounds[i][j]+bounds[i][j+3])/2).toPrecision(6)) : 50;
    });
  }
  async function load(reset=false){
    controller?.abort();
    const signal=(controller=new AbortController()).signal;
    const axis=el('axis').value, j='xyz'.indexOf(axis), field=el('field').value;
    const absolute=el('unit').value==='mm';
    el('png').disabled=true;
    el('status').textContent='단면을 불러오는 중…';
    if(el('sync').checked) positions[1].value=positions[0].value;
    try{
      const cuts=await Promise.all(runs.map(async(r,i)=>{
        positions[i].disabled=!axis || (i===1 && el('sync').checked);
        let f=positions[i].valueAsNumber/100;
        if(axis && absolute && bounds[i]){
          const b=bounds[i];
          f=(positions[i].valueAsNumber-b[j])/(b[j+3]-b[j]);
        }
        if(axis && !(f>=0 && f<=1)) throw Error('단면 위치를 확인하세요. 두 형상의 범위가 다르면 단면 동기화를 해제하세요.');
        const q=new URLSearchParams({field});
        if(axis){q.set('axis',axis);q.set('fraction',f);}
        return request('/api/flow/runs/'+r.id+'/contour?'+q,undefined,signal);
      }));
      if(signal.aborted)return;
      bounds=cuts.map(c=>c.bounds_mm);
      painting=true;
      each((panel,i)=>{
        const cut=cuts[i], range=el('range').checked?cuts:[cut];
        const lo=Math.min(...range.map(x=>x.minimum)),hi=Math.max(...range.map(x=>x.maximum));
        if(!cut.polygons.length || !Number.isFinite(lo+hi))throw Error('단면에 셀이 없습니다. 위치를 변경하세요.');
        const v=views[i];
        v.setModel(contourModel(cut,axis,null,lo,hi===lo?lo+1:hi));
        v.setFocus('domain');
        panel.querySelector('.pair-scale').style.background='linear-gradient(90deg,'+gradient.join(',')+')';
        panel.querySelector('.pair-values').textContent=format(lo)+'  —  '+format(hi)+' '+cut.unit;
        positions[i].title=axis?format(bounds[i][j])+' ~ '+format(bounds[i][j+3])+' mm':'';
      });
      if(reset)fit();
      painting=false;
      sync(0);
      el('png').disabled=false;
      el('status').textContent=(el('range').checked?'동일 색상 범위':'개별 범례 · 색상 직접 비교 주의')+' · '+el('axis').selectedOptions[0].textContent;
    }catch(e){if(!signal.aborted)el('status').textContent=e.message;}
    finally{if(!signal.aborted)painting=false;}
  }
  el('close').onclick=()=>dialog.close();
  dialog.onclose=()=>{controller?.abort();for(const v of views)v.setModel(null);};
  el('camera').onchange=()=>sync(0);
  el('fit').onclick=fit;
  for(const id of ['field','range','sync'])el(id).onchange=()=>load();
  el('axis').onchange=()=>{resetPosition();load(true);};
  el('unit').onchange=()=>{
    const j='xyz'.indexOf(el('axis').value);
    if(j<0||!bounds.length)return;
    each((p,i)=>{
      const b=bounds[i],span=b[j+3]-b[j],value=positions[i].valueAsNumber;
      positions[i].value=Number((el('unit').value==='mm'?b[j]+span*value/100:100*(value-b[j])/span).toPrecision(6));
    });
    load();
  };
  positions.forEach(input=>input.onchange=()=>load());
  el('png').onclick=()=>{
    const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
    canvas.width=2400;canvas.height=260+Math.round(1160*panels[0].querySelector('canvas').clientHeight/panels[0].querySelector('canvas').clientWidth);
    ctx.fillStyle='#0b1523';ctx.fillRect(0,0,canvas.width,canvas.height);
    each((p,i)=>{
      const x=i*1200+20;
      ctx.fillStyle='white';ctx.font='bold 28px sans-serif';
      ctx.fillText(p.querySelector('strong').textContent,x,42,1150);
      ctx.font='23px sans-serif';ctx.fillText(p.querySelector('p').textContent,x,82,1150);
      ctx.fillText(el('field').selectedOptions[0].textContent+' · '+el('axis').selectedOptions[0].textContent+
        (el('axis').value?' '+positions[i].value+el('unit').value:''),x,118);
      views[i].captureTo(ctx,x,140,1160,canvas.height-260);
      const bar=ctx.createLinearGradient(x,0,x+1160,0);
      gradient.forEach((c,k)=>bar.addColorStop(k/(gradient.length-1),c));
      ctx.fillStyle=bar;ctx.fillRect(x,canvas.height-90,1160,20);
      ctx.fillStyle='white';ctx.fillText(p.querySelector('.pair-values').textContent,x,canvas.height-28);
    });
    canvas.toBlob(blob=>{if(!blob)return;const a=document.createElement('a');a.download='FlowForm-'+runs.map(r=>r.id).join('-')+'.png';
      a.href=URL.createObjectURL(blob);a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);});
  };
  return selected=>{
    runs=selected;bounds=[];el('unit').value='%';el('axis').value='z';
    positions.forEach((input,i)=>{input.value=100*runs[i].initialZ;});
    dialog.showModal();
    each((panel,i)=>{
      const r=runs[i];
      const titleEl = panel.querySelector('strong');
      titleEl.textContent = (r.label || r.project_name || '유로') + ' · ' + shortRunId(r.id);
      titleEl.title = r.id;
      const delta=i && runs[0].pressure_drop_pa ? ' · 기준 대비 '+format(100*(r.pressure_drop_pa-runs[0].pressure_drop_pa)/Math.abs(runs[0].pressure_drop_pa))+'%':'';
      panel.querySelector('p').textContent='ΔP '+format(r.pressure_drop_pa)+' Pa'+delta+' · 최대 '+format(r.max_speed_m_s)+' m/s · '+formatCount(r.cells)+'셀 · '+r.statusLabel;
      if(!views[i])views[i]=createViewport(panel.querySelector('canvas'),{inspectMesh:true,onChange:()=>sync(i)});
    });
    load(true);
  };
}
