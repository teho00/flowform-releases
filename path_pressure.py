"""Path-wise pressure profile and loss breakdown along serpentine channel centerlines."""

import json
import math
from functools import lru_cache
from pathlib import Path

import numpy as np

import cad_serpentine
import cfd_case
import flow_contours
import flow_setup

CACHE_VERSION = 2  # 2: adds "path" (centerline points for the contour overlay)


def _rectangular_f_re(width_mm, depth_mm):
    """Shah & London Darcy friction factor f*Re for fully developed laminar rectangular duct."""
    a = min(width_mm, depth_mm) / max(width_mm, depth_mm)
    return 96.0 * (1.0 - 1.3553 * a + 1.9467 * a**2 - 1.7012 * a**3 + 0.9564 * a**4 - 0.2537 * a**5)


def _flatten_subsegments(segments):
    """Expand polyline segments into flat arrays for vectorized point-to-segment projection."""
    starts = []
    ends = []
    s0s = []
    slens = []
    seg_ids = []
    for seg in segments:
        pts = seg["points"]
        if len(pts) < 2:
            continue
        raw_lens = [
            math.dist(pts[i], pts[i + 1])
            for i in range(len(pts) - 1)
        ]
        raw_total = sum(raw_lens)
        if raw_total <= 1e-12:
            continue
        scale = seg["length"] / raw_total
        cum = seg["s_start"]
        for i, rlen in enumerate(raw_lens):
            if rlen <= 1e-12:
                continue
            slen = rlen * scale
            starts.append(pts[i])
            ends.append(pts[i + 1])
            s0s.append(cum)
            slens.append(slen)
            seg_ids.append(seg["id"])
            cum += slen
    return (
        np.asarray(starts, dtype=np.float64),
        np.asarray(ends, dtype=np.float64),
        np.asarray(s0s, dtype=np.float64),
        np.asarray(slens, dtype=np.float64),
        np.asarray(seg_ids, dtype=np.int32),
    )


def project_cells(centers_mm, segments):
    """Project 3D cell centers (N, 3) onto the nearest centerline sub-segment."""
    n = centers_mm.shape[0]
    starts, ends, s0s, slens, seg_ids = _flatten_subsegments(segments)
    best_d2 = np.full(n, np.inf, dtype=np.float64)
    best_s = np.zeros(n, dtype=np.float64)
    best_seg = np.full(n, -1, dtype=np.int32)

    px = centers_mm[:, 0]
    py = centers_mm[:, 1]
    pz = centers_mm[:, 2]

    for k in range(len(starts)):
        ax, ay, az = starts[k]
        bx, by, bz = ends[k]
        abx, aby, abz = bx - ax, by - ay, bz - az
        ab2 = abx * abx + aby * aby + abz * abz
        if ab2 <= 1e-18:
            continue
        dx = px - ax
        dy = py - ay
        dz = pz - az
        t = (dx * abx + dy * aby + dz * abz) / ab2
        np.clip(t, 0.0, 1.0, out=t)
        rx = dx - t * abx
        ry = dy - t * aby
        rz = dz - t * abz
        d2 = rx * rx + ry * ry + rz * rz
        mask = d2 < best_d2
        if np.any(mask):
            best_d2[mask] = d2[mask]
            best_s[mask] = s0s[k] + t[mask] * slens[k]
            best_seg[mask] = seg_ids[k]

    return best_seg, best_s, best_d2


def _linear_fit(s_vals, p_vals):
    """Ordinary least squares fit p(s) = a + b*s; returns (a, b, r2)."""
    s = np.asarray(s_vals, dtype=np.float64)
    p = np.asarray(p_vals, dtype=np.float64)
    if s.size < 2 or float(np.ptp(s)) <= 1e-9:
        return None
    s_mean = float(s.mean())
    p_mean = float(p.mean())
    ds = s - s_mean
    dp = p - p_mean
    denom = float(np.dot(ds, ds))
    if denom <= 1e-18:
        return None
    slope = float(np.dot(ds, dp) / denom)
    intercept = p_mean - slope * s_mean
    pred = intercept + slope * s
    ss_res = float(np.sum((p - pred) ** 2))
    ss_tot = float(np.sum(dp ** 2))
    r2 = 1.0 - ss_res / ss_tot if ss_tot > 1e-18 else 1.0
    return intercept, slope, r2


