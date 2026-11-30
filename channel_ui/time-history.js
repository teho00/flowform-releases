// Every-step time history of a transient run (app.send_time_history): one signal
// plotted with its mean, amplitude and dominant frequency (cfd_case.oscillation)
// from an analysis start time that skips the start-up.
import {formatDisplayNumber} from '/cad-view.js';

const byId = (id) => document.getElementById(id);
// The same as flow.js format.
const format = (value, unit = '') => Number.isFinite(value) ? formatDisplayNumber(value) + (unit ? ' ' + unit : '') : '—';
const PROBE_PARTS = [
  ['uy', 'Velocity Y (속도 Y)', 'm/s'], ['ux', 'Velocity X (속도 X)', 'm/s'], ['uz', 'Velocity Z (속도 Z)', 'm/s'],
  ['speed', 'Speed (속력)', 'm/s'], ['p_pa', 'Gauge Pressure (게이지 압력)', 'Pa'],
];
const BASE_SIGNALS = [['pressure_drop_pa', 'Pressure Drop (입출구 압력차)', 'Pa'], ['ml_min', 'Inlet Flow (입구 유량)', 'mL/min']];
// Plot frame in viewBox units (flow.html #trace-plot).
const LEFT = 78, RIGHT = 688, TOP = 14, BOTTOM = 176;
const REFRESH_MS = 3000;

