import {createViewport, formatCount, formatDisplayNumber as format} from '/cad-view.js';

import {MAX_PLAYBACK_SECONDS, playbackPlan} from '/contour-playback.js';
import {encodeWebm, webmAvailable} from '/contour-webm.js';

const colors = [
  [31, 41, 98], [33, 90, 170], [18, 153, 172],
  [84, 189, 110], [242, 213, 75], [243, 137, 51], [184, 44, 56],
];
const colorBins = 64;
const viewForAxis = {x: 'right', y: 'front', z: 'top', '': 'iso'};
const byId = (id) => document.getElementById(id);

function colorAt(fraction) {
  const t = Math.max(0, Math.min(1, fraction)) * (colors.length - 1);
  const index = Math.min(Math.floor(t), colors.length - 2);
  const blend = t - index;
  return colors[index].map((value, channel) => (value + blend * (colors[index + 1][channel] - value)) / 255).concat(1);
}

// low/high: color limits; values outside them take the end colors.
function contourModel(data, axis, wireframe, low, high) {
  const bins = Array.from({length: colorBins}, () => []);
  const span = high - low;
  for (let index = 0; index < data.polygons.length; index++) {
    const nodes = data.polygons[index];
    const fraction = span > 0 ? (data.values[index] - low) / span : 0.5;
    const bucket = Math.round(Math.max(0, Math.min(1, fraction)) * (colorBins - 1));
    for (let triangle = 1; triangle + 1 < nodes.length; triangle++) {
      const points = data.points_mm;
      bins[bucket].push(...points[nodes[0]], ...points[nodes[triangle]], ...points[nodes[triangle + 1]]);
    }
  }
  const faces = bins.flatMap((positions, id) => positions.length
    ? [{id, positions, color: colorAt(id / (colorBins - 1))}] : []);
  const bounds = [...data.bounds_mm];
  if (axis) {
    const index = 'xyz'.indexOf(axis);
    bounds[index] = bounds[index + 3] = data.position_mm;
  }
  return {domain: faces.length ? {faces, edges: [], bounds} : null, wireframe};
}

const SURFACE_ONLY = new Set(['wall_shear']);

