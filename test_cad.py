"""Exercise real CAD solids and STEP transfer through the HTTP API."""

import base64
import importlib.util
import json
import math
import tempfile
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_app import get_json, running_server


MODEL = "/api/cad/model"
BLOCK = {"type": "extrude", "profile": "rectangle", "x": 0, "y": 0, "z": 0,
         "width": 10, "length": 8, "height": 5}
POCKET = {"type": "cut", "profile": "rectangle", "x": 2, "y": 1, "z": 5,
          "width": 3, "length": 2, "height": 2}
XY = {"origin": [0, 0, 0], "x": [1, 0, 0], "y": [0, 1, 0]}


def document(*operations, domain_cut=None):
    return {"version": 1, "operations": list(operations), "domainCut": domain_cut}


def encode(data):
    return json.dumps(data).encode("utf-8")


def sketch(sketch_id, *entities, plane=XY):
    return {"type": "sketch", "id": sketch_id, "plane": plane, "entities": list(entities)}


def pull(sketch_id, region_id, distance):
    return {"type": "pull", "sketch": sketch_id, "region": region_id, "distance": distance}


@unittest.skipUnless(importlib.util.find_spec("OCP"), "Install requirements-cad.txt for CAD tests")
class CadIntegrationTest(unittest.TestCase):
    def test_serpentine_channel_volume_and_invalid_radius(self):
        values = {"type": "serpentine", "width": 10, "length": 10, "channel": 1,
                  "rib": 1, "depth": 1, "extension": 2, "parallel": 1}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                # Five 7 mm passes plus two 3.5 mm terminal legs.
                # Each right-angle turn includes its square corners, 1 + 2 + 1 mm.
                for turn, expected in (("square", 42 + 4 * 4), ("curved", 42 + 4 * math.pi)):
                    with self.subTest(turn=turn):
                        setup = {**document({**values, "turn": turn}), "domainSerpentine": "body-1-1"}
                        status, result = get_json(server, "/api/flow/domain", data=encode(setup))
                        self.assertEqual(status, 200, result)
                        self.assertAlmostEqual(result["domain"]["volume"], expected, places=5)
                        preferred = result["preferredPorts"]
                        faces = {face["ref"]: face for face in result["domain"]["faces"]}
                        centers = [faces[preferred[role]["ref"]]["center_mm"] for role in ("inlet", "outlet")]
                        self.assertEqual([[round(value, 5) for value in center] for center in centers],
                                         [[-2, 1, 0.5], [12, 9, 0.5]])
                # Through-holes replace the 2 mm side legs with two 1 mm holes, 2 mm long, at the diagonal ends.
                holes = {**values, "turn": "square", "port": "hole", "portDiameter": 1}
                status, result = get_json(server, "/api/flow/domain",
                                          data=encode({**document(holes), "domainSerpentine": "body-1-1"}))
                self.assertEqual(status, 200, result)
                self.assertAlmostEqual(result["domain"]["volume"], 54 + math.pi, places=5)
                faces = {face["ref"]: face for face in result["domain"]["faces"]}
                centers = [faces[result["preferredPorts"][role]["ref"]]["center_mm"] for role in ("inlet", "outlet")]
                self.assertEqual([[round(value, 5) for value in center] for center in centers],
                                 [[0.5, 1, -2], [9.5, 9, -2]])
                # Parallel through-hole plates keep the headers and holes inside the 10 x 10 mm active area.
                plate = {**values, "turn": "square", "channel": 0.5, "rib": 0.6, "extension": 1,
                         "parallel": 3, "port": "hole", "portDiameter": 0.6}
                status, result = get_json(server, MODEL, data=encode(document(plate)))
                self.assertEqual(status, 200, result)
                bounds = result["part"]["bounds"]
                self.assertGreaterEqual(min(bounds[0], bounds[1]), -1e-6)
                self.assertLessEqual(max(bounds[3], bounds[4]), 10 + 1e-6)
                invalid = {**values, "turn": "curved", "radius": 0.4}
                status, response = get_json(server, MODEL, data=encode(document(invalid)))
                self.assertEqual(status, 400)
                self.assertIn("곡률 반경", response["error"])

    def test_serpentine_centerline_lengths(self):
        import cad_serpentine

        base = {"type": "serpentine", "width": 10, "length": 10, "channel": 0.5, "rib": 0.6,
                "depth": 0.5, "extension": 1.0, "parallel": 1, "port": "hole", "portDiameter": 0.6}
        # Single serpentine: 9 rows, pitch 1.1, margin 0.8, hole inset 0.3, hole len 1.25.
        sq = cad_serpentine.centerline({**base, "turn": "square"})
        self.assertEqual((sq["lanes"], sq["rows"]), (1, 9))
        sq_turns = [s for s in sq["segments"] if s["kind"] == "turn"]
        self.assertEqual(len(sq_turns), 8)
        for seg in sq_turns:
            self.assertAlmostEqual(seg["length"], 2.2, places=6)
        sq_straights = [s for s in sq["segments"] if s["kind"] == "straight"]
        self.assertEqual(len(sq_straights), 9)
        # First & last straight: 10 - 0.8 - 0.3 = 8.9 mm; 7 interior straights: 10 - 1.6 = 8.4 mm.
        self.assertAlmostEqual(sum(s["length"] for s in sq_straights), 2 * 8.9 + 7 * 8.4, places=6)
        self.assertAlmostEqual(sq["total_length_mm"], 2 * 1.25 + 2 * 8.9 + 7 * 8.4 + 8 * 2.2, places=6)

        cv = cad_serpentine.centerline({**base, "turn": "curved", "radius": 0.55})
        cv_turns = [s for s in cv["segments"] if s["kind"] == "turn"]
        self.assertEqual(len(cv_turns), 8)
        for seg in cv_turns:
            self.assertAlmostEqual(seg["length"], math.pi * 0.55, places=6)
        self.assertAlmostEqual(cv["total_length_mm"], 2 * 1.25 + 2 * 8.9 + 7 * 8.4 + 8 * math.pi * 0.55, places=6)

        # CNL 3-lane through-hole: shift = 1.1, headers at x = 0.25 and 9.75, holes at (0.3, 9.4) and (9.7, 0.6).
        cnl = cad_serpentine.centerline({**base, "turn": "square", "parallel": 3})
        self.assertEqual((cnl["lanes"], cnl["rows"]), (3, 3))
        holes = [s for s in cnl["segments"] if s["kind"] == "hole"]
        self.assertEqual(len(holes), 2)
        self.assertAlmostEqual(holes[0]["points"][0][0], 0.3, places=6)
        self.assertAlmostEqual(holes[0]["points"][0][1], 9.4, places=6)
        self.assertAlmostEqual(holes[1]["points"][0][0], 9.7, places=6)
        self.assertAlmostEqual(holes[1]["points"][0][1], 0.6, places=6)
        # Every lane has 3 straights (7.85 + 6.2 + 7.85 = 21.9 mm) + 2 square turns (4.4 mm) = 26.3 mm.
        for lane in range(3):
            lane_segs = [s for s in cnl["segments"] if s["lane"] == lane]
            self.assertAlmostEqual(sum(s["length"] for s in lane_segs), 2 * (7.0 + 0.85) + 6.2 + 2 * 2.2, places=6)
        # Total path: 2 holes (2.5) + inlet+outlet header sum (11.0) + lane (26.3) = 39.8 mm.
        self.assertAlmostEqual(cnl["total_length_mm"], 2 * 1.25 + 11.0 + 26.3, places=6)

    def test_parallel_manifold_volume_ports_and_cfd_metadata(self):
        import cad_model
        import cad_serpentine

        values = {"type": "serpentine", "width": 10, "length": 10, "channel": 1, "rib": 1,
                  "depth": 1, "extension": 2, "parallel": 3, "port": "hole", "headerWidth": 1.5}
        for layout, expected_outlet_y in (("u", 7), ("z", 3)):
            with self.subTest(layout=layout):
                op = {**values, "manifold": layout}
                doc = {**document(op), "domainSerpentine": "body-1-1"}
                result = cad_model.flow_domain(doc)
                self.assertAlmostEqual(result["domain"]["volume"], 36 + math.pi, places=5)
                self.assertEqual(cad_model.serpentine_setup(doc)["manifold"], layout)
                faces = {face["ref"]: face for face in result["domain"]["faces"]}
                ports = [faces[result["preferredPorts"][role]["ref"]]["center_mm"] for role in ("inlet", "outlet")]
                self.assertEqual([[round(v, 6) for v in row] for row in ports], [[0.75, 7, -2], [9.25, expected_outlet_y, -2]])
                centerline = cad_serpentine.centerline(op)
                self.assertEqual(sum(segment["kind"] == "straight" for segment in centerline["segments"]), 3)
        with self.assertRaisesRegex(ValueError, "두 개 이상"):
            cad_serpentine.parallel_layout({**values, "manifold": "z", "parallel": 1})

    def test_serpentine_staggered_headers(self):
        import cad_serpentine

        # Lab CNL plate drawing (2026-12-04): pitch 1.05 mm, square 0.525 mm channel, staggered headers.
        plate = {"type": "serpentine", "width": 10, "length": 10, "channel": 0.525, "rib": 0.525,
                 "depth": 0.525, "extension": 1.0, "parallel": 3, "turn": "square", "port": "hole",
                 "portDiameter": None, "headerLayout": "staggered"}
        cl = cad_serpentine.centerline(plate)
        self.assertEqual((cl["lanes"], cl["rows"], cl["header_layout"]), (3, 3, "staggered"))
        holes = [s for s in cl["segments"] if s["kind"] == "hole"]
        # Inlet top-right, outlet bottom-left on the header centrelines, half a pitch beyond the first and
        # last rows at the plate corners as in the drawing; the headers run to the hole centres.
        self.assertEqual([[round(v, 6) for v in s["points"][0][:2]] for s in holes], [[9.7375, 9.725], [0.2625, 0.275]])
        self.assertEqual(cl["port_diameter_mm"], 0.525)
        headers = [round(s["length"], 6) for s in cl["segments"] if s["kind"] == "header"]
        self.assertEqual(headers, [6.825, 6.825])
        # The header ends rounded to the hole outline still make one valid solid.
        import cad_model
        shape, _ = cad_serpentine.serpentine_channel(plate)
        cad_model.require_solid(shape, "invalid")
        self.assertEqual(len(cad_model.solids_of(shape)), 1)
        # Only the first lane's first turn and the last lane's second turn reach the plate edge: their two
        # neighbouring straights are one pitch longer (8.95 and 7.375 mm instead of 7.9 and 6.325 mm).
        turns = [s for s in cl["segments"] if s["kind"] == "turn"]
        self.assertEqual([round(s["length"], 6) for s in turns], [2.1] * 6)
        straights = [round(s["length"], 6) for s in cl["segments"] if s["kind"] == "straight"]
        self.assertEqual(straights, [8.95, 7.375, 7.9, 7.9, 6.325, 7.9, 7.9, 7.375, 8.95])
        lanes = [sum(s["length"] for s in cl["segments"] if s["lane"] == lane) for lane in range(3)]
        for value, expected in zip(lanes, (28.425, 26.325, 28.425)):
            self.assertAlmostEqual(value, expected, places=6)
        # Without the key, saved operations keep the original full-height headers (inlet top-left).
        legacy = cad_serpentine.centerline({**{key: value for key, value in plate.items() if key != "headerLayout"}, "portDiameter": 0.6})
        self.assertAlmostEqual(legacy["segments"][0]["points"][0][0], 0.3, places=6)

    def assert_bounds(self, mesh, expected):
        for value, target in zip(mesh["bounds"], expected, strict=True):
            self.assertAlmostEqual(value, target, delta=1e-5)

    def test_solid_edit_and_fluid_volume(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, result = get_json(server, "/api/cad/status")
                self.assertEqual(status, 200)
                self.assertTrue(result["ready"], result)
                status, result = get_json(server, MODEL, data=encode(document()))
                self.assertEqual((status, result), (200, {"part": None, "domain": None}))

                move = {"type": "move", "dx": 4, "dy": -1, "dz": -2}
                data = document(BLOCK, POCKET, move, domain_cut=1)
                status, result = get_json(server, MODEL, data=encode(data))
                self.assertEqual(status, 200, result)
                part, domain = result["part"], result["domain"]
                self.assertAlmostEqual(part["volume"], 388)
                self.assertAlmostEqual(domain["volume"], 12)
                self.assertEqual(part["solids"], 1)
                self.assertEqual(domain["solids"], 1)
                self.assert_bounds(part, [4, -1, -2, 14, 7, 3])
                self.assert_bounds(domain, [6, 0, 1, 9, 2, 3])
                self.assertTrue(domain["edges"])
                self.assertTrue(any(face["plane_z"] is not None for face in domain["faces"]))
                self.assertTrue(all(len(face["positions"]) % 9 == 0 for face in domain["faces"]))

    def test_step_round_trip_and_cylindrical_volume(self):
        operation = {"type": "extrude", "profile": "circle", "x": 3, "y": 4, "z": 0,
                     "radius": 2, "height": 2}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                for target, data, volume in (
                    ("part", document(operation), 8 * math.pi),
                    ("domain", document(BLOCK, POCKET, domain_cut=1), 12),
                ):
                    with self.subTest(target=target):
                        request = Request(server + f"/api/cad/export/{target}.step", data=encode(data),
                                          headers={"Content-Type": "application/json"})
                        with urlopen(request, timeout=20) as response:
                            self.assertIn(f"{target}.step", response.headers["Content-Disposition"])
                            step = response.read()
                        self.assertTrue(step.startswith(b"ISO-10303-21;"))
                        imported = {"type": "import", "name": "round-trip.step",
                                    "step": base64.b64encode(step).decode("ascii")}
                        status, result = get_json(server, MODEL, data=encode(document(imported)))
                        self.assertEqual(status, 200, result)
                        self.assertAlmostEqual(result["part"]["volume"], volume)

    def test_step_upload_to_project_folder(self):
        operation = {"type": "extrude", "profile": "circle", "x": 3, "y": 4, "z": 0,
                     "radius": 2, "height": 2}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                request = Request(server + "/api/cad/export/part.step", data=encode(document(operation)),
                                  headers={"Content-Type": "application/json"})
                with urlopen(request, timeout=20) as response:
                    step = response.read()

                def upload(data, content_type="application/octet-stream"):
                    try:
                        with urlopen(Request(server + "/api/cad/step-upload", data=data,
                                             headers={"Content-Type": content_type}), timeout=20) as reply:
                            return reply.status, json.load(reply)
                    except HTTPError as error:
                        return error.code, json.load(error)

                status, stored = upload(step)
                self.assertEqual(status, 200, stored)
                step_id = stored["stepId"]
                self.assertEqual(upload(step)[1]["stepId"], step_id)  # Same content, same copy.
                self.assertEqual(len(list((Path(temporary) / "cad-projects" / "step").glob("*"))), 1)

                imported = {"type": "import", "name": "stored.step", "stepId": step_id}
                status, result = get_json(server, MODEL, data=encode(document(imported)))
                self.assertEqual(status, 200, result)
                self.assertAlmostEqual(result["part"]["volume"], 8 * math.pi)
                with urlopen(server + f"/api/cad/step/{step_id}", timeout=20) as reply:
                    self.assertEqual(reply.read(), step)

                self.assertEqual(upload(b"not a step file")[0], 400)
                self.assertEqual(upload(b"{}", "application/json")[0], 415)
                for bad in ("../../etc/passwd", "0" * 32, "A" * 32):
                    with self.subTest(step_id=bad):
                        status, result = get_json(server, MODEL, data=encode(document(
                            {"type": "import", "name": "x.step", "stepId": bad})))
                        self.assertEqual(status, 400, result)
                        self.assertTrue(result["error"])

    def test_step_upload_checks_free_disk_space(self):
        import io
        from unittest import mock
        import cad_model
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            cad_model.configure_step_store(temporary)
            try:
                body = b"ISO-10303-21;\nHEADER;\n"
                with mock.patch.object(cad_model.shutil, "disk_usage", return_value=mock.Mock(free=1024)):
                    with self.assertRaisesRegex(ValueError, "여유 공간"):
                        cad_model.save_step(io.BytesIO(body), len(body))
                self.assertEqual(list((Path(temporary) / "step").glob("*")), [])
                self.assertEqual(len(cad_model.save_step(io.BytesIO(body), len(body))["stepId"]), 32)
            finally:
                cad_model.configure_step_store(None)

    def test_invalid_geometry_is_reported(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                for data in (
                    document({**BLOCK, "height": 0}),
                    document(BLOCK, {**POCKET, "x": 500}),
                    document(BLOCK, domain_cut=0),
                    document({"type": "import", "name": "broken.step", "step": "eA=="}),
                    {"version": 2, "operations": []},
                ):
                    with self.subTest(data=data):
                        status, result = get_json(server, MODEL, data=encode(data))
                        self.assertEqual(status, 400, result)
                        self.assertTrue(result["error"])

                request = Request(server + "/api/cad/export/domain.step", data=encode(document(BLOCK)),
                                  headers={"Content-Type": "application/json"})
                with self.assertRaises(HTTPError) as missing:
                    urlopen(request, timeout=20)
                self.assertEqual(missing.exception.code, 400)

    def test_persistent_sketch_closed_lines_and_elliptic_hole(self):
        points = [(0, 0), (10, 0), (10, 8), (0, 8)]
        outer = [{"id": f"line-{i}", "kind": "line", "x1": a[0], "y1": a[1], "x2": b[0], "y2": b[1]}
                 for i, (a, b) in enumerate(zip(points, points[1:] + points[:1]))]
        marker = {"id": "mark", "kind": "point", "x": -2, "y": -2}
        hole = {"id": "hole", "kind": "ellipse", "x": 5, "y": 4, "rx": 2, "ry": 1}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                open_profile = sketch("base", marker, *outer[:-1])
                status, result = get_json(server, MODEL, data=encode(document(open_profile)))
                self.assertEqual(status, 200, result)
                self.assertIsNone(result["part"])
                self.assertEqual(result["sketches"][0]["entities"][0], marker)
                self.assertEqual(result["sketches"][0]["regions"], [])

                complete = sketch("base", marker, *outer, hole)
                data = document(complete, pull("base", "line-0", 3))
                status, result = get_json(server, MODEL, data=encode(data))
                self.assertEqual(status, 200, result)
                self.assertAlmostEqual(result["part"]["volume"], (80 - 2 * math.pi) * 3, places=5)
                self.assert_bounds(result["part"], [0, 0, 0, 10, 8, 3])
                self.assertEqual(len(result["sketches"][0]["entities"]), 6)
                self.assertTrue(result["sketches"][0]["regions"][0]["positions"])
                profiles = result["sketches"][0]["profiles"]
                self.assertEqual([item["id"] for item in profiles], ["line-0", "hole"])
                self.assertEqual(profiles[0]["entityIds"], [item["id"] for item in outer])

                edited = sketch("base", marker, *outer, {**hole, "rx": 3})
                status, result = get_json(server, MODEL, data=encode(document(edited, data["operations"][1])))
                self.assertEqual(status, 200, result)
                self.assertAlmostEqual(result["part"]["volume"], (80 - 3 * math.pi) * 3, places=5)

    def test_pulling_into_and_away_from_an_existing_vertical_face(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, result = get_json(server, MODEL, data=encode(document(BLOCK)))
                self.assertEqual(status, 200, result)
                plane = next(face["plane"] for face in result["part"]["faces"]
                             if face["plane"] and all(math.isclose(x, 10) for x in face["positions"][::3]))
                local = [value - origin for value, origin in zip([10, 4, 2.5], plane["origin"])]
                center_x, center_y = [sum(value * axis for value, axis in zip(local, plane[name])) for name in ("x", "y")]
                circle = {"id": "cross-section", "kind": "circle", "x": center_x, "y": center_y, "radius": 1}
                side_sketch = sketch("side", circle, plane=plane)

                for distance, volume in ((2, 400 + 2 * math.pi), (-2, 400 - 2 * math.pi)):
                    with self.subTest(distance=distance):
                        data = document(BLOCK, side_sketch, pull("side", "cross-section", distance),
                                        domain_cut=2 if distance < 0 else None)
                        status, result = get_json(server, MODEL, data=encode(data))
                        self.assertEqual(status, 200, result)
                        self.assertAlmostEqual(result["part"]["volume"], volume, places=5)
                        if distance > 0:
                            self.assert_bounds(result["part"], [0, 0, 0, 12, 8, 5])
                        else:
                            self.assertAlmostEqual(result["domain"]["volume"], 2 * math.pi, places=5)

    def test_fillet_from_a_rendered_edge_reference(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, result = get_json(server, MODEL, data=encode(document(BLOCK)))
                self.assertEqual(status, 200, result)
                mesh = result["part"]
                edge = next(reference for points, reference in zip(mesh["edges"], mesh["edge_refs"], strict=True)
                            if all(math.isclose(y, 0) for y in points[1::3])
                            and all(math.isclose(z, 5) for z in points[2::3]))
                rounded = {"type": "fillet", "edge": edge, "radius": 1}
                status, result = get_json(server, MODEL, data=encode(document(BLOCK, rounded)))
                self.assertEqual(status, 200, result)
                self.assertAlmostEqual(result["part"]["volume"], 400 - 10 * (1 - math.pi / 4), places=5)
                self.assertEqual(result["part"]["solids"], 1)
                status, result = get_json(server, MODEL, data=encode(document(BLOCK, {**rounded, "radius": 100})))
                self.assertEqual(status, 400, result)
                self.assertTrue(result["error"])

    def test_direct_planar_face_edit_and_independent_body_history(self):
        separate = {**BLOCK, "x": 30, "width": 4}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, initial = get_json(server, MODEL, data=encode(document(BLOCK, separate)))
                self.assertEqual(status, 200, initial)
                first, second = initial["bodies"]
                self.assertEqual(first["operationIndices"], [0])
                self.assertEqual(second["operationIndices"], [1])
                self.assertAlmostEqual(first["volume"], 400)
                self.assertAlmostEqual(second["volume"], 160)
                face = next(face for face in initial["part"]["faces"]
                            if face["body_id"] == first["id"] and face["plane"]
                            and all(math.isclose(x, 10) for x in face["positions"][::3]))
                for delta in (2, -2):
                    with self.subTest(distance=delta):
                        change = {"type": "face_edit", "body": first["id"], "face": face["ref"], "distance": delta}
                        status, result = get_json(server, MODEL, data=encode(document(BLOCK, separate, change)))
                        self.assertEqual(status, 200, result)
                        updated, untouched = result["bodies"]
                        self.assertEqual(updated["id"], first["id"])
                        self.assertEqual(updated["operationIndices"], [0, 2])
                        self.assertAlmostEqual(updated["volume"], (10 + delta) * 8 * 5, places=5)
                        self.assert_bounds(updated, [0, 0, 0, 10 + delta, 8, 5])
                        self.assertEqual(untouched, second)

    def test_direct_cylindrical_face_edit_changes_exact_radius(self):
        cylinder = {"type": "extrude", "profile": "circle", "x": 0, "y": 0, "z": 0, "radius": 3, "height": 7}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, initial = get_json(server, MODEL, data=encode(document(cylinder)))
                self.assertEqual(status, 200, initial)
                side = next(face for face in initial["part"]["faces"]
                            if (face.get("surface") or {}).get("kind") == "cylinder")
                self.assertAlmostEqual(side["surface"]["radius"], 3)
                self.assertEqual(side["surface"]["sense"], 1)
                for delta in (1.5, -0.5):
                    with self.subTest(distance=delta):
                        edit = {"type": "face_edit", "body": side["body_id"], "face": side["ref"], "distance": delta}
                        status, result = get_json(server, MODEL, data=encode(document(cylinder, edit)))
                        radius = 3 + delta
                        self.assertEqual(status, 200, result)
                        self.assertAlmostEqual(result["part"]["volume"], math.pi * radius ** 2 * 7, places=5)
                        self.assert_bounds(result["part"], [-radius, -radius, 0, radius, radius, 7])

    def test_fillet_history_can_suppress_and_restore_the_same_round(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, initial = get_json(server, MODEL, data=encode(document(BLOCK)))
                self.assertEqual(status, 200, initial)
                mesh = initial["part"]
                edge, metadata = next(
                    (reference, meta) for points, reference, meta in zip(mesh["edges"], mesh["edge_refs"], mesh["edge_meta"], strict=True)
                    if all(math.isclose(y, 0) for y in points[1::3]) and all(math.isclose(z, 5) for z in points[2::3])
                )
                self.assertGreater(metadata["inward"][1], 0)
                self.assertLess(metadata["inward"][2], 0)
                fillet = {"type": "fillet", "body": metadata["body_id"], "edge": edge, "radius": 1}
                status, rounded = get_json(server, MODEL, data=encode(document(BLOCK, fillet)))
                self.assertEqual(status, 200, rounded)
                self.assertTrue(any(face.get("fillet_index") == 1 for face in rounded["part"]["faces"]))
                self.assertAlmostEqual(rounded["part"]["volume"], 400 - 10 * (1 - math.pi / 4), places=5)
                status, sharp = get_json(server, MODEL, data=encode(document(BLOCK, {**fillet, "radius": 0})))
                self.assertEqual(status, 200, sharp)
                self.assertAlmostEqual(sharp["part"]["volume"], 400)
                self.assertEqual(len(sharp["part"]["faces"]), 6)
                self.assertEqual(sharp["bodies"][0]["operationIndices"], [0, 1])
                status, restored = get_json(server, MODEL, data=encode(document(BLOCK, fillet)))
                self.assertEqual(status, 200, restored)
                self.assertAlmostEqual(restored["part"]["volume"], rounded["part"]["volume"])

    def test_merging_crossed_sketch_outlines_preserves_exact_area_and_alias(self):
        first = {"id": "a", "kind": "rectangle", "x": 0, "y": 0, "width": 8, "length": 6}
        second = {"id": "b", "kind": "rectangle", "x": 5, "y": 2, "width": 7, "length": 6}
        separate = {"id": "c", "kind": "circle", "x": 20, "y": 0, "radius": 2}
        original = sketch("overlap", first, second, separate)
        merged = {**original, "mergeRegions": ["b"]}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, before = get_json(server, MODEL, data=encode(document(original)))
                self.assertEqual(status, 200, before)
                self.assertEqual(before["sketches"][0]["overlapGroups"], [["a", "b"]])
                profiles = before["sketches"][0]["profiles"]
                self.assertEqual([item["id"] for item in profiles], ["a", "b", "c"])
                status, after = get_json(server, MODEL, data=encode(document(merged, pull("overlap", "b", 2))))
                self.assertEqual(status, 200, after)
                planar = after["sketches"][0]
                self.assertCountEqual([region["id"] for region in planar["regions"]], ["a", "c"])
                self.assertEqual(planar["hiddenEntityIds"], ["a", "b"])
                self.assertEqual(planar["profiles"], profiles)
                outline = next(region["outlines"] for region in planar["regions"] if region["id"] == "a")
                self.assertEqual(len(outline), 8)
                self.assertAlmostEqual(after["part"]["volume"], (48 + 42 - 12) * 2, places=5)

    def test_combining_selected_profiles_across_sketches_can_restore_the_originals(self):
        a = {"id": "a", "kind": "rectangle", "x": 0, "y": 0, "width": 8, "length": 6}
        b = {"id": "b", "kind": "rectangle", "x": 5, "y": 2, "width": 7, "length": 6}
        c = {"id": "c", "kind": "circle", "x": 20, "y": 0, "radius": 2}
        first, second = sketch("first", a, c), sketch("second", b)
        sources = [{"sketch": "first", "region": "a"}, {"sketch": "second", "region": "b"}]
        combine = {"type": "sketchCombine", "id": "union", "sources": sources}
        extrude = pull("union", "combined", 2)
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, result = get_json(server, MODEL, data=encode(document(first, second, combine, extrude)))
                self.assertEqual(status, 200, result)
                data = {item["id"]: item for item in result["sketches"]}
                self.assertEqual([item["id"] for item in data["first"]["profiles"]], ["c"])
                self.assertEqual(data["second"]["profiles"], [])
                self.assertTrue(data["union"]["combined"])
                self.assertEqual(len(data["union"]["regions"][0]["outlines"]), 8)
                self.assertAlmostEqual(result["part"]["volume"], 156)
                restored = {**combine, "restored": True}
                status, result = get_json(server, MODEL, data=encode(document(first, second, restored, extrude)))
                self.assertEqual(status, 200, result)
                self.assertEqual([item["id"] for item in result["sketches"]], ["first", "second"])
                self.assertEqual(result["sketches"][0]["entities"], [a, c])
                self.assertEqual(result["sketches"][1]["entities"], [b])
                self.assertAlmostEqual(result["part"]["volume"], 156)
                moved = sketch("second", {**b, "x": 60})
                status, _ = get_json(server, MODEL, data=encode(document(first, moved, combine)))
                self.assertEqual(status, 400)
                moved_plane = {**XY, "origin": [0, 0, 1]}
                status, _ = get_json(server, MODEL, data=encode(document(first, sketch("second", b, plane=moved_plane), combine)))
                self.assertEqual(status, 400)

    def test_coincident_contours_remain_independently_addressable(self):
        plane = {"origin": [10, 2, 3], "x": [0, 1, 0], "y": [0, 0, 1]}
        first = {"id": "base", "kind": "rectangle", "x": 0, "y": 0, "width": 6, "length": 4}
        second = {**first, "id": "target"}
        moved = {**second, "x": 4, "y": -2}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                initial = sketch("vertical", first, second, plane=plane)
                status, result = get_json(server, MODEL, data=encode(document(initial)))
                self.assertEqual(status, 200, result)
                base_profile, target_profile = result["sketches"][0]["profiles"]
                self.assertEqual(base_profile["entityIds"], ["base"])
                self.assertEqual(target_profile["entityIds"], ["target"])
                self.assertCountEqual(base_profile["positions"], target_profile["positions"])

                edited = sketch("vertical", first, moved, plane=plane)
                status, result = get_json(server, MODEL, data=encode(document(edited)))
                self.assertEqual(status, 200, result)
                self.assertIsNone(result["part"])
                updated_base, updated_target = result["sketches"][0]["profiles"]
                self.assertEqual(updated_base, base_profile)
                self.assertEqual(updated_target["id"], target_profile["id"])
                positions = updated_target["positions"]
                self.assertEqual(set(positions[::3]), {10})
                self.assertEqual(set(positions[1::3]), {6, 12})
                self.assertEqual(set(positions[2::3]), {1, 5})

    def test_divider_creates_two_exact_pull_regions_and_marks_open_endpoints(self):
        corners = [(0, 0), (8, 0), (8, 6), (0, 6)]
        segments = [
            dict(id=f"side-{i}", kind="line", x1=a[0], y1=a[1], x2=b[0], y2=b[1])
            for i, (a, b) in enumerate(zip(corners, corners[1:] + corners[:1]))
        ]
        divider = dict(id="divider", kind="line", x1=0, y1=0, x2=8, y2=6)
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                profile = sketch("split", *segments, divider)
                status, result = get_json(server, MODEL, data=encode(document(profile)))
                self.assertEqual(status, 200, result)
                planar = result["sketches"][0]
                self.assertEqual(len(planar["regions"]), 2)
                self.assertEqual(planar["openPoints"], [])
                for region in planar["regions"]:
                    self.assertEqual(len(region["outlines"]), 3)
                    status, result = get_json(server, MODEL, data=encode(document(profile, pull("split", region["id"], 2))))
                    self.assertEqual(status, 200, result)
                    self.assertAlmostEqual(result["part"]["volume"], 48)

                gap_at = {**segments[-1], "y2": 0.01}
                status, result = get_json(server, MODEL, data=encode(document(sketch("open", *segments[:-1], gap_at))))
                self.assertEqual(status, 200, result)
                self.assertFalse(result["sketches"][0]["regions"])
                points = sorted(result["sketches"][0]["openPoints"])
                self.assertEqual(len(points), 2)
                self.assertEqual([x for x, _ in points], [0, 0])
                self.assertAlmostEqual(points[0][1], 0)
                self.assertAlmostEqual(points[1][1], 0.01)

    def test_circular_channel_cut_exports_exact_step(self):
        plate = {**BLOCK, "x": -1, "y": -3, "width": 12, "length": 6, "height": 1}
        plane = {**XY, "origin": [0, 0, 1]}
        def rail(id, y):
            return dict(id=id, kind="line", x1=0, y1=y, x2=8, y2=y)
        def bend(id, radius):
            return dict(id=id, kind="arc", x=8, y=0, radius=radius, startAngle=-math.pi / 2, sweep=math.pi)
        def cap(id, y1, y2):
            return dict(id=id, kind="line", x1=0, y1=y1, x2=0, y2=y2)
        profile = sketch("channel", rail("out-l", -2.5), bend("out-r", 2.5), rail("out-u", 2.5),
                         rail("in-l", -1.5), bend("in-r", 1.5), rail("in-u", 1.5),
                         cap("cap-l", -2.5, -1.5), cap("cap-u", 1.5, 2.5), plane=plane)
        expected = (16 + 2 * math.pi) * 0.5
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, result = get_json(server, MODEL, data=encode(document(plate, profile)))
                self.assertEqual(status, 200, result)
                regions = result["sketches"][0]["regions"]
                self.assertEqual(len(regions), 1)
                cut = {**pull("channel", regions[0]["id"], -0.5), "mode": "cut", "body": "body-1-1"}
                design = document(plate, profile, cut, domain_cut=2)
                status, result = get_json(server, MODEL, data=encode(design))
                self.assertEqual(status, 200, result)
                self.assertAlmostEqual(result["domain"]["volume"], expected, places=7)
                request = Request(server + "/api/cad/export/domain.step", data=encode(design),
                                  headers={"Content-Type": "application/json"})
                with urlopen(request, timeout=20) as response:
                    step = response.read()
                imported = {"type": "import", "name": "channel.step", "step": base64.b64encode(step).decode("ascii")}
                status, result = get_json(server, MODEL, data=encode(document(imported)))
                self.assertEqual(status, 200, result)
                self.assertAlmostEqual(result["part"]["volume"], expected, places=7)
                arcs = [meta["curve"]["radius"] for meta in result["part"]["edge_meta"]
                        if meta["curve"] and meta["curve"]["kind"] == "arc"]
                self.assertEqual({round(radius, 7) for radius in arcs}, {1.5, 2.5})

                revised = sketch("channel", rail("out-l", -2.8), bend("out-r", 2.8), rail("out-u", 2.8),
                                 rail("in-l", -1.6), bend("in-r", 1.6), rail("in-u", 1.6),
                                 cap("cap-l", -2.8, -1.6), cap("cap-u", 1.6, 2.8), plane=plane)
                status, edited = get_json(server, MODEL, data=encode(document(plate, revised, cut, domain_cut=2)))
                self.assertEqual(status, 200, edited)
                refreshed = edited["sketches"][0]
                self.assertEqual([region["id"] for region in refreshed["regions"]], [cut["region"]])
                self.assertEqual(refreshed["openPoints"], [])
                self.assertAlmostEqual(edited["domain"]["volume"], 1.2 * (16 + 2.2 * math.pi) * 0.5, places=7)

    def test_fillet_on_a_full_box_edge_rebinds_after_sketch_resize(self):
        rectangle = dict(id="box", kind="rectangle", x=0, y=0, width=10, length=8)
        base = sketch("base", rectangle)
        extrusion = pull("base", "box", 5)
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, result = get_json(server, MODEL, data=encode(document(base, extrusion)))
                self.assertEqual(status, 200, result)
                mesh = result["part"]
                reference = next(ref for ref, meta in zip(mesh["edge_refs"], mesh["edge_meta"], strict=True)
                                 if meta["curve"]["kind"] == "line" and
                                 {tuple(meta["curve"]["start"]), tuple(meta["curve"]["end"])} == {(0, 0, 5), (10, 0, 5)})
                fillet = dict(type="fillet", body="body-2-1", edge=reference, radius=1)
                status, initial = get_json(server, MODEL, data=encode(document(base, extrusion, fillet)))
                self.assertEqual(status, 200, initial)
                self.assertEqual(initial["filletCorners"]["2"], [0, -1, 1])
                larger = sketch("base", {**rectangle, "width": 12})
                status, failed = get_json(server, MODEL, data=encode(document(larger, extrusion, fillet)))
                self.assertEqual(status, 400, failed)
                self.assertEqual(failed["operationIndex"], 2)
                anchored = {**fillet, "edgeCorner": initial["filletCorners"]["2"]}
                status, result = get_json(server, MODEL, data=encode(document(larger, extrusion, anchored)))
                self.assertEqual(status, 200, result)
                self.assertAlmostEqual(result["part"]["volume"], 480 - 12 * (1 - math.pi / 4), places=6)

    def test_pull_explicit_fuse_or_through_cut_and_touch_join(self):
        plane = {**XY, "origin": [0, 0, -2]}
        opening = {"id": "opening", "kind": "rectangle", "x": 1, "y": 1, "width": 3, "length": 2}
        tool = sketch("tool", opening, plane=plane)
        event = pull("tool", "opening", 9)
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                for mode, expected in (("join", 424), ("cut", 370)):
                    with self.subTest(mode=mode):
                        project = document(BLOCK, tool, {**event, "mode": mode}, domain_cut=2 if mode == "cut" else None)
                        status, result = get_json(server, MODEL, data=encode(project))
                        self.assertEqual(status, 200, result)
                        self.assertEqual(len(result["bodies"]), 1)
                        self.assertAlmostEqual(result["part"]["volume"], expected)
                        if mode == "cut":
                            self.assertAlmostEqual(result["domain"]["volume"], 30)
                touch = {**event, "distance": 2, "mode": "join"}
                status, result = get_json(server, MODEL, data=encode(document(BLOCK, tool, touch)))
                self.assertEqual(status, 200, result)
                self.assertEqual(len(result["bodies"]), 1)
                self.assertAlmostEqual(result["part"]["volume"], 412)

    def test_sketch_cylinder_side_and_both_caps(self):
        profile = {"id": "round", "kind": "circle", "x": 0, "y": 0, "radius": 3}
        commands = (sketch("base", profile), pull("base", "round", 7))
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, base = get_json(server, MODEL, data=encode(document(*commands)))
                self.assertEqual(status, 200, base)
                faces = base["part"]["faces"]
                side = next(face for face in faces if (face.get("surface") or {}).get("kind") == "cylinder")
                self.assertEqual(side["surface"]["sense"], 1)
                seam = next(meta for edge, meta in zip(base["part"]["edges"], base["part"]["edge_meta"], strict=True)
                            if len(edge) == 6 and math.isclose(abs(edge[5] - edge[2]), 7))
                self.assertFalse(seam["fillet_enabled"])
                for delta in (-1, 1):
                    with self.subTest(radial=delta):
                        edit = {"type": "face_edit", "body": side["body_id"], "face": side["ref"], "distance": delta}
                        status, result = get_json(server, MODEL, data=encode(document(*commands, edit)))
                        self.assertEqual(status, 200, result)
                        self.assertAlmostEqual(result["part"]["volume"], math.pi * (3 + delta) ** 2 * 7, places=5)
                for old_z, minimum_z, maximum_z in ((0, -4, 7), (7, 0, 11)):
                    with self.subTest(cap=old_z):
                        cap = next(face for face in faces if face.get("plane_z") == old_z and face.get("cylinder"))
                        self.assertAlmostEqual(cap["cylinder"]["height"], 7)
                        self.assertAlmostEqual(cap["cylinder"]["radius"], 3)
                        edit = {"type": "cylinder_edit", "body": cap["body_id"], "face": cap["ref"], "height": 11, "radius": 2.5}
                        status, result = get_json(server, MODEL, data=encode(document(*commands, edit)))
                        self.assertEqual(status, 200, result)
                        self.assert_bounds(result["part"], [-2.5, -2.5, minimum_z, 2.5, 2.5, maximum_z])
                        self.assertAlmostEqual(result["part"]["volume"], math.pi * 2.5 ** 2 * 11, places=5)

    def test_delete_only_the_selected_body(self):
        second = {**BLOCK, "x": 30, "height": 2}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, base = get_json(server, MODEL, data=encode(document(BLOCK, second)))
                self.assertEqual(status, 200, base)
                a, b = base["bodies"]
                status, result = get_json(server, MODEL, data=encode(document(BLOCK, second, {"type": "delete_body", "body": a["id"]})))
                self.assertEqual(status, 200, result)
                self.assertEqual(result["bodies"], [b])
                self.assertAlmostEqual(result["part"]["volume"], 160)

    def test_sketch_subtract_fluid_domain_exact_volume_preview_step_and_flow(self):
        part = {"type": "extrude", "profile": "rectangle", "x": 7, "y": 3, "z": 1, "width": 6, "length": 4, "height": 3}
        outer = sketch("fluid-base", {"id": "outer", "kind": "rectangle", "x": 0, "y": 0, "width": 20, "length": 10})
        subtract = {"sketch": "fluid-base", "region": "outer", "distance": 5, "excludeBodies": ["body-1-1"]}
        design = {**document(part, outer), "domainSubtract": subtract}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, preview_data = get_json(server, "/api/cad/domain-subtract-preview", data=encode(design))
                self.assertEqual(status, 200, preview_data)
                self.assertAlmostEqual(preview_data["prism"]["volume"], 1000, places=5)
                self.assertEqual(len(preview_data["components"]), 1)
                self.assertFalse(preview_data["requiresSelection"])
                self.assertAlmostEqual(preview_data["components"][0]["volume"], 928, places=5)

                status, built = get_json(server, MODEL, data=encode(design))
                self.assertEqual(status, 200, built)
                self.assertEqual(len(built["bodies"]), 1)
                self.assertAlmostEqual(built["part"]["volume"], 72, places=5)
                self.assertAlmostEqual(built["domain"]["volume"], 928, places=5)
                self.assertEqual(built["domain"]["solids"], 1)

                request = Request(server + "/api/cad/export/domain.step", data=encode(design),
                                  headers={"Content-Type": "application/json"})
                with urlopen(request, timeout=20) as response:
                    step = response.read()
                imported = {"type": "import", "name": "fluid.step", "step": base64.b64encode(step).decode("ascii")}
                status, roundtrip = get_json(server, MODEL, data=encode(document(imported)))
                self.assertEqual(status, 200, roundtrip)
                self.assertAlmostEqual(roundtrip["part"]["volume"], 928, places=5)

                status, flow_a = get_json(server, "/api/flow/domain", data=encode(design))
                self.assertEqual(status, 200, flow_a)
                self.assertAlmostEqual(flow_a["domain"]["volume"], 928, places=5)
                taller = {**design, "domainSubtract": {**subtract, "distance": 6}}
                status, flow_b = get_json(server, "/api/flow/domain", data=encode(taller))
                self.assertEqual(status, 200, flow_b)
                self.assertNotEqual(flow_a["revision"], flow_b["revision"])

                # Partial overlap (x=17..23 overlaps x=0..20 by 3 x 4 x 3 = 36 mm^3)
                partial_part = {**part, "x": 17}
                partial_design = {**document(partial_part, outer), "domainSubtract": subtract}
                status, partial = get_json(server, MODEL, data=encode(partial_design))
                self.assertEqual(status, 200, partial)
                self.assertAlmostEqual(partial["part"]["volume"], 72, places=5)
                self.assertAlmostEqual(partial["domain"]["volume"], 964, places=5)

                # Multiple excluded parts
                second_part = {"type": "extrude", "profile": "rectangle", "x": 1, "y": 1, "z": 1, "width": 2, "length": 2, "height": 2}
                multi_design = {
                    **document(part, second_part, outer),
                    "domainSubtract": {**subtract, "excludeBodies": ["body-1-1", "body-2-1"]},
                }
                status, multi = get_json(server, MODEL, data=encode(multi_design))
                self.assertEqual(status, 200, multi)
                self.assertAlmostEqual(multi["domain"]["volume"], 920, places=5)

    def test_sketch_subtract_disconnected_components_and_error_cases(self):
        # Divider splits 20 x 10 x 5 box into 300 mm^3 (x=0..6) and 500 mm^3 (x=10..20)
        divider = {"type": "extrude", "profile": "rectangle", "x": 6, "y": 0, "z": 0, "width": 4, "length": 10, "height": 5}
        outer = sketch("fluid-base", {"id": "outer", "kind": "rectangle", "x": 0, "y": 0, "width": 20, "length": 10})
        base_sub = {"sketch": "fluid-base", "region": "outer", "distance": 5, "excludeBodies": ["body-1-1"]}
        split_doc = {**document(divider, outer), "domainSubtract": base_sub}
        with tempfile.TemporaryDirectory(prefix="openfoam-cad-test-") as temporary:
            with running_server(Path(temporary)) as server:
                status, preview_data = get_json(server, "/api/cad/domain-subtract-preview", data=encode(split_doc))
                self.assertEqual(status, 200, preview_data)
                self.assertTrue(preview_data["requiresSelection"])
                self.assertEqual(len(preview_data["components"]), 2)
                volumes = [round(item["volume"], 4) for item in preview_data["components"]]
                self.assertEqual(volumes, [500.0, 300.0])

                # Unselected disconnected result must fail on build
                status, err = get_json(server, MODEL, data=encode(split_doc))
                self.assertEqual(status, 400, err)

                # Explicit selection of the smaller 300 mm^3 component succeeds
                picked_id = preview_data["components"][1]["id"]
                picked_doc = {**split_doc, "domainSubtract": {**base_sub, "component": picked_id}}
                status, built = get_json(server, MODEL, data=encode(picked_doc))
                self.assertEqual(status, 200, built)
                self.assertAlmostEqual(built["domain"]["volume"], 300, places=5)
                self.assertEqual(built["domain"]["solids"], 1)

                # Moving divider invalidates selected component identity
                shifted = {**divider, "x": 7}
                stale_doc = {**document(shifted, outer), "domainSubtract": {**base_sub, "component": picked_id}}
                status, stale_err = get_json(server, MODEL, data=encode(stale_doc))
                self.assertEqual(status, 400, stale_err)

                # Regression error cases: empty remainder, no overlap, zero distance, no bodies, missing ref, conflict
                full_cover = {"type": "extrude", "profile": "rectangle", "x": 0, "y": 0, "z": 0, "width": 20, "length": 10, "height": 5}
                for invalid in (
                    {**document(full_cover, outer), "domainSubtract": base_sub},
                    {**document(divider, outer), "domainSubtract": {**base_sub, "distance": -5}},
                    {**document(divider, outer), "domainSubtract": {**base_sub, "distance": 0}},
                    {**document(divider, outer), "domainSubtract": {**base_sub, "excludeBodies": []}},
                    {**document(divider, outer), "domainSubtract": {**base_sub, "excludeBodies": ["body-9-1"]}},
                    {**document(divider, outer), "domainSubtract": {**base_sub, "sketch": "missing"}},
                    {**document(BLOCK, POCKET, outer, domain_cut=1), "domainSubtract": base_sub},
                ):
                    with self.subTest(invalid=invalid["domainSubtract"]):
                        status, result = get_json(server, MODEL, data=encode(invalid))
                        self.assertEqual(status, 400, result)
                        self.assertTrue(result["error"])


if __name__ == "__main__":
    unittest.main()
