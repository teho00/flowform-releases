"""Validate local CAD flow inputs and find available mesh and solver tools."""

import math
import os
import shutil
import subprocess
import sys
from functools import lru_cache
from pathlib import Path


COMMANDS = ("gmshToFoam", "checkMesh", "foamRun", "foamPostProcess",
            "topoSet", "createPatch", "blockMesh", "mergeMeshes", "createNonConformalCouples",
            "surfaceFeatures", "snappyHexMesh", "decomposePar", "reconstructPar")
# CPU runs from this many cells are split over the physical cores (decomposePar,
# mpirun foamRun -parallel, reconstructPar). Measured 2026-11-30 on an i5-12400F
# (steady SIMPLEC, decompose and reconstruct included): 1 → 6 processes took
# 1.85 → 1.26 s at 15k cells, 5.0 → 3.0 s at 32k, 19.0 → 8.8 s at 108k and
# 87 → 50 s at 313k, with the pressure drop equal to 8 digits. Two extra WSL
# start-ups (about a second each) outweigh the gain below about 20k cells.
# channel_ui/run-estimate.js solverProcesses uses the same rule.
PARALLEL_MIN_CELLS = 20_000
# Probe points of a transient run (cfd_case.PROBES), flow.js probePoints.
PROBE_LIMIT = 8
GAS_CONSTANT = 8.314462618
FARADAY_CONSTANT = 96485.33212
STD_PRESSURE_KPA = 101.325
PEMFC_REACTANTS = {
    "humidified_oxygen": (4, 1.0),
    "oxygen": (4, 1.0),
    "humidified_hydrogen": (2, 1.0),
    "hydrogen": (2, 1.0),
    "air": (4, 0.21),
}


def pemfc_stoichiometry(
    fluid_key,
    actual_ml_min,
    temperature_c=20.0,
    pressure_kpa=STD_PRESSURE_KPA,
    vapor_fraction=0.0,
    ref_temp_c=None,
    active_area_cm2=1.0,
    current_density_a_cm2=1.0,
):
    """Same rule as channel_ui/fluid-properties.js pemfcStoichiometry."""
    react = PEMFC_REACTANTS.get(fluid_key)
    if (
        react is None
        or not (active_area_cm2 > 0)
        or not (current_density_a_cm2 > 0)
        or not (pressure_kpa > 0)
        or not (temperature_c > -273.15)
    ):
        return None
    n_elec, y_react = react
    xv = max(0.0, min(0.999999, vapor_fraction if math.isfinite(vapor_fraction) else 0.0))
    current_a = active_area_cm2 * current_density_a_cm2
    n_stoich_mol_s = current_a / (n_elec * FARADAY_CONSTANT * y_react)
    has_ref = ref_temp_c in (0, 20, 25)
    ref_k = (ref_temp_c + 273.15) if has_ref else (temperature_c + 273.15)
    ref_pa = (STD_PRESSURE_KPA * 1000.0) if has_ref else (pressure_kpa * 1000.0)
    stoich_ml_min = n_stoich_mol_s * (GAS_CONSTANT * ref_k / ref_pa) * 60e6
    if not (math.isfinite(actual_ml_min) and actual_ml_min >= 0):
        return None
    n_dry_actual_mol_s = ((actual_ml_min * 1e-6 / 60.0) * (pressure_kpa * 1000.0) / (GAS_CONSTANT * (temperature_c + 273.15))) * (1.0 - xv)
    stoich = n_dry_actual_mol_s / n_stoich_mol_s if n_stoich_mol_s > 0 else None
    utilization = (100.0 / stoich) if stoich and stoich > 0 else None
    return {
        "stoichiometry": stoich,
        "utilization_percent": utilization,
        "stoich_ml_min": stoich_ml_min,
        "current_a": current_a,
    }


def probes_outside(points, bounds):
    """1-based numbers of probe points (mm) outside the mesh bounds (mm:
    xmin, ymin, zmin, xmax, ymax, zmax). Points inside the box can still lie in
    a solid; their values read as missing (cfd_case.UNSET)."""
    return [index for index, point in enumerate(points, 1)
            if any(not bounds[axis] <= point[axis] <= bounds[axis + 3] for axis in range(3))]
# Swept structured hexahedra; "hex-dominant" is the earlier sweep with one
# prism column (shown as "Hex Sweep + 프리즘 (이전 방식)", kept for saved runs).
HEX_MESH_METHODS = ("hex-sweep", "hex-dominant")
# snappyHexMesh: hexahedra-dominant for any shape, optional boundary layers.
# Shown as "Hex Dominant"; meshed in OpenFOAM (WSL), not Gmsh.
SNAPPY_METHOD = "snappy-hex"
MESH_METHODS = (*HEX_MESH_METHODS, SNAPPY_METHOD, "gmsh-tetra", "tetra-hxt")
# API default when a request names no method (the setup screen always does).
DEFAULT_MESH_METHOD = "hex-dominant"
BOUNDARY_LAYERS_DEFAULT = 3
# Curved walls get cells of half the target length by default (user decision 2026-11-30:
# cylinder example −2.6 % pressure drop vs level 0, within 0.02 % of level 2, +11 % cells;
# flat-walled channels are unchanged). Older records without the key were meshed at 0,
# so readers fall back to 0 (app.py, cfd_case.py, cfd_mesh.py). The setup screen default
# must match (channel_ui, A1).
CURVATURE_REFINEMENT_DEFAULT = 1
SURFACE_REFINEMENT_TARGETS = ("curved", "interior", "all")
SURFACE_REFINEMENT_TARGET_DEFAULT = "curved"
# Boundary layer growth: each layer 1.2× the one below. Without a set total
# thickness the outermost layer is 0.3 of the local cell (relative sizes).
LAYER_EXPANSION = 1.2
LAYER_FINAL_RELATIVE = 0.3


def first_layer_mm(setup):
    """First (wall) layer thickness in mm for a snappyHexMesh setup, or None without layers.

    channel_ui/flow.js firstLayerMm uses the same rule.
    """
    layers = setup.get("boundary_layers", 0)
    if not layers:
        return None
    ratio = LAYER_EXPANSION
    total = setup.get("layer_thickness_mm")
    if total is None:
        return LAYER_FINAL_RELATIVE * setup["mesh_mm"] / ratio ** (layers - 1)
    return total * (ratio - 1) / (ratio ** layers - 1)
# Fluid presets (channel_ui/fluid-properties.js FLUIDS) and direct input.
FLUIDS = ("air", "water", "hydrogen", "oxygen", "humidified_hydrogen", "humidified_oxygen",
          "nitrogen", "helium", "carbon_dioxide", "custom")