def analyze_field(centers_mm, pressures_pa, operation, *, rho, mu, flow_m3_s,
                  mesh_size_mm=0.05, dp_total_pa=None, p_inlet_pa=None, p_outlet_pa=None,
                  weights=None):
    """Compute path-wise s-p curves and loss breakdown from cell centers & pressures (Pa)."""
    cl = cad_serpentine.centerline(operation)
    segments = cl["segments"]
    lanes = cl["lanes"]
    channel_mm = cl["channel_mm"]
    depth_mm = cl["depth_mm"]

    centers = np.asarray(centers_mm, dtype=np.float64)
    pressures = np.asarray(pressures_pa, dtype=np.float64)
    w = np.asarray(weights, dtype=np.float64) if weights is not None else None
    averaging = "volume" if w is not None else "simple"

    seg_idx, s_vals, _ = project_cells(centers, segments)
    bin_width = min(0.5, max(0.05, 2.0 * float(mesh_size_mm or 0.05)))

    # Bin pressures per segment so each straight/turn/header/hole keeps clean boundaries.
    seg_bins = {}
    for seg in segments:
        mask = seg_idx == seg["id"]
        if not np.any(mask):
            seg_bins[seg["id"]] = []
            continue
        s_seg = s_vals[mask]
        p_seg = pressures[mask]
        w_seg = w[mask] if w is not None else None
        n_bins = max(1, int(round(seg["length"] / bin_width)))
        edges = np.linspace(seg["s_start"], seg["s_end"], n_bins + 1)
        b_idx = np.clip(np.searchsorted(edges, s_seg, side="right") - 1, 0, n_bins - 1)
        pts = []
        for b in range(n_bins):
            bm = b_idx == b
            cnt = int(np.count_nonzero(bm))
            if cnt == 0:
                continue
            if w_seg is not None:
                w_sum = float(w_seg[bm].sum())
                if w_sum <= 0:
                    continue
                s_avg = float(np.dot(s_seg[bm], w_seg[bm]) / w_sum)
                p_avg = float(np.dot(p_seg[bm], w_seg[bm]) / w_sum)
            else:
                s_avg = float(s_seg[bm].mean())
                p_avg = float(p_seg[bm].mean())
            pts.append({"s_mm": s_avg, "p_pa": p_avg, "count": cnt, "kind": seg["kind"]})
        pts.sort(key=lambda item: item["s_mm"])
        seg_bins[seg["id"]] = pts

    # Assemble series: shared (inlet/outlet holes & headers) + each lane.
    shared_in = []
    shared_out = []
    lane_series = [[] for _ in range(lanes)]
    for seg in segments:
        pts = seg_bins[seg["id"]]
        if seg["lane"] is None:
            if seg["role"] == "inlet":
                shared_in.extend(pts)
            else:
                shared_out.extend(pts)
        else:
            lane_series[seg["lane"]].extend(pts)
    shared_in.sort(key=lambda item: item["s_mm"])
    shared_out.sort(key=lambda item: item["s_mm"])
    for pts in lane_series:
        pts.sort(key=lambda item: item["s_mm"])

    # Determine inlet / outlet reference pressures.
    if p_inlet_pa is None:
        first_pts = shared_in or (lane_series[0] if lane_series else [])
        p_inlet_pa = first_pts[0]["p_pa"] if first_pts else 0.0
    if p_outlet_pa is None:
        last_pts = shared_out or (lane_series[0] if lane_series else [])
        p_outlet_pa = last_pts[-1]["p_pa"] if last_pts else 0.0
    if dp_total_pa is None:
        dp_total_pa = float(p_inlet_pa - p_outlet_pa)

    # Channel velocity & theoretical straight-duct friction gradient.
    area_m2 = (channel_mm * 1e-3) * (depth_mm * 1e-3)
    v_channel = (float(flow_m3_s) / lanes) / area_m2 if area_m2 > 0 else 0.0
    dh_m = 2.0 * (channel_mm * 1e-3) * (depth_mm * 1e-3) / ((channel_mm + depth_mm) * 1e-3)
    f_re = _rectangular_f_re(channel_mm, depth_mm)
    g_theory_pa_mm = (f_re * float(mu) * v_channel / (2.0 * dh_m * dh_m)) / 1000.0 if dh_m > 0 else 0.0
    q_dyn_pa = 0.5 * float(rho) * v_channel * v_channel

    # Fit straight segments & extract turn and inlet/outlet losses per lane.
    trim_base = max(0.5, channel_mm)
    lane_breakdowns = []
    all_turns = []
    all_gradients = []

    for lane in range(lanes):
        l_segs = [s for s in segments if s["lane"] == lane]
        straights = [s for s in l_segs if s["kind"] == "straight"]
        turns = [s for s in l_segs if s["kind"] == "turn"]

        fits = {}
        straight_friction_pa = 0.0
        straight_len_mm = 0.0
        lane_grads = []

        for st in straights:
            trim = min(trim_base, st["length"] * 0.25)
            pts = [p for p in seg_bins[st["id"]] if st["s_start"] + trim <= p["s_mm"] <= st["s_end"] - trim]
            if len(pts) < 3:
                pts = seg_bins[st["id"]]
            fit = _linear_fit([p["s_mm"] for p in pts], [p["p_pa"] for p in pts])
            if fit is None:
                continue
            a, b, r2 = fit
            g_pa_mm = -b
            fits[st["row"]] = {
                "a": a, "b": b, "g_pa_mm": g_pa_mm, "r2": r2,
                "p_start": a + b * st["s_start"],
                "p_end": a + b * st["s_end"],
                "length_mm": st["length"],
            }
            straight_friction_pa += g_pa_mm * st["length"]
            straight_len_mm += st["length"]
            lane_grads.append(g_pa_mm)
            all_gradients.append(g_pa_mm)

        turn_loss_pa = 0.0
        turn_friction_pa = 0.0
        lane_k = []
        for tr in turns:
            prev_f = fits.get(tr["row"])
            next_f = fits.get(tr["row"] + 1)
            if prev_f is None or next_f is None:
                continue
            g_avg = 0.5 * (prev_f["g_pa_mm"] + next_f["g_pa_mm"])
            dp_extrap = prev_f["p_end"] - next_f["p_start"]
            dp_fric = g_avg * tr["length"]
            dp_turn = dp_extrap - dp_fric
            k_val = dp_turn / q_dyn_pa if q_dyn_pa > 1e-12 else 0.0
            turn_loss_pa += dp_turn
            turn_friction_pa += dp_fric
            lane_k.append(k_val)
            all_turns.append({
                "lane": lane,
                "turn_index": tr["row"] + 1,
                "s_start_mm": tr["s_start"],
                "s_end_mm": tr["s_end"],
                "length_mm": tr["length"],
                "dp_turn_pa": dp_turn,
                "dp_friction_pa": dp_fric,
                "k": k_val,
            })

        first_fit = fits.get(0)
        last_fit = fits.get(cl["rows"] - 1)
        inlet_loss_pa = (p_inlet_pa - first_fit["p_start"]) if first_fit is not None else 0.0
        outlet_loss_pa = (last_fit["p_end"] - p_outlet_pa) if last_fit is not None else 0.0
        remainder_pa = dp_total_pa - (straight_friction_pa + turn_loss_pa + inlet_loss_pa + outlet_loss_pa)

        lane_breakdowns.append({
            "lane": lane,
            "straight_friction_pa": straight_friction_pa,
            "straight_length_mm": straight_len_mm,
            "turn_loss_pa": turn_loss_pa,
            "turn_friction_pa": turn_friction_pa,
            "inlet_loss_pa": inlet_loss_pa,
            "outlet_loss_pa": outlet_loss_pa,
            "remainder_pa": remainder_pa,
            "mean_gradient_pa_mm": float(np.mean(lane_grads)) if lane_grads else 0.0,
            "mean_turn_k": float(np.mean(lane_k)) if lane_k else 0.0,
        })

    # Aggregate across lanes (exact for 1 lane; mean across lanes for parallel).
    def avg(key):
        return float(np.mean([lb[key] for lb in lane_breakdowns])) if lane_breakdowns else 0.0

    straight_pa = avg("straight_friction_pa")
    turn_pa = avg("turn_loss_pa")
    turn_fric_pa = avg("turn_friction_pa")
    inlet_pa = avg("inlet_loss_pa")
    outlet_pa = avg("outlet_loss_pa")
    ports_pa = inlet_pa + outlet_pa
    remainder_pa = dp_total_pa - (straight_pa + turn_pa + ports_pa)
    mean_g = float(np.mean(all_gradients)) if all_gradients else 0.0
    mean_k = float(np.mean([t["k"] for t in all_turns])) if all_turns else 0.0
    g_rel_diff_pct = ((mean_g - g_theory_pa_mm) / g_theory_pa_mm * 100.0) if g_theory_pa_mm > 1e-12 else None

    def pct(val):
        return (val / dp_total_pa * 100.0) if abs(dp_total_pa) > 1e-12 else 0.0

    # Background bands for plotting: for single lane, every segment; for parallel, shared + lane 0.
    band_segs = segments if lanes == 1 else [s for s in segments if s["lane"] in (None, 0)]
    bands = [
        {
            "kind": s["kind"],
            "role": s["role"],
            "s_start_mm": round(s["s_start"], 4),
            "s_end_mm": round(s["s_end"], 4),
        }
        for s in band_segs
    ]

    series = []
    if lanes == 1:
        pts = sorted(shared_in + lane_series[0] + shared_out, key=lambda item: item["s_mm"])
        series.append({"id": "lane-0", "label": "유로 중심선", "lane": 0, "points": pts})
    else:
        if shared_in:
            series.append({"id": "shared-in", "label": "입구 구멍·헤더", "lane": None, "points": shared_in})
        for lane in range(lanes):
            series.append({
                "id": f"lane-{lane}",
                "label": f"갈래 {lane + 1}",
                "lane": lane,
                "points": lane_series[lane],
            })
        if shared_out:
            series.append({"id": "shared-out", "label": "출구 헤더·구멍", "lane": None, "points": shared_out})

    return {
        "supported": True,
        "cache_version": CACHE_VERSION,
        "averaging": averaging,
        "bin_width_mm": bin_width,
        "geometry": {
            "lanes": lanes,
            "rows": cl["rows"],
            "turn": cl["turn"],
            "radius_mm": cl["radius_mm"],
            "port": cl["port"],
            "channel_mm": channel_mm,
            "depth_mm": depth_mm,
            "total_length_mm": cl["total_length_mm"],
        },
        "bands": bands,
        "series": series,
        # Centerline polylines in CAD/mesh mm coordinates, so the contour view can draw the path
        # and place the graph's hover point on it (flow.js pathPointAt uses the same s scaling).
        "path": [
            {
                "kind": seg["kind"],
                "lane": seg["lane"],
                "s_start_mm": round(seg["s_start"], 4),
                "s_end_mm": round(seg["s_end"], 4),
                "points_mm": [[round(float(v), 5) for v in pt] for pt in seg["points"]],
            }
            for seg in segments if len(seg["points"]) >= 2
        ],
        "breakdown": {
            "total_pa": float(dp_total_pa),
            "p_inlet_pa": float(p_inlet_pa),
            "p_outlet_pa": float(p_outlet_pa),
            "straight_friction_pa": straight_pa,
            "straight_friction_pct": pct(straight_pa),
            "turn_loss_pa": turn_pa,
            "turn_loss_pct": pct(turn_pa),
            "turn_friction_pa": turn_fric_pa,
            "inlet_loss_pa": inlet_pa,
            "outlet_loss_pa": outlet_pa,
            "ports_loss_pa": ports_pa,
            "ports_loss_pct": pct(ports_pa),
            "remainder_pa": remainder_pa,
            "remainder_pct": pct(remainder_pa),
            "turn_count_per_lane": max(0, cl["rows"] - 1),
            "mean_turn_k": mean_k,
            "channel_velocity_m_s": v_channel,
            "dynamic_pressure_pa": q_dyn_pa,
            "mean_gradient_pa_mm": mean_g,
            "theory_gradient_pa_mm": g_theory_pa_mm,
            "gradient_diff_pct": g_rel_diff_pct,
            "f_re_darcy": f_re,
            "lanes": lane_breakdowns,
            "turns": all_turns,
        },
    }


