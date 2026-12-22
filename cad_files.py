"""Native file dialogs and project / STEP file I/O for the CAD page (Windows).

The page never sends a path. The server shows the Windows file dialog itself, remembers the
file the user picked under a random token, and the page uses that token to save again. So the
HTTP API cannot be used to read or write arbitrary files, only the ones the user chose.
Tests drive the dialog through FLOWFORM_TEST_PICK_FILE (a text file holding the next path).
"""

import ctypes
import json
import os
import secrets
import shutil
import stat
from base64 import b64decode, b64encode
from ctypes import wintypes
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from threading import Lock
from uuid import uuid4

import cad_model

PROJECT_EXTENSIONS = (".flowform", ".json")  # ".cad.json" files end in .json
STEP_EXTENSIONS = (".step", ".stp")
MAX_PROJECT_BYTES = 1024 * 1024 * 1024
TEST_PICK = "FLOWFORM_TEST_PICK_FILE"


class FileError(ValueError):
    """A problem the user can fix; the message is shown as is."""


class Conflict(FileError):
    """The file on disk is no longer the one this session read or wrote last."""


class Lost(FileError):
    """The server no longer remembers the file (it was restarted); the user must pick it again."""


class Busy(FileError):
    """A file dialog is already open."""


_grants = {}
_grants_lock = Lock()
_dialog_lock = Lock()


def available():
    return os.name == "nt" or bool(os.environ.get(TEST_PICK))


# --- grants: path the user picked, by token --------------------------------------------------

def grant(path, kind, digest=None):
    token = secrets.token_urlsafe(18)
    with _grants_lock:
        _grants[token] = {"path": Path(path), "kind": kind, "sha": digest}
    return token


def granted(token, kind):
    with _grants_lock:
        entry = _grants.get(token) if isinstance(token, str) else None
    if entry is None or entry["kind"] != kind:
        raise Lost("파일 연결이 끊겼습니다 (프로그램이 다시 시작됐습니다). 파일을 다시 선택하세요.")
    return entry


def folder_of(token):
    """Folder of a previously picked file (the dialog starts there), or None."""
    with _grants_lock:
        entry = _grants.get(token) if isinstance(token, str) else None
    return entry["path"].parent if entry else None


def remember(token, digest):
    with _grants_lock:
        _grants[token]["sha"] = digest


# --- dialog ---------------------------------------------------------------------------------

_FILTERS = {
    "project": ("FlowForm 작업 파일 (*.flowform;*.cad.json;*.json)", "*.flowform;*.json", "flowform"),
    "step": ("STEP 파일 (*.step;*.stp)", "*.step;*.stp", "step"),
}


def pick(mode, kind, name="", directory=None):
    """Show the Windows open/save dialog. Returns the chosen Path, or None when cancelled."""
    if mode not in ("open", "save") or kind not in _FILTERS:
        raise FileError("파일 선택 창 요청이 올바르지 않습니다.")
    test = os.environ.get(TEST_PICK)
    if test:
        text = Path(test).read_text(encoding="utf-8").strip()
        return Path(text) if text else None
    if os.name != "nt":
        raise FileError("이 PC에서는 파일 선택 창을 쓸 수 없습니다.")
    if not _dialog_lock.acquire(blocking=False):
        raise Busy("이미 파일 선택 창이 열려 있습니다. 먼저 그 창을 닫으세요.")
    try:
        return _windows_dialog(mode, kind, name, directory)
    finally:
        _dialog_lock.release()