export function createTimeHistory(request) {
  const panel = byId('results-trace');
  const signal = byId('trace-signal');
  const start = byId('trace-start');
  const length = byId('trace-length');
  const plot = byId('trace-plot');
  const readouts = byId('trace-analysis');
  const note = byId('trace-note');
  const steps = byId('trace-steps');
  let run = null, data = null, loadedKey = '', lastFetch = 0, timer, pending = false, queued = false, probeKey = '';

  function units() {
    return Object.fromEntries([...BASE_SIGNALS, ...PROBE_PARTS].map(([key, , unit]) => [key, unit]));
  }
  function unitOf(key) {
    return units()[key.includes('.') ? key.split('.')[1] : key];
  }

  function setSignals(points) {
    const key = JSON.stringify(points);
    if (key === probeKey) return;
    const first = !probeKey;
    probeKey = key;
    const chosen = signal.value;
    const options = BASE_SIGNALS.map(([value, label]) => new Option(label, value));
    points.forEach((point, index) => {
      const where = '점 ' + (index + 1) + ' (' + point.map(v => format(v)).join(', ') + ' mm)';
      for (const [part, label] of PROBE_PARTS) options.push(new Option(where + ' · ' + label, 'probe' + index + '.' + part));
    });
    signal.replaceChildren(...options);
    // A wake probe shows shedding best in its transverse velocity.
    // A run opens on it; a later probe list (same run) keeps the user's choice.
    signal.value = !first && [...signal.options].some(o => o.value === chosen) ? chosen
      : points.length ? 'probe0.uy' : 'pressure_drop_pa';
  }

  function svg(tag, attrs, text) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    if (text !== undefined) el.textContent = text;
    plot.append(el);
    return el;
  }

  function draw() {
    plot.replaceChildren();
    if (!data?.time?.length) return;
    const end = data.end_s || data.time.at(-1) || 1;
    const from = Math.max(0, Math.min(end, Number(start.value) || 0));
    // The value axis fits the analysis window, so a start-up spike does not flatten it.
    const all = data.values.filter(v => v !== null);
    const window = data.values.filter((v, i) => v !== null && data.time[i] >= from);
    const finite = window.length ? window : all;
    if (!finite.length) return;
    let lo = Math.min(...finite), hi = Math.max(...finite);
    if (hi === lo) { const pad = Math.abs(hi) * 0.01 || 1; lo -= pad; hi += pad; }
    const x = t => LEFT + (RIGHT - LEFT) * t / end;
    const y = v => Math.max(TOP - 4, Math.min(BOTTOM + 4, BOTTOM - (BOTTOM - TOP) * (v - lo) / (hi - lo)));
    if (from > 0) svg('rect', {x: LEFT, y: TOP, width: x(from) - LEFT, height: BOTTOM - TOP, class: 'trace-warmup'});
    svg('path', {d: `M${LEFT} ${TOP} V${BOTTOM} H${RIGHT}`, class: 'trace-axis'});
    const mean = data.analysis?.mean;
    if (Number.isFinite(mean)) svg('path', {d: `M${x(from)} ${y(mean)} H${RIGHT}`, class: 'trace-mean'});
    let path = '', open = false;
    data.time.forEach((t, i) => {
      const v = data.values[i];
      if (v === null) { open = false; return; }
      path += (open ? ' L' : ' M') + x(t).toFixed(1) + ' ' + y(v).toFixed(1);
      open = true;
    });
    svg('path', {d: path, class: 'trace-line'});
    const unit = unitOf(data.signal);
    svg('text', {x: LEFT - 6, y: TOP + 10, 'text-anchor': 'end'}, format(hi));
    svg('text', {x: LEFT - 6, y: BOTTOM, 'text-anchor': 'end'}, format(lo));
    svg('text', {x: 4, y: (TOP + BOTTOM) / 2}, unit);
    svg('text', {x: LEFT, y: BOTTOM + 18}, '0 s');
    if (from > 0) svg('text', {x: x(from), y: BOTTOM + 18, 'text-anchor': 'middle'}, format(from) + ' s');
    svg('text', {x: RIGHT, y: BOTTOM + 18, 'text-anchor': 'end'}, format(end) + ' s');
  }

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
    const unit = data && unitOf(data.signal);
    if (!result) {
      readouts.replaceChildren();
      note.textContent = data?.missing === data?.steps && data?.steps
        ? '이 점은 유체 영역 밖(고체 안)이라 값이 없습니다. 좌표를 유체 안으로 옮겨 다시 해석하세요.'
        : '분석 시작 시각 뒤에 기록이 3스텝 이상 있어야 분석합니다.';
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
    const window = format(result.start_s) + '~' + format(result.end_s) + ' s, ' + result.samples.toLocaleString('ko-KR') + '스텝';
    note.textContent = '분석 구간 ' + window + '. '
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
      const query = new URLSearchParams({signal: signal.value || 'pressure_drop_pa', start: String(Number(start.value) || 0)});
      const result = await request('/api/flow/runs/' + id + '/history?' + query);
      if (run?.id !== id) return;
      loadedKey = key;
      if (!result.available) {
        data = null;
        plot.replaceChildren();
        readouts.replaceChildren();
        steps.textContent = '';
        note.textContent = result.running ? '첫 기록을 기다리는 중입니다. 병렬 계산은 첫 저장 시점에 기록이 옵니다.'
          : '이 실행에는 매 스텝 기록이 없습니다. 2026-11-30 이전에 계산했거나 시험용 데이터입니다.';
        return;
      }
      setSignals(result.probes);
      // The first answer lists the probes; it may switch the signal to a probe.
      if (result.signal !== signal.value) { loadedKey = ''; again = true; return; }
      data = result;
      steps.textContent = result.steps.toLocaleString('ko-KR') + '스텝 · ' + format(result.end_s, 's') + (live ? ' (계산 중)' : '');
      draw();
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
  start.onchange = () => load(true);
  length.oninput = showAnalysis;
  plot.onclick = (event) => {
    if (!data?.time?.length) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(plot.getScreenCTM().inverse());
    const end = data.end_s || data.time.at(-1);
    const time = (point.x - LEFT) / (RIGHT - LEFT) * end;
    if (!(time >= 0 && time <= end)) return;
    start.value = Number(time.toPrecision(3));
    load(true);
  };

  return {
    setRun(next) {
      const transient = next?.setup?.mode === 'transient' && !next.mesh_only && !next.setup.mesh_only
        && (next.summary || next.status === 'running');
      panel.hidden = !transient;
      clearTimeout(timer);
      if (!transient) { run = null; return; }
      if (run?.id !== next.id) {
        data = null; loadedKey = ''; probeKey = '';
        plot.replaceChildren(); readouts.replaceChildren(); note.textContent = ''; steps.textContent = '';
        start.value = 0;
      }
      run = next;
      load();
      // Keeps a running history current between run polls; one more read after it ends.
      if (next.status === 'running') timer = setTimeout(() => load(), REFRESH_MS);
    },
  };
}