def _read_cell_centers_mm(case, time_dir, cells, mesh):
    """Read OpenFOAM cell centres C (m -> mm), falling back to vertex averages if C is absent."""
    c_path = time_dir / "C"
    if c_path.is_file():
        raw = cfd_case.field_values(cfd_case.foam_text(c_path), "internalField", "vector", cells)
        return np.asarray(raw, dtype=np.float64) * 1000.0
    by_cell = flow_contours.cell_faces(mesh, cells)
    pts = np.asarray(mesh.points, dtype=np.float64)
    centers = np.zeros((cells, 3), dtype=np.float64)
    for cell_id, faces in enumerate(by_cell):
        nodes = list({node for face in faces for node in face})
        if nodes:
            centers[cell_id] = pts[nodes].mean(axis=0)
    return centers


def parallel_distribution(case, setup, summary):
    operation = setup.get("serpentine") or {}
    if operation.get("manifold") not in ("u", "z"):
        return None
    width, channel, depth, _, _, pitch, centers, layout, _ = cad_serpentine.parallel_layout(operation)
    return _parallel_distribution(case, summary["time_directory"], setup["rho"], summary["cells"],
                                  width / 2, channel, depth, pitch, centers, layout, summary.get("inlet_phi_m3_s"))


@lru_cache(maxsize=48)
def _parallel_distribution(case, instant, rho, cells, x, channel, depth, pitch, centers, layout, inlet_phi):
    mesh = flow_contours.load(case, instant, rho, cells)
    section = flow_contours.section_samples(mesh, "ux", 0, x)
    if section.truncated:
        raise ValueError("평행 유로 단면이 표본 한도를 초과했습니다.")
    return integrate_parallel_section(section.items, x, channel, depth, pitch, centers, layout, inlet_phi)


