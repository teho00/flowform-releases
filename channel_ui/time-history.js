// Every-step time history of a transient run (app.send_time_history): one signal
// plotted with its mean, amplitude and dominant frequency (cfd_case.oscillation)
// from an analysis start time that skips the start-up.
import {formatDisplayNumber, shortRunId} from '/cad-view.js';
import {setChartPublication} from '/publication-export.js';

const byId = (id) => document.getElementById(id);
// The same as flow.js format.
const format = (value, unit = '') => Number.isFinite(value) ? formatDisplayNumber(value) + (unit ? ' ' + unit : '') : '—';
const PROBE_PARTS = [
  ['uy', 'Velocity Y (속도 Y)', 'm/s'], ['ux', 'Velocity X (속도 X)', 'm/s'], ['uz', 'Velocity Z (속도 Z)', 'm/s'],
  ['speed', 'Speed (속력)', 'm/s'], ['p_pa', 'Gauge Pressure (게이지 압력)', 'Pa'],
];
const BASE_SIGNALS = [['pressure_drop_pa', 'Pressure Drop (입출구 압력차)', 'Pa'], ['ml_min', 'Inlet Flow (입구 유량)', 'mL/min']];
const FORCE_SIGNALS = [['drag_n', 'Drag Force (항력)', 'N'], ['lift_n', 'Lift Force (양력)', 'N']];
// Plot frame in viewBox units (flow.html #trace-plot).
const LEFT = 78, RIGHT = 688, TOP = 14, BOTTOM = 176;
const REFRESH_MS = 3000;
const COMPARE_COLORS = ['#ffbd79', '#c5a6ff', '#f788a4'];
const titleOf = record => (record.label || record.setup.project_name || '유동해석') + ' · ' + shortRunId(record.id);