GPU_BIN_DIR = "/opt/openfoam14/platforms/linux64GccDPInt32Opt/bin"
FOAM_BASHRC = "/opt/openfoam14/etc/bashrc"
_wsl_environment = None
LOAD_WSL_FOAM = f'. {FOAM_BASHRC} >/dev/null && [ "$WM_PROJECT_VERSION" = 14 ]'
# OpenFOAM validates both cwd and -case. Keep both paths ASCII even when
# the Windows project lives under a user-chosen name containing spaces.
WSL_RUN = LOAD_WSL_FOAM + r'''
 || exit 1
case_dir=$(wslpath -a "$1") || exit 1
shift
work=$(mktemp -d /tmp/openfoam-case.XXXXXXXX) || exit 1
trap 'rm -f -- "$work/case" "$work/domain.msh"; rmdir -- "$work"' EXIT
cd -- "$work" || exit 1
ln -s -- "$case_dir" case || exit 1
ln -s -- case/domain.msh domain.msh || exit 1
"$@" -case "$work/case"
'''.lstrip()
# MPI runs keep their processorN parts in a WSL-native folder: on the Windows
# drive (9P) decomposePar and reconstructPar took 6.7 and 12.5 s for 78k cells
# instead of 0.7 and 0.5 s (2026-11-30). system/ and the stopAtFile markers stay
# linked to the Windows case, so controlDict edits and stop requests still apply.
# Actions: prepare (copy the case, run decomposePar; prints the parts folder as
# a Windows path), run (mpirun foamRun), collect (reconstructPar, copy the new
# time folders and postProcessing back), finish (collect, then remove the parts),
# clean (remove the parts of a stopped or failed run).
WSL_PARALLEL = LOAD_WSL_FOAM + r'''
 || exit 1
case_dir=$(wslpath -a "$1") || exit 1
root=/tmp/flowform-parallel
mirror=$root/$2
action=$3
shift 3
if [ "$action" = clean ]; then rm -rf -- "$mirror"; exit 0; fi
link_markers() {
  for marker in flowformStop flowformSegment; do ln -sfn -- "$case_dir/$marker" "$mirror/$marker" || exit 1; done
}
if [ "$action" = prepare ]; then
  mkdir -p -- "$root" || exit 1
  find "$root" -mindepth 1 -maxdepth 1 -mmin +720 -exec rm -rf -- {} + 2>/dev/null
  rm -rf -- "$mirror" && mkdir -p -- "$mirror" || exit 1
  cp -r -- "$case_dir/constant" "$case_dir/0" "$mirror/" || exit 1
  ln -s -- "$case_dir/system" "$mirror/system" || exit 1
  echo "FLOWFORM_PARTS $(wslpath -w "$mirror")"
fi
cd -- "$mirror" || exit 1
[ "$action" = run ] && link_markers
"$@" -case "$mirror" || exit $?
if [ "$action" = collect ] || [ "$action" = finish ]; then
  for folder in [0-9]*; do
    [ -d "$folder" ] && [ "$folder" != 0 ] || continue
    cp -r -- "$folder" "$case_dir/" && rm -rf -- "$folder" || exit 1
  done
  if [ -d postProcessing ]; then cp -r -- postProcessing "$case_dir/" || exit 1; fi
fi
if [ "$action" = finish ]; then cd / && rm -rf -- "$mirror"; fi
exit 0
'''.lstrip()


@lru_cache(maxsize=1)
def gmsh_available():
    try:
        return subprocess.run(
            [sys.executable, "-c", "import gmsh"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=8, check=False,
        ).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def wsl_distribution_args():
    distribution = os.environ.get("FLOWFORM_WSL_DISTRO")
    return ["--distribution", distribution] if distribution else []


def wsl_solver(*, refresh=False):
    """Reuse a successful probe unless the user asks for a live check."""
    global _wsl_environment
    if refresh:
        _wsl_environment = None
    if _wsl_environment is not None:
        return _wsl_environment
    wsl = shutil.which("wsl.exe")
    if wsl is None:
        return None
    # The Windows GPU installer records a tested local installation. This also
    # avoids blocking the setup screen on repeated WSL startup probes.
    installed_profile = os.environ.get("FLOWFORM_PROFILE_DIR")
    local_app_data = os.environ.get("LOCALAPPDATA")
    profile = Path(installed_profile) if installed_profile else (
        Path(local_app_data) / "FlowForm" if local_app_data else None
    )
    if not refresh and profile is not None and os.environ.get("FLOWFORM_WSL_DISTRO") in (None, "Ubuntu-24.04"):
        gpu_ready = (profile / "openfoam14-gpu.ready").is_file()
        cpu_ready = installed_profile and (profile / "openfoam14-cpu.ready").is_file()
        if gpu_ready or cpu_ready:
            _wsl_environment = ({name: f"{GPU_BIN_DIR}/{name}" for name in COMMANDS}, gpu_ready)
            return _wsl_environment
    options = {
        "stdin": subprocess.DEVNULL, "stdout": subprocess.PIPE, "stderr": subprocess.DEVNULL,
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0), "timeout": 10, "check": False,
    }
    try:
        distributions = subprocess.run([wsl, "--list", "--quiet"], **options)
        if distributions.returncode or not distributions.stdout.strip(b"\x00\r\n\t "):
            return None
        probe = LOAD_WSL_FOAM + (
            ' && for command in "$@"; do command -v "$command" || exit 1; done'
            ' && if [[ -r "$FOAM_USER_LIBBIN/libflowformGpuPressure.so" && -c /dev/dxg ]];'
            ' then echo gpu-pressure-ready; fi'
        )
        result = subprocess.run([wsl, *wsl_distribution_args(), "--cd", "/", "--exec", "bash", "-c", probe, "openfoam", *COMMANDS], **options)
    except (OSError, subprocess.TimeoutExpired):
        return None
    lines = result.stdout.decode("utf-8", errors="replace").splitlines()
    gpu_ready = lines[-1:] == ["gpu-pressure-ready"]
    paths = lines[:-1] if gpu_ready else lines
    if result.returncode or len(paths) != len(COMMANDS) or not all(path.startswith("/") for path in paths):
        return None
    _wsl_environment = (dict(zip(COMMANDS, paths)), gpu_ready and os.environ.get("FLOWFORM_WSL_GPU_DISABLED") != "1")
    return _wsl_environment


def environment(demo, *, refresh=False):
    if refresh:
        gmsh_available.cache_clear()
    version = os.environ.get("WM_PROJECT_VERSION") or None
    commands = {name: shutil.which(name) for name in COMMANDS}
    mesh_problems = [] if gmsh_available() else [
        "Gmsh를 불러올 수 없습니다. README의 유동해석 설치 방법을 확인하세요."
    ]
    solver_problems = []
    if demo:
        solver_problems.append("이 서버는 시험 모드입니다. 실제 해석은 --demo 없이 시작하세요.")
    if version != "14":
        solver_problems.append(f"OpenFOAM Foundation v14를 불러오세요. source {FOAM_BASHRC}")
    solver_problems.extend(f"PATH에서 {name} 명령을 찾을 수 없습니다." for name, path in commands.items() if not path)
    gpu_ready = False
    backend = "native" if not solver_problems else None
    if backend is None and os.name == "nt" and not demo:
        wsl_environment = wsl_solver(refresh=refresh) if refresh else wsl_solver()
        if wsl_environment is not None:
            commands, gpu_ready = wsl_environment
            backend, version = "wsl", "14"
            solver_problems = []
        else:
            solver_problems = ["WSL에서 OpenFOAM Foundation v14를 찾지 못했습니다." + (
                " 시작 메뉴의 'FlowForm - OpenFOAM setup'을 실행하면 WSL·Ubuntu·OpenFOAM을 차례로 설치합니다"
                "(Windows 재시작이 필요하면 재시작 후 자동으로 이어집니다)."
                if os.environ.get("FLOWFORM_INSTALLED") == "1" else ""
            )]
    return {
        "version": version, "commands": commands, "solver_ready": backend is not None,
        "solver_backend": backend, "solver_problems": solver_problems,
        "ready": backend is not None and not mesh_problems, "problems": solver_problems,
        "mesh_ready": not mesh_problems, "mesh_problems": mesh_problems,
        "gpu_pressure_ready": gpu_ready, "contour_save_count": True,
        # MPI rule for the run estimate (solver_processes, run-estimate.js solverProcesses).
        "solver_cores": solver_cores(wsl=backend == "wsl"), "parallel_min_cells": PARALLEL_MIN_CELLS,
        "min_cells_per_process": MIN_CELLS_PER_PROCESS, "hybrid_cpu": hybrid_cpu(),
    }


def hybrid_cpu():
    """True on a CPU with performance and efficiency cores (Windows only)."""
    cores = windows_cores() if os.name == "nt" else None
    return bool(cores and cores[1] < cores[0])


def solver_command(environment, case, name, *arguments):
    executable = environment["commands"][name]
    if environment["solver_backend"] == "wsl":
        wsl = shutil.which("wsl.exe")
        if wsl is None:
            raise RuntimeError("WSL 실행 파일을 찾을 수 없습니다.")
        return [wsl, *wsl_distribution_args(), "--cd", "/", "--exec", "bash", "-c", WSL_RUN, "openfoam", str(case), executable, *arguments]
    return [executable, *arguments]


PARTS_LINE = "FLOWFORM_PARTS "


