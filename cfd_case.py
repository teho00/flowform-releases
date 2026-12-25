"""Build and read a serial OpenFOAM 14 case for a meshed CAD fluid volume."""

import argparse
import csv
import json
import math
import re
from bisect import bisect_left, bisect_right
from itertools import islice
from pathlib import Path

import numpy as np

_PAREN_TRANS = str.maketrans("()", "  ")

PATCHES = frozenset(("inlet", "outlet", "walls"))
# Added for a GDL porous layer (flow_setup.GDL_PATCHES); the non-conformal
# coupling also adds nonConformal* patches whose faces exist only at run time.
GDL_PATCHES = frozenset(("channelCouple", "gdlCouple", "gdlCatalyst", "gdlSides"))
# Runs saved before 2026-12 have one gdlWalls patch instead of gdlCatalyst + gdlSides.
GDL_PATCHES_READ = GDL_PATCHES | {"gdlWalls"}
GDL_ZONE = "gdl"
# surfaceFieldValue function objects of steady runs: name -> patch.
PRESSURE_MONITORS = {"flowformInletPressure": "inlet", "flowformOutletPressure": "outlet"}
# Transient runs only: inlet volume flow (sum of phi) and the probe points.
FLOW_MONITOR = "flowformInletFlow"
PROBES = "flowformProbes"
# Share of the last iterations over which the pressure drop's spread is reported.
SETTLE_TOLERANCE = 1e-4
PROFILE_FIELDS = ("x_m", "y_m", "z_m", "ux_m_s", "uy_m_s", "uz_m_s", "speed_m_s", "pressure_pa")
PROFILE_LIMIT = 700
NUMERIC_SUMMARY_FIELDS = (
    "inlet_pressure_pa", "outlet_pressure_pa", "pressure_drop_pa", "max_speed_m_s", "mean_speed_m_s",
    "inlet_mesh_area_m2", "outlet_mesh_area_m2",
)
OPTIONAL_SUMMARY_FIELDS = ("inlet_phi_m3_s", "outlet_phi_m3_s", "flux_imbalance_percent")
FOAM_COMMENTS = re.compile(r"/\*.*?\*/|//[^\r\n]*", re.DOTALL)
PATCH_BLOCK = re.compile(r"\b([A-Za-z_]\w*)\s*\{([^{}]*)\}")
FACE = re.compile(r"(\d+)\s*\(([\d\s]+)\)")
NUMBER = r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
# Written before the mesh is checked; solve_case lowers it from checkMesh.
NON_ORTHOGONAL_DEFAULT = 2
# Recorded on each solved run so solver speed is learned per configuration.
# v2 (2026-11-28): two non-orthogonal correctors above 20° (v1: one up to 70°).
# v1 runs whose corrector count matches the v2 rule used identical settings
# (same_solver_settings).
SOLVER_PROFILE = "piso-simplec-v2"
LEGACY_PROFILES = ("piso-simplec-v1",)


def foam_number(number):
    return format(number if number != 0 else 0, ".15g")


def foam_file(case, location, name, kind, contents):
    header = f"""FoamFile
{{
    version 2.0;
    format ascii;
    class {kind};
    location "{location}";
    object {name};
}}

"""
    (case / location / name).write_text(header + contents, encoding="utf-8")


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf-8")


def prepare(case, setup):
    """Write initial fields and dictionaries, preserving any geometry saved in case."""
    for location in ("0", "constant", "system"):
        (case / location).mkdir(parents=True, exist_ok=True)

    normal = setup["inlet"]["normal"]
    inlet = " ".join(foam_number(-component * setup["inlet_speed_m_s"]) for component in normal)
    outlet_p = foam_number(setup["outlet_pressure_pa"] / setup["rho"])
    nu = foam_number(setup["mu"] / setup["rho"])
    outlet_boundary = f"type fixedValue; value uniform {outlet_p};"
    if setup.get("outlet_mode") == "ambient":
        outlet_boundary = "type totalPressure; p0 uniform 0; value uniform 0;"
    has_slip = bool(setup.get("slip_faces") or setup.get("has_slip"))
    has_freestream = bool(setup.get("freestream_faces") or setup.get("has_freestream"))
    has_moving_ground = bool(setup.get("moving_ground_faces") or setup.get("has_moving_ground"))
    has_body = bool(setup.get("has_body"))
    ground_speed = (float(setup["ground_speed_m_s"]) if setup.get("ground_speed_m_s") is not None
                    else float(setup["inlet_speed_m_s"]))
    ground_u = " ".join(foam_number(-component * ground_speed) for component in normal)
    slip_u = "    slip   { type slip; }\n" if has_slip else ""
    free_u = f"    freestream {{ type freestreamVelocity; freestreamValue uniform ({inlet}); }}\n" if has_freestream else ""
    mg_u = f"    movingGround {{ type fixedValue; value uniform ({ground_u}); }}\n" if has_moving_ground else ""
    body_u = "    body   { type noSlip; }\n" if has_body else ""
    slip_p = "    slip   { type zeroGradient; }\n" if has_slip else ""
    free_p = f"    freestream {{ type freestreamPressure; freestreamValue uniform {outlet_p}; }}\n" if has_freestream else ""
    mg_p = "    movingGround { type zeroGradient; }\n" if has_moving_ground else ""
    body_p = "    body   { type zeroGradient; }\n" if has_body else ""
    foam_file(case, "0", "U", "volVectorField", f"""dimensions [0 1 -1 0 0 0 0];
internalField uniform (0 0 0);
boundaryField
{{
    inlet  {{ type fixedValue; value uniform ({inlet}); }}
    outlet {{ type pressureInletOutletVelocity; value uniform (0 0 0); }}
    walls  {{ type noSlip; }}
{body_u}{mg_u}{slip_u}{free_u}    defaultFaces {{ type zeroGradient; }}
}}
""")
    foam_file(case, "0", "p", "volScalarField", f"""dimensions [0 2 -2 0 0 0 0];
internalField uniform {outlet_p};
boundaryField
{{
    inlet  {{ type zeroGradient; }}
    outlet {{ {outlet_boundary} }}
    walls  {{ type zeroGradient; }}
{body_p}{mg_p}{slip_p}{free_p}    defaultFaces {{ type zeroGradient; }}
}}
""")
    if setup.get("gdl"):
        write_gdl(case, setup)
    else:
        (case / "constant" / "fvModels").unlink(missing_ok=True)
    foam_file(case, "constant", "physicalProperties", "dictionary",
              f"viscosityModel constant;\nnu [0 2 -1 0 0 0 0] {nu};\n")
    turbulent = setup.get("flow_model", "laminar") == "kOmegaSST"  # flow_setup.FLOW_MODELS
    if turbulent:
        write_turbulence_fields(case, setup)
    else:
        foam_file(case, "constant", "momentumTransport", "dictionary", "simulationType laminar;\n")
        for name in ("k", "omega", "nut"):
            (case / "0" / name).unlink(missing_ok=True)

    transient = setup["mode"] == "transient"
    if transient:
        end = foam_number(setup["end_time_s"])
        timestep = foam_number(setup["time_step_s"])
        write_control, write_interval = "adjustableRunTime", end
        max_co = foam_number(setup.get("max_courant", 0.5))
        time_controls = f"adjustTimeStep yes;\nmaxCo {max_co};\nmaxDeltaT {timestep};\n"
        if setup.get("step_count"):
            time_controls = "adjustTimeStep no;\n"
            write_control, write_interval = "timeStep", setup["step_count"]
        # PISO (one outer corrector) at Courant 0.5. Against two outer
        # correctors it was 2.2-2.5x faster with pressure drops within
        # 2e-5 relative over a developing run (2026-11-28 benchmarks).
        algorithm = f"""PIMPLE
{{
    momentumPredictor yes;
    nOuterCorrectors 1;
    nCorrectors 2;
    nNonOrthogonalCorrectors {NON_ORTHOGONAL_DEFAULT};
}}
"""
    else:
        end, timestep = 2000, 1
        write_control, write_interval = "timeStep", 100
        time_controls = ""
        # SIMPLEC with U relaxed by 0.8 needed fewer iterations than SIMPLE
        # (p 0.3, U 0.7) on every mesh tried: 61→53, 108→67 and 280→175 on
        # 2,784, 15,128 and 119,040 cells. The converged pressure drop moved
        # by at most 1.6e-4 relative; 0.9 was faster on the largest mesh only.
        algorithm = f"""SIMPLE
{{
    nNonOrthogonalCorrectors {NON_ORTHOGONAL_DEFAULT};
    consistent yes;
    residualControl {{ p 1e-7; U 1e-7; }}
}}
relaxationFactors
{{
    fields    {{ p 1; }}
    equations {{ U 0.8; }}
}}
"""
    gpu_pressure = setup.get("compute_backend") == "gpu-pressure" and not setup.get("mesh_only")
    pressure_library = 'libs ("libflowformGpuPressure.so");\n' if gpu_pressure else ""
    foam_file(case, "system", "controlDict", "dictionary", f"""application foamRun;
solver incompressibleFluid;
startFrom startTime;
startTime 0;
stopAt endTime;
endTime {end};
deltaT {timestep};
writeControl {write_control};
writeInterval {write_interval};
purgeWrite 2;
writeFormat ascii;
writePrecision 12;
writeCompression off;
timeFormat general;
timePrecision 14;
runTimeModifiable no;
{time_controls}{pressure_library}""")
    # flowformStop ends the run now; flowformSegment ends it at the next
    # write so a changed inlet flow can start from a saved time.
    # Every step or iteration also logs the inlet and outlet mean pressure, so
    # a steady run whose residual stalls can still be judged by its pressure
    # drop. Transient runs add the inlet flow and the probe points: the time
    # history read by transient_history (HANDOFF T1, 2026-11-30).
    surface = [(name, patch, "areaAverage", "p") for name, patch in PRESSURE_MONITORS.items()]
    if transient:
        surface.append((FLOW_MONITOR, "inlet", "sum", "phi"))
    monitors = "".join(f"""{name}
{{
    type surfaceFieldValue;
    libs ("libfieldFunctionObjects.so");
    writeControl timeStep;
    writeInterval 1;
    log no;
    writeFields no;
    select patch;
    patch {patch};
    operation {operation};
    fields ({field});
}}
""" for name, patch, operation, field in surface)
    if transient and setup.get("live") and setup.get("save_vorticity"):
        monitors += "".join(f"""{name}
{{
    type {name};
    libs ("libfieldFunctionObjects.so");
    field U;
    result {name};
    executeAtStart no;
    executeControl writeTime;
    executeInterval 1;
    writeControl writeTime;
    writeInterval 1;
    log no;
}}
""" for name in ("vorticity", "Q"))
    points = setup.get("probe_points_mm") if transient else None
    if points:
        locations = " ".join("(" + " ".join(foam_number(v / 1000) for v in point) + ")" for point in points)
        monitors += f"""{PROBES}
{{
    type probes;
    libs ("libsampling.so");
    writeControl timeStep;
    writeInterval 1;
    log no;
    fields (p U);
    probeLocations ({locations});
}}
"""
    if has_body:
        monitors += f"""bodyForces
{{
    type forces;
    libs ("libforces.so");
    writeControl timeStep;
    writeInterval 1;
    log no;
    patches (body);
    rho rhoInf;
    rhoInf {foam_number(setup["rho"])};
    CofR (0 0 0);
}}
bodyYPlus
{{
    type yPlus;
    libs ("libfieldFunctionObjects.so");
    executeControl writeTime;
    writeControl writeTime;
    log no;
}}
"""
    foam_file(case, "system", "functions", "dictionary", """flowformStop
{
    type stopAtFile;
    libs ("libutilityFunctionObjects.so");
    action writeNow;
}
flowformSegment
{
    type stopAtFile;
    libs ("libutilityFunctionObjects.so");
    action nextWrite;
}
""" + monitors)
    time_scheme = "Euler" if transient else "steadyState"
    scheme = setup.get("convection_scheme", "upwind")
    base_convection = "Gauss upwind" if transient else "bounded Gauss upwind"
    if scheme == "linearUpwind":
        grad_scheme = "cellLimited Gauss linear 1"
        momentum_convection = "Gauss linearUpwind grad(U)" if transient else "bounded Gauss linearUpwind grad(U)"
    else:
        grad_scheme = "Gauss linear"
        momentum_convection = base_convection
    turbulence_schemes = wall_distance = ""
    if turbulent:
        turbulence_schemes = f"\n    div(phi,k) {base_convection};\n    div(phi,omega) {base_convection};"
        wall_distance = "wallDist { method meshWave; }\n"
    foam_file(case, "system", "fvSchemes", "dictionary", f"""ddtSchemes {{ default {time_scheme}; }}
gradSchemes {{ default {grad_scheme}; }}
divSchemes
{{
    default none;
    div(phi,U) {momentum_convection};
    div((nuEff*dev2(T(grad(U))))) Gauss linear;{turbulence_schemes}
}}
laplacianSchemes {{ default Gauss linear limited corrected 0.5; }}
interpolationSchemes {{ default linear; }}
snGradSchemes {{ default limited corrected 0.5; }}
{wall_distance}""")
    solution = """solvers
{
    p
    {
        solver GAMG;
        smoother GaussSeidel;
        tolerance 1e-9;
        relTol 0.05;
    }
    pFinal { $p; relTol 0; }
    U
    {
        solver smoothSolver;
        smoother symGaussSeidel;
        tolerance 1e-9;
        relTol 0.05;
    }
    UFinal { $U; relTol 0; }
}
""" + algorithm
    if turbulent:
        # k and omega use the velocity solver; SIMPLEC relaxes them like U.
        solution = solution.replace("    U\n    {", '    "(U|k|omega)"\n    {', 1)
        solution = solution.replace("UFinal { $U; relTol 0; }", '"(U|k|omega)Final" { $U; relTol 0; }', 1)
        solution = solution.replace("residualControl { p 1e-7; U 1e-7; }",
                                    'residualControl { p 1e-7; U 1e-7; "(k|omega)" 1e-6; }', 1)
        solution = solution.replace("equations { U 0.8; }", 'equations { U 0.8; "(k|omega)" 0.7; }', 1)
    if gpu_pressure:
        solution = solution.replace("solver GAMG;\n        smoother GaussSeidel;", "solver FlowFormCuDSS;", 1)
    foam_file(case, "system", "fvSolution", "dictionary", solution)
    write_json(case / "setup.json", setup)