export function createTimeHistory(request, {onStartChange, opensOnDrag} = {}) {
  const panel = byId('results-trace');
  const signal = byId('trace-signal');
  const start = byId('trace-start');
  const length = byId('trace-length');
  const lengthField = byId('trace-length-field');
  const lock = byId('trace-lock');
  let locked = null;  // {signal, lo, hi} while the vertical axis is kept.
  const plot = byId('trace-plot');
  const readouts = byId('trace-analysis');
  const note = byId('trace-note');
  const steps = byId('trace-steps');
  const compare = byId('trace-compare');
  const picker = byId('trace-compare-run');
  const add = byId('trace-compare-add');
  const alignment = byId('trace-align');
  const legend = byId('trace-compare-legend');
  const compareNote = byId('trace-compare-note');
  const response = byId('trace-response');
  let candidates = new Map(), selected = new Map(), compared = new Map(), comparisonVersion = 0;
  let xDomain = [0, 1];
  let run = null, data = null, loadedKey = '', lastFetch = 0, timer, pending = false, queued = false, probeKey = '';

  // Empty: the server finds where the start-up ends (cfd_case.averaging_start).
  const chosenStart = () => Number.isFinite(start.valueAsNumber) ? Math.max(0, start.valueAsNumber) : null;
  const shownStart = () => chosenStart() ?? data?.analysis?.start_s ?? 0;

  function units() {
    return Object.fromEntries([...BASE_SIGNALS, ...FORCE_SIGNALS, ...PROBE_PARTS].map(([key, , unit]) => [key, unit]));
  }
  function unitOf(key) {
    return units()[key.includes('.') ? key.split('.')[1] : key];
  }

  function setSignals(points, hasForces = false, dragAxis = null, liftAxis = null) {
    const key = JSON.stringify([points, Boolean(hasForces), dragAxis, liftAxis]);
    if (key === probeKey) return;
    const first = !probeKey;
    probeKey = key;
    const chosen = signal.value;
    const options = BASE_SIGNALS.map(([value, label]) => new Option(label, value));
    if (hasForces) {
      const dLabel = dragAxis ? `Drag Force (항력 · F${dragAxis})` : 'Drag Force (항력)';
      const lLabel = liftAxis ? `Lift Force (양력 · F${liftAxis})` : 'Lift Force (양력)';
      options.push(new Option(dLabel, 'drag_n'), new Option(lLabel, 'lift_n'));
    }
    points.forEach((point, index) => {
      const where = '점 ' + (index + 1) + ' (' + point.map(v => format(v)).join(', ') + ' mm)';
      for (const [part, label] of PROBE_PARTS) options.push(new Option(where + ' · ' + label, 'probe' + index + '.' + part));
    });
    signal.replaceChildren(...options);
    // Flow around a body opens on its drag. Otherwise a wake probe shows shedding best in its transverse velocity.
    // A run opens on it; a later probe list (same run) keeps the user's choice.
    signal.value = !first && [...signal.options].some(o => o.value === chosen) ? chosen
      : hasForces && opensOnDrag?.(run) ? 'drag_n' : points.length ? 'probe0.uy' : 'pressure_drop_pa';
  }

  function svg(tag, attrs, text) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    if (text !== undefined) el.textContent = text;
    plot.append(el);
    return el;
  }

  function changeOffset(series) {
    return alignment.value === 'change' && !compare.hidden
      ? series.responses?.[0]?.time_s ?? null : 0;
  }

  function draw() {
    plot.replaceChildren();
    if (!data?.time?.length) { setChartPublication(plot, null); return; }
    const primaryOffset = changeOffset(data) ?? 0;
    const end = data.end_s || data.time.at(-1) || 1;
    const from = Math.max(0, Math.min(end, shownStart()));
    const cutoff = from - primaryOffset;
    const traces = [{series: data, offset: primaryOffset, name: titleOf(run)}];
    if (!compare.hidden) {
      for (const [id, color] of selected) {
        const entry = compared.get(id);
        if (entry?.available && entry.signal === data.signal) {
          const offset = changeOffset(entry);
          if (offset !== null) traces.push({series: entry, offset, color, name: titleOf(candidates.get(id))});
        }
      }
    }
    const minTime = Math.min(...traces.map(trace => -trace.offset));
    const maxTime = Math.max(...traces.map(trace => trace.series.end_s - trace.offset));
    xDomain = [minTime, maxTime > minTime ? maxTime : minTime + 1];
    const all = [], window = [];
    for (const {series, offset} of traces) {
      series.values.forEach((value, i) => {
        if (!Number.isFinite(value)) return;
        all.push(value);
        if (series.time[i] - offset >= cutoff) window.push(value);
      });
    }
    const finite = window.length ? window : all;
    if (!finite.length) { setChartPublication(plot, null); return; }
    let lo = Math.min(...finite), hi = Math.max(...finite);
    if (hi === lo) { const pad = Math.abs(hi) * 0.01 || 1; lo -= pad; hi += pad; }
    // Another signal has another scale: the lock then takes the range it opens with,
    // once every compared run has answered for that signal.
    const waiting = !compare.hidden && [...selected.keys()].some(id => compared.get(id)?.signal !== data.signal);
    if (!lock.checked) locked = null;
    else if (locked?.signal === data.signal) ({lo, hi} = locked);
    else if (!waiting) locked = {signal: data.signal, lo, hi};
    const x = t => LEFT + (RIGHT - LEFT) * (t - minTime) / (xDomain[1] - minTime);
    const y = v => Math.max(TOP - 4, Math.min(BOTTOM + 4, BOTTOM - (BOTTOM - TOP) * (v - lo) / (hi - lo)));
    if (from > 0) svg('rect', {x: x(-primaryOffset), y: TOP,
      width: x(cutoff) - x(-primaryOffset), height: BOTTOM - TOP, class: 'trace-warmup'});
    svg('path', {d: `M${LEFT} ${TOP} V${BOTTOM} H${RIGHT}`, class: 'trace-axis'});
    const mean = data.analysis?.mean;
    if (Number.isFinite(mean)) svg('path', {d: `M${x(cutoff)} ${y(mean)} H${x(end - primaryOffset)}`, class: 'trace-mean'});
    if (minTime < 0) svg('line', {x1: x(0), x2: x(0), y1: TOP, y2: BOTTOM, class: 'trace-change-line'});
    for (const {series, offset, color} of traces) {
      let path = '', open = false;
      series.time.forEach((t, i) => {
        const v = series.values[i];
        if (!Number.isFinite(v)) { open = false; return; }
        path += (open ? ' L' : ' M') + x(t - offset).toFixed(1) + ' ' + y(v).toFixed(1);
        open = true;
      });
      const line = svg('path', {d: path, class: color ? 'trace-compare-line' : 'trace-line'});
      if (color) line.setAttribute('stroke', color);
    }
    svg('text', {x: LEFT - 6, y: TOP + 10, 'text-anchor': 'end'}, format(hi));
    svg('text', {x: LEFT - 6, y: BOTTOM, 'text-anchor': 'end'}, format(lo));
    svg('text', {x: 4, y: (TOP + BOTTOM) / 2}, unitOf(data.signal));
    svg('text', {x: LEFT, y: BOTTOM + 18}, format(xDomain[0], 's'));
    if (minTime < 0) svg('text', {x: x(0), y: BOTTOM + 18, 'text-anchor': 'middle'}, '변경 0 s');
    else if (from > 0) svg('text', {x: x(cutoff), y: BOTTOM + 18, 'text-anchor': 'middle'}, format(from, 's'));
    svg('text', {x: RIGHT, y: BOTTOM + 18, 'text-anchor': 'end'}, format(xDomain[1], 's'));
    // By value: the picker may already name a signal that is still loading.
    const signalName = [...signal.options].find(o => o.value === data.signal)?.textContent || data.signal;
    const series = traces.map(({series, offset, name}) => ({name,
      points: series.time.map((t, i) => [t - offset, series.values[i]])}));
    if (Number.isFinite(mean)) series.push({name: 'Mean', points: [[cutoff, mean], [end - primaryOffset, mean]]});
    setChartPublication(plot, {name: 'time-history-' + data.signal, project: run.label || run.setup.project_name, id: run.id,
      xLabel: minTime < 0 ? 'Time from Flow Change' : 'Time', xUnit: 's', xDomain,
      panels: [{yLabel: signalName.split(' · ').at(-1).split(' (')[0], yUnit: unitOf(data.signal),
        yDomain: [lo, hi], series}]});
  }

  function showResponses() {
    response.hidden = !data || run?.status !== 'complete';
    if (response.hidden) return;
    const rows = data.responses ?? [];
    byId('trace-response-table').hidden = !rows.length;
    byId('trace-response-note').textContent = rows.length
      ? '정착 시간은 압력차가 종료 구간 평균의 ±2% 범위에 들어온 후 다음 변경이나 해석 종료까지 유지된 첫 시각으로 계산합니다. 초과 응답은 직전 압력차에서 종료 구간 평균으로 향하는 방향을 기준으로 합니다.'
      : '이 실행에 기록된 유량 변경이 없습니다.';
    const status = {unchanged: '변화 없음', unconfirmed: '정착 미확인', insufficient: '기록 부족'};
    byId('trace-response-rows').replaceChildren(...rows.map(row => {
      const tr = document.createElement('tr');
      const values = [format(row.time_s, 's'), format(row.ml_min, 'mL/min'), format(row.before_pa, 'Pa'),
        format(row.peak_pa, 'Pa'), format(row.tail_pa, 'Pa'), status[row.status] ?? format(row.settling_s, 's'),
        format(row.overshoot_percent, '%')];
      for (const value of values) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      return tr;
    }));
  }

  function updatePicker() {
    const previous = picker.value;
    const options = [...candidates.values()].filter(record => record.id !== run?.id && !selected.has(record.id));
    picker.replaceChildren(new Option('비정상 해석 선택', ''), ...options.map(record => new Option(titleOf(record), record.id)));
    picker.value = options.some(record => record.id === previous) ? previous : '';
    picker.disabled = !options.length || selected.size >= COMPARE_COLORS.length;
    add.disabled = picker.disabled || !picker.value;
  }

  function showComparison() {
    compare.hidden = !data || run?.status !== 'complete' || !BASE_SIGNALS.some(([key]) => key === data.signal);
    if (compare.hidden) { draw(); return; }
    const hasChange = !!data.responses?.length;
    alignment.options[1].disabled = !hasChange;
    if (!hasChange) alignment.value = 'zero';
    updatePicker();
    legend.hidden = !selected.size;
    legend.replaceChildren();
    const warnings = [];
    function legendItem(label, color, id) {
      const li = document.createElement('li');
      const swatch = document.createElement('span');
      swatch.className = 'trace-swatch';
      if (color) swatch.style.setProperty('--trace-color', color);
      li.append(swatch, document.createTextNode(label));
      if (id) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '×';
        remove.setAttribute('aria-label', label + ' 비교에서 제거');
        remove.onclick = () => { selected.delete(id); compared.delete(id); loadComparisons(); };
        li.append(remove);
      }
      legend.append(li);
    }
    if (selected.size) legendItem(titleOf(run) + ' (현재)', null);
    for (const [id, color] of selected) {
      const label = titleOf(candidates.get(id));
      legendItem(label, color, id);
      const entry = compared.get(id);
      if (!entry || (entry.available && entry.signal !== data.signal)) warnings.push(label + ' 불러오는 중');
      else if (!entry.available) warnings.push(label + ' · ' + (entry.error ?? '매 스텝 기록 없음'));
      else if (changeOffset(entry) === null) warnings.push(label + ' · 유량 변경 기록이 없어 0초 맞춤에서 표시됩니다.');
    }
    compareNote.textContent = warnings.join(' · ') || (!hasChange ? '현재 실행에 유량 변경 기록이 없어 0초 맞춤으로 비교합니다.' : '');
    draw();
  }

  async function loadComparisons() {
    const version = ++comparisonVersion;
    showComparison();
    if (compare.hidden) return;
    const key = data.signal;
    await Promise.all([...selected.keys()].map(async id => {
      if (compared.get(id)?.signal === key) return;
      let entry;
      try {
        entry = await request('/api/flow/runs/' + id + '/history?' + new URLSearchParams({signal: key}));
      } catch (error) {
        entry = {available: false, error: error.message};
      }
      if (version === comparisonVersion) compared.set(id, {...entry, signal: key});
    }));
    if (version === comparisonVersion) showComparison();
  }

  picker.onchange = () => { add.disabled = !picker.value; };
  add.onclick = () => {
    if (!picker.value || selected.size >= COMPARE_COLORS.length || !candidates.has(picker.value)) return;
    const used = new Set(selected.values());
    selected.set(picker.value, COMPARE_COLORS.find(color => !used.has(color)));
    loadComparisons();
  };
  alignment.onchange = showComparison;

  function description(term, value) {
    const wrap = document.createElement('div');
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = term;
    dd.textContent = value;
    wrap.append(dt, dd);
    return wrap;
  }

  function showAnalysis() {
    const result = data?.analysis;
    start.placeholder = result?.avg_auto ? '자동 ' + format(result.start_s) : '자동';
    const unit = data && unitOf(data.signal);
    lengthField.hidden = !result?.frequency_hz;  // Only the Strouhal number needs it.
    if (!result) {
      readouts.replaceChildren();
      note.textContent = data?.missing === data?.steps && data?.steps
        ? '이 점은 유체 영역 밖(고체 안)이라 값이 없습니다. 좌표를 유체 안으로 옮겨 다시 해석하세요.'
        : '분석 시작 시각 뒤에 기록이 3스텝 이상 있어야 분석합니다. 더 앞선 시각을 넣거나 칸을 비워 자동으로 두세요.';
      return;
    }
    const speed = run?.setup?.inlet_speed_m_s;
    const reference = length.valueAsNumber;
    const items = [
      ['Mean (평균)', format(result.mean, unit)],
      ['Amplitude (진폭 · 최대−최소의 절반)', format(result.amplitude, unit)],
      ['Frequency (주파수)', result.frequency_hz ? format(result.frequency_hz, 'Hz') : '뚜렷한 주기 없음'],
    ];
    if (result.frequency_hz) {
      items.push(['Period (주기)', format(result.period_s * 1000, 'ms')], ['Cycles (분석 구간 주기 수)', format(result.cycles)]);
      items.push(['Strouhal (St = f·L/U)', reference > 0 && speed > 0
        ? format(result.frequency_hz * reference / 1000 / speed) : '기준 길이를 입력하면 계산']);
    }
    readouts.replaceChildren(...items.map(([term, value]) => description(term, value)));
    const window = format(result.start_s) + '~' + format(result.end_s) + ' s, ' + result.samples.toLocaleString('ko-KR') + '개 기록';
    note.textContent = (result.avg_auto ? '자동 분석 구간 ' : '분석 구간 ') + window + '. '
      + (result.frequency_hz ? 'U는 설정한 입구 평균 속도 ' + format(speed, 'm/s') + '입니다.'
        : '정상 상태이거나, 구간 안에 2주기 미만이거나, 한 주파수가 두드러지지 않습니다.')
      + (data.missing ? ' 값이 없는 스텝 ' + data.missing.toLocaleString('ko-KR') + '개는 빼고 계산했습니다.' : '');
  }

  async function load(force = false) {
    if (!run) return;
    if (pending) { queued = queued || force; return; }
    const id = run.id;
    const key = [id, run.status, signal.value, start.value].join('|');
    const live = ['running', 'queued'].includes(run.status);
    if (!force && key === loadedKey && (!live || Date.now() - lastFetch < REFRESH_MS)) return;
    pending = true;
    lastFetch = Date.now();
    let again = false;
    try {
      const query = new URLSearchParams({signal: signal.value || 'pressure_drop_pa', start: String(chosenStart() ?? 'auto')});
      const result = await request('/api/flow/runs/' + id + '/history?' + query);
      if (run?.id !== id) return;
      loadedKey = key;
      if (!result.available) {
        data = null;
        plot.replaceChildren();
        readouts.replaceChildren();
        lengthField.hidden = true;
        steps.textContent = '';
        showResponses();
        loadComparisons();
        note.textContent = result.running ? '첫 기록을 기다리는 중입니다. 병렬 계산은 첫 저장 시점에 기록이 옵니다.'
          : '이 실행에는 매 스텝 기록이 없습니다. 2026-11-30 이전에 계산했거나 시험용 데이터입니다.';
        return;
      }
      setSignals(result.probes, result.has_forces, result.drag_axis, result.lift_axis);
      // The first answer lists the probes; it may switch the signal to a probe.
      if (result.signal !== signal.value) { loadedKey = ''; again = true; return; }
      data = result;
      steps.textContent = result.steps.toLocaleString('ko-KR') + '개 기록 · ' + format(result.end_s, 's') + (live ? ' (계산 중)' : '');
      showResponses();
      loadComparisons();
      showAnalysis();
    } catch (error) {
      if (run?.id === id) note.textContent = error.message;
    } finally {
      pending = false;
      // In finally: the early returns above skip anything after the try.
      if (again || queued) { queued = false; setTimeout(() => load(true)); }
    }
  }

  signal.onchange = () => load(true);
  start.onchange = () => {
    load(true);
    if (run) onStartChange?.(run, chosenStart());
  };
  length.oninput = showAnalysis;
  lock.onchange = () => {
    locked = null;
    draw();
  };
  plot.onclick = (event) => {
    if (!data?.time?.length) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(plot.getScreenCTM().inverse());
    const [min, max] = xDomain;
    const time = min + (point.x - LEFT) / (RIGHT - LEFT) * (max - min) + (changeOffset(data) ?? 0);
    if (point.x < LEFT || point.x > RIGHT || !(time >= 0 && time <= data.end_s)) return;
    start.value = Number(time.toPrecision(3));
    load(true);
    if (run) onStartChange?.(run, chosenStart());
  };

  return {
    setCandidates(runs) {
      const next = runs.filter(record => record.status === 'complete' && record.setup?.mode === 'transient'
        && !record.mesh_only && !record.setup.mesh_only);
      const before = JSON.stringify([...candidates.values()].map(record => [record.id, titleOf(record)]));
      const after = JSON.stringify(next.map(record => [record.id, titleOf(record)]));
      if (before === after) return;
      candidates = new Map(next.map(record => [record.id, record]));
      for (const id of selected.keys()) {
        if (!candidates.has(id)) { selected.delete(id); compared.delete(id); }
      }
      loadComparisons();
    },
    setRun(next) {
      const transient = next?.setup?.mode === 'transient' && !next.mesh_only && !next.setup.mesh_only
        && (next.summary || next.status === 'running');
      panel.hidden = !transient;
      clearTimeout(timer);
      const changed = run?.id !== next?.id;
      const statusChanged = run?.status !== next?.status;
      if (changed || !transient) {
        ++comparisonVersion;
        selected.clear();
        compared.clear();
        alignment.value = 'zero';
        compare.hidden = response.hidden = true;
      }
      if (!transient) { run = null; data = null; return; }
      if (changed) {
        data = null; loadedKey = ''; probeKey = ''; locked = null;
        lengthField.hidden = true;
        plot.replaceChildren(); setChartPublication(plot, null);
        readouts.replaceChildren(); note.textContent = ''; steps.textContent = '';
        start.value = '';
        start.placeholder = '자동';
      }
      run = next;
      load(changed || statusChanged);
      // Keeps a running history current between run polls; one more read after it ends.
      if (next.status === 'running') timer = setTimeout(() => load(), REFRESH_MS);
    },
  };
}