def parallel_command(environment, case, run_id, action, name=None, *arguments, processes=None):
    """One step of an MPI run: action prepare (decomposePar), run (with `processes`:
    mpirun ... -parallel), collect or finish (reconstructPar), clean; see WSL_PARALLEL.

    In WSL the parts live in /tmp/flowform-parallel/<run_id>; the prepare step
    prints PARTS_LINE and their Windows path. A native OpenFOAM keeps them in the
    case, where clean has nothing to run (None).
    """
    wsl = environment["solver_backend"] == "wsl"
    if name is None and not wsl:
        return None
    argv = [environment["commands"][name], *arguments] if name else []
    if processes:
        # The WSL default user is root; mpirun is on PATH once OpenFOAM is loaded.
        launcher = ["mpirun", "--allow-run-as-root"] if wsl else [shutil.which("mpirun") or "mpirun"]
        argv = [*launcher, "-np", str(processes), *argv, "-parallel"]
    if not wsl:
        return argv
    executable = shutil.which("wsl.exe")
    if executable is None:
        raise RuntimeError("WSL 실행 파일을 찾을 수 없습니다.")
    return [executable, *wsl_distribution_args(), "--cd", "/", "--exec", "bash", "-c", WSL_PARALLEL, "openfoam",
            str(case), run_id, action, *argv]


def core_relationships(buffer):
    """EfficiencyClass of each physical core in a GetLogicalProcessorInformationEx
    (RelationProcessorCore) buffer: SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX is
    Relationship (DWORD), Size (DWORD), then PROCESSOR_RELATIONSHIP whose bytes
    are Flags and EfficiencyClass."""
    classes, offset = [], 0
    while offset + 10 <= len(buffer):
        relationship = int.from_bytes(buffer[offset:offset + 4], "little")
        size = int.from_bytes(buffer[offset + 4:offset + 8], "little")
        if size <= 0:
            break
        if relationship == 0:
            classes.append(buffer[offset + 9])
        offset += size
    return classes


def performance_cores(classes):
    """Cores for MPI on a hybrid CPU: only the highest efficiency class (performance
    cores). Every rank waits for the slowest one at each solver step, so a rank on
    an efficiency core holds back the whole run. Equal classes: every core."""
    return classes.count(max(classes)) if classes else 0


@lru_cache(maxsize=1)
def windows_cores():
    """(physical cores, performance cores) as Windows sees them, or None."""
    try:
        import ctypes
        kernel = ctypes.windll.kernel32
        size = ctypes.c_ulong(0)
        kernel.GetLogicalProcessorInformationEx(0, None, ctypes.byref(size))
        buffer = ctypes.create_string_buffer(size.value)
        if not size.value or not kernel.GetLogicalProcessorInformationEx(0, buffer, ctypes.byref(size)):
            return None
        classes = core_relationships(buffer.raw[:size.value])
        return (len(classes), performance_cores(classes)) if classes else None
    except (OSError, AttributeError, ValueError):
        return None


def cpuinfo_cores(text):
    """Distinct (physical id, core id) pairs in /proc/cpuinfo, the cores Open MPI
    gives a slot each (mpirun without --oversubscribe fails past them)."""
    pairs, physical = set(), None
    for line in text.splitlines():
        key, _, value = line.partition(":")
        if key.strip() == "physical id":
            physical = value.strip()
        elif key.strip() == "core id":
            pairs.add((physical, value.strip()))
    return len(pairs)


@lru_cache(maxsize=1)
def physical_cores():
    """Cores for the solver on this machine (CFD gains little from hyper-threads):
    Windows performance cores, or /proc/cpuinfo cores within this process's CPUs."""
    count = getattr(os, "cpu_count", None)
    logical = (count() if count else None) or 1
    if os.name == "nt":
        cores = windows_cores()
        if cores and 0 < cores[1] <= logical:
            return cores[1]
        return logical
    try:
        allowed = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        allowed = logical
    try:
        cores = cpuinfo_cores(Path("/proc/cpuinfo").read_text())
    except OSError:
        cores = 0
    return max(1, min(cores, allowed) if cores else allowed)


# WSL can be limited below the Windows count (.wslconfig processors=N); mpirun
# then has fewer slots than Windows cores and refuses to start (HANDOFF P4).
WSL_CORES = 'nproc; cat /proc/cpuinfo'
_wsl_cores = None