TURBULENT_INTENSITY = 0.05
MIXING_LENGTH_FACTOR = 0.07  # Mixing length as a fraction of the inlet hydraulic diameter.
CMU = 0.09


def turbulence_inlet(setup):
    """Initial k (m²/s²) and omega (1/s) from the inlet speed and hydraulic diameter."""
    # Imported here: the exported case runs this file alone (analyse, wall-type).
    from flow_setup import hydraulic_diameter
    diameter_mm, _ = hydraulic_diameter(setup["inlet"])
    if diameter_mm is None:
        raise ValueError("입구 면의 수력직경을 구할 수 없어 난류 조건을 만들 수 없습니다.")
    length = MIXING_LENGTH_FACTOR * diameter_mm / 1000
    k = max(1.5 * (TURBULENT_INTENSITY * setup["inlet_speed_m_s"]) ** 2, 1e-10)
    return k, math.sqrt(k) / (CMU ** 0.25 * length), length


def write_turbulence_fields(case, setup):
    """k-omega SST with wall treatment that holds from y+ below 1 to the log layer.

    The inlet k and omega patches follow the inlet velocity, so a flow change
    during a transient run needs no extra edits (app.live_solve rewrites U only).
    """
    k, omega, length = turbulence_inlet(setup)
    foam_file(case, "constant", "momentumTransport", "dictionary", """simulationType RAS;
RAS
{
    model kOmegaSST;
    turbulence on;
    printCoeffs on;
}
""")
    fields = (
        ("k", "[0 2 -2 0 0 0 0]", k,
         f"type turbulentIntensityKineticEnergyInlet; intensity {foam_number(TURBULENT_INTENSITY)}; value uniform {foam_number(k)};",
         "type kqRWallFunction; value uniform 0;"),
        ("omega", "[0 0 -1 0 0 0 0]", omega,
         f"type turbulentMixingLengthFrequencyInlet; mixingLength {foam_number(length)}; value uniform {foam_number(omega)};",
         f"type omegaWallFunction; value uniform {foam_number(omega)};"),
    )
    has_slip = bool(setup.get("slip_faces") or setup.get("has_slip"))
    has_freestream = bool(setup.get("freestream_faces") or setup.get("has_freestream"))
    has_moving_ground = bool(setup.get("moving_ground_faces") or setup.get("has_moving_ground"))
    has_body = bool(setup.get("has_body"))
    slip_scalar = "    slip   { type zeroGradient; }\n" if has_slip else ""
    slip_nut = "    slip   { type calculated; value uniform 0; }\n" if has_slip else ""
    free_nut = "    freestream { type calculated; value uniform 0; }\n" if has_freestream else ""
    mg_nut = "    movingGround { type nutUSpaldingWallFunction; value uniform 0; }\n" if has_moving_ground else ""
    body_nut = "    body   { type nutUSpaldingWallFunction; value uniform 0; }\n" if has_body else ""
    for name, dimensions, value, inlet, wall in fields:
        body_wall = f"    body   {{ {wall} }}\n" if has_body else ""
        mg_wall = f"    movingGround {{ {wall} }}\n" if has_moving_ground else ""
        free_scalar = (f"    freestream {{ type inletOutlet; inletValue uniform {foam_number(value)}; "
                       f"value uniform {foam_number(value)}; }}\n") if has_freestream else ""
        foam_file(case, "0", name, "volScalarField", f"""dimensions {dimensions};
internalField uniform {foam_number(value)};
boundaryField
{{
    inlet  {{ {inlet} }}
    outlet {{ type inletOutlet; inletValue uniform {foam_number(value)}; value uniform {foam_number(value)}; }}
    walls  {{ {wall} }}
{body_wall}{mg_wall}{slip_scalar}{free_scalar}    defaultFaces {{ type zeroGradient; }}
}}
""")
    # Spalding's law covers the viscous, buffer and log layers in one fit.
    foam_file(case, "0", "nut", "volScalarField", f"""dimensions [0 2 -1 0 0 0 0];
internalField uniform 0;
boundaryField
{{
    inlet  {{ type calculated; value uniform 0; }}
    outlet {{ type calculated; value uniform 0; }}
    walls  {{ type nutUSpaldingWallFunction; value uniform 0; }}
{body_nut}{mg_nut}{slip_nut}{free_nut}    defaultFaces {{ type calculated; value uniform 0; }}
}}
""")


def write_gdl(case, setup):
    """Dictionaries that add a Darcy porous GDL slab next to the channels.

    app.solve_case runs, after gmshToFoam: topoSet and createPatch (wall
    faces on the contact plane become channelCouple), blockMesh -region gdl
    (the slab, cellZone gdl), mergeMeshes -addRegions '(gdl)', and
    createNonConformalCouples channelCouple gdlCouple. Where the channel
    opening meets the slab the two meshes are coupled; the rest of both
    patches (land under the ribs, channel walls) stays a no-slip wall.
    """
    from flow_setup import GDL_GRADING, gdl_block  # Lazy: the exported case runs this file alone.
    block = gdl_block(setup)
    gdl = setup["gdl"]
    axis, sign = block["axis"], block["sign"]
    # (u, v, n) is a right-handed cyclic order with n the plane normal.
    u, v = (axis + 1) % 3, (axis + 2) % 3
    lo, hi = block["lower"], block["upper"]

    def point(a, b, c):
        xyz = [0.0, 0.0, 0.0]
        xyz[u], xyz[v], xyz[axis] = a, b, c
        return "(" + " ".join(foam_number(value) for value in xyz) + ")"
    corners = [(lo[u], lo[v]), (hi[u], lo[v]), (hi[u], hi[v]), (lo[u], hi[v])]
    vertices = [point(a, b, lo[axis]) for a, b in corners] + [point(a, b, hi[axis]) for a, b in corners]
    counts = block["counts"]
    # The slab's channel side gets the thinnest layer.
    if sign > 0:
        couple, grading = "(0 3 2 1)", GDL_GRADING
        catalyst = "(4 5 6 7)"
    else:
        couple, grading = "(4 5 6 7)", 1 / GDL_GRADING
        catalyst = "(0 3 2 1)"
    sides = "(0 1 5 4) (3 7 6 2) (0 4 7 3) (1 2 6 5)"
    (case / "system" / "gdl").mkdir(parents=True, exist_ok=True)
    vertex_list = "\n    ".join(vertices)
    foam_file(case, "system/gdl", "blockMeshDict", "dictionary", f"""convertToMeters 0.001;
vertices
(
    {vertex_list}
);
blocks ( hex (0 1 2 3 4 5 6 7) {GDL_ZONE} ({counts[u]} {counts[v]} {counts[axis]}) simpleGrading (1 1 {foam_number(grading)}) );
boundary
(
    gdlCouple {{ type wall; faces ( {couple} ); }}
    gdlCatalyst {{ type wall; faces ( {catalyst} ); }}
    gdlSides  {{ type wall; faces ( {sides} ); }}
);
""")
    plane = block["plane"] / 1000
    tolerance = max(1e-9, 1e-6 * gdl["thickness_mm"] / 1000)
    box_lo, box_hi = [-1e3] * 3, [1e3] * 3
    box_lo[axis], box_hi[axis] = plane - tolerance, plane + tolerance
    box = " ".join("(" + " ".join(foam_number(x) for x in corner) + ")" for corner in (box_lo, box_hi))
    foam_file(case, "system", "topoSetDict", "dictionary", f"""actions
(
    {{ name channelCouple; type faceSet; action new; source patchToFace; patch walls; }}
    {{ name channelCouple; type faceSet; action subset; source boxToFace; box {box}; }}
);
""")
    foam_file(case, "system", "createPatchDict", "dictionary", """patches
(
    { name channelCouple; patchInfo { type wall; } constructFrom set; set channelCouple; }
);
""")
    e1, e2 = [0, 0, 0], [0, 0, 0]
    e1[u], e2[v] = 1, 1
    vector = lambda values: "(" + " ".join(foam_number(x) for x in values) + ")"
    resistance = (1 / gdl["permeability_in_plane_m2"], 1 / gdl["permeability_in_plane_m2"],
                  1 / gdl["permeability_through_m2"])
    foam_file(case, "constant", "fvModels", "dictionary", f"""// Darcy resistance d = 1/K in the slab's (in-plane, in-plane, through-plane) axes.
gdl
{{
    type porosityForce;
    porosityForce
    {{
        cellZone {GDL_ZONE};
        type DarcyForchheimer;
        d {vector(resistance)};
        f (0 0 0);
        coordinateSystem
        {{
            type cartesian;
            origin (0 0 0);
            coordinateRotation {{ type axesRotation; e1 {vector(e1)}; e2 {vector(e2)}; }}
        }}
    }}
}}
""")
    # Both coupled patches and the slab's outer faces are no-slip walls
    # wherever the meshes do not overlap.
    for name, wall in (("U", "type noSlip;"), ("p", "type zeroGradient;")):
        path = case / "0" / name
        text = path.read_text(encoding="utf-8")
        entry = f'    #includeEtc "caseDicts/setConstraintTypes"\n    "({"|".join(sorted(GDL_PATCHES))})" {{ {wall} }}\n'
        path.write_text(text.replace("boundaryField\n{\n", "boundaryField\n{\n" + entry, 1), encoding="utf-8")


def pressure_drop_history(case, rho):
    """Pressure drop (Pa) per steady iteration from the monitors, or {}."""
    series = []
    for name in PRESSURE_MONITORS:
        files = sorted((case / "postProcessing" / name).glob("*/surfaceFieldValue.dat"))
        values = {}
        for path in files:  # A restarted run continues in a later time folder.
            for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
                parts = line.split()
                if len(parts) >= 2 and not line.startswith("#"):
                    try:
                        step, value = int(float(parts[0])), float(parts[1])
                    except ValueError:
                        continue
                    if math.isfinite(value):
                        values[step] = value
        series.append(values)
    inlet, outlet = series
    return {step: (inlet[step] - outlet[step]) * rho for step in sorted(inlet.keys() & outlet.keys())}


def monitor_files(case, name):
    """Files of one function object, oldest start time first. A restarted run
    writes a new start-time folder, and a file that already exists there gets the
    start time appended to its name; later files win where times overlap."""
    folders = []
    for folder in (case / "postProcessing" / name).glob("*"):
        try:
            folders.append((float(folder.name), folder))
        except ValueError:
            continue
    files = []
    for _, folder in sorted(folders, key=lambda item: item[0]):
        files += sorted((path for path in folder.iterdir() if path.is_file()), key=lambda p: (len(p.name), p.name))
    return files


PROBE_HEADER = re.compile(rf"^#\s*Probe\s+(\d+)\s*\(\s*({NUMBER})\s+({NUMBER})\s+({NUMBER})\s*\)")
# probes writes a huge value where a point lies outside the mesh.
UNSET = 1e30


def read_columns(path, width):
    """time -> values per probe (width numbers each, vectors in parentheses)."""
    rows = {}
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        parts = line.replace("(", " ").replace(")", " ").split()
        try:
            values = [float(part) for part in parts]
        except ValueError:
            continue
        if len(values) < 1 + width or (len(values) - 1) % width:
            continue
        rows[values[0]] = [math.nan if not math.isfinite(v) or abs(v) > UNSET else v for v in values[1:]]
    return rows


