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
