import {createViewport, formatCount, formatDisplayNumber as format} from '/cad-view.js';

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

// Contour quantities written by foamPostProcess at the final time (app.DERIVED_FUNCTIONS);
// wall shear stress exists on the boundary only (flow_contours.FIELDS).
const FINAL_ONLY = new Set(['vorticity', 'q', 'wall_shear']);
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
  let frames = [], timelineId = null, playing = false, playbackTimer;

  function pause() {
    clearTimeout(playbackTimer);
    if (playing) stopPrefetch();
    playing = false;
    play.textContent = '재생';
  }

  const graph = byId('response-plot');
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
    const x = t => 112+540*Number(t)/end;
    for (const [key,label,base,color] of [['ml_min','유량 (mL/min)',53,'#81ddd3'],['pressure_drop_pa','압력차 (Pa)',120,'#ffbd79']]) {
      const values=frames.map(f=>f[key]);
      const lo=Math.min(...values), hi=Math.max(...values);
      const y=v=>base-32*(v-lo)/(hi-lo||1);
      svg('text',{x:4,y:base-16,fill:color},label);
      svg('text',{x:104,y:base-31,'text-anchor':'end'},format(hi));
      if(hi!==lo) svg('text',{x:104,y:base,'text-anchor':'end'},format(lo));
      svg('path',{d:'M112 '+base+' H652',stroke:'#53616a',fill:'none'});
      let path=key==='ml_min' ? 'M112 '+y(values[0]) : '';
      frames.forEach((f,i)=>{
        if(key==='ml_min') path+=' V'+y(values[i])+' H'+x(f.time);
        else path+=(i?' L':'M')+x(f.time)+' '+y(values[i]);
      });
      svg('path',{d:path,fill:'none',stroke:color,'stroke-width':2});
    }
    svg('text',{x:112,y:149},'0 s'); svg('text',{x:652,y:149,'text-anchor':'end'},format(end)+' s');
    svg('line',{id:'response-cursor',x1:652,x2:652,y1:12,y2:125,stroke:'#fff','stroke-dasharray':'3 3'});
  }
  graph.onclick = event => {
    if (!frames.length) return;
    const point = new DOMPoint(event.clientX,event.clientY).matrixTransform(graph.getScreenCTM().inverse());
    const time=(point.x-112)/540*Number(frames.at(-1).time);
    slider.value=frames.reduce((best,f,i)=>Math.abs(f.time-time)<Math.abs(frames[best].time-time)?i:best,0);
    pause(); draw(false);
  };
  async function openTimeline(id) {
    try {
      const data = await request('/api/flow/runs/' + id + '/timeline');
      if (timelineId !== id || !data.frames.length) return;
      frames = data.frames;
      plotResponse();
      slider.max = frames.length - 1;
      slider.value = slider.max;
      const changes = frames.flatMap((item, i) => i && Math.abs(item.ml_min - frames[i-1].ml_min) > 1e-8 ? [i] : []);
      byId('frame-marks').replaceChildren(...changes.map(i => new Option('', String(i))));
      byId('rate-transitions').textContent = changes.map(i => format(Number(frames[i-1].time)) + ' s부터 ' +
        format(frames[i].ml_min) + ' mL/min').join(' · ');
      byId('playback').hidden = false;
      draw(false);
    } catch (error) {
      if (timelineId === id) status.textContent = error.message;
    }
  }

  slider.oninput = () => { pause(); draw(false); };
  play.onclick = () => {
    if (playing) { pause(); draw(false); return; }  // Finishes a frame cut off by the pause.
    playing = true;
    play.textContent = '일시정지';
    if (+slider.value >= frames.length - 1) slider.value = 0;
    draw(false);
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
  const CACHE_FRAMES = 60;
  const LOOKAHEAD = 4;
  const contourCache = new Map();
  const pending = new Map();
  let prefetchController = new AbortController();

  function contourParameters(index) {
    const parameters = new URLSearchParams({field: field.value});
    // Saved transient frames hold p and U only; derived fields exist at the final time.
    if (frames.length && !FINAL_ONLY.has(field.value)) parameters.set('time', frames[index].time);
    if (axis.value) {
      parameters.set('axis', axis.value);
      parameters.set('fraction', selectedFraction());
    }
    return runId + '/contour?' + parameters;
  }

  function fetchContour(key, signal) {
    if (contourCache.has(key)) {
      const data = contourCache.get(key);
      contourCache.delete(key);  // Most recently used last.
      contourCache.set(key, data);
      return Promise.resolve(data);
    }
    if (pending.has(key)) return pending.get(key);
    // Only saved frames (with a time) are immutable; a running case's contour changes.
    const saved = key.includes('time=');
    const promise = request('/api/flow/runs/' + key, undefined, signal).then(data => {
      if (!saved) return data;
      contourCache.set(key, data);
      while (contourCache.size > CACHE_FRAMES) contourCache.delete(contourCache.keys().next().value);
      return data;
    }).finally(() => pending.delete(key));
    pending.set(key, promise);
    return promise;
  }

  function prefetchAhead(index) {
    const last = Math.min(frames.length - 1, index + LOOKAHEAD);
    for (let next = index + 1; next <= last; next++) {
      fetchContour(contourParameters(next), prefetchController.signal).catch(() => {});
    }
  }

  function stopPrefetch() {
    prefetchController.abort();
    prefetchController = new AbortController();
    pending.clear();
  }

  async function draw(resetView) {
    if (!runId || !viewport) return;
    clearTimeout(playbackTimer);
    requestInFlight?.abort();
    const controller = new AbortController();
    requestInFlight = controller;
    const started = performance.now();
    const currentAxis = axis.value;
    const index = +slider.value;
    if (frames.length && !FINAL_ONLY.has(field.value)) {
      slider.setAttribute('aria-valuetext', format(Number(frames[index].time)) + ' s');
    }
    const key = contourParameters(index);
    if (!contourCache.has(key)) status.textContent = '컨투어 불러오는 중';
    if (playing) prefetchAhead(index);
    try {
      const [data, wireframe] = await Promise.all([
        // A playback frame may already be on its way from prefetchAhead.
        fetchContour(key, playing ? prefetchController.signal : controller.signal),
        currentAxis ? wireframeForRun(runId) : null,
      ]);
      if (controller.signal.aborted) return;
      if(frames.length) {
        const cursor = byId('response-cursor');
        const x = 112+540*Number(data.time_directory)/Number(frames.at(-1).time);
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
      byId('frame-time').textContent = transient ? '해석 시간 ' + format(Number(data.time_directory)) + ' s' +
        (data.frame_ml_min == null ? '' : ' · 입구 ' + format(data.frame_ml_min) + ' mL/min') : '';
      const description = model.domain
        ? (currentAxis ? '단면의 셀 중심값' : '표면의 경계면 값') + ' · ' + formatCount(data.count) + '개'
        : '선택한 위치를 지나는 메쉬 셀이 없습니다.';
      status.textContent = description + (wireframe ? ' · 전체 외곽 와이어프레임' : '') +
        (data.truncated || wireframe?.truncated ? ' · 화면에 일부 요소 표시' : '');
      if (playing && +slider.value < frames.length - 1) {
        // Keep a steady frame rate: time spent loading and drawing counts towards the interval.
        const interval = 240 / Number(byId('play-speed').value);
        const wait = Math.max(0, interval - (performance.now() - started));
        playbackTimer = setTimeout(() => { slider.stepUp(); draw(false); }, wait);
      } else pause();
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
    const completed = next && transient && run.status === 'complete' ? next : null;
    if (timelineId !== completed || runId !== next) {
      pause();
      frames = [];
      byId('playback').hidden = true;
      timelineId = completed;
      if (completed) openTimeline(completed);
    }
    if (next === runId) {
      if (next && frame !== nextFrame) { frame = nextFrame; draw(false); }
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
    // Older results lack the derived fields; offer only what this run has.
    const available = new Set(run.contour_fields ?? ['pressure', 'speed']);
    for (const option of field.options) {
      option.disabled = !available.has(option.value);
      option.title = option.disabled ? '이 기능을 넣은 뒤 계산한 실행에서 볼 수 있습니다.' : '';
    }
    if (field.selectedOptions[0]?.disabled) field.value = 'pressure';
    if (!viewport) {
      try {
        viewport = createViewport(canvas, {inspectMesh: true});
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
    note('');
    syncRangeControls();
    const surface = SURFACE_ONLY.has(field.value);
    if (surface && axis.value) {
      axis.value = '';
      updatePosition();
    }
    for (const option of axis.options) option.disabled = surface && option.value !== '';
    draw(surface);
  };
  axis.onchange = () => { clearTimeout(timer); updatePosition(); draw(true); };
  position.oninput = () => {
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
