"""Generate a volume mesh for the selected CAD fluid region."""

import argparse
import json
import math
import os
from pathlib import Path
from flow_setup import DEFAULT_MESH_METHOD, HEX_MESH_METHODS, SNAPPY_METHOD, require_mesh_method


# Gmsh tetrahedra and swept hexahedra (check-only or legacy methods) keep the
# one-core limits. Hex Dominant (snappyHexMesh), the standard mesh, is solved on
# every core (flow_setup.solver_processes) and allows SNAPPY_MAX_CELLS. Measured
# 2026-11-30 at 1,617,421 cells (tools/bench/big.sh, i5-12400F, WSL 15 GB):
# snappyHexMesh 186 s and 2.3 GB, 6-process steady 1.8 s per iteration and 2.1 GB,
# then in the app's Python: analysis 26 s, contours 19 s, each mesh preview 15 s,
# peak 3.8 GB. MAX_CELLS is the largest mesh any reader accepts.
TETRA_MAX_CELLS = 500_000
ESTIMATED_CELL_LIMIT = 300_000
SNAPPY_MAX_CELLS = 3_500_000
# Background hexahedra before curvature refinement and layers, which add cells.
SNAPPY_ESTIMATED_CELL_LIMIT = 3_000_000
MAX_CELLS = SNAPPY_MAX_CELLS
PATCH_IDS = {"inlet": 1, "outlet": 2, "walls": 3, "slip": 5, "freestream": 6, "movingGround": 7}


def positive_number(value, label):
    if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
        raise ValueError(f"{label} 값은 0보다 큰 유한한 수여야 합니다.")
    return value


def coordinates(values, expected):
    if not isinstance(values, list) or len(values) != expected or any(
        type(value) not in (int, float) or not math.isfinite(value) for value in values
    ):
        raise ValueError("입출구 면 좌표가 올바르지 않습니다.")
    return values


def near_coordinates(first, second, tolerance):
    return all(
        math.isclose(left, right, abs_tol=tolerance, rel_tol=1e-10)
        for left, right in zip(first, second)
    )


def match_face(gmsh, surfaces, descriptor, label):
    center = coordinates(descriptor["center_mm"], 3)
    bounds = coordinates(descriptor["bounds_mm"], 6)
    area = positive_number(descriptor["area_mm2"], f"{label} 면적")
    occ = gmsh.model.occ
    matches = [
        tag for tag in surfaces
        if gmsh.model.getType(2, tag) == "Plane"
        and near_coordinates(center, occ.getCenterOfMass(2, tag), 1e-5)
        and math.isclose(area, occ.getMass(2, tag), abs_tol=1e-9, rel_tol=1e-5)
    ]
    if len(matches) > 1:
        matches = [
            tag for tag in matches
            if near_coordinates(bounds, occ.getBoundingBox(2, tag), 1e-4)
        ]
    if len(matches) != 1:
        raise ValueError(f"STEP에서 {label} 면을 하나로 찾지 못했습니다. CAD에서 경계면을 다시 선택하세요.")
    return matches[0]


def match_wall(gmsh, surfaces, descriptor):
    """The wall, flat or curved, with this centroid and area: spline faces integrate a little differently here."""
    occ, center = gmsh.model.occ, coordinates(descriptor["center_mm"], 3)
    area = positive_number(descriptor["area_mm2"], "세분화 면 면적")
    near = 1e-3 * math.sqrt(area)
    matches = [tag for tag in surfaces if math.isclose(area, occ.getMass(2, tag), rel_tol=1e-3)
               and math.dist(center, occ.getCenterOfMass(2, tag)) <= near]
    if len(matches) != 1:
        raise ValueError("STEP에서 더 촘촘하게 할 면을 하나로 찾지 못했습니다. 메쉬 설정에서 세분화 면을 다시 선택하세요.")
    return matches[0]


def elements(gmsh, dimension, tag, element_type):
    types, labels, _ = gmsh.model.mesh.getElements(dimension, tag)
    if len(types) != 1 or types[0] != element_type or not len(labels[0]):
        raise ValueError("생성된 메쉬에 필요한 선형 삼각형 또는 사면체가 없습니다.")
    return labels[0]