def transient_history(case, rho, setup=None):
    """Every solver step of a transient run from its function objects (write_case):
    time (s), pressure drop (Pa), inlet flow (mL/min), optional body drag/lift (N)
    and, per probe point, p (Pa) and U (m/s). None for runs written before the history existed."""
    series = {}
    for name in (*PRESSURE_MONITORS, FLOW_MONITOR):
        values = {}
        for path in monitor_files(case, name):
            values.update({t: row[0] for t, row in read_columns(path, 1).items()})
        series[name] = values
    inlet, outlet = (series[name] for name in PRESSURE_MONITORS)
    times = sorted(inlet.keys() & outlet.keys())
    if not times:
        return None
    flow = series[FLOW_MONITOR]
    history = {
        "time": times,
        "pressure_drop_pa": [(inlet[t] - outlet[t]) * rho for t in times],
        # phi sums to a negative inflow at the inlet; m³/s to mL/min.
        "ml_min": [-flow[t] * 6e7 if t in flow else None for t in times],
        "probes": [],
        "has_forces": False,
    }
    if setup is None and (case / "setup.json").is_file():
        try:
            setup = json.loads((case / "setup.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            setup = None
    axes = aero_axes(setup) if setup else None
    force_series = read_body_force_series(case) if axes else []
    if force_series:
        by_time = {t: (fp, fv) for t, fp, fv in force_series}
        d_dir, l_dir = axes["drag_dir"], axes["lift_dir"]
        drag_n, lift_n = [], []
        for t in times:
            row = by_time.get(t)
            if row is None:
                drag_n.append(None)
                lift_n.append(None)
            else:
                fp, fv = row
                drag_n.append(math.fsum((a + b) * c for a, b, c in zip(fp, fv, d_dir)))
                lift_n.append(math.fsum((a + b) * c for a, b, c in zip(fp, fv, l_dir)))
        if any(v is not None for v in drag_n):
            history["drag_n"] = drag_n
            history["lift_n"] = lift_n
            history["has_forces"] = True
            history["drag_axis"] = axes["drag_axis"]
            history["lift_axis"] = axes["lift_axis"]
    # Columns follow the header's probe lines, in order.
    points, fields = [], {"p": {}, "U": {}}
    for path in monitor_files(case, PROBES):
        field = path.name.split("_")[0]
        if field not in fields:
            continue
        header = [[round(float(match[i]) * 1000, 9) for i in (2, 3, 4)]
                  for line in path.read_text(encoding="utf-8", errors="replace").splitlines()[:200]
                  if (match := PROBE_HEADER.match(line))]
        points = points or header
        fields[field].update(read_columns(path, 3 if field == "U" else 1))
    for index, point in enumerate(points):
        probe = {"point_mm": point}
        for key, field, width, offset in (("p_pa", "p", 1, 0), ("ux", "U", 3, 0), ("uy", "U", 3, 1), ("uz", "U", 3, 2)):
            rows = fields[field]
            scale = rho if field == "p" else 1
            probe[key] = [rows[t][index * width + offset] * scale
                          if t in rows and len(rows[t]) > index * width + offset else None for t in times]
        history["probes"].append(probe)
    return history


def oscillation(times, values, start=0.0):
    """Mean, amplitude and dominant frequency of a signal from `start` (s) on.

    amplitude is half the peak-to-peak range. The frequency is the strongest
    peak of the spectrum of the signal resampled at its median step (adaptive
    time steps are uneven), refined by a parabola through the peak bins. It is
    None with fewer than two cycles in the window or when the peak does not
    stand out (under 3 times the median spectral level): a steady or drifting
    signal has no period."""
    import numpy as np

    pairs = [(t, v) for t, v in zip(times, values) if t >= start and v is not None and math.isfinite(v)]
    if len(pairs) < 3:
        return None
    t, v = (np.array(column, dtype=float) for column in zip(*pairs))
    # Weighted by physical time: adaptive steps are not even.
    mean, rms = _time_weighted_mean_std(t.tolist(), v.tolist())
    result = {"start_s": float(t[0]), "end_s": float(t[-1]), "samples": len(t), "mean": mean,
              "amplitude": float((v.max() - v.min()) / 2), "rms": rms,
              "frequency_hz": None, "period_s": None, "cycles": None}
    duration = t[-1] - t[0]
    steps = np.diff(t)
    steps = steps[steps > 0]
    if duration <= 0 or not len(steps) or result["rms"] <= 1e-12 * max(1.0, abs(result["mean"])):
        return result
    step = float(np.median(steps))
    count = min(int(duration / step) + 1, 1 << 18)
    grid = np.linspace(t[0], t[-1], count)
    signal = np.interp(grid, t, v)
    # Remove the mean and a linear drift so a settling signal does not show as a low peak.
    signal -= np.polyval(np.polyfit(grid, signal, 1), grid)
    spectrum = np.abs(np.fft.rfft(signal * np.hanning(count)))
    if len(spectrum) < 4:
        return result
    peak = int(np.argmax(spectrum[1:])) + 1
    if spectrum[peak] < 3 * np.median(spectrum[1:]):
        return result
    shift = 0.0
    if 1 < peak < len(spectrum) - 1:
        a, b, c = spectrum[peak - 1:peak + 2]
        denominator = a - 2 * b + c
        shift = 0.5 * (a - c) / denominator if denominator else 0.0
    frequency = (peak + shift) / (count * (grid[1] - grid[0]))
    if frequency <= 0 or frequency * duration < 2:
        return result
    result.update(frequency_hz=float(frequency), period_s=float(1 / frequency), cycles=float(frequency * duration))
    return result


def inlet_changes(schedule, intervals):
    """Merge scheduled starts with the recorded flow on each preceding interval."""
    rates = {float(foam_number(row["time_s"])): row["ml_min"] for row in schedule}
    start = 0.0
    for row in sorted(intervals, key=lambda item: item["end_time_s"]):
        end = float(foam_number(row["end_time_s"]))
        if end > start:
            rates[start] = row["ml_min"]  # Actual rate overrides a planned value at this boundary.
            start = end
    changes = []
    previous = None
    for instant, rate in sorted(rates.items()):
        if instant > 0 and (previous is None or not math.isclose(rate, previous, rel_tol=1e-9, abs_tol=1e-9)):
            changes.append((instant, rate))
        previous = rate
    return changes


def step_responses(times, values, changes):
    """Measure pressure response from each inlet change until the next change or the end."""

    if not times:
        return []
    changes = [(instant, rate) for instant, rate in changes if instant < times[-1]]
    responses = []
    for i, (instant, rate) in enumerate(changes):
        end = changes[i + 1][0] if i + 1 < len(changes) else times[-1]
        # The boundary step was solved with the old inlet; the new rate applies after restart.
        begin = bisect_right(times, instant + 1e-12)
        stop = bisect_right(times, end + 1e-12)
        result = {"time_s": instant, "ml_min": rate, "before_pa": None, "tail_pa": None,
                  "peak_pa": None, "settling_s": None, "overshoot_percent": None, "status": "insufficient"}
        responses.append(result)
        before = values[begin - 1] if begin else None
        if before is None or not math.isfinite(before):
            continue
        result["before_pa"] = before
        tail_start = end - 0.1 * (end - instant)
        tail = [values[j] for j in range(begin, stop) if times[j] >= tail_start and
                values[j] is not None and math.isfinite(values[j])]
        if not tail:
            continue
        final = math.fsum(tail) / len(tail)
        result["tail_pa"] = final
        observed = [v for v in values[begin:stop] if v is not None and math.isfinite(v)]
        result["peak_pa"] = max(observed)
        delta = final - before
        if not delta or abs(delta) < 0.001 * abs(final):
            result["status"] = "unchanged"
            continue
        direction = 1 if delta > 0 else -1
        overshoot = max(direction * (value - final) for value in observed)
        result["overshoot_percent"] = 100 * max(0.0, overshoot) / abs(delta)
        tolerance = 0.02 * abs(final)
        settled = stop
        while settled > begin:
            value = values[settled - 1]
            if value is None or not math.isfinite(value) or abs(value - final) > tolerance:
                break
            settled -= 1
        # One terminal sample fits its own tail mean by definition. Require a second sample.
        result["status"] = "unconfirmed"
        if stop - settled >= 2:
            result.update(status="settled", settling_s=max(0.0, times[settled] - instant))
    return responses


STEADY_ADVICE_MIN_ITERATIONS = 1000


def steady_advice(drag_history):
    """Why a steady external run is unlikely to converge, or None.

    Judged on the window of the oscillation stop: past STEADY_ADVICE_MIN_ITERATIONS without an early
    stop, the drag still swings by more than that stop accepts or its mean still moves. The run is
    not stopped; flow.js showSteadyAdvice lets the user choose.
    """
    if len(drag_history) < STEADY_ADVICE_MIN_ITERATIONS:
        return None
    window = drag_history[-OSC_STOP_WINDOW:]
    half = OSC_STOP_WINDOW // 2
    mean = math.fsum(window) / OSC_STOP_WINDOW
    if not math.isfinite(mean) or not mean:
        return None
    band = 100 * (max(window) - min(window)) / abs(mean)
    drift = 100 * abs(math.fsum(window[half:]) - math.fsum(window[:half])) / half / abs(mean)
    if band <= OSC_STOP_CD_BAND_MAX_PERCENT and drift <= OSC_STOP_CD_DRIFT_PERCENT:
        return None
    return {"iteration": len(drag_history), "cd_band_percent": band, "cd_drift_percent": drift}


def pressure_drop_stability(history):
    """Use up to 100 samples for display. Early stop requires the full window."""
    if len(history) < 2:
        return None, None
    steps = sorted(history)
    final = history[steps[-1]]
    if final == 0:
        return None, None
    window = steps[-EARLY_STOP_WINDOW:]
    band = 100 * (max(history[s] for s in window) - min(history[s] for s in window)) / abs(final)
    settled = steps[-1]
    for step in reversed(steps):
        if abs(history[step] - final) > SETTLE_TOLERANCE * abs(final):
            break
        settled = step
    return band, settled


EARLY_STOP_MIN_ITERATIONS = 150
EARLY_STOP_WINDOW = 100
EARLY_STOP_RESIDUAL_WINDOW = 20
EARLY_STOP_DP_BAND_PERCENT = 0.01
EARLY_STOP_LIMITS = {"p": 1e-4, "Ux": 1e-5, "Uy": 1e-5, "Uz": 1e-5, "k": 1e-4, "omega": 1e-4}
OSC_STOP_MIN_ITERATIONS = 600
OSC_STOP_WINDOW = 400
OSC_STOP_CD_DRIFT_PERCENT = 0.2
OSC_STOP_CD_BAND_MAX_PERCENT = 5.0
OSC_STOP_CL_DRIFT_PERCENT_OF_CD = 0.5
OSC_STOP_AMP_CHANGE_LIMIT = 0.25
OSC_STOP_RESIDUAL_MAX = 0.1


def should_early_stop(recent_residuals, dp_history, model="laminar",
                      external=False, drag_history=None, lift_history=None):
    """Return early-convergence info when steady ΔP (or external body forces) are settled.

    For external flow, stops either when residuals/ΔP/Cd/Cl are fully settled OR when
    a stable limit-cycle oscillation has formed over OSC_STOP_WINDOW iterations
    (steady mean Cd & Cl, bounded non-growing amplitude, finite non-diverging residuals).
    """
    steps = sorted(dp_history)
    if not steps:
        return None
    last_step = steps[-1]
    tail = recent_residuals[-EARLY_STOP_RESIDUAL_WINDOW:]
    required = ("p", "Ux", "Uy", "Uz") + (("k", "omega") if model == "kOmegaSST" else ())

    # Path A: strict full convergence (internal & external)
    def strict_hit():
        if len(dp_history) < EARLY_STOP_MIN_ITERATIONS or last_step < EARLY_STOP_MIN_ITERATIONS:
            return None
        window = steps[-EARLY_STOP_WINDOW:]
        if window[0] != last_step - EARLY_STOP_WINDOW + 1 or any(
                not math.isfinite(dp_history[i]) for i in window):
            return None
        band, _ = pressure_drop_stability(dp_history)
        if band is None or not math.isfinite(band) or band > EARLY_STOP_DP_BAND_PERCENT:
            return None
        if len(tail) != EARLY_STOP_RESIDUAL_WINDOW:
            return None
        for row in tail:
            for field in required:
                value = row.get(field)
                if not isinstance(value, (int, float)) or not 0 <= value <= EARLY_STOP_LIMITS[field]:
                    return None
        info = {
            "iteration": last_step,
            "band_percent": band,
            "p_residual": max(row["p"] for row in tail),
        }
        if external:
            if not drag_history or len(drag_history) < CD_WINDOW:
                return None
            stab = drag_stability(drag_history)
            if stab.get("cd_state") != "settled":
                return None
            info["cd_band_percent"] = stab.get("cd_band_percent")
            if lift_history is not None:
                if len(lift_history) < CD_WINDOW:
                    return None
                lift_tail = lift_history[-CD_WINDOW:]
                drag_mean = abs(stab.get("cd_tail_mean") or 0.0)
                if drag_mean > 0:
                    lift_band = 100.0 * (max(lift_tail) - min(lift_tail)) / drag_mean
                    if not math.isfinite(lift_band) or lift_band > CD_BAND_LIMIT_PERCENT:
                        return None
                    info["cl_band_percent_of_cd"] = lift_band
        return info

    hit = strict_hit()
    if hit is not None or not external:
        return hit

    # Path B: external flow stationary limit-cycle oscillation (steady mean, stable amplitude)
    if (last_step < OSC_STOP_MIN_ITERATIONS
            or len(tail) != EARLY_STOP_RESIDUAL_WINDOW
            or not drag_history or len(drag_history) < OSC_STOP_WINDOW):
        return None
    for row in tail:
        for field in required:
            value = row.get(field)
            if not isinstance(value, (int, float)) or not 0 <= value < OSC_STOP_RESIDUAL_MAX:
                return None
    half = OSC_STOP_WINDOW // 2
    d_win = drag_history[-OSC_STOP_WINDOW:]
    if any(not math.isfinite(v) for v in d_win):
        return None
    d1, d2 = d_win[:half], d_win[half:]
    m1, m2 = math.fsum(d1) / half, math.fsum(d2) / half
    if abs(m1) <= 0 or abs(m2) <= 0:
        return None
    b1 = 100.0 * (max(d1) - min(d1)) / abs(m1)
    b2 = 100.0 * (max(d2) - min(d2)) / abs(m2)
    drift = 100.0 * abs(m2 - m1) / abs(m2)
    if (drift > OSC_STOP_CD_DRIFT_PERCENT
            or b1 > OSC_STOP_CD_BAND_MAX_PERCENT
            or b2 > OSC_STOP_CD_BAND_MAX_PERCENT
            or abs(b2 - b1) / max(b1, 0.1) > OSC_STOP_AMP_CHANGE_LIMIT):
        return None
    cl_drift = None
    if lift_history is not None:
        if len(lift_history) < OSC_STOP_WINDOW:
            return None
        l_win = lift_history[-OSC_STOP_WINDOW:]
        if any(not math.isfinite(v) for v in l_win):
            return None
        l1, l2 = l_win[:half], l_win[half:]
        lm1, lm2 = math.fsum(l1) / half, math.fsum(l2) / half
        cl_drift = 100.0 * abs(lm2 - lm1) / abs(m2)
        lb1 = 100.0 * (max(l1) - min(l1)) / abs(m1)
        lb2 = 100.0 * (max(l2) - min(l2)) / abs(m2)
        if (cl_drift > OSC_STOP_CL_DRIFT_PERCENT_OF_CD
                or abs(lb2 - lb1) / max(lb1, 1.0) > OSC_STOP_AMP_CHANGE_LIMIT):
            return None
    band, _ = pressure_drop_stability(dp_history)
    return {
        "iteration": last_step,
        "reason": "oscillating_settled",
        "band_percent": band,
        "p_residual": max(row["p"] for row in tail),
        "cd_band_percent": b2,
        "cd_drift_percent": drift,
        "cl_drift_percent_of_cd": cl_drift,
    }


def effective_steady_iterations(steps, converged=None, band_percent=None, settled_iteration=None, max_iterations=2000):
    """Effective iterations for steady runtime learning (excludes stalled/oscillating 2,000-step noise)."""
    if type(steps) is not int or steps <= 0:
        return None
    if steps < max_iterations:
        return steps
    if (band_percent is not None and band_percent <= EARLY_STOP_DP_BAND_PERCENT
            and settled_iteration is not None):
        return min(max_iterations, max(EARLY_STOP_MIN_ITERATIONS, int(settled_iteration) + EARLY_STOP_WINDOW))
    if converged is True:
        return steps
    return None


SNAPPY_MESH = "snappyMesh"  # Untouched copy of the snappyHexMesh polyMesh, reused by later runs.


def write_body_surface(source, target, names):
    """Copy the named solids of an ASCII STL, for the feature edges of the body alone."""
    keep = False
    with source.open(encoding="ascii") as lines, target.open("w", encoding="ascii", newline="\n") as output:
        for line in lines:
            if line.startswith("solid "):
                keep = line.split()[1] in names
            if keep:
                output.write(line)


def write_snappy(case, setup, mesh):
    """Dictionaries for a snappyHexMesh mesh of the named STL from cfd_mesh.snappy_surface.

    Background hexahedra of the target length cover the fluid with one cell
    of margin; snapping keeps sharp edges (surfaceFeatures, 150°). Boundary
    layers grow on the walls (relative sizes: final layer 0.3 of the local
    cell, expansion 1.2). In narrow channels snappyHexMesh thins or drops
    layers near 90° corners: the achieved coverage is read from its log.
    """
    size = setup["mesh_mm"] / 1000
    low = [value / 1000 - size for value in mesh["bounds_mm"][:3]]
    high = [value / 1000 + size for value in mesh["bounds_mm"][3:]]
    counts = [max(1, math.ceil(round((b - a) / size, 8))) for a, b in zip(low, high)]
    high = [a + n * size for a, n in zip(low, counts)]
    corners = [(low[0], low[1]), (high[0], low[1]), (high[0], high[1]), (low[0], high[1])]
    vertices = " ".join(f"({foam_number(x)} {foam_number(y)} {foam_number(z)})"
                        for z in (low[2], high[2]) for x, y in corners)
    foam_file(case, "system", "blockMeshDict", "dictionary", f"""convertToMeters 1;
vertices ( {vertices} );
blocks ( hex (0 1 2 3 4 5 6 7) ({counts[0]} {counts[1]} {counts[2]}) simpleGrading (1 1 1) );
boundary ( defaultFaces {{ type patch; faces ( (0 3 2 1) (4 5 6 7) (0 1 5 4) (3 7 6 2) (0 4 7 3) (1 2 6 5) ); }} );
""")
    layers = int(setup.get("boundary_layers", 3))
    wall_regions = mesh.get("wall_regions", {"walls": {"kind": "planar"}})
    # Around a body, layers stop at its creases (window frames, wheel arches): cells one level finer
    # along those edges, and layers carried over sharper corners. The outer box keeps its cells.
    body = [name for name, meta in wall_regions.items() if meta.get("interior")]
    edges = bool(setup.get("body_edge_refinement") and body)
    body_file = ' "body.stl"' if edges else ""
    foam_file(case, "system", "surfaceFeaturesDict", "dictionary",
              f'surfaces ("domain.stl"{body_file});\nincludedAngle 150;\n')
    ports = {"inlet": "patch", "outlet": "patch"}
    if mesh.get("has_slip") or setup.get("slip_faces"):
        ports["slip"] = "patch"
    if mesh.get("has_freestream") or setup.get("freestream_faces"):
        ports["freestream"] = "patch"
    regions = {**ports, **dict.fromkeys(wall_regions, "wall")}
    aliases = " ".join(f"{name} {{ name {name}; }}" for name in regions)
    refinement = setup.get("curvature_refinement", 0)
    target = setup.get("surface_refinement_target", "curved")
    levels = []
    for name, kind in regions.items():
        meta = wall_regions.get(name)
        if not meta or not refinement:
            level = 0
        elif target == "all":
            level = refinement
        elif target == "interior":
            level = refinement if meta.get("interior") else 0
        else:
            level = refinement if meta.get("kind") == "curved" else 0
        level += bool(meta and meta.get("refined"))
        levels.append(f"{name} {{ level ({level} {level}); patchInfo {{ type {kind}; }} }}")
    surfaces = "\n                ".join(levels)
    features = '{ file "domain.eMesh"; level 0; }'
    layer_angle = "featureAngle 60;"
    if edges:
        # snappyHexMesh also merges the faces of a cell that meet at less than featureAngle before it
        # adds layers. At 130° that would cut the right-angled edges of the box and the body.
        layer_angle = "featureAngle 130;\n    mergeFaces no;"
        features += f' {{ file "body.eMesh"; level {refinement + 1}; }}'
    wall_layers = " ".join(
        f"{name} {{ nSurfaceLayers {0 if meta.get('moving_ground') else layers}; }}"
        for name, meta in wall_regions.items())
    inside = " ".join(foam_number(value / 1000) for value in mesh["inside_mm"])
    from flow_setup import LAYER_EXPANSION, LAYER_FINAL_RELATIVE, first_layer_mm  # Lazy, as in write_gdl.
    if setup.get("layer_thickness_mm") is not None and layers:
        # A set total thickness (absolute, metres); layers thinner than a tenth
        # of the first one are dropped.
        sizing = (f"relativeSizes false;\n    expansionRatio {foam_number(LAYER_EXPANSION)};\n"
                  f"    thickness {foam_number(setup['layer_thickness_mm'] / 1000)};\n"
                  f"    minThickness {foam_number(first_layer_mm(setup) / 10000)};")
    else:
        sizing = (f"relativeSizes true;\n    expansionRatio {foam_number(LAYER_EXPANSION)};\n"
                  f"    finalLayerThickness {foam_number(LAYER_FINAL_RELATIVE)};\n    minThickness 0.05;")
    box = setup.get("refinement_box")
    box_geom = ""
    box_region = ""
    if isinstance(box, dict) and box.get("min_mm") and box.get("max_mm"):
        bmin = " ".join(foam_number(v / 1000) for v in box["min_mm"])
        bmax = " ".join(foam_number(v / 1000) for v in box["max_mm"])
        blevel = int(box.get("level", 1))
        box_geom = f"\n    refinementBox {{ type box; min ({bmin}); max ({bmax}); }}"
        box_region = f"\n        refinementBox {{ mode inside; level {blevel}; }}\n    "
    foam_file(case, "system", "snappyHexMeshDict", "dictionary", f"""castellatedMesh true;
snap true;
addLayers {"true" if layers else "false"};
writeFlags (layerFields);
geometry
{{
    domain {{ type triSurface; file "domain.stl";
        regions {{ {aliases} }} }}{box_geom}
}};
castellatedMeshControls
{{
    maxLocalCells 4000000;
    maxGlobalCells 8000000;
    minRefinementCells 0;
    maxLoadUnbalance 0.1;
    nCellsBetweenLevels 2;
    features ( {features} );
    refinementSurfaces
    {{
        domain
        {{
            level (0 0);
            regions
            {{
                {surfaces}
            }}
        }}
    }}
    resolveFeatureAngle 30;
    refinementRegions {{{box_region}}}
    insidePoint ({inside});
    allowFreeStandingZoneFaces false;
}}
snapControls
{{
    nSmoothPatch 3;
    tolerance 2.0;
    nSolveIter 50;
    nRelaxIter 5;
    nFeatureSnapIter 10;
    explicitFeatureSnap true;
    implicitFeatureSnap false;
}}
addLayersControls
{{
    layers {{ {wall_layers} }}
    {sizing}
    nGrow 0;
    {layer_angle}
    slipFeatureAngle 30;
    nRelaxIter 5;
    nSmoothSurfaceNormals 1;
    nSmoothNormals 3;
    nSmoothThickness 10;
    maxFaceThicknessRatio 0.5;
    maxThicknessToMedialRatio 0.6;
    minMedianAxisAngle 90;
    nBufferCellsNoExtrude 0;
    nLayerIter 50;
    nRelaxedIter 20;
}}
meshQualityControls
{{
    #includeEtc "caseDicts/mesh/generation/meshQualityDict.cfg"
    minVol {foam_number(1e-9 * size**3)};
    maxBoundarySkewness 4;
}}
mergeTolerance 1e-6;
""")
    geometry = case / "constant" / "geometry"
    geometry.mkdir(parents=True, exist_ok=True)
    source = case / "domain.stl"
    if source.is_file():
        (geometry / "domain.stl").write_bytes(source.read_bytes())
        if edges:
            write_body_surface(source, geometry / "body.stl", set(body))
    interior_names = [name for name, meta in wall_regions.items() if meta.get("interior")]
    outer_names = [name for name, meta in wall_regions.items()
                   if not meta.get("interior") and not meta.get("moving_ground")]
    has_mg = any(meta.get("moving_ground") for meta in wall_regions.values())
    if interior_names and (outer_names or has_mg):
        entries = []
        if outer_names:
            outer_list = " ".join(outer_names)
            entries.append(f"    {{ name walls; patchInfo {{ type wall; }} constructFrom patches; patches ({outer_list}); }}")
        inner_list = " ".join(interior_names)
        entries.append(f"    {{ name body; patchInfo {{ type wall; }} constructFrom patches; patches ({inner_list}); }}")
        foam_file(case, "system", "mergeWallsDict", "dictionary", "patches\n(\n" + "\n".join(entries) + "\n);\n")
    elif any(name not in ("walls", "movingGround") for name in wall_regions):
        foam_file(case, "system", "mergeWallsDict", "dictionary", """patches
(
    { name walls; patchInfo { type wall; } constructFrom patches; patches ("walls.*"); }
);
""")


def snappy_report(snappy_log, check_log):
    """Cells, cell types, worst non-orthogonality and layer coverage of a snappyHexMesh mesh."""
    report = {}
    cells = re.search(r"^\s*cells:\s*(\d+)", check_log, re.MULTILINE)
    if cells:
        report["cells"] = int(cells[1])
    types = {name: int(count) for name, count in
             re.findall(r"^\s*(hexahedra|prisms|wedges|pyramids|tet wedges|tetrahedra|polyhedra):\s*(\d+)", check_log, re.MULTILINE)}
    if types:
        report["cell_types"] = types
    angle = re.search(r"Mesh non-orthogonality Max:\s*(" + NUMBER + ")", check_log)
    if angle:
        report["max_non_orthogonality_deg"] = float(angle[1])
    # The log lists the requested layers first and the achieved ones last.
    rows = snappy_layer_rows(snappy_log)
    if rows:
        faces = sum(row["faces"] for row in rows.values())
        if faces:
            report["layers"] = {key: sum(row[key] * row["faces"] for row in rows.values() if row["faces"]) / faces
                                for key in ("average", "thickness_m", "thickness_percent")}
    return report


def snappy_layer_rows(log):
    """The last layer table reports achieved coverage, including faces with zero layers."""
    tables = log.split("overall thickness")
    if len(tables) == 1:
        return {}
    pattern = rf"^(walls\w*)[ \t]+(\d+)[ \t]+({NUMBER})[ \t]+({NUMBER})[ \t]+({NUMBER})"
    return {name: {"faces": int(faces), "average": float(mean), "thickness_m": float(thickness),
                   "thickness_percent": float(percent)}
            for name, faces, mean, thickness, percent in re.findall(pattern, tables[-1], re.MULTILINE)}


def snappy_layer_regions(case, log, wall_regions, requested):
    """Summarize the layer field before merging temporary CAD wall patches."""
    patches = read_boundary_patches(case / "constant" / "polyMesh" / "boundary")
    rows = snappy_layer_rows(log)
    path = next((case / time / "nSurfaceLayers" for time in ("0", "constant")
                 if (case / time / "nSurfaceLayers").is_file()), None)
    values = dict(PATCH_BLOCK.findall(foam_text(path))) if path else {}
    regions = []
    for name, metadata in wall_regions.items():
        count = patches.get(name, (0, 0))[1]
        row = {**metadata, "name": name, "faces": count, "minimum": None,
               "average": None, "thickness_m": None, "thickness_percent": None}
        if count:
            if name in rows:
                row.update({key: value for key, value in rows[name].items() if key != "faces"})
            if not requested or row["average"] == 0:
                row.update(minimum=0, average=0, thickness_m=0, thickness_percent=0)
            else:
                field = values.get(name, "")
                uniform = re.search(rf"\bvalue\s+uniform\s+({NUMBER})\s*;", field)
                listing = re.search(r"\bvalue\s+nonuniform\s+List<scalar>\s+(\d+)\s*\(([^()]*)\)", field)
                if uniform:
                    row["minimum"] = int(float(uniform[1]))
                elif listing and int(listing[1]) == count:
                    counts = listing[2].split()
                    if len(counts) == count:
                        row["minimum"] = int(min(map(float, counts)))
        regions.append(row)
    return regions


def patch_layer_counts(case, names):
    """{patch: layers on each of its faces} from the nSurfaceLayers field snappyHexMesh wrote."""
    path = next((case / time / "nSurfaceLayers" for time in ("0", "constant")
                 if (case / time / "nSurfaceLayers").is_file()), None)
    if path is None:
        return {}
    values, counts = dict(PATCH_BLOCK.findall(foam_text(path))), {}
    patches = read_boundary_patches(case / "constant" / "polyMesh" / "boundary")
    for name in names:
        size, field = patches.get(name, (0, 0))[1], values.get(name, "")
        uniform = re.search(rf"\bvalue\s+uniform\s+({NUMBER})\s*;", field)
        listing = re.search(r"\bvalue\s+nonuniform\s+List<scalar>\s+(\d+)\s*\(([^()]*)\)", field)
        if size and uniform:
            counts[name] = np.full(size, float(uniform[1]))
        elif size and listing and int(listing[1]) == size:
            counts[name] = np.array(listing[2].split(), dtype=float)
    return {name: row for name, row in counts.items() if row.size == patches[name][1]}


def patch_face_geometry(mesh, names):
    """{patch: (areas, centres)}, reading only the points and faces those patches use."""
    patches = {name: value for name, value in read_boundary_patches(mesh / "boundary").items() if name in names and value[1]}

    def rows(path, wanted):
        """Entries of an ASCII OpenFOAM list whose index is in the sorted list `wanted`."""
        def entries(stream):
            """One text per entry: a face with more than ten points is written over several lines."""
            entry = ""
            for line in stream:
                entry += line
                if ")" in line:
                    yield entry
                    entry = ""

        with path.open(encoding="ascii") as stream:
            for line in stream:
                if line.strip() == "(":
                    break
            position, stream = 0, entries(stream)
            for index in wanted:
                yield next(islice(stream, index - position, None))
                position = index + 1

    wanted = sorted(i for start, count in patches.values() for i in range(start, start + count))
    faces = [list(map(int, line[line.index("(") + 1:line.index(")")].split())) for line in rows(mesh / "faces", wanted)]
    used = sorted({i for face in faces for i in face})
    points = np.array([line.strip()[1:-1].split() for line in rows(mesh / "points", used)], dtype=float).reshape(-1, 3)
    local = {number: i for i, number in enumerate(used)}
    areas, centres = np.empty(len(faces)), np.empty((len(faces), 3))
    by_size = {}
    for i, face in enumerate(faces):
        by_size.setdefault(len(face), []).append(i)
    for members in by_size.values():
        corners = points[np.array([[local[p] for p in faces[i]] for i in members])]
        middle = corners.mean(axis=1)
        spokes = corners - middle[:, None]
        areas[members] = np.linalg.norm(np.cross(spokes, np.roll(spokes, -1, axis=1)).sum(axis=1), axis=1) / 2
        centres[members] = middle
    row = {number: i for i, number in enumerate(wanted)}
    return {name: (areas[row[start]:row[start] + count], centres[row[start]:row[start] + count])
            for name, (start, count) in patches.items()}


COVERAGE_ENOUGH_LAYERS = 3
COVERAGE_ZONE_MIN_PERCENT = 2.0  # Smaller zones (a mirror tip) say little about the body.


def layer_coverage(case, wall_regions, requested, setup):
    """Area share of the body in an external flow that has wall layers, before its patches are merged.

    Zones are four equal lengths along the flow, each split at half height. "regions" lists the faces
    that lose most area below COVERAGE_ENOUGH_LAYERS, with a point on such a face for the 3D view.
    None without layers, body or axes.
    """
    axes = aero_axes(setup) if requested and external_flow(setup) else None
    counts = patch_layer_counts(case, [n for n, meta in wall_regions.items() if meta.get("interior")]) if axes else {}
    if not counts:
        return None
    geometry = patch_face_geometry(case / "constant" / "polyMesh", set(counts))
    names = list(counts)
    layers = np.concatenate([counts[n] for n in names])
    areas = np.concatenate([geometry[n][0] for n in names])
    centres = np.concatenate([geometry[n][1] for n in names])
    owner = np.repeat(np.arange(len(names)), [counts[n].size for n in names])
    enough = min(COVERAGE_ENOUGH_LAYERS, requested)
    total = float(areas.sum())
    if not total > 0:
        return None

    def share(selected):
        area = float(areas[selected].sum())
        weight = areas[selected] / area
        return {"area_percent": 100 * area / total, "one_percent": 100 * float(weight[layers[selected] >= 1].sum()),
                "enough_percent": 100 * float(weight[layers[selected] >= enough].sum()),
                "average": float((weight * layers[selected]).sum())}

    along, up = centres @ np.array(axes["drag_dir"], float), centres @ np.array(axes["lift_dir"], float)
    part = np.minimum(3, (4 * (along - along.min()) / max(np.ptp(along), 1e-12)).astype(int))
    high = up > (up.min() + up.max()) / 2
    zones = []
    for i, place in enumerate(("앞", "중간 앞", "중간 뒤", "뒤")):
        for top, level in ((False, "아래"), (True, "위")):
            selected = (part == i) & (high == top)
            if areas[selected].sum() >= COVERAGE_ZONE_MIN_PERCENT / 100 * total:
                zones.append({"name": f"{place} · {level}", **share(selected)})
    regions = []
    for i, name in enumerate(names):
        thin = (owner == i) & (layers < enough)
        lost = float(areas[thin].sum())
        if lost > 0:
            middle = areas[thin] @ centres[thin] / lost
            point = centres[thin][np.argmin(np.linalg.norm(centres[thin] - middle, axis=1))]
            regions.append({"name": name, "center_mm": wall_regions[name].get("center_mm"), "lost_percent": 100 * lost / total, **share(owner == i),
                            "point_mm": (1000 * point).tolist()})
    regions.sort(key=lambda region: -region["lost_percent"])
    # Left and right only mean something for a body that is itself symmetric about its middle.
    side = centres @ np.cross(axes["drag_dir"], axes["lift_dir"])
    left = side > (side.min() + side.max()) / 2
    halves = (share(left), share(~left)) if left.any() and not left.all() else None
    symmetric = halves and abs(halves[0]["area_percent"] - halves[1]["area_percent"]) <= 1
    return {"requested": requested, "enough_layers": enough, "area_m2": total, **share(np.ones(layers.size, bool)),
            "zones": zones, "regions": regions[:8],
            "side_difference": abs(halves[0]["average"] - halves[1]["average"]) if symmetric else None}


# Proposed limits (HANDOFF task 37), from one car on three meshes: not a published standard.
VERDICT_ONE = (90, 80)  # Whole body, worst zone: area % with at least one layer.
VERDICT_ENOUGH = (80, 70)  # The same for COVERAGE_ENOUGH_LAYERS.
VERDICT_SIDE_LAYERS = 0.1
VERDICT_SPACING_RATIO = 1.3
VERDICT_LAYER_SPREAD = 0.5


def mesh_verdict(mesh, family=()):
    """Rows {label, limit, value, passed} judging an external-flow mesh before it is solved.

    family: {cells, average} of meshes of the same shape and layer settings, this one included.
    """
    coverage = mesh.get("coverage")
    if not coverage:
        return []
    rows = []

    def add(label, limit, value, passed):
        rows.append({"label": label, "limit": limit, "value": value, "passed": bool(passed)})

    angle = mesh.get("max_non_orthogonality_deg")
    add("checkMesh", "통과", "통과" + (f" · 최대 비직교각 {angle:.3g}°" if angle is not None else ""), True)
    enough = coverage["enough_layers"]
    checks = [("one_percent", "1층 이상", VERDICT_ONE)]
    if enough > 1:
        checks.append(("enough_percent", f"{enough}층 이상", VERDICT_ENOUGH))
    for key, label, (whole, zone) in checks:
        add(f"{label} 면적 · 전체", f"{whole} % 이상", f"{coverage[key]:.3g} %", coverage[key] >= whole)
        if coverage["zones"]:
            worst = min(coverage["zones"], key=lambda item: item[key])
            add(f"{label} 면적 · 최저 부위", f"{zone} % 이상", f"{worst[key]:.3g} % ({worst['name']})", worst[key] >= zone)
    if coverage.get("side_difference") is not None:
        add("좌우 평균 층 수 차이", f"{VERDICT_SIDE_LAYERS} 이하", f"{coverage['side_difference']:.2g}",
            coverage["side_difference"] <= VERDICT_SIDE_LAYERS)
    ordered = sorted({row["cells"]: row for row in family}.values(), key=lambda row: row["cells"])
    here = next((i for i, row in enumerate(ordered) if row["cells"] == mesh.get("cells")), None)
    if here is not None and len(ordered) > 1:
        near = ordered[max(0, min(here - 1, len(ordered) - 3)):][:3]
        ratios = [(b["cells"] / a["cells"]) ** (1 / 3) for a, b in zip(near, near[1:])]
        add(f"메쉬 간격 비 · {len(near)}개 비교", f"{VERDICT_SPACING_RATIO} 이상", " / ".join(f"{r:.3f}" for r in ratios),
            min(ratios) >= VERDICT_SPACING_RATIO)
        spread = max(row["average"] for row in near) - min(row["average"] for row in near)
        add(f"평균 층 수 차이 · {len(near)}개 비교", f"{VERDICT_LAYER_SPREAD} 이하",
            f"{spread:.2f} ({' / '.join(format(row['average'], '.2f') for row in near)})", spread <= VERDICT_LAYER_SPREAD)
    return rows


def gdl_flux(case, time):
    """Flow (m³/s) from the channels into the GDL across the coupled faces, or None."""
    phi = time / "phi"
    if not phi.is_file():
        return None
    entries = patch_content(foam_text(phi), "nonConformalCyclic_on_channelCouple")
    values = re.search(r"\bvalue\s+nonuniform\s+List<scalar>\s+\d+\s*\((.*?)\)", entries, re.DOTALL)
    if values is None:
        return 0.0 if re.search(r"\bvalue\s+(uniform\s+0|nonuniform\s+0\s*\(\s*\))", entries) else None
    # phi on the channel side is positive out of the channel cells.
    return math.fsum(value for value in map(float, values[1].split()) if value > 0)


def non_orthogonal_correctors(max_angle):
    """Pressure non-orthogonal correctors for a mesh's largest non-orthogonality (degrees).

    Each corrector is a full extra pressure solve. Near-orthogonal meshes gain
    nothing from them: at 1° and 11° the pressure drop was identical to nine
    digits with none. On a 62° tetrahedral mesh (35,256 cells, 2026-11-28)
    one corrector left the steady pressure residual stuck at 2.6e-6, so the
    run used all 2,000 iterations (58 s); two converged in 84 (3 s) to the
    same pressure drop within 1.4e-7.
    """
    return 0 if max_angle <= 20 else 2


def write_decomposition(case, processes):
    """decomposeParDict splitting the mesh into `processes` parts (scotch: no geometry input)."""
    foam_file(case, "system", "decomposeParDict", "dictionary",
              f"numberOfSubdomains {int(processes)};\ndecomposer scotch;\n")


def processor_folders(case):
    """processorN folders of a decomposed case, in N order."""
    folders = [folder for folder in case.glob("processor*") if folder.is_dir() and folder.name[9:].isdigit()]
    return sorted(folders, key=lambda folder: int(folder.name[9:]))


def same_solver_settings(settings):
    """Whether a run's recorded solver settings are the current profile's."""
    settings = settings or {}
    if settings.get("convection_scheme", "upwind") != "upwind":
        return False
    if settings.get("max_courant", 0.5) != 0.5:
        return False
    profile = settings.get("profile")
    if profile == SOLVER_PROFILE:
        return True
    angle, correctors = settings.get("max_non_orthogonality_deg"), settings.get("non_orthogonal_correctors")
    return (profile in LEGACY_PROFILES and isinstance(angle, (int, float))
            and correctors == non_orthogonal_correctors(angle))


def set_non_orthogonal_correctors(case, check_mesh_log):
    """Tune fvSolution from checkMesh; return (max non-orthogonality, correctors) or None."""
    found = re.search(r"Mesh non-orthogonality Max:\s*(" + NUMBER + ")", check_mesh_log)
    if not found:
        return None
    angle = float(found[1])
    correctors = non_orthogonal_correctors(angle)
    path = case / "system" / "fvSolution"
    path.write_text(re.sub(r"nNonOrthogonalCorrectors \d+;", f"nNonOrthogonalCorrectors {correctors};",
                           path.read_text(encoding="utf-8")), encoding="utf-8")
    return angle, correctors


def foam_text(path):
    return FOAM_COMMENTS.sub("", path.read_text(encoding="utf-8"))


def mesh_list(path):
    text = foam_text(path)
    match = re.search(r"\bFoamFile\s*\{([^{}]*)\}\s*(\d+)\s*([({])(.*)[)}]\s*$", text, re.DOTALL)
    if not match or not re.search(r"\bformat\s+ascii\s*;", match[1]):
        raise ValueError(f"{path.name} 메쉬 목록의 ASCII 형식을 읽을 수 없습니다.")
    return int(match[2]), match[3], match[4]


def read_boundary_patches(path):
    count, opening, block = mesh_list(path)
    patches = {}
    for patch in PATCH_BLOCK.finditer(block):
        name, entries = patch.groups()
        start = re.search(r"\bstartFace\s+(\d+)\s*;", entries)
        size = re.search(r"\bnFaces\s+(\d+)\s*;", entries)
        if start is None or size is None or name in patches:
            raise ValueError(f"{name} 경계 패치를 읽을 수 없습니다.")
        patches[name] = (int(start[1]), int(size[1]))
    if opening != "(" or count != len(patches):
        raise ValueError("메쉬의 경계 패치 목록을 읽을 수 없습니다.")
    return patches


def boundary_patches(path):
    patches = read_boundary_patches(path)
    has_wall = any(patches.get(name, (0, 0))[1] for name in ("walls", "body", "movingGround"))
    if any(not patches.get(name, (0, 0))[1] for name in ("inlet", "outlet")) or not has_wall:
        raise ValueError("메쉬에서 입구, 출구 또는 벽 패치를 찾을 수 없습니다.")
    extra = {name for name in set(patches) - PATCHES - {"defaultFaces", "slip", "freestream", "movingGround", "body"}
             if name not in GDL_PATCHES_READ and not name.startswith("nonConformal")}
    if extra or patches.get("defaultFaces", (0, 0))[1]:
        raise ValueError("입구, 출구, 벽 이외에 할당되지 않은 메쉬 경계가 있습니다.")
    return patches


def match_inlet_flow(case, setup):
    """Keep a typed flow rate exact when the meshed inlet area differs from the CAD face (curved edges).

    The inlet speed is the flow divided by the CAD area, but a faceted round
    inlet meshes smaller, so less gas would enter. Rescale the fixed inlet
    velocity in 0/U to the patch area and return that area in mm², or None
    when the inlet was given as a speed or the areas already agree.
    """
    if setup.get("inlet_kind") != "flow":
        return None
    _, areas = mesh_geometry(case)
    patch = math.fsum(area for _, area in areas["inlet"]) * 1e6
    intended = setup["inlet"]["area_mm2"]
    if math.isclose(patch, intended, rel_tol=1e-6):
        return None
    speed = setup["inlet_speed_m_s"] * intended / patch
    vector = " ".join(foam_number(-component * speed) for component in setup["inlet"]["normal"])
    path = case / "0" / "U"
    text, count = re.subn(r"(\binlet\s*\{\s*type fixedValue; value uniform )\([^)]*\)",
                          lambda match: match[1] + f"({vector})", path.read_text(encoding="utf-8"), count=1)
    if count != 1:
        raise ValueError("입구 속도 경계를 찾지 못해 유량을 메쉬 면적에 맞추지 못했습니다.")
    path.write_text(text, encoding="utf-8")
    return patch


def set_wall_type(case):
    """Promote wall physical surfaces (walls, movingGround, body) to OpenFOAM wall patch type."""
    path = case / "constant" / "polyMesh" / "boundary"
    boundary_patches(path)
    text = path.read_text(encoding="utf-8")
    adjusted = text
    total = 0
    for name in ("walls", "movingGround", "body"):
        adjusted, count = re.subn(rf"(\b{name}\s*\{{[^{{}}]*?\btype\s+)(?:patch|wall)(?=\s*;)", r"\g<1>wall",
                                  adjusted, count=1)
        total += count
    if total < 1:
        raise ValueError("벽 경계 패치의 종류를 확인할 수 없습니다.")
    if adjusted != text:
        temporary = path.with_suffix(".tmp")
        temporary.write_text(adjusted, encoding="utf-8")
        temporary.replace(path)


def labels_array(path):
    count, opening, values = mesh_list(path)
    if opening == "{":
        value = int(values.strip())
        if value < 0:
            raise ValueError(f"{path.name} 메쉬 번호 목록이 올바르지 않습니다.")
        return np.full(count, value, dtype=np.int32)
    stripped = values.strip()
    try:
        parsed = list(map(int, stripped.split())) if stripped else []
    except ValueError as error:
        raise ValueError(f"{path.name} 메쉬 번호 목록이 올바르지 않습니다.") from error
    arr = np.asarray(parsed, dtype=np.int64)
    if arr.size != count or (arr.size and arr.min() < 0):
        raise ValueError(f"{path.name} 메쉬 번호 목록이 올바르지 않습니다.")
    return arr.astype(np.int32)


def labels(path):
    return labels_array(path).tolist()


def vector_rows_array(text, count):
    if count == 0:
        if text.strip():
            raise ValueError("OpenFOAM 좌표 또는 속도 벡터를 읽을 수 없습니다.")
        return np.empty((0, 3), dtype=np.float64)
    if text.count("(") != count or text.count(")") != count:
        raise ValueError("OpenFOAM 좌표 또는 속도 벡터를 읽을 수 없습니다.")
    try:
        parsed = list(map(float, text.translate(_PAREN_TRANS).split()))
    except ValueError as error:
        raise ValueError("OpenFOAM 좌표 또는 속도 벡터를 읽을 수 없습니다.") from error
    arr = np.asarray(parsed, dtype=np.float64)
    if arr.size != count * 3 or not np.isfinite(arr).all():
        raise ValueError("OpenFOAM 좌표 또는 속도 벡터를 읽을 수 없습니다.")
    return arr.reshape(count, 3)


def vector_rows(text, count):
    return list(map(tuple, vector_rows_array(text, count).tolist()))


def field_values(text, keyword, kind, count):
    size = 3 if kind == "vector" else 1
    field = re.search(rf"\b{keyword}\s+(uniform|nonuniform)\s+([^;]+);", text)
    if field is None:
        raise ValueError(f"{keyword} 필드 값을 찾을 수 없습니다.")
    if field[1] == "uniform":
        row = tuple(map(float, field[2].strip().strip("()").split()))
        if len(row) == size and all(map(math.isfinite, row)):
            return [row if size == 3 else row[0]] * count
    else:
        if count == 0 and field[2].strip() in ("0()", "0 ()", "0"):
            return []
        block = re.fullmatch(rf"List<\s*{kind}\s*>\s+(\d+)\s*\((.*)\)\s*", field[2], re.DOTALL)
        if block and int(block[1]) == count:
            if size == 3:
                return vector_rows(block[2], count)
            try:
                rows = list(map(float, block[2].split()))
            except ValueError:
                rows = []
            if len(rows) == count and all(map(math.isfinite, rows)):
                return rows
    raise ValueError(f"{keyword} 필드에 유효한 {count}개 값이 없습니다.")


def latest_time(case):
    candidates = []
    for directory in case.iterdir():
        if not directory.is_dir():
            continue
        try:
            instant = float(directory.name)
        except ValueError:
            continue
        if math.isfinite(instant) and instant > 0 and all((directory / field).is_file() for field in ("p", "U")):
            candidates.append((instant, directory))
    if not candidates:
        raise ValueError("해석 시간 폴더에 계산한 압력과 속도 필드가 없습니다.")
    return max(candidates)[1]


INTERNAL_FIELD_RE = re.compile(r"(?m)^internalField\b[^;]*;")


def copy_initial_fields(source_case, target_case, setup):
    """Copy internalField values from a solved steady run into target_case/0/, keeping target BCs."""
    src_time = latest_time(source_case)
    fields = ("U", "p") + (("k", "omega", "nut") if setup.get("flow_model", "laminar") == "kOmegaSST" else ())
    copied = []
    for name in fields:
        src_path = src_time / name
        dst_path = target_case / "0" / name
        if not (src_path.is_file() and dst_path.is_file()):
            continue
        src_match = INTERNAL_FIELD_RE.search(src_path.read_text(encoding="utf-8", errors="replace"))
        dst_text = dst_path.read_text(encoding="utf-8", errors="replace")
        dst_match = INTERNAL_FIELD_RE.search(dst_text)
        if not (src_match and dst_match):
            continue
        updated = dst_text[:dst_match.start()] + src_match.group(0) + dst_text[dst_match.end():]
        dst_path.write_text(updated, encoding="utf-8")
        copied.append(name)
    if "U" not in copied or "p" not in copied:
        raise ValueError("원본 정상 해석에서 속도(U)와 압력(p) 초기장을 복사하지 못했습니다.")
    return copied


def face_area(points, ids):
    origin = points[ids[0]]
    vectors = [tuple(value - offset for value, offset in zip(points[index], origin)) for index in ids[1:]]
    cross_products = (
        (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])
        for a, b in zip(vectors, vectors[1:])
    )
    return 0.5 * math.hypot(*(math.fsum(axis) for axis in zip(*cross_products)))


def mesh_points_array(mesh):
    count, opening, rows = mesh_list(mesh / "points")
    if opening != "(":
        raise ValueError("OpenFOAM 메쉬 점 목록을 읽을 수 없습니다.")
    return vector_rows_array(rows, count)


def mesh_points(mesh):
    return list(map(tuple, mesh_points_array(mesh).tolist()))


def mesh_faces_csr(mesh, owner_count, point_count):
    count, opening, text = mesh_list(mesh / "faces")
    if opening != "(" or count != owner_count:
        raise ValueError("메쉬 면과 소유 셀 목록의 길이가 일치하지 않습니다.")
    if count == 0:
        return np.zeros(1, dtype=np.int32), np.empty(0, dtype=np.int32)
    marked = text.replace("(", " -1 ").replace(")", " ")
    try:
        parsed = list(map(int, marked.split()))
    except ValueError as error:
        raise ValueError("OpenFOAM 메쉬 면 목록을 읽을 수 없습니다.") from error
    arr = np.asarray(parsed, dtype=np.int64)
    markers = np.flatnonzero(arr == -1)
    if markers.size != count or markers[0] != 1:
        raise ValueError("OpenFOAM 메쉬 면 목록을 읽을 수 없습니다.")
    lengths = arr[markers - 1]
    if (lengths < 3).any():
        raise ValueError("메쉬 면의 점 목록이 올바르지 않습니다.")
    if count > 1 and not (markers[1:] - markers[:-1] - 2 == lengths[:-1]).all():
        raise ValueError("메쉬 면의 점 목록이 올바르지 않습니다.")
    if arr.size - 1 - markers[-1] != lengths[-1]:
        raise ValueError("메쉬 면의 점 목록이 올바르지 않습니다.")
    keep = np.ones(arr.size, dtype=bool)
    keep[markers] = False
    keep[markers - 1] = False
    nodes_arr = arr[keep]
    if nodes_arr.size and (nodes_arr.min() < 0 or nodes_arr.max() >= point_count):
        raise ValueError("메쉬 면의 점 목록이 올바르지 않습니다.")
    face_ptr = np.zeros(count + 1, dtype=np.int32)
    np.cumsum(lengths, out=face_ptr[1:])
    return face_ptr, nodes_arr.astype(np.int32)


def mesh_faces(mesh, owner_count, point_count):
    face_ptr, face_nodes = mesh_faces_csr(mesh, owner_count, point_count)
    nodes_list = face_nodes.tolist()
    ptr_list = face_ptr.tolist()
    for i in range(len(ptr_list) - 1):
        yield tuple(nodes_list[ptr_list[i]:ptr_list[i + 1]])


def mesh_geometry(case):
    mesh = case / "constant" / "polyMesh"
    patches = boundary_patches(mesh / "boundary")
    owners = labels(mesh / "owner")
    neighbours = labels(mesh / "neighbour")
    cells = 1 + max(max(owners, default=-1), max(neighbours, default=-1))
    if not cells:
        raise ValueError("OpenFOAM 메쉬에 계산 셀이 없습니다.")
    end_patches = ("inlet", "outlet")
    spans = {name: range(start, start + size) for name, (start, size) in patches.items() if name in end_patches}
    if any(span.stop > len(owners) for span in spans.values()):
        raise ValueError("메쉬 면과 경계 패치 범위가 일치하지 않습니다.")
    points = mesh_points(mesh)
    areas = {name: [] for name in end_patches}
    for face_index, ids in enumerate(mesh_faces(mesh, len(owners), len(points))):
        for name, span in spans.items():
            if face_index in span:
                area = face_area(points, ids)
                if not math.isfinite(area) or area <= 0:
                    raise ValueError("입구 또는 출구에서 유효하지 않은 메쉬 면을 찾았습니다.")
                areas[name].append((owners[face_index], area))
    if any(len(areas[name]) != len(spans[name]) for name in end_patches):
        raise ValueError("입구 또는 출구의 메쉬 면을 읽을 수 없습니다.")
    return cells, areas


def patch_content(text, name):
    entries = re.search(rf"\b{name}\s*\{{([^{{}}]*)\}}", text)
    return entries[1] if entries else ""


def patch_fluxes(time, areas):
    phi = time / "phi"
    if not phi.is_file():
        return None, None
    text = foam_text(phi)
    flow = []
    for name in ("inlet", "outlet"):
        entries = patch_content(text, name)
        if re.search(r"\bvalue\b", entries):
            flow.append(math.fsum(field_values(entries, "value", "scalar", len(areas[name]))))
        else:
            flow.append(None)
    return tuple(flow)


def area_average(pressures, faces, total_area):
    return math.fsum(pressure * area for pressure, (_, area) in zip(pressures, faces)) / total_area


def aero_axes(setup):
    """Unit drag/lift/lateral directions and axis names ('x'|'y'|'z') from inlet normal."""
    normal = (setup or {}).get("inlet", {}).get("normal")
    if not normal or len(normal) != 3:
        return None
    norm = math.hypot(*normal)
    if norm <= 0:
        return None
    drag_dir = [-c / norm for c in normal]
    axis_names = ("x", "y", "z")
    unit_axes = ((1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0))
    drag_idx = max(range(3), key=lambda i: abs(drag_dir[i]))
    lift_idx = 1 if drag_idx == 2 else 2
    lateral_idx = 3 - drag_idx - lift_idx
    return {
        "drag_dir": drag_dir,
        "lift_dir": list(unit_axes[lift_idx]),
        "lateral_dir": list(unit_axes[lateral_idx]),
        "drag_axis": axis_names[drag_idx],
        "lift_axis": axis_names[lift_idx],
        "lateral_axis": axis_names[lateral_idx],
        "drag_idx": drag_idx,
    }


def frontal_area_info(mesh_dir, patch_name, drag_dir):
    """Projected frontal area (m²) of `patch_name` normal to `drag_dir`, plus domain cross-section.

    For a closed body the front and back projected sums match, so their average is used.
    When a grounded/open body misses a contact face (front/back differ by > 5 %), the
    windward (front) projection sum is used instead so missing faces do not under-report area.
    """
    patches = read_boundary_patches(mesh_dir / "boundary")
    if patch_name not in patches or not patches[patch_name][1]:
        return None
    start, count = patches[patch_name]
    owners = labels(mesh_dir / "owner")
    points = mesh_points(mesh_dir)
    if not points:
        return None
    faces = list(mesh_faces(mesh_dir, len(owners), len(points)))
    pos = neg = 0.0
    dx, dy, dz = drag_dir
    for face in faces[start:start + count]:
        if len(face) < 3:
            continue
        p0 = points[face[0]]
        sx = sy = sz = 0.0
        for i in range(1, len(face) - 1):
            p1, p2 = points[face[i]], points[face[i + 1]]
            ax, ay, az = p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]
            bx, by, bz = p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]
            sx += 0.5 * (ay * bz - az * by)
            sy += 0.5 * (az * bx - ax * bz)
            sz += 0.5 * (ax * by - ay * bx)
        proj = sx * dx + sy * dy + sz * dz
        if proj > 0:
            pos += proj
        elif proj < 0:
            neg += -proj
    peak = max(pos, neg)
    if peak <= 0:
        return None
    if abs(pos - neg) / peak > 0.05:
        area, method = (pos, "front") if pos > 0 else (neg, "back")
    else:
        area, method = 0.5 * (pos + neg), "average"
    xs, ys, zs = zip(*points)
    spans = (max(xs) - min(xs), max(ys) - min(ys), max(zs) - min(zs))
    drag_idx = max(range(3), key=lambda i: abs(drag_dir[i]))
    other = [spans[i] for i in range(3) if i != drag_idx]
    cross_area = other[0] * other[1] if other[0] > 0 and other[1] > 0 else None
    return {
        "area_m2": area,
        "method": method,
        "front_area_m2": pos,
        "back_area_m2": neg,
        "domain_cross_area_m2": cross_area,
    }


