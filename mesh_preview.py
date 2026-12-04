"""Read boundary polygons and cell cross-sections from a saved Gmsh mesh."""

import math
from functools import lru_cache
from itertools import combinations
from pathlib import Path

import numpy as np

from cfd_mesh import MAX_CELLS


PATCH_NAMES = ("inlet", "outlet", "walls")
OPTIONAL_PATCH_NAMES = ("slip", "freestream", "movingGround", "body")
PATCH_LIMITS = {"inlet": 30_000, "outlet": 30_000, "walls": 160_000, "slip": 60_000, "freestream": 60_000, "movingGround": 60_000, "body": 160_000}
SECTION_LIMIT = 80_000
TET_EDGES = tuple(combinations(range(4), 2))
HEX_EDGES = (
    (0, 1), (1, 2), (2, 3), (3, 0), (4, 5), (5, 6), (6, 7), (7, 4),
    (0, 4), (1, 5), (2, 6), (3, 7),
)
PRISM_EDGES = ((0, 1), (1, 2), (2, 0), (3, 4), (4, 5), (5, 3), (0, 3), (1, 4), (2, 5))
VOLUME_EDGES = {4: TET_EDGES, 5: HEX_EDGES, 6: PRISM_EDGES}
ELEMENT_SIZES = {2: {2: 3, 3: 4}, 3: {4: 4, 5: 8, 6: 6}}


class PreviewSample:
    """Keep a bounded, evenly spaced subset in source order."""

    def __init__(self, limit):
        self.limit = limit
        self.items = []
        self.count = 0
        self.stride = 1

    def append(self, item):
        if self.count % self.stride == 0:
            self.items.append(item)
            if len(self.items) > self.limit:
                self.stride *= 2
                del self.items[1::2]
        self.count += 1

    @property
    def truncated(self):
        return self.stride > 1


def expect(source, marker):
    if source.readline().strip() != marker:
        raise ValueError(marker)


def read_count(source, limit):
    count = int(source.readline())
    if not 0 < count <= limit:
        raise ValueError("section count")
    return count


def read_groups(source):
    expect(source, "$PhysicalNames")
    groups = {}
    for _ in range(read_count(source, 4)):
        dimension, label, quoted = source.readline().split()
        group = (int(dimension), quoted.strip('"'))
        if int(label) in groups:
            raise ValueError("duplicate group")
        groups[int(label)] = group
    expect(source, "$EndPhysicalNames")
    required = {(2, name) for name in PATCH_NAMES} | {(3, "fluid")}
    allowed = required | {(2, name) for name in OPTIONAL_PATCH_NAMES}
    found = set(groups.values())
    if not required <= found or not found <= allowed:
        raise ValueError("boundary names")
    return groups


def read_points(source):
    expect(source, "$Nodes")
    points = {}
    low, high = [math.inf] * 3, [-math.inf] * 3
    for _ in range(read_count(source, 4 * MAX_CELLS)):
        label, *coordinates = source.readline().split()
        label = int(label)
        point = tuple(1000 * float(value) for value in coordinates)
        if label < 1 or label in points or len(point) != 3 or not all(map(math.isfinite, point)):
            raise ValueError("node coordinates")
        points[label] = point
        for axis, position in enumerate(point):
            low[axis] = min(low[axis], position)
            high[axis] = max(high[axis], position)
    expect(source, "$EndNodes")
    if any(a >= b for a, b in zip(low, high)):
        raise ValueError("mesh bounds")
    return points, low + high


def cut_polygon(nodes, edges, points, offsets, axis, position, epsilon):
    distances = [offsets[label] for label in nodes]
    if min(distances) > 0 or max(distances) < 0:
        return None

    vertices = {}
    for label, distance in zip(nodes, distances):
        if distance == 0:
            point = list(points[label])
            point[axis] = position
            vertices[(label, label)] = point
    for first, second in edges:
        a, b = distances[first], distances[second]
        if not (a < 0 < b or b < 0 < a):
            continue
        first_id, second_id = nodes[first], nodes[second]
        blend = a / (a - b)
        point = [x + (y - x) * blend for x, y in zip(points[first_id], points[second_id])]
        point[axis] = position
        vertices[tuple(sorted((first_id, second_id)))] = point
    if len(vertices) < 3:
        return None

    u, v = (index for index in range(3) if index != axis)
    center_u = math.fsum(point[u] for point in vertices.values()) / len(vertices)
    center_v = math.fsum(point[v] for point in vertices.values()) / len(vertices)
    ordered = sorted(vertices.items(), key=lambda item: math.atan2(item[1][v] - center_v, item[1][u] - center_u))
    local = [(point[u] - center_u, point[v] - center_v) for _, point in ordered]
    area_twice = math.fsum(x * d - y * c for (x, y), (c, d) in zip(local, local[1:] + local[:1]))
    if area_twice <= epsilon * epsilon:
        return None
    return ordered


