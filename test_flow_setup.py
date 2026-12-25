"""Verify solver readiness and the Windows handoff without invoking WSL."""

import math
import subprocess
import unittest
from pathlib import PureWindowsPath
from types import SimpleNamespace
from unittest.mock import patch

import flow_setup

CPUINFO_2_CORES_4_THREADS = "".join(
    f"processor\t: {cpu}\nphysical id\t: 0\ncore id\t\t: {cpu // 2}\ncpu cores\t: 2\n\n" for cpu in range(4)
)

class RuntimeSetupTest(unittest.TestCase):
    def setUp(self):
        for name in ("_wsl_environment", "_wsl_cores"):
            cache = patch.object(flow_setup, name, None)
            cache.start()
            self.addCleanup(cache.stop)

    def test_wsl_probe_and_solver_command_when_gmsh_is_unavailable(self):
        wsl = r"C:\Windows\System32\wsl.exe"
        commands = {name: f"/opt/openfoam14/platforms/bin/{name}" for name in flow_setup.COMMANDS}
        results = [
            subprocess.CompletedProcess([], 0, stdout="Ubuntu\r\n".encode("utf-16-le")),
            subprocess.CompletedProcess([], 0, stdout=("\n".join(commands.values()) + "\ngpu-pressure-ready\n").encode()),
            # .wslconfig processors=4 on a 6-core PC: 2 cores with 2 threads each.
            subprocess.CompletedProcess([], 0, stdout=b"4\n" + CPUINFO_2_CORES_4_THREADS.encode()),
        ]
        with (
            patch.object(flow_setup, "os", SimpleNamespace(name="nt", environ={})),
            patch.object(flow_setup.shutil, "which", side_effect=lambda name: wsl if name == "wsl.exe" else None),
            patch.object(flow_setup, "gmsh_available", return_value=False),
            patch.object(flow_setup, "physical_cores", return_value=6),
            patch.object(flow_setup, "windows_cores", return_value=(6, 6)),
            patch.object(flow_setup.subprocess, "run", side_effect=results) as probe,
        ):
            env = flow_setup.environment(demo=False)
            self.assertEqual(flow_setup.environment(demo=False), env)
            case = PureWindowsPath(r"C:\CFD Cases\한글 경로")
            argv = flow_setup.solver_command(env, case, "gmshToFoam", "domain.msh")
        self.assertEqual(env["solver_backend"], "wsl")
        self.assertTrue(env["solver_ready"])
        self.assertTrue(env["gpu_pressure_ready"])
        self.assertFalse(env["ready"])
        self.assertEqual(env["commands"], commands)
        # mpirun has one slot per WSL core, so the solver uses 2 and not the 6 Windows cores.
        self.assertEqual(env["solver_cores"], 2)
        self.assertFalse(env["hybrid_cpu"])
        self.assertEqual(env["min_cells_per_process"], flow_setup.MIN_CELLS_PER_PROCESS)
        self.assertEqual(probe.call_count, 3)
        self.assertEqual(probe.call_args_list[0].args[0], [wsl, "--list", "--quiet"])
        self.assertEqual(probe.call_args_list[1].args[0][-len(flow_setup.COMMANDS):], list(flow_setup.COMMANDS))
        self.assertEqual(argv[:6], [wsl, "--cd", "/", "--exec", "bash", "-c"])
        self.assertEqual(argv[-3:], [str(case), commands["gmshToFoam"], "domain.msh"])
        with patch.object(flow_setup.shutil, "which", return_value=wsl):
            parallel = flow_setup.parallel_command(env, case, "0123456789ab", "run", "foamRun", processes=6)
            prepare = flow_setup.parallel_command(env, case, "0123456789ab", "prepare", "decomposePar", "-force")
            clean = flow_setup.parallel_command(env, case, "0123456789ab", "clean")
        self.assertEqual(clean[-3:], [str(case), "0123456789ab", "clean"])
        self.assertIsNone(flow_setup.parallel_command({**env, "solver_backend": "native"}, case, "0123456789ab", "clean"))
        # WSL_PARALLEL appends -case <parts folder> after the arguments, so foamRun gets both.
        self.assertEqual(parallel[5:7], ["-c", flow_setup.WSL_PARALLEL])
        self.assertEqual(parallel[-9:], [str(case), "0123456789ab", "run", "mpirun", "--allow-run-as-root",
                                         "-np", "6", commands["foamRun"], "-parallel"])
        self.assertEqual(prepare[-5:], [str(case), "0123456789ab", "prepare", commands["decomposePar"], "-force"])

    def test_solver_processes_split_large_cpu_runs_only(self):
        processes = flow_setup.solver_processes
        minimum = flow_setup.PARALLEL_MIN_CELLS
        self.assertEqual(processes({}, minimum - 1, cores=6), 1)
        self.assertEqual(processes({}, minimum, cores=6), 6)
        self.assertEqual(processes({"compute_backend": "cpu"}, 10 * minimum, cores=1), 1)
        self.assertEqual(processes({"compute_backend": "gpu-pressure"}, 10 * minimum, cores=6), 1)
        self.assertEqual(processes({"gdl": {"thickness_mm": 0.2}}, 10 * minimum, cores=6), 6)
        self.assertEqual(processes({"gdl": {"thickness_mm": 0.2}}, minimum - 1, cores=6), 1)
        # A fixed count (validation runs) applies to small meshes too, capped at the cores.
        self.assertEqual(processes({"solver_processes": 2}, 10, cores=6), 2)
        self.assertEqual(processes({"solver_processes": 12}, 10, cores=6), 6)
        self.assertEqual(processes({"solver_processes": 1}, 10 * minimum, cores=6), 1)
        # Each process keeps at least MIN_CELLS_PER_PROCESS cells on a many-core PC.
        per = flow_setup.MIN_CELLS_PER_PROCESS
        self.assertEqual(processes({}, minimum, cores=16), minimum // per)
        self.assertEqual(processes({}, 16 * per, cores=16), 16)
        self.assertEqual(processes({}, 16 * per - 1, cores=16), 15)
        body ={"mode": "steady", "fluid": "air", "rho": 1.2, "mu": 1.8e-5, "inlet_speed_m_s": 1,
                "outlet_pressure_pa": 0}
        self.assertEqual(flow_setup.parse_conditions({**body, "solver_processes": 4})["solver_processes"], 4)
        for bad in (0, 65, 2.5, "4", True):
            with self.assertRaisesRegex(ValueError, "프로세스 수"):
                flow_setup.parse_conditions({**body, "solver_processes": bad})

    def test_probe_points_are_checked_and_kept_for_transient_runs(self):
        body = {"mode": "transient", "fluid": "water", "rho": 998.2, "mu": 1e-3, "inlet_speed_m_s": 0.1,
                "outlet_pressure_pa": 0, "end_time_s": 0.1, "step_count": 100}
        setup = flow_setup.parse_conditions({**body, "probe_points_mm": [[2.5, 0, 2], [4, -1, 1.5]]})
        self.assertEqual(setup["probe_points_mm"], [[2.5, 0.0, 2.0], [4.0, -1.0, 1.5]])
        self.assertNotIn("probe_points_mm", flow_setup.parse_conditions(body))
        self.assertNotIn("probe_points_mm", flow_setup.parse_conditions({**body, "mode": "steady",
                                                                         "probe_points_mm": [[1, 2, 3]]}))
        for bad, message in (([[1, 2]], "관찰 점 1"), ([[1, 2, "3"]], "관찰 점 1"), ([[0, 0, 0], [1, 2, math.nan]], "관찰 점 2"),
                             ([[0, 0, True]], "관찰 점 1"), ([[0, 0, 0]] * 9, "최대 8개"), ("1,2,3", "목록")):
            with self.assertRaisesRegex(ValueError, message):
                flow_setup.parse_conditions({**body, "probe_points_mm": bad})
        # A saved-mesh run keeps the new points only, not those of the run it reuses.
        saved = {**setup, "mesh_only": True}
        self.assertNotIn("probe_points_mm", flow_setup.apply_conditions(saved, {"probe_points_mm": []}))
        bounds = [-6, -3.9, 0.1, 6, 3.9, 4.4]
        self.assertEqual(flow_setup.probes_outside([[0, 0, 2], [7, 0, 2], [0, 0, 0]], bounds), [2, 3])

    def test_core_counts(self):
        self.assertEqual(flow_setup.cpuinfo_cores(CPUINFO_2_CORES_4_THREADS), 2)
        self.assertEqual(flow_setup.cpuinfo_cores(""), 0)

        def entry(relationship, efficiency):
            # Relationship, Size, then PROCESSOR_RELATIONSHIP Flags, EfficiencyClass, ...
            body = bytes([0, efficiency]) + bytes(30)
            return relationship.to_bytes(4, "little") + (8 + len(body)).to_bytes(4, "little") + body

        # 6 performance cores (class 1), 8 efficiency cores (class 0), a cache entry in between.
        raw = b"".join([entry(0, 1)] * 6 + [entry(2, 0)] + [entry(0, 0)] * 8)
        classes = flow_setup.core_relationships(raw)
        self.assertEqual(len(classes), 14)
        self.assertEqual(flow_setup.performance_cores(classes), 6)
        self.assertEqual(flow_setup.performance_cores([0] * 6), 6)
        self.assertEqual(flow_setup.performance_cores([]), 0)
        # WSL limits the cores only when it answers.
        with patch.object(flow_setup, "physical_cores", return_value=6):
            with patch.object(flow_setup, "wsl_cores", return_value=4):
                self.assertEqual(flow_setup.solver_cores(wsl=True), 4)
                self.assertEqual(flow_setup.solver_cores(wsl=False), 6)
            with patch.object(flow_setup, "wsl_cores", return_value=None):
                self.assertEqual(flow_setup.solver_cores(wsl=True), 6)
        failed = subprocess.CompletedProcess([], 1, stdout=b"")
        with (
            patch.object(flow_setup.shutil, "which", return_value="wsl.exe"),
            patch.object(flow_setup.subprocess, "run", return_value=failed),
        ):
            self.assertIsNone(flow_setup.wsl_cores())
            self.assertIsNone(flow_setup._wsl_cores)

    def test_no_registered_distribution_skips_the_linux_command(self):
        with (
            # Ignore installer ready markers on the machine running the tests.
            patch.object(flow_setup, "os", SimpleNamespace(name="nt", environ={})),
            patch.object(flow_setup.shutil, "which", return_value="wsl.exe"),
            patch.object(flow_setup.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, stdout=b"")) as probe,
        ):
            self.assertIsNone(flow_setup.wsl_solver())
        probe.assert_called_once()

    def test_ports_are_found_again_only_when_unambiguous(self):
        def face(ref, center, normal, area=1.0):
            return {"ref": ref, "center_mm": center, "normal": normal, "area_mm2": area}

        def saved(ref, center, normal):
            return {"ref": ref, "center_mm": center, "normal": normal}

        # Two openings on the -x block side, one on +x, plus channel walls.
        faces = [
            face("in2", [0, 1.2, 1], [-1, 0, 0]), face("out2", [10, 1.2, 1], [1, 0, 0]),
            face("wall", [5, 0, 1], [0, -1, 0]), face("turn", [6, 3, 1], [-1, 0, 0]),
        ]
        previous = {"inlet": saved("in1", [0, 1, 1], [-1, 0, 0]), "outlet": saved("out2", [10, 1, 1], [1, 0, 0])}
        self.assertEqual(flow_setup.match_ports(previous, faces), {
            "inlet": {"ref": "in2", "match": "moved"}, "outlet": {"ref": "out2", "match": "same"}})
        # A second opening on the same plane at a similar distance: ask again.
        tied = faces + [face("in3", [0, 0.8, 1], [-1, 0, 0])]
        self.assertEqual(flow_setup.match_ports(previous, tied), {"outlet": {"ref": "out2", "match": "same"}})
        # Nothing faces the same way, or the nearest face moved too far.
        self.assertEqual(flow_setup.match_ports({"inlet": saved("x", [0, 1, 1], [0, 0, 1])}, faces), {})
        self.assertEqual(flow_setup.match_ports({"inlet": saved("x", [0, 9, 9], [-1, 0, 0])}, faces[:2]), {})
        # Both roles landing on one face is dropped rather than guessed.
        both = {"inlet": saved("a", [0, 1, 1], [-1, 0, 0]), "outlet": saved("b", [0, 1.1, 1], [-1, 0, 0])}
        self.assertEqual(flow_setup.match_ports(both, faces[:2]), {})
        for broken in (None, [], {"inlet": {"ref": 1}}, {"inlet": saved("x", [0, 0, float("nan")], [1, 0, 0])},
                       {"inlet": saved("x", [0, 0, 0], [0, 0, 0])}):
            self.assertEqual(flow_setup.match_ports(broken, faces), {})

    def test_segment_plan_keeps_even_save_times_in_one_solver_run(self):
        def plan(start, targets, boundaries, expected):
            # (end time, write interval, beginTime)
            for actual, value in zip(flow_setup.segment_plan(start, targets, boundaries), expected, strict=True):
                self.assertAlmostEqual(actual, value, places=12)

        plan(0, [0.01, 0.02, 0.03, 0.04], {0.04}, (0.04, 0.01, 0))
        # An inlet change at 0.025 ends the run. After it the solver lands on
        # the original 0.01 grid again because beginTime anchors the writes.
        uneven = [0.01, 0.02, 0.025, 0.03, 0.04]
        plan(0, uneven, {0.025, 0.04}, (0.02, 0.01, 0))
        plan(0.02, uneven, {0.025, 0.04}, (0.025, 0.005, 0.02))
        plan(0.025, uneven, {0.025, 0.04}, (0.04, 0.01, 0.02))
        # A first save farther away than the spacing cannot share the grid.
        plan(0.005, [0.02, 0.03, 0.04], {0.04}, (0.02, 0.015, 0.005))
        # Rounded fixed-step save times: the even part runs together.
        plan(0, [0.3, 0.7, 1.0], {1.0}, (0.7, 0.4, -0.1))
        plan(0.7, [0.3, 0.7, 1.0], {1.0}, (1.0, 0.3, 0.7))

    def test_reynolds_uses_inlet_hydraulic_diameter_and_peak_flow(self):
        # 1.2 x 0.5 mm rectangle: Dh = 2ab/(a+b) = 0.70588 mm.
        inlet = {"area_mm2": 0.6, "bounds_mm": [0, 1.6, 0.5, 0, 2.8, 1.0]}
        water = dict(mode="steady", rho=1000, mu=0.001, inlet=inlet)
        saved = flow_setup.reynolds(dict(water, inlet_speed_m_s=100 / 60 / 0.6))
        self.assertEqual(saved["diameter_basis"], "rectangle")
        self.assertAlmostEqual(saved["re"], 1000 * (100 / 36) * 0.0007058824 / 0.001, places=2)
        self.assertEqual(saved["regime"], "laminar")

        exact = flow_setup.reynolds(dict(water, inlet=dict(inlet, perimeter_mm=3.4), inlet_speed_m_s=15))
        self.assertEqual(exact["diameter_basis"], "perimeter")
        self.assertEqual(exact["regime"], "turbulent")

        schedule = dict(water, mode="transient", inlet_speed_m_s=100 / 36,
                        flow_schedule=[{"time_s": 0.1, "ml_min": 150}])
        peak = flow_setup.reynolds(schedule)
        self.assertAlmostEqual(peak["speed_m_s"], 150 / 36)
        self.assertEqual(peak["regime"], "transitional")
        self.assertEqual(flow_setup.reynolds(schedule, [400])["regime"], "turbulent")
        self.assertIsNone(flow_setup.reynolds(dict(water, inlet={})))
        # Only the turbulent range suggests k-omega SST; transitional stays laminar.
        self.assertEqual((exact["flow_model"], exact["recommended_model"]), ("laminar", "kOmegaSST"))
        self.assertEqual(peak["recommended_model"], "laminar")
        self.assertEqual([flow_setup.recommended_flow_model(re) for re in (None, 1999, 3999, 4000)],
                         ["laminar", "laminar", "laminar", "kOmegaSST"])

    def test_rectangle_sides_of_the_inlet(self):
        sides = flow_setup.rectangle_sides({"area_mm2": 2.0, "perimeter_mm": 6.0})
        self.assertEqual([round(v, 9) for v in sides], [2, 1])
        boxed = flow_setup.rectangle_sides({"area_mm2": 0.6, "bounds_mm": [0, 1.6, 0.5, 0, 2.8, 1.0]})
        self.assertEqual([round(v, 9) for v in boxed], [1.2, 0.5])
        # A circle of radius 1: its perimeter is too short for any rectangle of that area.
        self.assertIsNone(flow_setup.rectangle_sides({"area_mm2": math.pi, "perimeter_mm": 2 * math.pi}))
        self.assertIsNone(flow_setup.rectangle_sides({}))

    def test_grid_convergence_index_of_three_grids(self):
        # Spacing 1, 1.5, 2.25 (cells ∝ h⁻³) and a second-order error 100 + 2h².
        cells = [11390.625, 3375, 1000]
        levels = [(n, 100 + 2 * (11390.625 / n) ** (2 / 3)) for n in cells]
        result = flow_setup.grid_convergence(reversed(levels))
        self.assertEqual(result["status"], "monotonic")
        self.assertAlmostEqual(result["order"], 2, places=6)
        self.assertAlmostEqual(result["extrapolated"], 100, places=6)
        self.assertAlmostEqual(result["gci_fine"], 125 * 2.5 / 102 / 1.25, places=6)
        self.assertAlmostEqual(result["gci_medium"], 125 * 5.625 / 104.5 / 1.25, places=6)
        # Unequal ratios still recover the order.
        uneven = [(n, 50 - 3 * (8000 / n) ** (2 / 3)) for n in (8000, 2000, 900)]
        self.assertAlmostEqual(flow_setup.grid_convergence(uneven)["order"], 2, places=5)
        # A third-order fit is limited to order 2 for the error band.
        steep = flow_setup.grid_convergence([(n, 100 + (11390.625 / n)) for n in cells])
        self.assertAlmostEqual(steep["order"], 3, places=5)
        self.assertEqual(steep["order_used"], 2)
        self.assertGreater(steep["gci_fine"], 0)

    def test_fluid_presets_are_accepted_and_unknown_ones_rejected(self):
        body = {"mode": "steady", "rho": 1.3, "mu": 2e-5, "inlet_speed_m_s": 1, "outlet_pressure_pa": 0}
        for fluid in ("oxygen", "humidified_hydrogen", "humidified_oxygen", "nitrogen", "helium", "carbon_dioxide", "custom"):
            self.assertEqual(flow_setup.parse_conditions({**body, "fluid": fluid})["fluid"], fluid)
        humid = flow_setup.parse_conditions({
            **body, "fluid": "humidified_oxygen", "temperature_c": 80, "reference_pressure_kpa": 101.325,
            "humidifier_temperature_c": 86, "vapor_mole_fraction": 0.468, "inlet_flow_basis": "dry",
        })
        self.assertEqual((humid["humidifier_temperature_c"], humid["inlet_flow_basis"]), (86.0, "dry"))
        self.assertAlmostEqual(humid["vapor_mole_fraction"], 0.468)
        with self.assertRaisesRegex(ValueError, "유량 기준"):
            flow_setup.parse_conditions({**body, "fluid": "humidified_oxygen", "inlet_flow_basis": "invalid"})
        with self.assertRaisesRegex(ValueError, "유체 종류"):
            flow_setup.parse_conditions({**body, "fluid": "argon"})

    def test_gdl_request_is_validated_and_adds_its_contact_face(self):
        body = {"document": {}, "inlet_ref": "a", "outlet_ref": "b", "mode": "steady", "fluid": "air",
                "rho": 1.2, "mu": 1.8e-5, "inlet_speed_m_s": 1, "outlet_pressure_pa": 0, "mesh_mm": 0.1,
                "compute_backend": "cpu"}
        setup, refs = flow_setup.parse(body)
        self.assertNotIn("gdl", setup)
        # Hex Dominant (snappyHexMesh) carries its boundary layer count.
        snappy, _ = flow_setup.parse({**body, "mesh_method": "snappy-hex"})
        self.assertEqual(snappy["boundary_layers"], 3)
        self.assertEqual(snappy["curvature_refinement"], flow_setup.CURVATURE_REFINEMENT_DEFAULT)
        for level in (0, 1, 2, 3):
            parsed, _ = flow_setup.parse({**body, "mesh_method": "snappy-hex", "curvature_refinement": level})
            self.assertEqual(parsed["curvature_refinement"], level)
        for level in (-1, 4, True, 1.0, "2"):
            with self.subTest(level=level), self.assertRaisesRegex(ValueError, "표면 세분화"):
                flow_setup.parse({**body, "mesh_method": "snappy-hex", "curvature_refinement": level})
        self.assertEqual(flow_setup.parse({**body, "mesh_method": "snappy-hex", "boundary_layers": 0})[0]["boundary_layers"], 0)
        with self.assertRaisesRegex(ValueError, "경계층"):
            flow_setup.parse({**body, "mesh_method": "snappy-hex", "boundary_layers": 11})
        thick, _ = flow_setup.parse({**body, "mesh_method": "snappy-hex", "layer_thickness_mm": 0.05})
        self.assertEqual(thick["layer_thickness_mm"], 0.05)
        self.assertNotIn("layer_thickness_mm", snappy)
        with self.assertRaisesRegex(ValueError, "경계층 전체 두께"):
            flow_setup.parse({**body, "mesh_method": "snappy-hex", "layer_thickness_mm": 0})
        self.assertEqual(refs, ("a", "b"))
        with self.assertRaisesRegex(ValueError, "세분화 면"):
            flow_setup.parse({**body, "mesh_method": "snappy-hex", "refine_refs": ["a"]})
        gdl = {"ref": "c", **flow_setup.GDL_DEFAULTS}
        setup, refs = flow_setup.parse({**body, "gdl": gdl})
        self.assertEqual(refs, ("a", "b", "c"))
        self.assertEqual(setup["gdl"]["permeability_through_m2"], 5e-12)
        for change, message in (({"compute_backend": "gpu-pressure"}, "CPU"), ({"flow_model": "kOmegaSST"}, "층류"),
                                ({"gdl": {**gdl, "ref": "a"}}, "입구·출구"),
                                ({"gdl": {**gdl, "thickness_mm": 0}}, "GDL 두께"),
                                ({"gdl": {**gdl, "layers": 2}}, "셀 수"), ({"gdl": {"thickness_mm": 0.2}}, "맞닿는 면")):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, message):
                flow_setup.parse({**body, "gdl": gdl, **change})
        # Saved-mesh reruns keep the layer, so they keep its limits too.
        with self.assertRaisesRegex(ValueError, "CPU"):
            flow_setup.apply_conditions({**setup}, {**body, "compute_backend": "gpu-pressure"})
        face = {"normal": [0, 0, 1], "center_mm": [15, 5, 3], "plane_bounds_mm": [0, 2, 3, 30, 8, 3]}
        block = flow_setup.gdl_block({**setup, "gdl": {**setup["gdl"], "face": face}})
        self.assertEqual((block["axis"], block["sign"], block["counts"]), (2, 1, [300, 60, 8]))
        with self.assertRaisesRegex(ValueError, "너무 큽니다"):
            flow_setup.gdl_block({**setup, "mesh_mm": 0.01, "gdl": {**setup["gdl"], "face": face}})

    def test_grid_convergence_flags_unusable_refinements(self):
        oscillating = flow_setup.grid_convergence([(27000, 100), (8000, 104), (1000, 98)])
        self.assertEqual(oscillating["status"], "oscillatory")
        self.assertAlmostEqual(oscillating["gci_fine"], 3)
        growing = flow_setup.grid_convergence([(27000, 100), (8000, 99), (1000, 98.5)])
        self.assertEqual(growing["status"], "diverging")
        self.assertIsNone(growing["gci_fine"])
        # Real 2 × 1 mm duct runs (2026-11-28): nearly equal changes, but the
        # fine step is the larger refinement, so the results still converge slowly.
        slow = flow_setup.grid_convergence([(27225, 10.0532), (7650, 9.4338), (2900, 8.8544)])
        self.assertEqual(slow["status"], "monotonic")
        self.assertLess(slow["order"], 1)
        same = flow_setup.grid_convergence([(27000, 7), (8000, 7), (1000, 7)])
        self.assertEqual((same["status"], same["gci_medium"]), ("converged", 0))
        for bad in ([(27000, 1), (8000, 2)], [(8000, 1), (8000, 2), (1000, 3)], [(27000, 1), (8000, "x"), (1000, 3)]):
            self.assertIsNone(flow_setup.grid_convergence(bad))

    def test_flow_model_is_validated_and_kept_for_saved_meshes(self):
        body = dict(mode="steady", fluid="water", rho=998, mu=0.001, inlet_speed_m_s=0.2, outlet_pressure_pa=0)
        self.assertNotIn("flow_model", flow_setup.parse_conditions(body))
        self.assertEqual(flow_setup.parse_conditions(dict(body, flow_model="kOmegaSST"))["flow_model"], "kOmegaSST")
        with self.assertRaisesRegex(ValueError, "유동 모델"):
            flow_setup.parse_conditions(dict(body, flow_model="kEpsilon"))
        saved = dict(body, flow_model="kOmegaSST", mesh_mm=0.2)
        self.assertEqual(flow_setup.apply_conditions(saved, {"inlet_speed_m_s": 5})["flow_model"], "kOmegaSST")
        self.assertEqual(flow_setup.apply_conditions(saved, {"flow_model": "laminar"})["flow_model"], "laminar")
        self.assertEqual(flow_setup.flow_model({}), "laminar")

    def test_adaptive_step_count_caps_delta_and_accepts_intermediate_flow_change(self):
        body = dict(mode="transient", fluid="water", rho=998, mu=0.001, inlet_speed_m_s=0.2,
                    outlet_pressure_pa=0, end_time_s=0.01, step_count=10,
                    flow_schedule=[{"time_s": 0.0035, "ml_min": 12}])
        adaptive = flow_setup.parse_conditions(dict(body, time_step_mode="adaptive"))
        self.assertEqual(adaptive["requested_step_count"], 10)
        self.assertEqual(adaptive["time_step_s"], 0.001)
        self.assertNotIn("step_count", adaptive)
        with self.assertRaisesRegex(ValueError, "유량 변경 시각"):
            flow_setup.parse_conditions(dict(body, time_step_mode="fixed"))
        restored = flow_setup.apply_conditions(adaptive, {"end_time_s": 0.02})
        self.assertEqual(restored["time_step_s"], 0.002)
        fixed = flow_setup.apply_conditions(adaptive, {"time_step_mode": "fixed", "step_count": 20,
                                                       "flow_schedule": []})
        self.assertEqual(fixed["step_count"], 20)
        self.assertNotIn("requested_step_count", fixed)

    def test_contour_count_sets_output_times_independently_of_solver_steps(self):
        body = dict(mode="transient", fluid="water", rho=998, mu=0.001, inlet_speed_m_s=0.2,
                    outlet_pressure_pa=0, end_time_s=1, step_count=10, save_count=3)
        adaptive = flow_setup.parse_conditions(dict(body, time_step_mode="adaptive"))
        self.assertEqual(flow_setup.contour_times(adaptive), [1 / 3, 2 / 3, 1])
        self.assertTrue(adaptive["live"])
        fixed = flow_setup.parse_conditions(dict(body, time_step_mode="fixed"))
        self.assertEqual([round(t, 2) for t in flow_setup.contour_times(fixed)], [0.3, 0.7, 1])
        with self.assertRaisesRegex(ValueError, "고정 솔버 스텝 수 이하"):
            flow_setup.parse_conditions(dict(body, time_step_mode="fixed", save_count=11))
        with self.assertRaisesRegex(ValueError, "중 하나를 지정"):
            flow_setup.parse_conditions(dict(body, save_interval_s=0.1))
        restored = flow_setup.apply_conditions(adaptive, {"save_count": None, "save_interval_s": 0.25})
        self.assertNotIn("save_count", restored)
        self.assertEqual(flow_setup.contour_times(restored), [0.25, 0.5, 0.75, 1])
        window = flow_setup.parse_conditions(dict(body, time_step_mode="adaptive", save_start_s=0.42))
        self.assertEqual([round(t, 2) for t in flow_setup.contour_times(window)], [0.42, 0.71, 1])
        fixed_window = flow_setup.parse_conditions(dict(body, time_step_mode="fixed", save_start_s=0.42))
        self.assertEqual([round(t, 2) for t in flow_setup.contour_times(fixed_window)], [0.5, 0.7, 1])
        with self.assertRaisesRegex(ValueError, "시작 시각"):
            flow_setup.parse_conditions(dict(body, save_start_s=1))
        with self.assertRaisesRegex(ValueError, "고정 솔버 스텝"):
            flow_setup.parse_conditions(dict(body, time_step_mode="fixed", save_start_s=0.81))
        video = flow_setup.parse_conditions(dict(body, time_step_mode="adaptive", save_count=120,
                                                 video_seconds=5, video_fps=24))
        self.assertEqual(video["video_seconds"], 5)
        self.assertEqual(video["video_fps"], 24)
        self.assertNotIn("save_vorticity", video)
        vort = flow_setup.parse_conditions(dict(body, time_step_mode="adaptive", save_vorticity=True))
        self.assertTrue(vort["save_vorticity"])
        with self.assertRaisesRegex(ValueError, "타겟 FPS"):
            flow_setup.parse_conditions(dict(body, time_step_mode="adaptive", video_fps=60))

    def test_surface_refinement_target_and_slip_refs(self):
        base = {
            "document": {"version": 1, "operations": []},
            "inlet_ref": "face-in",
            "outlet_ref": "face-out",
            "mesh_method": "snappy-hex",
            "mesh_mm": 4.0,
            "curvature_refinement": 3,
            "surface_refinement_target": "interior",
            "slip_refs": ["face-top", "face-left", "face-top"],
            "mode": "steady",
            "fluid": "air",
            "rho": 1.204,
            "mu": 1.825e-5,
            "inlet_speed_m_s": 10.0,
            "outlet_pressure_pa": 0.0,
        }
        setup, refs = flow_setup.parse(base)
        self.assertEqual(setup["curvature_refinement"], 3)
        self.assertEqual(setup["surface_refinement_target"], "interior")
        self.assertEqual(refs, ("face-in", "face-out", "face-top", "face-left"))
        with self.assertRaisesRegex(ValueError, "0~3"):
            flow_setup.parse({**base, "curvature_refinement": 4})
        with self.assertRaisesRegex(ValueError, "세분화 대상"):
            flow_setup.parse({**base, "surface_refinement_target": "invalid"})
        with self.assertRaisesRegex(ValueError, "입구·출구와 다른"):
            flow_setup.parse({**base, "slip_refs": ["face-in"]})
        with_box, _ = flow_setup.parse({**base, "refinement_box": {"min_mm": [-10, -25, 0], "max_mm": [80, 25, 35], "level": 2}})
        self.assertEqual(with_box["refinement_box"], {"min_mm": [-10.0, -25.0, 0.0], "max_mm": [80.0, 25.0, 35.0], "level": 2})
        with self.assertRaisesRegex(ValueError, "최대 좌표"):
            flow_setup.parse({**base, "refinement_box": {"min_mm": [10, 0, 0], "max_mm": [10, 10, 10], "level": 1}})
        with self.assertRaisesRegex(ValueError, "1~3"):
            flow_setup.parse({**base, "refinement_box": {"min_mm": [0, 0, 0], "max_mm": [10, 10, 10], "level": 4}})

    def test_external_boundary_roles_and_ground_speed(self):
        base = {
            "document": {"version": 1, "operations": []},
            "inlet_ref": "face-in",
            "outlet_ref": "face-out",
            "mesh_method": "snappy-hex",
            "mesh_mm": 6.0,
            "freestream_refs": ["face-top", "face-left", "face-right"],
            "moving_ground_refs": ["face-bottom"],
            "mode": "steady",
            "fluid": "air",
            "rho": 1.204,
            "mu": 1.825e-5,
            "inlet_speed_m_s": 5.0,
            "outlet_pressure_pa": 0.0,
        }
        setup, refs = flow_setup.parse(base)
        self.assertAlmostEqual(setup["ground_speed_m_s"], 5.0)
        self.assertEqual(refs, ("face-in", "face-out", "face-top", "face-left", "face-right", "face-bottom"))
        custom, _ = flow_setup.parse({**base, "ground_speed_m_s": 7.5})
        self.assertAlmostEqual(custom["ground_speed_m_s"], 7.5)
        with self.assertRaisesRegex(ValueError, "한 가지 역할"):
            flow_setup.parse({**base, "slip_refs": ["face-top"]})
        with self.assertRaisesRegex(ValueError, "한 가지 역할"):
            flow_setup.parse({**base, "freestream_refs": ["face-bottom"]})
        with self.assertRaisesRegex(ValueError, "입구·출구와 다른"):
            flow_setup.parse({**base, "moving_ground_refs": ["face-out"]})

    def test_parallel_distribution_integrates_signed_normal_velocity(self):
        import path_pressure

        def section(y):
            return [(None, (5, a, b)) for a, b in ((y - .5, 0), (y + .5, 0), (y + .5, 1), (y - .5, 1))]

        items = [(section(3), 1.0), (section(5), 2.0), (section(7), 3.0)]
        result = path_pressure.integrate_parallel_section(items, 5, 1, 1, 2, (3, 5, 7), "z", -6e-6)
        self.assertEqual([channel["flow_ml_min"] for channel in result["channels"]], [60, 120, 180])
        self.assertAlmostEqual(result["cv_percent"], (2 / 3) ** .5 * 50)
        self.assertAlmostEqual(result["inlet_error_percent"], 0)
        self.assertAlmostEqual(sum(channel["share_percent"] for channel in result["channels"]), 100)

    def test_path_pressure_synthetic_decomposition(self):
        import cad_serpentine
        import path_pressure

        op = {"type": "serpentine", "width": 10, "length": 10, "channel": 0.5, "rib": 0.6,
              "depth": 0.5, "extension": 1.0, "parallel": 1, "turn": "curved", "radius": 0.55,
              "port": "hole", "portDiameter": 0.6}
        cl = cad_serpentine.centerline(op)
        g_true = 50.0        # Pa/mm
        turn_step = 200.0    # Pa excess per 180-deg turn
        inlet_drop = 300.0   # Pa across inlet hole
        outlet_drop = 150.0  # Pa across outlet hole

        # Build synthetic cell centers along every segment with exact known p(s).
        centers = []
        pressures = []
        p_cur = 10_000.0
        p_inlet = p_cur
        for seg in cl["segments"]:
            pts = seg["points"]
            n_sub = max(1, len(pts) - 1)
            samples_per_sub = max(2, int(round(seg["length"] / (0.05 * n_sub))))
            cum_frac = 0.0
            raw_lens = [sum((pts[i + 1][k] - pts[i][k]) ** 2 for k in range(3)) ** 0.5 for i in range(n_sub)]
            raw_tot = sum(raw_lens) or 1.0
            seg_drop = (inlet_drop if seg["kind"] == "hole" and seg["role"] == "inlet"
                        else outlet_drop if seg["kind"] == "hole" and seg["role"] == "outlet"
                        else g_true * seg["length"] + (turn_step if seg["kind"] == "turn" else 0.0))
            for i in range(n_sub):
                a, b = pts[i], pts[i + 1]
                f_len = raw_lens[i] / raw_tot
                for j in range(samples_per_sub):
                    u = (j + 0.5) / samples_per_sub
                    centers.append([a[k] + u * (b[k] - a[k]) for k in range(3)])
                    pressures.append(p_cur - seg_drop * (cum_frac + u * f_len))
                cum_frac += f_len
            p_cur -= seg_drop
        p_outlet = p_cur

        res = path_pressure.analyze_field(
            centers, pressures, op,
            rho=0.88, mu=1.8e-5, flow_m3_s=6.25e-6, mesh_size_mm=0.05,
            dp_total_pa=p_inlet - p_outlet, p_inlet_pa=p_inlet, p_outlet_pa=p_outlet,
        )
        b = res["breakdown"]
        self.assertTrue(res["supported"])
        self.assertAlmostEqual(b["mean_gradient_pa_mm"], g_true, delta=0.5)
        self.assertAlmostEqual(b["turn_loss_pa"], 8 * turn_step, delta=5.0)
        self.assertAlmostEqual(b["inlet_loss_pa"], inlet_drop, delta=5.0)
        self.assertAlmostEqual(b["outlet_loss_pa"], outlet_drop, delta=5.0)
        expected_k = turn_step / (0.5 * 0.88 * b["channel_velocity_m_s"] ** 2)
        self.assertAlmostEqual(b["mean_turn_k"], expected_k, delta=0.05)
        # The contour overlay path covers the whole centerline from s = 0 to the outlet.
        path = res["path"]
        self.assertEqual(path[0]["s_start_mm"], 0.0)
        self.assertAlmostEqual(path[-1]["s_end_mm"], cl["total_length_mm"], places=3)
        self.assertTrue(all(len(seg["points_mm"]) >= 2 for seg in path))

    def test_parse_flow_sweep(self):
        self.assertEqual(flow_setup.parse_flow_sweep([6.0, 2.0, 4.0]), [2.0, 4.0, 6.0])
        for bad in ([1.0], list(range(1, 14)), [1.0, 0.0], [1.0, -2.0], [1.0, 1.0], [True, 2.0]):
            with self.assertRaises(ValueError):
                flow_setup.parse_flow_sweep(bad)
        saved = {
            "mode": "steady", "fluid": "air", "rho": 1.2, "mu": 1.8e-5,
            "inlet_speed_m_s": 2.0, "outlet_mode": "ambient", "outlet_pressure_pa": 0.0,
            "flow_sweep_group": "abc123", "refinement_group": "ref123",
        }
        single = flow_setup.apply_conditions(saved, {"inlet_speed_m_s": 3.0})
        self.assertNotIn("flow_sweep_group", single)
        self.assertNotIn("refinement_group", single)

    def test_speed_of_sound_and_mach_number(self):
        self.assertAlmostEqual(flow_setup.speed_of_sound("air", 20.0), 343.2, delta=0.3)
        self.assertAlmostEqual(flow_setup.speed_of_sound("hydrogen", 20.0), 1304.0, delta=3.0)
        self.assertAlmostEqual(flow_setup.speed_of_sound("water", 20.0), 1482.3, delta=0.5)
        self.assertIsNone(flow_setup.speed_of_sound("custom", 20.0))
        humid = flow_setup.speed_of_sound("humidified_oxygen", 80.0, 0.467)
        dry_o2 = flow_setup.speed_of_sound("oxygen", 80.0)
        self.assertIsNotNone(humid)
        self.assertGreater(humid, dry_o2)

        setup = {
            "mode": "transient", "fluid": "air", "temperature_c": 20.0,
            "inlet_speed_m_s": 10.0, "inlet": {"area_mm2": 1.0},
            "flow_schedule": [{"time_s": 0.1, "ml_min": 7200.0}],  # 7200 / 60 = 120 m/s
        }
        inlet_ma = flow_setup.mach(setup)
        self.assertEqual(inlet_ma["basis"], "inlet")
        self.assertAlmostEqual(inlet_ma["speed_m_s"], 120.0)
        self.assertTrue(inlet_ma["compressible"])
        self.assertGreaterEqual(inlet_ma["mach"], 0.3)

        solved_ma = flow_setup.mach(setup, speed_m_s=15.0)
        self.assertEqual(solved_ma["basis"], "max_speed")
        self.assertFalse(solved_ma["compressible"])
        self.assertLess(solved_ma["mach"], 0.3)
        self.assertIsNone(flow_setup.mach({"fluid": "custom", "inlet_speed_m_s": 10.0}))

    def test_pemfc_stoichiometry_and_standard_flow_ref(self):
        # 200 sccm (0 C, dry) + 80 C cell + RH 100% (x_v = 47.4 / 101.325 = 0.4678)
        xv = 47.4 / 101.325
        actual_ml_min = (200.0 * (353.15 / 273.15)) / (1.0 - xv)
        o2 = flow_setup.pemfc_stoichiometry(
            "humidified_oxygen", actual_ml_min, temperature_c=80.0, pressure_kpa=101.325,
            vapor_fraction=xv, ref_temp_c=0, active_area_cm2=1.0, current_density_a_cm2=1.0,
        )
        self.assertIsNotNone(o2)
        self.assertAlmostEqual(o2["stoich_ml_min"], 3.48, delta=0.05)
        self.assertAlmostEqual(o2["stoichiometry"], 57.4, delta=0.4)
        self.assertAlmostEqual(o2["utilization_percent"], 1.74, delta=0.05)

        h2 = flow_setup.pemfc_stoichiometry(
            "humidified_hydrogen", actual_ml_min, temperature_c=80.0, pressure_kpa=101.325,
            vapor_fraction=xv, ref_temp_c=0, active_area_cm2=1.0, current_density_a_cm2=1.0,
        )
        self.assertAlmostEqual(h2["stoichiometry"], o2["stoichiometry"] / 2, delta=0.1)

        base = {
            "document": {"version": 1, "operations": [{"type": "serpentine"}]},
            "inlet_ref": "face-in", "outlet_ref": "face-out", "mesh_method": "hex-sweep",
            "mesh_mm": 0.5, "mode": "steady", "fluid": "humidified_oxygen",
            "rho": 0.88, "mu": 1.84e-5, "inlet_speed_m_s": 1.0, "outlet_pressure_pa": 0.0,
            "inlet_flow_ref_c": 0, "pemfc_active_area_cm2": 1.0, "pemfc_current_density_a_cm2": 2.0,
        }
        setup, _ = flow_setup.parse(base)
        self.assertEqual(setup["inlet_flow_ref_c"], 0)
        self.assertEqual(setup["pemfc"], {"active_area_cm2": 1.0, "current_density_a_cm2": 2.0})
        with self.assertRaisesRegex(ValueError, "표준상태 기준 온도"):
            flow_setup.parse({**base, "inlet_flow_ref_c": 15})

    def test_channel_mesh_standard_only_claims_its_checked_scope(self):
        setup = {"mode": "steady", "mesh_method": "snappy-hex", "mesh_mm": 0.05, "boundary_layers": 3,
                 "curvature_refinement": 1, "surface_refinement_target": "curved",
                 "serpentine": {"channel": 0.525, "depth": 0.6}}
        found = flow_setup.channel_mesh_standard(setup)
        self.assertAlmostEqual(found["cells_across"], 10.5)
        self.assertEqual(found["mesh_percent"], 5)
        self.assertIsNotNone(flow_setup.channel_mesh_standard({**setup, "mesh_mm": 0.0525}))
        for change in ({"mesh_mm": 0.075}, {"serpentine": None}, {"serpentine": {"channel": 0.525, "depth": 0.3}},
                       {"convection_scheme": "linearUpwind"}, {"mode": "transient"}, {"gdl": {"thickness_mm": 0.2}},
                       {"flow_model": "kOmegaSST"}, {"boundary_layers": 2}, {"curvature_refinement": 0}):
            with self.subTest(change=change):
                self.assertIsNone(flow_setup.channel_mesh_standard({**setup, **change}))

    def test_convection_scheme_validation(self):
        base = {
            "document": {"version": 1, "operations": [{"type": "serpentine"}]},
            "inlet_ref": "face-in", "outlet_ref": "face-out", "mesh_method": "hex-sweep",
            "mesh_mm": 0.5, "mode": "steady", "fluid": "air",
            "rho": 1.2, "mu": 1.8e-5, "inlet_speed_m_s": 1.0, "outlet_pressure_pa": 0.0,
        }
        setup_default, _ = flow_setup.parse(base)
        self.assertEqual(flow_setup.convection_scheme(setup_default), "upwind")
        setup_2nd, _ = flow_setup.parse({**base, "convection_scheme": "linearUpwind"})
        self.assertEqual(setup_2nd["convection_scheme"], "linearUpwind")
        with self.assertRaisesRegex(ValueError, "대류항 기법"):
            flow_setup.parse({**base, "convection_scheme": "invalid"})

    def test_max_courant_and_init_from_steady(self):
        saved = {
            "mode": "steady", "fluid": "air", "rho": 1.2, "mu": 1.8e-5,
            "inlet_speed_m_s": 10.0, "outlet_pressure_pa": 0.0,
            "mesh_method": "snappy-hex", "mesh_mm": 10.0,
        }
        tr = flow_setup.apply_conditions(saved, {
            "mode": "transient", "end_time_s": 2.0, "time_step_mode": "adaptive",
            "step_count": 200, "max_courant": 1.0, "init_from_steady": True,
        })
        self.assertEqual(tr["max_courant"], 1.0)
        self.assertTrue(tr["init_from_steady"])
        with self.assertRaisesRegex(ValueError, "최대 쿠랑 수"):
            flow_setup.apply_conditions(saved, {
                "mode": "transient", "end_time_s": 2.0, "time_step_mode": "adaptive",
                "step_count": 200, "max_courant": 5.0,
            })
        with self.assertRaisesRegex(ValueError, "자동"):
            flow_setup.apply_conditions(saved, {
                "mode": "transient", "end_time_s": 2.0, "time_step_mode": "fixed",
                "step_count": 200, "max_courant": 1.0,
            })
        back_steady = flow_setup.apply_conditions(tr, {"mode": "steady"})
        self.assertNotIn("max_courant", back_steady)
        self.assertNotIn("init_from_steady", back_steady)