def integrate_parallel_section(items, x, channel, depth, pitch, centers, layout, inlet_phi):
    flows = [0.0] * len(centers)
    areas = [0.0] * len(centers)
    for polygon, ux in items:
        yz = [(point[1], point[2]) for _, point in polygon]
        piece = flow_contours.clip_height(flow_contours.clip_height(yz, 0, True), depth, False)
        if len(piece) < 3:
            continue
        ys = [point[0] for point in piece]
        lane = round(((min(ys) + max(ys)) / 2 - centers[0]) / pitch)
        if not 0 <= lane < len(centers):
            continue
        # Keep the generated branch footprint, including when a mesh extends past a CAD wall.
        zy = [(z, y) for y, z in piece]
        zy = flow_contours.clip_height(zy, centers[lane] - channel / 2, True)
        zy = flow_contours.clip_height(zy, centers[lane] + channel / 2, False)
        area = abs(sum(a*d - b*c for (a, b), (c, d) in zip(zy, zy[1:] + zy[:1]))) / 2
        areas[lane] += area
        flows[lane] += ux * area * 60  # (m/s) × (mm²) × 60 = mL/min
    if min(areas) <= 0:
        raise ValueError("일부 직선 채널의 메쉬 단면을 찾지 못했습니다.")
    total = sum(flows)
    mean = total / len(flows)
    inlet = abs(inlet_phi) * 6e7 if inlet_phi is not None else None
    cv = 100 * math.sqrt(sum((q - mean) ** 2 for q in flows) / len(flows)) / abs(mean) if mean else None
    return {
        "layout": layout, "section_x_mm": x, "total_ml_min": total, "cv_percent": cv,
        "inlet_error_percent": 100 * abs(total - inlet) / inlet if inlet else None,
        "channels": [{"lane": i + 1, "y_mm": y, "area_mm2": area,
                      "flow_ml_min": q, "share_percent": 100 * q / total if total else None}
                     for i, (y, area, q) in enumerate(zip(centers, areas, flows))],
    }


