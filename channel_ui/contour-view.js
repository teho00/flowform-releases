import {captureLength, createViewport, formatCount, formatDisplayNumber as format, niceStep, sectionEntry} from '/cad-view.js';

import {MAX_PLAYBACK_SECONDS, playbackPlan} from '/contour-playback.js';
import {encodeWebm, webmAvailable} from '/contour-webm.js';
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
  if (alpha > 0.001 && data.polygons.length) {
    const span = high - low;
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
      if (triCount) faces.push({id: 'contour-smooth', positions, colors: vertColors, color: [1, 1, 1, alpha]});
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
        if (bins[id].length) faces.push({id, positions: bins[id], color: colorAt(id / (colorBins - 1), alpha, palette)});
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
  let frame;
  let transient;
  const slider = byId('frame-index');
  const play = byId('play-frames');
  const length = byId('playback-length');
  const timingMode = byId('playback-timing');
  const details = byId('playback-details');
  const playbackStatus = byId('playback-status');
  const exportButton = byId('export-contour');
  let frames = [], timelineId = null, playback, playbackTimer, exporting;
  let saveStart = 0;
  let frameFields = new Set();
  const canScrub = () => frames.length > 0 && frameFields.has(field.value);

  function playbackMessage(message = '', warning = false) {
    playbackStatus.hidden = !message;
    playbackStatus.textContent = message;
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
    length.disabled = timingMode.disabled = !enabled || !!exporting;
    play.disabled = !plan || !!exporting;
    exportButton.disabled = exporting ? exporting.signal.aborted : !plan || !webmAvailable();
    exportButton.title = enabled && !webmAvailable()
      ? '영상 저장은 최신 Chrome 또는 Edge에서 사용할 수 있습니다.' : '';
    exportButton.textContent = exporting ? 'Cancel Export (영상 저장 취소)' : 'Download WebM (영상 저장)';
    if (plan) {
      const seconds = length.valueAsNumber;
      const factor = seconds / plan.span;
      const timing = plan.span > 0 && timingMode.value !== 'uniform' ? ' · 해석 ' + format(plan.span) + ' s · ' +
        (factor >= 1 ? format(factor) + '배 느리게' : format(1 / factor) + '배 빠르게') : '';
      const target = Math.ceil(seconds * 24);
      const hint = frames.length < target ? ' · 24 fps로 저장하려면 ' + formatCount(target) + '장 필요' : '';
      details.textContent = formatCount(frames.length) + '장 저장 · ' + format(plan.fps) + ' fps' + timing + hint;
    } else {
      details.textContent = enabled ? '재생 길이를 1~' + MAX_PLAYBACK_SECONDS + '초로 입력하세요.'
        : frames.length === 1 ? '저장 장면이 한 장입니다. 재생과 영상 저장에는 두 장 이상이 필요합니다.'
          : '이 물리량은 마지막 저장 시점에서 볼 수 있습니다.';
    }
  }

  function pause() {
    clearTimeout(playbackTimer);
    if (playback) {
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
  function plotResponse() {
    graph.replaceChildren();
    const end = Number(frames.at(-1).time);
    for (const [key,label,base,color] of [['ml_min','유량 (mL/min)',53,'#81ddd3'],['pressure_drop_pa','압력차 (Pa)',120,'#ffbd79']]) {
      const values=frames.map(f=>f[key]);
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
      panels: [['ml_min', 'Inlet Flow', 'mL/min'], ['pressure_drop_pa', 'Pressure Drop', 'Pa']].map(([key, name, unit]) => ({
        yLabel: name, yUnit: unit, series: [{name, points: frames.map(frame => [Number(frame.time), frame[key]]),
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
        format(frames[i].ml_min) + ' mL/min').join(' · ');
      byId('playback').hidden = responsePanel.hidden = false;
      syncPlayback();
      draw(false);
    } catch (error) {
      if (timelineId === id) status.textContent = error.message;
    }
  }

  slider.oninput = () => { pause(); draw(false); };
  timingMode.onchange = length.oninput = () => {
    if (playback) { pause(); draw(false); }
    syncPlayback();
  };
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
    const below = manual ? data.values.some(value => value < low) : data.clipped;
    const above = manual ? data.values.some(value => value > high) : data.clipped;
    shown.legend = opacity > 0.001 && data.polygons.length ? {low, high, below, above, manual: Boolean(manual)} : null;
    const scale = contourScale(data.unit, low, high);
    const sLow = low / scale.factor;
    const sHigh = high / scale.factor;
    const wholeScale = contourScale(data.unit, data.range_minimum, data.range_maximum);
    byId('contour-min').textContent = (below ? '≤ ' : '') + format(sLow) + ' ' + scale.unit;
    byId('contour-max').textContent = (above ? '≥ ' : '') + format(sHigh) + ' ' + scale.unit;
    const whole = '전체 범위 ' + format(data.range_minimum / wholeScale.factor) + ' ~ ' + format(data.range_maximum / wholeScale.factor) + ' ' + wholeScale.unit;
    const range = byId('contour-range');
    range.hidden = !manual && !data.clipped;
    range.textContent = manual ? '직접 입력한 범위 · 벗어난 값은 양 끝 색 · ' + whole
      : data.clipped ? '색 범위는 셀 값의 1–99 백분위입니다. ' + whole : '';
    colorsBar.style.background = low === high
      ? 'rgba(' + colorAt(0.5).slice(0, 3).map(component => Math.round(component * 255)).join(', ') + ', 1)'
      : gradient;
    byId('color-range-unit').textContent = data.unit;
    drawLegendTicks(sLow, sHigh);
    syncRangeControls();
    return model;
  }

  function sceneTime(data) {
    return '해석 시간 ' + format(Number(data.time_directory)) + ' s' +
      (data.frame_ml_min == null ? '' : ' · 입구 ' + format(data.frame_ml_min) + ' mL/min');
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
    const source = data.source === 'sample' ? '시험용 데이터' : '실행 ' + runId;
    const geometry = captureRun?.label || setup.project_name || 'CAD 프로젝트';
    const model = setup.flow_model === 'kOmegaSST' ? 'k-ω SST' : '층류';
    const condition = [transient ? '비정상' : '정상', model];
    if (!transient && Number.isFinite(setup.inlet_speed_m_s)) condition.push('입구 속도 ' + format(setup.inlet_speed_m_s) + ' m/s');
    if (colorMap) {
      if (setup.fluid) condition.push('유체 ' + setup.fluid.replaceAll('_', ' '));
      if (Number.isFinite(setup.temperature_c)) condition.push(format(setup.temperature_c) + ' °C');
      const phi = captureRun?.summary?.inlet_phi_m3_s;
      if (!transient && Number.isFinite(phi)) condition.push('입구 ' + format(Math.abs(phi) * 6e7) + ' mL/min');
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

  function captureScene(context, data, title, placement) {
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
    context.fillText(sceneTime(data), 14, 39, width - 28);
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
    const plan = selectedPlan();
    if (!plan || !viewport || !canvas.clientWidth || !canvas.clientHeight) return;
    pause();
    clearTimeout(timer);
    requestInFlight?.abort();
    const id = runId;
    const exportField = field.value;
    const currentAxis = axis.value;
    const title = (byId('contour-sample').hidden ? '' : '시험용 데이터 · ') + field.selectedOptions[0].textContent;
    const placement = currentAxis ? entry.label() : '유체 체적 표면';
    const keys = plan.samples.map(contourParameters);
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
          const data = await fetchContour(keys[slot], signal);
          signal.throwIfAborted();
          shown = {data, axis: currentAxis, wireframe, ports};
          paint();
          viewport.setFocus('domain');
          byId('frame-time').textContent = sceneTime(data);
          captureScene(context, data, title, placement);
          previous = index;
        }
        if (slot % 5 === 0 || slot + 1 === keys.length) {
          playbackMessage('영상 저장 중 · ' + (slot + 1) + ' / ' + keys.length + '장');
        }
      }, signal);
      signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'FlowForm-' + id + '-' + exportField + '.webm';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      playbackMessage('영상 다운로드 · ' + keys.length + '장 · ' + format(plan.fps) + ' fps');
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

  function contourParameters(index) {
    const parameters = new URLSearchParams({field: field.value});
    if (canScrub()) parameters.set('time', frames[index].time);
    if (axis.value) {
      parameters.set('axis', axis.value);
      parameters.set('fraction', selectedFraction());
      if (vectorsToggle?.checked) parameters.set('vectors', vectorDensity?.value || 'medium');
    }
    return runId + '/contour?' + parameters;
  }

  function fetchContour(key, signal) {
    if (contourCache.has(key)) {
      const entry = contourCache.get(key);
      contourCache.delete(key);  // Most recently used last.
      contourCache.set(key, entry);
      return Promise.resolve(entry.data);
    }
    const current = pending.get(key);
    if (current && !current.signal.aborted) return current.promise;
    // Only saved frames (with a time) are immutable; a running case's contour changes.
    const saved = key.includes('time=');
    const promise = request('/api/flow/runs/' + key, undefined, signal).then(data => {
      if (!saved || signal.aborted) return data;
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
    return 1024 + vecBytes + data.points_mm.length * 72 + data.polygons.length * 72 +
      data.polygons.reduce((sum, nodes) => sum + nodes.length * 8, 0);
  }

  async function startPlayback(plan) {
    const startingIndex = +slider.value < frames.length - 1 ? +slider.value : 0;
    const firstSlot = plan.samples.findIndex(index => index >= startingIndex);
    const session = {plan, slot: firstSlot, firstSlot, start: null};
    playback = session;
    play.textContent = '일시정지';
    const signal = prefetchController.signal;
    const indices = [...new Set(plan.samples.slice(firstSlot))];
    const keys = indices.map(contourParameters);
    try {
      if (keys.some(key => !contourCache.has(key))) {
        playbackMessage('재생 장면을 준비하는 중…');
        const first = await fetchContour(keys[0], signal);
        signal.throwIfAborted();
        const total = frameBytes(first) * keys.length <= CACHE_BYTES * 0.8 ? keys.length : LOOKAHEAD;
        for (let at = 1; at < Math.min(total, keys.length); at += LOOKAHEAD) {
          signal.throwIfAborted();
          await Promise.all(keys.slice(at, Math.min(at + LOOKAHEAD, total)).map(key => fetchContour(key, signal)));
        }
      }
      if (playback !== session) return;
      playbackMessage();
      slider.value = plan.samples[firstSlot];
      draw(false);
    } catch (error) {
      if (playback !== session) return;
      pause();
      playbackMessage(error.message, true);
    }
  }

  function schedulePlayback(session, started) {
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

  async function draw(resetView) {
    if (!runId || !viewport || exporting) return;
    thumbnailReady = false;
    thumbnailButton.disabled = true;
    const session = playback;
    clearTimeout(playbackTimer);
    requestInFlight?.abort();
    const controller = new AbortController();
    requestInFlight = controller;
    const started = performance.now();
    const currentAxis = axis.value;
    const index = +slider.value;
    if (canScrub()) {
      slider.setAttribute('aria-valuetext', format(Number(frames[index].time)) + ' s');
    }
    const key = contourParameters(index);
    const buffered = contourCache.has(key);
    if (!buffered) {
      if (session) playbackMessage('다음 장면을 불러오는 중…');
      else status.textContent = '컨투어 불러오는 중';
    }
    const signal = session ? prefetchController.signal : controller.signal;
    try {
      const [data, wireframe, ports] = await Promise.all([
        fetchContour(key, signal),
        currentAxis ? wireframeForRun(runId) : null,
        portsForRun(runId, gdl),
      ]);
      if (controller.signal.aborted || (session && playback !== session)) return;
      if (session) {
        const ahead = [...new Set(session.plan.samples.slice(session.slot + 1))].filter(next => next !== index);
        for (const next of ahead.slice(0, LOOKAHEAD)) fetchContour(contourParameters(next), signal).catch(() => {});
      }
      if(frames.length) {
        const cursor = byId('response-cursor');
        const x = responseX(data.time_directory);
        cursor.setAttribute('x1',x); cursor.setAttribute('x2',x);
      }
      bounds = data.bounds_mm;
      updatePosition();
      shown = {data, axis: currentAxis, wireframe, ports, fieldKey: field.value, fieldTitle: field.selectedOptions[0].textContent};
      const model = paint();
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
      byId('frame-time').textContent = transient ? sceneTime(data) : '';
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

  function setRun(run) {
    captureRun = run;
    const next = run?.contours ? run.id : null;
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
    draw(true);
  }

  field.onchange = () => {
    clearTimeout(timer);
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
    draw(surface);
  };
  axis.onchange = () => { clearTimeout(timer); pause(); updatePosition(); draw(true); };
  position.oninput = () => {
    pause();
    updatePosition();
    clearTimeout(timer);
    requestInFlight?.abort();
    timer = setTimeout(() => draw(false), 40);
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