def read_elements(source, groups, points, bounds, axis, fraction, clip=False):
    """Boundary faces (with their CAD surface tag as the region) and section cells.

    With clip, a section also keeps the boundary faces wholly on the low side
    of the cutting plane, so objects inside the fluid show behind the section.
    """
    active_names = PATCH_NAMES + tuple(name for name in OPTIONAL_PATCH_NAMES if (2, name) in groups.values())
    patch_samples = {name: PreviewSample(PATCH_LIMITS[name]) for name in active_names}
    section_sample = PreviewSample(SECTION_LIMIT)
    position = None
    if axis is not None:
        low, high = bounds[axis], bounds[axis + 3]
        position = low + (high - low) * fraction
        epsilon = max((high - low) * 1e-12, math.ulp(position) * 8)
        offsets = {}
        for label, point in points.items():
            distance = point[axis] - position
            offsets[label] = distance if abs(distance) > epsilon else 0

    expect(source, "$Elements")
    coplanar = set()
    cells = {"tetrahedra": 0, "hexahedra": 0}
    for _ in range(read_count(source, 5 * MAX_CELLS)):
        row = [int(value) for value in source.readline().split()]
        label, kind, tag_count = row[:3]
        dimension, name = groups[row[3]]
        nodes = tuple(row[3 + tag_count:])
        if (label < 1 or tag_count < 1 or len(nodes) != ELEMENT_SIZES[dimension].get(kind)
                or len(set(nodes)) != len(nodes) or any(node not in points for node in nodes)):
            raise ValueError("element nodes")
        if dimension == 2:
            # Gmsh's second tag is the CAD surface the triangle came from.
            region = row[4] if tag_count >= 2 else 0
            if axis is None:
                patch_samples[name].append((nodes, region))
            elif clip and all(offsets[node] <= 0 for node in nodes):
                patch_samples[name].append((nodes, region))
            continue

        key = {4: "tetrahedra", 5: "hexahedra", 6: "prisms"}[kind]
        cells[key] = cells.get(key, 0) + 1
        if axis is None:
            continue
        polygon = cut_polygon(nodes, VOLUME_EDGES[kind], points, offsets, axis, position, epsilon)
        if polygon is None:
            continue
        # Exactly coplanar internal faces are shared by two adjacent cells.
        keys = tuple(sorted(key[0] for key, _ in polygon if key[0] == key[1]))
        if len(keys) == len(polygon):
            if keys in coplanar:
                continue
            coplanar.add(keys)
        section_sample.append(polygon)
    expect(source, "$EndElements")
    if not 0 < sum(cells.values()) <= MAX_CELLS or (axis is None and any(not sample.count for sample in patch_samples.values())):
        raise ValueError("missing boundary or cells")
    return patch_samples, section_sample, position, cells


def compact(points, bounds, patches, section, position, cells):
    point_indices, preview_points = {}, []

    def point_index(key, point):
        if key not in point_indices:
            point_indices[key] = len(preview_points)
            preview_points.append(point)
        return point_indices[key]

    # Patch samples hold (face nodes, region): region tells faces of one CAD
    # face (or one smooth wall area) apart so the viewer can hide them together.
    patch_polygons = {
        name: [tuple(point_index(label, points[label]) for label in polygon) for polygon, _ in sample.items]
        for name, sample in patches.items()
    }
    patch_regions = {name: [region for _, region in sample.items] for name, sample in patches.items()}
    section_triangles, section_edges = [], set()
    for polygon in section.items:
        indices = [point_index(key, point) for key, point in polygon]
        section_triangles.extend((indices[0], a, b) for a, b in zip(indices[1:], indices[2:]))
        section_edges.update(tuple(sorted((a, b))) for a, b in zip(indices, indices[1:] + indices[:1]))
    return {
        "bounds_mm": bounds, "points_mm": preview_points, "patches": patch_polygons, "patch_regions": patch_regions,
        "cell_counts": cells,
        "patch_counts": {name: sample.count for name, sample in patches.items()},
        "section": section_triangles, "section_edges": sorted(section_edges), "section_cells": section.count,
        "section_position_mm": position,
        "truncated": any(sample.truncated for sample in patches.values()) or (position is not None and section.truncated),
    }


