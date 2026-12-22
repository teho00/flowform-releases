"""Exercise the saved-mesh HTTP workflow with stand-ins for OpenFOAM commands."""

import json
import math
import os
import re
import threading
import time
import unittest
from contextlib import contextmanager
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import app
import cfd_case
import flow_setup
from test_app import get_json


SOURCE_ID = "0123456789ab"
RUNS_PATH = "/api/flow/runs"
SAVED_SETUP = {
    "mesh_only": True,
    "mesh_mm": 0.2,
    "mesh_method": "hex-sweep",
    "fluid": "air",
    "rho": 1.2,
    "mu": 1.8e-5,
    "mode": "steady",
    "inlet_speed_m_s": 1,
    "outlet_pressure_pa": 0,
    "end_time_s": None,
    "time_step_s": None,
    "inlet": {"normal": [-1, 0, 0], "area_mm2": 0.5},
    "outlet": {"normal": [1, 0, 0], "area_mm2": 0.5},
}
CONDITIONS = {
    "fluid": "custom",
    "rho": 2,
    "mu": 4e-5,
    "mode": "transient",
    "inlet_speed_m_s": 1.25,
    "outlet_pressure_pa": 2,
    "end_time_s": 0.04,
    "time_step_s": 0.002,
}
MSH = b"""$MeshFormat
2.2 0 8
$EndMeshFormat
$PhysicalNames
4
2 1 "inlet"
2 2 "outlet"
2 3 "walls"
3 4 "fluid"
$EndPhysicalNames
$Nodes
4
1 0 0 0
2 0.001 0 0
3 0 0.001 0
4 0 0 0.001
$EndNodes
$Elements
5
1 2 2 1 1 1 3 4
2 2 2 2 2 2 3 4
3 2 2 3 3 1 2 3
4 2 2 3 4 1 2 4
5 4 2 4 1 1 2 3 4
$EndElements
"""
FOAM_LIST = "FoamFile { format ascii; class IOList; }\n"
EMPTY_INLET = "nonuniform List<vector> 0()"


def create_saved_mesh(runs_dir):
    directory = runs_dir / "flow" / SOURCE_ID
    case = directory / "case"
    case.mkdir(parents=True)
    record = {
        "id": SOURCE_ID, "setup": SAVED_SETUP, "mesh_only": True, "status": "complete",
        "stage": "mesh", "error": None, "created_at": "2026-11-24T00:00:00+00:00",
    }
    (directory / "run.json").write_text(json.dumps(record), encoding="utf-8")
    (case / "setup.json").write_text(json.dumps(SAVED_SETUP), encoding="utf-8")
    (case / "mesh.json").write_text('{"method": "hex-sweep", "cells": 1, "inlet_area_mm2": 0.5}', encoding="utf-8")
    (case / "domain.step").write_bytes(b"ISO-10303-21;")
    (case / "domain.msh").write_bytes(MSH)
    return directory


@contextmanager
def local_server(runs_dir, *, solver_available, capture):
    commands = {name: name for name in flow_setup.COMMANDS} if solver_available else {}
    with (
        patch.dict(os.environ, {"WM_PROJECT_VERSION": "14"}),
        patch.object(flow_setup.shutil, "which", side_effect=commands.get),
        patch.object(flow_setup, "wsl_solver", return_value=None),
        patch.object(flow_setup, "gmsh_available", return_value=False),
        patch.object(app.FlowRuns, "capture", autospec=True, side_effect=capture),
        ThreadingHTTPServer(("127.0.0.1", 0), app.Handler) as server,
    ):
        app.configure_runs(server, runs_dir, demo=False)
        worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            worker.join()
            server.runs.pool.shutdown()
            server.flow_runs.pool.shutdown()


def write_converted_mesh(case):
    mesh = case / "constant" / "polyMesh"
    mesh.mkdir()
    fields = {
        "points": "4((0 0 0)(0.001 0 0)(0 0.001 0)(0 0 0.001))",
        "faces": "4(3(0 2 3)3(1 2 3)3(0 1 2)3(0 1 3))",
        "owner": "4{0}",
        "neighbour": "0()",
        "boundary": """3(
            inlet { type patch; startFace 0; nFaces 1; }
            outlet { type patch; startFace 1; nFaces 1; }
            walls { type patch; startFace 2; nFaces 2; }
        )""",
    }
    for name, data in fields.items():
        (mesh / name).write_text(FOAM_LIST + data, encoding="utf-8")


class FakeSolver:
    def __init__(self, *, mesh_ok=True, tetrahedra=0, solver_error=None):
        self.mesh_ok = mesh_ok
        self.tetrahedra = tetrahedra
        self.solver_error = solver_error
        self.steps = []

    def capture(self, store, command, case, log):
        progress = store.get(case.parent.name)
        self.steps.append((progress["status"], progress["stage"], command))
        name = command[0]
        if name == "gmshToFoam":
            if (case / command[1]).read_bytes() != MSH:
                raise ValueError("The solver did not receive the selected saved mesh")
            write_converted_mesh(case)
            output = "Converted mesh"
        elif name == "checkMesh":
            output = "Mesh OK." if self.mesh_ok else "Mesh OK. was not reported\nFailed 1 mesh checks."
            if self.tetrahedra:
                output += f"\n    tetrahedra: {self.tetrahedra}"
        elif name == "foamRun":
            if self.solver_error:
                log.write_text(self.solver_error, encoding="utf-8")
                return 1
            instant = case / "0.04"
            instant.mkdir()
            (instant / "U").write_text("internalField uniform (1.25 0 0);", encoding="utf-8")
            (instant / "p").write_text(
                "internalField uniform 5; boundaryField { outlet { value uniform 1; } }",
                encoding="utf-8",
            )
            output = "End"
        elif name == "foamPostProcess":
            (case / "0.04" / "C").write_text("internalField uniform (0.00025 0.00025 0.00025);", encoding="utf-8")
            output = "Wrote centres"
        else:
            raise RuntimeError(f"Unexpected subprocess {command}")
        log.write_text(output + "\n", encoding="utf-8")
        return 0


