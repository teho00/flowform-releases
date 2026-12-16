import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import flow_setup
from flow_contours import clip_height
from mesh_quality import inspect


class ReviewTests(unittest.TestCase):
    def test_section_clipping(self):
        inside = clip_height([(0.,0.), (2.,0.), (2.,3.), (0.,3.)], 1., True)
        self.assertEqual({(0.,1.),(2.,1.),(2.,3.),(0.,3.)},set(inside))

    def test_invalid_schedule(self):
        body=dict(mode="transient",fluid="air",rho=1,mu=1e-5,inlet_speed_m_s=1,outlet_pressure_pa=0,
                  end_time_s=1,time_step_s=0.01)
        with self.assertRaises(ValueError):
            flow_setup.parse_conditions({**body,"flow_schedule":[{"time_s":1,"ml_min":10}]})
        with self.assertRaises(ValueError):
            flow_setup.parse_conditions({**body,"save_interval_s":0.001})
        parsed=flow_setup.parse_conditions({**body,"save_interval_s":0.1,"flow_schedule":[{"time_s":0.2,"ml_min":12}]})
        self.assertTrue(parsed["live"])
        self.assertNotIn("flow_schedule",flow_setup.apply_conditions(parsed,{"mode":"steady"}))

    def test_polymesh_quality_matches_checkmesh_definitions(self):
        # Two cells: a unit cube and, across x = 1, a parallelepiped leaning 0.5 in y.
        # Centres (0.5, 0.5, 0.5) and (1.5, 0.75, 0.5): the shared face is 14.04°
        # non-orthogonal (checkMesh), and d crosses it 0.125 from its centre.
        points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1),
                  (2, .5, 0), (2, 1.5, 0), (2, 1.5, 1), (2, .5, 1)]
        faces = [(1, 2, 6, 5),  # internal, x = 1
                 (0, 4, 7, 3), (0, 1, 5, 4), (3, 7, 6, 2), (0, 3, 2, 1), (4, 5, 6, 7),
                 (8, 9, 10, 11), (1, 8, 11, 5), (2, 6, 10, 9), (1, 2, 9, 8), (5, 11, 10, 6)]
        owners = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1]

        def foam(name, count, body, kind="List"):
            return f"FoamFile {{ format ascii; class {kind}; object {name}; }}\n{count}\n(\n{body}\n)\n"

        with TemporaryDirectory() as tmp:
            mesh = Path(tmp) / "snappyMesh" / "polyMesh"
            mesh.mkdir(parents=True)
            (mesh / "points").write_text(foam("points", 12, "\n".join(f"({x} {y} {z})" for x, y, z in points)))
            (mesh / "faces").write_text(foam("faces", 11, "\n".join(f"4({' '.join(map(str, f))})" for f in faces)))
            (mesh / "owner").write_text(foam("owner", 11, "\n".join(map(str, owners))))
            (mesh / "neighbour").write_text(foam("neighbour", 1, "1"))
            report = inspect(Path(tmp))
        self.assertAlmostEqual(report["max_non_orthogonality_deg"], 14.036, places=3)
        self.assertAlmostEqual(report["orthogonality"]["min"], 1 / 1.0625 ** 0.5)
        self.assertEqual(report["below"], 0)  # cos 14° = 0.97
        self.assertEqual(report["skewness"]["kind"], "openfoam")
        # Internal face: |sv| = 0.125 over its half-width 0.5 → 0.25. The x = 2 boundary
        # face is the worst: its centre sits 0.25 sideways of the normal from the
        # leaning cell's centre, over a half-width of 0.5 → 0.5. The cube has none.
        self.assertAlmostEqual(report["skewness"]["max"], 0.5)
        self.assertAlmostEqual(report["skewness"]["min"], 0.25)
        self.assertEqual(sum(report["skewness"]["counts"]), 2)
        self.assertEqual(report["points"], [])  # 14° is under the 20° map threshold
        # Angle bands: both cells share the 14° face → "보정 불필요".
        self.assertEqual(report["non_orthogonality"]["counts"], [2, 0, 0, 0, 0])
        self.assertEqual(report["non_orthogonality"]["grades"][0], "보정 불필요")
        # Equal volumes (a shear keeps the volume) → size ratio 1.
        self.assertAlmostEqual(report["size_ratio"]["max"], 1)

    def test_size_ratio_and_angle_map(self):
        # A unit cube beside a box 9 long in x (volume 9): edge ratio cbrt(9) = 2.08.
        points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1),
                  (10, 0, 0), (10, 1, 0), (10, 1, 1), (10, 0, 1)]
        faces = [(1, 2, 6, 5),
                 (0, 4, 7, 3), (0, 1, 5, 4), (3, 7, 6, 2), (0, 3, 2, 1), (4, 5, 6, 7),
                 (8, 9, 10, 11), (1, 8, 11, 5), (2, 6, 10, 9), (1, 2, 9, 8), (5, 11, 10, 6)]

        def foam(name, count, body):
            return f"FoamFile {{ format ascii; class List; object {name}; }}\n{count}\n(\n{body}\n)\n"

        with TemporaryDirectory() as tmp:
            mesh = Path(tmp) / "constant" / "polyMesh"
            mesh.mkdir(parents=True)
            (mesh / "points").write_text(foam("points", 12, "\n".join(f"({x} {y} {z})" for x, y, z in points)))
            (mesh / "faces").write_text(foam("faces", 11, "\n".join(f"4({' '.join(map(str, f))})" for f in faces)))
            (mesh / "owner").write_text(foam("owner", 11, "\n".join(map(str, [0] * 6 + [1] * 5))))
            (mesh / "neighbour").write_text(foam("neighbour", 1, "1"))
            report = inspect(Path(tmp))
        ratio = report["size_ratio"]
        self.assertAlmostEqual(ratio["max"], 9 ** (1 / 3))
        self.assertEqual(ratio["counts"], [0, 0, 0, 2, 0])  # 2-3: the "세분화 경계" band
        self.assertAlmostEqual(report["max_non_orthogonality_deg"], 0, places=6)
        self.assertEqual(report["map_from_deg"], 20)
        self.assertEqual(report["angles"], [])

    def test_regular_tetrahedron(self):
        with TemporaryDirectory() as tmp:
            path=Path(tmp)
            (path/"domain.msh").write_text("""$MeshFormat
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
1 1 1 1
2 -1 -1 1
3 1 -1 -1
4 -1 1 -1
$EndNodes
$Elements
1
1 4 2 4 4 1 2 3 4
$EndElements
""")
            report=inspect(path)
            self.assertAlmostEqual(report["minimum"],1)
            self.assertEqual(report["below"],0)
            self.assertEqual(sum(report["counts"]),1)