def cell_kind(faces):
    sides = sorted(len(face) for face in faces)
    if sides == [4] * 6:
        return "hexahedra"
    if sides == [3, 3, 4, 4, 4]:
        return "prisms"
    if sides == [3] * 4:
        return "tetrahedra"
    return "polyhedra"


REGION_ANGLE_COS = math.cos(math.radians(30))


def smooth_regions(faces, points):
    """Region number per boundary face: neighbours sharing an edge join when their
    normals differ by less than 30°, so each flat wall or curved surface is one region."""
    parent = list(range(len(faces)))

    def root(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    normals = []
    for face in faces:
        origin = points[face[0]]
        total = [0.0, 0.0, 0.0]
        for a, b in zip(face[1:], face[2:]):
            u = [p - q for p, q in zip(points[a], origin)]
            v = [p - q for p, q in zip(points[b], origin)]
            cross = (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
            total = [t + c for t, c in zip(total, cross)]
        length = math.sqrt(sum(value * value for value in total)) or 1.0
        normals.append([value / length for value in total])
    edges = {}
    for index, face in enumerate(faces):
        for a, b in zip(face, (*face[1:], face[0])):
            edges.setdefault((a, b) if a < b else (b, a), []).append(index)
    for shared in edges.values():
        for other in shared[1:]:
            first = shared[0]
            if sum(x * y for x, y in zip(normals[first], normals[other])) >= REGION_ANGLE_COS:
                parent[root(other)] = root(first)
    numbers = {}
    return [numbers.setdefault(root(index), len(numbers) + 1) for index in range(len(faces))]


def cell_section_index(points, faces, owners, neighbours, cells):
    """Build per-cell face lists and axis-aligned cell bounds (mm) for fast slicing."""
    by_cell = [[] for _ in range(cells)]
    for index, cell in enumerate(owners):
        by_cell[cell].append(faces[index])
    for index, cell in enumerate(neighbours):
        by_cell[cell].append(faces[index])
    pts = np.asarray(points, dtype=np.float64)
    n_faces = len(faces)
    face_min = np.full((n_faces, 3), np.inf, dtype=np.float64)
    face_max = np.full((n_faces, 3), -np.inf, dtype=np.float64)
    if n_faces:
        lengths = np.fromiter((len(face) for face in faces), dtype=np.intp, count=n_faces)
        total_verts = int(lengths.sum())
        if total_verts:
            flat_nodes = np.fromiter((node for face in faces for node in face), dtype=np.intp, count=total_verts)
            flat_faces = np.repeat(np.arange(n_faces, dtype=np.intp), lengths)
            coords = pts[flat_nodes]
            np.minimum.at(face_min, flat_faces, coords)
            np.maximum.at(face_max, flat_faces, coords)
    cell_min = np.full((cells, 3), np.inf, dtype=np.float64)
    cell_max = np.full((cells, 3), -np.inf, dtype=np.float64)
    owners_arr = np.asarray(owners, dtype=np.intp)
    if owners_arr.size:
        np.minimum.at(cell_min, owners_arr, face_min)
        np.maximum.at(cell_max, owners_arr, face_max)
    neigh_arr = np.asarray(neighbours, dtype=np.intp)
    if neigh_arr.size:
        np.minimum.at(cell_min, neigh_arr, face_min[:neigh_arr.size])
        np.maximum.at(cell_max, neigh_arr, face_max[:neigh_arr.size])
    return by_cell, cell_min, cell_max


def _polymesh_stamp(mesh_dir):
    names = ("points", "faces", "owner", "neighbour", "boundary")
    stamps = []
    for name in names:
        stat = (mesh_dir / name).stat()
        stamps.append((stat.st_mtime_ns, stat.st_size))
    return tuple(stamps)


@lru_cache(maxsize=1)
def _load_polymesh(mesh_dir_str, stamp):
    import cfd_case  # Local: cfd_case is not needed for Gmsh previews.
    mesh_dir = Path(mesh_dir_str)
    patches = cfd_case.boundary_patches(mesh_dir / "boundary")
    owners, neighbours = (cfd_case.labels(mesh_dir / name) for name in ("owner", "neighbour"))
    points = [tuple(1000 * value for value in point) for point in cfd_case.mesh_points(mesh_dir)]
    faces = list(cfd_case.mesh_faces(mesh_dir, len(owners), len(points)))
    count = 1 + max(max(owners, default=-1), max(neighbours, default=-1))
    if not 0 < count <= MAX_CELLS:
        raise ValueError("저장된 OpenFOAM 메쉬의 셀 수가 올바르지 않습니다.")
    bounds = [min(axis_values) for axis_values in zip(*points)] + [max(axis_values) for axis_values in zip(*points)]
    by_cell, cell_min, cell_max = cell_section_index(points, faces, owners, neighbours, count)
    cells = {}
    for cell_faces in by_cell:
        kind = cell_kind(cell_faces)
        cells[kind] = cells.get(kind, 0) + 1
    return patches, points, bounds, faces, by_cell, cells, cell_min, cell_max


def preview_polymesh(mesh_dir, axis=None, fraction=0.5, clip=False):
    """The same preview from an OpenFOAM polyMesh (snappyHexMesh meshes have no Gmsh file)."""
    if axis is not None and axis not in ("x", "y", "z"):
        raise ValueError("단면 축은 X, Y 또는 Z입니다.")
    if type(fraction) not in (int, float) or not 0 <= fraction <= 1:
        raise ValueError("단면 위치는 0부터 1 사이여야 합니다.")
    mesh_dir = Path(mesh_dir)
    try:
        patches, points, bounds, faces, by_cell, cells, cell_min, cell_max = _load_polymesh(
            str(mesh_dir), _polymesh_stamp(mesh_dir)
        )
    except (ValueError, OSError) as error:
        raise ValueError("저장된 OpenFOAM 메쉬를 읽을 수 없습니다.") from error
    section, position, offsets = PreviewSample(SECTION_LIMIT), None, None
    index = "xyz".index(axis) if axis is not None else None
    epsilon = 0.0
    if axis is not None:
        low, high = bounds[index], bounds[index + 3]
        position = low + (high - low) * fraction
        epsilon = max((high - low) * 1e-12, math.ulp(position) * 8)
    active_names = tuple(name for name in (*PATCH_NAMES, *OPTIONAL_PATCH_NAMES) if patches.get(name, (0, 0))[1])
    patch_samples = {name: PreviewSample(PATCH_LIMITS[name]) for name in active_names}
    if axis is None or clip:
        if clip:
            offsets = [point[index] - position for point in points]
            offsets = [offset if abs(offset) > epsilon else 0 for offset in offsets]
        for name in active_names:
            start, size = patches[name]
            boundary = faces[start:start + size]
            for face, region in zip(boundary, smooth_regions(boundary, points)):
                if axis is None or all(offsets[node] <= 0 for node in face):
                    patch_samples[name].append((face, region))
    if axis is not None:
        candidates = np.flatnonzero((cell_min[:, index] <= position + epsilon) & (cell_max[:, index] >= position - epsilon))
        local_offsets = offsets if offsets is not None else {}
        coplanar = set()
        for cell_idx in candidates.tolist():
            cell_faces = by_cell[cell_idx]
            labels, edges = {}, set()
            for face in cell_faces:
                for node in face:
                    labels.setdefault(node, len(labels))
                    if offsets is None and node not in local_offsets:
                        off = points[node][index] - position
                        local_offsets[node] = off if abs(off) > epsilon else 0.0
                for a, b in zip(face, (*face[1:], face[0])):
                    edges.add(tuple(sorted((labels[a], labels[b]))))
            polygon = cut_polygon(tuple(labels), sorted(edges), points, local_offsets, index, position, epsilon)
            if polygon is None:
                continue
            keys = tuple(sorted(key[0] for key, _ in polygon if key[0] == key[1]))
            if len(keys) == len(polygon):
                if keys in coplanar:
                    continue
                coplanar.add(keys)
            section.append(polygon)
    return compact(points, bounds, patch_samples, section, position, cells)


def preview(path, axis=None, fraction=0.5, clip=False):
    """Return indexed boundary polygons and actual cell outlines in millimetres."""
    if axis is not None and axis not in ("x", "y", "z"):
        raise ValueError("단면 축은 X, Y 또는 Z입니다.")
    if type(fraction) not in (int, float) or not 0 <= fraction <= 1:
        raise ValueError("단면 위치는 0부터 1 사이여야 합니다.")
    axis_index = "xyz".index(axis) if axis is not None else None
    try:
        with Path(path).open(encoding="ascii") as source:
            expect(source, "$MeshFormat")
            if source.readline().split() != ["2.2", "0", "8"]:
                raise ValueError("MSH 2.2 ASCII required")
            expect(source, "$EndMeshFormat")
            groups = read_groups(source)
            points, bounds = read_points(source)
            patches, section, position, cells = read_elements(source, groups, points, bounds, axis_index, fraction, clip)
    except (ValueError, KeyError, IndexError, OverflowError) as error:
        raise ValueError("저장된 Gmsh 메쉬 파일을 읽을 수 없습니다.") from error
    return compact(points, bounds, patches, section, position, cells)