def frontal_area_m2(mesh_dir, patch_name, drag_dir):
    """Projected frontal area (m²) of `patch_name` normal to `drag_dir`."""
    info = frontal_area_info(mesh_dir, patch_name, drag_dir)
    return info["area_m2"] if info else None


def read_body_force_series(case):
    """Read time-ordered [(time, pressure_xyz, viscous_xyz), ...] across all bodyForces time folders."""
    root = case / "postProcessing" / "bodyForces"
    if not root.is_dir():
        return []
    folders = []
    for folder in root.iterdir():
        if folder.is_dir():
            try:
                folders.append((float(folder.name), folder))
            except ValueError:
                pass
    by_time = {}
    num_re = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?")
    for _, folder in sorted(folders):
        for filename in ("forces.dat", "force.dat"):
            path = folder / filename
            if not path.is_file():
                continue
            with path.open(encoding="utf-8", errors="replace") as lines:
                for line in lines:
                    stripped = line.strip()
                    if not stripped or stripped.startswith("#"):
                        continue
                    nums = [float(v) for v in num_re.findall(stripped)]
                    if len(nums) >= 7 and all(math.isfinite(v) for v in nums[:7]):
                        by_time[nums[0]] = (nums[1:4], nums[4:7])
            break
    return [(t, *by_time[t]) for t in sorted(by_time)]


