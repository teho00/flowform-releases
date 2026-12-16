"""Launch the per-user installed edition without a system Python."""
import json
import os
from pathlib import Path
import re
import runpy
import sys

install = Path(__file__).resolve().parent
profile = Path(os.environ.setdefault("FLOWFORM_PROFILE_DIR", str(Path(os.environ["LOCALAPPDATA"]) / "FlowFormInstalled")))
try:
    settings = json.loads((profile / "openfoam-integrated.json").read_text(encoding="utf-8"))
except (OSError, ValueError):
    settings = {}
integrated = isinstance(settings, dict) and settings.get("distribution") == "FlowForm-OpenFOAM14"
distribution = os.environ.setdefault("FLOWFORM_WSL_DISTRO", "FlowForm-OpenFOAM14" if integrated else "Ubuntu-24.04")
if integrated and distribution == settings["distribution"] and settings.get("gpu") is False:
    os.environ["FLOWFORM_WSL_GPU_DISABLED"] = "1"
if "--setup-example" in sys.argv:
    sys.argv.remove("--setup-example")
    run = settings.get("example_run") if integrated else None
    if isinstance(run, str) and re.fullmatch(r"[a-f0-9]{12}", run):
        sys.argv.extend(("--result-run", run))
os.environ["FLOWFORM_INSTALLED"] = "1"
sys.argv[1:1] = ["--port", "8876", "--runs-dir", str(profile / "runs")]
runpy.run_path(str(install / "desktop.py"), run_name="__main__")

