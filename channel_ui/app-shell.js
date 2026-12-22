// Installed-app controls in the top bar. The Windows app (desktop.py) exposes
// app_info() and check_update() through pywebview; a browser or the
// work-folder app has neither, so nothing is added there.
function addUpdateButton(api) {
  if (!api?.app_info || !api?.check_update || document.getElementById('update-check')) return;
  api.app_info().then((info) => {
    if (!info?.updates) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'update-check';
    button.className = 'update-check';
    button.textContent = '업데이트 확인' + (info.version ? ' · v' + info.version : '');
    button.title = '새 버전이 있는지 확인하고 설치합니다';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await api.check_update();
      } finally {
        button.disabled = false;
      }
    });
    document.querySelector('.studio-head nav')?.after(button);
  }).catch(() => {});
}

if (window.pywebview?.api) addUpdateButton(window.pywebview.api);
window.addEventListener('pywebviewready', () => addUpdateButton(window.pywebview.api));

// Active-job indicator lamp at the far right of the top header bar (.studio-head).
function initWorkLamp() {
  const head = document.querySelector('.studio-head');
  if (!head || document.getElementById('work-lamp')) return;
  const lamp = document.createElement('a');
  lamp.id = 'work-lamp';
  lamp.className = 'work-lamp';
  lamp.dataset.state = 'idle';
  lamp.href = '/flow?step=run';
  lamp.setAttribute('aria-live', 'polite');
  lamp.textContent = '대기 중';
  lamp.title = '현재 실행 중인 작업이 없습니다';
  head.append(lamp);

  const stageLabels = {
    prepare: '케이스 생성', mesh: '메쉬 생성', background: '메쉬 생성', features: '메쉬 생성',
    snappy: '메쉬 생성', mergeWalls: '메쉬 생성', convert: '메쉬 변환', checkMesh: '메쉬 검사',
    decompose: '병렬 분할', foamRun: '솔버 실행', fields: '후처리', reconstruct: '결과 합치기', postprocess: '후처리',
  };

  // One request at a time: a busy server must not collect a new one every three seconds.
  let asking = false;
  async function refreshLamp() {
    if (document.hidden || asking) return;
    asking = true;
    try {
      const response = await fetch('/api/flow/runs', {cache: 'no-store'});
      if (!response.ok) return;
      const data = await response.json();
      const runs = Array.isArray(data?.runs) ? data.runs : [];
      const active = runs.find((run) => run.status === 'running') || runs.find((run) => run.status === 'queued');
      if (active) {
        lamp.dataset.state = 'active';
        lamp.textContent = '작업 중';
        lamp.href = '/flow?step=run&run=' + encodeURIComponent(active.id);
        const name = active.label || active.setup?.project_name || '해석';
        const stage = active.status === 'queued' ? '대기열' : (stageLabels[active.stage] || '실행 중');
        lamp.title = `${name} · ${stage} (클릭해 실행 화면 보기)`;
      } else {
        lamp.dataset.state = 'idle';
        lamp.textContent = '대기 중';
        lamp.href = '/flow?step=run';
        lamp.title = '현재 실행 중인 작업이 없습니다';
      }
    } catch { /* Ignore transient polling errors. */ } finally { asking = false; }
  }

  refreshLamp();
  setInterval(refreshLamp, 3000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshLamp(); });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initWorkLamp);
else initWorkLamp();
