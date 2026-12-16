"""Open FlowForm in a standalone Windows window backed by Edge WebView2."""

import argparse
import ctypes
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys
from threading import Event
import time
import traceback
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener


ROOT = Path(__file__).resolve().parent
PROFILE = Path(os.environ["FLOWFORM_PROFILE_DIR"]) if "FLOWFORM_PROFILE_DIR" in os.environ else (
    Path(os.environ.get("LOCALAPPDATA", Path.home())) / "FlowForm"
)
LOOPBACK = build_opener(ProxyHandler({}))


def server_ready(url):
    try:
        with LOOPBACK.open(url + "/flow", timeout=1) as response:
            return b"<title>OpenFOAM CFD" in response.read(8192)
    except (OSError, URLError):
        return False


def ensure_server(url, port, runs_dir):
    if server_ready(url):
        return
    log_path = PROFILE / "server.log"
    python = Path(sys.executable).with_name("python.exe")
    command = [str(python), str(ROOT / "app.py"), "--port", str(port), "--runs-dir", str(runs_dir)]
    with log_path.open("ab") as log:
        server = subprocess.Popen(
            command, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP,
        )
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if server_ready(url):
            return
        if server.poll() is not None:
            break
        time.sleep(0.2)
    raise RuntimeError(f"로컬 해석 서비스를 시작할 수 없습니다.\n{log_path}")


WINDOW_TIMEOUT = 30  # seconds for the page to finish loading inside WebView2
BROWSER_MODE = "browser-mode.json"


def message_box(text, flags=0x40):
    return ctypes.windll.user32.MessageBoxW(None, text, "FlowForm", flags | 0x10000)


def write_log(text):
    with (PROFILE / "desktop.log").open("a", encoding="utf-8") as output:
        output.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {text}\n")


def browser_mode_for(app_version):
    """True when this version already failed to show its window on this PC.

    A new app version tries the window again (the failure may have been fixed).
    Delete browser-mode.json in the profile folder to retry the window by hand.
    """
    try:
        data = json.loads((PROFILE / BROWSER_MODE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and data.get("app_version") == (app_version or "dev")


def remember_browser_mode(app_version, reason):
    (PROFILE / BROWSER_MODE).write_text(json.dumps({
        "app_version": app_version or "dev", "reason": reason,
        "since": time.strftime("%Y-%m-%d %H:%M:%S"),
    }, ensure_ascii=False), encoding="utf-8")


# 0x800700AA: another WebView2 already holds this profile's data folder, i.e. a FlowForm
# window from the same profile is still open. That is not a broken WebView2, so it must
# not switch later launches to the browser (2026-12-02: the work-folder app kept opening
# in Chrome after a second launch).
BUSY_PROFILE = "0x800700AA"


def transient_window_failure(reason):
    return BUSY_PROFILE in reason


def end_windowless_launches(port):
    """End earlier desktop.py launches for this port that no longer show a window.

    Called only after focus_open_window found no window but WebView2 reported the profile
    busy: such a process (seen 2026-12-02, window gone, process left) only hosts the window,
    while analyses run in the separate app.py server, so ending it loses nothing.
    """
    query = (
        "Get-CimInstance Win32_Process -Filter \"Name like 'python%'\" | "
        "Where-Object { $_.CommandLine -like '*desktop.py*' -and $_.CommandLine -like '*--port " + str(int(port)) + "*' } | "
        "ForEach-Object { $_.ProcessId }"
    )
    try:
        found = subprocess.run(
            ["powershell", "-NoProfile", "-Command", query], capture_output=True, text=True,
            timeout=20, creationflags=subprocess.CREATE_NO_WINDOW,
        ).stdout.split()
    except (OSError, subprocess.SubprocessError):
        return []
    own = {os.getpid(), os.getppid()}  # a venv pythonw launcher is this process's parent
    ended = []
    for pid in (int(value) for value in found if value.isdigit()):
        if pid in own:
            continue
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True,
                       creationflags=subprocess.CREATE_NO_WINDOW)
        ended.append(pid)
    return ended


def focus_open_window(title):
    """Bring an already open window of this app forward; False when there is none.

    A second WebView2 on the same profile folder fails, so one window per app. The title
    tells the apps apart: the work-folder app has no version, installed builds carry it.
    """
    user = ctypes.windll.user32
    handle = user.FindWindowW(None, title)
    if not handle:
        return False
    if user.IsIconic(handle):
        user.ShowWindow(handle, 9)  # SW_RESTORE
    user.SetForegroundWindow(handle)
    return True


def open_in_browser(url, page):
    import webbrowser

    webbrowser.open(f"{url}/{page}")


def quiet_update_check(release_config, url):
    """In browser mode there is no update button, so offer new versions at launch."""
    from update_client import check_for_update

    # Only a new version is worth interrupting for; "up to date" and offline errors go to the log.
    check_for_update(
        release_config, PROFILE, url,
        lambda text: write_log("update check: " + text.replace("\n", " ")),
        lambda text: message_box(text, 0x24) == 6,
        lambda: None,
    )


COMPAT_LAYERS = r"Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers"


def webview_dpi_overrides():
    """Per-user compatibility entries that force a DPI mode on the WebView2 runtime.

    A "high DPI override" on msedgewebview2.exe (e.g. HIGHDPIAWARE, set from the exe's
    Compatibility tab) makes every WebView2 window fail with 0x8007139F.
    """
    import winreg

    found = {}
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, COMPAT_LAYERS) as key:
            index = 0
            while True:
                try:
                    name, value, _ = winreg.EnumValue(key, index)
                except OSError:
                    break
                index += 1
                if (name.lower().endswith("\\msedgewebview2.exe") and isinstance(value, str)
                        and "DPI" in value.upper()):
                    found[name] = value
    except OSError:
        pass
    return found