def read_body_forces(case):
    """Read the latest (pressure_xyz, viscous_xyz) force vectors in N from postProcessing/bodyForces."""
    series = read_body_force_series(case)
    return (series[-1][1], series[-1][2]) if series else None


def read_body_yplus(case, patch_name="body"):
    """Read latest (min, max, mean) y+ for `patch_name` from postProcessing/bodyYPlus."""
    root = case / "postProcessing" / "bodyYPlus"
    if not root.is_dir():
        return None
    folders = []
    for folder in root.iterdir():
        if folder.is_dir():
            try:
                folders.append((float(folder.name), folder))
            except ValueError:
                pass
    latest = None
    for _, folder in sorted(folders):
        path = folder / "yPlus.dat"
        if not path.is_file():
            continue
        with path.open(encoding="utf-8", errors="replace") as lines:
            for line in lines:
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                parts = stripped.split()
                if len(parts) >= 5 and parts[1] == patch_name:
                    try:
                        vals = [float(parts[2]), float(parts[3]), float(parts[4])]
                    except ValueError:
                        continue
                    if all(math.isfinite(v) for v in vals):
                        latest = {"min": vals[0], "max": vals[1], "mean": vals[2]}
    return latest


def _mean_std(values):
    mean = math.fsum(values) / len(values)
    var = math.fsum((v - mean) ** 2 for v in values) / len(values)
    return mean, math.sqrt(max(0.0, var))


