"""Exercise the local server with generated cases, without requiring OpenFOAM."""

import base64
import csv
import io
import json
import os
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


APP = Path(__file__).resolve().with_name("app.py")


@contextmanager
def running_server(runs_dir, *, demo=False):
    args = [sys.executable, str(APP), "--port", "0", "--runs-dir", str(runs_dir)]
    if demo:
        args.append("--demo")
    environment = os.environ.copy()
    environment.pop("WM_PROJECT_VERSION", None)

    startup = queue.Queue(maxsize=1)
    with tempfile.TemporaryFile(mode="w+b") as stderr:
        with subprocess.Popen(
            args, cwd=APP.parent, env=environment, stdout=subprocess.PIPE,
            stderr=stderr, text=True, encoding="utf-8", errors="replace",
        ) as process:
            threading.Thread(target=lambda: startup.put(process.stdout.readline()), daemon=True).start()
            try:
                try:
                    line = startup.get(timeout=10)
                except queue.Empty:
                    line = ""
                match = re.search(r"http://127\.0\.0\.1:\d+/", line)
                if not match:
                    stderr.seek(0)
                    stdio_error = stderr.read().decode("utf-8", errors="replace")
                    raise AssertionError(f"Server did not print its local URL: {line!r}\n{stdio_error}")
                yield match[0].rstrip("/")
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)


def get_json(server, route, *, data=None):
    request = Request(server + route, data=data, headers={"Content-Type": "application/json"})
    try:
        response = urlopen(request, timeout=5)
    except HTTPError as error:
        response = error
    with response:
        return response.status, json.load(response)


def start_run(server, ny):
    return get_json(server, "/api/runs", data=json.dumps({"ny": ny}).encode("utf-8"))


def await_terminal_run(server, run_id):
    route = f"/api/runs/{run_id}"
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        status, run = get_json(server, route)
        if status != 200:
            raise AssertionError(f"Run {run_id} returned HTTP {status}: {run}")
        if run["status"] in {"complete", "failed"}:
            return run
        time.sleep(0.05)
    raise AssertionError(f"Run {run_id} did not reach a terminal state")


