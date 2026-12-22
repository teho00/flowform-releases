// What the app is waiting for. A bar in the header, over the idle lamp (app-shell.js), names the task and its percentage, or how
// long it has been running, so a slow server call, a heavy calculation or a file save never looks like a hang.
//
//   beginActivity(label, {delay})  -> {label(text), progress(0..1), now(), end()}   for a task the page runs itself
//     progress() turns the bar into a percentage bar; without it the bar only slides (no known total).
//   withActivity(label, work)                                  same, around a promise or function
//
// Every fetch() to /api/ is tracked automatically (see ACTIVITY_RULES); a request that finishes within
// its delay never shows anything. Pass {activity: false} to fetch() for background requests
// (polling), or {activity: '문구'} to name one. Importing this module turns the tracking on.

const tasks = new Map();
let nextId = 1;
let bar = null;
let tick = null;
let hiding = null;

function ensureBar() {
  if (bar) return bar;
  bar = document.createElement('div');
  bar.id = 'activity-bar';
  bar.className = 'activity-bar';
  bar.setAttribute('role', 'status');
  bar.setAttribute('aria-live', 'polite');
  bar.hidden = true;
  bar.innerHTML = '<div class="activity-track" aria-hidden="true"><i></i></div>'
    + '<span class="activity-text"></span><span class="activity-time"></span>';
  document.body.append(bar);
  return bar;
}

// Sit on the idle lamp at the right end of the header, where nothing on the page is covered. While a run is
// going the lamp stays visible and the bar goes to its left. Without a lamp the CSS position applies.
function place() {
  const lamp = document.getElementById('work-lamp')?.getBoundingClientRect();
  if (!lamp?.width) return;
  const right = document.getElementById('work-lamp').dataset.state === 'active' ? lamp.left - 6 : lamp.right;
  const middle = lamp.top + lamp.height / 2;
  // Stop at the navigation on the same line of the header.
  const navEnds = [...document.querySelectorAll('.studio-head > nav')].map((nav) => nav.getBoundingClientRect())
    .filter((nav) => nav.width && nav.top < middle && nav.bottom > middle).map((nav) => nav.right);
  const room = Math.max(120, right - Math.max(12, ...navEnds) - 8);
  bar.classList.toggle('compact', room < 150);
  Object.assign(bar.style, {top: middle + 'px', left: 'auto', right: document.documentElement.clientWidth - right + 'px',
    maxWidth: room + 'px', transform: 'translateY(-50%)'});
}

function render() {
  if (!document.body) return;
  const shown = [...tasks.values()].filter((task) => task.shown);
  if (!shown.length) {
    clearInterval(tick);
    tick = null;
    // Requests often follow one another: wait a moment, so the bar does not blink between them.
    if (bar && !bar.hidden) hiding ??= setTimeout(() => { hiding = null; bar.hidden = true; }, 350);
    return;
  }
  clearTimeout(hiding);
  hiding = null;
  ensureBar();
  // One steady task: the one that knows its percentage, else the longest-running one.
  const latest = shown.find((task) => Number.isFinite(task.progress)) ?? shown[0];
  const waited = Math.round((performance.now() - shown[0].start) / 1000);
  bar.querySelector('.activity-text').textContent = latest.label;
  const fraction = latest.progress;
  const known = Number.isFinite(fraction);
  const percent = known ? Math.round(Math.min(1, Math.max(0, fraction)) * 100) : null;
  bar.classList.toggle('determinate', known);
  bar.querySelector('.activity-track i').style.width = known ? percent + '%' : '';
  bar.querySelector('.activity-time').textContent = known ? percent + '%' : waited + '초';
  bar.title = latest.label;
  bar.hidden = false;
  place();
  tick ??= setInterval(render, 500);
}

export function beginActivity(label, {delay = 300} = {}) {
  const id = nextId++;
  const task = {label, start: performance.now(), shown: false, timer: null, progress: null};
  tasks.set(id, task);
  const show = () => {
    task.shown = true;
    render();
  };
  if (document.body) task.timer = setTimeout(show, delay);
  else document.addEventListener('DOMContentLoaded', () => { if (tasks.has(id)) task.timer = setTimeout(show, delay); }, {once: true});
  return {
    label(text) {
      task.label = text;
      render();
    },
    // Fraction done (0..1) when the total is known; the bar then shows a percentage.
    progress(fraction) {
      task.progress = Number.isFinite(fraction) ? fraction : null;
      render();
    },
    // Show the bar right now (for work that is about to block the page, when a timer would never fire).
    now() {
      if (tasks.has(id) && !task.shown) {
        clearTimeout(task.timer);
        show();
      }
    },
    end() {
      if (!tasks.delete(id)) return;
      clearTimeout(task.timer);
      render();
    },
  };
}

export async function withActivity(label, work, options) {
  const activity = beginActivity(label, options);
  try {
    return await (typeof work === 'function' ? work(activity) : work);
  } finally {
    activity.end();
  }
}