def remove_webview_dpi_overrides(entries):
    import winreg

    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, COMPAT_LAYERS, 0, winreg.KEY_SET_VALUE) as key:
        for name, value in entries.items():
            winreg.DeleteValue(key, name)
            write_log(f"removed WebView2 compatibility override: {name} = {value}")


# Marks that the user approved removing the override once. Windows' Program Compatibility
# Assistant writes the entry back after it is removed (seen 2026-12-05 on the home PC with
# 0.9.0: deleted, then the 158.0.4370.45 entry reappeared), so a single removal is not enough.
DPI_FIX_APPROVED = "webview-dpi-fix.json"


def clear_dpi_overrides_before_window():
    """Before every window start, remove the override again if the user approved it once.

    Also forget the remembered browser mode, because the override was the reason the
    window failed and the window is worth trying again without it.
    """
    if not (PROFILE / DPI_FIX_APPROVED).is_file():
        return False
    entries = webview_dpi_overrides()
    if not entries:
        return False
    try:
        remove_webview_dpi_overrides(entries)
    except OSError as error:
        write_log(f"could not remove WebView2 compatibility override before the window: {error}")
        return False
    (PROFILE / BROWSER_MODE).unlink(missing_ok=True)
    return True


def offer_dpi_fix():
    """Return True when the user approved removing the override and the app was restarted."""
    entries = webview_dpi_overrides()
    if not entries:
        return False
    answer = message_box(
        "FlowForm 창이 열리지 않은 원인을 찾았습니다.\n\n"
        "이 PC에는 Microsoft WebView2(msedgewebview2.exe)에 '높은 DPI 설정 재정의' 호환성 항목이 있어, "
        "WebView2를 쓰는 창이 모두 시작에 실패합니다.\n\n"
        + "\n".join(f"• {value}  {name}" for name, value in entries.items())
        + "\n\n이 항목만 지우고 FlowForm 창을 다시 열까요?\n"
        "(다른 프로그램의 호환성 설정은 바뀌지 않습니다. [아니요]를 누르면 브라우저로 엽니다.)",
        0x24,
    )
    if answer != 6:
        write_log("user declined removing WebView2 compatibility override")
        return False
    try:
        remove_webview_dpi_overrides(entries)
    except OSError as error:
        write_log(f"could not remove WebView2 compatibility override: {error}")
        message_box(f"호환성 항목을 지우지 못했습니다.\n{error}\n\n브라우저로 엽니다.", 0x30)
        return False
    (PROFILE / DPI_FIX_APPROVED).write_text(json.dumps({
        "approved": time.strftime("%Y-%m-%d %H:%M:%S"),
    }), encoding="utf-8")
    (PROFILE / BROWSER_MODE).unlink(missing_ok=True)
    subprocess.Popen([sys.executable, *sys.argv], cwd=os.getcwd())
    return True