def _windows_dialog(mode, kind, name, directory):
    class OPENFILENAMEW(ctypes.Structure):
        _fields_ = [
            ("lStructSize", wintypes.DWORD), ("hwndOwner", wintypes.HWND), ("hInstance", wintypes.HINSTANCE),
            ("lpstrFilter", ctypes.c_void_p), ("lpstrCustomFilter", ctypes.c_void_p),
            ("nMaxCustFilter", wintypes.DWORD), ("nFilterIndex", wintypes.DWORD),
            ("lpstrFile", ctypes.c_void_p), ("nMaxFile", wintypes.DWORD),
            ("lpstrFileTitle", ctypes.c_void_p), ("nMaxFileTitle", wintypes.DWORD),
            ("lpstrInitialDir", ctypes.c_void_p), ("lpstrTitle", ctypes.c_void_p),
            ("Flags", wintypes.DWORD), ("nFileOffset", wintypes.WORD), ("nFileExtension", wintypes.WORD),
            ("lpstrDefExt", ctypes.c_void_p), ("lCustData", wintypes.LPARAM), ("lpfnHook", ctypes.c_void_p),
            ("lpTemplateName", ctypes.c_void_p), ("pvReserved", ctypes.c_void_p),
            ("dwReserved", wintypes.DWORD), ("FlagsEx", wintypes.DWORD),
        ]

    label, pattern, extension = _FILTERS[kind]
    keep = []  # Buffers must stay alive until the call returns.

    def text(value):
        buffer = ctypes.create_unicode_buffer(value)
        keep.append(buffer)
        return ctypes.addressof(buffer)

    file_buffer = ctypes.create_unicode_buffer(name or "", 4096)
    dialog = OPENFILENAMEW()
    dialog.lStructSize = ctypes.sizeof(OPENFILENAMEW)
    foreground = ctypes.windll.user32.GetForegroundWindow
    foreground.restype = wintypes.HWND
    dialog.hwndOwner = foreground()  # Opens over the FlowForm window.
    dialog.lpstrFilter = text(f"{label}\0{pattern}\0모든 파일\0*.*\0\0")
    dialog.nFilterIndex = 1
    dialog.lpstrFile = ctypes.addressof(file_buffer)
    dialog.nMaxFile = 4096
    if directory:
        dialog.lpstrInitialDir = text(str(directory))
    dialog.lpstrTitle = text(("저장" if mode == "save" else "열기") + (" · FlowForm 작업 파일" if kind == "project" else " · STEP"))
    dialog.lpstrDefExt = text(extension)
    # EXPLORER | NOCHANGEDIR | HIDEREADONLY | PATHMUSTEXIST, plus FILEMUSTEXIST (open) or OVERWRITEPROMPT (save).
    dialog.Flags = 0x80000 | 0x8 | 0x4 | 0x800 | (0x2 if mode == "save" else 0x1000)
    comdlg32 = ctypes.windll.comdlg32
    function = comdlg32.GetSaveFileNameW if mode == "save" else comdlg32.GetOpenFileNameW
    function.argtypes = [ctypes.POINTER(OPENFILENAMEW)]
    function.restype = wintypes.BOOL
    # Request threads have no COM apartment; the shell dialog needs one (S_FALSE/RPC_E_CHANGED_MODE are fine).
    ole32 = ctypes.windll.ole32
    initialized = ole32.CoInitializeEx(None, 2) in (0, 1)
    try:
        if not function(ctypes.byref(dialog)):
            code = comdlg32.CommDlgExtendedError()
            if code:
                raise FileError(f"파일 선택 창을 열지 못했습니다 (오류 {code}).")
            return None
    finally:
        if initialized:
            ole32.CoUninitialize()
    return Path(file_buffer.value)


# --- path checks ----------------------------------------------------------------------------

def checked(path, kind, *, exists):
    """Return a resolved Path for a file the user picked, or raise FileError."""
    extensions = PROJECT_EXTENSIONS if kind == "project" else STEP_EXTENSIONS
    path = Path(path)
    if ":" in path.name:
        raise FileError("파일 이름에 사용할 수 없는 문자(:)가 있습니다.")
    if path.suffix.lower() not in extensions:
        if exists:
            raise FileError(f"{', '.join(extensions)} 파일만 사용할 수 있습니다.")
        path = path.with_name(path.name + (".flowform" if kind == "project" else ".step"))
    if path.exists() or path.is_symlink():
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise FileError("바로가기·심볼릭 링크 파일은 사용할 수 없습니다. 실제 파일을 선택하세요.")
        if not stat.S_ISREG(info.st_mode):
            raise FileError("일반 파일만 사용할 수 있습니다.")
    elif exists:
        raise FileError("파일을 찾을 수 없습니다.")
    if not path.parent.is_dir():
        raise FileError("저장할 폴더를 찾을 수 없습니다.")
    return path.resolve()