// [method (null = any), path pattern, label (null = never show), delay in ms]. First match wins.
// Polling endpoints are left out; the delays keep fast local calls from flashing the bar.
const SLOW = 1200;
const ACTIVITY_RULES = [
  [null, /^\/(?!api\/)/, null],
  [null, /^\/api\/cad\//, null],  // The CAD page names its own tasks.
  [null, /^\/api\/(flow\/(ui-state|ui-command|storage$)|environment|desktop\/|runs\b)/, null],
  ['GET', /^\/api\/flow\/runs$/, null],
  ['GET', /^\/api\/flow\/runs\?archived=1$/, '삭제된 기록을 불러오는 중', 600],
  ['POST', /^\/api\/flow\/runs$/, '해석 실행을 준비하는 중 (형상을 메쉬 입력으로 변환)', 400],
  [null, /^\/api\/flow\/runs\/[^/]+\/mesh-preview\?.*axis=/, '메쉬 단면을 계산하는 중', 600],
  [null, /^\/api\/flow\/runs\/[^/]+\/mesh-preview/, '메쉬를 불러오는 중', 600],
  [null, /^\/api\/flow\/runs\/[^/]+\/quality-map/, '메쉬 품질을 계산하는 중', 600],
  [null, /^\/api\/flow\/runs\/[^/]+\/residuals/, '솔버 로그에서 잔차를 읽는 중', 600],
  [null, /^\/api\/flow\/runs\/[^/]+\/path-pressure/, '경로 압력 분포를 계산하는 중', 600],
  [null, /^\/api\/flow\/runs\/[^/]+\/aero/, '공력 값을 계산하는 중', 600],
  [null, /^\/api\/flow\/runs\/[^/]+\/comparison/, '메쉬 독립성(GCI)을 계산하는 중', 600],
  [null, /^\/api\/flow\/runs\/[^/]+\/mid-profile/, '중앙 속도 분포를 읽는 중', 600],
  [null, /^\/api\/flow\/runs\/[^/]+\/logs\//, '로그를 읽는 중', 600],
  [null, /^\/api\/flow\/runs\/[^/]+\/thumbnail/, '썸네일을 저장하는 중', 500],
  [null, /^\/api\/flow\/runs\/[^/]+\/solve/, '해석 실행을 준비하는 중', 400],
  [null, /^\/api\/flow\/runs\/[^/]+\/(archive|restore|purge)/, '기록을 정리하는 중', 500],
  [null, /^\/api\/flow\/runs\/[^/]+\/(stop|finish|inlet|label)/, '요청을 처리하는 중', 800],
  ['GET', /^\/api\/flow\/runs\/[^/?]+$/, '해석 기록을 불러오는 중', SLOW],  // Also polled while a run is going.
  [null, /^\/api\/flow\/runs\/[^/]+\//, '결과 데이터를 불러오는 중', 600],
  [null, /^\/api\/flow\/domain/, 'CAD 형상에서 유체 체적을 읽는 중', 500],
  [null, /^\/api\/flow\/compare/, '해석 결과를 비교하는 중', 600],
  [null, /^\/api\/flow\/manage/, '기록을 정리하는 중', 500],
  [null, /^\/api\/flow\/storage\/compact/, '저장 공간을 정리하는 중', 500],
  [null, /^\/api\/flow\/environment\/setup/, '솔버 환경 준비를 시작하는 중', 500],
  [null, /^\/api\/flow\/environment/, '솔버 실행 환경을 확인하는 중', 600],
  [null, /^\/api\//, '서버 응답을 기다리는 중', 1500],
];

export function activityRule(url, method = 'GET') {
  let path;
  try {
    const parsed = new URL(url, location.href);
    if (parsed.origin !== location.origin) return null;
    path = parsed.pathname + parsed.search;
  } catch {
    return null;
  }
  for (const [ruleMethod, pattern, label, delay] of ACTIVITY_RULES) {
    if ((ruleMethod === null || ruleMethod === method.toUpperCase()) && pattern.test(path)) return label ? {label, delay} : null;
  }
  return null;
}

// Loading order: the contour and its mesh outline first, then the graphs and details. All at once they
// slow each other down, and a browser sends only six requests at a time. app.py ranks them the same way.
const FIRST = /^\/api\/flow\/runs\/[^/]+\/(contour|mesh-preview)\b/;
const LATER = /^\/api\/flow\/(storage$|runs\/[^/]+\/(residuals|quality-map|history|aero|path-pressure|comparison|mid-profile)\b)/;
const LONGEST_WAIT = 8000;
let firstGoing = 0;

async function afterFirst(signal) {
  const start = performance.now();
  // The contour request may follow in the same step, or after the list of saved times.
  do await new Promise((resolve) => setTimeout(resolve, 60));
  while (firstGoing && !signal?.aborted && performance.now() - start < LONGEST_WAIT);
}

function orderedFetch(nativeFetch) {
  return function fetch(input, init) {
    const path = typeof input === 'string' ? input : '';
    if (LATER.test(path)) return afterFirst(init?.signal).then(() => nativeFetch(input, init));
    if (!FIRST.test(path) || init?.activity === false) return nativeFetch(input, init);
    firstGoing++;
    return nativeFetch(input, init).finally(() => { firstGoing--; });
  };
}

function trackedFetch(nativeFetch) {
  return function fetch(input, init) {
    const option = init?.activity;
    if (option === false) return nativeFetch(input, init);
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    const method = init?.method ?? input?.method ?? 'GET';
    const rule = activityRule(url, method);
    if (!rule && typeof option !== 'string') return nativeFetch(input, init);
    const activity = beginActivity(typeof option === 'string' ? option : rule.label, {delay: rule?.delay ?? 600});
    let request;
    try {
      request = nativeFetch(input, init);
    } catch (error) {
      activity.end();
      throw error;
    }
    return request.then((response) => {
      // The request is not over until the body is read: keep the task open for json()/blob()/...
      const idle = setTimeout(activity.end, 200);
      for (const name of ['json', 'text', 'blob', 'arrayBuffer']) {
        const read = response[name]?.bind(response);
        if (!read) continue;
        response[name] = () => {
          clearTimeout(idle);
          return read().finally(activity.end);
        };
      }
      return response;
    }, (error) => {
      activity.end();
      throw error;
    });
  };
}

if (!window.__flowformActivity) {
  window.__flowformActivity = true;
  window.fetch = trackedFetch(orderedFetch(window.fetch.bind(window)));
}