def _time_weighted_mean_std(times, values):
    """Trapezoidal physical-time-weighted mean and std for adaptive time-step series."""
    if len(values) <= 1 or len(times) != len(values):
        return _mean_std(values)
    total_dt = math.fsum(max(0.0, times[i + 1] - times[i]) for i in range(len(times) - 1))
    if total_dt <= 0.0:
        return _mean_std(values)
    mean = math.fsum(
        0.5 * (values[i] + values[i + 1]) * max(0.0, times[i + 1] - times[i])
        for i in range(len(times) - 1)
    ) / total_dt
    var = math.fsum(
        0.5 * ((values[i] - mean) ** 2 + (values[i + 1] - mean) ** 2) * max(0.0, times[i + 1] - times[i])
        for i in range(len(times) - 1)
    ) / total_dt
    return mean, math.sqrt(max(0.0, var))


# CFD best practice for bluff bodies (COST 732 / Franke et al.): blockage <= 3 %.
# Same limit as channel_ui/flow.js BLOCKAGE_LIMIT (user decision 2026-12-02).
BLOCKAGE_LIMIT_PERCENT = 3.0


def external_flow(setup):
    """Whether the run models flow around a body: some outer face is slip, freestream or a moving ground.

    An internal channel also has walls away from its bounding box (rib sides of
    a serpentine), which the mesh still names 'body' and the fields must cover,
    but drag, Cd and blockage of those walls mean nothing. Keep in step with
    flow.js externalFlow.
    """
    return any(setup.get(key) for key in ("slip_faces", "has_slip", "freestream_faces", "has_freestream",
                                          "moving_ground_faces", "has_moving_ground"))


