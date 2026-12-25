"""Regression checks for the CAD-to-Gmsh boundary and unit conversion."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import cad_model
from flow_setup import gmsh_available


HERE = Path(__file__).resolve().parent


@unittest.skipUnless(cad_model.KERNEL_READY and gmsh_available(), "CAD and Gmsh are required")
class MeshTests(unittest.TestCase):
    def make_input(self, case):
        from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox

        domain = BRepPrimAPI_MakeBox(3, 1, 0.5).Shape()
        writer = cad_model.STEPControl_Writer()
        self.assertEqual(writer.Transfer(domain, cad_model.STEPControl_AsIs), cad_model.IFSelect_RetDone)
        self.assertEqual(writer.Write(str(case / "domain.step")), cad_model.IFSelect_RetDone)
        setup = {"mesh_mm": 0.22}
        for name, x in (("inlet", 0), ("outlet", 3)):
            setup[name] = {
                "center_mm": [x, 0.5, 0.25],
                "bounds_mm": [x, 0, 0, x, 1, 0.5],
                "area_mm2": 0.5,
            }
        return setup

    def generate(self, case, setup):
        (case / "setup.json").write_text(json.dumps(setup), encoding="utf-8")
        return subprocess.run(
            [sys.executable, "-B", str(HERE / "cfd_mesh.py"), str(case)],
            encoding="utf-8", errors="replace", capture_output=True, timeout=45, check=False,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )

    def test_hexahedral_ports_and_export_units(self):
        with tempfile.TemporaryDirectory() as directory:
            case = Path(directory)
            setup = {**self.make_input(case), "mesh_method": "hex-sweep"}
            result = self.generate(case, setup)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            report = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
            self.assertAlmostEqual(report["volume_mm3"], 1.5)
            self.assertGreater(report["orthogonal_quality"]["min"], 0.9)
            text = (case / "domain.msh").read_text(encoding="ascii")
            node_lines = text.split("$Nodes\n")[1].split("$EndNodes")[0].splitlines()[1:]
            points = {}
            for line in node_lines:
                label, *xyz = line.split()
                points[label] = tuple(map(float, xyz))
            self.assertAlmostEqual(max(point[0] for point in points.values()), 0.003)
            self.assertAlmostEqual(max(point[2] for point in points.values()), 0.0005)

            physical_tags = {"inlet": 1, "outlet": 2, "walls": 3, "fluid": 4}
            physical_faces = {tag: [] for tag in physical_tags.values()}
            element_lines = text.split("$Elements\n")[1].split("$EndElements")[0].splitlines()[1:]
            for line in element_lines:
                _, kind, tag_count, tag, *remaining = line.split()
                self.assertEqual(kind, "5" if tag == "4" else "3")
                physical_faces[int(tag)].append(remaining[int(tag_count) - 1:])
            self.assertEqual(len(physical_faces[4]), report["cells"])
            for patch in ("inlet", "outlet", "walls"):
                faces = physical_faces[physical_tags[patch]]
                self.assertGreater(len(faces), 0)
                self.assertEqual(len(faces), report["patch_faces"][patch])
            for tag, x in ((1, 0), (2, 0.003)):
                port_points = [points[node] for face in physical_faces[tag] for node in face]
                self.assertTrue(all(abs(point[0] - x) < 1e-10 for point in port_points))
                self.assertAlmostEqual(min(point[1] for point in port_points), 0)
                self.assertAlmostEqual(max(point[1] for point in port_points), 0.001)

    def test_snappy_surface_has_named_boundaries_and_an_inside_point(self):
        with tempfile.TemporaryDirectory() as directory:
            case = Path(directory)
            result = self.generate(case, {**self.make_input(case), "mesh_method": "snappy-hex"})
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            report = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
            self.assertEqual(report["method"], "snappy-hex")
            self.assertTrue(report["cells_estimated"])
            self.assertFalse((case / "domain.msh").exists())
            x, y, z = report["inside_mm"]
            self.assertTrue(0 < x < 3 and 0 < y < 1 and 0 < z < 0.5)
            stl = (case / "domain.stl").read_text(encoding="ascii")
            self.assertEqual([line.split()[1] for line in stl.splitlines() if line.startswith("solid")],
                             ["inlet", "outlet", "walls"])
            # Written in metres for OpenFOAM.
            xs = [float(line.split()[1]) for line in stl.splitlines() if line.strip().startswith("vertex")]
            self.assertAlmostEqual(max(xs), 0.003)

    def test_snappy_surface_keeps_refined_curved_and_flat_walls_apart(self):
        plane = {"origin": [0, 0, 0], "x": [1, 0, 0], "y": [0, 1, 0]}
        document = {
            "version": 1, "domainCut": None,
            "operations": [
                {"type": "extrude", "profile": "circle", "x": 8, "y": 5, "z": 0, "radius": 2, "height": 4},
                {"type": "sketch", "id": "base", "plane": plane, "entities": [
                    {"id": "outer", "kind": "rectangle", "x": 0, "y": 0, "width": 20, "length": 10}]}],
            "domainSubtract": {"sketch": "base", "region": "outer", "distance": 8, "excludeBodies": ["body-1-1"]}}
        faces = cad_model.flow_domain(document)["domain"]["faces"]
        ends = [next(f["ref"] for f in faces if f.get("center_mm") and abs(f["center_mm"][0] - x) < 1e-6) for x in (0, 20)]
        side = next(f["ref"] for f in faces if not f.get("center_mm"))
        top = next(f["ref"] for f in faces if f.get("center_mm") and abs(f["center_mm"][2] - 4) < 1e-6 and f["area_mm2"] < 20)
        step, picked = cad_model.flow_domain(document, ends, [side, top])
        with tempfile.TemporaryDirectory(prefix="openfoam-mesh-test-") as temporary:
            case = Path(temporary)
            (case / "domain.step").write_bytes(step)
            (case / "setup.json").write_text(json.dumps({
                "inlet": picked[0], "outlet": picked[1], "refined_faces": picked[2:], "mesh_mm": 2,
                "mesh_method": "snappy-hex", "curvature_refinement": 1}), encoding="utf-8")
            result = subprocess.run([sys.executable, str(HERE / "cfd_mesh.py"), str(case)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            regions = json.loads((case / "mesh.json").read_text(encoding="utf-8"))["wall_regions"]
        self.assertEqual({name for name, region in regions.items() if region.get("refined")}, {"walls_curve_1", "walls_flat_1"})
        with self.assertRaisesRegex(ValueError, "촘촘하게"):
            cad_model.flow_domain(document, ends, [ends[0]])

    def test_snappy_surface_rejects_meshes_over_the_hex_dominant_limit(self):
        import cfd_mesh

        with tempfile.TemporaryDirectory() as directory:
            case = Path(directory)
            # 1.5 mm3 / 0.007**3 is about 4.4 million cells, over the 3.0 million estimate limit.
            setup = {**self.make_input(case), "mesh_method": "snappy-hex", "mesh_mm": 0.007}
            result = self.generate(case, setup)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Hex Dominant 상한", result.stdout + result.stderr)
            self.assertFalse((case / "domain.stl").exists())
        # The standard mesh allows far larger meshes than the one-core Gmsh methods.
        self.assertGreater(cfd_mesh.SNAPPY_ESTIMATED_CELL_LIMIT, cfd_mesh.TETRA_MAX_CELLS)
        self.assertLessEqual(cfd_mesh.SNAPPY_ESTIMATED_CELL_LIMIT, cfd_mesh.SNAPPY_MAX_CELLS)
        self.assertEqual(cfd_mesh.MAX_CELLS, cfd_mesh.SNAPPY_MAX_CELLS)

    def test_explicit_tetrahedral_mesh_methods(self):
        with tempfile.TemporaryDirectory() as directory:
            case = Path(directory)
            setup = self.make_input(case)
            for method in ("gmsh-tetra", "tetra-hxt"):
                with self.subTest(method=method):
                    result = self.generate(case, {**setup, "mesh_method": method})
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    report = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
                    self.assertEqual(report["method"], method)
                    text = (case / "domain.msh").read_text(encoding="ascii")
                    elements = text.split("$Elements\n")[1].split("$EndElements")[0].splitlines()[1:]
                    self.assertEqual({row.split()[1] for row in elements if row.split()[3] == "4"}, {"4"})

    def test_hex_dominant_contains_only_hexahedra_and_prisms(self):
        with tempfile.TemporaryDirectory() as directory:
            case = Path(directory)
            setup = self.make_input(case)
            result = self.generate(case, setup)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            report = json.loads((case / "mesh.json").read_text(encoding="utf-8"))
            self.assertEqual(report["method"], "hex-dominant")
            self.assertGreater(report["cell_types"]["hexahedra"], 0)
            self.assertGreater(report["cell_types"]["prisms"], 0)
            text = (case / "domain.msh").read_text(encoding="ascii")
            elements = text.split("$Elements\n")[1].split("$EndElements")[0].splitlines()[1:]
            fluid_types = {parts[1] for parts in map(str.split, elements) if parts[3] == "4"}
            self.assertEqual(fluid_types, {"5", "6"})

    def test_snappy_surface_falls_back_when_3d_tetra_fails(self):
        import cfd_mesh
        import gmsh

        with tempfile.TemporaryDirectory() as directory:
            case = Path(directory)
            self.make_input(case)
            gmsh.initialize()
            try:
                gmsh.option.setNumber("General.Terminal", 0)
                gmsh.model.add("fallback")
                volumes = gmsh.model.occ.importShapes(str(case / "domain.step"))
                gmsh.model.occ.synchronize()
                volume = volumes[0][1]
                bounds = list(gmsh.model.getBoundingBox(3, volume))
                pt = cfd_mesh._sample_inside_point(gmsh, volume, bounds, 0.2)
                self.assertEqual(gmsh.model.isInside(3, volume, pt), 1)
                self.assertTrue(0 < pt[0] < 3 and 0 < pt[1] < 1 and 0 < pt[2] < 0.5)
            finally:
                gmsh.finalize()

    def test_invalid_port_has_no_mesh(self):
        with tempfile.TemporaryDirectory() as directory:
            case = Path(directory)
            setup = self.make_input(case)
            setup["outlet"]["center_mm"][1] = 10
            result = self.generate(case, setup)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("출구 면", result.stderr)
            self.assertFalse((case / "domain.msh").exists())


if __name__ == "__main__":
    unittest.main()