export function createContourPanel(request, wireframeForRun) {
  const panel = byId('results-contour');
  const controls = byId('contour-controls');
  const canvas = byId('contour-canvas');
  const field = byId('contour-field');
  const axis = byId('contour-axis');
  const position = byId('contour-position');
  const status = byId('contour-status');
  const legend = byId('contour-legend');
  const colorsBar = byId('contour-colors');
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

  function selectedFraction() {
    return position.valueAsNumber / Number(position.max);
  }

  function updatePosition() {
    byId('contour-slice').hidden = !axis.value;
    byId('contour-section-view').hidden = !axis.value;
    if (!axis.value || !bounds) return;
    const index = 'xyz'.indexOf(axis.value);
    const offset = bounds[index] + selectedFraction() * (bounds[index + 3] - bounds[index]);
    const label = axis.value.toUpperCase() + ' = ' + format(Math.abs(offset) < 1e-10 ? 0 : offset) + ' mm';
    byId('contour-position-value').textContent = label;
    position.setAttribute('aria-valuetext', label);
  }

  // Manual color limits per quantity, kept while the page is open so that runs, sections and
  // playback frames share one scale. Auto uses the server's range (flow_contours.contour).
  const manualRanges = new Map();
  const rangeMode = byId('color-range-mode');
  const rangeMin = byId('color-range-min');
  const rangeMax = byId('color-range-max');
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
    if (manual && document.activeElement !== rangeMin && document.activeElement !== rangeMax) {
      [rangeMin.value, rangeMax.value] = manual;
    }
  }

  function paint() {
    const {data, axis: shownAxis, wireframe} = shown;
    const manual = manualRanges.get(field.value);
    const [low, high] = manual ?? [data.minimum, data.maximum];
    const model = contourModel(data, shownAxis, wireframe, low, high);
    viewport.setModel(model);
    legend.hidden = !model.domain;
    byId('contour-legend-label').textContent = field.selectedOptions[0].textContent;
    const below = manual ? data.values.some(value => value < low) : data.clipped;
    const above = manual ? data.values.some(value => value > high) : data.clipped;
    byId('contour-min').textContent = (below ? '≤ ' : '') + format(low) + ' ' + data.unit;
    byId('contour-max').textContent = (above ? '≥ ' : '') + format(high) + ' ' + data.unit;
    const whole = '전체 범위 ' + format(data.range_minimum) + ' ~ ' + format(data.range_maximum) + ' ' + data.unit;
    const range = byId('contour-range');
    range.hidden = !manual && !data.clipped;
    range.textContent = manual ? '직접 입력한 범위 · 벗어난 값은 양 끝 색 · ' + whole
      : data.clipped ? '색 범위는 셀 값의 1–99 백분위입니다. ' + whole : '';
    colorsBar.style.background = low === high
      ? 'rgba(' + colorAt(0.5).slice(0, 3).map(component => Math.round(component * 255)).join(', ') + ', 1)'
      : gradient;
    byId('color-range-unit').textContent = data.unit;
    syncRangeControls();
    return model;
  }

  function sceneTime(data) {
    return '해석 시간 ' + format(Number(data.time_directory)) + ' s' +
      (data.frame_ml_min == null ? '' : ' · 입구 ' + format(data.frame_ml_min) + ' mL/min');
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
    const placement = currentAxis ? byId('contour-position-value').textContent : '유체 체적 표면';
    const keys = plan.samples.map(contourParameters);
    const controller = new AbortController();
    exporting = controller;
    const {signal} = controller;
    const locked = [field, axis, position, rangeMode, rangeMin, rangeMax,
      ...['contour-fit', 'contour-iso', 'contour-section-view'].map(byId)];
    const wasDisabled = locked.map(control => control.disabled);
    locked.forEach(control => { control.disabled = true; });
    canvas.inert = true;
    syncPlayback();
    playbackMessage('영상 저장을 준비하는 중…');
    try {
      const output = videoCanvas();
      const context = output.getContext('2d', {alpha: false});
      const wireframe = currentAxis ? await wireframeForRun(id) : null;
      let previous;
      const blob = await encodeWebm(output, plan, async (index, slot) => {
        if (index !== previous) {
          const data = await fetchContour(keys[slot], signal);
          signal.throwIfAborted();
          shown = {data, axis: currentAxis, wireframe};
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
    const low = rangeMin.valueAsNumber;
    const high = rangeMax.valueAsNumber;
    if (!Number.isFinite(low) || !Number.isFinite(high)) {
      note('최소와 최대에 숫자를 입력하세요.', true);
      return;
    }
    if (low >= high) {
      note('최대는 최소보다 커야 합니다. 값을 고치면 바로 적용됩니다.', true);
      return;
    }
    manualRanges.set(field.value, [low, high]);
    note('');
    if (shown) paint();
  }

  rangeMode.onchange = () => {
    note('');
    if (rangeMode.value === 'auto') manualRanges.delete(field.value);
    else if (shown) {
      // Start from the range on screen, rounded to 3 significant digits.
      const round = value => Number(value.toPrecision(3));
      const low = round(shown.data.minimum);
      let high = round(shown.data.maximum);
      if (!(low < high)) high = round(low + (Math.abs(low) || 1) * 0.1);
      manualRanges.set(field.value, [low, high]);
      [rangeMin.value, rangeMax.value] = [low, high];
    } else {
      rangeMode.value = 'auto';
      return;
    }
    if (shown) paint();
    else syncRangeControls();
  };
  rangeMin.onchange = applyRange;
  rangeMax.onchange = applyRange;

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
    return 1024 + data.points_mm.length * 72 + data.polygons.length * 72 +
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
      const [data, wireframe] = await Promise.all([
        fetchContour(key, signal),
        currentAxis ? wireframeForRun(runId) : null,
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
      shown = {data, axis: currentAxis, wireframe};
      const model = paint();
      if (model.domain || model.wireframe) {
        viewport.setFocus('domain');
        if (resetView) {
          viewport.setView('iso');
          viewport.fit();
        }
      }
      const title = field.selectedOptions[0].textContent;
      const placement = currentAxis ? byId('contour-position-value').textContent : '유체 체적 표면';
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
    const next = run?.contours ? run.id : null;
    const nextFrame = run?.frame;
    transient = run?.setup?.mode === 'transient';
    saveStart = run?.setup?.save_start_s ?? 0;
    const completed = next && transient && run.status === 'complete' ? next : null;
    if (timelineId !== completed || runId !== next) {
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
        viewport = createViewport(canvas, {inspectMesh: true, captureFrames: true});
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
    timer = setTimeout(() => draw(false), 160);
  };
  byId('contour-fit').onclick = () => viewport?.fit();
  byId('contour-iso').onclick = () => viewport?.setView('iso');
  byId('contour-section-view').onclick = () => {
    viewport?.setView(viewForAxis[axis.value]);
    viewport?.fit();
  };
  return {setRun};
}
