"""Regression checks for CAD case setup and post-processing without a solver."""

import csv
import math
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

import cfd_case


STEADY = {
    "inlet": {"normal": [-1, 0, 0]},
    "outlet": {"normal": [-1, 0, 0]},
    "mesh_mm": 0.2,
    "fluid": "custom",
    "rho": 2.0,
    "mu": 3e-5,
    "inlet_speed_m_s": 0.75,
    "outlet_pressure_pa": 6,
    "mode": "steady",
}
TRANSIENT = {**STEADY, "mode": "transient", "time_step_s": 0.0001, "end_time_s": 0.02}


class CfdCaseTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.case = Path(root.name)

    def stored(self, filename):
        return (self.case / filename).read_text(encoding="utf-8")

    def fixture(self, instant):
        mesh = self.case / "constant" / "polyMesh"
        mesh.mkdir(parents=True)
        time = self.case / instant
        time.mkdir()
        prefix = "FoamFile { format ascii; class IOList; }\n"
        # Two tetrahedra sharing face 0. Insets on the two cells have areas 0.5 and 2.
        files = {
            mesh / "points": prefix + "5\n((0 0 0)(2 0 0)(0 1 0)(0 0 1)(0 0 -2))\n",
            mesh / "faces": prefix + "7(3(0 1 2)3(0 2 3)3(0 1 4)3(0 1 3)3(1 2 3)3(0 2 4)3(1 2 4))",
            mesh / "owner": prefix + "7(0 0 1 0 0 1 1)",
            mesh / "neighbour": prefix + "1(1)",
            mesh / "boundary": prefix + """4(
              inlet { type patch; startFace 1; nFaces 2; }
              outlet { type patch; startFace 3; nFaces 1; }
              walls { type patch; startFace 4; nFaces 3; }
              defaultFaces { type patch; startFace 7; nFaces 0; }
            )""",
            time / "U": "internalField nonuniform List<vector> 2((3 4 0)(0 0 -12));",
            time / "C": "internalField nonuniform List<vector> 2((0.5 0.25 0.25)(0.5 0.25 -0.5));",
            time / "p": ("internalField nonuniform List<scalar> 2(4 10);"
                         "boundaryField { inlet { type zeroGradient; } outlet { type fixedValue; value uniform 3; } }"),
            time / "phi": ("boundaryField { inlet { type calculated; value nonuniform List<scalar> 2(-0.1 -0.2); }"
                           "outlet { type calculated; value uniform 0.297; } }"),
        }
        for path, text in files.items():
            path.write_text(text, encoding="utf-8")

    def test_prepare_both_modes_with_inward_velocity_and_kinematic_pressure(self):
        (self.case / "domain.step").write_text("geometry", encoding="utf-8")
        cfd_case.prepare(self.case, STEADY)
        self.assertEqual(self.stored("domain.step"), "geometry")
        self.assertIn("inlet  { type fixedValue; value uniform (0.75 0 0); }", self.stored("0/U"))
        self.assertIn("outlet { type fixedValue; value uniform 3; }", self.stored("0/p"))
        self.assertIn("nu [0 2 -1 0 0 0 0] 1.5e-05;", self.stored("constant/physicalProperties"))
        self.assertIn("default steadyState;", self.stored("system/fvSchemes"))
        self.assertIn("SIMPLE", self.stored("system/fvSolution"))
        cfd_case.prepare(self.case, TRANSIENT)
        self.assertIn("default Euler;", self.stored("system/fvSchemes"))
        self.assertIn("PIMPLE", self.stored("system/fvSolution"))
        self.assertIn("maxDeltaT 0.0001;", self.stored("system/controlDict"))
        self.assertIn("writeInterval 0.02;", self.stored("system/controlDict"))

    def test_flow_inlet_speed_follows_meshed_inlet_area(self):
        # The fixture inlet meshes to 2.5 m²; a round CAD face of 2.6 m² would let 4 % less flow in.
        self.fixture("5")
        setup = {**STEADY, "inlet": {"normal": [-1, 0, 0], "area_mm2": 2.6e6}}
        cfd_case.prepare(self.case, setup)
        self.assertIsNone(cfd_case.match_inlet_flow(self.case, setup))
        flow = {**setup, "inlet_kind": "flow"}
        self.assertAlmostEqual(cfd_case.match_inlet_flow(self.case, flow), 2.5e6)
        self.assertIn("inlet  { type fixedValue; value uniform (0.78 0 0); }", self.stored("0/U"))

    def test_only_external_flow_has_a_body(self):
        # A serpentine's rib walls sit inside its bounding box but are channel walls, not a body.
        self.assertFalse(cfd_case.external_flow({**STEADY, "has_body": True}))
        for key in ("slip_faces", "freestream_faces", "moving_ground_faces"):
            self.assertTrue(cfd_case.external_flow({**STEADY, key: [{"ref": "a"}]}))
        self.assertFalse(cfd_case.external_flow({**STEADY, "slip_faces": []}))

    def test_solver_settings_follow_mesh_non_orthogonality(self):
        cfd_case.prepare(self.case, STEADY)
        steady = self.stored("system/fvSolution")
        self.assertIn("consistent yes;", steady)
        self.assertIn("fields    { p 1; }", steady)
        cfd_case.prepare(self.case, TRANSIENT)
        self.assertIn("nOuterCorrectors 1;", self.stored("system/fvSolution"))
        self.assertIn("nNonOrthogonalCorrectors 2;", self.stored("system/fvSolution"))
        self.assertEqual([cfd_case.non_orthogonal_correctors(a) for a in (1.03, 20, 31, 62, 75)], [0, 0, 2, 2, 2])
        # Hex runs of the previous profile used the same settings; 62° tetrahedra with one corrector did not.
        same = cfd_case.same_solver_settings
        self.assertTrue(same({"profile": cfd_case.SOLVER_PROFILE}))
        self.assertTrue(same({"profile": "piso-simplec-v1", "max_non_orthogonality_deg": 11.3, "non_orthogonal_correctors": 0}))
        self.assertFalse(same({"profile": "piso-simplec-v1", "max_non_orthogonality_deg": 62.3, "non_orthogonal_correctors": 1}))
        self.assertFalse(same({"profile": "piso-simplec-v1"}))
        self.assertFalse(same(None))
        log = "    Mesh non-orthogonality Max: 11.3936762384 average: 1.24420932421\n"
        self.assertEqual(cfd_case.set_non_orthogonal_correctors(self.case, log), (11.3936762384, 0))
        self.assertIn("nNonOrthogonalCorrectors 0;", self.stored("system/fvSolution"))
        self.assertIsNone(cfd_case.set_non_orthogonal_correctors(self.case, "Mesh OK."))

    def test_k_omega_sst_case_follows_the_inlet_and_falls_back_to_laminar(self):
        # 1 x 0.5 mm inlet: hydraulic diameter 2/3 mm, mixing length 0.07 of it.
        turbulent = {**STEADY, "flow_model": "kOmegaSST", "inlet_speed_m_s": 10,
                     "inlet": {"normal": [-1, 0, 0], "area_mm2": 0.5, "perimeter_mm": 3}}
        k, omega, length = cfd_case.turbulence_inlet(turbulent)
        self.assertAlmostEqual(k, 1.5 * 0.5 ** 2)
        self.assertAlmostEqual(length, 0.07 * (2 / 3) / 1000)
        self.assertAlmostEqual(omega, k ** 0.5 / (0.09 ** 0.25 * length))
        cfd_case.prepare(self.case, turbulent)
        self.assertIn("model kOmegaSST;", self.stored("constant/momentumTransport"))
        self.assertIn("turbulentIntensityKineticEnergyInlet; intensity 0.05;", self.stored("0/k"))
        self.assertIn("turbulentMixingLengthFrequencyInlet", self.stored("0/omega"))
        self.assertIn("omegaWallFunction", self.stored("0/omega"))
        self.assertIn("nutUSpaldingWallFunction", self.stored("0/nut"))
        schemes = self.stored("system/fvSchemes")
        self.assertIn("div(phi,omega) bounded Gauss upwind;", schemes)
        self.assertIn("wallDist { method meshWave; }", schemes)
        solution = self.stored("system/fvSolution")
        for text in ('"(U|k|omega)"', '"(U|k|omega)Final"', '"(k|omega)" 1e-6;', '"(k|omega)" 0.7;'):
            self.assertIn(text, solution)
        cfd_case.prepare(self.case, {**turbulent, "mode": "transient", "time_step_s": 1e-4, "end_time_s": 0.01})
        self.assertIn("div(phi,k) Gauss upwind;", self.stored("system/fvSchemes"))
        self.assertIn('"(U|k|omega)Final"', self.stored("system/fvSolution"))
        cfd_case.prepare(self.case, STEADY)
        self.assertIn("simulationType laminar;", self.stored("constant/momentumTransport"))
        self.assertFalse((self.case / "0" / "k").exists())
        self.assertNotIn("wallDist", self.stored("system/fvSchemes"))
        with self.assertRaisesRegex(ValueError, "수력직경"):
            cfd_case.turbulence_inlet({**turbulent, "inlet": {"normal": [-1, 0, 0]}})
        log = self.case / "log.foamRun"
        log.write_text("Time = 1\nsmoothSolver:  Solving for Ux, Initial residual = 0.5, Final residual = 1e-3\n"
                       "smoothSolver:  Solving for omega, Initial residual = 0.02, Final residual = 1e-4\n"
                       "smoothSolver:  Solving for k, Initial residual = 0.3, Final residual = 1e-4\n", encoding="utf-8")
        row = cfd_case.residual_progress(log)["residuals"][0]
        self.assertEqual((row["k"], row["omega"]), (0.3, 0.02))

    def test_snappy_dictionaries_and_mesh_report(self):
        (self.case / "domain.stl").write_text("solid inlet\nendsolid inlet\n", encoding="ascii")
        cfd_case.prepare(self.case, STEADY)
        mesh = {"bounds_mm": [0, 2, 2, 27, 5, 3], "inside_mm": [15, 2.6, 2.3]}
        cfd_case.write_snappy(self.case, {**STEADY, "boundary_layers": 4}, mesh)
        block = self.stored("system/blockMeshDict")
        # 0.2 mm background cells with one cell of margin: 27.4 × 3.4 × 1.4 mm.
        self.assertIn("(137 17 7)", block)
        self.assertIn("(-0.0002 0.0018 0.0018)", block)
        snappy = self.stored("system/snappyHexMeshDict")
        self.assertIn("insidePoint (0.015 0.0026 0.0023);", snappy)
        self.assertIn("walls { nSurfaceLayers 4; }", snappy)
        self.assertIn("addLayers true;", snappy)
        self.assertTrue((self.case / "constant" / "geometry" / "domain.stl").is_file())
        self.assertIn("relativeSizes true;", snappy)
        self.assertIn("finalLayerThickness 0.3;", snappy)
        # A set total thickness: 0.1 mm over 4 layers growing 1.2× (first 0.1 / 5.3680 mm).
        cfd_case.write_snappy(self.case, {**STEADY, "boundary_layers": 4, "layer_thickness_mm": 0.1}, mesh)
        snappy = self.stored("system/snappyHexMeshDict")
        self.assertIn("relativeSizes false;", snappy)
        self.assertIn("thickness 0.0001;", snappy)
        self.assertNotIn("finalLayerThickness", snappy)
        import flow_setup
        self.assertAlmostEqual(flow_setup.first_layer_mm({"boundary_layers": 4, "layer_thickness_mm": 0.1, "mesh_mm": 0.2}),
                               0.1 * 0.2 / (1.2 ** 4 - 1))
        self.assertAlmostEqual(flow_setup.first_layer_mm({"boundary_layers": 3, "mesh_mm": 0.2}), 0.3 * 0.2 / 1.44)
        self.assertIsNone(flow_setup.first_layer_mm({"boundary_layers": 0, "mesh_mm": 0.2}))
        cfd_case.write_snappy(self.case, {**STEADY, "boundary_layers": 0}, mesh)
        self.assertIn("addLayers false;", self.stored("system/snappyHexMeshDict"))
        log = ("patch faces    layers avg thickness[m]\nwalls 5500     3      1e-05\n"
               "patch faces    layers   overall thickness\n                        [m]       [%]\n"
               "walls 5500     1.78     6.18e-05  29.1\n")
        check = ("    cells:            16671\n    hexahedra:     14461\n    prisms:        0\n"
                 "    polyhedra:     2210\n    Mesh non-orthogonality Max: 25.7524 average: 6.8\n")
        report = cfd_case.snappy_report(log, check)
        self.assertEqual(report["cells"], 16671)
        self.assertEqual(report["cell_types"], {"hexahedra": 14461, "prisms": 0, "polyhedra": 2210})
        self.assertEqual(report["max_non_orthogonality_deg"], 25.7524)
        self.assertEqual(report["layers"], {"average": 1.78, "thickness_m": 6.18e-05, "thickness_percent": 29.1})

    def test_snappy_refines_only_curved_walls_and_reports_minimum_layers(self):
        cfd_case.prepare(self.case, STEADY)
        (self.case / "constant" / "polyMesh").mkdir()
        mesh = {"bounds_mm": [0, 2, 2, 27, 5, 3], "inside_mm": [15, 2.6, 2.3],
                "wall_regions": {"walls": {"kind": "planar"},
                                 "walls_curve_1": {"kind": "curved", "surface_type": "Cylinder"}}}
        cfd_case.write_snappy(self.case, {**STEADY, "curvature_refinement": 2}, mesh)
        dictionary = self.stored("system/snappyHexMeshDict")
        self.assertIn("walls { level (0 0);", dictionary)
        self.assertIn("inlet { level (0 0);", dictionary)
        self.assertIn("walls_curve_1 { level (2 2);", dictionary)
        self.assertIn("writeFlags (layerFields);", dictionary)
        # A face picked for refinement goes one level finer than the rest.
        mesh["wall_regions"]["walls_curve_1"]["refined"] = True
        cfd_case.write_snappy(self.case, {**STEADY, "curvature_refinement": 2}, mesh)
        self.assertIn("walls_curve_1 { level (3 3);", self.stored("system/snappyHexMeshDict"))
        self.assertIn("walls { level (0 0);", self.stored("system/snappyHexMeshDict"))
        cfd_case.foam_file(self.case, "constant/polyMesh", "boundary", "polyBoundaryMesh", """2
(
    walls { startFace 0; nFaces 2; }
    walls_curve_1 { startFace 2; nFaces 3; }
)""")
        cfd_case.foam_file(self.case, "0", "nSurfaceLayers", "volScalarField", """boundaryField
{
    walls { value uniform 3; }
    walls_curve_1 { value nonuniform List<scalar> 3 (0 2 1); }
}""")
        log = "overall thickness\nwalls 2 3 .0001 100\nwalls_curve_1 3 1 .00005 50\n"
        planar, curved = cfd_case.snappy_layer_regions(self.case, log, mesh["wall_regions"], 3)
        self.assertEqual((planar["minimum"], curved["minimum"], curved["average"]), (3, 0, 1))
        self.assertEqual(curved["faces"], 3)

    def test_mesh_verdict_weighs_layers_by_area_and_compares_the_family(self):
        cfd_case.prepare(self.case, STEADY)
        mesh = self.case / "constant" / "polyMesh"
        mesh.mkdir()
        # Two walls of a body along x: a 3 m2 face with 4 layers and a 1 m2 face with 1 layer.
        cfd_case.foam_file(self.case, "constant/polyMesh", "points", "vectorField", """8
(
(0 0 0)
(3 0 0)
(3 0 1)
(0 0 1)
(9 9 9)
(3 0 0)
(4 0 0)
(4 0 1)
)""")
        cfd_case.foam_file(self.case, "constant/polyMesh", "faces", "faceList", """3
(
3(0 1 4)

4
(
0
1
2
3
)

4(5 6 7 2)
)""")  # OpenFOAM writes a face with many points over several lines.
        cfd_case.foam_file(self.case, "constant/polyMesh", "boundary", "polyBoundaryMesh", """2
(
    walls_body { startFace 1; nFaces 1; }
    walls_curve_1 { startFace 2; nFaces 1; }
)""")
        cfd_case.foam_file(self.case, "0", "nSurfaceLayers", "volScalarField", """boundaryField
{
    walls_body { value uniform 4; }
    walls_curve_1 { value nonuniform List<scalar> 1 (1); }
}""")
        regions = {"walls_body": {"interior": True}, "walls_curve_1": {"interior": True}}
        setup = {"inlet": {"normal": [-1, 0, 0]}, "freestream_faces": [{"normal": [0, 1, 0]}]}
        coverage = cfd_case.layer_coverage(self.case, regions, 5, setup)
        self.assertAlmostEqual(coverage["area_m2"], 4)
        self.assertAlmostEqual(coverage["enough_percent"], 75)
        self.assertAlmostEqual(coverage["average"], 3.25)
        self.assertEqual([region["name"] for region in coverage["regions"]], ["walls_curve_1"])
        self.assertEqual(coverage["regions"][0]["point_mm"], [3500, 0, 500])
        rows = cfd_case.mesh_verdict({"cells": 2000, "coverage": coverage}, [
            {"cells": 1000, "average": 3.0}, {"cells": 2000, "average": 3.25}])
        verdict = {row["label"]: row["passed"] for row in rows}
        self.assertTrue(verdict["1층 이상 면적 · 전체"])
        self.assertFalse(verdict["3층 이상 면적 · 전체"])
        self.assertFalse(verdict["메쉬 간격 비 · 2개 비교"])  # 2x the cells is only 1.26 in spacing.
        self.assertTrue(verdict["평균 층 수 차이 · 2개 비교"])
        self.assertIsNone(cfd_case.layer_coverage(self.case, regions, 5, {"inlet": {"normal": [-1, 0, 0]}}))

    def test_smooth_regions_split_at_sharp_edges(self):
        import mesh_preview
        # A unit cube's six faces as quads (two triangles on the top): 6 regions, the top one shared.
        points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)]
        faces = [(0, 3, 2, 1), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7), (4, 5, 6), (4, 6, 7)]
        regions = mesh_preview.smooth_regions(faces, points)
        self.assertEqual(len(set(regions)), 6)
        self.assertEqual(regions[5], regions[6])

    def test_polymesh_preview_matches_the_gmsh_preview_format(self):
        import mesh_preview
        self.fixture("5")
        mesh = self.case / "constant" / "polyMesh"
        surface = mesh_preview.preview_polymesh(mesh)
        self.assertEqual(surface["patch_counts"], {"inlet": 2, "outlet": 1, "walls": 3})
        self.assertEqual(surface["cell_counts"], {"tetrahedra": 2})
        # Every shown boundary face carries a region number for picking and hiding.
        self.assertEqual({name: len(regions) for name, regions in surface["patch_regions"].items()},
                         {"inlet": 2, "outlet": 1, "walls": 3})
        section = mesh_preview.preview_polymesh(mesh, "z", 0.5)
        self.assertGreater(section["section_cells"], 0)
        self.assertEqual(sum(map(len, section["patches"].values())), 0)
        # Clip: the boundary faces wholly below the cut come with the section
        # (a cut at the top keeps them all; at the bottom, none).
        self.assertFalse(any(mesh_preview.preview_polymesh(mesh, "z", 0, clip=True)["patches"].values()))
        clipped = mesh_preview.preview_polymesh(mesh, "z", 1, clip=True)
        below = [face for faces in clipped["patches"].values() for face in faces]
        self.assertTrue(below)
        self.assertTrue(all(clipped["points_mm"][node][2] <= clipped["section_position_mm"] + 1e-9
                            for face in below for node in face))
        with self.assertRaisesRegex(ValueError, "단면 축"):
            mesh_preview.preview_polymesh(mesh, "w")

    def test_drag_stability_tells_settled_oscillating_and_drifting_runs_apart(self):
        wave = [0.354 + 0.007 * math.sin(i / 5) for i in range(600)]
        self.assertEqual(cfd_case.drag_stability(wave)["cd_state"], "oscillating")
        self.assertAlmostEqual(cfd_case.drag_stability(wave)["cd_band_percent"], 3.95, delta=0.1)
        self.assertEqual(cfd_case.drag_stability([0.3 + i / 10000 for i in range(600)])["cd_state"], "drifting")
        self.assertEqual(cfd_case.drag_stability([1.0048] * 300)["cd_state"], "settled")
        self.assertEqual(cfd_case.drag_stability([1.0048] * 150)["cd_state"], "short")

    def test_automatic_colour_range_ignores_only_far_peaks(self):
        import flow_contours

        # 2,000 cells up to 30 m/s with one 97 m/s cell: the peak would paint the rest in one colour.
        values = [30 * i / 1999 for i in range(2000)]
        low, high = flow_contours.without_peaks(flow_contours.core_range([*values, 97.0], 0.0, 97.0), 0.0, 97.0)
        self.assertEqual(low, 0.0)
        self.assertTrue(29 < high <= 30)
        self.assertEqual(flow_contours.without_peaks(flow_contours.core_range(values, 0.0, 30.0), 0.0, 30.0), (0.0, 30.0))

    def test_contour_quantities_beyond_pressure_and_speed(self):
        import flow_contours
        self.fixture("5")
        time = self.case / "5"
        self.assertEqual(flow_contours.available_fields(time),
                         ["total_pressure", "speed", "dynamic_pressure", "ux", "uy", "uz", "pressure"])
        mesh = flow_contours.load(self.case, "5", 2.0, 2)
        # Dynamic pressure ½ρ|U|²: (25) and (144) with ρ = 2.
        self.assertEqual(flow_contours.field_data(mesh, "dynamic_pressure")[0], [25.0, 144.0])
        # Total pressure p·ρ + ½ρ|U|²: (4·2 + 25) and (10·2 + 144) with ρ = 2.
        self.assertEqual(flow_contours.field_data(mesh, "total_pressure")[0], [33.0, 164.0])
        self.assertEqual(flow_contours.field_data(mesh, "uz")[0], [0.0, -12.0])
        self.assertEqual(flow_contours.preview(mesh, "ux")["unit"], "m/s")
        with self.assertRaisesRegex(ValueError, "저장되어 있지 않습니다"):
            flow_contours.field_data(mesh, "vorticity")
        (time / "vorticity").write_text("internalField nonuniform List<vector> 2((0 3 4)(0 0 2));", encoding="utf-8")
        (time / "wallShearStress").write_text("internalField uniform (0 0 0);", encoding="utf-8")
        self.assertIn("vorticity", flow_contours.available_fields(time))
        # The binary surface (what the window plays back) shows the same polygons and values as the JSON one.
        for name in ("speed", "pressure"):
            plain, packed = flow_contours.preview(mesh, name), []
            with patch.object(flow_contours, "pack_binary_payload", lambda meta, arrays: packed.extend([meta, *arrays])):
                flow_contours.surface_binary(mesh, name)
            meta, points, offsets, indices, values = packed
            self.assertEqual(meta["count"], plain["count"])
            self.assertEqual([indices[a:b].tolist() for a, b in zip(offsets, offsets[1:])], plain["polygons"])
            np.testing.assert_allclose(points, plain["points_mm"], rtol=1e-6)
            np.testing.assert_allclose(values, plain["values"], rtol=1e-6)
        surface = flow_contours.preview(mesh, "vorticity")
        self.assertEqual((surface["minimum"], surface["maximum"], surface["unit"]), (2.0, 5.0, "1/s"))
        self.assertFalse(surface["clipped"])  # Too few cells for a percentile scale.
        with self.assertRaisesRegex(ValueError, "표면 보기"):
            flow_contours.preview(mesh, "wall_shear", "x")
        sec = flow_contours.preview(mesh, "speed", "x", 0.5, vector_density="medium")
        self.assertIn("vectors", sec)
        self.assertGreater(sec["vectors"]["count"], 0)
        self.assertEqual(len(sec["vectors"]["origins_mm"]), sec["vectors"]["count"])
        self.assertEqual(len(sec["vectors"]["velocities_m_s"]), sec["vectors"]["count"])
        self.assertNotIn("vectors", flow_contours.preview(mesh, "speed", None, 0.5, vector_density="medium"))

    def test_transient_history_reads_every_step_across_restarts(self):
        self.assertIsNone(cfd_case.transient_history(self.case, 2))
        post = self.case / "postProcessing"

        def write(name, start, filename, text):
            folder = post / name / start
            folder.mkdir(parents=True, exist_ok=True)
            (folder / filename).write_text(text, encoding="utf-8")

        # A restart at 0.002 s with the inlet flow changed; the overlapping 0.002 s row is the later one.
        write("flowformInletPressure", "0", "surfaceFieldValue.dat", "# Time areaAverage(p)\n0.001\t5\n0.002\t6\n")
        write("flowformInletPressure", "0.002", "surfaceFieldValue.dat", "0.002\t7\n0.003\t8\n")
        write("flowformOutletPressure", "0", "surfaceFieldValue.dat", "0.001 1\n0.002 1\n0.003 1\n")
        write(cfd_case.FLOW_MONITOR, "0", "surfaceFieldValue.dat", "0.001 -1e-6\n0.002 -1e-6\n")
        write(cfd_case.FLOW_MONITOR, "0.002", "surfaceFieldValue.dat", "0.002 -2e-6\n0.003 -2e-6\n")
        header = "# Probe 0 (0.0025 0 0.001)\n# Probe 1 (0.004 0 0.001)\n#  Probe 0 1\n#  Time\n"
        write(cfd_case.PROBES, "0", "p", header + "0.001 1 2\n0.002 3 4\n")
        write(cfd_case.PROBES, "0", "U", header + "0.001 (1 2 3) (4 5 6)\n0.002 (1 2 3) (4 5 6)\n")
        # A point in a solid reads as a huge value; the restart reused the folder name.
        write(cfd_case.PROBES, "0.002", "U", header + "0.003 (7 8 9) (1e+300 1e+300 1e+300)\n")
        write(cfd_case.PROBES, "0.002", "p_0.002", header + "0.003 5 1e+300\n")
        history = cfd_case.transient_history(self.case, 2)
        self.assertEqual(history["time"], [0.001, 0.002, 0.003])
        self.assertEqual(history["pressure_drop_pa"], [8, 12, 14])
        self.assertEqual([round(v, 9) for v in history["ml_min"]], [60, 120, 120])
        self.assertEqual([probe["point_mm"] for probe in history["probes"]], [[2.5, 0, 1], [4, 0, 1]])
        first, second = history["probes"]
        self.assertEqual(first["p_pa"], [2, 6, 10])
        self.assertEqual(first["uy"], [2, 2, 8])
        self.assertEqual(second["uz"][:2], [6, 6])
        self.assertTrue(math.isnan(second["uz"][2]) and math.isnan(second["p_pa"][2]))

    def test_step_responses_recover_applied_change_and_measure_overshoot(self):
        schedule = [{"time_s": 0, "ml_min": 1}, {"time_s": 0.1, "ml_min": 2}]
        intervals = [{"end_time_s": 0.1, "ml_min": 1},
                     {"end_time_s": 0.6, "ml_min": 2},
                     {"end_time_s": 0.9, "ml_min": 3}]
        changes = cfd_case.inlet_changes(schedule, intervals)
        self.assertEqual(changes, [(0.1, 2), (0.6, 3)])
        times = [0.05, 0.1, 0.15, 0.2, 0.3, 0.56, 0.6, 0.7, 0.9]
        responses = cfd_case.step_responses(times, [10, 10, 25, 19, 20, 20, 20, 16, 15], changes)
        first, second = responses
        self.assertEqual(first["status"], "settled")
        self.assertEqual(first["before_pa"], 10)
        self.assertEqual(first["tail_pa"], 20)
        self.assertEqual(first["peak_pa"], 25)
        self.assertAlmostEqual(first["settling_s"], 0.2)
        self.assertEqual(first["overshoot_percent"], 50)
        self.assertEqual(second["status"], "unconfirmed")
        self.assertIsNone(second["settling_s"])
        self.assertEqual(second["overshoot_percent"], 0)

    def test_oscillation_frequency_amplitude_and_steady_signals(self):
        # Adaptive steps: uneven spacing around 0.2 ms; 15 Hz after a decaying start.
        times, t = [], 0.0
        while t <= 1.0:
            times.append(t)
            t += 0.0002 * (1 + 0.3 * math.sin(40 * t))
        signal = [7.3 + 0.05 * math.sin(2 * math.pi * 15 * t) + 2 * math.exp(-t / 0.05) for t in times]
        settled = cfd_case.oscillation(times, signal, start=0.4)
        self.assertAlmostEqual(settled["frequency_hz"], 15, delta=0.15)
        self.assertAlmostEqual(settled["amplitude"], 0.05, delta=0.002)
        self.assertAlmostEqual(settled["mean"], 7.3, delta=0.002)
        self.assertAlmostEqual(settled["cycles"], 9, delta=0.2)
        self.assertGreaterEqual(settled["start_s"], 0.4)
        # A steady or slowly settling signal has no period.
        self.assertIsNone(cfd_case.oscillation(times, [7.3] * len(times))["frequency_hz"])
        drift = cfd_case.oscillation(times, [7.3 + math.exp(-t / 0.3) for t in times], start=0.2)
        self.assertIsNone(drift["frequency_hz"])
        # Under two cycles in the window: no period either.
        self.assertIsNone(cfd_case.oscillation(times, signal, start=0.9)["frequency_hz"])
        self.assertIsNone(cfd_case.oscillation(times, signal, start=2))
        # Missing values (points in a solid) are skipped.
        self.assertIsNone(cfd_case.oscillation(times, [math.nan] * len(times)))

    def test_steady_pressure_drop_is_monitored_and_its_spread_reported(self):
        cfd_case.prepare(self.case, STEADY)
        functions = self.stored("system/functions")
        self.assertIn("flowformInletPressure", functions)
        self.assertIn("patch outlet;", functions)
        self.assertNotIn(cfd_case.FLOW_MONITOR, functions)
        cfd_case.prepare(self.case, TRANSIENT)
        # Transient runs log every step too, with the inlet flow; probes only when points are given.
        functions = self.stored("system/functions")
        self.assertIn("flowformInletPressure", functions)
        self.assertIn(cfd_case.FLOW_MONITOR, functions)
        self.assertNotIn(cfd_case.PROBES, functions)
        cfd_case.prepare(self.case, {**TRANSIENT, "probe_points_mm": [[2.5, 0, 1], [-1, 0.5, 0]]})
        self.assertIn("probeLocations ((0.0025 0 0.001) (-0.001 0.0005 0));", self.stored("system/functions"))
        cfd_case.prepare(self.case, {**STEADY, "probe_points_mm": [[2.5, 0, 1]]})
        self.assertNotIn(cfd_case.PROBES, self.stored("system/functions"))
        for name, values in (("flowformInletPressure", [12, 11, 10.5, *[10.001] * 97, 10.002]),
                             ("flowformOutletPressure", [0] * 101)):
            folder = self.case / "postProcessing" / name / "0"
            folder.mkdir(parents=True)
            rows = "".join(f"{step}\t{value}\n" for step, value in enumerate(values, 1))
            (folder / "surfaceFieldValue.dat").write_text("# Time areaAverage(p)\n" + rows, encoding="utf-8")
        history = cfd_case.pressure_drop_history(self.case, 2)
        self.assertEqual((len(history), history[1], history[101]), (101, 24, 20.004))
        band, settled = cfd_case.pressure_drop_stability(history)
        # The last 100 iterations start at step 2.
        self.assertAlmostEqual(band, 100 * (22 - 20.002) / 20.004)
        self.assertEqual(settled, 4)
        self.assertEqual(cfd_case.pressure_drop_stability({}), (None, None))

    def test_early_stop_and_effective_iterations(self):
        import json
        dp_hist = {i: 1000.0 + (0.01 if i < 60 else 0.0) for i in range(1, 160)}
        settled_res = [{"p": 3e-5, "Ux": 1e-7, "Uy": 1e-7, "Uz": 1e-7} for _ in range(20)]
        self.assertIsNone(cfd_case.should_early_stop(settled_res[:-1], dp_hist))
        self.assertIsNone(cfd_case.should_early_stop(settled_res, {i: 1000.0 for i in range(1, 120)}))
        self.assertIsNone(cfd_case.should_early_stop([*settled_res[:-1], {"p": 2e-4, "Ux": 1e-7}], dp_hist))
        self.assertIsNone(cfd_case.should_early_stop([{"p": 0}] * 20, dp_hist))
        self.assertIsNone(cfd_case.should_early_stop(settled_res, dp_hist, "kOmegaSST"))
        self.assertIsNone(cfd_case.should_early_stop(settled_res, {**dp_hist, 159: float("nan")}))
        long_run = {i: 100 if i <= 1100 else 101 for i in range(1, 1201)}
        self.assertEqual(cfd_case.should_early_stop(settled_res, long_run)["band_percent"],
                         cfd_case.pressure_drop_stability(long_run)[0])
        hit = cfd_case.should_early_stop(settled_res, dp_hist)
        self.assertEqual(hit["iteration"], 159)
        self.assertLessEqual(hit["band_percent"], cfd_case.EARLY_STOP_DP_BAND_PERCENT)

        self.assertEqual(cfd_case.effective_steady_iterations(120, True), 120)
        self.assertEqual(cfd_case.effective_steady_iterations(2000, False, 0.0001, 57), 157)
        self.assertIsNone(cfd_case.effective_steady_iterations(2000, False, 1.5, 1990))
        self.assertEqual(cfd_case.effective_steady_iterations(2000, True), 2000)

        self.fixture("161")
        (self.case / "log.foamRun").write_text("Time = 161")
        cfd_case.write_json(self.case / "early_converged.json", {"iteration": 160, "residuals": settled_res})
        for name, values in (("flowformInletPressure", [500.0] * 160), ("flowformOutletPressure", [0.0] * 160)):
            folder = self.case / "postProcessing" / name / "0"
            folder.mkdir(parents=True)
            (folder / "surfaceFieldValue.dat").write_text(
                "# Time areaAverage(p)\n" + "".join(f"{i}\t{v}\n" for i, v in enumerate(values, 1)),
                encoding="utf-8",
            )
        summary, _ = cfd_case.analyse(self.case, STEADY)
        self.assertTrue(summary["steady_early_converged"])
        self.assertEqual(summary["early_stop_iteration"], 160)
        cfd_case.write_json(self.case / "early_converged.json", {"iteration": 160})
        self.assertFalse(cfd_case.analyse(self.case, STEADY)[0]["steady_converged"])

    def test_gdl_slab_couples_to_the_channel_opening_plane(self):
        # Channel opening on z = 3 mm facing +z; openings span x 0..30, y 4..6.
        face = {"normal": [0, 0, 1], "center_mm": [15, 5, 3], "bounds_mm": [0, 4, 3, 30, 6, 3],
                "plane_bounds_mm": [0, 2, 3, 30, 8, 3]}
        gdl = {"ref": "top", "face": face, "thickness_mm": 0.2, "permeability_in_plane_m2": 1e-11,
               "permeability_through_m2": 5e-12, "layers": 8}
        cfd_case.prepare(self.case, {**STEADY, "gdl": gdl})
        block = self.stored("system/gdl/blockMeshDict")
        self.assertIn("(0 2 3)", block)
        self.assertIn("(30 8 3.2)", block)
        # 0.2 mm cells in plane (30 × 6 mm), 8 graded layers thinnest at the channel.
        self.assertIn("gdl (150 30 8) simpleGrading (1 1 10)", block)
        self.assertIn("gdlCouple { type wall; faces ( (0 3 2 1) ); }", block)
        self.assertIn("gdlCatalyst { type wall; faces ( (4 5 6 7) ); }", block)
        self.assertIn("gdlSides  { type wall; faces ( (0 1 5 4) (3 7 6 2) (0 4 7 3) (1 2 6 5) ); }", block)
        self.assertIn("box (-1000 -1000 0.002999999) (1000 1000 0.003000001)", self.stored("system/topoSetDict"))
        models = self.stored("constant/fvModels")
        self.assertIn("d (100000000000 100000000000 200000000000);", models)
        self.assertIn("e1 (1 0 0); e2 (0 1 0);", models)
        for name in ("U", "p"):
            self.assertIn('#includeEtc "caseDicts/setConstraintTypes"', self.stored(f"0/{name}"))
            self.assertIn('"(channelCouple|gdlCatalyst|gdlCouple|gdlSides)"', self.stored(f"0/{name}"))
        # A GDL below a channel opening facing -y: slab on the low side, coupled on its top.
        side = {**gdl, "face": {**face, "normal": [0, -1, 0], "center_mm": [15, 1, 2],
                                "plane_bounds_mm": [0, 1, 0, 30, 1, 4]}}
        cfd_case.prepare(self.case, {**STEADY, "gdl": side})
        block = self.stored("system/gdl/blockMeshDict")
        self.assertIn("(0 0.8 0)", block)
        self.assertIn("simpleGrading (1 1 0.1)", block)
        self.assertIn("gdlCouple { type wall; faces ( (4 5 6 7) ); }", block)
        self.assertIn("e1 (0 0 1); e2 (1 0 0);", self.stored("constant/fvModels"))
        with self.assertRaisesRegex(ValueError, "축"):
            cfd_case.prepare(self.case, {**STEADY, "gdl": {**gdl, "face": {**face, "normal": [0, 0.6, 0.8]}}})
        cfd_case.prepare(self.case, STEADY)
        self.assertFalse((self.case / "constant" / "fvModels").exists())

    def test_gdl_patches_are_accepted_and_the_channel_outflow_is_summed(self):
        boundary = self.case / "boundary"
        prefix = "FoamFile { format ascii; class IOList; }\n"
        boundary.write_text(prefix + """5(
          inlet { type patch; startFace 1; nFaces 1; } outlet { type patch; startFace 2; nFaces 1; }
          walls { type wall; startFace 3; nFaces 1; } channelCouple { type wall; startFace 4; nFaces 1; }
          nonConformalCyclic_on_channelCouple { type nonConformalCyclic; startFace 5; nFaces 0; }
        )""", encoding="utf-8")
        self.assertIn("channelCouple", cfd_case.boundary_patches(boundary))
        boundary.write_text(boundary.read_text().replace("channelCouple {", "stray {"), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "할당되지 않은"):
            cfd_case.boundary_patches(boundary)
        time = self.case / "5"
        time.mkdir()
        (time / "phi").write_text("boundaryField { nonConformalCyclic_on_channelCouple { type nonConformalCyclic; "
                                  "value nonuniform List<scalar> 3(2e-9 -1e-9 3e-9); } }", encoding="utf-8")
        self.assertAlmostEqual(cfd_case.gdl_flux(self.case, time), 5e-9)

    def test_transient_diagnostics_keep_last_final_solve_and_skip_unfinished_steps(self):
        log = self.case / "log.foamRun"
        bad_step = ("Courant Number mean: 0.1 max: 0.8\nTime = {time}s\n"
                    "smoothSolver: Solving for Ux, Initial residual = 0.3, Final residual = 1e-12\n"
                    "GAMG: Solving for p, Initial residual = 0.7, Final residual = 1e-3\n"
                    "GAMG: Solving for p, Initial residual = 0.1, Final residual = 2e-8\n")
        log.write_text(bad_step.format(time=0.001) + "End\n" + bad_step.format(time=0.0015), encoding="utf-8")
        data = cfd_case.residual_progress(log, transient=True)
        self.assertEqual(data["residuals"][0]["p"], 0.7)
        diagnostics = data["diagnostics"]
        self.assertEqual(diagnostics["checked_steps"], 1)
        self.assertIsNone(diagnostics["first_repeated"])
        current = diagnostics["current"]
        self.assertAlmostEqual(current["delta_t"], 0.0005)
        self.assertEqual(current["max_courant"], 0.8)
        self.assertEqual(current["final"]["p"], 2e-8)
        with log.open("a") as source:
            source.write("End\nCourant Number mean: 0 max: inf\nTime = 0.002s\n"
                         "GAMG: Solving for p, Initial residual = nan, Final residual = nan\n")
        diagnostics = cfd_case.residual_progress(log, transient=True)["diagnostics"]
        self.assertEqual(diagnostics["above_target"], 2)
        self.assertEqual(diagnostics["first_repeated"], {"step": 1, "time": 0.001})
        self.assertEqual(diagnostics["first_nonfinite"], {"step": 3, "time": 0.002})
        self.assertIsNone(diagnostics["current"]["max_courant"])

    def test_analysis_uses_area_weights_and_retains_full_velocity_csv(self):
        self.fixture("200")
        (self.case / "log.foamRun").write_text("SIMPLE solution converged in 200 iterations")
        cfd_case.set_wall_type(self.case)
        self.assertIn("walls { type wall;", self.stored("constant/polyMesh/boundary"))
        summary, profile = cfd_case.analyse(self.case, STEADY)
        self.assertEqual(cfd_case.read_results(self.case), (summary, profile))
        self.assertEqual(summary["cells"], 2)
        self.assertEqual(summary["inlet_mesh_area_m2"], 2.5)
        self.assertAlmostEqual(summary["pressure_drop_pa"], 11.6)
        self.assertAlmostEqual(summary["flux_imbalance_percent"], 1)
        self.assertEqual(summary["max_speed_m_s"], 12)
        self.assertTrue(summary["steady_converged"])
        self.assertEqual(profile[0]["speed_m_s"], 5)
        self.assertEqual(profile[1]["pressure_pa"], 20)
        csv_rows = list(csv.DictReader(self.stored("analysis/profile.csv").splitlines()))
        self.assertEqual(len(csv_rows), 2)
        self.assertEqual(csv_rows[1]["uz_m_s"], "-12.0")

    def test_transient_requires_end_time_and_does_not_fabricate_missing_flux(self):
        self.fixture("0.01")
        with self.assertRaisesRegex(ValueError, "종료 시각"):
            cfd_case.analyse(self.case, TRANSIENT)
        (self.case / "0.01").rename(self.case / "0.02")
        (self.case / "0.02" / "phi").unlink()
        summary, _ = cfd_case.analyse(self.case, TRANSIENT)
        self.assertIsNone(summary["flux_imbalance_percent"])
        self.assertIsNone(summary["steady_converged"])

    def test_rejects_unassigned_faces_after_mesh_conversion(self):
        self.fixture("200")
        path = self.case / "constant/polyMesh/boundary"
        path.write_text(self.stored("constant/polyMesh/boundary").replace("nFaces 0", "nFaces 1"))
        with self.assertRaisesRegex(ValueError, "할당되지 않은"):
            cfd_case.set_wall_type(self.case)

    def test_quad_patches_are_used_by_pressure_analysis(self):
        self.fixture("200")
        path = self.case / "constant/polyMesh"
        prefix = "FoamFile { format ascii; class IOList; }\n"
        (path / "points").write_text(prefix + "4((0 0 0)(2 0 0)(2 1 0)(0 1 0))", encoding="utf-8")
        (path / "faces").write_text(prefix + "7(" + "4(0 1 2 3)" * 7 + ")", encoding="utf-8")
        summary, _ = cfd_case.analyse(self.case, STEADY)
        self.assertEqual(summary["inlet_mesh_area_m2"], 4)
        self.assertEqual(summary["outlet_mesh_area_m2"], 2)
        self.assertEqual(summary["pressure_drop_pa"], 8)

    def test_snappy_interior_surface_refinement_and_slip_walls(self):
        setup = {
            **STEADY,
            "mesh_method": "snappy-hex",
            "mesh_mm": 6.0,
            "curvature_refinement": 2,
            "surface_refinement_target": "interior",
            "boundary_layers": 3,
            "flow_model": "kOmegaSST",
            "inlet": {"normal": [-1.0, 0.0, 0.0], "area_mm2": 100.0, "perimeter_mm": 40.0},
            "slip_faces": [{"ref": "face-top", "center_mm": [0, 0, 50], "normal": [0, 0, 1], "area_mm2": 500}],
            "refinement_box": {"min_mm": [-10.0, -30.0, 0.0], "max_mm": [90.0, 30.0, 35.0], "level": 1},
        }
        mesh = {
            "bounds_mm": [-50, -50, 0, 100, 50, 50],
            "inside_mm": [0, 0, 25],
            "has_slip": True,
            "wall_regions": {
                "walls": {"kind": "planar", "interior": False},
                "walls_body": {"kind": "planar", "interior": True},
                "walls_curve_1": {"kind": "curved", "interior": True, "surface_type": "Cylinder"},
            },
        }
        cfd_case.prepare(self.case, setup)
        cfd_case.write_snappy(self.case, setup, mesh)
        u_text = (self.case / "0/U").read_text(encoding="utf-8")
        k_text = (self.case / "0/k").read_text(encoding="utf-8")
        nut_text = (self.case / "0/nut").read_text(encoding="utf-8")
        snappy = (self.case / "system/snappyHexMeshDict").read_text(encoding="utf-8")
        self.assertIn("slip   { type slip; }", u_text)
        self.assertIn("slip   { type zeroGradient; }", k_text)
        self.assertIn("slip   { type calculated; value uniform 0; }", nut_text)
        self.assertIn("slip { level (0 0); patchInfo { type patch; } }", snappy)
        self.assertIn("walls { level (0 0); patchInfo { type wall; } }", snappy)
        self.assertIn("walls_body { level (2 2); patchInfo { type wall; } }", snappy)
        self.assertIn("walls_curve_1 { level (2 2); patchInfo { type wall; } }", snappy)
        layers_block = snappy.split("addLayersControls", 1)[1]
        self.assertIn("walls_body { nSurfaceLayers 3; }", layers_block)
        self.assertNotIn("slip { nSurfaceLayers", layers_block)
        self.assertIn("refinementBox { type box; min (-0.01 -0.03 0); max (0.09 0.03 0.035); }", snappy)
        self.assertIn("refinementBox { mode inside; level 1; }", snappy)
        merge_walls = (self.case / "system/mergeWallsDict").read_text(encoding="utf-8")
        self.assertIn("name walls;", merge_walls)
        self.assertIn("name body;", merge_walls)
        self.assertIn("featureAngle 60;", snappy)
        self.assertNotIn("body.eMesh", snappy)
        # Creases of the body: cells one level finer than its surface, from a surface without the outer box.
        (self.case / "domain.stl").write_text(
            "solid walls\nfacet a\nendsolid walls\nsolid walls_body\nfacet b\nendsolid walls_body\n", encoding="ascii")
        cfd_case.write_snappy(self.case, {**setup, "body_edge_refinement": True}, mesh)
        snappy = (self.case / "system/snappyHexMeshDict").read_text(encoding="utf-8")
        self.assertIn('{ file "body.eMesh"; level 3; }', snappy)
        self.assertIn("    featureAngle 130;\n    mergeFaces no;", snappy)
        self.assertIn('surfaces ("domain.stl" "body.stl");', self.stored("system/surfaceFeaturesDict"))
        self.assertEqual((self.case / "constant/geometry/body.stl").read_text(encoding="ascii"),
                         "solid walls_body\nfacet b\nendsolid walls_body\n")

    def test_aerodynamics_reads_forces_and_computes_cd_cl(self):
        setup = {
            **STEADY,
            "rho": 1.2,
            "inlet_speed_m_s": 10.0,
            "has_body": True,
            "inlet": {"normal": [-1.0, 0.0, 0.0], "area_mm2": 100.0, "perimeter_mm": 40.0},
        }
        cfd_case.prepare(self.case, setup)
        self.assertIn("body   { type noSlip; }", (self.case / "0/U").read_text(encoding="utf-8"))
        self.assertIn("type forces;", (self.case / "system/functions").read_text(encoding="utf-8"))
        # Build a 1 m x 1 m x 1 m cube body patch (frontal area along +X = 1.0 m²)
        poly = self.case / "constant/polyMesh"
        poly.mkdir(parents=True, exist_ok=True)
        prefix = "FoamFile { format ascii; class IOList; }\n"
        (poly / "points").write_text(prefix + "8((0 0 0)(1 0 0)(1 1 0)(0 1 0)(0 0 1)(1 0 1)(1 1 1)(0 1 1))", encoding="utf-8")
        (poly / "faces").write_text(
            prefix + "2(4(0 3 7 4)4(1 5 6 2))", encoding="utf-8",
        )
        (poly / "owner").write_text(prefix + "2(0 0)", encoding="utf-8")
        (poly / "boundary").write_text(
            prefix + "1(body { type wall; nFaces 2; startFace 0; })", encoding="utf-8",
        )
        forces_dir = self.case / "postProcessing/bodyForces/0"
        forces_dir.mkdir(parents=True, exist_ok=True)
        # q = 0.5 * 1.2 * 100 = 60 Pa, A = 1.0 m² => Fd = 48 + 12 = 60 N => Cd = 1.0, Fl = 6 + 0 = 6 N => Cl = 0.1
        (forces_dir / "forces.dat").write_text(
            "# Time (force)\n100\t((48 0 6) (12 0 0)) ((0 0 0) (0 0 0))\n", encoding="utf-8",
        )
        aero = cfd_case.aerodynamics(self.case, setup)
        self.assertAlmostEqual(aero["frontal_area_m2"], 1.0, places=6)
        self.assertAlmostEqual(aero["drag_force_n"], 60.0, places=6)
        self.assertAlmostEqual(aero["cd"], 1.0, places=6)
        self.assertAlmostEqual(aero["cl"], 0.1, places=6)

    def test_transient_aerodynamics_multi_folder_average_blockage_yplus_and_open_front(self):
        setup = {
            **TRANSIENT,
            "rho": 1.2,
            "inlet_speed_m_s": 10.0,
            "flow_model": "kOmegaSST",
            "has_body": True,
            "save_start_s": 0.2,
            "inlet": {"normal": [-1.0, 0.0, 0.0], "area_mm2": 4000000.0, "perimeter_mm": 8000.0},
        }
        cfd_case.prepare(self.case, setup)
        self.assertIn("type yPlus;", (self.case / "system/functions").read_text(encoding="utf-8"))
        # Domain box: 4 x 2 x 2 m (cross-section perpendicular to +X = 4 m²).
        # Open body with windward face only (1 m² along +X) -> blockage = 25 % (> 3 %), method = 'front'.
        poly = self.case / "constant/polyMesh"
        poly.mkdir(parents=True, exist_ok=True)
        prefix = "FoamFile { format ascii; class IOList; }\n"
        (poly / "points").write_text(
            prefix + "8((0 0 0)(4 0 0)(4 2 0)(0 2 0)(0 0 2)(1 0 1)(1 1 1)(0 1 1))", encoding="utf-8",
        )
        # Single windward face with normal along +X (area = 1.0 m²), no back face -> open front projection.
        (poly / "faces").write_text(
            prefix + "1(4(0 3 7 4))", encoding="utf-8",
        )
        (poly / "owner").write_text(prefix + "1(0)", encoding="utf-8")
        (poly / "boundary").write_text(
            prefix + "1(body { type wall; nFaces 1; startFace 0; })", encoding="utf-8",
        )
        # Split forces.dat across two time folders (restarted segment at 0.3 s).
        # Window >= 0.2 s: t=0.2 (Fd=50, Fl=4, Flat=2), t=0.3 (Fd=70, Fl=8, Flat=-2) -> mean Fd=60 (std=10), Fl=6 (std=2).
        for folder, lines in (
            ("0", "# Time\n0.1\t((100 0 0) (0 0 0)) ((0 0 0) (0 0 0))\n0.2\t((45 2 4) (5 0 0)) ((0 0 0) (0 0 0))\n"),
            ("0.3", "# Time\n0.3\t((65 -2 8) (5 0 0)) ((0 0 0) (0 0 0))\n"),
        ):
            d = self.case / "postProcessing/bodyForces" / folder
            d.mkdir(parents=True, exist_ok=True)
            (d / "forces.dat").write_text(lines, encoding="utf-8")
        yd = self.case / "postProcessing/bodyYPlus/0.3"
        yd.mkdir(parents=True, exist_ok=True)
        (yd / "yPlus.dat").write_text("# Time patch min max average\n0.3\tbody\t1.2\t18.5\t6.4\n", encoding="utf-8")

        aero = cfd_case.aerodynamics(self.case, setup)
        self.assertTrue(aero["time_averaged"])
        self.assertEqual(aero["avg_samples"], 2)
        self.assertAlmostEqual(aero["avg_start_s"], 0.2)
        self.assertAlmostEqual(aero["drag_force_n"], 60.0, places=6)
        self.assertAlmostEqual(aero["drag_force_std_n"], 10.0, places=6)
        self.assertAlmostEqual(aero["lift_force_n"], 6.0, places=6)
        self.assertAlmostEqual(aero["lateral_force_n"], 0.0, places=6)
        self.assertEqual(aero["lift_axis"], "z")
        self.assertEqual(aero["lateral_axis"], "y")
        self.assertEqual(aero["frontal_area_method"], "front")
        self.assertGreater(aero["blockage_percent"], 5.0)
        self.assertTrue(aero["blockage_warning"])
        self.assertAlmostEqual(aero["yplus_mean"], 6.4, places=6)
        self.assertAlmostEqual(aero["yplus_max"], 18.5, places=6)
        self.assertFalse(aero["yplus_warning"])  # Spalding covers y+ 1~30; only > 300 warns

    def test_transient_aerodynamics_defaults_to_second_half_and_honors_start(self):
        setup = {
            **TRANSIENT,
            "rho": 1.2,
            "inlet_speed_m_s": 10.0,
            "end_time_s": 1.0,
            "has_body": True,
            "inlet": {"normal": [-1.0, 0.0, 0.0], "area_mm2": 100.0, "perimeter_mm": 40.0},
        }
        poly = self.case / "constant/polyMesh"
        poly.mkdir(parents=True, exist_ok=True)
        prefix = "FoamFile { format ascii; class IOList; }\n"
        (poly / "points").write_text(prefix + "8((0 0 0)(1 0 0)(1 1 0)(0 1 0)(0 0 1)(1 0 1)(1 1 1)(0 1 1))", encoding="utf-8")
        (poly / "faces").write_text(prefix + "2(4(0 3 7 4)4(1 5 6 2))", encoding="utf-8")
        (poly / "owner").write_text(prefix + "2(0 0)", encoding="utf-8")
        (poly / "boundary").write_text(prefix + "1(body { type wall; nFaces 2; startFace 0; })", encoding="utf-8")
        d = self.case / "postProcessing/bodyForces/0"
        d.mkdir(parents=True, exist_ok=True)
        (d / "forces.dat").write_text(
            "# Time\n"
            "0.2\t((200 0 0) (0 0 0)) ((0 0 0) (0 0 0))\n"
            "0.5\t((50 0 0) (0 0 0)) ((0 0 0) (0 0 0))\n"
            "1.0\t((70 0 0) (0 0 0)) ((0 0 0) (0 0 0))\n",
            encoding="utf-8",
        )
        # Default start = 0.5 * end_time_s = 0.5 -> average of (50, 70) = 60 N (Cd = 1.0)
        default_aero = cfd_case.aerodynamics(self.case, setup)
        self.assertEqual(default_aero["avg_samples"], 2)
        self.assertAlmostEqual(default_aero["avg_start_s"], 0.5)
        self.assertAlmostEqual(default_aero["drag_force_n"], 60.0, places=6)
        # Explicit start = 0.0 -> trapezoidal time-weighted mean over [0.2, 1.0] s:
        # (0.3 * (200 + 50)/2 + 0.5 * (50 + 70)/2) / 0.8 = 67.5 / 0.8 = 84.375 N
        full_aero = cfd_case.aerodynamics(self.case, setup, start=0.0)
        self.assertEqual(full_aero["avg_samples"], 3)
        self.assertAlmostEqual(full_aero["avg_start_s"], 0.2)
        self.assertAlmostEqual(full_aero["drag_force_n"], 84.375, places=6)
        # A start past the record must not silently return the mean over the whole run.
        with self.assertRaisesRegex(ValueError, "평균할 기록이 없습니다"):
            cfd_case.aerodynamics(self.case, setup, start=2.0)

    def test_averaging_start_skips_the_start_up_and_checks_the_mean(self):
        times = [2 * (i / 4000) ** 1.2 for i in range(4001)]  # Uneven steps, 0~2 s.
        wave = [0.27 + 0.1 * math.exp(-t / 0.15) + 0.01 * math.sin(2 * math.pi * 4 * t) for t in times]
        start = cfd_case.averaging_start(times, wave)
        self.assertTrue(0.3 < start < 1.0, start)
        window = [(t, v) for t, v in zip(times, wave) if t >= start]
        check = cfd_case.averaging_check(*zip(*window), 0.5)
        self.assertEqual(check["avg_state"], "settled")
        self.assertAlmostEqual((check["avg_first_mean"] + check["avg_second_mean"]) / 2, 0.27, delta=0.001)
        self.assertEqual(cfd_case.averaging_check(*zip(*window), 5.0)["avg_state"], "short")
        # Still changing at the end: the last quarter is averaged and reported as not settled.
        ramp = [0.27 + 0.1 * t for t in times]
        start = cfd_case.averaging_start(times, ramp)
        self.assertAlmostEqual(start, 1.5, delta=0.01)
        window = [(t, v) for t, v in zip(times, ramp) if t >= start]
        self.assertEqual(cfd_case.averaging_check(*zip(*window))["avg_state"], "drifting")
        # Values before the last inlet change never enter, however late it is.
        step = [1.0 if t < 1.8 else 2.0 for t in times]
        self.assertGreaterEqual(cfd_case.averaging_start(times, step, floor=1.8), 1.8)
        self.assertIsNone(cfd_case.averaging_start(times[:5], wave[:5]))

    def test_freestream_and_moving_ground_fields_and_snappy_dict(self):
        setup = {
            **STEADY,
            "flow_model": "kOmegaSST",
            "inlet_speed_m_s": 5.0,
            "outlet_pressure_pa": 0.0,
            "inlet": {"normal": [0.0, -1.0, 0.0], "area_mm2": 1000.0, "perimeter_mm": 120.0},
            "has_freestream": True,
            "has_moving_ground": True,
            "ground_speed_m_s": 6.5,
            "has_body": True,
            "mesh_mm": 4.0,
            "boundary_layers": 3,
        }
        cfd_case.prepare(self.case, setup)
        u_text = (self.case / "0/U").read_text(encoding="utf-8")
        p_text = (self.case / "0/p").read_text(encoding="utf-8")
        k_text = (self.case / "0/k").read_text(encoding="utf-8")
        w_text = (self.case / "0/omega").read_text(encoding="utf-8")
        nut_text = (self.case / "0/nut").read_text(encoding="utf-8")
        self.assertIn("freestreamVelocity", u_text)
        self.assertIn("freestreamValue uniform (0 5 0);", u_text)
        self.assertIn("movingGround", u_text)
        self.assertIn("value uniform (0 6.5 0);", u_text)
        self.assertIn("freestreamPressure", p_text)
        self.assertIn("inletOutlet", k_text)
        self.assertIn("inletOutlet", w_text)
        self.assertIn("nutUSpaldingWallFunction", nut_text)
        # snappyHexMeshDict & mergeWallsDict: freestream is a non-layered patch, movingGround skips layers and stays independent
        surface = {
            "bounds_mm": [-50.0, -50.0, 0.0, 50.0, 50.0, 50.0],
            "inside_mm": [0.0, 0.0, 25.0],
            "has_freestream": True,
            "has_moving_ground": True,
            "has_body": True,
            "wall_regions": {
                "movingGround": {"kind": "planar", "interior": False, "moving_ground": True},
                "wall_1": {"kind": "curved", "interior": True},
            },
        }
        cfd_case.write_snappy(self.case, setup, surface)
        snappy = (self.case / "system/snappyHexMeshDict").read_text(encoding="utf-8")
        merge = (self.case / "system/mergeWallsDict").read_text(encoding="utf-8")
        self.assertIn("freestream { level (0 0); patchInfo { type patch; } }", snappy)
        self.assertIn("movingGround { nSurfaceLayers 0; }", snappy)
        self.assertIn("wall_1 { nSurfaceLayers 3; }", snappy)
        self.assertIn(f"minVol {cfd_case.foam_number(1e-9 * (setup['mesh_mm'] / 1000) ** 3)};", snappy)
        self.assertIn("maxBoundarySkewness 4;", snappy)
        self.assertNotIn("movingGround", merge)
        self.assertIn("name body;", merge)

    def test_convection_scheme_upwind_default_and_linear_upwind(self):
        inlet = {"normal": [-1, 0, 0], "area_mm2": 4.0, "perimeter_mm": 8.0}
        cfd_case.prepare(self.case, {**STEADY, "inlet": inlet, "flow_model": "kOmegaSST"})
        default_schemes = self.stored("system/fvSchemes")
        self.assertIn("gradSchemes { default Gauss linear; }", default_schemes)
        self.assertIn("div(phi,U) bounded Gauss upwind;", default_schemes)
        self.assertIn("div(phi,k) bounded Gauss upwind;", default_schemes)
        self.assertTrue(cfd_case.same_solver_settings({"profile": cfd_case.SOLVER_PROFILE}))
        self.assertFalse(cfd_case.same_solver_settings({"profile": cfd_case.SOLVER_PROFILE, "convection_scheme": "linearUpwind"}))

        cfd_case.prepare(self.case, {**STEADY, "inlet": inlet, "flow_model": "kOmegaSST", "convection_scheme": "linearUpwind"})
        steady_2nd = self.stored("system/fvSchemes")
        self.assertIn("gradSchemes { default cellLimited Gauss linear 1; }", steady_2nd)
        self.assertIn("div(phi,U) bounded Gauss linearUpwind grad(U);", steady_2nd)
        self.assertIn("div(phi,k) bounded Gauss upwind;", steady_2nd)

        cfd_case.prepare(self.case, {**TRANSIENT, "inlet": inlet, "flow_model": "kOmegaSST", "convection_scheme": "linearUpwind"})
        transient_2nd = self.stored("system/fvSchemes")
        self.assertIn("gradSchemes { default cellLimited Gauss linear 1; }", transient_2nd)
        self.assertIn("div(phi,U) Gauss linearUpwind grad(U);", transient_2nd)
        self.assertIn("div(phi,k) Gauss upwind;", transient_2nd)

    def test_time_weighted_mean_std_adaptive_steps(self):
        # First interval dt=0.1 holds values 0..10 (avg 5), second dt=0.9 holds constant 10.
        times = [0.0, 0.1, 1.0]
        values = [0.0, 10.0, 10.0]
        mean, std = cfd_case._time_weighted_mean_std(times, values)
        # Arithmetic mean would be 6.67; trapezoidal time-weighted mean is 0.1*5 + 0.9*10 = 9.5.
        self.assertAlmostEqual(mean, 9.5, places=6)
        self.assertGreater(std, 0.0)
        self.assertAlmostEqual(cfd_case._time_weighted_mean_std([0.0, 0.0], [3.0, 7.0])[0], 5.0, places=6)

    def test_should_early_stop_external_checks_drag_and_lift(self):
        dp = {i: 10.0 for i in range(1, 201)}
        res = [{"p": 1e-6, "Ux": 1e-6, "Uy": 1e-6, "Uz": 1e-6, "k": 1e-6, "omega": 1e-6} for _ in range(20)]
        # Internal flow still early-stops on dp + residuals alone.
        self.assertIsNotNone(cfd_case.should_early_stop(res, dp, "kOmegaSST", external=False))
        # External flow refuses to stop without settled drag/lift history.
        self.assertIsNone(cfd_case.should_early_stop(res, dp, "kOmegaSST", external=True))
        osc_drag = [100.0 + (2.0 if i % 2 else -2.0) for i in range(200)]
        flat_lift = [0.0] * 200
        self.assertIsNone(cfd_case.should_early_stop(res, dp, "kOmegaSST", external=True,
                                                     drag_history=osc_drag, lift_history=flat_lift))
        flat_drag = [100.0 + (0.2 if i % 2 else -0.2) for i in range(200)]
        noisy_lift = [2.0 if i % 2 else -2.0 for i in range(200)]
        self.assertIsNone(cfd_case.should_early_stop(res, dp, "kOmegaSST", external=True,
                                                     drag_history=flat_drag, lift_history=noisy_lift))
        hit = cfd_case.should_early_stop(res, dp, "kOmegaSST", external=True,
                                         drag_history=flat_drag, lift_history=flat_lift)
        self.assertIsNotNone(hit)
        self.assertIn("cd_band_percent", hit)
        self.assertIn("cl_band_percent_of_cd", hit)

        # Stationary limit-cycle oscillation (>= 600 iter, stable mean, bounded amplitude)
        dp_long = {i: 1.0 for i in range(1, 701)}
        res_osc = [{"p": 3e-3, "Ux": 5e-4, "Uy": 7e-3, "Uz": 3e-3, "k": 1e-3, "omega": 2e-5} for _ in range(20)]
        osc_d = [100.0 + (1.2 if i % 2 else -1.2) for i in range(700)]
        osc_l = [8.0 + (10.0 if i % 2 else -10.0) for i in range(700)]
        hit_osc = cfd_case.should_early_stop(res_osc, dp_long, "kOmegaSST", external=True,
                                             drag_history=osc_d, lift_history=osc_l)
        self.assertIsNotNone(hit_osc)
        self.assertEqual(hit_osc.get("reason"), "oscillating_settled")
        # Growing amplitude or drifting mean must NOT early-stop.
        drifting_d = [100.0 + 0.01 * i + (1.2 if i % 2 else -1.2) for i in range(700)]
        self.assertIsNone(cfd_case.should_early_stop(res_osc, dp_long, "kOmegaSST", external=True,
                                                     drag_history=drifting_d, lift_history=osc_l))

    def test_steady_advice_only_for_late_unsettled_drag(self):
        swing = [100.0 + (4.0 if i % 2 else -4.0) for i in range(1200)]
        self.assertAlmostEqual(cfd_case.steady_advice(swing)["cd_band_percent"], 8.0)
        self.assertIsNone(cfd_case.steady_advice(swing[:999]))
        drifting = [100.0 + 0.01 * i for i in range(1200)]
        self.assertGreater(cfd_case.steady_advice(drifting)["cd_drift_percent"], 0.2)
        self.assertIsNone(cfd_case.steady_advice([100.0 + (1.0 if i % 2 else -1.0) for i in range(1200)]))

    def test_max_courant_and_copy_initial_fields(self):
        inlet = {"normal": [-1, 0, 0], "area_mm2": 4.0, "perimeter_mm": 8.0}
        cfd_case.prepare(self.case, {**TRANSIENT, "inlet": inlet, "flow_model": "kOmegaSST", "max_courant": 1.0})
        control = self.stored("system/controlDict")
        self.assertIn("maxCo 1;", control)
        self.assertTrue(cfd_case.same_solver_settings({"profile": cfd_case.SOLVER_PROFILE}))
        self.assertFalse(cfd_case.same_solver_settings({"profile": cfd_case.SOLVER_PROFILE, "max_courant": 1.0}))

        # Seed a mock steady source case with nonuniform U/p/k/omega/nut and splice into target 0/
        src = self.case.parent / "steady_src"
        src_t = src / "200"
        src_t.mkdir(parents=True, exist_ok=True)
        for name, block in (
            ("U", "internalField   nonuniform List<vector>\n2\n(\n(10 0 0)\n(11 0.5 0)\n)\n;"),
            ("p", "internalField   nonuniform List<scalar>\n2\n(\n1.5\n2.5\n)\n;"),
            ("k", "internalField   uniform 0.42;"),
            ("omega", "internalField   uniform 12.3;"),
            ("nut", "internalField   uniform 0.001;"),
        ):
            (src_t / name).write_text(f"FoamFile {{ version 2.0; }}\n{block}\nboundaryField {{ inlet {{ type fixedValue; value uniform 999; }} }}\n", encoding="utf-8")

        copied = cfd_case.copy_initial_fields(src, self.case, {"flow_model": "kOmegaSST"})
        self.assertEqual(copied, ["U", "p", "k", "omega", "nut"])
        u_dst = self.stored("0/U")
        p_dst = self.stored("0/p")
        self.assertIn("nonuniform List<vector>\n2\n(\n(10 0 0)\n(11 0.5 0)\n)\n;", u_dst)
        self.assertNotIn("999", u_dst)
        self.assertIn("nonuniform List<scalar>\n2\n(\n1.5\n2.5\n)\n;", p_dst)
        self.assertIn("uniform 0.42;", self.stored("0/k"))
        self.assertIn("uniform 12.3;", self.stored("0/omega"))
        self.assertIn("uniform 0.001;", self.stored("0/nut"))


if __name__ == "__main__":
    unittest.main()