def configure(gmsh, size):
    # Generate in CAD millimetres to preserve OCC tolerances. Export in metres for OpenFOAM.
    settings = {
        "General.NumThreads": 1,
        "Mesh.Algorithm": 6,
        "Mesh.Algorithm3D": 1,
        "Mesh.ElementOrder": 1,
        "Mesh.MeshSizeFromPoints": 0,
        "Mesh.MeshSizeFromCurvature": 24,
        "Mesh.MeshSizeMin": size / 4,
        "Mesh.MeshSizeMax": size,
        "Mesh.MshFileVersion": 2.2,
        "Mesh.Binary": 0,
        "Mesh.SaveAll": 0,
        "Mesh.ScalingFactor": 1e-3,
    }
    for name, value in settings.items():
        gmsh.option.setNumber(name, value)
    gmsh.option.setString("Geometry.OCCTargetUnit", "MM")


def build_mesh(gmsh, setup):
    method = require_mesh_method(setup.get("mesh_method", DEFAULT_MESH_METHOD))
    size = positive_number(setup["mesh_mm"], "메쉬 크기")
    configure(gmsh, size)
    gmsh.model.add("fluid_domain")
    occ = gmsh.model.occ
    occ.importShapes("domain.step")
    occ.synchronize()
    volumes = gmsh.model.getEntities(3)
    if len(volumes) != 1:
        raise ValueError("하나로 연결된 유체 체적만 메쉬화할 수 있습니다.")
    _, volume = volumes[0]
    boundaries = gmsh.model.getBoundary(volumes, oriented=False)
    surfaces = [tag for dimension, tag in boundaries if dimension == 2]

    inlet = match_face(gmsh, surfaces, setup["inlet"], "입구")
    outlet = match_face(gmsh, surfaces, setup["outlet"], "출구")
    if inlet == outlet:
        raise ValueError("입구와 출구는 서로 다른 면이어야 합니다.")
    used_tags = {inlet, outlet}

    def match_role_faces(key, label):
        tags = []
        for face in setup.get(key) or ():
            tag = match_face(gmsh, surfaces, face, label)
            if tag in used_tags:
                raise ValueError(f"{label}은(는) 입구·출구 및 다른 경계 역할과 다른 면이어야 합니다.")
            used_tags.add(tag)
            tags.append(tag)
        return tags

    slip_tags = match_role_faces("slip_faces", "미끄럼 외벽")
    freestream_tags = match_role_faces("freestream_faces", "자유류 경계")
    moving_ground_tags = match_role_faces("moving_ground_faces", "움직이는 바닥")
    if method == SNAPPY_METHOD:
        refined = {match_wall(gmsh, surfaces, face) for face in setup.get("refined_faces") or ()}
        if refined & used_tags:
            raise ValueError("세분화 면은 입구·출구와 다른 경계 역할이 아닌 벽이어야 합니다.")
        return snappy_surface(gmsh, volume, surfaces, inlet, outlet, size,
                              setup.get("curvature_refinement", 0),
                              target=setup.get("surface_refinement_target", "curved"),
                              slip=slip_tags, freestream=freestream_tags,
                              moving_ground=moving_ground_tags, refined=refined)
    if method in HEX_MESH_METHODS:
        from cfd_sweep import generate
        return generate(gmsh, {**setup, "mesh_method": method}, surfaces, volume, inlet, outlet,
                        size, ESTIMATED_CELL_LIMIT)
    special = set(slip_tags) | set(freestream_tags) | set(moving_ground_tags)
    walls = [tag for tag in surfaces if tag not in (inlet, outlet) and tag not in special]
    if not walls and not moving_ground_tags:
        raise ValueError("입구·출구·외벽 외에 최소 1개 이상의 벽면이 필요합니다.")

    volume_mm3 = positive_number(occ.getMass(3, volume), "유체 체적")
    area_mm2 = sum(occ.getMass(2, tag) for tag in surfaces)
    # A tetrahedron with edge h occupies about h³/8. Bound surface work separately
    # for thin shapes where the volume alone understates the mesh cost.
    if 8 * volume_mm3 / size**3 + 4 * area_mm2 / size**2 > ESTIMATED_CELL_LIMIT:
        raise ValueError("예상 메쉬 수가 너무 큽니다. 목표 메쉬 길이(mm)를 키우세요.")

    patches = {"inlet": [inlet], "outlet": [outlet]}
    if walls:
        patches["walls"] = walls
    if slip_tags:
        patches["slip"] = slip_tags
    if freestream_tags:
        patches["freestream"] = freestream_tags
    if moving_ground_tags:
        patches["movingGround"] = moving_ground_tags
    for name, tags in patches.items():
        gmsh.model.addPhysicalGroup(2, tags, PATCH_IDS[name], name)
    gmsh.model.addPhysicalGroup(3, [volume], 4, "fluid")
    if method == "tetra-hxt":
        gmsh.option.setNumber("Mesh.Algorithm3D", 10)
    gmsh.model.mesh.generate(3)

    tetrahedra = elements(gmsh, 3, volume, 4)
    if len(tetrahedra) > TETRA_MAX_CELLS:
        raise ValueError(f"사면체 메쉬가 {TETRA_MAX_CELLS:,}셀을 넘어 저장할 수 없습니다. 목표 메쉬 길이(mm)를 키우거나, "
                         "더 큰 메쉬는 Hex Dominant를 쓰세요.")
    patch_faces = {
        name: sum(len(elements(gmsh, 2, tag, 2)) for tag in tags)
        for name, tags in patches.items()
    }
    quality = float(min(gmsh.model.mesh.getElementQualities(tetrahedra, "minSICN")))
    if not math.isfinite(quality) or quality <= 0:
        raise ValueError("품질 지표가 0 이하인 사면체가 있습니다. 메쉬 크기나 형상을 조정하세요.")
    gmsh.write("domain.msh")
    return {
        "method": method,
        "mesh_mm": size,
        "cells": len(tetrahedra),
        "nodes": len(gmsh.model.mesh.getNodes()[0]),
        "patch_faces": patch_faces,
        "inlet_area_mm2": occ.getMass(2, inlet),
        "outlet_area_mm2": occ.getMass(2, outlet),
        "volume_mm3": volume_mm3,
        "quality_min_sicn": quality,
    }