CD_WINDOW = 200
CD_BAND_LIMIT_PERCENT = 1.0


def drag_stability(values):
    """Whether the drag coefficient of a steady run settled over its last CD_WINDOW iterations.

    The solver stops on residuals and pressure drop, which can be flat while the wake still swings.
    100 iterations are too few: a car run changed 1.0 % in them on its way from 0.33 to 0.354.
    An unsettled run either oscillates about a constant mean (more iterations do not help) or drifts.
    """
    if len(values) < CD_WINDOW:
        return {"cd_state": "short", "cd_iterations": len(values)}
    tail = values[-CD_WINDOW:]
    half = CD_WINDOW // 2
    low, high, mean = min(tail), max(tail), math.fsum(tail) / CD_WINDOW
    band = 100 * (high - low) / abs(mean) if mean else None
    shift = abs(math.fsum(tail[half:]) - math.fsum(tail[:half])) / half
    state = ("settled" if band is not None and band <= CD_BAND_LIMIT_PERCENT
             else "oscillating" if shift <= 0.25 * (high - low) else "drifting")
    return {"cd_state": state, "cd_iterations": CD_WINDOW, "cd_band_percent": band,
            "cd_tail_mean": mean, "cd_tail_min": low, "cd_tail_max": high}


AVERAGING_MIN_ROWS = 20
# The flow around a body needs this many body lengths of travel (length = sqrt of the frontal area) to
# forget its initial field, and the mean needs as many again to say anything.
AVERAGING_BODY_LENGTHS = 10
AVERAGING_SHIFT_LIMIT_PERCENT = 1.0
AVERAGING_LATEST_FRACTION = 0.75


def averaging_start(times, values, floor=0.0, settle=0.0):
    """Time (s) from which a transient signal is averaged: where its start-up is over.

    MSER rule: drop the start-up whose removal makes the standard error of the remaining mean smallest,
    on an even time grid because steps are adaptive. The record counts from `floor` (the last inlet flow
    change) and its first `settle` seconds are always dropped. The last quarter is always kept: a signal
    still changing there is reported by averaging_check instead. None for too short a record."""
    pairs = [(t, v) for t, v in zip(times, values) if t >= floor - 1e-12 and v is not None and math.isfinite(v)]
    if len(pairs) < AVERAGING_MIN_ROWS or pairs[-1][0] <= pairs[0][0]:
        return None
    t, v = (np.array(column, dtype=float) for column in zip(*pairs))
    grid = np.linspace(t[0], t[-1], 2001)
    signal = np.interp(grid, t, v)
    signal -= signal[-1]  # Keeps the sums of squares accurate for a large constant part.
    left = np.arange(len(grid), 0, -1)
    total, squares = (np.cumsum(x[::-1])[::-1] for x in (signal, signal ** 2))
    error = (squares - total ** 2 / left) / left ** 2
    last = int(AVERAGING_LATEST_FRACTION * (len(grid) - 1))
    first = min(int(np.searchsorted(grid, floor + settle - 1e-12)), last)
    chosen = grid[first + int(np.argmin(error[first:last + 1]))]
    return float(t[min(int(np.searchsorted(t, chosen - 1e-12)), len(t) - 1)])


def averaging_check(times, values, minimum=0.0):
    """Whether the mean over a window holds: its first and second half must average the same.

    short: the window is under `minimum` seconds or has too few steps; drifting: the halves differ by more
    than AVERAGING_SHIFT_LIMIT_PERCENT of the mean, so the run is too short or still starting up."""
    pairs = [(t, v) for t, v in zip(times, values) if v is not None and math.isfinite(v)]
    result = {"avg_state": "short", "avg_shift_percent": None, "avg_first_mean": None, "avg_second_mean": None,
              "avg_min_window_s": minimum}
    if len(pairs) < AVERAGING_MIN_ROWS:
        return result
    t, v = map(list, zip(*pairs))
    half = min(max(bisect_left(t, (t[0] + t[-1]) / 2), 1), len(t) - 2)
    mean, _ = _time_weighted_mean_std(t, v)
    first, _ = _time_weighted_mean_std(t[:half + 1], v[:half + 1])
    second, _ = _time_weighted_mean_std(t[half:], v[half:])
    shift = 100 * abs(second - first) / abs(mean) if mean else None
    result.update(avg_first_mean=first, avg_second_mean=second, avg_shift_percent=shift)
    if t[-1] - t[0] >= minimum - 1e-12:
        result["avg_state"] = ("settled" if shift is not None and shift <= AVERAGING_SHIFT_LIMIT_PERCENT
                               else "drifting")
    return result


def body_passage_time(setup, area):
    """Seconds the inlet flow takes to travel AVERAGING_BODY_LENGTHS body lengths."""
    speed = abs(setup.get("inlet_speed_m_s") or 0.0)
    return AVERAGING_BODY_LENGTHS * math.sqrt(area) / speed if speed and area and area > 0 else 0.0


def last_scheduled_change(setup):
    """A mean across different inlet flows answers nothing: the automatic window starts after the last one."""
    return max((float(row["time_s"]) for row in setup.get("flow_schedule") or []), default=0.0)