class AppIntegrationTest(unittest.TestCase):
    def test_runtime_refresh_and_setup_are_safe_in_demo(self):
        with tempfile.TemporaryDirectory() as temporary, running_server(Path(temporary), demo=True) as server:
            status, environment = get_json(server, "/api/flow/environment?refresh=1")
            self.assertEqual(status, 200)
            self.assertFalse(environment["installed"])
            self.assertIsNone(environment["solver_setup"])
            route = "/api/flow/environment/setup"
            status, _ = get_json(server, route, data=b"{}")
            self.assertEqual(status, 403)
            request = Request(server + route, data=b"{}", headers={
                "Content-Type": "application/json", "Origin": server,
            })
            with self.assertRaises(HTTPError) as unavailable:
                urlopen(request, timeout=5)
            self.assertEqual(unavailable.exception.code, 404)

    def test_run_thumbnail_upload_and_download(self):
        # One small WebP, plus a legacy SVG that must not satisfy the GET.
        image = base64.b64decode("UklGRjgAAABXRUJQVlA4ICwAAADwAQCdASoCAAIAAUAmJaACdLoB+AAETAAA/u+9V/43bjDfgu/33oDeBgAAAA==")
        with tempfile.TemporaryDirectory(prefix="flowform-thumbnail-") as temporary:
            directory = Path(temporary)
            ids = ("111111111111", "222222222222", "333333333333")
            for run_id, status, mesh_only in zip(ids, ("complete", "complete", "running"), (False, True, False)):
                folder = directory / "flow" / run_id
                folder.mkdir(parents=True)
                (folder / "run.json").write_text(json.dumps({
                    "id": run_id, "status": status, "mesh_only": mesh_only, "setup": {}, "created_at": "2026-12-03",
                }), encoding="utf-8")
            (directory / "flow" / ids[0] / "thumbnail.svg").write_text("<svg/>", encoding="utf-8")

            with running_server(directory, demo=True) as server:
                def route(run_id):
                    return f"/api/flow/runs/{run_id}/thumbnail"

                def upload(run_id, content, overwrite=False):
                    body = json.dumps({"data_url": content, "overwrite": overwrite}).encode()
                    return get_json(server, route(run_id), data=body)

                webp = "data:image/webp;base64," + base64.b64encode(image).decode()
                self.assertEqual(get_json(server, route(ids[0]))[0], 404)
                self.assertEqual(upload(ids[2], webp)[0], 409)
                self.assertEqual(upload(ids[0], "data:image/webp;base64,QUJD")[0], 400)
                oversized = "data:image/jpeg;base64," + base64.b64encode(b"x" * 65537).decode()
                self.assertEqual(upload(ids[0], oversized)[0], 413)
                for run_id in ids[:2]:
                    status, saved = upload(run_id, webp)
                    self.assertEqual(status, 200, saved)
                    self.assertEqual(upload(run_id, webp)[1], saved)
                    with urlopen(server + route(run_id), timeout=5) as response:
                        self.assertEqual(response.headers.get_content_type(), "image/webp")
                        self.assertEqual(response.read(), image)

    def test_demo_runs_generate_results_and_survive_restart(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-app-test-") as temporary:
            runs_dir = Path(temporary)
            ids = set()
            with running_server(runs_dir, demo=True) as server:
                status, environment = get_json(server, "/api/environment")
                self.assertEqual(status, 200)
                self.assertIs(environment["demo"], True)

                for ny in (20, 40, 80, 20):
                    with self.subTest(ny=ny):
                        status, accepted = start_run(server, ny)
                        self.assertEqual(status, 202, accepted)
                        run_id = accepted["id"]
                        self.assertNotIn(run_id, ids)
                        ids.add(run_id)

                        result = await_terminal_run(server, run_id)
                        self.assertEqual(result["status"], "complete", result)
                        self.assertIs(result["demo"], True)
                        self.assertEqual(result["ny"], ny)
                        self.assertIsNone(result["error"])

                        summary = result["summary"]
                        self.assertEqual(summary["cells"], 10 * ny * ny)
                        self.assertAlmostEqual(summary["tap_b_x_m"] - summary["tap_a_x_m"], 0.010)
                        self.assertAlmostEqual(summary["tap_dp_exact_Pa"], 2.16, places=9)
                        self.assertAlmostEqual(summary["tap_dp_Pa"], 2.1816, places=9)
                        self.assertAlmostEqual(
                            summary["tap_dp_error_percent"],
                            100 * abs(summary["tap_dp_Pa"] - 2.16) / 2.16,
                            places=8,
                        )
                        self.assertAlmostEqual(summary["centre_section_Ux_profile_relative_L2_percent"], 1)
                        self.assertIsNone(summary["boundary_flux_imbalance_percent"])

                        profile = result["profile"]
                        self.assertEqual(len(profile), ny)
                        for index, row in enumerate(profile):
                            eta = (index + 0.5) / ny
                            self.assertAlmostEqual(float(row["y_over_H"]), eta)
                            self.assertAlmostEqual(float(row["Ux_exact_at_centre_m_s"]), 6 * eta * (1 - eta))
                            self.assertAlmostEqual(float(row["Ux_CFD_m_s"]), 0.99 * 6 * eta * (1 - eta))
                        with urlopen(f"{server}/api/runs/{run_id}/profile.csv", timeout=5) as response:
                            self.assertEqual(response.headers.get_content_type(), "text/csv")
                            self.assertIn("attachment", response.headers.get("Content-Disposition", ""))
                            download = list(csv.DictReader(io.StringIO(response.read().decode("utf-8-sig"))))
                        self.assertEqual(len(download), ny)
                        for downloaded, row in zip(download, profile):
                            for field in ("y_over_H", "Ux_CFD_m_s", "Ux_exact_at_centre_m_s"):
                                self.assertAlmostEqual(float(downloaded[field]), float(row[field]))

                status, listing = get_json(server, "/api/runs")
                self.assertEqual(status, 200)
                self.assertEqual({row["id"] for row in listing["runs"]}, ids)

            with running_server(runs_dir) as server:
                status, listing = get_json(server, "/api/runs")
                self.assertEqual(status, 200)
                self.assertEqual({row["id"] for row in listing["runs"]}, ids)
                for run_id in ids:
                    status, result = get_json(server, f"/api/runs/{run_id}")
                    self.assertEqual(status, 200)
                    self.assertEqual(result["status"], "complete")
                    self.assertIs(result["demo"], True)
                    self.assertAlmostEqual(result["summary"]["tap_dp_exact_Pa"], 2.16)

    def test_missing_openfoam_reports_environment_failure(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-app-test-") as temporary:
            runs_dir = Path(temporary)
            with running_server(runs_dir) as server:
                status, environment = get_json(server, "/api/environment")
                self.assertEqual(status, 200)
                self.assertIs(environment["ready"], False)
                self.assertIs(environment["demo"], False)
                self.assertTrue(environment["problems"])
                self.assertEqual(
                    set(environment["commands"]),
                    {"blockMesh", "checkMesh", "foamRun", "foamPostProcess", "python3", "sh"},
                )

                status, accepted = start_run(server, 20)
                self.assertEqual(status, 202, accepted)
                run_id = accepted["id"]
                result = await_terminal_run(server, run_id)
                self.assertEqual(result["status"], "failed")
                self.assertEqual(result["stage"], "environment")
                self.assertTrue(result["error"])
                self.assertIsNone(result["summary"])
                self.assertIsNone(result["profile"])
                self.assertTrue(result["logs"])
                for filename in result["logs"]:
                    status, log = get_json(server, f"/api/runs/{run_id}/logs/{filename}")
                    self.assertEqual(status, 200)
                    self.assertTrue(log["text"].strip())
                    self.assertIs(log["truncated"], False)

                with (runs_dir / run_id / "log.Allrun").open("a", encoding="utf-8") as output:
                    output.write("head of synthetic log\n" + "x" * (70 * 1024) + "\nlast line\n")
                status, log = get_json(server, f"/api/runs/{run_id}/logs/log.Allrun")
                self.assertEqual(status, 200)
                self.assertIs(log["truncated"], True)
                self.assertNotIn("head of synthetic log", log["text"])
                self.assertEqual(log["text"].splitlines()[-1], "last line")

                cases = list(runs_dir.rglob("benchmark.json"))
                self.assertEqual(len(cases), 1)
                input_spec = json.loads(cases[0].read_text(encoding="utf-8"))
                self.assertEqual((input_spec["nx"], input_spec["ny"]), (200, 20))
                with self.assertRaises(HTTPError) as unavailable:
                    urlopen(f"{server}/api/runs/{run_id}/profile.csv", timeout=5)
                self.assertEqual(unavailable.exception.code, 404)

            with running_server(runs_dir) as server:
                status, result = get_json(server, f"/api/runs/{run_id}")
                self.assertEqual(status, 200)
                self.assertEqual(result["status"], "failed")
                self.assertEqual(result["stage"], "environment")

    def test_invalid_mesh_requests_do_not_start_runs(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-app-test-") as temporary:
            with running_server(Path(temporary), demo=True) as server:
                for invalid in (0, 30, 100, "20", True, None):
                    with self.subTest(ny=invalid):
                        status, error = start_run(server, invalid)
                        self.assertEqual(status, 400, error)
                status, _ = get_json(server, "/api/runs", data=b"{invalid")
                self.assertEqual(status, 400)
                status, listing = get_json(server, "/api/runs")
                self.assertEqual(status, 200)
                self.assertEqual(listing["runs"], [])


class DesktopFallbackTest(unittest.TestCase):
    def test_browser_mode_is_remembered_per_app_version(self):
        sys.path.insert(0, str(APP.parent))
        import desktop

        with tempfile.TemporaryDirectory() as folder:
            original = desktop.PROFILE
            desktop.PROFILE = Path(folder)
            try:
                self.assertFalse(desktop.browser_mode_for("0.4.2"))
                desktop.remember_browser_mode("0.4.2", "WebView2 initialization failed")
                self.assertTrue(desktop.browser_mode_for("0.4.2"))
                # An update retries the window; the work-folder app (no version) is tracked separately.
                self.assertFalse(desktop.browser_mode_for("0.4.3"))
                self.assertFalse(desktop.browser_mode_for(None))
                (Path(folder) / desktop.BROWSER_MODE).write_text("{broken", encoding="utf-8")
                self.assertFalse(desktop.browser_mode_for("0.4.2"))
            finally:
                desktop.PROFILE = original

    def test_busy_profile_failure_does_not_switch_to_browser(self):
        # A second launch while a window is open fails with 0x800700AA; that must not stick.
        sys.path.insert(0, str(APP.parent))
        import desktop

        self.assertTrue(desktop.transient_window_failure("WebView2 initialization failed with exception:\n  (0x800700AA): busy"))
        self.assertFalse(desktop.transient_window_failure("WebView2 initialization failed with exception: 0x8007139F"))

    def test_window_handle_is_not_exposed_to_the_page(self):
        # pywebview walks public js_api attributes; a public Window froze the UI on one PC.
        sys.path.insert(0, str(APP.parent))
        import desktop

        api = desktop.AppApi(Path("missing.json"), "http://127.0.0.1:1", None)
        api._window = object()
        public = [name for name in vars(api) if not name.startswith("_")]
        self.assertEqual(public, [])

    def test_only_webview_dpi_overrides_are_selected(self):
        import winreg
        from unittest import mock

        sys.path.insert(0, str(APP.parent))
        import desktop

        values = [
            (r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application\158.0\msedgewebview2.exe", "~ HIGHDPIAWARE", 1),
            (r"C:\Games\old.exe", "~ HIGHDPIAWARE", 1),
            (r"C:\x\msedgewebview2.exe", "~ RUNASADMIN", 1),
        ]

        def enum(key, index):
            if index >= len(values):
                raise OSError
            return values[index]

        with mock.patch.object(winreg, "OpenKey", mock.MagicMock()), mock.patch.object(winreg, "EnumValue", enum):
            found = desktop.webview_dpi_overrides()
        self.assertEqual(list(found), [values[0][0]])

    def test_dpi_override_is_removed_before_every_window_once_approved(self):
        # Windows PCA writes the override back after removal, so approval must persist.
        from unittest import mock

        sys.path.insert(0, str(APP.parent))
        import desktop

        entries = {r"C:\x\158.0.4370.45\msedgewebview2.exe": "~ HIGHDPIAWARE"}
        with tempfile.TemporaryDirectory() as folder:
            original = desktop.PROFILE
            desktop.PROFILE = Path(folder)
            try:
                with mock.patch.object(desktop, "webview_dpi_overrides", return_value=entries), \
                        mock.patch.object(desktop, "remove_webview_dpi_overrides") as remove:
                    self.assertFalse(desktop.clear_dpi_overrides_before_window())  # not approved yet
                    remove.assert_not_called()
                    (Path(folder) / desktop.DPI_FIX_APPROVED).write_text("{}", encoding="utf-8")
                    desktop.remember_browser_mode("0.9.0", "0x8007139F")
                    self.assertTrue(desktop.clear_dpi_overrides_before_window())
                    remove.assert_called_once_with(entries)
                    self.assertFalse(desktop.browser_mode_for("0.9.0"))  # the window is tried again
            finally:
                desktop.PROFILE = original

    def test_mesh_stage_progress_snappy_and_gmsh(self):
        sys.path.insert(0, str(APP.parent))
        import app

        pct = 0
        snappy_events = [
            ("mesh", "Info    : Meshing 2D..."),
            ("mesh", "Info    : Writing 'domain.stl'..."),
            ("background", ""),
            ("features", ""),
            ("snappy", "Refinement phase"),
            ("snappy", "Removing mesh beyond surface intersections"),
            ("snappy", "Morphing phase"),
            ("snappy", "Morph iteration 4"),
            ("snappy", "Shrinking and layer addition phase"),
            ("snappy", "Layer addition iteration 2"),
            ("snappy", "Finished meshing without any errors"),
            ("mergeWalls", ""),
        ]
        seen = []
        for stage, line in snappy_events:
            pct = app.mesh_stage_progress(stage, line, pct, snappy=True, has_layers=True)
            seen.append(pct)
        self.assertEqual(seen, sorted(seen))
        self.assertGreater(seen[0], 0)
        self.assertGreaterEqual(seen[-1], 95)
        self.assertLess(seen[-1], 100)

        gmsh_pct = 0
        gmsh_seen = []
        for line in (
            "Info    : Meshing 1D...",
            "Info    : Done meshing 1D",
            "Info    : Meshing 2D...",
            "Info    : Done meshing 2D",
            "Info    : Meshing 3D...",
            "Info    : Done meshing 3D",
            "Info    : Optimizing mesh...",
            "Info    : Writing 'domain.msh'...",
        ):
            gmsh_pct = app.mesh_stage_progress("mesh", line, gmsh_pct, snappy=False)
            gmsh_seen.append(gmsh_pct)
        self.assertEqual(gmsh_seen, sorted(gmsh_seen))
        self.assertGreater(gmsh_seen[0], 0)
        self.assertGreaterEqual(gmsh_seen[-1], 90)
        self.assertLess(gmsh_seen[-1], 100)

    def test_ui_state_round_trip(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-app-ui-") as temporary:
            with running_server(Path(temporary), demo=True) as server:
                status, initial = get_json(server, "/api/flow/ui-state")
                self.assertEqual((status, initial), (200, {}))
                status, posted = get_json(server, "/api/flow/ui-state", data=json.dumps({
                    "step": "results",
                    "run_id": "abc123def456",
                    "contour_field": "q",
                    "contour_axis": "z",
                    "contour_fraction": 0.5,
                    "contour_vectors": True,
                    "contour_smooth": True,
                    "mesh_section": "",
                }).encode("utf-8"))
                self.assertEqual((status, posted), (200, {"ok": True}))
                status, loaded = get_json(server, "/api/flow/ui-state")
                self.assertEqual(status, 200)
                self.assertEqual(loaded["step"], "results")
                self.assertEqual(loaded["run_id"], "abc123def456")
                self.assertEqual(loaded["contour_field"], "q")
                self.assertTrue(loaded["contour_vectors"])
                self.assertIn("updated_at", loaded)
                bad_status, _ = get_json(server, "/api/flow/ui-state", data=json.dumps({"step": "unknown"}).encode("utf-8"))
                self.assertEqual(bad_status, 400)

    def test_ui_command_queue(self):
        with tempfile.TemporaryDirectory(prefix="openfoam-app-cmd-") as temporary:
            with running_server(Path(temporary), demo=True) as server:
                status, initial = get_json(server, "/api/flow/ui-command?after=0")
                self.assertEqual((status, initial), (200, {"seq": 0, "commands": []}))
                status, posted = get_json(server, "/api/flow/ui-command", data=json.dumps({
                    "step": "results",
                    "run_id": "abc123def456",
                    "contour_field": "q",
                    "color_range_mode": "manual",
                    "color_range_min": 0,
                }).encode("utf-8"))
                self.assertEqual((status, posted), (200, {"ok": True, "seq": 1}))
                status, pending = get_json(server, "/api/flow/ui-command?after=0")
                self.assertEqual(status, 200)
                self.assertEqual(pending["seq"], 1)
                self.assertEqual(len(pending["commands"]), 1)
                self.assertEqual(pending["commands"][0]["command"]["contour_field"], "q")
                status, caught_up = get_json(server, "/api/flow/ui-command?after=1")
                self.assertEqual((status, caught_up), (200, {"seq": 1, "commands": []}))
                bad_status, _ = get_json(server, "/api/flow/ui-command", data=json.dumps({}).encode("utf-8"))
                self.assertEqual(bad_status, 400)
                # A CAD work document can be pushed to the window; malformed ones are refused.
                doc = {"version": 1, "operations": [{"type": "serpentine", "width": 10}]}
                status, posted = get_json(server, "/api/flow/ui-command", data=json.dumps({
                    "page": "cad", "cad_document": doc}).encode("utf-8"))
                self.assertEqual((status, posted["seq"]), (200, 2))
                status, pending = get_json(server, "/api/flow/ui-command?after=1")
                self.assertEqual(pending["commands"][0]["command"]["cad_document"], doc)
                bad_status, _ = get_json(server, "/api/flow/ui-command", data=json.dumps({
                    "cad_document": {"version": 2, "operations": []}}).encode("utf-8"))
                self.assertEqual(bad_status, 400)


if __name__ == "__main__":
    unittest.main()