def _sample_inside_point(gmsh, volume, bounds, size):
    """Find a point strictly inside `volume` via OCC point-in-solid checks.

    Used when Gmsh's coarse 3D tetrahedralization fails (e.g. tangent or thin
    features causing PLC intersection errors) even though the 2D STL succeeded.
    """
    xmin, ymin, zmin, xmax, ymax, zmax = bounds
    spans = (xmax - xmin, ymax - ymin, zmax - zmin)
    min_span = min(spans)
    margin = min(max(size * 0.25, 1e-4), min_span * 0.1)

    def strictly_inside(pt, eps):
        if not gmsh.model.isInside(3, volume, pt):
            return False
        if eps <= 0:
            return True
        x, y, z = pt
        return all(
            gmsh.model.isInside(3, volume, neighbor)
            for neighbor in (
                (x + eps, y, z), (x - eps, y, z),
                (x, y + eps, z), (x, y - eps, z),
                (x, y, z + eps), (x, y, z - eps),
            )
        )

    com = list(gmsh.model.occ.getCenterOfMass(3, volume))
    if strictly_inside(com, margin):
        return com

    for divisions in (5, 9, 15):
        best_pt, best_clearance = None, -1.0
        for ix in range(1, divisions):
            x = xmin + spans[0] * ix / divisions
            for iy in range(1, divisions):
                y = ymin + spans[1] * iy / divisions
                for iz in range(1, divisions):
                    z = zmin + spans[2] * iz / divisions
                    pt = [x, y, z]
                    if not strictly_inside(pt, margin if divisions < 15 else 0.0):
                        continue
                    clearance = min(x - xmin, xmax - x, y - ymin, ymax - y, z - zmin, zmax - z)
                    if clearance > best_clearance:
                        best_clearance, best_pt = clearance, pt
        if best_pt is not None:
            return best_pt
    raise ValueError("유체 체적 안쪽 점을 찾지 못했습니다. 형상을 확인하세요.")