class FoamRunEmulator(FakeSolver):
    """Write time folders the way foamRun does for the controlDict it is given.

    Each write interval has one intermediate step, like a real run that takes
    several steps between saves. `after_write(time)` runs after each write.
    """

    def __init__(self, after_write=None):
        super().__init__()
        self.after_write = after_write
        self.runs = []

    def capture(self, store, command, case, log, on_line=None, roots=None):
        if command[0] != "foamRun" and roots is None:
            return super().capture(store, command, case, log)
        self.steps.append(("running", "foamRun", command))
        # A decomposed run reads and writes its processorN folders (ParallelSolver).
        roots = roots or [case]
        control = (case / "system" / "controlDict").read_text(encoding="utf-8")
        value = lambda key: float(re.search(rf"^{key} ([^;]+);", control, re.MULTILINE)[1])
        end, interval, begin = value("endTime"), value("writeInterval"), value("beginTime")
        start = max((float(folder.name), folder) for folder in roots[0].iterdir()
                    if re.fullmatch(r"[0-9.e-]+", folder.name) and (folder / "U").is_file())
        velocity = re.search(r"inlet\s*\{[^{}]*value uniform \(([^()]*)\)", (start[1] / "U").read_text())[1]
        writes = []
        index = math.floor((start[0] - begin) / interval + 1e-9) + 1
        while begin + index * interval < end - 1e-12:
            writes.append(begin + index * interval)
            index += 1
        writes.append(end)
        self.runs.append({"start": start[0], "end": end, "velocity": velocity, "writes": []})
        segment = case / "flowformSegment"
        segment.unlink(missing_ok=True)
        previous, stopping, output = start[0], False, []

        def emit(line):
            output.append(line)
            if on_line is not None:
                on_line(line + "\n")

        for instant in writes:
            # stopAtFile is checked at the start of each step.
            emit(f"Time = {cfd_case.foam_number((previous + instant) / 2)}s")
            emit("ExecutionTime = 1 s  ClockTime = 1 s")
            stopping = stopping or segment.exists()
            emit(f"Time = {cfd_case.foam_number(instant)}s")
            for root in roots:
                folder = root / cfd_case.foam_number(instant)
                folder.mkdir()
                # A part without inlet faces writes an empty list (ParallelSolver processor1).
                inlet = EMPTY_INLET if root.name == "processor1" else f"uniform ({velocity})"
                (folder / "U").write_text(
                    f"internalField uniform (1.25 0 0);\nboundaryField {{ inlet {{ type fixedValue; value {inlet}; }} }}\n",
                    encoding="utf-8",
                )
                (folder / "p").write_text(
                    "internalField uniform 5; boundaryField { outlet { value uniform 1; } }", encoding="utf-8",
                )
            emit("ExecutionTime = 1 s  ClockTime = 1 s")
            for root in roots:
                saved = root / cfd_case.foam_number(instant)
                (saved / "vorticity").write_text(f"internalField uniform ({instant} 0 0);", encoding="utf-8")
                (saved / "Q").write_text(f"internalField uniform {instant};", encoding="utf-8")
            self.runs[-1]["writes"].append(folder.name)
            previous = instant
            if self.after_write:
                self.after_write(instant)
            if stopping:
                break
        log.write_text("\n".join(output) + "\nEnd\n", encoding="utf-8")
        return 0


class ParallelSolver(FoamRunEmulator):
    """decomposePar, mpirun foamRun -parallel and reconstructPar on two parts.

    Without `live` the solver writes the final time like FakeSolver; with it,
    the save times like FoamRunEmulator, in each processorN folder.
    """

    def __init__(self, live=False):
        super().__init__()
        self.live = live
        self.part_inlets = []

    def capture(self, store, command, case, log, on_line=None):
        name = command[0]
        parts = [case / "processor0", case / "processor1"]
        if name == "decomposePar":
            self.steps.append(("running", store.get(case.parent.name)["stage"], command))
            for part in parts:
                (part / "0").mkdir(parents=True)
                for field in ("p", "U"):
                    text = (case / "0" / field).read_text(encoding="utf-8")
                    if part.name == "processor1" and field == "U":
                        text, count = re.subn(r"(\binlet\s*\{[^{}]*?\bvalue\s+)uniform\s*\([^()]*\)",
                                              lambda m: m[1] + EMPTY_INLET, text, count=1)
                        assert count == 1, text
                    (part / "0" / field).write_text(text, encoding="utf-8")
            log.write_text("End\n", encoding="utf-8")
            return 0
        if name == "mpirun":
            start = max((float(folder.name), folder) for folder in parts[1].iterdir()
                        if re.fullmatch(r"[0-9.e-]+", folder.name))[1]
            self.part_inlets.append(re.search(r"inlet\s*\{[^{}]*?value\s+([^;]+);", (start / "U").read_text())[1])
            if self.live:
                return super().capture(store, command, case, log, on_line=on_line, roots=parts)
            self.steps.append(("running", "foamRun", command))
            for part in parts:
                (part / "0.04").mkdir()
                (part / "0.04" / "U").write_text("internalField uniform (1.25 0 0);", encoding="utf-8")
                (part / "0.04" / "p").write_text(
                    "internalField uniform 5; boundaryField { outlet { value uniform 1; } }", encoding="utf-8")
            log.write_text("ExecutionTime = 1 s  ClockTime = 1 s\nEnd\n", encoding="utf-8")
            return 0
        if name == "reconstructPar":
            self.steps.append(("running", store.get(case.parent.name)["stage"], command))
            times = [folder for folder in parts[0].iterdir() if re.fullmatch(r"[0-9.e-]+", folder.name)]
            source = (max(times, key=lambda folder: float(folder.name)) if "-latestTime" in command
                      else parts[0] / command[command.index("-time") + 1])
            (case / source.name).mkdir(exist_ok=True)
            for field in ("p", "U", "vorticity", "Q"):
                if (source / field).is_file():
                    (case / source.name / field).write_bytes((source / field).read_bytes())
            log.write_text("End\n", encoding="utf-8")
            return 0
        return super().capture(store, command, case, log, on_line=on_line)


class TimeHistoryHelpersTest(unittest.TestCase):
    def test_thinning_keeps_each_bucket_envelope(self):
        values = [math.sin(i / 3) for i in range(10_000)]
        kept = app.thin_indices(values, 200)
        self.assertLessEqual(len(kept), 200)
        self.assertEqual(kept, sorted(kept))
        self.assertAlmostEqual(max(values[i] for i in kept), max(values), places=3)
        self.assertEqual(app.thin_indices([1, None, 3], 10), [0, 1, 2])
        self.assertNotIn(1, app.thin_indices([0.0, None, *range(400)], 10))

    def test_signals(self):
        history = {"pressure_drop_pa": [1], "ml_min": [2],
                   "probes": [{"p_pa": [3], "ux": [3], "uy": [4], "uz": [0]}]}
        self.assertEqual(app.history_signal(history, "probe0.speed"), [5])
        self.assertEqual(app.history_signal(history, "ml_min"), [2])
        for key in ("probe1.ux", "probe0.q", "time", "probes"):
            self.assertIsNone(app.history_signal(history, key))


class SavedMeshFlowTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.runs_dir = Path(temporary.name)
        self.source = create_saved_mesh(self.runs_dir)

    def start(self, url, source=SOURCE_ID, **changes):
        path = f"{RUNS_PATH}/{source}/solve"
        body = json.dumps({**CONDITIONS, **changes}).encode()
        return get_json(url, path, data=body)

    def wait_for_run(self, url, run_id):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            status, detail = get_json(url, f"{RUNS_PATH}/{run_id}")
            self.assertEqual(status, 200)
            if detail["status"] in ("complete", "failed"):
                return detail
            time.sleep(0.025)
        self.fail(f"Run {run_id} did not finish")

    def test_reuses_saved_bytes_and_updates_conditions_without_gmsh(self):
        solver = FakeSolver()
        originals = {path: path.read_bytes() for path in self.source.rglob("*") if path.is_file()}
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            _, environment = get_json(url, "/api/flow/environment")
            self.assertFalse(environment["mesh_ready"])
            self.assertTrue(environment["solver_ready"])
            status, accepted = self.start(url, mesh_mm=0.001, inlet={"normal": [0, 1, 0]})
            self.assertEqual(status, 202, accepted)
            self.assertNotEqual(accepted["id"], SOURCE_ID)
            self.assertEqual(accepted["source_mesh_id"], SOURCE_ID)
            detail = self.wait_for_run(url, accepted["id"])
            status, log = get_json(url, f"{RUNS_PATH}/{accepted['id']}/logs/log.checkMesh")
            self.assertEqual(status, 200)
            self.assertEqual(log["text"].strip(), "Mesh OK.")
            contour_path = f"{RUNS_PATH}/{accepted['id']}/contour"
            status, pressure = get_json(url, contour_path + "?field=pressure&axis=z&fraction=0.5")
            self.assertEqual(status, 200, pressure)
            self.assertEqual(pressure["position_mm"], 0.5)
            self.assertEqual(pressure["values"], [10.0])
            self.assertEqual((pressure["unit"], pressure["minimum"], pressure["maximum"]), ("Pa", 2, 10))
            self.assertEqual(pressure["time_directory"], "0.04")
            status, speed = get_json(url, contour_path + "?field=speed")
            self.assertEqual(status, 200, speed)
            self.assertEqual(speed["unit"], "m/s")
            self.assertEqual(speed["values"], [1.25] * 4)
            self.assertEqual(get_json(url, contour_path + "?field=unknown")[0], 400)
            self.assertEqual(get_json(url, f"{RUNS_PATH}/{SOURCE_ID}/contour")[0], 404)
        self.assertEqual(detail["status"], "complete", detail)
        self.assertEqual(detail["stage"], "postprocess")
        self.assertEqual(detail["setup"]["mesh_mm"], SAVED_SETUP["mesh_mm"])
        self.assertEqual(detail["setup"]["inlet"], SAVED_SETUP["inlet"])
        self.assertEqual(detail["setup"]["outlet"], SAVED_SETUP["outlet"])
        self.assertEqual({key: detail["setup"][key] for key in CONDITIONS}, CONDITIONS)
        self.assertEqual(detail["summary"]["pressure_drop_pa"], 8.0)
        self.assertTrue(detail["contours"])
        self.assertTrue(detail["files"]["csv"])
        self.assertNotIn("log.gmsh", detail["logs"])
        self.assertEqual(
            solver.steps,
            [
                ("running", "convert", ["gmshToFoam", "domain.msh"]),
                ("running", "checkMesh", ["checkMesh"]),
                ("running", "foamRun", ["foamRun"]),
                ("running", "postprocess", ["foamPostProcess", "-latestTime", "-func", "writeCellCentres"]),
                ("running", "fields", ["foamPostProcess", "-solver", "incompressibleFluid", "-latestTime",
                                       "-funcs", app.DERIVED_FUNCTIONS]),
            ],
        )
        case = self.source.parent / accepted["id"] / "case"
        self.assertEqual((case / "domain.msh").read_bytes(), MSH)
        self.assertIn("value uniform (1.25 0 0)", (case / "0" / "U").read_text(encoding="utf-8"))
        self.assertIn("maxDeltaT 0.002;", (case / "system" / "controlDict").read_text(encoding="utf-8"))
        self.assertEqual({path: path.read_bytes() for path in self.source.rglob("*") if path.is_file()}, originals)

    def test_probe_points_and_every_step_history(self):
        (self.source / "case" / "mesh.json").write_text(
            '{"method": "hex-sweep", "cells": 1, "inlet_area_mm2": 0.5, "bounds_mm": [0, 0, 0, 1, 1, 1]}', encoding="utf-8")
        solver = FakeSolver()
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, outside = self.start(url, probe_points_mm=[[0.5, 0.5, 0.5], [5, 0, 0]])
            self.assertEqual(status, 202, outside)
            failed = self.wait_for_run(url, outside["id"])
            self.assertEqual(failed["status"], "failed")
            self.assertIn("관찰 점 2", failed["error"])
            self.assertIn("0~1, 0~1, 0~1 mm", failed["error"])
            status, accepted = self.start(url, probe_points_mm=[[0.5, 0.5, 0.5]])
            detail = self.wait_for_run(url, accepted["id"])
            self.assertEqual(detail["status"], "complete", detail)
            history_path = f"{RUNS_PATH}/{accepted['id']}/history"
            # The fake solver writes no function object output: an older run looks the same.
            self.assertEqual(get_json(url, history_path)[1], {"available": False, "running": False})
            case = self.source.parent / accepted["id"] / "case"
            self.assertIn("probeLocations ((0.0005 0.0005 0.0005));", (case / "system" / "functions").read_text())
            for name, rows in (("flowformInletPressure", "0.02 6\n0.03 6.5\n0.04 7\n"),
                               ("flowformOutletPressure", "0.02 1\n0.03 1\n0.04 1\n"),
                               ("flowformInletFlow", "0.02 -1e-8\n0.04 -1e-8\n")):
                folder = case / "postProcessing" / name / "0"
                folder.mkdir(parents=True)
                (folder / "surfaceFieldValue.dat").write_text(rows, encoding="utf-8")
            probes = case / "postProcessing" / "flowformProbes" / "0"
            probes.mkdir(parents=True)
            (probes / "U").write_text("# Probe 0 (0.0005 0.0005 0.0005)\n0.02 (3 4 0)\n0.04 (6 8 0)\n", encoding="utf-8")
            status, history = get_json(url, history_path + "?signal=probe0.speed&start=0.03")
            self.assertEqual(status, 200, history)
            self.assertEqual((history["steps"], history["end_s"], history["probes"]), (3, 0.04, [[0.5, 0.5, 0.5]]))
            # No probe row at 0.03 s: a gap, not a zero.
            self.assertEqual((history["time"], history["values"]), ([0.02, 0.03, 0.04], [5.0, None, 10.0]))
            self.assertEqual((history["analysis"], history["missing"]), (None, 1))  # One step after 0.03 s.
            status, drop = get_json(url, history_path)
            self.assertEqual(drop["values"], [10.0, 11.0, 12.0])  # (p_in - p_out) · ρ with ρ = 2.
            self.assertEqual(drop["analysis"]["mean"], 11.0)
            self.assertIsNone(drop["analysis"]["frequency_hz"])
            self.assertEqual(get_json(url, history_path + "?signal=ml_min")[1]["values"], [0.6, None, 0.6])  # 1e-8 m³/s
            self.assertEqual(get_json(url, history_path + "?signal=probe0.p_pa")[1]["missing"], 3)
            self.assertEqual(get_json(url, history_path + "?signal=probe1.ux")[0], 404)
            self.assertEqual(get_json(url, history_path + "?start=nan")[0], 400)
            self.assertEqual(get_json(url, f"{RUNS_PATH}/{SOURCE_ID}/history")[0], 404)

    def test_parallel_run_decomposes_solves_and_reconstructs(self):
        solver = ParallelSolver()
        with patch.object(flow_setup, "physical_cores", return_value=4), \
                local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url, solver_processes=2)
            self.assertEqual(status, 202, accepted)
            detail = self.wait_for_run(url, accepted["id"])
        self.assertEqual(detail["status"], "complete", detail)
        self.assertEqual(detail["solver_settings"]["processes"], 2)
        self.assertEqual(detail["summary"]["pressure_drop_pa"], 8.0)
        self.assertEqual([(stage, command) for _, stage, command in solver.steps[2:5]], [
            ("decompose", ["decomposePar", "-force"]),
            ("foamRun", ["mpirun", "-np", "2", "foamRun", "-parallel"]),
            ("reconstruct", ["reconstructPar", "-latestTime"]),
        ])
        # Without inlet changes the parts keep what decomposePar wrote.
        self.assertEqual(solver.part_inlets, [EMPTY_INLET])
        case = self.source.parent / accepted["id"] / "case"
        self.assertIn("numberOfSubdomains 2;", (case / "system" / "decomposeParDict").read_text(encoding="utf-8"))
        self.assertEqual(cfd_case.processor_folders(case), [])
        self.assertIn("log.decomposePar", detail["logs"])
        run = {"setup": detail["setup"], "solver_settings": detail["solver_settings"]}
        self.assertEqual(app.speed_backend(run), "cpu-mpi2")

    def test_parallel_live_run_reconstructs_each_save_and_sets_inlet_in_each_part(self):
        solver = ParallelSolver(live=True)
        with patch.object(flow_setup, "physical_cores", return_value=4), \
                local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url, solver_processes=2, save_count=4, save_vorticity=True,
                                          flow_schedule=[{"time_s": 0.025, "ml_min": 45}])
            self.assertEqual(status, 202, accepted)
            detail = self.wait_for_run(url, accepted["id"])
        self.assertEqual(detail["status"], "complete", detail)
        self.assertEqual([(run["start"], run["velocity"]) for run in solver.runs],
                         [(0, "1.25 0 0"), (0.02, "1.25 0 0"), (0.025, "1.5 0 0")])
        # The part without inlet faces gets the new inlet too.
        self.assertEqual(solver.part_inlets, ["uniform (1.25 0 0)", "uniform (1.25 0 0)", "uniform (1.5 0 0)"])
        case, times, frames = self.live_case(accepted["id"])
        self.assertEqual(frames, ["0.01", "0.02", "0.025", "0.03", "0.04"])
        self.assertEqual(times, ["0", "0.04"])
        self.assertEqual(cfd_case.processor_folders(case), [])
        reconstructs = [command for _, _, command in solver.steps if command[0] == "reconstructPar"]
        self.assertEqual(reconstructs[-1], ["reconstructPar", "-latestTime"])
        self.assertIn(["reconstructPar", "-time", "0.025", "-fields", "(p U vorticity Q)"], reconstructs)
        self.assertTrue(all((case / "live" / frame / "Q.npz").is_file() for frame in frames))
        self.assertTrue(all((case / "live" / frame / "vorticityMag.npz").is_file() for frame in frames))
        self.assertTrue(all(not (case / "live" / frame / "vorticity.npz").exists() for frame in frames))
        self.assertIn("value uniform (1.25 0 0)", (case / "0" / "U").read_text(encoding="utf-8"))

    def live_case(self, run_id):
        case = self.source.parent / run_id / "case"
        times = sorted(folder.name for folder in case.iterdir() if re.fullmatch(r"[0-9.e-]+", folder.name))
        frames = sorted(folder.name for folder in (case / "live").iterdir())
        return case, times, frames

    def test_even_save_times_share_one_solver_run(self):
        solver = FoamRunEmulator()
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url, save_count=4, save_vorticity=True)
            self.assertEqual(status, 202, accepted)
            detail = self.wait_for_run(url, accepted["id"])
            route = f"{RUNS_PATH}/{accepted['id']}"
            self.assertTrue({"vorticity", "q"} <= set(get_json(url, route + "/timeline")[1]["frame_fields"]))
            for quantity in ("vorticity", "q"):
                code, contour = get_json(url, route + f"/contour?field={quantity}&time=0.02")
                self.assertEqual(code, 200, contour)
                self.assertEqual(contour["time_directory"], "0.02")
                self.assertAlmostEqual(contour["maximum"], 0.02)
        self.assertEqual(detail["status"], "complete", detail)
        self.assertEqual([run["writes"] for run in solver.runs], [["0.01", "0.02", "0.03", "0.04"]])
        case, times, frames = self.live_case(accepted["id"])
        self.assertEqual(frames, ["0.01", "0.02", "0.03", "0.04"])
        # Earlier time folders are removed once their fields are saved.
        self.assertEqual(times, ["0", "0.04"])
        self.assertEqual([row["ml_min"] for row in detail["inlet_history"]], [37.5] * 4)
        control = (case / "system" / "controlDict").read_text(encoding="utf-8")
        for line in ("beginTime 0;", "writeControl adjustableRunTime;", "writeInterval 0.01;", "purgeWrite 0;"):
            self.assertIn(line, control)
        self.assertFalse(detail["inlet_open"])

    def test_scheduled_inlet_change_restarts_only_at_the_change(self):
        solver = FoamRunEmulator()
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url, save_count=4, flow_schedule=[{"time_s": 0.025, "ml_min": 45}])
            self.assertEqual(status, 202, accepted)
            detail = self.wait_for_run(url, accepted["id"])
        self.assertEqual(detail["status"], "complete", detail)
        self.assertEqual(
            [(run["start"], run["writes"], run["velocity"]) for run in solver.runs],
            [(0, ["0.01", "0.02"], "1.25 0 0"), (0.02, ["0.025"], "1.25 0 0"), (0.025, ["0.03", "0.04"], "1.5 0 0")],
        )
        self.assertEqual(self.live_case(accepted["id"])[2], ["0.01", "0.02", "0.025", "0.03", "0.04"])
        self.assertEqual(
            [(row["end_time_s"], row["ml_min"]) for row in detail["inlet_history"]],
            [(0.01, 37.5), (0.02, 37.5), (0.025, 37.5), (0.03, 45), (0.04, 45)],
        )

    def test_restart_checkpoint_before_save_window_is_not_a_frame(self):
        solver = FoamRunEmulator()
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url, save_count=3, save_start_s=0.02,
                                          flow_schedule=[{"time_s": 0.01, "ml_min": 45}])
            self.assertEqual(status, 202, accepted)
            detail = self.wait_for_run(url, accepted["id"])
        self.assertEqual(detail["status"], "complete", detail)
        self.assertEqual(self.live_case(accepted["id"])[2], ["0.02", "0.03", "0.04"])
        self.assertEqual([run["velocity"] for run in solver.runs], ["1.25 0 0", "1.5 0 0"])
        self.assertEqual(detail["inlet_history"][0], {"end_time_s": 0.01, "ml_min": 37.5})

    def test_inlet_change_during_run_applies_from_the_next_save_time(self):
        started, changed = threading.Event(), {}

        def after_write(instant):
            if instant == 0.01:
                self.assertTrue(started.wait(5))
                changed["response"] = get_json(changed["url"], changed["path"] + "/inlet", data=b'{"ml_min": 60}')

        solver = FoamRunEmulator(after_write)
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url, save_count=4, save_vorticity=True)
            self.assertEqual(status, 202, accepted)
            changed.update(url=url, path=f"{RUNS_PATH}/{accepted['id']}")
            started.set()
            detail = self.wait_for_run(url, accepted["id"])
        self.assertEqual(changed["response"], (202, {"ml_min": 60}))
        self.assertEqual(detail["status"], "complete", detail)
        # The solver stops at the next save time and continues with the new flow.
        self.assertEqual(
            [(run["start"], run["writes"], run["velocity"]) for run in solver.runs],
            [(0, ["0.01", "0.02"], "1.25 0 0"), (0.02, ["0.03", "0.04"], "2 0 0")],
        )
        self.assertEqual([row["ml_min"] for row in detail["inlet_history"]], [37.5, 37.5, 60, 60])
        self.assertEqual(self.live_case(accepted["id"])[1], ["0", "0.04"])

    def test_design_comparison_lists_chosen_runs_at_their_final_flow(self):
        inlet = {"area_mm2": 0.6, "perimeter_mm": 3.4}
        point = dict.fromkeys(cfd_case.PROFILE_FIELDS, 0.0)
        for run_id, mode, phi, drop in (("aaaaaaaaaaaa", "steady", -1e-6, 24.1),
                                        ("bbbbbbbbbbbb", "transient", -2e-6, 50.5)):
            case = self.runs_dir / "flow" / run_id / "case"
            (case / "analysis").mkdir(parents=True)
            (case / "mesh.json").write_text(json.dumps({"cells": 2, "method": "hex-dominant"}), encoding="utf-8")
            summary = {"mode": mode, "time_directory": "0.02" if mode == "transient" else "53", "cells": 2,
                       "inlet_pressure_pa": drop, "outlet_pressure_pa": 0, "pressure_drop_pa": drop,
                       "max_speed_m_s": 4.0, "mean_speed_m_s": 1.0, "inlet_mesh_area_m2": 6e-7, "outlet_mesh_area_m2": 6e-7,
                       "inlet_phi_m3_s": phi, "outlet_phi_m3_s": -phi, "flux_imbalance_percent": 1e-7,
                       "steady_converged": mode == "steady" or None}
            if mode == "transient":
                summary["gdl_inflow_percent"] = 3.5
            (case / "analysis" / "summary.json").write_text(json.dumps(summary), encoding="utf-8")
            (case / "analysis" / "profile.json").write_text(json.dumps([point, point]), encoding="utf-8")
            (case / "analysis" / "profile.csv").write_text("x\n", encoding="utf-8")
            record = {"id": run_id, "mesh_only": False, "status": "complete", "stage": "postprocess",
                      "created_at": "2026-11-28T00:00:00+00:00",
                      "setup": {"mode": mode, "fluid": "water", "rho": 998, "mu": 0.001, "inlet_speed_m_s": 0.5,
                                "mesh_mm": 0.2, "inlet": inlet, "project_name": "U턴 " + run_id[0],
                                "cad_revision": "abc123"}}
            if mode == "transient":
                record["setup"]["gdl"] = {"thickness_mm": 0.2, "permeability_in_plane_m2": 1e-11,
                                          "permeability_through_m2": 5e-12, "layers": 8}
            (case.parent / "run.json").write_text(json.dumps(record), encoding="utf-8")
        with local_server(self.runs_dir, solver_available=True, capture=FakeSolver().capture) as url:
            status, data = get_json(url, "/api/flow/compare?ids=bbbbbbbbbbbb,aaaaaaaaaaaa,ffffffffffff")
            self.assertEqual(status, 200, data)
            for bad in ("", "?ids=", "?ids=aaaaaaaaaaaa,aaaaaaaaaaaa", "?ids=../etc", "?ids=" + ",".join(["a" * 12] * 21)):
                self.assertEqual(get_json(url, "/api/flow/compare" + bad)[0], 400, bad)
        transient, steady, missing = data["rows"]
        # 1e-6 m³/s through the inlet is 60 mL/min, i.e. 1/0.6 m/s on 0.6 mm².
        self.assertAlmostEqual(steady["flow_ml_min"], 60)
        self.assertAlmostEqual(steady["mean_speed_m_s"], 1 / 0.6)
        self.assertAlmostEqual(steady["re"], 998 * (1 / 0.6) * (4 * 0.6 / 3.4) / 1000 / 0.001)
        self.assertEqual((steady["pressure_drop_pa"], steady["cells"], steady["mesh_method"]), (24.1, 2, "hex-dominant"))
        self.assertIsNone(steady["result_time_s"])
        self.assertEqual([round(side, 9) for side in steady["inlet_sides_mm"]], [1.2, 0.5])
        self.assertIsNone(steady["gdl_thickness_mm"])
        # No recorded solver settings: an older run, flagged in the comparison notes.
        self.assertFalse(steady["current_solver"])
        self.assertEqual((transient["gdl_thickness_mm"], transient["gdl_permeability_through_m2"],
                          transient["gdl_inflow_percent"]), (0.2, 5e-12, 3.5))
        # The transient run is compared at the flow it ended with, not its initial speed.
        self.assertAlmostEqual(transient["flow_ml_min"], 120)
        self.assertEqual((transient["result_time_s"], transient["project_name"]), (0.02, "U턴 b"))
        self.assertIn("error", missing)

    def test_mesh_comparison_tells_repeated_solves_of_one_mesh_apart(self):
        setup = {"mode": "steady", "fluid": "water", "rho": 998, "mu": 0.001, "inlet_speed_m_s": 0.5,
                 "outlet_pressure_pa": 0, "mesh_mm": 0.2, "inlet": {"area_mm2": 0.6}, "outlet": {"area_mm2": 0.6}}
        runs = (("cccccccccccc", "2026-11-30T02:00:00+00:00", "cpu", {"processes": 6}, 0.5),
                ("aaaaaaaaaaaa", "2026-11-30T01:00:00+00:00", "gpu-pressure", None, None),
                ("bbbbbbbbbbbb", "2026-11-29T00:00:00+00:00", None, None, None))
        for run_id, created, backend, settings, band in runs:
            case = self.runs_dir / "flow" / run_id / "case"
            (case / "analysis").mkdir(parents=True)
            (case / "domain.step").write_bytes(b"ISO-10303-21;")
            (case / "mesh.json").write_text(json.dumps({"cells": 2, "method": "snappy-hex"}), encoding="utf-8")
            summary = {"pressure_drop_pa": 24.1, "flux_imbalance_percent": 1e-7,
                       "steady_converged": band is None, "pressure_drop_band_percent": band}
            (case / "analysis" / "summary.json").write_text(json.dumps(summary), encoding="utf-8")
            record = {"id": run_id, "mesh_only": False, "status": "complete", "stage": "postprocess",
                      "created_at": created, "setup": {**setup, **({"compute_backend": backend} if backend else {})}}
            if settings:
                record["solver_settings"] = settings
            (case.parent / "run.json").write_text(json.dumps(record), encoding="utf-8")
        with local_server(self.runs_dir, solver_available=True, capture=FakeSolver().capture) as url:
            status, data = get_json(url, f"{RUNS_PATH}/aaaaaaaaaaaa/comparison")
        self.assertEqual(status, 200, data)
        # Same cell count: oldest first. Older runs without settings were one CPU process.
        self.assertEqual([(row["id"], row["backend"], row["processes"]) for row in data["rows"]],
                         [("bbbbbbbbbbbb", "cpu", 1), ("aaaaaaaaaaaa", "gpu-pressure", 1), ("cccccccccccc", "cpu", 6)])
        self.assertEqual([row["pressure_drop_band_percent"] for row in data["rows"]], [None, None, 0.5])

    def test_queue_recovery_order_metadata_and_cancel(self):
        with TemporaryDirectory() as root:
            path = Path(root)
            store = app.FlowRuns(path, False)
            store.manage({"action": "pause"})
            ids = [store.start({"mesh_only": True}, b"step")["id"] for _ in range(3)]
            store.manage({"action": "order", "ids": ids[::-1]})
            store.manage({"action": "note", "ids": ids[:1], "text": "sample"})
            store.manage({"action": "star", "ids": ids[:1], "value": True})
            store.pool.shutdown()
            restored = app.FlowRuns(path, False)
            self.assertTrue(restored.paused)
            self.assertEqual(restored.pending, ids[::-1])
            self.assertTrue(restored.get(ids[0])["star"])
            self.assertEqual(restored.get(ids[0])["note"], "sample")
            restored.manage({"action": "cancel", "ids": [ids[1]]})
            with self.assertRaises(ValueError):
                restored.manage({"action": "order", "ids": ids})
            seen = []
            restored.execute = lambda r: seen.append(r["id"])
            restored.manage({"action": "resume"})
            restored.pool.shutdown()
            self.assertEqual(seen, [ids[2], ids[0]])
            self.assertEqual(restored.get(ids[1])["status"], "stopped")

    def test_steady_log_step_with_optional_seconds(self):
        for line in ("Time = 150s", "Time = 150", "Time = 150 s"):
            self.assertEqual(app.STEADY_TIME.match(line)[1], "150")

    def test_solver_speed_is_learned_from_finished_runs(self):
        log = self.runs_dir / "log.foamRun"
        # Two solver processes: ClockTime restarts at zero in the second.
        log.write_text("".join(f"ExecutionTime = {i} s  ClockTime = {i} s\n" for i in (1, 2, 3))
                       + "ExecutionTime = 1 s  ClockTime = 2 s\n", encoding="utf-8")
        self.assertEqual(app.solver_log_stats(log), (4, 5.0))
        # 1 ms + 4 µs per cell, measured on 10,000 and 100,000 cells.
        fit = app.fit_solver_speed([(10_000, 0.041, 50), (100_000, 0.401, 400)])
        self.assertAlmostEqual(fit["per_cell_s"], 4e-6)
        self.assertAlmostEqual(fit["intercept_s"], 0.001)
        self.assertEqual(app.fit_solver_speed([(5_000, 0.05, 10)])["per_cell_s"], 1e-5)

        for run_id, cells, steps, clock, mode in (("aaaaaaaaaaaa", 15_000, 1_000, 65, "transient"),
                                                   ("bbbbbbbbbbbb", 120_000, 300, 150, "transient"),
                                                   ("cccccccccccc", 120_000, 90, 20, "steady")):
            case = self.runs_dir / "flow" / run_id / "case"
            case.mkdir(parents=True)
            (case / "mesh.json").write_text(json.dumps({"cells": cells, "method": "tetrahedral"}), encoding="utf-8")
            (case / "log.foamRun").write_text(
                "".join(f"ExecutionTime = 1 s  ClockTime = {round(clock * (i + 1) / steps)} s\n" for i in range(steps)),
                encoding="utf-8")
            # Each run waited 12 s outside the solver (meshing, conversion, post-processing).
            record = {"id": run_id, "setup": {"mode": mode, "compute_backend": "gpu-pressure"}, "mesh_only": False,
                      "status": "complete", "stage": "postprocess", "created_at": "2026-11-28T00:00:00+00:00",
                      "started_at": "2026-11-28T00:00:00+00:00",
                      "finished_at": f"2026-11-28T00:{(clock + 12) // 60:02d}:{(clock + 12) % 60:02d}+00:00",
                      "solver_settings": {"profile": cfd_case.SOLVER_PROFILE}}
            if mode == "steady":
                record["source_mesh_id"] = "aaaaaaaaaaaa"
            (case.parent / "run.json").write_text(json.dumps(record), encoding="utf-8")
        # A run with the previous solver settings is not learned from.
        older = self.runs_dir / "flow" / "aaaaaaaaaaaa" / "run.json"
        old_case = older.parent.with_name("dddddddddddd")
        old_case.mkdir()
        (old_case / "case").mkdir()
        for name in ("mesh.json", "log.foamRun"):
            (old_case / "case" / name).write_bytes((older.parent / "case" / name).read_bytes())
        record = json.loads(older.read_text(encoding="utf-8"))
        del record["solver_settings"]
        (old_case / "run.json").write_text(json.dumps({**record, "id": "dddddddddddd"}), encoding="utf-8")
        with local_server(self.runs_dir, solver_available=True, capture=FakeSolver().capture) as url:
            status, environment = get_json(url, "/api/flow/environment")
        self.assertEqual(status, 200)
        speed = environment["solver_speed"]
        transient = speed["backends"]["gpu-pressure"]["transient"]
        self.assertEqual((transient["runs"], transient["max_cells"]), (2, 120_000))
        self.assertAlmostEqual(transient["per_cell_s"], (0.5 - 0.065) / 105_000)
        self.assertAlmostEqual(speed["backends"]["gpu-pressure"]["steady"]["per_cell_s"], 20 / 90 / 120_000)
        self.assertEqual(speed["steady_iterations"], 90)
        self.assertNotIn("cpu", speed["backends"])
        # Waiting outside the solver is learned from every finished run, old solver settings included.
        overhead = speed["overhead"]
        self.assertEqual(overhead["gmsh"]["runs"], 3)
        self.assertAlmostEqual(overhead["gmsh"]["intercept_s"], 12)
        self.assertEqual(overhead["gmsh"]["per_cell_s"], 0)
        self.assertEqual(overhead["reuse"]["runs"], 1)
        self.assertNotIn("snappy", overhead)
        self.assertEqual(app.overhead_key({}, flow_setup.SNAPPY_METHOD), "snappy")
        self.assertIsNone(app.overhead_key({}, None))
        fit = app.fit_overhead([(10_000, 9, 1), (50_000, 13, 1), (100_000, 18, 1)])
        self.assertAlmostEqual(fit["per_cell_s"] * 100_000 + fit["intercept_s"], 18, delta=0.5)

        # Outlier filtering in fit_solver_speed (>= 4 points) and steady:gdl / 2000-step correction.
        clean_fit = app.fit_solver_speed([
            (10_000, 0.01, 10), (20_000, 0.02, 20), (40_000, 0.04, 40), (80_000, 0.08, 80),
            (50_000, 5.0, 50),  # 100x outlier
        ])
        self.assertAlmostEqual(clean_fit["per_cell_s"], 1e-6, delta=1e-8)
        self.assertEqual(clean_fit["runs"], 4)

        gdl_case = self.runs_dir / "flow" / "eeeeeeeeeeee" / "case"
        (gdl_case / "analysis").mkdir(parents=True)
        (gdl_case / "mesh.json").write_text(json.dumps({"cells": 100_000, "method": "snappy-hex"}), encoding="utf-8")
        (gdl_case / "log.foamRun").write_text(
            "".join("ExecutionTime = 1 s  ClockTime = 1 s\n" for _ in range(2000)),
            encoding="utf-8",
        )
        (gdl_case / "analysis" / "summary.json").write_text(json.dumps({
            "steady_converged": False, "pressure_drop_band_percent": 0.0001, "pressure_drop_settled_iteration": 60,
        }), encoding="utf-8")
        (gdl_case.parent / "run.json").write_text(json.dumps({
            "id": "eeeeeeeeeeee",
            "setup": {"mode": "steady", "compute_backend": "cpu", "gdl": {"thickness_mm": 0.2}},
            "mesh_only": False, "status": "complete", "stage": "postprocess",
            "created_at": "2026-12-14T00:00:00+00:00", "started_at": "2026-12-14T00:00:00+00:00",
            "finished_at": "2026-12-14T00:01:00+00:00",
            "solver_settings": {"profile": cfd_case.SOLVER_PROFILE},
        }), encoding="utf-8")
        with local_server(self.runs_dir, solver_available=True, capture=FakeSolver().capture) as url:
            status2, env2 = get_json(url, "/api/flow/environment")
        self.assertEqual(status2, 200)
        self.assertEqual(env2["solver_speed"]["steady_iterations_by_mode"]["steady:gdl"], 160)
        self.assertEqual(env2["solver_speed"]["steady_iterations"], 160)

    def test_storage_compacts_finished_runs_and_purges_deleted_ones(self):
        with local_server(self.runs_dir, solver_available=True, capture=FakeSolver().capture) as url:
            status, accepted = self.start(url)
            self.assertEqual(status, 202, accepted)
            self.assertEqual(self.wait_for_run(url, accepted["id"])["status"], "complete")
            # History cards read the shape, mesh and headline results from the list.
            status, listed = get_json(url, RUNS_PATH)
            card = next(run for run in listed["runs"] if run["id"] == accepted["id"])
            self.assertTrue(math.isfinite(card["brief"]["pressure_drop_pa"]))
            self.assertGreater(card["brief"]["cells"], 0)
            self.assertIn("mesh_method", card["brief"])
            folder = self.source.parent / accepted["id"]
            case = folder / "case"
            latest = cfd_case.latest_time(case)
            # An intermediate save the results screen no longer reads (older runs kept every one).
            spare = case / "1e-09"
            spare.mkdir()
            for name in ("p", "U", "phi"):
                (spare / name).write_bytes(b"x" * 1000)
            status, storage = get_json(url, "/api/flow/storage")
            self.assertEqual(status, 200)
            self.assertEqual(storage["reclaimable_bytes"], 3000)
            status, compacted = get_json(url, "/api/flow/storage/compact", data=b"{}")
            self.assertEqual((status, compacted["freed_bytes"], compacted["reclaimable_bytes"]), (200, 3000, 0))
            self.assertFalse(spare.exists())
            self.assertTrue((latest / "p").is_file() and (case / "0" / "U").is_file())
            # Permanent deletion only from the deleted-records view.
            status, refused = get_json(url, f"{RUNS_PATH}/{accepted['id']}/purge", data=b"{}")
            self.assertEqual(status, 409, refused)
            self.assertTrue(folder.is_dir())
            self.assertEqual(get_json(url, f"{RUNS_PATH}/{accepted['id']}/archive", data=b"{}")[0], 200)
            status, purged = get_json(url, f"{RUNS_PATH}/{accepted['id']}/purge", data=b"{}")
            self.assertEqual(status, 200, purged)
            self.assertGreater(purged["freed_bytes"], 0)
            self.assertFalse(folder.exists())
            self.assertEqual(get_json(url, f"{RUNS_PATH}/{accepted['id']}")[0], 404)

    def test_check_mesh_failure_stops_before_foam_run(self):
        solver = FakeSolver(mesh_ok=False)
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url)
            self.assertEqual(status, 202, accepted)
            detail = self.wait_for_run(url, accepted["id"])
        self.assertEqual(detail["status"], "failed", detail)
        self.assertEqual(detail["stage"], "checkMesh")
        self.assertIn("log.checkMesh", detail["error"])
        self.assertEqual([step[2][0] for step in solver.steps], ["gmshToFoam", "checkMesh"])
        self.assertTrue(detail["files"]["mesh"])
        self.assertFalse(detail["files"]["csv"])
        self.assertEqual(detail["failure"]["message"], "OpenFOAM 메쉬 검사에서 1개 항목을 통과하지 못했습니다.")
        self.assertEqual(detail["failure"]["log"], "log.checkMesh")

    def test_finish_transient_run_preserves_completed_fields_before_planned_end(self):
        solver = FakeSolver()
        step_ready, proceed = threading.Event(), threading.Event()

        def capture(store, command, case, log):
            if command[0] == "foamRun":
                log.write_text("Time = 0.04s\nExecutionTime = 1 s  ClockTime = 1 s\n", encoding="utf-8")
                step_ready.set()
                if not proceed.wait(5) or not (case / "flowformStop").is_file():
                    raise ValueError("The solver did not receive the finish signal")
            return solver.capture(store, command, case, log)

        with local_server(self.runs_dir, solver_available=True, capture=capture) as url:
            status, accepted = self.start(url, end_time_s=0.08)
            self.assertEqual(status, 202, accepted)
            path = f"{RUNS_PATH}/{accepted['id']}"
            try:
                self.assertTrue(step_ready.wait(5))
                self.assertEqual(get_json(url, path + "/finish", data=b"{}")[0], 200)
                self.assertEqual(get_json(url, path + "/stop", data=b"{}")[0], 409)
            finally:
                proceed.set()
            detail = self.wait_for_run(url, accepted["id"])
        self.assertEqual(detail["status"], "complete", detail)
        self.assertTrue(detail["finished_early"])
        self.assertEqual(detail["setup"]["end_time_s"], 0.08)
        self.assertEqual(detail["summary"]["time_directory"], "0.04")
        self.assertTrue(detail["files"]["csv"] and detail["contours"])
        self.assertLessEqual(detail["started_at"], detail["finished_at"])

    def test_solver_failure_explains_transient_divergence(self):
        solver = FakeSolver(solver_error=(
            "Courant Number mean: 4 max: 20000\nCourant Number mean: 4 max: 20000\nTime = 0.002s\n"
            "Courant Number mean: 15 max: 43000\nTime = 0.004s\n"
            "Courant Number mean: 500 max: 2e8\nTime = 0.006s\n"
            "--> FOAM FATAL ERROR: \nGPU pressure residual 1.5e-05 failed convergence for p\n\nFOAM exiting\n"
        ))
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url, step_count=20)
            self.assertEqual(status, 202, accepted)
            detail = self.wait_for_run(url, accepted["id"])
        failure = detail["failure"]
        self.assertEqual(failure["title"], "비정상 해석 수치 발산")
        self.assertIn("고정 Δt 0.002 s", " ".join(failure["facts"]))
        self.assertIn("3스텝 / 0.006 s", " ".join(failure["facts"]))
        self.assertIn("20,000 → 43,000 → 200,000,000", " ".join(failure["facts"]))
        self.assertIn("고정 시간 간격이 커서", failure["message"])
        self.assertEqual(failure["excerpt"], "GPU pressure residual 1.5e-05 failed convergence for p")
        self.assertIn("입구 유량과 단위", failure["advice"])
        self.assertIn("Adaptive", failure["advice"])
        self.assertEqual(failure["log"], "log.foamRun")

    def test_transient_failure_distinguishes_fpe_configuration_from_an_actual_trap(self):
        path = self.runs_dir / "log.foamRun"
        run = {"stage": "foamRun", "setup": {"mode": "transient"}}
        path.write_text("trapFpe: Floating point exception trapping enabled (FOAM_SIGFPE).\n", encoding="utf-8")
        self.assertEqual(app.flow_failure(run, path)["title"], "솔버 실행 중단")
        with path.open("a", encoding="utf-8") as source:
            source.write("/bin/bash: Floating point exception (core dumped)\n")
        self.assertEqual(app.flow_failure(run, path)["title"], "비정상 해석 수치 오류")

    def test_unknown_and_unavailable_runs_do_not_queue(self):
        solver = FakeSolver()
        with local_server(self.runs_dir, solver_available=False, capture=solver.capture) as url:
            self.assertEqual(self.start(url, source="111111111111")[0], 404)
            self.assertEqual(self.start(url)[0], 503)
            status, history = get_json(url, RUNS_PATH)
            self.assertEqual(status, 200)
            self.assertEqual([run["id"] for run in history["runs"]], [SOURCE_ID])
        self.assertEqual(solver.steps, [])

    def test_saved_tetrahedral_mesh_can_be_selected_for_reuse(self):
        (self.source / "case" / "mesh.json").write_text(
            '{"method": "tetra-hxt", "cells": 1, "inlet_area_mm2": 0.5}', encoding="utf-8"
        )
        solver = FakeSolver(tetrahedra=1)
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, detail = get_json(url, f"{RUNS_PATH}/{SOURCE_ID}")
            self.assertEqual(status, 200)
            self.assertTrue(detail["files"]["mesh"])
            self.assertTrue(detail["mesh_reusable"])
            status, accepted = self.start(url)
            self.assertEqual(status, 202, accepted)
            self.assertEqual(self.wait_for_run(url, accepted["id"])["status"], "complete")

    def test_refinement_rejects_unknown_meshing_method(self):
        solver = FakeSolver()
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            self.assertEqual(self.start(url, mode="steady", refine=True, mesh_method="unknown")[0], 400)
        self.assertEqual(solver.steps, [])

    def test_refinement_group_gives_the_grid_convergence_of_pressure_drop(self):
        def row(run_id, group, cells, pressure, created, converged=True):
            return {"id": run_id, "group": group, "cells": cells, "pressure": pressure,
                    "created_at": created, "converged": converged}
        older = [row("a1", "old", 27000, 100.0, "2026-11-01"), row("a2", "old", 8000, 104.0, "2026-11-01"),
                 row("a3", "old", 1000, 120.0, "2026-11-01")]
        newer = [row("b1", "new", 27000, 50.0, "2026-11-02"), row("b2", "new", 8000, 51.0, "2026-11-02"),
                 row("b3", "new", 1000, 55.0, "2026-11-02", converged=False)]
        lone = [row("c1", None, 5000, 70.0, "2026-11-03")]
        rows = older + newer + lone
        own = app.FlowRuns.refinement_convergence(rows, {"setup": {"refinement_group": "old"}})
        self.assertEqual((own["group"], own["own_group"], own["ids"]), ("old", True, ["a1", "a2", "a3"]))
        self.assertTrue(own["all_converged"])
        unknown = app.FlowRuns.refinement_convergence([dict(r, converged=None) for r in older], {"setup": {}})
        self.assertFalse(unknown["all_converged"])
        self.assertTrue(unknown["missing_convergence"])
        self.assertNotEqual(app.FlowRuns.condition_key({}), app.FlowRuns.condition_key({"gdl": {"thickness_mm": 0.2}}))
        self.assertEqual(own["status"], "monotonic")
        latest = app.FlowRuns.refinement_convergence(rows, {"setup": {}})
        self.assertEqual((latest["group"], latest["own_group"], latest["all_converged"]), ("new", False, False))
        # A group with a failed level is not used.
        self.assertIsNone(app.FlowRuns.refinement_convergence(older[:2] + lone, {"setup": {}}))

    def test_tetrahedral_cells_stop_the_solver_even_with_hex_metadata(self):
        solver = FakeSolver(tetrahedra=1)
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url)
            self.assertEqual(status, 202)
            detail = self.wait_for_run(url, accepted["id"])
        self.assertEqual(detail["status"], "failed")
        self.assertIn("사면체", detail["error"])
        self.assertEqual([step[2][0] for step in solver.steps], ["gmshToFoam", "checkMesh"])

    def test_binary_mesh_and_contour_endpoints(self):
        import json
        import struct
        from urllib.request import urlopen
        import numpy as np

        solver = FakeSolver()
        with local_server(self.runs_dir, solver_available=True, capture=solver.capture) as url:
            status, accepted = self.start(url)
            self.assertEqual(status, 202)
            detail = self.wait_for_run(url, accepted["id"])
            self.assertEqual(detail["status"], "complete")
            run_id = accepted["id"]

            with urlopen(f"{url}/api/flow/runs/{run_id}/mesh-preview?axis=z&fraction=0.5&format=bin", timeout=5) as resp:
                self.assertEqual(resp.headers.get_content_type(), "application/octet-stream")
                raw = resp.read()
            meta_len = struct.unpack("<I", raw[:4])[0]
            meta = json.loads(raw[4:4 + meta_len].decode("utf-8"))
            self.assertGreater(meta["section_cells"], 0)
            self.assertEqual(meta["n_tri_indices"] % 3, 0)
            self.assertEqual(meta["n_edge_indices"] % 2, 0)

            with urlopen(f"{url}/api/flow/runs/{run_id}/contour?field=speed&axis=z&fraction=0.5&format=bin", timeout=5) as resp:
                self.assertEqual(resp.headers.get_content_type(), "application/octet-stream")
                craw = resp.read()
            cmeta_len = struct.unpack("<I", craw[:4])[0]
            cmeta = json.loads(craw[4:4 + cmeta_len].decode("utf-8"))
            off = 4 + cmeta_len + ((-cmeta_len) % 4)
            off += cmeta["n_points"] * 3 * 4
            offsets = np.frombuffer(craw, dtype=np.uint32, count=cmeta["n_polys"] + 1, offset=off)
            off += offsets.nbytes
            off += cmeta["n_poly_indices"] * 4
            values = np.frombuffer(craw, dtype=np.float32, count=cmeta["n_polys"], offset=off)
            self.assertEqual(len(values), cmeta["n_polys"])
            self.assertGreater(cmeta["count"], 0)
            self.assertEqual(cmeta["unit"], "m/s")

            with urlopen(f"{url}/api/flow/runs/{run_id}/mesh-preview?axis=z&fraction=0.5&format=bin&draft=1", timeout=5) as resp:
                self.assertEqual(resp.status, 200)
            with urlopen(f"{url}/api/flow/runs/{run_id}/contour?field=speed&axis=z&fraction=0.5&format=bin&draft=1", timeout=5) as resp:
                self.assertEqual(resp.status, 200)


if __name__ == "__main__":
    unittest.main()