class WebViewErrors(logging.Handler):
    """pywebview reports a failed WebView2 start only to its logger; keep it for desktop.log."""

    def __init__(self):
        super().__init__(logging.WARNING)
        self.messages = []
        self.failed = Event()

    def emit(self, record):
        message = self.format(record)
        self.messages.append(message)
        if "initialization failed" in message:
            self.failed.set()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--runs-dir", type=Path, default=ROOT / "runs")
    parser.add_argument("--page", choices=("flow", "cad"), default="flow")
    parser.add_argument("--result-run")
    parser.add_argument("--browser", action="store_true", help="창 대신 기본 브라우저로 엽니다.")
    parser.add_argument("--retried", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port 값은 1~65535 범위여야 합니다.")
    if args.retried:
        time.sleep(1.5)  # let the ended launches release the WebView2 profile folder
    page = args.page
    if args.result_run:
        if not re.fullmatch(r"[0-9a-f]{12}", args.result_run):
            parser.error("해석 기록 ID가 올바르지 않습니다.")
        page = f"flow?run={args.result_run}#results-contour"
    PROFILE.mkdir(parents=True, exist_ok=True)
    url = f"http://127.0.0.1:{args.port}"
    ensure_server(url, args.port, args.runs_dir.resolve())

    release_config = ROOT / "update-release.json"
    title = "FlowForm · CAD & CFD"
    installed_version = None
    if release_config.is_file():
        try:
            installed_version = json.loads(release_config.read_text(encoding="utf-8-sig"))["current_version"]
        except (OSError, ValueError, KeyError, TypeError):
            pass
        else:
            if isinstance(installed_version, str):
                title = f"FlowForm v{installed_version} · CAD & CFD"

    if not args.browser and focus_open_window(title):
        write_log("window already open for this profile; brought it forward")
        return

    if not args.browser and clear_dpi_overrides_before_window():
        write_log("removed the WebView2 DPI override again before opening the window")

    if args.browser or browser_mode_for(installed_version):
        open_in_browser(url, page)
        if release_config.is_file():
            quiet_update_check(release_config, url)
        return

    import webview

    errors = WebViewErrors()
    logging.getLogger("pywebview").addHandler(errors)
    ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("FlowForm.CadCfd")
    webview.settings["ALLOW_DOWNLOADS"] = True
    api = AppApi(release_config, url, installed_version if release_config.is_file() else None)
    window = webview.create_window(
        title, url + "/" + page,
        width=1440, height=900, min_size=(800, 560), maximized=True,
        background_color="#080d18", text_select=True, zoomable=True, js_api=api,
    )
    api._window = window

    def configure_native_window():
        from System.Drawing import Icon

        window.native.Icon = Icon(str(ROOT / "channel_ui" / "flowform.ico"))

    window.events.before_show += configure_native_window
    loaded = Event()
    window.events.loaded += loaded.set
    fallback = []

    def watch_window():
        # A WebView2 that cannot start leaves only the dark background color, with no
        # error on screen. If the page never loads, switch to the default browser.
        deadline = time.monotonic() + WINDOW_TIMEOUT
        while not loaded.is_set() and not errors.failed.is_set() and time.monotonic() < deadline:
            loaded.wait(0.2)
        if loaded.is_set():
            return
        reason = " | ".join(errors.messages) or f"{WINDOW_TIMEOUT}초 안에 화면을 불러오지 못함"
        write_log("window fallback to browser: " + reason)
        if not transient_window_failure(reason):
            remember_browser_mode(installed_version, reason)
        fallback.append(reason)
        window.destroy()

    # Use a separate persistent profile for project autosave and workspace preferences.
    webview.start(watch_window, gui="edgechromium", private_mode=False, storage_path=str(PROFILE / "WebView2"))
    if fallback and transient_window_failure(fallback[0]):
        ended = end_windowless_launches(args.port)
        if ended and "--retried" not in sys.argv:
            write_log(f"ended windowless launches {ended}; retrying the window")
            subprocess.Popen([sys.executable, *sys.argv, "--retried"], cwd=os.getcwd())
            return
        open_in_browser(url, page)
        message_box(
            "이미 열린 FlowForm 창이 있어 이번에는 기본 브라우저로 열었습니다.\n"
            "작업 표시줄의 FlowForm 창을 쓰거나, 그 창을 닫고 다시 실행하면 창으로 열립니다."
        )
        return
    if fallback:
        if offer_dpi_fix():
            return
        open_in_browser(url, page)
        message_box(
            "FlowForm 창(Microsoft WebView2)이 화면을 표시하지 못해 기본 브라우저로 열었습니다.\n"
            "다음부터는 브라우저로 바로 열리고, 새 버전으로 업데이트하면 창을 다시 시도합니다.\n"
            "실행 중에는 브라우저 탭을 닫아도 해석이 계속됩니다.\n\n"
            f"원인 기록: {PROFILE / 'desktop.log'}"
        )
        if release_config.is_file():
            quiet_update_check(release_config, url)


class AppApi:
    """Functions the pages call as window.pywebview.api (channel_ui/app-shell.js).

    The update check lives in the top bar next to the CAD / CFD switch; it is
    offered only by installed builds, which carry update-release.json.
    """

    def __init__(self, release_config, url, version):
        self._release_config = release_config
        self._url = url
        self._version = version
        # Keep the window private: pywebview exposes every public attribute of js_api to the
        # page and walks it recursively; a public Window would make it crawl the whole .NET
        # form graph and freeze the UI ("응답 없음").
        self._window = None

    def app_info(self):
        return {"version": self._version, "updates": self._release_config.is_file()}

    def check_update(self):
        if not self._release_config.is_file():
            return False
        from update_client import check_for_update

        def message(text, flags):
            return ctypes.windll.user32.MessageBoxW(None, text, "FlowForm", flags | 0x10000)

        check_for_update(
            self._release_config, PROFILE, self._url,
            lambda text: message(text, 0x40),
            lambda text: message(text, 0x24) == 6,
            self._window.destroy,
        )
        return True


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        PROFILE.mkdir(parents=True, exist_ok=True)
        log = PROFILE / "desktop.log"
        with log.open("a", encoding="utf-8") as output:
            traceback.print_exc(file=output)
        ctypes.windll.user32.MessageBoxW(
            None, f"FlowForm을 시작할 수 없습니다.\n\n{error}\n\n오류 기록: {log}",
            "FlowForm", 0x10,
        )
        sys.exit(1)