def wsl_cores():
    """Cores mpirun can use inside WSL: /proc/cpuinfo cores, at most `nproc`.
    None when WSL does not answer (not cached, so a later call tries again)."""
    global _wsl_cores
    if _wsl_cores is not None:
        return _wsl_cores
    wsl = shutil.which("wsl.exe")
    if wsl is None:
        return None
    try:
        result = subprocess.run(
            [wsl, *wsl_distribution_args(), "--cd", "/", "--exec", "bash", "-c", WSL_CORES],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=10, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    text = result.stdout.decode("utf-8", errors="replace")
    first, _, cpuinfo = text.partition("\n")
    if result.returncode or not first.strip().isdigit():
        return None
    allowed = int(first)
    cores = cpuinfo_cores(cpuinfo)
    _wsl_cores = max(1, min(cores, allowed) if cores else allowed)
    return _wsl_cores


def solver_cores(wsl=False):
    """Cores the solver may use: physical_cores, capped by what WSL offers when
    the solver runs there."""
    cores = physical_cores()
    if wsl:
        inside = wsl_cores()
        if inside:
            cores = min(cores, inside)
    return cores


# Each process keeps at least this many cells. The i5-12400F was still faster with
# 6 processes than 4 at 14,836 cells, about 2,500 cells each (README "CPU 병렬
# 계산", tools/bench/par.sh); with more cores a small mesh stops splitting further.
# run-estimate.js solverProcesses gets it from the environment.
MIN_CELLS_PER_PROCESS = 2_500


def solver_processes(setup, cells, cores=None):
    """MPI processes for a run: up to the solver cores for large CPU runs, else 1.

    GDL runs (non-conformal couples) split by cell count like other CPU runs.
    The GPU pressure module stays on one process (HANDOFF P2).
    """
    requested = setup.get("solver_processes")
    if setup.get("compute_backend", "cpu") != "cpu":
        return 1
    cores = cores or physical_cores()
    if requested:
        return max(1, min(int(requested), cores))
    if cells < PARALLEL_MIN_CELLS or cores <= 1:
        return 1
    return max(1, min(cores, cells // MIN_CELLS_PER_PROCESS))


def number(body, field, label, *, minimum=None, maximum=None):
    value = body.get(field)
    if type(value) not in (int, float) or abs(value) > 1e100 or not math.isfinite(value):
        raise ValueError(f"{label}에 유효한 숫자를 입력하세요.")
    if minimum is not None and value < minimum:
        raise ValueError(f"{label}은 {minimum:g} 이상이어야 합니다.")
    if maximum is not None and value > maximum:
        raise ValueError(f"{label}은 {maximum:g} 이하여야 합니다.")
    return float(value)


def parse_conditions(body):
    mode, fluid = body.get("mode"), body.get("fluid")
    if mode not in ("steady", "transient"):
        raise ValueError("정상 또는 비정상 해석을 선택하세요.")
    if fluid not in FLUIDS:
        raise ValueError("유체 종류를 선택하세요.")
    outlet_mode = body.get("outlet_mode", "target")
    if outlet_mode not in ("ambient", "target"):
        raise ValueError("출구 경계조건을 선택하세요.")
    setup = {
        "mode": mode, "fluid": fluid,
        "rho": number(body, "rho", "밀도 (kg/m³)", minimum=1e-9),
        "mu": number(body, "mu", "동적 점도 (Pa·s)", minimum=1e-15),
        "inlet_speed_m_s": number(body, "inlet_speed_m_s", "입구 속도 (m/s)", minimum=0),
        "outlet_pressure_pa": 0.0 if outlet_mode == "ambient" else number(
            body, "outlet_pressure_pa", "출구 게이지 압력 (Pa)"),
        "end_time_s": None, "time_step_s": None,
    }
    compute = body.get("compute_backend", "cpu")
    if compute not in ("cpu", "gpu-pressure"):
        raise ValueError("해석 계산 장치를 선택하세요.")
    if "compute_backend" in body:
        setup["compute_backend"] = compute
    # Optional fixed MPI process count (validation runs); otherwise solver_processes decides.
    if body.get("solver_processes") is not None:
        processes = body["solver_processes"]
        if type(processes) is not int or not 1 <= processes <= 64:
            raise ValueError("계산 프로세스 수는 1에서 64 사이의 정수로 입력하세요.")
        setup["solver_processes"] = processes
    if "outlet_mode" in body:
        setup["outlet_mode"] = outlet_mode
    if "flow_model" in body:
        if body["flow_model"] not in FLOW_MODELS:
            raise ValueError("유동 모델은 Laminar(층류) 또는 k-ω SST(난류)를 선택하세요.")
        setup["flow_model"] = body["flow_model"]
    if "convection_scheme" in body:
        if body["convection_scheme"] not in CONVECTION_SCHEMES:
            raise ValueError("대류항 기법은 upwind(1차) 또는 linearUpwind(2차)를 선택하세요.")
        setup["convection_scheme"] = body["convection_scheme"]
    for key, label, minimum in (
        ("temperature_c", "기준 온도 (°C)", -273.149),
        ("reference_pressure_kpa", "기준 절대압 (kPa)", 1e-9),
        ("humidifier_temperature_c", "가습기 온도 (°C)", 0.01),
    ):
        if key in body and body[key] is not None:
            setup[key] = number(body, key, label, minimum=minimum)
    if body.get("vapor_mole_fraction") is not None:
        setup["vapor_mole_fraction"] = number(body, "vapor_mole_fraction", "수증기 몰분율", minimum=0, maximum=0.999999)
    if body.get("inlet_flow_basis") is not None:
        if body["inlet_flow_basis"] not in ("dry", "actual"):
            raise ValueError("유량 기준은 건조 가스 기준 또는 입력 그대로를 선택하세요.")
        setup["inlet_flow_basis"] = body["inlet_flow_basis"]
    if "inlet_flow_ref_c" in body and body["inlet_flow_ref_c"] not in (None, ""):
        ref_c = body["inlet_flow_ref_c"]
        if type(ref_c) not in (int, float) or ref_c not in (0, 20, 25):
            raise ValueError("표준상태 기준 온도는 0, 20 또는 25 °C 중에서 선택하세요.")
        setup["inlet_flow_ref_c"] = int(ref_c)
    if body.get("pemfc_active_area_cm2") is not None or body.get("pemfc_current_density_a_cm2") is not None:
        area_cm2 = number(body, "pemfc_active_area_cm2", "활성면적 (cm²)", minimum=1e-6)
        j_a_cm2 = number(body, "pemfc_current_density_a_cm2", "전류밀도 (A/cm²)", minimum=1e-6)
        setup["pemfc"] = {"active_area_cm2": area_cm2, "current_density_a_cm2": j_a_cm2}
    if "inlet_kind" in body or "inlet_unit" in body:
        kind, unit = body.get("inlet_kind"), body.get("inlet_unit")
        units = {"speed": ("m/s", "km/h", "cm/s", "mm/s"), "flow": ("mL/min", "L/min", "mL/s", "m³/s")}
        if not isinstance(kind, str) or unit not in units.get(kind, ()):
            raise ValueError("입구 조건과 단위를 확인하세요.")
        setup.update(inlet_kind=kind, inlet_unit=unit)
    if mode == "transient":
        if body.get("live") is True:
            setup["live"] = True
        end = number(body, "end_time_s", "해석 종료 시간 (s)", minimum=1e-9)
        count = body.get("step_count")
        step_mode = body.get("time_step_mode", "fixed" if count is not None else "adaptive")
        if step_mode not in ("adaptive", "fixed") or (step_mode == "fixed" and count is None):
            raise ValueError("시간 간격 방식과 스텝 수를 확인하세요.")
        if count is not None:
            if type(count) is not int or not 1 <= count <= 100_000:
                raise ValueError("시간 스텝 수는 1~100,000 사이의 정수로 입력하세요.")
            step = end / count
            if step < 1e-9:
                raise ValueError("계산 시간 간격은 1 ns 이상이어야 합니다.")
            setup["step_count" if step_mode == "fixed" else "requested_step_count"] = count
        else:
            step = number(body, "time_step_s", "시간 간격 (s)", minimum=1e-9, maximum=end)
        if count is None and end / step > 100_000:
            raise ValueError("비정상 해석은 최대 100,000 시간 단계까지 설정할 수 있습니다.")
        setup["time_step_mode"] = step_mode
        fixed_steps = step_mode == "fixed"
        start = number({"start": body.get("save_start_s", 0)}, "start", "컨투어 저장 시작 시각 (s)", minimum=0)
        if start >= end:
            raise ValueError("컨투어 저장 시작 시각은 종료 시각보다 작게 입력하세요.")
        if start:
            setup["save_start_s"] = start
        first_step = max(1, math.ceil(start / step - 1e-9)) if fixed_steps else None
        save_count = body.get("save_count")
        if save_count is not None:
            if type(save_count) is not int or not 1 <= save_count <= 200:
                raise ValueError("컨투어 저장 개수는 1~200 사이의 정수로 입력하세요.")
            if fixed_steps and save_count > count - first_step + 1:
                raise ValueError("컨투어 저장 개수는 저장 시작 이후의 고정 솔버 스텝 수 이하여야 합니다.")
            if save_count > 1 and (end - start) / (save_count - int(bool(start))) < 1e-9:
                raise ValueError("컨투어 저장 시점 사이의 간격은 1 ns 이상이어야 합니다.")
            if body.get("save_interval_s") is not None:
                raise ValueError("컨투어 저장 개수와 저장 간격 중 하나를 지정하세요.")
            setup["save_count"] = save_count
        video_seconds = body.get("video_seconds")
        video_fps = body.get("video_fps")
        if video_seconds is not None:
            setup["video_seconds"] = number({"v": video_seconds}, "v", "영상 길이 (s)", minimum=1, maximum=60)
        if video_fps is not None:
            if type(video_fps) is not int or video_fps not in (15, 24, 30):
                raise ValueError("타겟 FPS는 15, 24, 30 중 하나로 선택하세요.")
            setup["video_fps"] = video_fps
        if body.get("save_vorticity"):
            setup["save_vorticity"] = True
        if "max_courant" in body and body["max_courant"] is not None:
            if fixed_steps:
                raise ValueError("최대 쿠랑 수(Max Courant)는 자동(Adaptive) 시간 간격 방식에서만 지정할 수 있습니다.")
            setup["max_courant"] = number(body, "max_courant", "최대 쿠랑 수 (maxCo)", minimum=0.1, maximum=2.0)
        if body.get("init_from_steady") is True:
            setup["init_from_steady"] = True
        if body.get("save_interval_s") is not None:
            interval = number(body,"save_interval_s","결과 저장 간격 (s)",minimum=1e-9,maximum=end)
            span = end - (first_step * step if fixed_steps and start else start)
            if math.ceil(span / interval - 1e-9) + int(bool(start)) > 200:
                raise ValueError("결과 저장 간격을 늘려 200개 이하의 시점으로 지정하세요.")
            if fixed_steps and not math.isclose(interval / step, round(interval / step), abs_tol=1e-7):
                raise ValueError("저장 간격을 계산 시간 간격의 정수배로 입력하세요.")
            setup["save_interval_s"] = interval
        schedule = body.get("flow_schedule", [])
        if not isinstance(schedule,list) or len(schedule)>100:
            raise ValueError("유량 표는 최대 100행입니다.")
        last = -1
        for entry in schedule:
            if not isinstance(entry,dict): raise ValueError("유량 표의 시간과 유량을 확인하세요.")
            t = number(entry,"time_s","변경 시각",minimum=0,maximum=end)
            number(entry,"ml_min","입구 유량",minimum=0)
            if t <= last or t >= end: raise ValueError("변경 시각을 종료 시간보다 작게, 증가하는 순서로 입력하세요.")
            if fixed_steps and not math.isclose(t / step, round(t / step), abs_tol=1e-7):
                raise ValueError("유량 변경 시각을 계산 시간 간격의 정수배로 입력하세요.")
            last = t
        if schedule: setup["flow_schedule"] = schedule
        points = body.get("probe_points_mm") or []
        if not isinstance(points, list):
            raise ValueError("관찰 점은 [x, y, z] 좌표(mm)의 목록으로 보내세요.")
        if len(points) > PROBE_LIMIT:
            raise ValueError(f"관찰 점은 최대 {PROBE_LIMIT}개까지 지정할 수 있습니다.")
        for index, point in enumerate(points, 1):
            if (not isinstance(point, list) or len(point) != 3
                    or any(type(v) not in (int, float) or not math.isfinite(v) or abs(v) > 1e6 for v in point)):
                raise ValueError(f"관찰 점 {index}의 x, y, z 좌표(mm)를 숫자 세 개로 입력하세요.")
        if points: setup["probe_points_mm"] = [[float(v) for v in point] for point in points]
        if start or schedule or save_count or setup.get("save_interval_s"): setup["live"] = True
        setup.update(end_time_s=end, time_step_s=step)
    return setup


def require_mesh_method(method):
    if method not in MESH_METHODS:
        raise ValueError("지원하지 않는 메쉬 방식입니다.")
    return method


def contour_times(setup):
    end, dt = setup["end_time_s"], setup["time_step_s"]
    steps, count = setup.get("step_count"), setup.get("save_count")
    start = setup.get("save_start_s", 0)
    if start:
        interval = setup.get("save_interval_s")
        if steps:
            first = min(steps, max(1, math.ceil(start / dt - 1e-9)))
            if interval is not None:
                return [*(i * dt for i in range(first, steps, round(interval / dt))), end]
            count = count or min(20, steps - first + 1)
            if count == 1:
                return [end]
            return [*((first + round(i * (steps - first) / (count - 1))) * dt
                      for i in range(count - 1)), end]
        span = end - start
        if interval is not None:
            return [*(start + i * interval for i in range(math.ceil(span / interval - 1e-9))), end]
        count = count or min(20, math.floor(span / dt) + 1)
        if count == 1:
            return [end]
        return [*(start + i * span / (count - 1) for i in range(count - 1)), end]
    if count:
        # Fixed time stepping can only store at an actual solver step.
        times = [round(i * steps / count) * dt if steps else (i / count) * end for i in range(1, count)]
        return [*times, end]

    segments = min(20, max(1, math.ceil(end / dt)))
    interval = setup.get("save_interval_s", end / segments)
    if steps and "save_interval_s" not in setup:
        interval = math.ceil(steps / segments) * dt
    return [*(i * interval for i in range(1, math.ceil(end / interval - 1e-9))), end]


def parse(body):
    if not isinstance(body, dict) or not isinstance(body.get("document"), dict):
        raise ValueError("현재 CAD 프로젝트를 전송하세요.")
    inlet, outlet = body.get("inlet_ref"), body.get("outlet_ref")
    if not isinstance(inlet, str) or not isinstance(outlet, str) or inlet == outlet:
        raise ValueError("입구와 출구에 서로 다른 평면을 선택하세요.")
    mesh_only = body.get("mesh_only", False)
    if type(mesh_only) is not bool:
        raise ValueError("실행 방식이 올바르지 않습니다.")
    setup = parse_conditions(body)
    setup["mesh_method"] = require_mesh_method(body.get("mesh_method", DEFAULT_MESH_METHOD))
    if setup["mesh_method"] == SNAPPY_METHOD:
        refinement = body.get("curvature_refinement", CURVATURE_REFINEMENT_DEFAULT)
        if type(refinement) is not int or not 0 <= refinement <= 3:
            raise ValueError("표면 세분화는 0~3 사이의 정수로 입력하세요.")
        setup["curvature_refinement"] = refinement
        target = body.get("surface_refinement_target") or SURFACE_REFINEMENT_TARGET_DEFAULT
        if target not in SURFACE_REFINEMENT_TARGETS:
            raise ValueError("표면 세분화 대상이 올바르지 않습니다.")
        setup["surface_refinement_target"] = target
        layers = body.get("boundary_layers", BOUNDARY_LAYERS_DEFAULT)
        if type(layers) is not int or not 0 <= layers <= 10:
            raise ValueError("경계층 수는 0~10 사이의 정수로 입력하세요.")
        setup["boundary_layers"] = layers
        if body.get("layer_thickness_mm") is not None:
            setup["layer_thickness_mm"] = number(body, "layer_thickness_mm", "경계층 전체 두께 (mm)",
                                                 minimum=0.0001, maximum=10)
        edges = body.get("body_edge_refinement", False)
        if type(edges) is not bool:
            raise ValueError("물체 모서리 보강 설정이 올바르지 않습니다.")
        if edges:
            setup["body_edge_refinement"] = True
        box = body.get("refinement_box")
        if box is not None:
            if not isinstance(box, dict):
                raise ValueError("후류 세분화 박스 설정이 올바르지 않습니다.")
            lo, hi = box.get("min_mm"), box.get("max_mm")
            if (not isinstance(lo, list) or not isinstance(hi, list) or len(lo) != 3 or len(hi) != 3
                    or any(type(v) not in (int, float) or not math.isfinite(v) or abs(v) > 1e6 for v in (*lo, *hi))):
                raise ValueError("후류 세분화 박스의 최소·최대 좌표(mm)를 숫자 세 개씩 입력하세요.")
            if any(a >= b for a, b in zip(lo, hi)):
                raise ValueError("후류 세분화 박스의 최대 좌표는 최소 좌표보다 커야 합니다.")
            level = box.get("level", 1)
            if type(level) is not int or not 1 <= level <= 3:
                raise ValueError("후류 세분화 박스 단계는 1~3 사이의 정수로 입력하세요.")
            setup["refinement_box"] = {
                "min_mm": [float(v) for v in lo],
                "max_mm": [float(v) for v in hi],
                "level": level,
            }
    if setup["mesh_method"] in HEX_MESH_METHODS:
        for key in ("width_cells", "height_cells"):
            if body.get(key) is not None:
                count = body[key]
                if type(count) is not int or not 2 <= count <= 512:
                    raise ValueError("단면 분할 수는 2~512 정수로 입력하세요.")
                setup[key] = count
    setup.update(mesh_only=mesh_only, mesh_mm=number(body, "mesh_mm", "목표 메쉬 크기 (mm)", minimum=0.0001))
    def parse_ref_list(key, label):
        raw = body.get(key) or []
        if not isinstance(raw, list) or any(not isinstance(ref, str) for ref in raw):
            raise ValueError(f"{label} 목록이 올바르지 않습니다.")
        return list(dict.fromkeys(raw))

    slip_refs = parse_ref_list("slip_refs", "미끄럼 외벽")
    freestream_refs = parse_ref_list("freestream_refs", "자유류 경계")
    moving_ground_refs = parse_ref_list("moving_ground_refs", "움직이는 바닥")
    ports_used = {inlet, outlet}
    roles_used = set()
    for refs_group, label in (
        (slip_refs, "미끄럼 외벽"),
        (freestream_refs, "자유류 경계"),
        (moving_ground_refs, "움직이는 바닥"),
    ):
        if any(ref in ports_used for ref in refs_group):
            raise ValueError(f"{label}은(는) 입구·출구와 다른 면을 선택하세요.")
        if any(ref in roles_used for ref in refs_group):
            raise ValueError("한 면에는 한 가지 역할만 지정할 수 있습니다.")
        roles_used.update(refs_group)
    used = ports_used | roles_used
    if setup["mesh_method"] == SNAPPY_METHOD and any(ref in used for ref in parse_ref_list("refine_refs", "세분화 면")):
        raise ValueError("세분화 면은 입구·출구·미끄럼·자유류·움직이는 바닥이 아닌 벽에서 선택하세요.")
    raw_ground_speed = body.get("ground_speed_m_s")
    if moving_ground_refs or raw_ground_speed not in (None, ""):
        setup["ground_speed_m_s"] = (
            setup["inlet_speed_m_s"] if raw_ground_speed in (None, "")
            else number(body, "ground_speed_m_s", "바닥 속도 (m/s)", minimum=0)
        )
    extra_refs = (*slip_refs, *freestream_refs, *moving_ground_refs)
    gdl = parse_gdl(body.get("gdl"))
    if gdl is None:
        return setup, (inlet, outlet, *extra_refs)
    if gdl["ref"] in used:
        raise ValueError("GDL 접촉 면은 입구·출구 및 다른 경계 역할과 다른 면을 선택하세요.")
    setup["gdl"] = gdl
    check_gdl(setup)
    return setup, (inlet, outlet, gdl["ref"], *extra_refs)


# Gas diffusion layer as a Darcy porous slab on one side of the channels.
# Defaults: a compressed carbon-paper GDL (typical literature values).
GDL_DEFAULTS = {"thickness_mm": 0.2, "permeability_in_plane_m2": 1e-11,
                "permeability_through_m2": 5e-12, "layers": 8}
# Layers are graded towards the channel: the first cell is this many times
# thinner than the last. Measured 2026-11-28 on a 2 × 1 mm duct: uniform
# layers moved the wall half a cell into the GDL (pressure drop −5 %), this
# grading left −0.7 % for an impermeable GDL.
GDL_GRADING = 10
GDL_CELL_LIMIT = 300_000
GDL_PATCHES = ("channelCouple", "gdlCouple", "gdlCatalyst", "gdlSides")


def parse_gdl(value):
    """GDL request from the setup form, or None when the layer is off."""
    if value is None or value is False:
        return None
    if not isinstance(value, dict) or not isinstance(value.get("ref"), str) or not value["ref"]:
        raise ValueError("GDL을 넣으려면 유로가 GDL과 맞닿는 면을 선택하세요.")
    layers = value.get("layers", GDL_DEFAULTS["layers"])
    if type(layers) is not int or not 3 <= layers <= 40:
        raise ValueError("GDL 두께 방향 셀 수는 3~40 사이의 정수로 입력하세요.")
    return {
        "ref": value["ref"][:64],
        "thickness_mm": number(value, "thickness_mm", "GDL 두께 (mm)", minimum=0.01, maximum=5),
        "permeability_in_plane_m2": number(value, "permeability_in_plane_m2", "GDL 면 방향 투과도 (m²)",
                                           minimum=1e-16, maximum=1e-6),
        "permeability_through_m2": number(value, "permeability_through_m2", "GDL 두께 방향 투과도 (m²)",
                                          minimum=1e-16, maximum=1e-6),
        "layers": layers,
    }


def check_gdl(setup):
    """Conditions the porous GDL coupling supports."""
    if not setup.get("gdl"):
        return
    if flow_model(setup) != "laminar":
        raise ValueError("GDL 다공층은 층류 해석에서만 계산할 수 있습니다. 유동 모델을 Laminar로 바꾸세요.")
    if setup.get("compute_backend") == "gpu-pressure":
        raise ValueError("GDL 다공층은 CPU 계산 장치로 실행하세요. GPU 압력 모듈은 비정합 연결을 지원하지 않습니다.")


AXES = "xyz"


def gdl_block(setup):
    """Axis-aligned GDL slab on the selected channel face's plane.

    The slab covers the in-plane bounds of every fluid face on that plane
    (all channel openings, so the lands between them too) and extends
    outward from the fluid by the GDL thickness. Returns the blockMesh
    geometry in mm: (normal axis, outward sign, plane, lower, upper corners,
    cell counts).
    """
    gdl = setup["gdl"]
    face = gdl.get("face") or {}
    normal = face.get("normal")
    if not (isinstance(normal, list) and len(normal) == 3):
        raise ValueError("GDL 접촉 면의 방향을 읽을 수 없습니다. 면을 다시 선택하세요.")
    axis = max(range(3), key=lambda i: abs(normal[i]))
    if abs(abs(normal[axis]) - 1) > 1e-6:
        raise ValueError("GDL 접촉 면은 X, Y, Z 축 중 하나에 수직인 평면이어야 합니다.")
    sign = 1 if normal[axis] > 0 else -1
    bounds = face.get("plane_bounds_mm") or face.get("bounds_mm")
    if not (isinstance(bounds, list) and len(bounds) == 6):
        raise ValueError("GDL 접촉 면의 범위를 읽을 수 없습니다. 면을 다시 선택하세요.")
    plane = face["center_mm"][axis]
    thickness = gdl["thickness_mm"]
    lower, upper = list(bounds[:3]), list(bounds[3:])
    lower[axis], upper[axis] = (plane, plane + thickness) if sign > 0 else (plane - thickness, plane)
    size = setup["mesh_mm"]
    counts = [gdl["layers"] if i == axis else max(1, math.ceil(round((upper[i] - lower[i]) / size, 8)))
              for i in range(3)]
    if any(upper[i] - lower[i] <= 0 for i in range(3) if i != axis):
        raise ValueError("GDL 접촉 면이 평면 영역을 이루지 않습니다.")
    if math.prod(counts) > GDL_CELL_LIMIT:
        raise ValueError(f"GDL 메쉬가 {math.prod(counts):,}셀로 너무 큽니다. 목표 메쉬 길이를 키우거나 GDL 셀 수를 줄이세요.")
    return {"axis": axis, "sign": sign, "plane": plane, "lower": lower, "upper": upper, "counts": counts}


PORT_ROLES = ("inlet", "outlet")
PORT_PARALLEL = 0.999
PORT_CLEAR_RATIO = 2.0
PORT_MAX_SHIFT = 0.25


def port_face(value):
    """A saved inlet or outlet face, or None when the record is unusable."""
    if not isinstance(value, dict):
        return None
    ref, center, normal = value.get("ref"), value.get("center_mm"), value.get("normal")
    vectors = (center, normal)
    if not isinstance(ref, str) or len(ref) > 64 or not all(
        isinstance(v, list) and len(v) == 3 and all(type(x) in (int, float) and math.isfinite(x) for x in v)
        for v in vectors
    ):
        return None
    length = math.sqrt(sum(x * x for x in normal))
    if length < 1e-9:
        return None
    return {"ref": ref, "center_mm": center, "normal": [x / length for x in normal]}


def match_ports(previous, faces):
    """Find last time's inlet and outlet on a rebuilt fluid volume.

    A face keeps its CAD reference while its edges stay put. After a
    dimension change the reference changes, so the face is looked up by
    geometry: it must face the same way, and faces on the same plane
    (e.g. the block side the channel opens through) are preferred. The
    nearest such face is taken only when it is clearly nearer than the
    next one and has not drifted far; otherwise the user picks again.
    Returns {role: {"ref", "match": "same" | "moved"}} for found roles.
    """
    if not isinstance(previous, dict):
        return {}
    planar = [face for face in faces if isinstance(face.get("ref"), str) and port_face(face) and face.get("area_mm2", 0) > 0]
    refs = {face["ref"] for face in planar}
    if not planar:
        return {}
    centers = [face["center_mm"] for face in planar]
    scale = math.dist([min(c[i] for c in centers) for i in range(3)], [max(c[i] for c in centers) for i in range(3)]) or 1
    found = {}
    for role in PORT_ROLES:
        saved = port_face(previous.get(role))
        if saved is None:
            continue
        if saved["ref"] in refs:
            found[role] = {"ref": saved["ref"], "match": "same"}
            continue
        normal = saved["normal"]
        offset = sum(a * b for a, b in zip(saved["center_mm"], normal))
        parallel = []
        for face in planar:
            unit = port_face(face)["normal"]
            if sum(a * b for a, b in zip(unit, normal)) >= PORT_PARALLEL:
                plane = abs(sum(a * b for a, b in zip(face["center_mm"], normal)) - offset) <= 1e-3 * scale
                parallel.append((plane, math.dist(face["center_mm"], saved["center_mm"]), face["ref"]))
        candidates = [item for item in parallel if item[0]] or parallel
        candidates.sort(key=lambda item: item[1])
        if not candidates or candidates[0][1] > PORT_MAX_SHIFT * scale:
            continue
        if len(candidates) > 1 and candidates[1][1] < PORT_CLEAR_RATIO * candidates[0][1] + 1e-9 * scale:
            continue
        found[role] = {"ref": candidates[0][2], "match": "moved"}
    if len(found) == 2 and found["inlet"]["ref"] == found["outlet"]["ref"]:
        kept = {role: item for role, item in found.items() if item["match"] == "same"}
        found = kept if len(kept) == 1 else {}
    return found


def same_time(a, b):
    return math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-15)


def segment_plan(start, targets, boundaries):
    """Plan one foamRun from `start`: (end time, write interval, beginTime).

    OpenFOAM writes at beginTime + k * writeInterval and adjusts Δt to land on
    those instants, so evenly spaced save times share one solver process. The
    run ends at the next boundary (an inlet change or the end time) or where
    the spacing changes; a single save time becomes a run of its own.
    """
    upcoming = [t for t in targets if t > start and not same_time(t, start)]
    last = next(i for i, t in enumerate(upcoming) if any(same_time(t, b) for b in boundaries))
    window = upcoming[:last + 1]
    first = window[0]
    if len(window) > 1:
        spacing = window[1] - first
        # The first save must be the first write after the restart time.
        if first - start <= spacing * (1 + 1e-9):
            count = 1
            while count < len(window) and same_time(window[count], first + count * spacing):
                count += 1
            if count > 1:
                return window[count - 1], spacing, first - spacing
    return first, first - start, start


def apply_conditions(saved, changes):
    if not isinstance(changes, dict):
        raise ValueError("해석 조건을 JSON 객체로 보내세요.")
    conditions = {**saved, **changes}
    if "step_count" not in changes and "time_step_s" not in changes and "requested_step_count" in saved:
        conditions["step_count"] = saved["requested_step_count"]
    setup = parse_conditions(conditions)
    transient_keys = ("live", "flow_schedule", "probe_points_mm", "save_start_s", "save_interval_s", "save_count", "video_seconds", "video_fps", "save_vorticity", "step_count", "requested_step_count", "time_step_mode", "max_courant", "init_from_steady")
    result = {**{k: v for k, v in saved.items() if k not in (*transient_keys, "refinement_group", "flow_sweep_group")}, **setup, "mesh_only": False}
    check_gdl(result)
    return result


FLOW_SWEEP_MIN, FLOW_SWEEP_MAX = 2, 12


def parse_flow_sweep(values):
    """Validate and sort inlet speeds (m/s) for a steady flow-sweep batch."""
    if not isinstance(values, list) or not (FLOW_SWEEP_MIN <= len(values) <= FLOW_SWEEP_MAX):
        raise ValueError(f"유량 묶음은 {FLOW_SWEEP_MIN}~{FLOW_SWEEP_MAX}개의 양수로 입력하세요.")
    parsed = []
    for raw in values:
        if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw) or raw <= 0:
            raise ValueError("유량 묶음의 모든 값은 0보다 큰 유한한 숫자여야 합니다.")
        value = float(raw)
        if any(abs(value - seen) <= 1e-9 * max(1.0, value, seen) for seen in parsed):
            raise ValueError("유량 묶음에 같은 값이 중복되어 있습니다. 서로 다른 값을 입력하세요.")
        parsed.append(value)
    return sorted(parsed)


# Internal-flow transition range for the laminar model the app solves.
LAMINAR_RE, TURBULENT_RE = 2000, 4000
# Runs saved without flow_model were solved laminar.
FLOW_MODELS = ("laminar", "kOmegaSST")
CONVECTION_SCHEMES = ("upwind", "linearUpwind")


# PEMFC channel mesh standard (user decision 2026-12-25, HANDOFF 35): ten cells across the
# smaller of channel width and depth, three layers, curved walls one level finer, first-order
# convection. flow.js channelPreset applies the same rule. The percentages are the largest seen in
# docs/VALIDATION.md: 4.5 % above the extrapolated value (1 mm square turns), 3.8 % between schemes.
CHANNEL_CELLS_ACROSS = 10
CHANNEL_SIZE_TOLERANCE = 1.06  # 0.05 mm for a 0.5 mm channel up to 0.0525 mm for 0.525 mm, rounded sizes.
CHANNEL_MESH_ERROR_PERCENT = 5
CHANNEL_SCHEME_ERROR_PERCENT = 4


def channel_mesh_standard(setup):
    """Known pressure-drop uncertainty of a run meshed by the channel standard, or None.

    Only for the checked scope: steady laminar flow in a CAD serpentine channel without GDL.
    """
    channel = setup.get("serpentine") or {}
    sizes = [channel.get("channel"), channel.get("depth")]
    mesh = setup.get("mesh_mm")
    if not all(isinstance(v, (int, float)) and v > 0 for v in (*sizes, mesh)):
        return None
    across = min(sizes) / mesh
    if (across * CHANNEL_SIZE_TOLERANCE < CHANNEL_CELLS_ACROSS or setup.get("mode") != "steady"
            or setup.get("mesh_method") != SNAPPY_METHOD or setup.get("boundary_layers") != 3
            or setup.get("layer_thickness_mm") is not None or setup.get("curvature_refinement") != 1
            or setup.get("surface_refinement_target", "curved") != "curved"
            or setup.get("refinement_box") or setup.get("refined_faces") or setup.get("gdl")
            or flow_model(setup) != "laminar" or convection_scheme(setup) != "upwind"):
        return None
    return {"cells_across": across, "mesh_percent": CHANNEL_MESH_ERROR_PERCENT,
            "scheme_percent": CHANNEL_SCHEME_ERROR_PERCENT}


def flow_model(setup):
    return setup.get("flow_model", "laminar")


def convection_scheme(setup):
    return setup.get("convection_scheme", "upwind")


def recommended_flow_model(re_value):
    """Model suggested for an inlet Reynolds number (flow.js recommendedModel).

    The transitional band stays laminar: no RANS model in OpenFOAM v14 is
    reliable there for internal flows, so the app warns instead.
    """
    return "kOmegaSST" if re_value is not None and re_value >= TURBULENT_RE else "laminar"


# Second-order schemes: an observed order above this is not trusted for the
# error band, which would otherwise come out unrealistically small.
GCI_MAX_ORDER = 2.0
GCI_SAFETY = 1.25


def grid_convergence(levels):
    """Three-grid convergence index for one result (Celik et al. 2008, J. Fluids Eng. 130 078001).

    levels: three (cells, value) pairs on the same geometry. The grid spacing
    ratio is the cube root of the cell-count ratio, so the volume cancels.
    Returns None when the three grids cannot be compared. Percentages are of
    the fine (gci_fine) and medium (gci_medium) grid values.
    """
    try:
        points = sorted(((float(cells), float(value)) for cells, value in levels), key=lambda item: -item[0])
    except (TypeError, ValueError):
        return None
    if (len(points) != 3 or not all(math.isfinite(v) for point in points for v in point)
            or points[2][0] <= 0 or not points[0][0] > points[1][0] > points[2][0]):
        return None
    (n1, f1), (n2, f2), (n3, f3) = points
    scale = max(abs(f1), abs(f2), abs(f3))
    if scale == 0 or f1 == 0 or f2 == 0:
        return None
    r21, r32 = (n1 / n2) ** (1 / 3), (n2 / n3) ** (1 / 3)
    e21, e32 = f2 - f1, f3 - f2
    result = {"cells": [n1, n2, n3], "values": [f1, f2, f3], "ratios": [r21, r32],
              "change_fine_percent": 100 * abs(e21 / f1), "change_medium_percent": 100 * abs(e32 / f2),
              "order": None, "order_used": None, "extrapolated": None, "gci_fine": None, "gci_medium": None}
    tiny = 1e-9 * scale
    if abs(e21) <= tiny and abs(e32) <= tiny:
        return {**result, "status": "converged", "gci_fine": 0.0, "gci_medium": 0.0, "extrapolated": f1}
    if abs(e21) <= tiny or abs(e32) <= tiny:
        return {**result, "status": "diverging"}
    if e21 * e32 < 0:
        # Oscillating results: half the spread is the usual uncertainty band.
        spread = 50 * (max(f1, f2, f3) - min(f1, f2, f3))
        return {**result, "status": "oscillatory", "gci_fine": spread / abs(f1), "gci_medium": spread / abs(f2)}
    # Celik's fixed point without the absolute value, so that a change that
    # does not shrink with refinement gives a non-positive order (diverging).
    # Unequal ratios matter: a larger last step may change the result as much
    # as the previous one and still converge.
    order = None
    q = 0.0
    for _ in range(200):
        p = (math.log(abs(e32 / e21)) + q) / math.log(r21)
        try:
            q_next = math.log((r21 ** p - 1) / (r32 ** p - 1))
        except (ValueError, ZeroDivisionError, OverflowError):
            break
        if abs(q_next - q) < 1e-10:
            order = p
            break
        q = q_next
    if order is None or not math.isfinite(order) or order <= 0:
        return {**result, "status": "diverging"}
    used = min(order, GCI_MAX_ORDER)
    g21, g32 = r21 ** used - 1, r32 ** used - 1
    return {**result, "status": "monotonic", "order": order, "order_used": used,
            "extrapolated": f1 + (f1 - f2) / g21,
            "gci_fine": 100 * GCI_SAFETY * abs(e21 / f1) / g21,
            "gci_medium": 100 * GCI_SAFETY * abs(e32 / f2) / g32}


def hydraulic_diameter(face):
    """Return the inlet hydraulic diameter (mm) and how it was obtained."""
    area = face.get("area_mm2")
    if not (isinstance(area, (int, float)) and area > 0):
        return None, None
    perimeter = face.get("perimeter_mm")
    if isinstance(perimeter, (int, float)) and perimeter > 0:
        return 4 * area / perimeter, "perimeter"
    # Runs saved before the perimeter was recorded: an axis-aligned
    # rectangle is recognised from its bounding box.
    bounds = face.get("bounds_mm")
    if isinstance(bounds, list) and len(bounds) == 6:
        sides = sorted((abs(bounds[i + 3] - bounds[i]) for i in range(3)), reverse=True)
        if sides[1] > 0 and math.isclose(sides[0] * sides[1], area, rel_tol=1e-3):
            return 2 * sides[0] * sides[1] / (sides[0] + sides[1]), "rectangle"
    return math.sqrt(4 * area / math.pi), "circle"


def rectangle_sides(face):
    """Sides (mm, long first) of a rectangular inlet, or None (run-estimate.js rectangleSides)."""
    area = face.get("area_mm2")
    if not (isinstance(area, (int, float)) and area > 0):
        return None
    if isinstance(face.get("rectangle_mm"), list) and len(face["rectangle_mm"]) == 2:
        return sorted(face["rectangle_mm"], reverse=True)
    perimeter = face.get("perimeter_mm")
    if isinstance(perimeter, (int, float)) and perimeter > 0:
        half = perimeter / 2
        discriminant = half * half - 4 * area
        # A rectangle with this area and perimeter exists only for a non-negative discriminant;
        # a circle or rounded inlet has none.
        if discriminant < -1e-9 * half * half:
            return None
        root = math.sqrt(max(0.0, discriminant))
        return [(half + root) / 2, (half - root) / 2]
    bounds = face.get("bounds_mm")
    if isinstance(bounds, list) and len(bounds) == 6:
        sides = sorted((abs(bounds[i + 3] - bounds[i]) for i in range(3)), reverse=True)
        if sides[1] > 0 and math.isclose(sides[0] * sides[1], area, rel_tol=1e-3):
            return sides[:2]
    return None


def reynolds(setup, rates_ml_min=()):
    """Reynolds number at the largest inlet flow the run requests or applied."""
    face = setup.get("inlet") or {}
    diameter, basis = hydraulic_diameter(face)
    rho, mu, speed = setup.get("rho"), setup.get("mu"), setup.get("inlet_speed_m_s")
    if diameter is None or not all(isinstance(v, (int, float)) and v > 0 for v in (rho, mu)):
        return None
    area = face["area_mm2"]
    rates = list(rates_ml_min)
    if setup.get("mode") == "transient":
        rates += [row["ml_min"] for row in setup.get("flow_schedule", [])]
    speeds = [speed] if isinstance(speed, (int, float)) else []
    speeds += [rate / (60 * area) for rate in rates if isinstance(rate, (int, float))]
    if not speeds:
        return None
    peak = max(speeds)
    value = rho * peak * diameter / 1000 / mu
    regime = "laminar" if value < LAMINAR_RE else "transitional" if value < TURBULENT_RE else "turbulent"
    return {"re": value, "hydraulic_diameter_mm": diameter, "diameter_basis": basis,
            "speed_m_s": peak, "regime": regime, "limits": [LAMINAR_RE, TURBULENT_RE],
            "flow_model": flow_model(setup), "recommended_model": recommended_flow_model(value)}


# Speed of sound and Mach number (channel_ui/fluid-properties.js speedOfSound uses the same rule).
GAS_CONSTANT = 8.314462618
MACH_INCOMPRESSIBLE_LIMIT = 0.3
# (molar_g, gamma) matching channel_ui/fluid-properties.js FLUIDS.
GAS_THERMO = {
    "air": (28.966, 1.4),
    "hydrogen": (2.016, 1.405),
    "oxygen": (31.999, 1.395),
    "nitrogen": (28.013, 1.4),
    "helium": (4.0026, 1.667),
    "carbon_dioxide": (44.01, 1.29),
}
H2O_MOLAR_G = 18.01528
H2O_GAMMA = 1.33
HUMIDIFIED_BASE = {"humidified_hydrogen": "hydrogen", "humidified_oxygen": "oxygen"}


def speed_of_sound(fluid, temperature_c=20.0, vapor_mole_fraction=0.0):
    """Speed of sound (m/s) for preset fluids, or None when unknown (custom)."""
    temp = 20.0 if temperature_c is None else temperature_c
    if type(temp) not in (int, float) or not math.isfinite(temp) or temp <= -273.15:
        return None
    if fluid == "water":
        if not -5 <= temp <= 105:
            return None
        return 1402.4 + 5.037 * temp - 0.05809 * temp ** 2 + 3.342e-4 * temp ** 3
    if fluid in GAS_THERMO:
        molar_g, gamma = GAS_THERMO[fluid]
        return math.sqrt(gamma * GAS_CONSTANT * (temp + 273.15) / (molar_g / 1000.0))
    if fluid in HUMIDIFIED_BASE:
        m1, g1 = GAS_THERMO[HUMIDIFIED_BASE[fluid]]
        xv = 0.0 if vapor_mole_fraction is None else max(0.0, min(0.999999, float(vapor_mole_fraction)))
        x1 = 1.0 - xv
        molar_mix = x1 * m1 + xv * H2O_MOLAR_G
        gamma_mix = (x1 * g1 / (g1 - 1) + xv * H2O_GAMMA / (H2O_GAMMA - 1)) / (x1 / (g1 - 1) + xv / (H2O_GAMMA - 1))
        return math.sqrt(gamma_mix * GAS_CONSTANT * (temp + 273.15) / (molar_mix / 1000.0))
    return None


def mach(setup, speed_m_s=None, rates_ml_min=()):
    """Mach number at a solved max speed or at the largest requested inlet speed."""
    sound_speed = speed_of_sound(setup.get("fluid"), setup.get("temperature_c"), setup.get("vapor_mole_fraction"))
    if sound_speed is None or sound_speed <= 0:
        return None
    if speed_m_s is not None:
        if type(speed_m_s) not in (int, float) or not math.isfinite(speed_m_s) or speed_m_s < 0:
            return None
        peak = float(speed_m_s)
        basis = "max_speed"
    else:
        face = setup.get("inlet") or {}
        area = face.get("area_mm2")
        speed = setup.get("inlet_speed_m_s")
        rates = list(rates_ml_min)
        if setup.get("mode") == "transient":
            rates += [row["ml_min"] for row in setup.get("flow_schedule", [])]
        speeds = [float(speed)] if isinstance(speed, (int, float)) and math.isfinite(speed) else []
        if isinstance(area, (int, float)) and area > 0:
            speeds += [rate / (60 * area) for rate in rates if isinstance(rate, (int, float)) and math.isfinite(rate)]
        if not speeds:
            return None
        peak = max(speeds)
        basis = "inlet"
    value = peak / sound_speed
    return {
        "mach": value,
        "speed_m_s": peak,
        "speed_of_sound_m_s": sound_speed,
        "limit": MACH_INCOMPRESSIBLE_LIMIT,
        "compressible": value >= MACH_INCOMPRESSIBLE_LIMIT,
        "basis": basis,
    }