def aerodynamics(case, setup, start=None, known=None):
    """Compute drag/lift/lateral forces (N), frontal area (m²), blockage (%), y+ and Cd/Cl on body.

    A transient run is averaged from `start` (s), or from averaging_start of its drag when None.
    `known`: the aerodynamics stored for this case, whose areas save reading the mesh again."""
    series = read_body_force_series(case)
    if not series:
        return None
    axes = aero_axes(setup)
    if not axes:
        return None
    transient = setup.get("mode") == "transient"
    if transient and start is not None and sum(row[0] >= start - 1e-12 for row in series) < 2:
        raise ValueError(f"분석 시작 시각 {start:.3g} s 뒤에는 평균할 기록이 없습니다. "
                         f"마지막 기록 {series[-1][0]:.3g} s보다 앞선 시각을 입력하거나 칸을 비워 자동으로 두세요.")
    if known and known.get("frontal_area_m2") and known.get("frontal_area_method"):
        area_info = {"area_m2": known["frontal_area_m2"], "method": known["frontal_area_method"],
                     "domain_cross_area_m2": known.get("domain_cross_area_m2")}
    else:
        area_info = frontal_area_info(case / "constant" / "polyMesh", "body", axes["drag_dir"])
    if not area_info or area_info["area_m2"] <= 0:
        return None
    area = area_info["area_m2"]
    q = 0.5 * setup["rho"] * (setup["inlet_speed_m_s"] ** 2)
    denom = q * area
    d_dir, l_dir, lat_dir = axes["drag_dir"], axes["lift_dir"], axes["lateral_dir"]

    if transient:
        passage = body_passage_time(setup, area)
        if start is None:
            drag_series = [math.fsum((a + b) * c for a, b, c in zip(fp, fv, d_dir)) for _, fp, fv in series]
            avg_start = averaging_start([row[0] for row in series], drag_series,
                                        last_scheduled_change(setup), passage)
            if avg_start is None:  # Too few steps to judge: the second half.
                avg_start = 0.5 * series[-1][0]
        else:
            avg_start = float(start)
        window = [row for row in series if row[0] >= avg_start - 1e-12]
    else:
        window = [series[-1]]

    drag_p_vals = [math.fsum(a * b for a, b in zip(fp, d_dir)) for _, fp, _ in window]
    drag_v_vals = [math.fsum(a * b for a, b in zip(fv, d_dir)) for _, _, fv in window]
    drag_vals = [p + v for p, v in zip(drag_p_vals, drag_v_vals)]
    lift_vals = [math.fsum((a + b) * c for a, b, c in zip(fp, fv, l_dir)) for _, fp, fv in window]
    lat_vals = [math.fsum((a + b) * c for a, b, c in zip(fp, fv, lat_dir)) for _, fp, fv in window]

    times = [row[0] for row in window]
    avg = (lambda vals: _time_weighted_mean_std(times, vals)) if transient else _mean_std
    drag, drag_std = avg(drag_vals)
    drag_p, _ = avg(drag_p_vals)
    drag_v, _ = avg(drag_v_vals)
    lift, lift_std = avg(lift_vals)
    lateral, lateral_std = avg(lat_vals)

    cross = area_info.get("domain_cross_area_m2")
    blockage = (100.0 * area / cross) if cross and cross > 0 else None
    yplus = read_body_yplus(case, "body")
    sst = setup.get("flow_model", "laminar") == "kOmegaSST"
    # Walls use Spalding's law (write_case), valid from the viscous sublayer to the log layer,
    # so only y+ above the log layer is a problem. Same bands as flow.js yPlusBand.
    yplus_warning = bool(sst and yplus and yplus["max"] > 300.0)
    result = {
        "drag_force_n": drag,
        "drag_pressure_n": drag_p,
        "drag_viscous_n": drag_v,
        "lift_force_n": lift,
        "lateral_force_n": lateral,
        "drag_axis": axes["drag_axis"],
        "lift_axis": axes["lift_axis"],
        "lateral_axis": axes["lateral_axis"],
        "frontal_area_m2": area,
        "frontal_area_method": area_info["method"],
        "domain_cross_area_m2": cross,
        "blockage_percent": blockage,
        "blockage_warning": bool(blockage is not None and blockage > BLOCKAGE_LIMIT_PERCENT),
        "has_freestream": bool(setup.get("freestream_faces")),
        "dynamic_pressure_pa": q,
        "cd": drag / denom if denom > 0 else None,
        "cl": lift / denom if denom > 0 else None,
        "time_averaged": transient,
    }
    if transient:
        result.update(
            drag_force_std_n=drag_std,
            lift_force_std_n=lift_std,
            lateral_force_std_n=lateral_std,
            cd_std=drag_std / denom if denom > 0 else None,
            cl_std=lift_std / denom if denom > 0 else None,
            avg_start_s=window[0][0],
            avg_end_s=window[-1][0],
            avg_samples=len(window),
            avg_auto=start is None,
            **averaging_check(times, [value / denom for value in drag_vals] if denom > 0 else drag_vals, passage),
        )
    elif denom > 0:
        result.update(drag_stability([math.fsum((a + b) * c for a, b, c in zip(fp, fv, d_dir)) / denom
                                      for _, fp, fv in series]))
    if yplus:
        result.update(
            yplus_min=yplus["min"],
            yplus_mean=yplus["mean"],
            yplus_max=yplus["max"],
            yplus_warning=yplus_warning,
        )
    return result


def analyse(case, setup):
    """Extract SI-unit fields and pressure drop from the latest solved time."""
    time = latest_time(case)
    if setup["mode"] == "transient" and not math.isclose(float(time.name), setup["end_time_s"], rel_tol=1e-8):
        raise ValueError("설정한 종료 시각의 비정상 유동 결과를 찾을 수 없습니다.")
    cells, areas = mesh_geometry(case)
    centres = field_values(foam_text(time / "C"), "internalField", "vector", cells)
    velocity = field_values(foam_text(time / "U"), "internalField", "vector", cells)
    pressure_text = foam_text(time / "p")
    pressure = field_values(pressure_text, "internalField", "scalar", cells)
    rho = setup["rho"]
    inlet_area = math.fsum(area for _, area in areas["inlet"])
    outlet_area = math.fsum(area for _, area in areas["outlet"])
    # The inlet's zeroGradient condition copies the owner-cell pressure onto each face.
    inlet_pressure = area_average((pressure[owner] for owner, _ in areas["inlet"]), areas["inlet"], inlet_area) * rho
    outlet_values = field_values(patch_content(pressure_text, "outlet"), "value", "scalar", len(areas["outlet"]))
    outlet_pressure = area_average(outlet_values, areas["outlet"], outlet_area) * rho
    q_in, q_out = patch_fluxes(time, areas)
    imbalance = 100 * abs(q_in + q_out) / abs(q_in) if q_in and q_out is not None else None
    solver_log = case / "log.foamRun"
    converged = None
    if setup["mode"] == "steady" and solver_log.is_file():
        with solver_log.open(encoding="utf-8", errors="replace") as source:
            converged = any("SIMPLE solution converged" in line for line in source)

    analysis = case / "analysis"
    analysis.mkdir(exist_ok=True)
    sample_size = min(cells, PROFILE_LIMIT)
    sample_indices = {0}
    if sample_size > 1:
        sample_indices = {index * (cells - 1) // (sample_size - 1) for index in range(sample_size)}
    profile = []
    speeds = [math.hypot(*vector) for vector in velocity]
    with (analysis / "profile.csv").open("w", encoding="utf-8", newline="") as output:
        rows = csv.writer(output)
        rows.writerow(PROFILE_FIELDS)
        for index, (point, vector, speed, p) in enumerate(zip(centres, velocity, speeds, pressure)):
            row = (*point, *vector, speed, p * rho)
            if index in sample_indices:
                profile.append(dict(zip(PROFILE_FIELDS, row)))
            rows.writerow(row)

    summary = {
        "mode": setup["mode"], "time_directory": time.name, "cells": cells,
        "inlet_pressure_pa": inlet_pressure, "outlet_pressure_pa": outlet_pressure,
        "pressure_drop_pa": inlet_pressure - outlet_pressure,
        "max_speed_m_s": max(speeds), "mean_speed_m_s": math.fsum(speeds) / cells,
        "inlet_mesh_area_m2": inlet_area, "outlet_mesh_area_m2": outlet_area,
        "inlet_phi_m3_s": q_in, "outlet_phi_m3_s": q_out, "flux_imbalance_percent": imbalance,
        "steady_converged": converged,
    }
    if setup["mode"] == "steady":
        history = pressure_drop_history(case, rho)
        early_file = case / "early_converged.json"
        manual = (case.parent / "finish.request").exists()
        summary["stop_reason"] = ("사용자 조기 종료" if manual else "OpenFOAM 수렴" if converged
                                  else "최대 반복 도달" if float(time.name) >= 2000 else "종료 사유 미확인")
        if early_file.is_file() and not manual:
            try:
                info = json.loads(early_file.read_text(encoding="utf-8"))
                step = int(info["iteration"])
                decision = {i: v for i, v in history.items() if i <= step}
                hit = should_early_stop(info["residuals"], decision, setup.get("flow_model"))
                if hit and hit["iteration"] == step:
                    history = decision
                    summary.update(steady_converged=True, steady_early_converged=True,
                                   early_stop_iteration=step, stop_reason="자동 조기 수렴")
                elif not converged:
                    summary["stop_reason"] = "자동 종료 판정 불가"
            except (OSError, ValueError, TypeError, KeyError, AttributeError):
                if not converged:
                    summary["stop_reason"] = "자동 종료 판정 불가"
        band, settled = pressure_drop_stability(history)
        summary["pressure_drop_band_percent"] = band
        summary["pressure_drop_settled_iteration"] = settled
    if setup.get("gdl"):
        inflow = gdl_flux(case, time)
        summary["gdl_inflow_m3_s"] = inflow
        summary["gdl_inflow_percent"] = 100 * inflow / abs(q_in) if inflow is not None and q_in else None
    aero = aerodynamics(case, setup) if external_flow(setup) else None
    if aero is not None:
        summary["aerodynamics"] = aero
    write_json(analysis / "profile.json", profile)
    write_json(analysis / "summary.json", summary)
    return summary, profile


def read_results(case):
    analysis = case / "analysis"
    summary = json.loads((analysis / "summary.json").read_text(encoding="utf-8"))
    profile = json.loads((analysis / "profile.json").read_text(encoding="utf-8"))
    cells = summary["cells"]
    if type(cells) is not int or cells < 1 or len(profile) != min(cells, PROFILE_LIMIT):
        raise ValueError("저장된 메쉬 수와 속도 표본이 일치하지 않습니다.")
    values = [summary[key] for key in NUMERIC_SUMMARY_FIELDS]
    values.extend(summary[key] for key in OPTIONAL_SUMMARY_FIELDS if summary[key] is not None)
    values.extend(point[key] for point in profile for key in PROFILE_FIELDS)
    if any(type(value) not in (int, float) or not math.isfinite(value) for value in values):
        raise ValueError("저장된 CFD 결과에 유효하지 않은 수치가 있습니다.")
    if not (analysis / "profile.csv").is_file():
        raise ValueError("저장된 CFD 결과의 CSV를 찾을 수 없습니다.")
    return summary, profile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("wall-type", "analyse"))
    parser.add_argument("case", type=Path)
    args = parser.parse_args()
    try:
        if args.action == "wall-type":
            set_wall_type(args.case)
        else:
            setup = json.loads((args.case / "setup.json").read_text(encoding="utf-8"))
            summary, _ = analyse(args.case, setup)
            print(json.dumps(summary, ensure_ascii=False, indent=2))
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()


def residual_progress(log, transient=False):
    """Read initial residual peaks and the final linear solve in each time step."""
    if not log.is_file():
        return {"step": 0, "time": None, "residuals": []}
    rows = {}
    number = r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
    time_pattern = re.compile(rf"^Time\s*=\s*({number})")
    field_pattern = re.compile(
        r"Solving for (Ux|Uy|Uz|p|k|omega), Initial residual = ([^,\s]+)"
        r"(?:,\s*Final residual = ([^,\s]+))?",
    )
    courant_pattern = re.compile(rf"^Courant Number[^\n]*\bmax:\s*({number}|[+-]?(?:inf|nan))(?=\s|$)", re.IGNORECASE)
    row = None
    courant = None
    previous_time = 0.0
    diagnostics = []
    current = None
    with log.open(encoding="utf-8", errors="replace") as lines:
        for line in lines:
            if transient:
                co_match = courant_pattern.match(line)
                if co_match:
                    try:
                        courant = float(co_match[1])
                    except ValueError:
                        courant = None
                if line.strip() == "End" and current is not None:
                    current["complete"] = True
                    courant = None
            match = time_pattern.match(line)
            if match:
                time = float(match[1])
                row = rows.setdefault(time, {"time": time}) if math.isfinite(time) else None
                if transient and row is not None:
                    if current is not None:
                        current["complete"] = True
                    invalid_co = courant is not None and not math.isfinite(courant)
                    current = {"time": time, "delta_t": time - previous_time if time > previous_time else None,
                               "max_courant": None if invalid_co else courant, "final": {},
                               "nonfinite": invalid_co, "complete": False}
                    diagnostics.append(current)
                    previous_time, courant = time, None
            match = field_pattern.search(line)
            if match and row is not None:
                field, initial, final = match.groups()
                try:
                    initial = float(initial)
                    final = float(final) if final is not None else None
                except ValueError:
                    continue
                if math.isfinite(initial):
                    row[field] = max(row.get(field, 0), initial)
                if current is not None:
                    current["nonfinite"] |= not math.isfinite(initial) or (final is not None and not math.isfinite(final))
                    if final is not None and math.isfinite(final):
                        current["final"][field] = final
    result = {"step": len(rows), "time": max(rows, default=None),
              "residuals": [row for _, row in sorted(rows.items()) if len(row) > 1]}
    if transient:
        result["step"] = len(diagnostics)
        result["diagnostics"] = transient_diagnostics(diagnostics)
    return result


def transient_diagnostics(steps):
    tolerance = 1e-9  # Absolute tolerance configured for pFinal and UFinal.
    result = {"current": steps[-1] if steps else None, "tolerance": tolerance, "checked_steps": 0,
              "above_target": 0, "first_above": None, "first_repeated": None, "first_nonfinite": None}
    consecutive = 0
    for index, step in enumerate(steps, 1):
        location = {"step": index, "time": step["time"]}
        if step["nonfinite"] and result["first_nonfinite"] is None:
            result["first_nonfinite"] = location
        final = step["final"]
        if not step["complete"] or "p" not in final or len(final) < 2:
            consecutive = 0
            continue
        result["checked_steps"] += 1
        if max(final.values()) <= tolerance:
            consecutive = 0
            continue
        result["above_target"] += 1
        result["first_above"] = result["first_above"] or location
        consecutive += 1
        if consecutive == 2 and result["first_repeated"] is None:
            result["first_repeated"] = {"step": index - 1, "time": steps[index - 2]["time"]}
    return result


def residual_history(log):
    """Largest initial residual per field and time across corrector passes."""
    return residual_progress(log)["residuals"]