def file_digest(path):
    digest = sha256()
    with Path(path).open("rb") as source:
        for chunk in iter(lambda: source.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_atomic(path, data):
    """Write `data` next to `path` and swap it in, so a failure never leaves a half-written file."""
    temporary = path.with_name(f"{path.name}.{uuid4().hex}.tmp")
    try:
        with temporary.open("wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


# --- project files (.flowform) ---------------------------------------------------------------

def read_project(path):
    """Read a work file. Embedded STEP data moves into the project folder; returns (document, sha, warnings)."""
    size = path.stat().st_size
    if size > MAX_PROJECT_BYTES:
        raise FileError("CAD 작업 파일이 너무 큽니다 (1 GiB 초과).")
    data = path.read_bytes()
    digest = sha256(data).hexdigest()
    try:
        document = json.loads(data)
    except (ValueError, RecursionError):
        raise FileError("CAD 작업 파일의 JSON을 읽을 수 없습니다.") from None
    if not isinstance(document, dict) or document.get("version") != 1 or not isinstance(document.get("operations"), list):
        raise FileError("이 앱에서 저장한 CAD 작업 파일을 선택하세요.")
    warnings = []
    operations = []
    for operation in document["operations"]:
        if isinstance(operation, dict) and isinstance(operation.get("step"), str):
            try:
                raw = b64decode(operation["step"], validate=True)
            except ValueError:
                raise FileError("작업 파일 안의 STEP 데이터를 읽지 못했습니다.") from None
            stored = cad_model.save_step(BytesIO(raw), len(raw))
            operation = {key: value for key, value in operation.items() if key != "step"}
            operation["stepId"] = stored["stepId"]
            operation.setdefault("source", {})["sha256"] = operation.get("source", {}).get("sha256") or stored["sha256"]
        if isinstance(operation, dict) and isinstance(operation.get("source"), dict):
            warning = source_warning(operation)
            if warning:
                warnings.append(warning)
        operations.append(operation)
    document["operations"] = operations
    return document, digest, warnings


def source_warning(operation):
    """Tell the user when the original STEP changed after this work file recorded it."""
    source = operation["source"]
    recorded, where = source.get("sha256"), source.get("path")
    if not recorded or not where:
        return None
    try:
        original = Path(where)
        if not original.is_file() or file_digest(original) == recorded:
            return None
    except OSError:
        return None
    return (f"원본 STEP '{operation.get('name') or original.name}'이(가) 이 작업 파일을 저장한 뒤 바뀌었습니다. "
            "저장된 형상(처음 가져온 STEP)을 그대로 쓰고 있습니다. 바뀐 원본을 쓰려면 STEP 가져오기를 다시 하세요.")


def embed_steps(document):
    """Copy of `document` with each stored STEP embedded as base64, so one file carries the project."""
    operations = []
    for operation in document.get("operations", []):
        if isinstance(operation, dict) and isinstance(operation.get("stepId"), str):
            data = cad_model.read_step(operation["stepId"])
            operation = {key: value for key, value in operation.items() if key != "stepId"}
            operation["step"] = b64encode(data).decode("ascii")
        operations.append(operation)
    return {**document, "operations": operations}


def write_project(path, document, expected_sha):
    """Save `document` to `path`; refuses if the file changed since this session last read or wrote it."""
    if path.exists() and expected_sha is not None and file_digest(path) != expected_sha:
        raise Conflict("파일이 이 창 밖에서 바뀌었습니다. 덮어쓰면 그 변경이 사라집니다.")
    data = json.dumps(embed_steps(document), ensure_ascii=False, indent=2).encode("utf-8")
    write_atomic(path, data)
    return sha256(data).hexdigest()


# --- STEP files ------------------------------------------------------------------------------

def import_step(path):
    """Snapshot a STEP file into the project folder; returns the import operation for the document."""
    size = path.stat().st_size
    with path.open("rb") as source:
        stored = cad_model.save_step(source, size)
    operation = {"type": "import", "name": path.name, "stepId": stored["stepId"],
                 "source": {"path": str(path), "sha256": stored["sha256"]}}
    return operation, stored["sha256"]


def write_step(path, data, *, expected_sha=None, backup=False):
    """Write exported STEP bytes to `path`; with `backup` the old file is kept as <name>.bak first."""
    if not data.removeprefix(b"\xef\xbb\xbf").lstrip().startswith(cad_model.STEP_MAGIC):
        raise FileError("내보낼 STEP 데이터가 올바르지 않습니다.")
    if path.exists():
        if expected_sha is not None and file_digest(path) != expected_sha:
            raise Conflict("원본 STEP이 가져온 뒤 바뀌었습니다. 덮어쓰면 그 변경이 사라집니다.")
        if backup:
            copy = path.with_name(path.name + ".bak")
            shutil.copy2(path, copy)
            if copy.stat().st_size != path.stat().st_size:
                copy.unlink(missing_ok=True)
                raise FileError("백업(.bak)을 만들지 못해 덮어쓰지 않았습니다. 디스크 공간을 확인하세요.")
    write_atomic(path, data)
    return sha256(data).hexdigest()