def _is_interior_face(gmsh, tag, bounds):
    """True when a wall face does not lie flat on the outer 6 faces of the fluid bounding box."""
    xmin, ymin, zmin, xmax, ymax, zmax = bounds
    fx0, fy0, fz0, fx1, fy1, fz1 = gmsh.model.getBoundingBox(2, tag)
    tol = max(1e-3, max(xmax - xmin, ymax - ymin, zmax - zmin) * 1e-4)
    on_outer = (
        (abs(fx0 - xmin) <= tol and abs(fx1 - xmin) <= tol)
        or (abs(fx0 - xmax) <= tol and abs(fx1 - xmax) <= tol)
        or (abs(fy0 - ymin) <= tol and abs(fy1 - ymin) <= tol)
        or (abs(fy0 - ymax) <= tol and abs(fy1 - ymax) <= tol)
        or (abs(fz0 - zmin) <= tol and abs(fz1 - zmin) <= tol)
        or (abs(fz0 - zmax) <= tol and abs(fz1 - zmax) <= tol)
    )
    return not on_outer


def snappy_surface(gmsh, volume, surfaces, inlet, outlet, size, refinement, target="curved",
                   slip=(), freestream=(), moving_ground=(), refined=()):
    """Named STL surface (metres) and an inside point for snappyHexMesh.

    The STL has one solid per port (inlet, outlet, optional slip/freestream),
    optional movingGround wall, outer flat walls ('walls'), optional interior
    body flat walls ('walls_body'), and one solid per curved wall ('walls_curve_*').
    refined: walls to mesh one level finer; a flat one gets a solid of its own ('walls_flat_*').
    """
    occ = gmsh.model.occ
    slip_set = set(slip or ())
    free_set = set(freestream or ())
    mg_set = set(moving_ground or ())
    excluded = {inlet, outlet} | slip_set | free_set | mg_set
    walls = [tag for tag in surfaces if tag not in excluded]
    if not walls and not mg_set:
        raise ValueError("입구·출구·외벽 외에 최소 1개 이상의 벽면이 필요합니다.")
    volume_mm3 = positive_number(occ.getMass(3, volume), "유체 체적")
    if volume_mm3 / size**3 > SNAPPY_ESTIMATED_CELL_LIMIT:
        raise ValueError(f"예상 셀 수가 Hex Dominant 상한({SNAPPY_ESTIMATED_CELL_LIMIT:,}셀, 경계층 전)을 넘습니다. "
                         "목표 메쉬 길이(mm)를 키우세요.")
    bounds = list(gmsh.model.getBoundingBox(3, volume))
    types = {tag: gmsh.model.getType(2, tag) for tag in sorted(walls)}
    interior = {tag: _is_interior_face(gmsh, tag, bounds) for tag in sorted(walls)}
    outer_planar = [tag for tag, kind in types.items() if kind == "Plane" and not interior[tag] and tag not in refined]
    body_planar = [tag for tag, kind in types.items() if kind == "Plane" and interior[tag] and tag not in refined]
    curved = [tag for tag, kind in types.items() if kind != "Plane"]
    regions = {}
    groups = {"inlet": [inlet], "outlet": [outlet]}
    if slip_set:
        groups["slip"] = sorted(slip_set)
    if free_set:
        groups["freestream"] = sorted(free_set)
    if mg_set:
        groups["movingGround"] = sorted(mg_set)
        regions["movingGround"] = {"kind": "planar", "interior": False, "moving_ground": True}
    if outer_planar:
        groups["walls"] = outer_planar
        regions["walls"] = {"kind": "planar", "interior": False}
    if body_planar:
        groups["walls_body"] = body_planar
        regions["walls_body"] = {"kind": "planar", "interior": True}
    for index, tag in enumerate(curved, 1):
        name = f"walls_curve_{index}"
        groups[name] = [tag]
        regions[name] = {"kind": "curved", "interior": interior[tag], "surface_type": types[tag],
                         "center_mm": list(occ.getCenterOfMass(2, tag)), **({"refined": True} if tag in refined else {})}
    for index, tag in enumerate((tag for tag in sorted(refined) if types[tag] == "Plane"), 1):
        name = f"walls_flat_{index}"
        groups[name] = [tag]
        regions[name] = {"kind": "planar", "interior": interior[tag], "refined": True,
                         "center_mm": list(occ.getCenterOfMass(2, tag))}
    for number, (name, tags) in enumerate(groups.items(), 1):
        gmsh.model.addPhysicalGroup(2, tags, number, name)
    gmsh.model.addPhysicalGroup(3, [volume], 4, "fluid")
    # Surface triangles follow the target size and refinement; the volume mesh
    # only has to find an inside point, so it may be coarse.
    gmsh.option.setNumber("Mesh.MeshSizeMax", size)
    if refined or refinement and (curved or target in ("interior", "all")):
        # Not one level more for `refined`: the size applies to every face, and a car's STL grew to 570 MB.
        scale = 2 ** max(refinement, 1)
        if curved:
            gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 24 * scale)
        gmsh.option.setNumber("Mesh.MeshSizeMin", size / (4 * scale))
    gmsh.model.mesh.generate(2)
    gmsh.option.setNumber("Mesh.StlOneSolidPerSurface", 2)
    gmsh.write("domain.stl")
    inside = None
    try:
        gmsh.option.setNumber("Mesh.MeshSizeMax", 4 * size)
        gmsh.model.mesh.generate(3)
        _, labels, nodes = gmsh.model.mesh.getElements(3, volume)
        if len(labels) and len(labels[0]):
            tags, coordinates, _ = gmsh.model.mesh.getNodes()
            position = {int(tag): coordinates[3 * i:3 * i + 3] for i, tag in enumerate(tags)}
            best = -1.0
            corners = list(map(int, nodes[0]))
            for start in range(0, len(corners), 4):
                a, b, c, d = (position[node] for node in corners[start:start + 4])
                u, v, w = ([p - q for p, q in zip(point, a)] for point in (b, c, d))
                size6 = abs(u[0] * (v[1] * w[2] - v[2] * w[1]) - u[1] * (v[0] * w[2] - v[2] * w[0]) + u[2] * (v[0] * w[1] - v[1] * w[0]))
                if size6 > best:
                    best, inside = size6, [sum(axis) / 4 for axis in zip(a, b, c, d)]
    except Exception:
        inside = None
    if inside is None:
        inside = _sample_inside_point(gmsh, volume, bounds, size)
    return {
        "method": SNAPPY_METHOD,
        "mesh_mm": size,
        # Until snappyHexMesh runs: about one hexahedron per target cube.
        "cells": max(1, round(volume_mm3 / size**3)),
        "cells_estimated": True,
        "inside_mm": inside,
        "bounds_mm": bounds,
        "inlet_area_mm2": occ.getMass(2, inlet),
        "outlet_area_mm2": occ.getMass(2, outlet),
        "volume_mm3": volume_mm3,
        "wall_regions": regions,
        "has_slip": bool(slip_set),
        "has_freestream": bool(free_set),
        "has_moving_ground": bool(mg_set),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case_dir", type=Path)
    args = parser.parse_args()
    try:
        import gmsh
    except (ImportError, OSError) as error:
        parser.exit(1, f"Gmsh를 불러올 수 없습니다. README의 설치 방법을 확인하세요. {error}\n")

    try:
        os.chdir(args.case_dir)
        setup = json.loads(Path("setup.json").read_text(encoding="utf-8"))
        gmsh.initialize([], readConfigFiles=False)
        try:
            report = build_mesh(gmsh, setup)
            Path("mesh.json").write_text(
                json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf-8",
            )
        finally:
            gmsh.finalize()
    except Exception as error:
        # Gmsh exposes C++ API failures as plain Python Exception objects.
        parser.exit(1, f"유체 체적의 메쉬 생성에 실패했습니다. {error}\n")


if __name__ == "__main__":
    main()
