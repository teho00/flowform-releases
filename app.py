"""Loopback CAD, OpenFOAM flow workspace, and plane-channel benchmark."""

import argparse
import base64
import binascii
import hashlib
import heapq
import csv
import itertools
import json
import math
import os
import queue
import re
import secrets
import select
import shutil
import socket
import subprocess
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Condition, Lock, Thread
from statistics import median
from urllib.parse import parse_qs, urlsplit
from zipfile import ZIP_DEFLATED, ZipFile

import cad_files
import cad_model
import cfd_case
import cfd_mesh  # Limits only; meshing runs cfd_mesh.py in its own process.
import flow_contours
import flow_setup
import mesh_preview
import path_pressure


ROOT = Path(__file__).resolve().parent
THUMB_LOCK = Lock()
SOLVER_SETUP_LOCK = Lock()

THUMB_LIMIT = 64 * 1024
THUMB_TYPES = (("webp", "image/webp"), ("jpg", "image/jpeg"))
EXAMPLE = ROOT / "OpenFOAM14_channel"
GRIDS = (20, 40, 80)
COMMANDS = ("blockMesh", "checkMesh", "foamRun", "foamPostProcess", "python3", "sh")
STAGE_MARKERS = {
    "log.blockMesh": "blockMesh",
    "log.checkMesh": "checkMesh",
    "log.foamRun": "foamRun",
    "log.centres": "postprocess",
}
CASE_LOGS = ("log.make_case", "log.Allrun", *STAGE_MARKERS)
SUMMARY_FIELDS = (
    "tap_dp_Pa", "tap_dp_exact_Pa", "tap_dp_error_percent", "tap_a_x_m", "tap_b_x_m",
    "cells", "centre_section_Ux_profile_relative_L2_percent",
)
PROFILE_FIELDS = ("y_over_H", "Ux_CFD_m_s", "Ux_exact_at_centre_m_s")
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/cad": ("cad.html", "text/html; charset=utf-8"),
    "/workspace.css": ("workspace.css", "text/css; charset=utf-8"),
    "/fonts/PretendardVariable.woff2": ("fonts/PretendardVariable.woff2", "font/woff2"),
    "/fonts/JetBrainsMono-Regular.woff2": ("fonts/JetBrainsMono-Regular.woff2", "font/woff2"),
    "/fonts/JetBrainsMono-Bold.woff2": ("fonts/JetBrainsMono-Bold.woff2", "font/woff2"),
    "/flowform.svg": ("flowform.svg", "image/svg+xml"),
    "/favicon.ico": ("flowform.ico", "image/x-icon"),
    "/cad.css": ("cad.css", "text/css; charset=utf-8"),
    "/cad.js": ("cad.js", "text/javascript; charset=utf-8"),
    "/cad-view.js": ("cad-view.js", "text/javascript; charset=utf-8"),
    "/cad-sketch-tools.js": ("cad-sketch-tools.js", "text/javascript; charset=utf-8"),
    "/cad-sketch-geom.js": ("cad-sketch-geom.js", "text/javascript; charset=utf-8"),
    "/cad-capture.js": ("cad-capture.js", "text/javascript; charset=utf-8"),
    "/ui-format.js": ("ui-format.js", "text/javascript; charset=utf-8"),
    "/flow": ("flow.html", "text/html; charset=utf-8"),
    "/flow.css": ("flow.css", "text/css; charset=utf-8"),
    "/flow.js": ("flow.js", "text/javascript; charset=utf-8"),
    "/flow-compare.js": ("flow-compare.js", "text/javascript; charset=utf-8"),
    "/flow-charts.js": ("flow-charts.js", "text/javascript; charset=utf-8"),
    "/contour-view.js": ("contour-view.js", "text/javascript; charset=utf-8"),
    "/contour-playback.js": ("contour-playback.js", "text/javascript; charset=utf-8"),
    "/contour-webm.js": ("contour-webm.js", "text/javascript; charset=utf-8"),
    "/time-history.js": ("time-history.js", "text/javascript; charset=utf-8"),
    "/publication-export.js": ("publication-export.js", "text/javascript; charset=utf-8"),
    "/run-estimate.js": ("run-estimate.js", "text/javascript; charset=utf-8"),
    "/fluid-properties.js": ("fluid-properties.js", "text/javascript; charset=utf-8"),
    "/app-shell.js": ("app-shell.js", "text/javascript; charset=utf-8"),
    "/activity.js": ("activity.js", "text/javascript; charset=utf-8"),
}
CAD_FILE_ROUTES = ("/api/cad/file/open-project", "/api/cad/file/save-project",
                   "/api/cad/file/import-step", "/api/cad/file/export-step")
CAD_EXPORTS = {"/api/cad/export/part.step": "part", "/api/cad/export/domain.step": "domain"}
CAD_REQUEST_LIMIT = 6 * 1024 * 1024
RUN_ID = re.compile(r"[0-9a-f]{12}")
LOG_LIMIT = 64 * 1024
FLOW_LOGS = {
    "prepare": "log.prepare", "mesh": "log.gmsh", "convert": "log.gmshToFoam",
    "checkMesh": "log.checkMesh", "foamRun": "log.foamRun", "postprocess": "log.postprocess",
    # GDL porous layer (cfd_case.write_gdl), run between convert and checkMesh.
    "gdlZone": "log.topoSet", "gdlPatch": "log.createPatch", "gdlMesh": "log.blockMesh",
    "gdlMerge": "log.mergeMeshes", "gdlCouple": "log.createNonConformalCouples",
    "fields": "log.fieldFunctions",
    # Hex-dominant (snappyHexMesh) meshing in the mesh step (cfd_case.write_snappy).
    "background": "log.blockMeshBackground", "features": "log.surfaceFeatures", "snappy": "log.snappyHexMesh",
    "mergeWalls": "log.mergeWalls",
    # MPI runs (flow_setup.solver_processes): split before and join after foamRun.
    "decompose": "log.decomposePar", "reconstruct": "log.reconstructPar",
}
SNAPPY_STEPS = (
    ("background", ("blockMesh",)), ("features", ("surfaceFeatures",)),
    ("snappy", ("snappyHexMesh", "-overwrite")),
)
MAX_MESH_CELLS = cfd_mesh.SNAPPY_MAX_CELLS  # snappyHexMesh meshes
# foamPostProcess functions for contour quantities (flow_contours.FIELDS).
DERIVED_FUNCTIONS = "(vorticity Q wallShearStress)"
FRAME_FIELDS = ("p", "U")
OPTIONAL_FRAME_FIELDS = ("vorticity", "Q")
GDL_STEPS = (
    ("gdlZone", ("topoSet",)), ("gdlPatch", ("createPatch",)), ("gdlMesh", ("blockMesh", "-region", "gdl")),
    ("gdlMerge", ("mergeMeshes", "-addRegions", "(gdl)")),
    ("gdlCouple", ("createNonConformalCouples", "channelCouple", "gdlCouple")),
)
FLOW_STAGE_TITLES = {
    "mergeWalls": "곡면과 평면 벽 경계 결합 실패",
    "gdlZone": "GDL 접촉 면 선택 실패", "gdlPatch": "GDL 접촉 면 분리 실패", "gdlMesh": "GDL 메쉬 생성 실패",
    "gdlMerge": "GDL 메쉬 결합 실패", "gdlCouple": "유로–GDL 연결 실패", "fields": "컨투어 물리량 계산 실패",
    "background": "메쉬 생성 실패", "features": "메쉬 생성 실패", "snappy": "메쉬 생성 실패",
    "prepare": "케이스 준비 실패", "mesh": "메쉬 생성 실패", "convert": "메쉬 변환 실패",
    "checkMesh": "메쉬 검사 실패", "foamRun": "솔버 실행 중단", "postprocess": "후처리 실패",
    "decompose": "병렬 계산용 메쉬 분할 실패", "reconstruct": "병렬 계산 결과 합치기 실패",
}
# Inlet velocity value in a U file. A decomposed part writes a non-uniform list,
# empty where the part has no inlet faces (app.FlowRuns.live_solve).
INLET_VALUE = re.compile(r"(\binlet\s*\{[^{}]*?\bvalue\s+)(?:uniform\s*\([^()]*\)"
                         r"|nonuniform\s+List<vector>\s*\d*\s*\((?:[^()]|\([^()]*\))*\))")
LOG_NUMBER = r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
COURANT_MAX = re.compile(rf"^Courant Number[^\n]*\bmax:\s*({LOG_NUMBER})", re.MULTILINE)
SOLVER_TIME = re.compile(rf"^Time\s*=\s*({LOG_NUMBER})", re.MULTILINE)
STEP_TIMING = re.compile(rf"{COURANT_MAX.pattern}|{SOLVER_TIME.pattern}", re.MULTILINE)
SOLVER_CLOCK = re.compile(r"ClockTime = (\d+(?:\.\d+)?) s")
MORPH_ITER = re.compile(r"^\s*Morph iteration\s+(\d+)")
LAYER_ITER = re.compile(r"^\s*Layer addition iteration\s+(\d+)")
# Larger solver logs are skipped when learning this PC's solver speed.
SPEED_LOG_LIMIT = 256 * 1024 * 1024
STEADY_TIME = re.compile(r"^Time\s*=\s*(\d+)\s*s?\s*$")
COMPARE_LIMIT = 20  # Runs in one design comparison table (flow.js compareLimit).


def mesh_stage_progress(stage, line="", current=0, snappy=False, has_layers=True):
    """Estimate monotonic 0..99% progress for the meshing stage from subprocess log lines."""
    pct = max(0, int(current or 0))
    text = line.strip() if line else ""
    if snappy:
        starts = {"mesh": 2, "background": 15, "features": 20, "snappy": 24, "mergeWalls": 96}
        pct = max(pct, starts.get(stage, 0))
        if stage == "mesh":
            if "Meshing 1D" in text:
                pct = max(pct, 4)
            elif "Meshing 2D" in text:
                pct = max(pct, 6)
            elif "Writing 'domain.stl'" in text:
                pct = max(pct, 10)
            elif "Meshing 3D" in text:
                pct = max(pct, 12)
        elif stage == "snappy":
            if text.startswith("Refinement phase"):
                pct = max(pct, 28)
            elif text.startswith("Surface refinement iteration"):
                pct = max(pct, 34)
            elif text.startswith("Shell refinement iteration"):
                pct = max(pct, 40)
            elif text.startswith("Removing mesh beyond surface intersections"):
                pct = max(pct, 48)
            elif text.startswith("Morphing phase"):
                pct = max(pct, 54 if has_layers else 60)
            elif (match := MORPH_ITER.match(text)):
                step = min(int(match.group(1)), 9)
                pct = max(pct, (56 + step * 2) if has_layers else (62 + step * 3))
            elif text.startswith("Shrinking and layer addition phase"):
                pct = max(pct, 78)
            elif (match := LAYER_ITER.match(text)):
                step = min(int(match.group(1)), 4)
                pct = max(pct, 82 + step * 2)
            elif text.startswith("Finished meshing"):
                pct = max(pct, 94)
    elif stage == "mesh":
        pct = max(pct, 5)
        if "Meshing 1D" in text:
            pct = max(pct, 15)
        elif "Done meshing 1D" in text:
            pct = max(pct, 25)
        elif "Meshing 2D" in text:
            pct = max(pct, 30)
        elif "Done meshing 2D" in text:
            pct = max(pct, 50)
        elif "Meshing 3D" in text:
            pct = max(pct, 55)
        elif "Done meshing 3D" in text:
            pct = max(pct, 80)
        elif "Optimizing mesh" in text:
            pct = max(pct, 85)
        elif "Writing '" in text:
            pct = max(pct, 95)
    return min(99, pct)


def speed_mode(setup):
    """Solver speed key: 'steady', 'transient', or with ':kOmegaSST' (run-estimate.js speedMode)."""
    model = flow_setup.flow_model(setup)
    return setup["mode"] if model == "laminar" else f"{setup['mode']}:{model}"


def speed_backend(run):
    """Solver speed device key: 'cpu', 'gpu-pressure', or 'cpu-mpi6' for 6 MPI processes
    (run-estimate.js speedBackend). Runs before MPI have no process count: one process."""
    backend = run["setup"].get("compute_backend") or "cpu"
    processes = (run.get("solver_settings") or {}).get("processes") or 1
    return f"{backend}-mpi{processes}" if processes > 1 else backend


PRESSURE_FAILURE = re.compile(r"^GPU pressure residual .* failed convergence for p\s*$", re.MULTILINE)
FLOW_DOWNLOADS = {
    "domain.msh": ("case/domain.msh", "application/octet-stream"),
    "case.zip": ("case.zip", "application/zip"),
    "orthogonal-quality.csv": ("case/orthogonal-quality.csv", "text/csv; charset=utf-8"),
    "profile.csv": ("case/analysis/profile.csv", "text/csv; charset=utf-8"),
}
PORTABLE_CASE_README = '''OpenFOAM Foundation v14

source /opt/openfoam14/etc/bashrc
gmshToFoam domain.msh
python3 cfd_case.py wall-type .
checkMesh
foamRun > log.foamRun 2>&1
foamPostProcess -latestTime -func writeCellCentres
python3 cfd_case.py analyse .

Check that checkMesh reports Mesh OK before starting foamRun.
The results are written to analysis/summary.json and analysis/profile.csv.
'''


def flow_failure(run, log):
    stage = run.get("stage")
    title = FLOW_STAGE_TITLES.get(stage, "실행 실패")
    message = run.get("error") or "실행 중 오류가 발생했습니다."
    report = {"title": title, "message": message, "facts": [], "advice": "", "log": None, "excerpt": ""}
    if log is None:
        return report
    try:
        with log.open("rb") as source:
            head = source.read(LOG_LIMIT).decode("utf-8", errors="replace")
            size = source.seek(0, os.SEEK_END)
            source.seek(max(0, size - LOG_LIMIT))
            tail = source.read(LOG_LIMIT).decode("utf-8", errors="replace")
    except OSError:
        return report
    report["log"] = log.name

    fatal = list(re.finditer(r"^\s*-->\s*FOAM FATAL (IO )?ERROR:\s*\n", tail, re.MULTILINE))
    if fatal:
        body = tail[fatal[-1].end():].lstrip()
        report["excerpt"] = body.split("\n\n", 1)[0][:420].strip()
        if fatal[-1][1]:
            report["message"] = "OpenFOAM이 케이스의 입력 파일을 읽는 중 오류를 발견했습니다."
    elif stage == "mesh":
        errors = [line.strip() for line in tail.splitlines() if "메쉬 생성에 실패했습니다." in line]
        if errors:
            report["message"] = errors[-1][:420]
    elif stage == "checkMesh":
        checks = list(re.finditer(r"^\s*Failed (\d+) mesh checks?\.", tail, re.MULTILINE))
        if checks:
            report["message"] = f"OpenFOAM 메쉬 검사에서 {checks[-1][1]}개 항목을 통과하지 못했습니다."

    if stage != "foamRun":
        return report
    pressure = PRESSURE_FAILURE.search(tail)
    if pressure:
        report["message"] = "GPU 압력 솔버가 압력 잔차의 수렴 기준을 충족하지 못했습니다."
        report["excerpt"] = pressure[0].strip()[:420]
    setup = run.get("setup") or {}
    if setup.get("mode") != "transient":
        return report

    numerical_failure = re.search(
        r"Floating point exception[ \t]*(?:\(core dumped\))?[ \t]*\r?$"
        r"|sigFpe::sigHandler|(?:Initial|Final) residual = [+-]?(?:nan|inf)\b",
        tail, re.IGNORECASE | re.MULTILINE,
    )
    if numerical_failure:
        report["title"] = "비정상 해석 수치 오류"
        report["message"] = "솔버 로그에서 부동소수점 오류 또는 유효하지 않은 잔차가 확인되었습니다."
        report["advice"] = "실패 시각의 입구 유량과 단위를 확인하고, 최대 시간 간격을 줄여 다시 실행하세요."

    def finite(value):
        if isinstance(value, (int, float)) and math.isfinite(value):
            return value
        return None

    end, steps, interval = map(finite, (setup.get("end_time_s"), setup.get("step_count"), setup.get("time_step_s")))
    if end is not None and steps and interval is not None:
        report["facts"].append(f"시간 설정 · 총 {end:g} s / {steps:,g}스텝 / 고정 Δt {interval:g} s")
    elif interval is not None:
        report["facts"].append(f"설정 최대 시간 간격 Δt · {interval:g} s")
    speed = finite(setup.get("inlet_speed_m_s"))
    area = finite((setup.get("inlet") or {}).get("area_mm2"))
    rate = finite(run.get("applied_ml_min"))
    if area and area > 0 and rate is not None:
        speed = rate / (60 * area)
    elif area and area > 0 and speed is not None:
        rate = 60 * area * speed
    if speed is not None and rate is not None:
        report["facts"].append(f"입구 조건 · {rate:,.6g} mL/min (평균 {speed:,.6g} m/s)")
    times = SOLVER_TIME.findall(tail)
    if times:
        failed_time = float(times[-1])
        step = round(failed_time / interval) if steps and interval else len(times) if size <= LOG_LIMIT else None
        step_text = f"{step:,}스텝 / " if step else ""
        report["facts"].append(f"중단 지점 · {step_text}{failed_time:,.6g} s")
    initial = COURANT_MAX.search(head)
    courant = None
    recent = []
    for match in STEP_TIMING.finditer(tail):
        if match[1] is not None:
            courant = finite(float(match[1]))
        elif courant is not None:
            recent.append(courant)
            courant = None
    if initial and recent and (first := finite(float(initial[1]))) is not None:
        last = recent[-1]
        values = recent[-4:]
        labels = [f"{value:,.0f}" if value >= 1_000 else f"{value:,.4g}" for value in values]
        if len(recent) > len(values) or (size > LOG_LIMIT and values[0] != first):
            first_label = f"{first:,.0f}" if first >= 1_000 else f"{first:,.4g}"
            labels[:0] = [first_label, "…"]
        report["facts"].append("스텝 직전 최대 Courant 수 · " + " → ".join(labels))
        if (pressure or numerical_failure) and last >= max(10, 5 * first):
            report["title"] = "비정상 해석 수치 발산"
            report["message"] = ("현재 유량과 메쉬에 비해 고정 시간 간격이 커서 Courant 수가 급등했고, 계산이 불안정해졌습니다."
                                 if steps else "Courant 수가 급등하면서 계산이 불안정해졌습니다.")
            mesh_size = finite(setup.get("mesh_mm"))
            if mesh_size is not None:
                report["facts"].append(f"목표 메쉬 크기 · {mesh_size:g} mm")
            try:
                initial_velocity = cfd_case.foam_text(log.parent / "0" / "U")
            except OSError:
                initial_velocity = ""
            if re.search(r"\binternalField\s+uniform\s+\(0\s+0\s+0\)\s*;", initial_velocity):
                report["facts"].append("초기 유동 · 정지 상태에서 입구 유속 적용")
            if steps and interval and speed is not None:
                distance = speed * interval * 1_000
                report["facts"].append(f"입구 유속 × Δt · 한 스텝에 약 {distance:,.3g} mm")
            report["advice"] = ("입구 유량과 단위를 확인한 뒤 Adaptive (자동 시간 간격)로 다시 실행하세요. 고정 모드에서는 스텝 수를 늘려 Δt를 줄이세요."
                                if steps else "입구 유량과 단위를 확인하고, 기준 스텝 수를 늘려 최대 Δt를 줄여 다시 실행하세요.")
    return report