def compute_for_run(run_dir, run):
    """Compute or load cached path-pressure JSON for one completed FlowForm run."""
    setup = run.get("setup") or {}
    serpentine = setup.get("serpentine")
    if not serpentine:
        return {
            "supported": False,
            "reason": "사행 유로 생성기로 만든 형상만 경로 압력 분포를 지원합니다. 가져온 STEP이나 직접 그린 형상은 중심선 정보가 없어 표시하지 않습니다.",
        }
    if run.get("status") != "complete" or run.get("mesh_only"):
        return {
            "supported": False,
            "reason": "완료된 유동해석 결과에서만 경로 압력 분포를 계산합니다.",
        }

    run_dir = Path(run_dir)
    cache_path = run_dir / "path_pressure.json"
    if cache_path.is_file():
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
            if cached.get("cache_version") == CACHE_VERSION and cached.get("supported"):
                return cached
        except (OSError, ValueError):
            pass

    case = run_dir / "case"
    summary, _ = cfd_case.read_results(case)
    instant = summary["time_directory"]
    cells = summary["cells"]
    rho = float(setup["rho"])
    mu = float(setup["mu"])
    mesh = flow_contours.load(case, instant, rho, cells, False)
    pressures_pa = flow_contours.field_data(mesh, "pressure")[0]
    time_dir = case / instant
    centers_mm = _read_cell_centers_mm(case, time_dir, cells, mesh)

    # Actual volumetric flow rate (m³/s): prefer summary inlet_flow_ml_min, else inlet_speed_m_s * area.
    flow_ml_min = summary.get("inlet_flow_ml_min")
    if flow_ml_min is not None:
        flow_m3_s = float(flow_ml_min) * 1e-6 / 60.0
    else:
        area_mm2 = (setup.get("inlet") or {}).get("area_mm2")
        if area_mm2 is None:
            area_mm2 = json.loads((case / "mesh.json").read_text(encoding="utf-8")).get("inlet_area_mm2", 0.0)
        flow_m3_s = float(setup.get("inlet_speed_m_s", 0.0)) * float(area_mm2) * 1e-6

    result = analyze_field(
        centers_mm,
        pressures_pa,
        serpentine,
        rho=rho,
        mu=mu,
        flow_m3_s=flow_m3_s,
        mesh_size_mm=setup.get("mesh_size_mm", 0.05),
        dp_total_pa=summary.get("pressure_drop_pa"),
        p_inlet_pa=summary.get("inlet_pressure_pa"),
        p_outlet_pa=summary.get("outlet_pressure_pa"),
    )
    if serpentine.get("manifold") in ("u", "z"):
        try:
            result["channel_distribution"] = parallel_distribution(case, setup, summary)
        except (OSError, KeyError, TypeError, ValueError) as error:
            result["channel_distribution_error"] = str(error)
    tmp = cache_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    tmp.replace(cache_path)
    return result
