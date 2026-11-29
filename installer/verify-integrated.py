"""Run the first-use example through the same CFD pipeline as the desktop app."""

import json
import math
from pathlib import Path
import re
import shutil
import sys
from tempfile import TemporaryDirectory
import time

import app
import cad_model
import flow_setup


EXAMPLE = {
    "version": 1,
    "projectName": "설치 확인 · 직선 유로",
    "operations": [
        {"type": "extrude", "profile": "rectangle", "x": 0, "y": 0, "z": 0,
         "width": 4, "length": 3, "height": 1},
        {"type": "cut", "profile": "rectangle", "x": 0, "y": 1, "z": 1,
         "width": 4, "length": 1, "height": 0.5},
    ],
    "domainCut": 1,
}


def solve(store, run):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        state = store.get(run["id"])
        if state["status"] == "failed":
            raise RuntimeError(store.detail(state)["failure"])
        if state["status"] == "complete":
            detail = store.detail(state)
            summary = detail.get("summary") or {}
            if not (detail.get("contours") and detail["files"]["csv"] and summary.get("steady_converged")):
                raise RuntimeError(f"The example did not converge or is missing results: {summary}")
            pressure = summary["pressure_drop_pa"]
            if not math.isfinite(pressure) or pressure <= 0:
                raise RuntimeError(f"Unexpected pressure drop: {pressure}")
            return pressure
        time.sleep(0.25)
    store.request_stop(store.get(run["id"]))
    raise RuntimeError("The example solver timed out.")


def verify(profile):
    environment = flow_setup.environment(False)
    if not environment["ready"] or environment["solver_backend"] != "wsl":
        raise RuntimeError(environment["problems"] + environment["mesh_problems"])
    shape = cad_model.flow_domain(EXAMPLE)["domain"]
    inlet, outlet = sorted(
        (face for face in shape["faces"] if face.get("normal") in ([-1, 0, 0], [1, 0, 0])),
        key=lambda face: face["center_mm"][0],
    )
    setup, refs = flow_setup.parse({
        "document": EXAMPLE, "inlet_ref": inlet["ref"], "outlet_ref": outlet["ref"],
        "mode": "steady", "flow_model": "laminar", "compute_backend": "cpu", "fluid": "water",
        "rho": 998, "mu": 0.001, "inlet_speed_m_s": 0.2, "outlet_pressure_pa": 0,
        "mesh_method": "hex-sweep", "mesh_mm": 0.25,
    })
    step, (setup["inlet"], setup["outlet"]) = cad_model.flow_domain(EXAMPLE, refs)
    setup["project_name"] = EXAMPLE["projectName"]
    setup["cad_revision"] = cad_model.revision(EXAMPLE)
    with TemporaryDirectory(prefix="openfoam-setup-", dir=profile) as temporary:
        store = app.FlowRuns(Path(temporary), False)
        try:
            cpu = store.start(setup, step)
            cpu_pressure = solve(store, cpu)
            print(f"CPU OK: {cpu_pressure:.6g} Pa", flush=True)
            selected, gpu_ready = cpu, False
            if environment["gpu_pressure_ready"]:
                try:
                    gpu = store.start_from_mesh(store.get(cpu["id"]), dict(setup, compute_backend="gpu-pressure"))
                    gpu_pressure = solve(store, gpu)
                    log = (store.directory / gpu["id"] / "case" / "log.foamRun").read_text(encoding="utf-8")
                    if not re.search(r"FlowForm CUDA pressure cache: solves=[1-9]\d*", log):
                        raise RuntimeError("The GPU solver did not report a CUDA pressure solve.")
                    if not math.isclose(cpu_pressure, gpu_pressure, rel_tol=0.002):
                        raise RuntimeError(f"Pressure drops differ: CPU {cpu_pressure:g}, GPU {gpu_pressure:g} Pa")
                    print(f"GPU pressure OK: {gpu_pressure:.6g} Pa", flush=True)
                    selected, gpu_ready = gpu, True
                except (OSError, RuntimeError, ValueError) as error:
                    print(f"CPU selected after GPU verification: {error}", flush=True)
            else:
                print("CPU selected: CUDA pressure solver unavailable.", flush=True)
        finally:
            store.pool.shutdown(wait=True)
        destination = profile / "runs" / "flow"
        destination.mkdir(parents=True, exist_ok=True)
        # Keep the source of the reused mesh so the result's history remains navigable.
        for run in (cpu, selected) if gpu_ready else (cpu,):
            shutil.move(store.directory / run["id"], destination / run["id"])
    return {"distribution": flow_setup.wsl_distribution_args()[-1], "gpu": gpu_ready,
            "example_run": selected["id"]}


if __name__ == "__main__":
    profile = Path(sys.argv[1]).resolve()
    settings = verify(profile)
    pending = profile / "openfoam-integrated.tmp"
    pending.write_text(json.dumps(settings) + "\n", encoding="utf-8")
    pending.replace(profile / "openfoam-integrated.json")
