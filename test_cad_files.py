import base64
import importlib.util
import json
import math
import tempfile
import unittest
from pathlib import Path
from urllib.request import Request, urlopen

from test_app import get_json, running_server

STATUS = "/api/cad/status"
MODEL = "/api/cad/model"
CYLINDER = {"type": "extrude", "profile": "circle", "x": 3, "y": 4, "z": 0, "radius": 2, "height": 2}


def post(server, route, body):
    return get_json(server, route, data=json.dumps(body).encode("utf-8"))


@unittest.skipUnless(importlib.util.find_spec("OCP"), "CAD kernel not installed")
class CadFilesTest(unittest.TestCase):
    """Work files and STEP files picked through the (test-driven) file dialog."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="openfoam-cad-files-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.pick_file = self.root / "pick.txt"
        self.pick_file.write_text("", encoding="utf-8")
        context = running_server(self.root, extra_env={"FLOWFORM_TEST_PICK_FILE": str(self.pick_file)})
        self.server = context.__enter__()
        self.addCleanup(context.__exit__, None, None, None)
        request = Request(self.server + "/api/cad/export/part.step",
                          data=json.dumps({"version": 1, "operations": [CYLINDER]}).encode("utf-8"),
                          headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=20) as response:
            self.step = response.read()

    def pick(self, path):
        self.pick_file.write_text(str(path) if path else "", encoding="utf-8")

    def step_file(self, name="plate.step"):
        path = self.root / name
        path.write_bytes(self.step)
        return path

    def import_step(self, path):
        self.pick(path)
        status, result = post(self.server, "/api/cad/file/import-step", {})
        self.assertEqual(status, 200, result)
        return result

    def test_status_reports_native_files(self):
        self.assertTrue(get_json(self.server, STATUS)[1]["native_files"])

    def test_import_keeps_original_and_records_source(self):
        original = self.step_file()
        result = self.import_step(original)
        operation = result["operation"]
        self.assertEqual(operation["name"], "plate.step")
        self.assertEqual(len(operation["stepId"]), 32)
        self.assertEqual(operation["source"]["path"], str(original.resolve()))
        status, model = post(self.server, MODEL, {"version": 1, "operations": [operation]})
        self.assertEqual(status, 200, model)
        self.assertAlmostEqual(model["part"]["volume"], 8 * math.pi)
        self.assertEqual(original.read_bytes(), self.step)  # Importing never touches the original.
        import cad_model
        inputs = cad_model.step_inputs({"operations": [operation]})  # Goes into the run record.
        self.assertEqual((inputs[0]["step_id"], inputs[0]["sha256"]), (operation["stepId"], operation["source"]["sha256"]))

    def test_project_save_open_and_conflict(self):
        operation = self.import_step(self.step_file())["operation"]
        document = {"version": 1, "operations": [operation], "projectName": "판 A"}
        target = self.root / "plate-a.flowform"
        self.pick(target)
        status, saved = post(self.server, "/api/cad/file/save-project", {"document": document})
        self.assertEqual(status, 200, saved)
        written = json.loads(target.read_text(encoding="utf-8"))
        self.assertNotIn("stepId", written["operations"][0])  # The file embeds the STEP itself.
        self.assertEqual(base64.b64decode(written["operations"][0]["step"]), self.step)

        status, again = post(self.server, "/api/cad/file/save-project", {"document": document, "token": saved["token"]})
        self.assertEqual(status, 200, again)  # Same file, unchanged on disk: saves without a dialog.

        self.pick(target)
        status, opened = post(self.server, "/api/cad/file/open-project", {})
        self.assertEqual(status, 200, opened)
        self.assertEqual(opened["name"], "plate-a.flowform")
        self.assertEqual(opened["document"]["operations"][0]["stepId"], operation["stepId"])
        self.assertNotIn("step", opened["document"]["operations"][0])
        self.assertEqual(opened["warnings"], [])

        target.write_text(target.read_text(encoding="utf-8") + "\n", encoding="utf-8")  # Changed elsewhere.
        status, conflict = post(self.server, "/api/cad/file/save-project", {"document": document, "token": opened["token"]})
        self.assertEqual((status, conflict.get("conflict")), (409, True))
        self.pick(self.root / "plate-b.flowform")
        status, other = post(self.server, "/api/cad/file/save-project",
                             {"document": document, "token": opened["token"], "saveAs": True})
        self.assertEqual(status, 200, other)
        self.assertTrue((self.root / "plate-b.flowform").is_file())

    def test_changed_original_is_reported_on_open(self):
        original = self.step_file()
        operation = self.import_step(original)["operation"]
        target = self.root / "plate.flowform"
        self.pick(target)
        post(self.server, "/api/cad/file/save-project", {"document": {"version": 1, "operations": [operation]}})
        original.write_bytes(self.step + b"\n")  # Someone re-exported the STEP afterwards.
        self.pick(target)
        status, opened = post(self.server, "/api/cad/file/open-project", {})
        self.assertEqual(status, 200, opened)
        self.assertEqual(len(opened["warnings"]), 1)
        self.assertIn("바뀌었습니다", opened["warnings"][0])

    def test_step_export_new_and_overwrite_with_backup(self):
        original = self.step_file()
        result = self.import_step(original)
        document = {"version": 1, "operations": [result["operation"]]}
        exported = self.root / "copy.step"
        self.pick(exported)
        status, out = post(self.server, "/api/cad/file/export-step", {"target": "part", "document": document})
        self.assertEqual(status, 200, out)
        self.assertTrue(exported.read_bytes().startswith(b"ISO-10303-21;"))

        status, over = post(self.server, "/api/cad/file/export-step",
                            {"target": "part", "document": document, "overwrite": True, "token": result["token"]})
        self.assertEqual(status, 200, over)
        self.assertEqual((self.root / "plate.step.bak").read_bytes(), self.step)  # Previous original kept.
        self.assertNotEqual(original.read_bytes(), self.step)  # Replaced by the re-exported part.

        original.write_bytes(b"ISO-10303-21;\nchanged elsewhere\n")
        status, conflict = post(self.server, "/api/cad/file/export-step",
                                {"target": "part", "document": document, "overwrite": True, "token": result["token"]})
        self.assertEqual((status, conflict.get("conflict")), (409, True))
        self.assertEqual(original.read_bytes(), b"ISO-10303-21;\nchanged elsewhere\n")  # Not overwritten.

    def test_only_picked_files_and_known_types(self):
        for route, path in (("open-project", self.root / "notes.txt"), ("import-step", self.root / "missing.step")):
            with self.subTest(route=route):
                (self.root / "notes.txt").write_text("x", encoding="utf-8")
                self.pick(path)
                status, result = post(self.server, "/api/cad/file/" + route, {})
                self.assertEqual(status, 400, result)
                self.assertTrue(result["error"])
        status, result = post(self.server, "/api/cad/file/save-project",
                              {"document": {"version": 1, "operations": []}, "token": "not-a-token"})
        self.assertEqual((status, result.get("lost")), (410, True))
        self.pick(None)  # Cancelled dialog.
        self.assertTrue(post(self.server, "/api/cad/file/import-step", {})[1]["cancelled"])


if __name__ == "__main__":
    unittest.main()