def solver_log_stats(path):
    """Return (time steps, wall-clock seconds) from a foamRun log.

    A transient run may restart foamRun several times; each process starts
    its ClockTime at zero, so the last value of each process is summed.
    """
    steps, total, last = 0, 0.0, 0.0
    with path.open(encoding="utf-8", errors="replace") as log:
        for line in log:
            if not line.startswith("ExecutionTime"):
                continue
            steps += 1
            clock = SOLVER_CLOCK.search(line)
            if clock:
                value = float(clock[1])
                if value < last:
                    total += last
                last = value
    return steps, total + last


def fit_solver_speed(points):
    """Fit seconds per step = intercept + per_cell * cells from (cells, s/step, weight)."""
    if not points:
        return None
    if len(points) >= 4:
        rates = sorted(y / x for x, y, _ in points if x > 0 and y > 0)
        if rates:
            median_rate = rates[len(rates) // 2]
            filtered = [p for p in points if p[0] > 0 and median_rate / 3 <= p[1] / p[0] <= median_rate * 3]
            if len(filtered) >= 2:
                points = filtered
    cells = [point[0] for point in points]
    weights = [point[2] for point in points]
    total = sum(weights)
    if max(cells) >= 3 * min(cells):
        mean_x = sum(w * x for x, _, w in points) / total
        mean_y = sum(w * y for _, y, w in points) / total
        spread = sum(w * (x - mean_x) ** 2 for x, _, w in points)
        slope = sum(w * (x - mean_x) * (y - mean_y) for x, y, w in points) / spread
        if slope > 0:
            return {"intercept_s": max(0.0, mean_y - slope * mean_x), "per_cell_s": slope,
                    "runs": len(points), "max_cells": max(cells)}
    return {"intercept_s": 0.0, "per_cell_s": sum(w * y for _, y, w in points) / sum(w * x for x, _, w in points),
            "runs": len(points), "max_cells": max(cells)}


def folder_bytes(folder):
    total = 0
    for root, _, files in os.walk(folder):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


def spare_time_folders(case):
    """Solved time folders a finished case no longer reads.

    Results and contours read only the latest time and live/ frames
    (flow_contours.load, cfd_case.read_results); 0/ holds the initial and
    boundary conditions kept in case.zip.
    """
    try:
        latest = cfd_case.latest_time(case)
    except (OSError, ValueError):
        return []
    spare = []
    for folder in case.iterdir():
        try:
            value = float(folder.name)
        except ValueError:
            continue
        if folder.is_dir() and value > 0 and folder.name != latest.name:
            spare.append(folder)
    return spare


def compact_case(case):
    """Remove the time folders a finished case no longer reads; returns the bytes freed."""
    freed = 0
    for folder in spare_time_folders(case):
        size = folder_bytes(folder)
        shutil.rmtree(folder, ignore_errors=True)
        if not folder.exists():
            freed += size
    return freed


def run_wall_seconds(run):
    """Seconds from leaving the queue to finishing, or None."""
    try:
        start = datetime.fromisoformat(run["started_at"])
        end = datetime.fromisoformat(run["finished_at"])
    except (KeyError, TypeError, ValueError):
        return None
    seconds = (end - start).total_seconds()
    return seconds if seconds > 0 else None


def overhead_key(run, mesh_method):
    """Which waiting-time fit a run belongs to; the same keys as run-estimate.js overheadKey.

    A run started from a saved mesh skips meshing. snappyHexMesh runs mesh in
    OpenFOAM and take much longer than Gmsh meshes of the same cell count.
    """
    if run.get("source_mesh_id"):
        return "reuse"
    if mesh_method == flow_setup.SNAPPY_METHOD:
        return "snappy"
    return "gmsh" if mesh_method else None


def fit_overhead(points):
    """Least-squares line through (cells, seconds); a median when the cell range is narrow.

    Waiting outside the solver has a fixed part (WSL start-up, Gmsh/OpenFOAM
    launches) and a part that grows with the mesh, so the median keeps one
    unusual run from pulling the estimate.
    """
    cells = [p[0] for p in points]
    if len(points) >= 3 and max(cells) >= 3 * min(cells):
        mean_x = sum(cells) / len(points)
        mean_y = sum(p[1] for p in points) / len(points)
        slope = (sum((x - mean_x) * (y - mean_y) for x, y, _ in points)
                 / sum((x - mean_x) ** 2 for x in cells))
        if slope > 0 and mean_y - slope * mean_x > 0:
            return {"intercept_s": mean_y - slope * mean_x, "per_cell_s": slope, "runs": len(points),
                    "max_cells": max(cells)}
    values = sorted(p[1] for p in points)
    return {"intercept_s": values[len(values) // 2], "per_cell_s": 0.0, "runs": len(points),
            "max_cells": max(p[0] for p in points)}


# Points per time history plot; each bucket keeps its lowest and highest value so
# an oscillation keeps its envelope when thinned.
HISTORY_PLOT_POINTS = 2000


def stored_aerodynamics(case):
    try:
        summary = json.loads((case / "analysis" / "summary.json").read_text(encoding="utf-8"))
        return summary.get("aerodynamics") or {}
    except (OSError, ValueError):
        return {}


def history_signal(history, key):
    """Values of one signal of cfd_case.transient_history: pressure_drop_pa,
    ml_min, drag_n, lift_n or probe<N>.<p_pa|ux|uy|uz|speed>; None when there is no such signal."""
    if key in ("pressure_drop_pa", "ml_min", "drag_n", "lift_n"):
        return history.get(key)
    match = re.fullmatch(r"probe(\d)\.(p_pa|ux|uy|uz|speed)", key)
    if not match or int(match[1]) >= len(history["probes"]):
        return None
    probe = history["probes"][int(match[1])]
    if match[2] != "speed":
        return probe[match[2]]
    return [None if None in parts else math.sqrt(sum(v * v for v in parts))
            for parts in zip(probe["ux"], probe["uy"], probe["uz"])]


def thin_indices(values, limit):
    """Indices to plot: all of them, or per bucket the first lowest and highest
    finite value in time order."""
    count = len(values)
    if count <= limit:
        return list(range(count))
    size = math.ceil(count / (limit // 2))
    kept = []
    for first in range(0, count, size):
        bucket = [i for i in range(first, min(first + size, count))
                  if values[i] is not None and math.isfinite(values[i])]
        if bucket:
            kept += sorted({min(bucket, key=values.__getitem__), max(bucket, key=values.__getitem__)})
    return kept


def plain(value):
    """JSON number or null (NaN is not JSON)."""
    return value if value is not None and math.isfinite(value) else None



def solver_setup_script():
    if os.name != "nt" or os.environ.get("FLOWFORM_INSTALLED") != "1":
        return None
    for name in ("setup-integrated.ps1", "setup-openfoam.ps1"):
        script = ROOT / name
        if script.is_file():
            return script
    return None


def solver_setup_status(script):
    profile = os.environ.get("FLOWFORM_PROFILE_DIR")
    state = {}
    if profile:
        try:
            state = json.loads((Path(profile) / "openfoam-integrated.json").read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            pass
    restart_needed = isinstance(state, dict) and state.get("distribution") == "FlowForm-OpenFOAM14" and (
        os.environ.get("FLOWFORM_WSL_DISTRO") != state["distribution"]
        or (state.get("gpu") is True and os.environ.get("FLOWFORM_WSL_GPU_DISABLED") == "1")
    )
    return {"gpu": (script.parent / "install-gpu-online.sh").is_file(), "restart_needed": restart_needed}

def environment(demo):
    version = os.environ.get("WM_PROJECT_VERSION") or None
    commands = {name: shutil.which(name) for name in COMMANDS}
    problems = []
    if version != "14":
        problems.append("WSL Ubuntu에서 Foundation v14를 불러오세요. source /opt/openfoam14/etc/bashrc")
    for name, path in commands.items():
        if not path:
            problems.append(f"PATH에서 {name} 명령을 찾을 수 없습니다.")
    return {"version": version, "commands": commands, "ready": not problems, "problems": problems, "demo": demo}


def read_results(case, ny):
    analysis = case / "analysis"
    summary = json.loads((analysis / "summary.json").read_text(encoding="utf-8"))
    values = [summary[key] for key in SUMMARY_FIELDS]
    imbalance = summary["boundary_flux_imbalance_percent"]
    if imbalance is not None:
        values.append(imbalance)
    if any(type(value) not in (int, float) or not math.isfinite(value) for value in values):
        raise ValueError("summary.json에 유효하지 않은 수치가 있습니다.")
    if summary["cells"] != 10 * ny * ny:
        raise ValueError("summary.json의 셀 수가 선택한 메쉬와 다릅니다.")

    with (analysis / "profile.csv").open(encoding="utf-8", newline="") as source:
        rows = csv.DictReader(source)
        profile = [{key: float(row[key]) for key in PROFILE_FIELDS} for row in rows]
    if len(profile) != ny or any(
        not all(math.isfinite(value) for value in point.values()) or not 0 <= point["y_over_H"] <= 1
        for point in profile
    ):
        raise ValueError("profile.csv의 표본이 선택한 메쉬와 맞지 않습니다.")
    return summary, sorted(profile, key=lambda point: point["y_over_H"])


class Runs:
    def __init__(self, directory, demo):
        self.directory = directory.resolve()
        self.directory.mkdir(parents=True, exist_ok=True)
        self.demo = demo
        self.lock = Lock()
        self.ui_state_lock = Lock()
        self.ui_state = {}
        self.ui_command_seq = 0
        self.ui_commands = []
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="openfoam")
        for run in self.list():
            if run["status"] == "queued" and isinstance(self, FlowRuns):
                continue
            if run["status"] in ("queued", "running"):
                self.update(run, status="failed", error="서버가 중단되어 실행 상태를 확인할 수 없습니다.")

    def list(self):
        runs = []
        for entry in self.directory.iterdir():
            run = self.get(entry.name)
            if run is not None:
                runs.append(run)
        return sorted(runs, key=lambda run: run["created_at"], reverse=True)

    def get(self, run_id):
        if not RUN_ID.fullmatch(run_id):
            return None
        record = self.directory / run_id / "run.json"
        with self.lock:
            try:
                return json.loads(record.read_text(encoding="utf-8"))
            except FileNotFoundError:
                return None

    def update(self, run, **changes):
        run.update(changes)
        record = self.directory / run["id"] / "run.json"
        temporary = record.with_suffix(".tmp")
        with self.lock:
            temporary.write_text(json.dumps(run, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            temporary.replace(record)

    def start(self, ny):
        run_id = uuid.uuid4().hex[:12]
        (self.directory / run_id).mkdir()
        run = {
            "id": run_id, "ny": ny, "created_at": datetime.now(timezone.utc).isoformat(),
            "status": "queued", "stage": "prepare", "demo": self.demo, "error": None,
        }
        self.update(run)
        self.pool.submit(self.execute, run.copy())
        return run

    def log_path(self, run, filename):
        base = self.directory / run["id"]
        return (base / "case" if filename in STAGE_MARKERS else base) / filename

    def detail(self, run):
        run = dict(run, summary=None, profile=None)
        run["logs"] = [name for name in CASE_LOGS if self.log_path(run, name).is_file()]
        if run["status"] == "complete":
            try:
                run["summary"], run["profile"] = read_results(self.directory / run["id"] / "case", run["ny"])
            except (OSError, ValueError, KeyError, TypeError) as error:
                run["result_error"] = f"저장된 결과를 읽을 수 없습니다. {error}"
        return run

    def capture(self, command, directory, log, run=None, on_line=None):
        env = dict(os.environ, PYTHONIOENCODING="utf-8")
        with log.open("a", encoding="utf-8", buffering=1) as output:
            with subprocess.Popen(
                command, cwd=directory, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace",
            ) as process:
                for line in process.stdout:
                    output.write(line)
                    if on_line is not None:
                        on_line(line)
                    if run is not None and line.startswith("Running "):
                        marker = line.strip().partition("; see ")[2]
                        if marker in STAGE_MARKERS:
                            self.update(run, stage=STAGE_MARKERS[marker])
                return process.wait()

    def execute(self, run):
        directory = self.directory / run["id"]
        case = directory / "case"
        self.update(run, status="running")
        try:
            code = self.capture(
                [sys.executable, "-u", str(EXAMPLE / "make_case.py"), str(case), "--ny", str(run["ny"])],
                directory, directory / "log.make_case",
            )
            if code != 0:
                raise RuntimeError(f"케이스 생성기가 종료 코드 {code}를 반환했습니다.")

            if run["demo"]:
                self.update(run, stage="postprocess")
                code = self.capture(
                    [sys.executable, "-u", str(ROOT / "demo_fields.py"), str(case)],
                    case, directory / "log.Allrun",
                )
            else:
                self.update(run, stage="environment")
                setup = environment(demo=False)
                if not setup["ready"]:
                    (directory / "log.Allrun").write_text("\n".join(setup["problems"]) + "\n", encoding="utf-8")
                    raise RuntimeError("OpenFOAM 실행 환경을 확인하세요. " + setup["problems"][0])
                code = self.capture([setup["commands"]["sh"], "./Allrun"], case, directory / "log.Allrun", run)

            if code != 0:
                raise RuntimeError(f"실행 프로세스가 종료 코드 {code}를 반환했습니다.")
            self.update(run, stage="postprocess")
            try:
                read_results(case, run["ny"])
            except (OSError, ValueError, KeyError, TypeError) as error:
                raise RuntimeError(f"결과 파일을 확인할 수 없습니다. {error}") from error
            self.update(run, status="complete")
        except (OSError, RuntimeError) as error:
            self.update(run, status="failed", error=str(error))


class RunStopped(Exception):
    pass


class FlowRuns(Runs):
    def thumbnail(self, run):
        folder = self.directory / run["id"]
        # If a replacement was interrupted before old-format cleanup, use the
        # newest complete file. Old SVG caches aren't consulted.
        thumbs = []
        if run["status"] == "complete":
            for extension, mime in THUMB_TYPES:
                path = folder / ("thumbnail." + extension)
                try:
                    thumbs.append((path.stat().st_mtime_ns, path, mime))
                except FileNotFoundError:
                    continue
        return max(thumbs, default=None)

    def thumbnail_version(self, run):
        thumbnail = self.thumbnail(run)
        return str(thumbnail[0]) if thumbnail else None

    def list(self, archived=False):
        return [run for run in super().list() if bool(run.get("archived")) == archived]

    def set_archived(self, run, archived):
        if run["status"] in ("running", "queued"):
            raise ValueError("진행 중인 실행은 완료 또는 중지 후 삭제할 수 있습니다.")
        marker = self.directory / run["id"] / "archived"
        if archived:
            marker.touch()
        else:
            marker.unlink(missing_ok=True)

    def purge(self, run):
        """Permanently remove a deleted (archived) run's folder."""
        if not run.get("archived") or run["status"] in ("running", "queued"):
            raise ValueError("삭제된 기록 보기에서 진행 중이 아닌 실행만 영구 삭제할 수 있습니다.")
        folder = self.directory / run["id"]
        size = folder_bytes(folder)
        shutil.rmtree(folder, ignore_errors=True)
        if folder.exists():
            raise OSError("일부 파일을 지우지 못했습니다. WSL에서 만든 파일이면 앱을 다시 열고 시도하세요.")
        self.speed_cache.pop(run["id"], None)
        self.brief_cache.pop(run["id"], None)
        self.distribution_cache.pop(run["id"], None)
        return size

    BRIEF_KEYS = ("stop_reason", "iterations", "pressure_drop_pa", "max_speed_m_s", "flow_ml_min", "mean_speed_m_s", "re", "regime",
                  "converged", "steady_early_converged", "pressure_drop_band_percent", "cells", "mesh_method", "volume_mm3",
                  "inlet_sides_mm", "result_time_s", "gdl_inflow_percent", "current_solver")

    def brief(self, run):
        """What a history card shows of a finished run: shape, mesh and headline results.

        Finished results do not change, so each run is read once
        (the same fields as the design comparison row).
        """
        if run["status"] != "complete" or run.get("result_source") == "sample":
            return None
        if run["id"] in self.brief_cache:
            return self.brief_cache[run["id"]]
        brief = None
        if run.get("mesh_only"):
            try:
                mesh = json.loads((self.directory / run["id"] / "case" / "mesh.json").read_text(encoding="utf-8"))
                brief = {"cells": mesh.get("cells"), "mesh_method": mesh.get("method"),
                         "volume_mm3": mesh.get("volume_mm3")}
            except (OSError, ValueError, TypeError):
                pass
        else:
            row = self.design_comparison([run["id"]], include_distribution=False)[0]
            if "error" not in row:
                brief = {key: row.get(key) for key in self.BRIEF_KEYS}
        self.brief_cache[run["id"]] = brief
        return brief

    def storage(self):
        """Disk use of the run history and what compaction would free."""
        total = archived = reclaimable = 0
        for run in Runs.list(self):
            folder = self.directory / run["id"]
            size = folder_bytes(folder)
            total += size
            if (folder / "archived").is_file():
                archived += size
            if run["status"] == "complete":
                reclaimable += sum(folder_bytes(path) for path in spare_time_folders(folder / "case"))
        return {"total_bytes": total, "archived_bytes": archived, "reclaimable_bytes": reclaimable,
                "runs": len(Runs.list(self))}

    def compact_all(self):
        """Compact every finished run; returns the bytes freed."""
        freed = 0
        for run in Runs.list(self):
            if run["status"] == "complete":
                freed += compact_case(self.directory / run["id"] / "case")
        return freed

    def get(self, run_id):
        run = super().get(run_id)
        if run is not None:
            folder = self.directory / run_id
            run["archived"] = (folder / "archived").is_file()
            run["star"] = (folder / "star").exists()
            run["keep"] = (folder / "keep").exists()
            try:
                run["note"] = (folder / "note.txt").read_text(encoding="utf8")
            except FileNotFoundError:
                run["note"] = ""
            label = folder / "label.txt"
            if label.is_file():
                run["label"] = label.read_text(encoding="utf-8")
            run["stop_requested"] = (folder / "stop.request").exists()
            run["finish_requested"] = (folder / "finish.request").exists()
        return run

    def check_stop(self, run):
        if (self.directory / run["id"] / "stop.request").exists():
            raise RunStopped()

    def request_stop(self, run):
        folder = self.directory / run["id"]
        (folder / "stop.request").touch()
        if run["status"] == "queued":
            if run["id"] in self.pending:
                self.pending.remove(run["id"])
            self.update(run, status="stopped")
        if run["stage"] == "foamRun" and run["status"] == "running":
            (folder / "case/flowformStop").touch()

    def request_finish(self, run):
        if (run["status"] != "running" or run["stage"] != "foamRun"
                or run["mesh_only"] or run["setup"]["mode"] not in ("transient", "steady") or run["stop_requested"]):
            return False
        if run["finish_requested"]:
            return True
        folder = self.directory / run["id"]
        try:
            with (folder / "case/log.foamRun").open("rb") as stream:
                size = stream.seek(0, os.SEEK_END)
                stream.seek(max(0, size - LOG_LIMIT))
                has_step = re.search(rb"^ExecutionTime\s*=", stream.read(LOG_LIMIT), re.MULTILINE)
        except FileNotFoundError:
            has_step = False
        if not (has_step or run.get("frame")):
            return False
        marker = folder / "finish.request"
        marker.touch()
        try:
            (folder / "case/flowformStop").touch()
        except OSError:
            marker.unlink(missing_ok=True)
            raise
        return True

    @staticmethod
    def condition_key(setup):
        keys = ("mode", "fluid", "rho", "mu", "inlet", "outlet", "outlet_pressure_pa", "gdl",
                "slip_faces", "freestream_faces", "moving_ground_faces", "ground_speed_m_s",
                "curvature_refinement", "surface_refinement_target", "refinement_box", "refined_faces", "body_edge_refinement",
                "cad_revision")
        data = [flow_setup.flow_model(setup), flow_setup.convection_scheme(setup),
                setup.get("outlet_mode", "target"), *(setup.get(k) for k in keys)]
        return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()

    @staticmethod
    def geometry_key(case):
        step = (case / "domain.step").read_bytes()
        _, marker, entities = step.partition(b"DATA;")
        entities = re.sub(rb"'Open CASCADE STEP translator [0-9.]+ [0-9]+'", b"'OCCT'", entities)
        return hashlib.sha256(entities if marker else step).hexdigest()

    def mesh_check(self, source):
        """Verdict on an external-flow mesh, with the saved meshes of the same shape and layer settings."""
        def key(setup):
            names = ("inlet", "outlet", "slip_faces", "freestream_faces", "moving_ground_faces", "curvature_refinement",
                     "surface_refinement_target", "refinement_box", "refined_faces", "body_edge_refinement",
                     "boundary_layers", "layer_thickness_mm")
            return [setup.get(name) for name in names]

        folder = self.directory / source["id"] / "case"
        mesh = json.loads((folder / "mesh.json").read_text(encoding="utf-8"))
        family = []
        if mesh.get("coverage"):
            shape = self.geometry_key(folder)
            for run in self.list():
                case = self.directory / run["id"] / "case"
                if run["status"] != "complete" or key(run["setup"]) != key(source["setup"]):
                    continue
                try:
                    other = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
                    if other.get("coverage") and self.geometry_key(case) == shape:
                        family.append({"cells": other["cells"], "average": other["coverage"]["average"]})
                except (OSError, ValueError):
                    continue
        return {"rows": cfd_case.mesh_verdict(mesh, family), "regions": (mesh.get("coverage") or {}).get("regions", [])}

    def mesh_comparison(self, source):
        condition = self.condition_key(source["setup"])
        reference = self.geometry_key(self.directory / source["id"] / "case")
        rows = []
        for run in self.list():
            if (run["status"] != "complete" or run["mesh_only"] or run.get("result_source") == "sample"
                    or run["setup"]["mode"] != "steady"
                    or self.condition_key(run["setup"]) != condition
                    or run["setup"].get("inlet_speed_m_s") != source["setup"].get("inlet_speed_m_s")):
                continue
            case = self.directory / run["id"] / "case"
            if not (case / "domain.step").exists() or self.geometry_key(case) != reference:
                continue
            mesh = json.loads((case / "mesh.json").read_text())
            summary = json.loads((case / "analysis/summary.json").read_text())
            log = case / "log.checkMesh"
            angle = re.search(r"Mesh non-orthogonality Max:\s*([\d.eE+-]+)", log.read_text(errors="replace")) if log.exists() else None
            quality = (mesh.get("orthogonal_quality") or {}).get("min")
            if quality is None and mesh.get("method") in ("gmsh-tetra", "tetra-hxt"):
                try:
                    quality = flow_contours.tetra_orthogonality(case, mesh["cells"])
                except (OSError, ValueError):
                    pass  # Older archives may not contain cell centres.
            rows.append({"id": run["id"], "created_at": run.get("created_at"), "size": run["setup"]["mesh_mm"], "cells": mesh["cells"],
                         "max_angle": float(angle[1]) if angle else None, "group":run["setup"].get("refinement_group"),
                         "divisions":mesh.get("divisions"), "imbalance":summary.get("flux_imbalance_percent"),
                         "method": mesh.get("method", "tetra"), "quality": quality,
                         "pressure": summary["pressure_drop_pa"], "converged": summary.get("steady_converged"),
                         "steady_early_converged": summary.get("steady_early_converged"),
                         "pressure_drop_band_percent": summary.get("pressure_drop_band_percent"),
                         "backend": run["setup"].get("compute_backend") or "cpu",
                         "processes": (run.get("solver_settings") or {}).get("processes") or 1})
        rows.sort(key=lambda row: (row["cells"], row.get("created_at") or ""))
        return {"rows": rows, "convergence": self.refinement_convergence(rows, source)}

    @staticmethod
    def refinement_convergence(rows, source):
        """Grid convergence of the pressure drop for a three-level refinement group.

        The group of the shown run is used when it is complete; otherwise the
        most recently finished complete group with the same conditions.
        """
        groups = {}
        for row in rows:
            if row["group"]:
                groups.setdefault(row["group"], []).append(row)
        own = source["setup"].get("refinement_group")
        complete = {group: members for group, members in groups.items()
                    if len(members) == 3 and len({m.get("method") for m in members}) == 1
                    and len({member["cells"] for member in members}) == 3}
        if not complete:
            return None
        group = own if own in complete else max(
            complete, key=lambda key: max(str(member.get("created_at") or "") for member in complete[key]))
        members = complete[group]
        result = flow_setup.grid_convergence((member["cells"], member["pressure"]) for member in members)
        if result is None:
            return None
        return {**result, "group": group, "ids": [member["id"] for member in sorted(members, key=lambda m: -m["cells"])],
                "all_converged": all(m.get("converged") is True for m in members),
                "converged_count": sum(m.get("converged") is True for m in members),
                "missing_convergence": any(m.get("converged") is None for m in members),
                "own_group": group == own}

    def design_comparison(self, ids, include_distribution=True):
        """One row per chosen run for the design comparison table, in the order given."""
        rows = []
        for run_id in ids:
            run = self.get(run_id)
            if (run is None or run["status"] != "complete" or run["mesh_only"]
                    or run.get("result_source") == "sample"):
                rows.append({"id": run_id, "error": "완료된 유동해석이 아니어서 비교할 수 없습니다."})
                continue
            setup = run["setup"]
            case = self.directory / run_id / "case"
            try:
                summary, _ = cfd_case.read_results(case)
                mesh = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
            except (OSError, ValueError, KeyError, TypeError) as error:
                rows.append({"id": run_id, "error": f"저장된 결과를 읽을 수 없습니다. {error}"})
                continue
            area = (setup.get("inlet") or {}).get("area_mm2")
            phi = summary.get("inlet_phi_m3_s")
            # The flow actually through the inlet at the result time, so a
            # transient run is compared at the rate it ended with.
            if isinstance(phi, (int, float)):
                flow = abs(phi) * 6e7
            elif isinstance(area, (int, float)) and area > 0:
                flow = setup["inlet_speed_m_s"] * area * 60
            else:
                flow = None
            speed = flow / (60 * area) if flow is not None and area else None
            flow_distribution = None
            if include_distribution:
                if run_id in self.distribution_cache:
                    flow_distribution = self.distribution_cache[run_id]
                else:
                    try:
                        flow_distribution = path_pressure.parallel_distribution(case, setup, summary)
                    except (OSError, KeyError, ValueError, TypeError):
                        flow_distribution = None
                    self.distribution_cache[run_id] = flow_distribution
            reynolds = flow_setup.reynolds(dict(setup, mode="steady", inlet_speed_m_s=speed)) if speed else None
            mach = flow_setup.mach(setup, speed_m_s=summary.get("max_speed_m_s"))
            try:
                geometry = self.geometry_key(case)
            except OSError:
                geometry = run_id  # Never connect unidentified geometries.
            rows.append({
                "geometry_key": geometry, "condition_key": self.condition_key(setup),
                "mesh_divisions": [setup.get("width_cells"), setup.get("height_cells")],
                "stop_reason": summary.get("stop_reason") or ("사용자 조기 종료" if run.get("finished_early") else None),
                "iterations": summary.get("time_directory") if setup["mode"] == "steady" else None,
                "id": run_id, "label": run.get("label") or "", "project_name": setup.get("project_name") or "",
                "cad_revision": setup.get("cad_revision"), "created_at": run.get("created_at"),
                "mode": setup["mode"], "flow_model": flow_setup.flow_model(setup),
                "fluid": setup.get("fluid"), "rho": setup["rho"], "mu": setup["mu"],
                "result_time_s": float(summary["time_directory"]) if setup["mode"] == "transient" else None,
                "inlet_area_mm2": area, "hydraulic_diameter_mm": reynolds and reynolds["hydraulic_diameter_mm"],
                # The shape a design study changes: inlet cross-section and fluid volume.
                "inlet_sides_mm": flow_setup.rectangle_sides(setup.get("inlet") or {}),
                "volume_mm3": mesh.get("volume_mm3"),
                "flow_ml_min": flow, "mean_speed_m_s": speed,
                "re": reynolds and reynolds["re"], "regime": reynolds and reynolds["regime"],
                "mesh_method": mesh.get("method"), "mesh_mm": setup["mesh_mm"], "cells": summary["cells"],
                "manifold": (setup.get("serpentine") or {}).get("manifold"),
                "channel_width_mm": (setup.get("serpentine") or {}).get("channel") if (setup.get("serpentine") or {}).get("channel") is not None else (setup.get("serpentine") or {}).get("channel_width_mm"),
                "turn_radius_mm": ((setup.get("serpentine") or {}).get("radius") if (setup.get("serpentine") or {}).get("turn") == "curved" else None) if "turn" in (setup.get("serpentine") or {}) else (setup.get("serpentine") or {}).get("turn_radius_mm"),
                "flow_sweep_group": setup.get("flow_sweep_group"),
                "channel_flow_cv_percent": flow_distribution and flow_distribution["cv_percent"],
                "pressure_drop_pa": summary["pressure_drop_pa"], "max_speed_m_s": summary["max_speed_m_s"],
                "max_mach": mach and mach["mach"],
                "speed_of_sound_m_s": mach and mach["speed_of_sound_m_s"],
                "compressible_warning": bool(mach and mach["compressible"]),
                "flux_imbalance_percent": summary.get("flux_imbalance_percent"),
                "converged": summary.get("steady_converged"),
                "steady_early_converged": summary.get("steady_early_converged"),
                "solver_profile": (run.get("solver_settings") or {}).get("profile"),
                # False only for runs solved with settings that can change the result
                # (before piso-simplec-v1, or v1 with too few non-orthogonal correctors).
                "current_solver": cfd_case.same_solver_settings(run.get("solver_settings")),
                "pressure_drop_band_percent": summary.get("pressure_drop_band_percent"),
                # GDL porous layer: None when the run has none.
                "gdl_thickness_mm": (setup.get("gdl") or {}).get("thickness_mm"),
                "gdl_permeability_in_plane_m2": (setup.get("gdl") or {}).get("permeability_in_plane_m2"),
                "gdl_permeability_through_m2": (setup.get("gdl") or {}).get("permeability_through_m2"),
                "gdl_inflow_percent": summary.get("gdl_inflow_percent"),
            })
        return rows

    def __init__(self, directory, demo):
        super().__init__(directory, demo)
        self.inlets = {}
        self.inlet_lock = Lock()
        self.control_lock = Lock()
        self.speed_cache = {}
        self.brief_cache = {}
        self.distribution_cache = {}
        self.queue_file = self.directory / "queue.json"
        try:
            saved = json.loads(self.queue_file.read_text(encoding="utf8"))
        except (FileNotFoundError, ValueError):
            saved = []
        pending = [r["id"] for r in reversed(self.list()) if r["status"] == "queued"]
        if not isinstance(saved, list):
            saved = []
        self.pending = list(dict.fromkeys([i for i in saved if i in pending] + pending))
        self.paused = bool(self.pending)
        self.dispatching = False

    def save_order(self):
        tmp = self.queue_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.pending), encoding="utf8")
        tmp.replace(self.queue_file)

    def dispatch(self):
        # Called under control_lock. The executor never holds a copy of the waiting list.
        if self.pending and not self.paused and not self.dispatching:
            self.dispatching = True
            self.pool.submit(self.drain)

    def drain(self):
        while True:
            with self.control_lock:
                if self.paused or not self.pending:
                    self.dispatching = False
                    return
                run = self.get(self.pending.pop(0))
                if not run or run["status"] != "queued":
                    continue
                self.update(run, status="running", started_at=datetime.now(timezone.utc).isoformat())
            try:
                self.execute(run)
            except Exception as exc:
                self.update(run, status="failed", error=str(exc), finished_at=datetime.now(timezone.utc).isoformat())

    def manage(self, body):
        action = body.get("action")
        ids = body.get("ids", [])
        if not isinstance(ids, list) or not all(isinstance(i, str) and RUN_ID.fullmatch(i) for i in ids):
            raise ValueError("실행 목록을 확인하세요.")
        with self.control_lock:
            if action == "order" and sorted(ids) == sorted(self.pending):
                self.pending = ids[:]
            elif action == "cancel" and ids and set(ids) <= set(self.pending):
                for i in set(ids):
                    self.request_stop(self.get(i))
            elif action in ("pause", "resume"):
                self.paused = action == "pause"
            elif action in ("note", "star", "keep") and ids:
                records = [self.get(i) for i in ids]
                if not all(records):
                    raise ValueError("기록을 다시 불러오세요.")
                for run in records:
                    folder = self.directory / run["id"]
                    if action == "note":
                        note = body.get("text")
                        if not isinstance(note, str) or len(note) > 2000:
                            raise ValueError("메모는 2,000자까지 입력하세요.")
                        tmp = folder / "note.tmp"
                        tmp.write_text(note, encoding="utf8")
                        tmp.replace(folder / "note.txt")
                    else:
                        marker = folder / action
                        if body.get("value") is True:
                            marker.touch()
                        else:
                            marker.unlink(missing_ok=True)
                return
            else:
                raise ValueError("대기열이 변경되었습니다. 새 목록에서 다시 선택하세요.")
            self.save_order()
            self.dispatch()

    def forecast(self, run, hint):
        setup = run["setup"]
        def key(r):
            s = r["setup"]
            return (r.get("mesh_only"), bool(r.get("source_mesh_id")), s.get("mesh_method"), s.get("mode"),
                    s.get("flow_model", "laminar"), bool(s.get("gdl")), s.get("compute_backend", "cpu"),
                    s.get("curvature_refinement", 0), bool(s.get("refinement_box")), s.get("boundary_layers"))
        samples = []
        for old in self.list():
            if old["status"] != "complete" or old.get("result_source") == "sample" or key(old) != key(run):
                continue
            s = old["setup"]
            if any(s.get(k) != setup.get(k) for k in ("mesh_mm", "cad_revision", "inlet", "outlet",
                    "save_count", "step_count", "end_time_s", "flow_schedule", "width_cells", "height_cells")):
                continue
            seconds = run_wall_seconds(old)
            if seconds and (setup.get("cad_revision") or run.get("source_mesh_id") == old.get("source_mesh_id") and run.get("source_mesh_id")):
                samples.append(seconds)
        if not hint and not samples:
            near = []
            for old in self.list():
                if old["status"] != "complete" or old.get("result_source") == "sample" or key(old) != key(run):
                    continue
                seconds = run_wall_seconds(old)
                size = old["setup"].get("mesh_mm")
                if seconds and size and setup.get("mesh_mm") and old["setup"].get("cad_revision") == setup.get("cad_revision"):
                    near.append(seconds * (size / setup["mesh_mm"]) ** 3)
            if near:
                hint = median(near)
        if len(samples) >= 3:
            # Walk forward in time, never scoring a sample against itself.
            samples.reverse()
            errors = [abs(median(samples[:i]) / samples[i] - 1) for i in range(2, len(samples))]
            error = median(errors)
            run["estimate_error_pct"] = round(error * 100, 1)
            run["estimate_confidence"] = "높음" if len(errors) >= 5 and error <= .15 else "보통" if error <= .35 else "낮음"
        if len(samples) >= 3 or (samples and not hint):
            hint = median(samples)
        if isinstance(hint, (int, float)) and 0 < hint < 31536000:
            run["predicted_s"] = round(hint, 2)
        run["similar_runs"] = len(samples)


    def solver_stats(self, run):
        """Cells, steps and solver seconds of a finished run, or None."""
        if run["id"] in self.speed_cache:
            return self.speed_cache[run["id"]]
        stats = None
        case = self.directory / run["id"] / "case"
        try:
            log = case / "log.foamRun"
            if log.stat().st_size <= SPEED_LOG_LIMIT:
                cells = json.loads((case / "mesh.json").read_text(encoding="utf-8"))["cells"]
                steps, seconds = solver_log_stats(log)
                stats = {"cells": cells, "steps": steps, "seconds": seconds,
                         "backend": speed_backend(run), "mode": speed_mode(run["setup"]),
                         "has_gdl": bool(run["setup"].get("gdl")),
                         "wall_s": run_wall_seconds(run), "overhead_key": overhead_key(run, self.saved_mesh_method(run))}
                summary_path = case / "analysis" / "summary.json"
                if summary_path.is_file():
                    summary = json.loads(summary_path.read_text(encoding="utf-8"))
                    stats["steady_converged"] = summary.get("steady_converged")
                    stats["pressure_drop_band_percent"] = summary.get("pressure_drop_band_percent")
                    stats["pressure_drop_settled_iteration"] = summary.get("pressure_drop_settled_iteration")
        except (OSError, ValueError, KeyError, TypeError):
            pass
        self.speed_cache[run["id"]] = stats
        return stats

    def solver_speed(self, between=lambda: None):
        """Seconds per solver step on this PC by backend and mode, learned from finished runs."""
        points, iterations, fallback_iterations, overhead = {}, {}, {}, {}
        for run in Runs.list(self):
            if run.get("mesh_only") or run["status"] not in ("complete", "stopped") or run.get("result_source") == "sample":
                continue
            between()
            stats = self.solver_stats(run)
            if not stats:
                continue
            # Waiting outside the solver (meshing, conversion, checkMesh, GDL,
            # post-processing) does not depend on the solver settings.
            if run["status"] == "complete" and stats.get("wall_s") and stats.get("overhead_key"):
                outside = stats["wall_s"] - stats["seconds"]
                if outside > 0:
                    overhead.setdefault(stats["overhead_key"], []).append((stats["cells"], outside, 1.0))
            # Older runs used slower solver settings; learn only the current ones.
            if stats["steps"] < 20 or not cfd_case.same_solver_settings(run.get("solver_settings")):
                continue
            if stats["mode"].startswith("steady") and run["status"] == "complete":
                fallback_iterations.setdefault(stats["mode"], []).append(stats["steps"])
                eff = cfd_case.effective_steady_iterations(
                    stats["steps"], stats.get("steady_converged"),
                    stats.get("pressure_drop_band_percent"), stats.get("pressure_drop_settled_iteration"),
                )
                if eff is not None:
                    iterations.setdefault(stats["mode"], []).append(eff)
                    if stats.get("has_gdl") and stats["mode"] == "steady":
                        iterations.setdefault("steady:gdl", []).append(eff)
            # ClockTime has one-second resolution; short runs say little.
            if stats["seconds"] >= 5:
                key = (stats["backend"], stats["mode"])
                points.setdefault(key, []).append((stats["cells"], stats["seconds"] / stats["steps"], stats["seconds"]))
        speed = {}
        for (backend, mode), values in points.items():
            speed.setdefault(backend, {})[mode] = fit_solver_speed(values)
        typical = {mode: sorted(values)[len(values) // 2] for mode, values in fallback_iterations.items()}
        for mode, values in iterations.items():
            typical[mode] = sorted(values)[len(values) // 2]
        # steady_iterations is the laminar median; other models by speed mode key.
        return {"backends": speed, "steady_iterations": typical.get("steady"), "steady_iterations_by_mode": typical,
                # Seconds = intercept + per_cell * cells, by overhead_key (channel_ui/run-estimate.js overheadSeconds).
                "overhead": {key: fit_overhead(values) for key, values in overhead.items()}}

    def live_solve(self, run, case, command, parallel=None):
        """Run a transient case that saves contours and accepts inlet flow changes.

        One foamRun covers evenly spaced save times; OpenFOAM lands on each one
        itself. The solver restarts only at scheduled inlet changes, where the
        save spacing changes, or at the next save time after the inlet flow is
        changed during the run. Restarting loses the GPU pressure cache and
        repeats WSL and CUDA start-up, so restarts are kept to these points.

        With `parallel` ({"env", "parts"}: the folder holding processorN/) the
        case is decomposed: the solver reads and writes the parts, the inlet is
        set in each part, and each save time's contour fields are reconstructed and
        copied into the case in the background while the solver runs.
        """
        parallel_env = parallel and parallel["env"]
        setup = run["setup"]
        same = flow_setup.same_time
        number = cfd_case.foam_number
        mesh = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
        area = mesh["inlet_area_mm2"]
        rate = setup["inlet_speed_m_s"] * area * 60
        # A round inlet meshes smaller than its CAD face; velocities use the patch area (cfd_case.match_inlet_flow).
        patch_area = mesh.get("inlet_patch_area_mm2", area)
        end = float(number(setup["end_time_s"]))
        save_start = setup.get("save_start_s", 0)
        scheduled = {float(number(row["time_s"])): row["ml_min"] for row in setup.get("flow_schedule", [])}
        changes = {t for t in scheduled if t > 0}
        targets = sorted({float(number(time)) for time in flow_setup.contour_times(setup)} | {end} | changes)
        # A flow typed during the run starts at the next save time, so the
        # last save time before the end is the last point it can apply.
        last_change = max((t for t in targets if t < end and not same(t, end)), default=0.0)
        control = case / "system/controlDict"
        template = control.read_text().replace("startFrom startTime;", "startFrom latestTime;")
        # Saved times are copied to live/ and earlier time folders removed below.
        template = template.replace("purgeWrite 2;", "purgeWrite 0;")
        template = re.sub(r"writeControl [^;]+;", "writeControl adjustableRunTime;", template)
        frames = case / "live"
        frames.mkdir()
        poly = case / "constant" / "polyMesh"
        patches = cfd_case.boundary_patches(poly / "boundary")
        owners = cfd_case.labels(poly / "owner")
        finish_marker = case.parent / "finish.request"
        segment_marker = case / "flowformSegment"
        run_id = run["id"]

        def time_folder(instant, root=case):
            for folder in root.iterdir():
                try:
                    value = float(folder.name)
                except ValueError:
                    continue
                if folder.is_dir() and same(value, instant):
                    return folder
            return None

        def save_frame(instant, applied):
            folder = time_folder(instant)
            if folder is None or not all((folder / field).is_file() for field in FRAME_FIELDS):
                return
            snapshot = frames / folder.name
            if snapshot.is_dir():
                return
            with TemporaryDirectory(dir=frames) as temporary:
                pending_snapshot = Path(temporary)
                frame_fields = (*FRAME_FIELDS, *OPTIONAL_FRAME_FIELDS) if setup.get("save_vorticity") else FRAME_FIELDS
                flow_contours.write_frame(folder, pending_snapshot, frame_fields,
                                          mesh["cells"], patches, owners)
                pending_snapshot.replace(snapshot)
            run.setdefault("inlet_history", []).append({"end_time_s": float(folder.name), "ml_min": applied})
            progress = {"frame": folder.name, "frame_ml_min": applied}
            if instant > last_change or same(instant, last_change):
                with self.inlet_lock:
                    self.inlets.pop(run_id, None)
                progress["inlet_open"] = False
            self.update(run, **progress)
            discard_older_times(instant)

        def discard_older_times(instant):
            # The solver restarts from the latest time only.
            for root in (case, *parts):
                for older in root.iterdir():
                    try:
                        value = float(older.name)
                    except ValueError:
                        continue
                    if older.is_dir() and 0 < value < instant and not same(value, instant):
                        shutil.rmtree(older)

        parts = cfd_case.processor_folders(parallel["parts"]) if parallel else []
        if parallel_env and not parts:
            raise ValueError("병렬 계산용으로 나눈 메쉬(processor 폴더)를 찾지 못했습니다.")
        # Parallel save times wait here for reconstructPar; frames are saved in order.
        pending = queue.Queue()
        reconstruct_error = []

        def reconstruct(instant, applied):
            folder = time_folder(instant, parts[0])
            if folder is None:
                return
            name = folder.name
            fields = (*FRAME_FIELDS, *(field for field in OPTIONAL_FRAME_FIELDS if (folder / field).is_file()))
            argv = flow_setup.parallel_command(parallel_env, case, run_id, "collect",
                                               "reconstructPar", "-time", name, "-fields", f"({' '.join(fields)})")
            log = self.log_path(run, FLOW_LOGS["reconstruct"])
            for attempt in range(3):
                # The master prints ExecutionTime once its own part is written; others may lag.
                if all((part / name / field).is_file() for part in parts for field in fields):
                    if self.capture(argv, case, log) == 0:
                        save_frame(instant, applied)
                        return
                time.sleep(0.5 * (attempt + 1))
            raise RuntimeError(f"{name} s 결과를 병렬 계산 조각에서 합치지 못했습니다. log.reconstructPar를 확인하세요.")

        def reconstruct_worker():
            while True:
                item = pending.get()
                try:
                    if item is None:
                        return
                    if not reconstruct_error:
                        reconstruct(*item)
                except (OSError, RuntimeError, ValueError) as error:
                    reconstruct_error.append(error)
                finally:
                    pending.task_done()

        if parallel_env:
            Thread(target=reconstruct_worker, daemon=True).start()

        def keep_frame(instant, applied):
            if instant < save_start and not same(instant, save_start):
                # An earlier inlet checkpoint is only needed by the solver for restart.
                run.setdefault("inlet_history", []).append({"end_time_s": instant, "ml_min": applied})
                discard_older_times(instant)
                return
            if parallel_env:
                pending.put((instant, applied))
            else:
                save_frame(instant, applied)

        def settle_frames():
            """Wait for queued reconstructions; raise the first failure."""
            if parallel_env:
                pending.join()
                if reconstruct_error:
                    raise ValueError(f"저장 시점의 결과를 보관하지 못했습니다. {reconstruct_error[0]}")

        start, at = case / "0", 0.0
        if last_change > 0:
            with self.inlet_lock:
                self.inlets[run_id] = rate
        try:
            while at < end and not same(at, end):
                if at > 0 and finish_marker.exists():
                    break
                planned = next((value for time, value in scheduled.items() if same(time, at)), None)
                with self.inlet_lock:
                    if planned is not None:
                        rate = planned
                    elif run_id in self.inlets:
                        rate = self.inlets[run_id]
                    if run_id in self.inlets:
                        self.inlets[run_id] = rate
                    inlet_open = run_id in self.inlets
                stop, interval, begin = flow_setup.segment_plan(at, targets, changes | {end})
                self.update(run, stage="foamRun", inlet_open=inlet_open, applied_ml_min=rate)
                velocity = " ".join(number(-n * rate / (60 * patch_area)) for n in setup["inlet"]["normal"])
                # A decomposed run reads processorN/<time>/U; case/0/U stays for the portable case.
                paths = [part / start.name / "U" for part in parts] if parts else []
                if not parts or start.name == "0":
                    paths.append(start / "U")
                for path in paths:
                    content, count = INLET_VALUE.subn(lambda m: m[1] + "uniform (" + velocity + ")",
                                                      path.read_text(), count=1)
                    if count != 1:
                        raise ValueError("입구 속도 경계조건을 갱신할 수 없습니다.")
                    path.write_text(content)
                config = re.sub(r"endTime [^;]+;", f"endTime {number(stop)};", template)
                config = re.sub(r"writeInterval [^;]+;", f"writeInterval {number(interval)};", config)
                # beginTime anchors the write times, also after a restart.
                control.write_text(config.replace("stopAt endTime;", f"beginTime {number(begin)};\nstopAt endTime;"))
                segment_marker.unlink(missing_ok=True)
                state = {"time": None, "step_done": False, "signalled": False, "error": None}

                def on_line(line, applied=rate, state=state):
                    if state["error"] is not None:
                        return
                    try:
                        step = SOLVER_TIME.match(line)
                        if step:
                            # OpenFOAM writes function-object fields after ExecutionTime
                            # and before the next Time line. The final step is saved on exit.
                            previous = state["time"]
                            if state["step_done"] and any(same(previous, t) for t in targets):
                                keep_frame(previous, applied)
                            state["time"] = float(step[1])
                            state["step_done"] = False
                            with self.inlet_lock:
                                changed = self.inlets.get(run_id, applied) != applied
                            if changed and not state["signalled"]:
                                segment_marker.touch()
                                state["signalled"] = True
                        elif line.startswith("ExecutionTime") and state["time"] is not None:
                            state["step_done"] = True
                    except (OSError, ValueError) as error:
                        state["error"] = error

                self.run_command(run, case, "foamRun", command, on_line=on_line)
                if state["error"] is not None:
                    raise ValueError(f"저장 시점의 결과를 보관하지 못했습니다. {state['error']}")
                settle_frames()
                start = cfd_case.latest_time(parts[0] if parts else case)
                reached = float(start.name)
                finishing = finish_marker.exists()
                stopped_at_save = (state["signalled"] and reached < stop
                                   and any(same(reached, t) for t in targets))
                if not (finishing or stopped_at_save or same(reached, stop)):
                    raise ValueError("솔버가 요청한 구간 끝에 도달하지 못했습니다.")
                keep_frame(reached, rate)
                settle_frames()
                at = reached
                if finishing:
                    break
        finally:
            if parallel_env:
                pending.put(None)
            with self.inlet_lock:
                self.inlets.pop(run_id, None)
            segment_marker.unlink(missing_ok=True)
            self.update(run, inlet_open=False)

    def start(self, setup, step):
        run_id = uuid.uuid4().hex[:12]
        directory = self.directory / run_id
        directory.mkdir()
        (directory / "domain.step").write_bytes(step)
        return self.queue_run(run_id, setup)

    def saved_mesh_method(self, run):
        metadata = self.directory / run["id"] / "case" / "mesh.json"
        try:
            return json.loads(metadata.read_text(encoding="utf-8"))["method"]
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def has_mesh(self, run):
        """A saved mesh: the Gmsh file, or the snappyHexMesh polyMesh kept by snappy_mesh."""
        case = self.directory / run["id"] / "case"
        return (case / "mesh.json").is_file() and (
            (case / "domain.msh").is_file() or (case / cfd_case.SNAPPY_MESH / "polyMesh" / "faces").is_file())

    def can_reuse(self, run):
        return (run["status"] in ("complete", "failed") and self.has_mesh(run)
                and self.saved_mesh_method(run) in flow_setup.MESH_METHODS)

    def start_from_mesh(self, source, setup, label=None):
        if source.get("setup", {}).get("serpentine") and not setup.get("serpentine"):
            setup = {**setup, "serpentine": dict(source["setup"]["serpentine"])}
        run_id = uuid.uuid4().hex[:12]
        (self.directory / run_id).mkdir()
        extra = {"label": label} if label else {}
        return self.queue_run(run_id, setup, source_mesh_id=source["id"], **extra)

    def queue_run(self, run_id, setup, **fields):
        run = {
            "id": run_id, "setup": setup, "mesh_only": setup["mesh_only"],
            "created_at": datetime.now(timezone.utc).isoformat(),
            "status": "queued", "stage": "prepare", "error": None,
            **fields,
        }
        self.forecast(run, setup.pop("_estimate", None))
        with self.control_lock:
            self.update(run)
            self.pending.append(run_id)
            self.save_order()
            self.dispatch()
        return run

    def log_path(self, run, filename):
        base = self.directory / run["id"]
        return (base if filename == FLOW_LOGS["prepare"] else base / "case") / filename

    def download(self, run, action):
        if action not in FLOW_DOWNLOADS:
            return None
        directory = self.directory / run["id"]
        if action == "domain.msh" and not (directory / "case" / "mesh.json").is_file():
            return None
        if action == "profile.csv" and (run["status"] != "complete" or run["mesh_only"]):
            return None
        relative_path, content_type = FLOW_DOWNLOADS[action]
        path = directory / relative_path
        return (path, content_type) if path.is_file() else None

    def detail(self, run):
        detail = dict(run, summary=None, profile=None, mesh=None, mesh_reusable=self.can_reuse(run))
        detail["logs"] = [name for name in FLOW_LOGS.values() if self.log_path(run, name).is_file()]
        if not run.get("mesh_only"):
            applied = [row.get("ml_min") for row in run.get("inlet_history", [])] + [run.get("applied_ml_min")]
            detail["reynolds"] = flow_setup.reynolds(run["setup"], applied)
            detail["mach"] = flow_setup.mach(run["setup"], rates_ml_min=applied)
            detail["mesh_standard"] = flow_setup.channel_mesh_standard(run["setup"])
            pemfc = run["setup"].get("pemfc")
            area_mm2 = run["setup"].get("inlet", {}).get("area_mm2")
            if pemfc and area_mm2:
                actual_ml_min = run["setup"]["inlet_speed_m_s"] * area_mm2 * 60.0
                stoich = flow_setup.pemfc_stoichiometry(
                    run["setup"].get("fluid"),
                    actual_ml_min,
                    run["setup"].get("temperature_c", 20.0),
                    run["setup"].get("reference_pressure_kpa", flow_setup.STD_PRESSURE_KPA),
                    run["setup"].get("vapor_mole_fraction", 0.0),
                    run["setup"].get("inlet_flow_ref_c"),
                    pemfc["active_area_cm2"],
                    pemfc["current_density_a_cm2"],
                )
                if stoich:
                    detail["pemfc"] = {**pemfc, **stoich}
        if run["status"] == "failed":
            log_name = FLOW_LOGS.get(run.get("stage"))
            log = self.log_path(run, log_name) if log_name in detail["logs"] else None
            detail["failure"] = flow_failure(run, log)
        detail["files"] = {
            key: self.download(run, action) is not None
            for key, action in (("msh", "domain.msh"), ("case", "case.zip"), ("csv", "profile.csv"))
        }
        # "mesh": any saved mesh (Gmsh or snappyHexMesh); "msh": the Gmsh file download.
        detail["files"]["mesh"] = self.has_mesh(run)
        if self.download(run, "orthogonal-quality.csv") is not None:
            detail["files"]["quality"] = True
        case = self.directory / run["id"] / "case"
        try:
            if detail["files"]["mesh"]:
                detail["mesh"] = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
            if run["status"] == "complete" and not run["mesh_only"]:
                detail["summary"], detail["profile"] = cfd_case.read_results(case)
                detail["mach"] = flow_setup.mach(run["setup"], speed_m_s=detail["summary"].get("max_speed_m_s"))
                detail["contours"] = (case / "constant" / "polyMesh" / "faces").is_file()
                detail["contour_fields"] = flow_contours.available_fields(case / detail["summary"]["time_directory"])
            elif run["status"] == "running" and run.get("frame"):
                detail["contour_fields"] = flow_contours.available_fields(case / "live" / run["frame"])
        except (OSError, ValueError, KeyError, TypeError) as error:
            detail["result_error"] = f"저장된 결과를 읽을 수 없습니다. {error}"
        return detail

    def prepare_case(self, run, case):
        setup = run["setup"]
        source_id = run.get("source_mesh_id")
        log = self.log_path(run, FLOW_LOGS["prepare"])
        message = f"실행 {source_id}의 메쉬를 재사용합니다." if source_id else "CAD 유체 체적과 해석 조건을 저장합니다."
        log.write_text(message + "\n", encoding="utf-8")
        cfd_case.prepare(case, setup)
        if source_id:
            source = self.directory / source_id / "case"
            for name in ("domain.step", "domain.msh", "domain.stl", "mesh.json", "orthogonal-quality.csv"):
                if (source / name).is_file():
                    shutil.copyfile(source / name, case / name)
            if (source / cfd_case.SNAPPY_MESH).is_dir():
                shutil.copytree(source / cfd_case.SNAPPY_MESH, case / cfd_case.SNAPPY_MESH, dirs_exist_ok=True)
            mesh_meta = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
            if mesh_meta.get("has_body") and not setup.get("has_body"):
                setup["has_body"] = True
                cfd_case.prepare(case, setup)
        else:
            shutil.move(case.parent / "domain.step", case / "domain.step")
            snappy = setup.get("mesh_method") == flow_setup.SNAPPY_METHOD
            has_layers = bool(setup.get("boundary_layers", 3))
            self.run_command(
                run, case, "mesh", [sys.executable, "-u", str(ROOT / "cfd_mesh.py"), str(case)],
                on_line=self.mesh_progress_updater(run, "mesh", snappy=snappy, has_layers=has_layers),
            )
            if snappy:
                self.snappy_mesh(run, case, setup)
            self.update(run, mesh_progress=100)
        mesh_meta = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
        if mesh_meta.get("has_body") and not setup.get("has_body"):
            setup["has_body"] = True
            cfd_case.prepare(case, setup)
        if source_id and setup.get("init_from_steady"):
            copied = cfd_case.copy_initial_fields(self.directory / source_id / "case", case, setup)
            with log.open("a", encoding="utf-8") as out:
                out.write(f"정상 실행 {source_id}에서 초기장 복사: {', '.join(copied)}\n")
        self.archive_case(case)

    def mesh_progress_updater(self, run, stage, snappy=False, has_layers=True):
        """Return an on_line callback that updates run['mesh_progress'] monotonically."""
        initial = mesh_stage_progress(stage, "", run.get("mesh_progress") or 0, snappy=snappy, has_layers=has_layers)
        if initial != run.get("mesh_progress"):
            self.update(run, mesh_progress=initial)

        def on_line(line):
            current = run.get("mesh_progress") or 0
            updated = mesh_stage_progress(stage, line, current, snappy=snappy, has_layers=has_layers)
            if updated > current:
                self.update(run, mesh_progress=updated)

        return on_line

    def snappy_mesh(self, run, case, setup):
        """Hex-dominant mesh with boundary layers from the named STL (cfd_case.write_snappy)."""
        env = flow_setup.environment(self.demo)
        if not env["solver_ready"]:
            raise RuntimeError("헥스 도미넌트 메쉬는 WSL의 OpenFOAM v14로 만듭니다. " + " ".join(env["solver_problems"]))
        path = case / "mesh.json"
        mesh = json.loads(path.read_text(encoding="utf-8"))
        cfd_case.write_snappy(case, setup, mesh)
        command = flow_setup.solver_command
        has_layers = bool(setup.get("boundary_layers", 3))
        # snappyHexMesh maps any fields in 0/ onto the new mesh; keep the app's own.
        fields, parked = case / "0", case / "0.flowform"
        fields.rename(parked)
        try:
            for stage, argv in SNAPPY_STEPS:
                self.run_command(
                    run, case, stage, command(env, case, *argv),
                    on_line=self.mesh_progress_updater(run, stage, snappy=True, has_layers=has_layers),
                )
            snappy = self.log_path(run, FLOW_LOGS["snappy"]).read_text(encoding="utf-8", errors="replace")
            regions = cfd_case.snappy_layer_regions(case, snappy, mesh["wall_regions"], setup.get("boundary_layers", 3))
            coverage = cfd_case.layer_coverage(case, mesh["wall_regions"], setup.get("boundary_layers", 3), setup)
            if (case / "system" / "mergeWallsDict").is_file():
                self.run_command(
                    run, case, "mergeWalls", command(env, case, "createPatch", "-overwrite", "-dict", "mergeWallsDict"),
                    on_line=self.mesh_progress_updater(run, "mergeWalls", snappy=True, has_layers=has_layers),
                )
            self.run_command(run, case, "checkMesh", command(env, case, "checkMesh"))
        finally:
            if fields.exists():
                shutil.rmtree(fields)
            parked.rename(fields)
        check = self.log_path(run, FLOW_LOGS["checkMesh"]).read_text(encoding="utf-8", errors="replace")
        if not any(line.strip() == "Mesh OK." for line in check.splitlines()):
            raise RuntimeError("snappyHexMesh 메쉬가 checkMesh를 통과하지 못했습니다. 목표 메쉬 길이나 경계층 수를 바꿔 보세요.")
        report = cfd_case.snappy_report(snappy, check)
        report["layer_regions"] = regions
        if coverage:
            report["coverage"] = coverage
        covered = [row["minimum"] for row in regions if row["faces"]]
        if covered and all(value is not None for value in covered) and "layers" in report:
            report["layers"]["minimum"] = min(covered)
        if report.get("cells", 0) > MAX_MESH_CELLS:
            raise ValueError(f"메쉬가 {report['cells']:,}셀로 너무 큽니다. 목표 메쉬 길이(mm)를 키우세요.")
        shutil.copytree(case / "constant" / "polyMesh", case / cfd_case.SNAPPY_MESH / "polyMesh", dirs_exist_ok=True)
        wall_regions = mesh.get("wall_regions", {})
        has_body = (any(m.get("interior") for m in wall_regions.values())
                    and (any(not m.get("interior") for m in wall_regions.values()) or bool(mesh.get("has_moving_ground"))))
        mesh.update(report, cells_estimated=False, boundary_layers=setup.get("boundary_layers"),
                    curvature_refinement=setup.get("curvature_refinement", 0),
                    surface_refinement_target=setup.get("surface_refinement_target", "curved"),
                    refinement_box=setup.get("refinement_box"),
                    has_body=has_body,
                    layer_thickness_mm=setup.get("layer_thickness_mm"), first_layer_mm=flow_setup.first_layer_mm(setup))
        path.write_text(json.dumps(mesh, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    def solve_case(self, run, case, setup):
        method = flow_setup.require_mesh_method(self.saved_mesh_method(run))
        env = flow_setup.environment(self.demo)
        if not env["solver_ready"]:
            raise RuntimeError(" ".join(env["solver_problems"]))
        if setup.get("compute_backend") == "gpu-pressure" and not env.get("gpu_pressure_ready"):
            raise RuntimeError("GPU 압력 솔버를 사용할 수 없습니다. 실행 환경에서 CUDA 압력 가속을 확인하세요.")
        command = flow_setup.solver_command
        if method == flow_setup.SNAPPY_METHOD:
            # Start from the untouched snappyHexMesh mesh (a GDL run merges into constant/polyMesh).
            target = case / "constant" / "polyMesh"
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(case / cfd_case.SNAPPY_MESH / "polyMesh", target)
        else:
            self.run_command(run, case, "convert", command(env, case, "gmshToFoam", "domain.msh"))
        cfd_case.set_wall_type(case)
        if setup.get("gdl"):
            self.add_gdl(run, case, env)
        check_log = self.run_command(run, case, "checkMesh", command(env, case, "checkMesh"))
        mesh_check = check_log.read_text(encoding="utf-8")
        if not any(line.strip() == "Mesh OK." for line in mesh_check.splitlines()):
            raise RuntimeError("checkMesh가 메쉬를 통과시키지 못했습니다. log.checkMesh를 확인하세요.")
        tetrahedra = re.search(r"^\s*tetrahedra:\s*(\d+)\s*$", mesh_check, re.MULTILINE)
        if method in flow_setup.HEX_MESH_METHODS and tetrahedra and int(tetrahedra[1]) > 0:
            raise ValueError("선택한 헥스 메쉬에 사면체 셀이 포함되어 있습니다.")
        tuned = cfd_case.set_non_orthogonal_correctors(case, mesh_check)
        mesh_info = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
        patch_area = cfd_case.match_inlet_flow(case, setup)
        if patch_area is not None:
            # Transient segments read this to turn mL/min into the patch velocity.
            mesh_info["inlet_patch_area_mm2"] = patch_area
            cfd_case.write_json(case / "mesh.json", mesh_info)
        cells = mesh_info["cells"]
        bounds = mesh_info.get("bounds_mm")
        outside = flow_setup.probes_outside(setup.get("probe_points_mm") or [], bounds) if bounds else []
        if outside:
            low, high = bounds[:3], bounds[3:]
            raise ValueError(f"관찰 점 {', '.join(map(str, outside))}이(가) 메쉬 범위 밖입니다. "
                             "x, y, z를 " + ", ".join(f"{a:.3g}~{b:.3g}" for a, b in zip(low, high)) + " mm 안으로 입력하세요.")
        processes =flow_setup.solver_processes(setup, cells, env.get("solver_cores"))
        settings = {
            "profile": cfd_case.SOLVER_PROFILE,
            "processes": processes,
            "convection_scheme": flow_setup.convection_scheme(setup),
        }
        if setup["mode"] == "transient" and setup.get("max_courant") is not None:
            settings["max_courant"] = setup["max_courant"]
        if tuned:
            settings.update(max_non_orthogonality_deg=tuned[0], non_orthogonal_correctors=tuned[1])
        self.update(run, solver_settings=settings)
        solver, parallel = command(env, case, "foamRun"), None
        try:
            if processes > 1:
                cfd_case.write_decomposition(case, processes)
                parallel = {"env": env, "parts": case}

                def parts_folder(line):
                    if line.startswith(flow_setup.PARTS_LINE):
                        parallel["parts"] = Path(line[len(flow_setup.PARTS_LINE):].strip())

                self.run_command(run, case, "decompose", flow_setup.parallel_command(
                    env, case, run["id"], "prepare", "decomposePar", "-force"), on_line=parts_folder)
                solver = flow_setup.parallel_command(env, case, run["id"], "run", "foamRun", processes=processes)
            early_state = {"done": False, "step": None, "current": None, "recent": []}
            residual_re = re.compile(r"Solving for (Ux|Uy|Uz|p|k|omega), Initial residual = ([^,\s]+)")

            def early_stop_line(line):
                if early_state["done"]:
                    return
                m_time = STEADY_TIME.match(line)
                if m_time:
                    prev_step, prev_row = early_state["step"], early_state["current"]
                    if prev_step is not None and prev_row is not None:
                        if int(m_time[1]) != prev_step + 1:
                            early_state["recent"].clear()
                            prev_row = {}
                        early_state["recent"].append(prev_row)
                        if len(early_state["recent"]) > cfd_case.EARLY_STOP_RESIDUAL_WINDOW:
                            early_state["recent"].pop(0)
                        if (prev_step >= cfd_case.EARLY_STOP_MIN_ITERATIONS
                                and prev_step % 10 == 0
                                and not (case.parent / "stop.request").exists()
                                and not (case.parent / "finish.request").exists()):
                            work_dir = parallel["parts"] if parallel else case
                            try:
                                dp_hist = cfd_case.pressure_drop_history(work_dir, setup["rho"])
                            except OSError:
                                dp_hist = {}
                            external = cfd_case.external_flow(setup)
                            drag_hist = lift_hist = None
                            if external and prev_step in dp_hist:
                                axes = cfd_case.aero_axes(setup)
                                if axes:
                                    try:
                                        f_series = [row for row in cfd_case.read_body_force_series(work_dir)
                                                    if row[0] <= prev_step]
                                    except OSError:
                                        f_series = []
                                    d_dir, l_dir = axes["drag_dir"], axes["lift_dir"]
                                    drag_hist = [math.fsum((a + b) * c for a, b, c in zip(fp, fv, d_dir))
                                                 for _, fp, fv in f_series]
                                    lift_hist = [math.fsum((a + b) * c for a, b, c in zip(fp, fv, l_dir))
                                                 for _, fp, fv in f_series]
                            hit = cfd_case.should_early_stop(
                                early_state["recent"], {i: v for i, v in dp_hist.items() if i <= prev_step},
                                flow_setup.flow_model(setup), external=external,
                                drag_history=drag_hist, lift_history=lift_hist) if prev_step in dp_hist else None
                            if hit:
                                early_state["done"] = True
                                cfd_case.write_json(case / "early_converged.json", {**hit, "residuals": early_state["recent"]})
                                (case / "flowformStop").touch()
                            elif drag_hist and prev_step % 100 == 0:
                                advice = cfd_case.steady_advice(drag_hist)
                                if advice != run.get("steady_advice"):
                                    self.update(run, steady_advice=advice)
                    early_state["step"] = int(m_time[1])
                    early_state["current"] = {}
                    return
                m_res = residual_re.search(line)
                if m_res and early_state["current"] is not None:
                    try:
                        val = float(m_res[2])
                    except ValueError:
                        val = math.inf
                    field = m_res[1]
                    if not math.isfinite(val) or val < 0:
                        early_state["current"][field] = math.inf
                    else:
                        early_state["current"][field] = max(val, early_state["current"].get(field, 0.0))

            if setup.get("live"):
                self.live_solve(run, case, solver, parallel)
            elif setup["mode"] == "steady":
                self.run_command(run, case, "foamRun", solver, on_line=early_stop_line)
                if early_state["done"]:
                    (case / "flowformStop").unlink(missing_ok=True)
            else:
                self.run_command(run, case, "foamRun", solver)
            if parallel:
                # Results, contours and the portable case read the single-case layout.
                self.run_command(run, case, "reconstruct", flow_setup.parallel_command(
                    env, case, run["id"], "finish", "reconstructPar", "-latestTime"))
                parallel = None
        finally:
            if processes > 1:
                for folder in cfd_case.processor_folders(case):
                    shutil.rmtree(folder, ignore_errors=True)
            clean = parallel and flow_setup.parallel_command(env, case, run["id"], "clean")
            if clean:
                # A stopped or failed run leaves its WSL parts; failures here change nothing.
                try:
                    self.capture(clean, case, self.log_path(run, FLOW_LOGS["reconstruct"]))
                except OSError:
                    pass
        analysis_setup = setup
        with self.control_lock:
            self.check_stop(run)
            finish_requested = (case.parent / "finish.request").exists()
            if finish_requested:
                if setup["mode"] == "transient":
                    end = float(cfd_case.latest_time(case).name)
                    if end < setup["end_time_s"] and not math.isclose(end, setup["end_time_s"], rel_tol=1e-8):
                        analysis_setup = {**setup, "end_time_s": end}
                        run["finished_early"] = True
                else:
                    run["finished_early"] = True
                (case / "flowformStop").unlink(missing_ok=True)
            self.update(run, stage="postprocess", inlet_open=False)
        self.run_command(
            run, case, "postprocess", command(env, case, "foamPostProcess", "-latestTime", "-func", "writeCellCentres"),
        )
        cfd_case.analyse(case, analysis_setup)
        self.write_derived_fields(run, case, env)
        summary, _ = cfd_case.read_results(case)
        mesh = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
        if summary["cells"] != mesh["cells"]:
            raise ValueError("OpenFOAM 계산 결과의 셀 수가 저장 메쉬의 셀 수와 다릅니다.")
        flow_contours.load(case, summary["time_directory"], setup["rho"], summary["cells"])

    def write_derived_fields(self, run, case, env):
        """Vorticity, Q and wall shear stress at the final time for the contour view.

        Optional: a failure is logged and the run keeps its results without them.
        """
        command = flow_setup.solver_command(env, case, "foamPostProcess", "-solver", "incompressibleFluid",
                                            "-latestTime", "-funcs", DERIVED_FUNCTIONS)
        try:
            self.run_command(run, case, "fields", command)
        except RuntimeError as error:
            with self.log_path(run, FLOW_LOGS["fields"]).open("a", encoding="utf-8") as log:
                log.write(f"\n와도·Q·벽 전단응력 컨투어를 만들지 못했습니다. 해석 결과는 그대로 사용할 수 있습니다. {error}\n")
        self.update(run, stage="postprocess")

    def add_gdl(self, run, case, env):
        """Attach the porous GDL slab to the converted channel mesh (cfd_case.write_gdl)."""
        for stage, argv in GDL_STEPS:
            self.run_command(run, case, stage, flow_setup.solver_command(env, case, *argv))
            if stage == "gdlPatch":
                patches = cfd_case.boundary_patches(case / "constant" / "polyMesh" / "boundary")
                if not patches.get("channelCouple", (0, 0))[1]:
                    raise ValueError("GDL 접촉 면에서 유로 벽 메쉬 면을 찾지 못했습니다. 유로가 열린 면을 다시 선택하세요.")
        block = flow_setup.gdl_block(run["setup"])
        path = case / "mesh.json"
        mesh = json.loads(path.read_text(encoding="utf-8"))
        fluid = mesh.get("fluid_cells", mesh["cells"])
        gdl_cells = math.prod(block["counts"])
        mesh.update(fluid_cells=fluid, cells=fluid + gdl_cells,
                    gdl={"cells": gdl_cells, "divisions": block["counts"], "lower_mm": block["lower"],
                         "upper_mm": block["upper"]})
        path.write_text(json.dumps(mesh, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    def run_command(self, run, case, stage, command, on_line=None):
        self.check_stop(run)
        self.update(run, stage=stage)
        log = self.log_path(run, FLOW_LOGS[stage])
        code = self.capture(command, case, log, **({"on_line": on_line} if on_line else {}))
        self.check_stop(run)
        if code:
            raise RuntimeError(f"{log.name} 단계가 종료 코드 {code}를 반환했습니다.")
        return log

    def archive_case(self, case):
        temporary = case.parent / "case.zip.tmp"
        with ZipFile(temporary, "w", compression=ZIP_DEFLATED) as archive:
            for name in ("domain.step", "domain.msh", "domain.stl", "setup.json"):
                if (case / name).is_file():
                    archive.write(case / name, name)
            quality = case / "orthogonal-quality.csv"
            if quality.is_file():
                archive.write(quality, quality.name)
            for folder in ("0", "constant", "system"):
                for path in (case / folder).glob("*"):
                    if path.is_file():
                        archive.write(path, path.relative_to(case).as_posix())
            archive.write(ROOT / "cfd_case.py", "cfd_case.py")
            archive.writestr("README.txt", PORTABLE_CASE_README)
        temporary.replace(case.parent / "case.zip")

    def execute(self, run):
        directory = self.directory / run["id"]
        case = directory / "case"
        setup = run["setup"]
        self.update(run, status="running", started_at=datetime.now(timezone.utc).isoformat())
        try:
            self.check_stop(run)
            self.prepare_case(run, case)
            if not run["mesh_only"]:
                self.solve_case(run, case, setup)
            self.check_stop(run)
            run["finished_at"] = datetime.now(timezone.utc).isoformat()
            run["actual_s"] = run_wall_seconds(run)
            if run.get("predicted_s") and run["actual_s"]:
                run["prediction_error_pct"] = round(100 * (run["predicted_s"] / run["actual_s"] - 1), 1)
            self.update(run, status="complete")
            if not run["mesh_only"]:
                compact_case(case)
        except RunStopped:
            self.update(run, status="stopped", inlet_open=False, finished_at=datetime.now(timezone.utc).isoformat())
        except (OSError, RuntimeError, ValueError, KeyError, TypeError) as error:
            failure_log = self.log_path(run, FLOW_LOGS[run["stage"]])
            try:
                with failure_log.open("a", encoding="utf-8") as output:
                    output.write(f"\n{error}\n")
            except OSError:
                pass
            self.update(run, status="failed", error=str(error), finished_at=datetime.now(timezone.utc).isoformat())


def configure_runs(server, directory, demo, *, flow_demo=None, cad_projects=None):
    # STEP files uploaded from the CAD page live in the project folder next to the run archive.
    cad_model.configure_step_store(cad_projects if cad_projects is not None else Path(directory).parent / "cad-projects")
    server.runs = Runs(directory, demo)
    server.flow_runs = FlowRuns(directory / "flow", demo if flow_demo is None else flow_demo)


# Reading a mesh, a field or a solver log is seconds of Python work. Side by side these requests only
# slow each other down, read the same mesh several times and hold up the run list, so they take turns.
HEAVY_ACTIONS = {"mid-profile", "residuals", "quality-map", "mesh-preview", "contour", "history", "aero",
                 "path-pressure", "timeline", "comparison", "mesh-check"}


class Turns:
    """A lock that goes to the lowest rank first, then in order of arrival."""

    def __init__(self):
        self.changed, self.waiting, self.arrivals, self.busy = Condition(), [], itertools.count(), False

    def acquire(self, rank):
        with self.changed:
            ticket = (rank, next(self.arrivals))
            heapq.heappush(self.waiting, ticket)
            self.changed.wait_for(lambda: not self.busy and self.waiting[0] == ticket)
            heapq.heappop(self.waiting)
            self.busy = True

    def release(self):
        with self.changed:
            self.busy = False
            self.changed.notify_all()


HEAVY_WORK = Turns()


class Handler(BaseHTTPRequestHandler):
    heavy = False

    def log_message(self, format, *args):
        pass

    def begin_heavy(self, rank=1):
        """Wait for the turn (the contour on screen first, 0; activity.js sends them in the same order); False if the page has gone meanwhile (another run was opened)."""
        HEAVY_WORK.acquire(rank)
        self.heavy = True
        try:
            gone = select.select([self.connection], [], [], 0)[0] and not self.connection.recv(1, socket.MSG_PEEK)
        except (OSError, ValueError):
            gone = True
        if gone:
            self.end_heavy()
            self.close_connection = True
        return not gone

    def pass_turn(self, rank=3):
        """Between two parts of a long read: whoever waits goes first."""
        if self.heavy and HEAVY_WORK.waiting:
            HEAVY_WORK.release()
            HEAVY_WORK.acquire(rank)

    def end_heavy(self):
        if self.heavy:
            self.heavy = False
            HEAVY_WORK.release()

    def send_data(self, data, content_type, status=200, filename=None):
        self.end_heavy()  # A slow reader must not hold the turn.
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        cache = "public, max-age=31536000, immutable" if content_type == "font/woff2" and status == 200 else "no-store"
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        try:
            self.end_headers()
            self.wfile.write(data)
        except ConnectionError:
            pass

    def send_json(self, value, status=200):
        data = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.send_data(data, "application/json; charset=utf-8", status)

    def send_binary(self, payload, status=200):
        self.send_data(payload, "application/octet-stream", status)

    def local_request(self):
        port = self.server.server_port
        hosts = {"127.0.0.1", "localhost", f"127.0.0.1:{port}", f"localhost:{port}"}
        if self.headers.get("Host", "").lower() not in hosts:
            self.send_json({"error": "로컬 주소로 접속하세요."}, 403)
            return False
        return True

    def do_GET(self):
        if not self.local_request():
            return
        url = urlsplit(self.path)
        path = url.path
        store = self.server.runs
        try:
            if path in STATIC:
                name, content_type = STATIC[path]
                self.send_data((ROOT / "channel_ui" / name).read_bytes(), content_type)
                return
            if path == "/api/environment":
                self.send_json(environment(store.demo))
                return
            if path == "/api/flow/environment":
                flow_runs = self.server.flow_runs
                refresh = parse_qs(url.query).get("refresh") == ["1"]
                health = flow_setup.environment(flow_runs.demo, refresh=True) if refresh else flow_setup.environment(flow_runs.demo)
                script = None if flow_runs.demo else solver_setup_script()
                if not self.begin_heavy():
                    return
                try:
                    speed = flow_runs.solver_speed(lambda: self.pass_turn(1))
                finally:
                    self.end_heavy()
                self.send_json({
                    **health, "solver_speed": speed,
                    "installed": not flow_runs.demo and os.environ.get("FLOWFORM_INSTALLED") == "1",
                    "solver_setup": solver_setup_status(script) if script else None,
                })
                return
            if path == "/api/flow/ui-state":
                flow_runs = self.server.flow_runs
                with flow_runs.ui_state_lock:
                    state = dict(flow_runs.ui_state)
                run_id = state.get("run_id")
                run = flow_runs.get(run_id) if isinstance(run_id, str) and run_id else None
                if run is not None:
                    state["run"] = {
                        "id": run["id"],
                        "label": run.get("label") or "",
                        "project_name": run.get("setup", {}).get("project_name") or "",
                        "status": run.get("status"),
                        "mesh_only": bool(run.get("mesh_only")),
                    }
                self.send_json(state)
                return
            if path == "/api/flow/ui-command":
                try:
                    after = int((parse_qs(url.query).get("after") or ["0"])[0])
                except ValueError:
                    self.send_json({"error": "after 값이 올바르지 않습니다."}, 400)
                    return
                flow_runs = self.server.flow_runs
                with flow_runs.ui_state_lock:
                    seq = flow_runs.ui_command_seq
                    cmds = [dict(c) for c in flow_runs.ui_commands if c["seq"] > after]
                self.send_json({"seq": seq, "commands": cmds})
                return
            if path == "/api/flow/compare":
                ids = (parse_qs(url.query).get("ids") or [""])[0].split(",")
                if not 1 <= len(ids) <= COMPARE_LIMIT or len(set(ids)) != len(ids) or not all(
                        re.fullmatch(r"[0-9a-f]{12}", run_id) for run_id in ids):
                    self.send_json({"error": f"비교할 실행을 1~{COMPARE_LIMIT}개 고르세요."}, 400)
                    return
                self.send_json({"rows": self.server.flow_runs.design_comparison(ids)})
                return
            if path == "/api/flow/storage":
                if self.begin_heavy(2):
                    try:
                        self.send_json(self.server.flow_runs.storage())
                    finally:
                        self.end_heavy()
                return
            if path == "/api/flow/runs" or path.startswith("/api/flow/runs/"):
                action = path.rsplit("/", 1)[1]
                if action in HEAVY_ACTIONS and not self.begin_heavy(
                        0 if action in ("contour", "mesh-preview", "timeline") else 1):
                    return
                try:
                    self.send_flow_run(path, url.query)
                finally:
                    self.end_heavy()
                return
            if path == "/api/cad/status":
                self.send_json({**cad_model.status(), "native_files": cad_files.available()})
                return
            step_download = re.fullmatch(r"/api/cad/step/([0-9a-f]{32})", path)
            if step_download:
                try:
                    self.send_data(cad_model.read_step(step_download[1]), "model/step")
                except (ValueError, OSError) as error:
                    self.send_json({"error": str(error)}, 404)
                return
            if path == "/api/runs":
                self.send_json({"runs": store.list()})
                return

            match = re.fullmatch(r"/api/runs/([^/]+)(?:/(.+))?", path)
            run = store.get(match[1]) if match else None
            if run is not None:
                action = match[2]
                if action is None:
                    self.send_json(store.detail(run))
                    return
                if action == "profile.csv" and run["status"] == "complete":
                    source = store.directory / run["id"] / "case" / "analysis" / "profile.csv"
                    sample = "test-" if run["demo"] else ""
                    filename = f"{sample}profile-ny{run['ny']}-{run['id']}.csv"
                    self.send_data(source.read_bytes(), "text/csv; charset=utf-8", filename=filename)
                    return
                if action in {f"logs/{name}" for name in CASE_LOGS}:
                    self.send_log(store.log_path(run, action.split("/")[1]))
                    return
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as error:
            self.send_json({"error": f"파일을 읽을 수 없습니다. {error}"}, 500)
            return
        self.send_json({"error": "요청한 실행이나 파일을 찾을 수 없습니다."}, 404)

    def send_flow_run(self, path, query):
        store = self.server.flow_runs
        if path == "/api/flow/runs":
            runs = store.list(archived=parse_qs(query).get("archived") == ["1"])
            brief = getattr(store, "brief", None)
            queue = {}
            if hasattr(store, "pending"):
                with store.control_lock:
                    queue = {"order": store.pending[:], "paused": store.paused}
            self.send_json({"queue": queue, "runs": [dict(run, brief=brief(run), thumbnail=store.thumbnail_version(run)) for run in runs] if brief else runs})
            return
        match = re.fullmatch(r"/api/flow/runs/([^/]+)(?:/(.+))?", path)
        run = store.get(match[1]) if match else None
        if run is not None:
            action = match[2]
            if action is None:
                self.send_json({**store.detail(run), "thumbnail": store.thumbnail_version(run)})
                return
            if action == "mid-profile" and run["status"]=="complete" and run["setup"]["mode"]=="steady" and not run["mesh_only"]:
                try:
                    case=store.directory/run["id"]/"case"
                    summary=json.loads((case/"analysis/summary.json").read_text())
                    self.send_json(flow_contours.middle_profile(case,summary["time_directory"],run["setup"]["rho"],summary["cells"]))
                except (OSError,ValueError) as error:
                    self.send_json({"error":str(error)},422)
                return
            if action == "residuals":
                log = store.log_path(run, FLOW_LOGS["foamRun"])
                progress = parse_qs(query).get("progress") == ["1"]
                data = cfd_case.residual_progress(log, transient=progress and run["setup"]["mode"] == "transient")
                if progress:
                    self.send_json(data)
                else:
                    self.send_json(data["residuals"])
                return
            # Gmsh meshes from domain.msh, Hex Dominant (snappyHexMesh) from its polyMesh.
            import mesh_quality
            if action == "quality-map" and (store.download(run, "domain.msh")
                                            or mesh_quality.polymesh(store.directory / run["id"] / "case")):
                try:
                    self.send_json(mesh_quality.inspect(store.directory / run["id"] / "case"))
                except (ValueError,OSError, ImportError) as error:
                    self.send_json({"error":str(error)},422)
                return
            if action == "mesh-preview":
                self.send_mesh_preview(store, run, query)
                return
            if action == "contour":
                self.send_flow_contour(store, run, query)
                return
            if action == "thumbnail":
                self.send_run_thumbnail(store, run)
                return
            if action == "history" and run["setup"].get("mode") == "transient" and not run["mesh_only"]:
                self.send_time_history(store, run, query)
                return
            if action == "aero" and not run["mesh_only"]:
                self.send_aerodynamics(store, run, query)
                return
            if action == "path-pressure":
                self.send_path_pressure(store, run)
                return
            if action == "mesh-check" and store.has_mesh(run):
                try:
                    self.send_json(store.mesh_check(run))
                except (OSError, KeyError, ValueError) as error:
                    self.send_json({"error": "메쉬 판정을 읽지 못했습니다. " + str(error)}, 422)
                return
            if action in ("timeline", "comparison") and run["status"] == "complete" and not run["mesh_only"]:
                case = store.directory / run["id"] / "case"
                try:
                    if action == "comparison":
                        data = store.mesh_comparison(run)
                    else:
                        mesh = json.loads((case / "mesh.json").read_text())
                        data = flow_contours.timeline(case, run["setup"]["rho"], mesh["cells"], mesh["inlet_area_mm2"],
                                                      self.pass_turn)
                    self.send_json(data)
                except (OSError, KeyError, ValueError) as error:
                    self.send_json({"error": str(error)}, 422)
                return
            download = store.download(run, action)
            if download is not None:
                source, content_type = download
                prefix = "sample-" if run.get("result_source") == "sample" and action == "profile.csv" else ""
                self.send_data(source.read_bytes(), content_type, filename=f"{prefix}flow-{run['id']}-{action}")
                return
            if action in {f"logs/{name}" for name in FLOW_LOGS.values()}:
                self.send_log(store.log_path(run, action.split("/")[1]))
                return
        self.send_json({"error": "요청한 유동해석 실행이나 파일을 찾을 수 없습니다."}, 404)

    def send_time_history(self, store, run, query):
        """One signal of a transient run's every-step history (cfd_case.transient_history),
        thinned for the plot, with its oscillation analysis over the full data from
        `start` (s), or from the automatic averaging start (start=auto). Works while the run is still going."""
        try:
            params = parse_qs(query, max_num_fields=3)
            key = params.get("signal", ["pressure_drop_pa"])[0]
            raw_start = params.get("start", ["0"])[0]
            start = None if raw_start == "auto" else float(raw_start)
            if start is not None and not math.isfinite(start):
                raise ValueError
        except ValueError:
            self.send_json({"error": "분석 시작 시각을 숫자로 입력하세요."}, 400)
            return
        # The latest finished run stays in memory: reading 35,000 steps takes seconds, and opening
        # a run or choosing another signal asks for the same history again.
        case = store.directory / run["id"] / "case"
        key_read, history = getattr(self.server, "history_read", (None, None))
        if key_read != (case, run.get("finished_at")) or run["status"] in ("running", "queued"):
            history = cfd_case.transient_history(case, run["setup"]["rho"], run["setup"])
            if history is not None and run["status"] not in ("running", "queued"):
                self.server.history_read = (case, run.get("finished_at")), history
        if history is None:
            self.send_json({"available": False, "running": run["status"] in ("running", "queued")})
            return
        values = history_signal(history, key)
        if values is None:
            self.send_json({"error": "요청한 시간 이력 신호가 없습니다."}, 404)
            return
        times = history["time"]
        indices = thin_indices(values, HISTORY_PLOT_POINTS)
        changes = cfd_case.inlet_changes(run["setup"].get("flow_schedule", []), run.get("inlet_history", []))
        auto = start is None
        body = history.get("has_forces") and cfd_case.external_flow(run["setup"])
        # Stored when the run ends; until then only the length of the window goes unchecked.
        area = stored_aerodynamics(case).get("frontal_area_m2") if body else None
        passage = cfd_case.body_passage_time(run["setup"], area)
        if auto:
            # Every signal shares the window of the headline value: drag around a body, else pressure drop.
            basis = history["drag_n"] if body else history["pressure_drop_pa"]
            start = cfd_case.averaging_start(times, basis, max((t for t, _ in changes), default=0.0), passage)
            if start is None:
                start = 0.5 * times[-1]
        analysis = cfd_case.oscillation(times, values, start)
        if analysis is not None:
            window = [(t, v) for t, v in zip(times, values) if t >= start]
            analysis.update(cfd_case.averaging_check(*zip(*window), passage), avg_auto=auto)
        responses = (cfd_case.step_responses(times, history["pressure_drop_pa"], changes)
                     if run["status"] == "complete" else [])
        self.send_json({
            "available": True, "signal": key, "steps": len(times), "end_s": times[-1],
            "probes": [probe["point_mm"] for probe in history["probes"]],
            "has_forces": bool(history.get("has_forces")),
            "drag_axis": history.get("drag_axis"),
            "lift_axis": history.get("lift_axis"),
            "missing": sum(1 for v in values if v is None or not math.isfinite(v)),
            "time": [times[i] for i in indices], "values": [plain(values[i]) for i in indices],
            "analysis": analysis,
            "responses": responses,
        })

    def send_aerodynamics(self, store, run, query):
        """Recompute body aerodynamics from a requested start time (s) for transient runs."""
        try:
            params = parse_qs(query, max_num_fields=3)
            raw_start = params.get("start", ["auto"])[0]
            start = None if raw_start in ("", "auto") else float(raw_start)
            if start is not None and not math.isfinite(start):
                raise ValueError
        except ValueError:
            self.send_json({"error": "분석 시작 시각을 숫자로 입력하세요."}, 400)
            return
        case = store.directory / run["id"] / "case"
        try:
            aero = cfd_case.aerodynamics(case, run["setup"], start=start, known=stored_aerodynamics(case))
        except (OSError, ValueError) as error:
            self.send_json({"error": str(error)}, 422)
            return
        if aero is None:
            self.send_json({"available": False})
            return
        self.send_json({"available": True, "aerodynamics": aero})

    def send_mesh_preview(self, store, run, query):
        mesh_file = store.download(run, "domain.msh")
        poly = store.directory / run["id"] / "case" / cfd_case.SNAPPY_MESH / "polyMesh"
        if mesh_file is None and not (poly / "faces").is_file():
            self.send_json({"error": "이 실행에 표시할 메쉬가 없습니다."}, 404)
            return
        try:
            params = parse_qs(query, keep_blank_values=True, max_num_fields=5)
            axis = params.get("axis", [None])[0]
            fraction = float(params.get("fraction", ["0.5"])[0])
            clip = params.get("clip", ["0"])[0]
            fmt = params.get("format", ["json"])[0]
            draft = params.get("draft", ["0"])[0]
            if (axis not in (None, "x", "y", "z") or not 0 <= fraction <= 1 or clip not in ("0", "1")
                    or fmt not in ("json", "bin") or draft not in ("0", "1")
                    or set(params) - {"axis", "fraction", "clip", "format", "draft"}
                    or any(len(values) != 1 for values in params.values())):
                raise ValueError
            clip = clip == "1"
            draft = draft == "1"
        except ValueError:
            self.send_json({"error": "단면 축과 위치를 확인하세요."}, 400)
            return
        try:
            if fmt == "bin" and axis is not None and not clip:
                payload = (mesh_preview.preview_binary(mesh_file[0], axis, fraction, draft=draft) if mesh_file
                           else mesh_preview.preview_polymesh_binary(poly, axis, fraction, draft=draft))
                self.send_binary(payload)
                return
            result = (mesh_preview.preview(mesh_file[0], axis, fraction, clip) if mesh_file
                      else mesh_preview.preview_polymesh(poly, axis, fraction, clip))
        except ValueError as error:
            self.send_json({"error": str(error)}, 422)
            return
        self.send_json(result)

    def send_flow_contour(self, store, run, query):
        live = run.get("frame") and run["status"] == "running"
        if (run["status"] != "complete" and not live) or run["mesh_only"]:
            self.send_json({"error": "완료된 유동해석 결과를 선택하세요."}, 404)
            return
        try:
            params = parse_qs(query, keep_blank_values=True, max_num_fields=7)
            requested_time = params.get("time", [None])[0]
            field = params.get("field", ["pressure"])[0]
            axis = params.get("axis", [None])[0]
            fraction = float(params.get("fraction", ["0.5"])[0])
            vectors = params.get("vectors", [None])[0]
            fmt = params.get("format", ["json"])[0]
            draft = params.get("draft", ["0"])[0]
            if (field not in flow_contours.FIELDS or axis not in (None, "x", "y", "z") or not 0 <= fraction <= 1
                    or vectors not in (None, *flow_contours.VECTOR_DENSITIES)
                    or fmt not in ("json", "bin") or draft not in ("0", "1")
                    or set(params) - {"field", "axis", "fraction", "time", "vectors", "format", "draft"}
                    or any(len(values) != 1 for values in params.values())):
                raise ValueError
            draft = draft == "1"
        except ValueError:
            self.send_json({"error": "표시 물리량, 단면 축과 위치를 확인하세요."}, 400)
            return
        case = store.directory / run["id"] / "case"
        try:
            if live:
                instant = run["frame"]
                cells = json.loads((case / "mesh.json").read_text())["cells"]
            else:
                summary, _ = cfd_case.read_results(case)
                instant, cells = summary["time_directory"], summary["cells"]
            rate = run.get("frame_ml_min")
            if requested_time is not None:
                if run["status"] != "complete":
                    raise ValueError("완료된 실행의 저장 시점을 선택하세요.")
                area = json.loads((case / "mesh.json").read_text())["inlet_area_mm2"]
                timeline = flow_contours.timeline(case, run["setup"]["rho"], cells, area, self.pass_turn)
                rates = {frame["time"]: frame["ml_min"] for frame in timeline["frames"]}
                if requested_time not in rates:
                    raise ValueError("저장된 해석 시점이 없습니다.")
                instant, rate = requested_time, rates[requested_time]
            mesh = flow_contours.load(case, instant, run["setup"]["rho"], cells, bool(live or requested_time))
            extra_meta = {
                "time_directory": instant,
                "frame_ml_min": rate,
                "source": run.get("result_source", "openfoam"),
            }
            limits_override = (
                timeline["limits"][field]
                if requested_time is not None and field in timeline["limits"]
                else None
            )
            if fmt == "bin" and axis is None:
                self.send_binary(flow_contours.surface_binary(
                    mesh, field, extra_meta=extra_meta, limits_override=limits_override))
                return
            if fmt == "bin":
                payload = flow_contours.preview_binary(
                    mesh, field, axis, fraction, vector_density=vectors,
                    extra_meta=extra_meta, limits_override=limits_override, draft=draft,
                )
                self.send_binary(payload)
                return
            result = flow_contours.preview(mesh, field, axis, fraction, vector_density=vectors)
            if limits_override is not None:
                # Pressure and speed share a scale across the saved times.
                low, high, lowest, highest = limits_override
                result.update(minimum=low, maximum=high, range_minimum=lowest, range_maximum=highest,
                              clipped=low > lowest or high < highest)
        except (OSError, ValueError, KeyError, TypeError) as error:
            self.send_json({"error": f"컨투어 결과를 읽을 수 없습니다. {error}"}, 422)
            return
        result.update(extra_meta)
        self.send_json(result)

    def send_path_pressure(self, store, run):
        try:
            result = path_pressure.compute_for_run(store.directory / run["id"], run)
        except (OSError, ValueError, KeyError, TypeError) as error:
            self.send_json({"error": f"경로 압력 분포를 계산하지 못했습니다. {error}"}, 422)
            return
        self.send_json(result)

    def send_run_thumbnail(self, store, run):
        with THUMB_LOCK:
            thumb = store.thumbnail(run)
            if thumb:
                _, path, mime = thumb
                data = path.read_bytes()
        if not thumb:
            self.send_json({"error": "저장된 썸네일이 없습니다. 결과나 메쉬 화면을 한 번 열어 주세요."}, 404)
            return
        self.send_data(data, mime)

    def save_run_thumbnail(self, run_id):
        store = self.server.flow_runs
        run = store.get(run_id)
        if run is None:
            self.send_json({"error": "실행을 찾을 수 없습니다."}, 404)
            return
        if run["status"] != "complete" or run.get("archived"):
            self.send_json({"error": "완료된 실행의 결과나 메쉬 화면을 열어 주세요."}, 409)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = 0
        if self.headers.get_content_type() != "application/json" or size <= 0:
            self.send_json({"error": "썸네일을 JSON으로 보내 주세요."}, 400)
            return
        if size > 4 * ((THUMB_LIMIT + 2) // 3) + 256:
            self.send_json({"error": "썸네일이 64 KB를 넘습니다. 다시 캡처해 주세요."}, 413)
            return
        try:
            payload = json.loads(self.rfile.read(size))
            data_url = payload.get("data_url") if isinstance(payload, dict) else None
            overwrite = payload.get("overwrite", False) if isinstance(payload, dict) else None
            if not isinstance(data_url, str) or type(overwrite) is not bool:
                raise ValueError
            prefix, separator, encoded = data_url.partition(",")
            mime = prefix.removeprefix("data:").removesuffix(";base64")
            extension = dict((mime, ext) for ext, mime in THUMB_TYPES).get(mime)
            if not separator or not extension or prefix != f"data:{mime};base64":
                raise ValueError
            data = base64.b64decode(encoded, validate=True)
            if len(data) > THUMB_LIMIT:
                self.send_json({"error": "썸네일이 64 KB를 넘습니다. 다시 캡처해 주세요."}, 413)
                return
            if extension == "webp":
                valid = (len(data) >= 20 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
                         and int.from_bytes(data[4:8], "little") == len(data) - 8
                         and data[12:16] in (b"VP8 ", b"VP8L", b"VP8X"))
            else:
                valid = len(data) >= 4 and data.startswith(bytes((255, 216, 255))) and data.endswith(bytes((255, 217)))
            if not valid:
                raise ValueError
        except (ValueError, binascii.Error, RecursionError):
            self.send_json({"error": "유효한 WebP 또는 JPEG 이미지로 다시 캡처해 주세요."}, 400)
            return
        folder = store.directory / run_id
        try:
            with THUMB_LOCK:
                existing = store.thumbnail(run)
                if existing and not overwrite:
                    self.send_json({"thumbnail": str(existing[0])})
                    return
                path = folder / ("thumbnail." + extension)
                temp = folder / ("thumbnail-" + uuid.uuid4().hex + ".tmp")
                try:
                    temp.write_bytes(data)
                    temp.replace(path)
                finally:
                    temp.unlink(missing_ok=True)
                for old_ext, _ in THUMB_TYPES:
                    if old_ext != extension:
                        (folder / ("thumbnail." + old_ext)).unlink(missing_ok=True)
                version = store.thumbnail_version(run)
            self.send_json({"thumbnail": version})
        except OSError:
            self.send_json({"error": "썸네일을 저장할 수 없습니다. 실행 기록을 다시 열어 주세요."}, 500)

    def send_log(self, log):
        with log.open("rb") as source:
            size = source.seek(0, os.SEEK_END)
            source.seek(max(0, size - LOG_LIMIT))
            self.send_json({
                "text": source.read(LOG_LIMIT).decode("utf-8", errors="replace"),
                "truncated": size > LOG_LIMIT,
            })

    def do_POST(self):
        if not self.local_request():
            return
        if not getattr(self.server, "update_token", None):
            self.handle_post()
            return
        with self.server.update_lock:
            if self.server.updating:
                self.send_json({"error": "FlowForm 업데이트가 진행 중입니다."}, 409)
            elif self.path == "/api/desktop/prepare-update":
                self.prepare_update()
            else:
                self.handle_post()

    def prepare_update(self):
        supplied = self.headers.get("X-FlowForm-Update-Token", "")
        if not secrets.compare_digest(supplied.encode("utf-8"), self.server.update_token.encode("ascii")):
            self.send_json({"error": "업데이트 요청을 확인할 수 없습니다."}, 403)
            return
        if any(run["status"] in ("running", "queued") for store in (self.server.runs, self.server.flow_runs)
               for run in store.list()):
            self.send_json({"error": "진행 중이거나 대기 중인 해석이 있습니다."}, 409)
            return
        self.server.updating = True
        self.send_json({"ok": True})
        Thread(target=self.server.shutdown, daemon=True).start()

    def start_solver_setup(self):
        # This request opens a local window and may ask for Windows administration privileges.
        if self.headers.get("Origin") != "http://" + self.headers.get("Host", ""):
            self.send_json({"error": "FlowForm 화면에서 설치 도우미를 열어 주세요."}, 403)
            return
        if (self.headers.get_content_type() != "application/json"
                or self.headers.get("Content-Length") != "2"
                or self.rfile.read(2) != b"{}"):
            self.send_json({"error": "설치 요청 형식이 잘못되었습니다."}, 400)
            return
        script = None if self.server.flow_runs.demo else solver_setup_script()
        if script is None:
            self.send_json({"error": "설치 도우미가 없습니다. FlowForm 설치판을 다시 받아 설치하세요."}, 404)
            return
        with SOLVER_SETUP_LOCK:
            process = getattr(self.server, "solver_setup_process", None)
            if process is not None and process.poll() is None:
                self.send_json({"ok": True})
                return
            if any(run["status"] in ("running", "queued") for store in (self.server.runs, self.server.flow_runs)
                   for run in store.list()):
                self.send_json({"error": "실행 중이거나 대기 중인 해석을 마친 뒤 설치 도우미를 열어 주세요."}, 409)
                return
            powershell = Path(os.environ.get("SystemRoot", r"C:\Windows")) / (
                "System32/WindowsPowerShell/v1.0/powershell.exe"
            )
            command = [str(powershell), "-NoLogo", "-NoProfile", "-ExecutionPolicy", "RemoteSigned", "-File", str(script)]
            if script.name == "setup-integrated.ps1":
                command.append("-Repair")
            try:
                self.server.solver_setup_process = subprocess.Popen(
                    command, cwd=script.parent, creationflags=subprocess.CREATE_NEW_CONSOLE,
                )
            except OSError:
                self.send_json({"error": "설치 창을 열지 못했습니다. 시작 메뉴에서 FlowForm - OpenFOAM setup을 실행하세요."}, 500)
                return
        self.send_json({"ok": True})

    def handle_post(self):
        if self.path == "/api/flow/manage":
            try:
                size = int(self.headers.get("Content-Length", 0))
                if self.headers.get_content_type() != "application/json" or not 0 < size <= 65536:
                    raise ValueError("JSON 요청을 확인하세요.")
                body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict):
                    raise ValueError("요청 형식을 확인하세요.")
                self.server.flow_runs.manage(body)
                self.send_json({"ok": True})
            except (OSError, ValueError, TypeError, RecursionError) as exc:
                self.send_json({"error": str(exc)}, 400)
            return
        if self.path == "/api/flow/environment/setup":
            self.start_solver_setup()
            return
        if self.path == "/api/cad/step-upload":
            self.upload_step()
            return
        if self.path in CAD_FILE_ROUTES:
            self.cad_file_request()
            return
        if self.path in ("/api/cad/model", "/api/cad/domain-subtract-preview", "/api/flow/domain", "/api/flow/runs") or self.path in CAD_EXPORTS:
            self.cad_request()
            return
        thumbnail = re.fullmatch(r"/api/flow/runs/([0-9a-f]{12})/thumbnail", self.path)
        if thumbnail:
            self.save_run_thumbnail(thumbnail[1])
            return
        solve = re.fullmatch(r"/api/flow/runs/([0-9a-f]{12})/solve", self.path)
        inlet = re.fullmatch(r"/api/flow/runs/([0-9a-f]{12})/inlet", self.path)
        control = re.fullmatch(r"/api/flow/runs/([0-9a-f]{12})/(label|stop|finish|archive|restore|purge)", self.path)
        if self.path == "/api/flow/storage/compact":
            try:
                if self.headers.get_content_type() != "application/json" or int(self.headers.get("Content-Length", "0")) > 1024:
                    raise ValueError
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                store = self.server.flow_runs
                freed = store.compact_all()
                self.send_json({"freed_bytes": freed, **store.storage()})
            except (ValueError, OSError):
                self.send_json({"error": "기록을 정리하지 못했습니다. 실행 중인 해석이 끝난 뒤 다시 시도하세요."}, 400)
            return
        if self.path == "/api/flow/ui-state":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if self.headers.get_content_type() != "application/json" or not 0 < length <= 2048:
                    raise ValueError
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError
                step = payload.get("step")
                if step not in ("setup", "mesh", "run", "results", "history"):
                    raise ValueError
                run_id = payload.get("run_id")
                if run_id is not None and (not isinstance(run_id, str) or len(run_id) > 40):
                    raise ValueError
                contour_field = payload.get("contour_field")
                if contour_field is not None and (not isinstance(contour_field, str) or len(contour_field) > 40):
                    raise ValueError
                contour_axis = payload.get("contour_axis", "")
                if contour_axis not in ("", "x", "y", "z"):
                    raise ValueError
                frac = payload.get("contour_fraction")
                if frac is not None:
                    if isinstance(frac, bool) or not isinstance(frac, (int, float)) or not 0 <= float(frac) <= 1:
                        raise ValueError
                    frac = round(float(frac), 6)
                mesh_section = payload.get("mesh_section", "")
                if not isinstance(mesh_section, str) or len(mesh_section) > 20:
                    raise ValueError
                state = {
                    "step": step,
                    "run_id": run_id or None,
                    "contour_field": contour_field,
                    "contour_axis": contour_axis,
                    "contour_fraction": frac,
                    "contour_vectors": bool(payload.get("contour_vectors")),
                    "contour_smooth": bool(payload.get("contour_smooth")),
                    "mesh_section": mesh_section,
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }
            except (ValueError, UnicodeDecodeError, OSError):
                self.send_json({"error": "화면 상태 형식이 올바르지 않습니다."}, 400)
                return
            flow_runs = self.server.flow_runs
            with flow_runs.ui_state_lock:
                flow_runs.ui_state = state
            self.send_json({"ok": True})
            return
        if self.path == "/api/flow/ui-command":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                # 64 KiB leaves room for a CAD document ("cad_document"); other commands are tiny.
                if self.headers.get_content_type() != "application/json" or not 0 < length <= 65536:
                    raise ValueError
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(payload, dict) or not payload:
                    raise ValueError
                cmd = {}
                if "step" in payload:
                    if payload["step"] not in ("setup", "mesh", "run", "results", "history"):
                        raise ValueError
                    cmd["step"] = payload["step"]
                if "run_id" in payload:
                    rid = payload["run_id"]
                    if not isinstance(rid, str) or not rid or len(rid) > 40:
                        raise ValueError
                    cmd["run_id"] = rid
                if "contour_field" in payload:
                    cf = payload["contour_field"]
                    if not isinstance(cf, str) or not cf or len(cf) > 40:
                        raise ValueError
                    cmd["contour_field"] = cf
                if "contour_axis" in payload:
                    if payload["contour_axis"] not in ("", "x", "y", "z"):
                        raise ValueError
                    cmd["contour_axis"] = payload["contour_axis"]
                if "contour_fraction" in payload:
                    frac = payload["contour_fraction"]
                    if isinstance(frac, bool) or not isinstance(frac, (int, float)) or not 0 <= float(frac) <= 1:
                        raise ValueError
                    cmd["contour_fraction"] = round(float(frac), 6)
                if "contour_vectors" in payload:
                    if not isinstance(payload["contour_vectors"], bool):
                        raise ValueError
                    cmd["contour_vectors"] = payload["contour_vectors"]
                if "contour_vector_mode" in payload:
                    if payload["contour_vector_mode"] not in ("3d", "inplane"):
                        raise ValueError
                    cmd["contour_vector_mode"] = payload["contour_vector_mode"]
                if "contour_smooth" in payload:
                    if not isinstance(payload["contour_smooth"], bool):
                        raise ValueError
                    cmd["contour_smooth"] = payload["contour_smooth"]
                if "contour_opacity" in payload:
                    op = payload["contour_opacity"]
                    if isinstance(op, bool) or not isinstance(op, (int, float)) or not 0 <= float(op) <= 100:
                        raise ValueError
                    cmd["contour_opacity"] = float(op)
                if "color_range_mode" in payload:
                    if payload["color_range_mode"] not in ("auto", "manual"):
                        raise ValueError
                    cmd["color_range_mode"] = payload["color_range_mode"]
                for key in ("color_range_min", "color_range_max"):
                    if key in payload:
                        val = payload[key]
                        if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(float(val)):
                            raise ValueError
                        cmd[key] = float(val)
                if "contour_view" in payload:
                    if payload["contour_view"] not in ("iso", "section", "fit"):
                        raise ValueError
                    cmd["contour_view"] = payload["contour_view"]
                if "mesh_section" in payload:
                    if payload["mesh_section"] not in ("", "quality", "x", "y", "z"):
                        raise ValueError
                    cmd["mesh_section"] = payload["mesh_section"]
                if "mesh_fraction" in payload:
                    mf = payload["mesh_fraction"]
                    if isinstance(mf, bool) or not isinstance(mf, (int, float)) or not 0 <= float(mf) <= 1:
                        raise ValueError
                    cmd["mesh_fraction"] = round(float(mf), 6)
                if "scroll_to" in payload:
                    st = payload["scroll_to"]
                    if not isinstance(st, str) or not re.fullmatch(r"[A-Za-z0-9\-]{1,40}", st):
                        raise ValueError
                    cmd["scroll_to"] = st
                if "page" in payload:
                    if payload["page"] not in ("cad", "flow"):
                        raise ValueError
                    cmd["page"] = payload["page"]
                if "cad_document" in payload:
                    # A CAD work document (the same JSON as "저장" part.cad.json) to open in the window's 3D CAD
                    # tab as an undoable edit; /api/cad/model validates the operations when the window builds it.
                    doc = payload["cad_document"]
                    if (not isinstance(doc, dict) or doc.get("version") != 1
                            or not isinstance(doc.get("operations"), list) or not 0 < len(doc["operations"]) <= 500):
                        raise ValueError
                    cmd["cad_document"] = doc
                if not cmd:
                    raise ValueError
            except (ValueError, UnicodeDecodeError, OSError):
                self.send_json({"error": "화면 제어 명령 형식이 올바르지 않습니다."}, 400)
                return
            flow_runs = self.server.flow_runs
            with flow_runs.ui_state_lock:
                flow_runs.ui_command_seq += 1
                seq = flow_runs.ui_command_seq
                flow_runs.ui_commands.append({
                    "seq": seq,
                    "command": cmd,
                    "created_at": datetime.now(timezone.utc).isoformat(),
                })
                if len(flow_runs.ui_commands) > 20:
                    del flow_runs.ui_commands[:-20]
            self.send_json({"ok": True, "seq": seq})
            return
        if control:
            store = self.server.flow_runs
            run = store.get(control[1])
            if run is None:
                self.send_json({"error":"실행을 찾을 수 없습니다."},404)
                return
            try:
                size = int(self.headers.get("Content-Length","0"))
                if self.headers.get_content_type() != "application/json" or not 0<size<=1024: raise ValueError
                payload=json.loads(self.rfile.read(size))
                if not isinstance(payload,dict): raise ValueError
                folder=store.directory / run["id"]
                if control[2]=="label":
                    label=payload.get("label")
                    if not isinstance(label,str) or len(label)>80: raise ValueError
                    tmp=folder/(uuid.uuid4().hex+".tmp")
                    tmp.write_text(label.strip(),encoding="utf-8")
                    tmp.replace(folder/"label.txt")
                elif control[2] in ("archive", "restore"):
                    store.set_archived(run, control[2] == "archive")
                elif control[2] == "purge":
                    try:
                        freed = store.purge(run)
                    except (ValueError, OSError) as error:
                        self.send_json({"error": str(error)}, 409)
                        return
                    self.send_json({"ok": True, "freed_bytes": freed})
                    return
                else:
                    with store.control_lock:
                        run = store.get(control[1])
                        if control[2] == "finish":
                            if not store.request_finish(run):
                                self.send_json({"error": "솔버가 첫 스텝을 끝낸 뒤부터 해석이 끝나기 전까지만 결과를 저장하고 마무리할 수 있습니다."}, 409)
                                return
                        else:
                            if run["status"] not in ("running", "queued") or run["finish_requested"]:
                                self.send_json({"error": "이미 종료됐거나 결과 저장 중인 실행입니다."}, 409)
                                return
                            store.request_stop(run)
                self.send_json({"ok":True})
            except (ValueError,OSError):
                self.send_json({"error":"요청을 저장하지 못했습니다."},400)
            return
        if inlet:
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if self.headers.get_content_type() != "application/json" or not 0 < length <= 1024:
                    raise ValueError
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict):
                    raise ValueError
                rate = flow_setup.number(body, "ml_min", "입구 유량", minimum=0)
            except (ValueError, RecursionError):
                self.send_json({"error": "0 이상의 유량(mL/min)을 입력하세요."}, 400)
                return
            store = self.server.flow_runs
            with store.inlet_lock:
                accepted = inlet[1] in store.inlets and not (store.directory / inlet[1] / "finish.request").exists()
                if accepted:
                    store.inlets[inlet[1]] = rate
            self.send_json({"ml_min": rate} if accepted else {"error": "유량 변경 가능 구간이 종료되었습니다."}, 202 if accepted else 409)
            return
        if solve:
            self.solve_saved_flow(solve[1])
            return
        if self.path != "/api/runs":
            self.send_json({"error": "요청한 경로를 찾을 수 없습니다."}, 404)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_json({"error": "JSON 요청이 필요합니다."}, 415)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 1024:
                raise ValueError
            body = json.loads(self.rfile.read(size))
            ny = body.get("ny") if isinstance(body, dict) else None
            if type(ny) is not int or ny not in GRIDS:
                raise ValueError
        except ValueError:
            self.send_json({"error": "ny는 20, 40, 80 중 하나여야 합니다."}, 400)
            return
        try:
            run = self.server.runs.start(ny)
        except OSError as error:
            self.send_json({"error": f"실행 폴더를 만들 수 없습니다. {error}"}, 500)
            return
        self.send_json(run, 202)

    def solve_saved_flow(self, source_id):
        store = self.server.flow_runs
        source = store.get(source_id)
        if source is None:
            self.send_json({"error": "선택한 메쉬의 실행 기록을 찾지 못했습니다."}, 404)
            return
        if not store.can_reuse(source):
            error = "메쉬 생성이 완료된 실행을 선택하세요."
            if store.download(source, "domain.msh") is not None:
                error = "저장 메쉬의 생성 방식을 확인할 수 없습니다. 새 메쉬를 생성하세요."
            self.send_json({"error": error}, 409)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_json({"error": "해석 조건을 JSON으로 보내세요."}, 415)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4096:
                raise ValueError
            changes = json.loads(self.rfile.read(size))
        except (ValueError, RecursionError):
            self.send_json({"error": "해석 조건을 읽을 수 없습니다."}, 400)
            return
        try:
            setup = flow_setup.apply_conditions(source["setup"], changes)
            setup["_estimate"] = changes.get("_estimate")
            if setup.get("init_from_steady"):
                if (setup["mode"] != "transient" or source["status"] != "complete"
                        or source.get("mesh_only") or source["setup"].get("mode") != "steady"):
                    raise ValueError("정상 결과 초기화는 완료된 정상 해석에서 비정상 해석을 실행할 때만 사용할 수 있습니다.")
                cfd_case.latest_time(store.directory / source["id"] / "case")
        except ValueError as error:
            self.send_json({"error": str(error)}, 400)
            return
        env = flow_setup.environment(store.demo)
        if not env["solver_ready"]:
            self.send_json({"error": " ".join(env["solver_problems"])}, 503)
            return
        try:
            if changes.get("refine") is True:
                if setup["mode"] != "steady":
                    self.send_json({"error":"세분화 비교는 정상 해석을 선택하세요."}, 400)
                    return
                case = store.directory / source["id"] / "case"
                method = flow_setup.require_mesh_method(changes.get("mesh_method", store.saved_mesh_method(source)))
                step = (case / "domain.step").read_bytes()
                group = uuid.uuid4().hex[:12]
                runs = []
                for factor in (1.5, 1, 2/3):
                    config = {**setup, "mesh_mm": setup["mesh_mm"]*factor, "mesh_method":method, "refinement_group":group}
                    for key in ("width_cells","height_cells"):
                        if key in config: config[key]=max(2,math.ceil(config[key]/factor))
                    runs.append(store.start(config, step)["id"])
                self.send_json({"ids":runs}, 202)
                return
            if changes.get("flow_sweep_speeds_m_s") is not None:
                if setup["mode"] != "steady":
                    self.send_json({"error": "유량 묶음 실행은 정상 해석에서만 지원합니다."}, 400)
                    return
                raw_speeds = changes["flow_sweep_speeds_m_s"]
                speeds = flow_setup.parse_flow_sweep(raw_speeds)
                raw_labels = changes.get("flow_sweep_labels")
                label_by_speed = {}
                if isinstance(raw_labels, list) and len(raw_labels) == len(raw_speeds):
                    for s_raw, lbl in zip(raw_speeds, raw_labels):
                        if isinstance(s_raw, (int, float)) and isinstance(lbl, str) and lbl.strip():
                            label_by_speed[float(s_raw)] = lbl.strip()
                group = uuid.uuid4().hex[:12]
                base_name = source.get("label") or source["setup"].get("project_name") or source["id"]
                queued = []
                for speed in speeds:
                    item_changes = {
                        k: v for k, v in changes.items()
                        if k not in ("flow_sweep_speeds_m_s", "flow_sweep_labels")
                    }
                    item_changes["inlet_speed_m_s"] = speed
                    item_setup = flow_setup.apply_conditions(source["setup"], item_changes)
                    item_setup["flow_sweep_group"] = group
                    item_setup["_estimate"] = changes.get("_estimate")
                    tag = label_by_speed.get(speed, f"{speed:.3g} m/s")
                    queued.append(store.start_from_mesh(source, item_setup, label=f"{base_name} · {tag}"))
                self.send_json({"ids": [r["id"] for r in queued], "sweep_group": group, "run": queued[0]}, 202)
                return
            run = store.start_from_mesh(source, setup)
        except ValueError as error:
            self.send_json({"error": str(error)}, 400)
            return
        except OSError as error:
            self.send_json({"error": f"실행 폴더를 만들 수 없습니다. {error}"}, 500)
            return
        self.send_json(run, 202)

    def upload_step(self):
        """Store the request body (a raw STEP file) in the project folder and return its id."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if self.headers.get_content_type() != "application/octet-stream":
            self.send_json({"error": "STEP 파일을 그대로 보내야 합니다."}, 415)
            return
        try:
            self.send_json(cad_model.save_step(self.rfile, length))
        except ValueError as error:
            self.send_json({"error": str(error)}, 400)
        except OSError:
            self.send_json({"error": "프로젝트 폴더에 STEP 파일을 저장하지 못했습니다. 디스크 공간을 확인하세요."}, 500)

    def cad_file_request(self):
        """Open / save CAD work files and STEP files through the Windows file dialog (cad_files.py)."""
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = 0
        if self.headers.get_content_type() != "application/json" or not 0 < size <= CAD_REQUEST_LIMIT:
            self.send_json({"error": "요청 형식을 확인하세요."}, 400)
            return
        try:
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError
        except (ValueError, RecursionError):
            self.send_json({"error": "요청 JSON을 읽을 수 없습니다."}, 400)
            return
        if not cad_files.available():
            self.send_json({"error": "이 환경에서는 파일 선택 창을 쓸 수 없습니다."}, 501)
            return
        try:
            result = self.cad_file_action(body)
        except cad_files.Conflict as error:
            self.send_json({"error": str(error), "conflict": True}, 409)
            return
        except cad_files.Lost as error:
            self.send_json({"error": str(error), "lost": True}, 410)
            return
        except cad_files.Busy as error:
            self.send_json({"error": str(error)}, 409)
            return
        except (cad_files.FileError, ValueError) as error:
            self.send_json({"error": str(error)}, 400)
            return
        except OSError as error:
            self.send_json({"error": f"파일을 읽거나 쓰지 못했습니다. 다른 프로그램이 파일을 쓰고 있지 않은지, 디스크 공간이 있는지 확인하세요. ({error.strerror or error})"}, 500)
            return
        self.send_json(result)

    def cad_file_action(self, body):
        route = self.path.rsplit("/", 1)[1]
        if route == "open-project":
            path = cad_files.pick("open", "project")
            if path is None:
                return {"cancelled": True}
            path = cad_files.checked(path, "project", exists=True)
            document, digest, warnings = cad_files.read_project(path)
            token = cad_files.grant(path, "project", digest)
            return {"token": token, "name": path.name, "document": document, "warnings": warnings}
        if route == "save-project":
            document = body.get("document")
            if not isinstance(document, dict):
                raise cad_files.FileError("저장할 CAD 문서가 없습니다.")
            token = None if body.get("saveAs") else body.get("token")
            if token:
                entry = cad_files.granted(token, "project")
                path, expected = entry["path"], entry["sha"]
            else:
                title = str(document.get("projectName") or "").strip()
                name = "".join(ch for ch in title if ch not in '\\/:*?"<>|')[:60] or "part"
                path = cad_files.pick("save", "project", name + ".flowform", cad_files.folder_of(body.get("token")))
                if path is None:
                    return {"cancelled": True}
                path, expected = cad_files.checked(path, "project", exists=False), None
                token = cad_files.grant(path, "project")
            digest = cad_files.write_project(path, document, expected)
            cad_files.remember(token, digest)
            return {"token": token, "name": path.name}
        if route == "import-step":
            path = cad_files.pick("open", "step")
            if path is None:
                return {"cancelled": True}
            path = cad_files.checked(path, "step", exists=True)
            operation, digest = cad_files.import_step(path)
            return {"operation": operation, "name": path.name, "token": cad_files.grant(path, "step", digest)}
        # export-step
        target = body.get("target")
        if target not in ("part", "domain"):
            raise cad_files.FileError("내보낼 대상을 확인하세요.")
        state = cad_model.status()
        if not state["ready"]:
            raise cad_files.FileError(state["message"])
        document = body.get("document")
        data = cad_model.export_step(document, target)
        if body.get("overwrite"):
            entry = cad_files.granted(body.get("token"), "step")
            digest = cad_files.write_step(entry["path"], data, expected_sha=entry["sha"], backup=True)
            cad_files.remember(body["token"], digest)
            return {"name": entry["path"].name, "token": body["token"], "backup": entry["path"].name + ".bak"}
        suggested = ("part" if target == "part" else "fluid-domain") + ".step"
        path = cad_files.pick("save", "step", suggested)
        if path is None:
            return {"cancelled": True}
        path = cad_files.checked(path, "step", exists=False)
        digest = cad_files.write_step(path, data)
        return {"name": path.name, "token": cad_files.grant(path, "step", digest)}

    def cad_request(self):
        if self.headers.get_content_type() != "application/json":
            self.send_json({"error": "CAD 프로젝트를 JSON으로 보내야 합니다."}, 415)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0:
                raise ValueError
        except ValueError:
            self.send_json({"error": "CAD 프로젝트 데이터가 비었습니다."}, 400)
            return
        if size > CAD_REQUEST_LIMIT + (4096 if self.path == "/api/flow/runs" else 0):
            self.send_json({"error": "CAD 프로젝트가 너무 큽니다. 문서에 직접 들어 있는 STEP은 4 MiB까지입니다. STEP 가져오기로 다시 올려 주세요."}, 413)
            return
        try:
            document = json.loads(self.rfile.read(size))
        except (ValueError, RecursionError):
            self.send_json({"error": "CAD 프로젝트 JSON을 읽을 수 없습니다."}, 400)
            return

        state = cad_model.status()
        if not state["ready"]:
            self.send_json({"error": state["message"]}, 503)
            return
        try:
            if self.path == "/api/cad/model":
                result = cad_model.model(document)
            elif self.path == "/api/cad/domain-subtract-preview":
                result = cad_model.preview_domain_subtract(document)
            elif self.path == "/api/flow/domain":
                result = cad_model.flow_domain(document)
                result["serpentine"] = cad_model.serpentine_setup(document)
                if isinstance(document, dict) and "previousPorts" in document:
                    result["ports"] = flow_setup.match_ports(document["previousPorts"], result["domain"]["faces"])
            elif self.path == "/api/flow/runs":
                setup, refs = flow_setup.parse(document)
                setup["_estimate"] = document.get("_estimate")
                store = self.server.flow_runs
                env = flow_setup.environment(store.demo)
                if not env["mesh_ready"] or (not setup["mesh_only"] and not env["ready"]):
                    issues = env["mesh_problems"] + ([] if setup["mesh_only"] else env["problems"])
                    self.send_json({"error": " ".join(issues)}, 503)
                    return
                if setup["mesh_method"] == flow_setup.SNAPPY_METHOD and not env["solver_ready"]:
                    self.send_json({"error": "헥스 도미넌트 메쉬는 WSL의 OpenFOAM v14로 만듭니다. "
                                    + " ".join(env["solver_problems"])}, 503)
                    return
                refine = (list(dict.fromkeys(document.get("refine_refs") or ()))
                          if setup["mesh_method"] == flow_setup.SNAPPY_METHOD else [])
                step, faces = cad_model.flow_domain(document["document"], refs, refine)
                if refine:
                    setup["refined_faces"] = list(faces[-len(refine):])
                setup["inlet"], setup["outlet"] = faces[:2]
                offset = 2
                if setup.get("gdl"):
                    setup["gdl"]["face"] = faces[2]
                    offset = 3
                    flow_setup.gdl_block(setup)  # Rejects an unusable slab before queueing.
                slip_n = len(dict.fromkeys(document.get("slip_refs") or ()))
                free_n = len(dict.fromkeys(document.get("freestream_refs") or ()))
                mg_n = len(dict.fromkeys(document.get("moving_ground_refs") or ()))
                if slip_n:
                    setup["slip_faces"] = list(faces[offset:offset + slip_n])
                offset += slip_n
                if free_n:
                    setup["freestream_faces"] = list(faces[offset:offset + free_n])
                offset += free_n
                if mg_n:
                    setup["moving_ground_faces"] = list(faces[offset:offset + mg_n])
                setup["cad_revision"] = cad_model.revision(document["document"])
                setup["cad_inputs"] = cad_model.step_inputs(document["document"])
                serpentine = cad_model.serpentine_setup(document["document"])
                if serpentine is not None:
                    setup["serpentine"] = serpentine
                setup["project_name"] = str(document["document"].get("projectName") or "CAD 프로젝트")[:80]
                result = store.start(setup, step)
            else:
                target = CAD_EXPORTS[self.path]
                result = cad_model.export_step(document, target)
        except cad_model.CadFeatureReferenceError as error:
            self.send_json({"error": str(error), "operationIndex": error.operation_index}, 400)
            return
        except ValueError as error:
            self.send_json({"error": str(error)}, 400)
            return
        except (OSError, RuntimeError):
            message = ("유동해석 파일을 저장하지 못했습니다." if self.path == "/api/flow/runs"
                       else "CAD 커널이 형상을 처리하는 중 오류가 발생했습니다.")
            self.send_json({"error": message}, 500)
            return

        if self.path in ("/api/cad/model", "/api/cad/domain-subtract-preview", "/api/flow/domain"):
            self.send_json(result)
        elif self.path == "/api/flow/runs":
            self.send_json(result, 202)
        else:
            self.send_data(result, "model/step", filename=f"{target}.step")


class Server(ThreadingHTTPServer):
    # The default of 5 waiting connections refuses part of a page load (about 15 modules at once)
    # while the server is busy reading a large result, which leaves the page blank.
    request_queue_size = 128


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8000, help="loopback port (default: 8000)")
    parser.add_argument("--runs-dir", type=Path, default=ROOT / "runs", help="run archive directory")
    parser.add_argument("--cad-projects-dir", type=Path, default=None,
                        help="project folder for uploaded STEP files (default: cad-projects next to --runs-dir)")
    parser.add_argument("--demo", action="store_true", help="use labeled synthetic data without OpenFOAM")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("--port must be between 0 and 65535")

    try:
        server = Server(("127.0.0.1", args.port), Handler)
        with server:
            configure_runs(server, args.runs_dir, args.demo, cad_projects=args.cad_projects_dir)
            if os.environ.get("FLOWFORM_INSTALLED") == "1" and os.environ.get("FLOWFORM_PROFILE_DIR"):
                profile = Path(os.environ["FLOWFORM_PROFILE_DIR"])
                profile.mkdir(parents=True, exist_ok=True)
                server.update_token = secrets.token_urlsafe(32)
                server.update_lock = Lock()
                server.updating = False
                token_file = profile / "update-service.token"
                temporary = token_file.with_suffix(".tmp")
                temporary.write_text(server.update_token, encoding="ascii")
                temporary.replace(token_file)
            print(f"http://127.0.0.1:{server.server_port}/", flush=True)
            try:
                server.serve_forever()
            finally:
                server.runs.pool.shutdown(wait=False, cancel_futures=True)
                server.flow_runs.pool.shutdown(wait=False, cancel_futures=True)
    except KeyboardInterrupt:
        return
    except OSError as error:
        parser.exit(1, f"서버를 시작할 수 없습니다. {error}\n")


if __name__ == "__main__":
    main()
