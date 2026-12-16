"""Read boundary polygons and cell cross-sections from a saved Gmsh mesh."""

import json
import math
import struct
from dataclasses import dataclass
from functools import lru_cache
from itertools import combinations
from pathlib import Path

import numpy as np

from cfd_mesh import MAX_CELLS


PATCH_NAMES = ("inlet", "outlet", "walls")
OPTIONAL_PATCH_NAMES = ("slip", "freestream", "movingGround", "body")
PATCH_LIMITS = {"inlet": 30_000, "outlet": 30_000, "walls": 160_000, "slip": 60_000, "freestream": 60_000, "movingGround": 60_000, "body": 160_000}
SECTION_LIMIT = 80_000
DRAFT_SECTION_LIMIT = 8_000
TET_EDGES = tuple(combinations(range(4), 2))
HEX_EDGES = (
    (0, 1), (1, 2), (2, 3), (3, 0), (4, 5), (5, 6), (6, 7), (7, 4),
    (0, 4), (1, 5), (2, 6), (3, 7),
)
PRISM_EDGES = ((0, 1), (1, 2), (2, 0), (3, 4), (4, 5), (5, 3), (0, 3), (1, 4), (2, 5))
VOLUME_EDGES = {4: TET_EDGES, 5: HEX_EDGES, 6: PRISM_EDGES}
ELEMENT_SIZES = {2: {2: 3, 3: 4}, 3: {4: 4, 5: 8, 6: 6}}


@dataclass
class SectionResult:
    """Vectorized cross-section output with indexed float32 vertices."""
    points_f32: np.ndarray
    poly_offsets: np.ndarray
    poly_indices: np.ndarray
    cell_ids: np.ndarray
    count: int
    truncated: bool


@dataclass(eq=False)
class PolyMeshSectionIndex:
    """Precomputed face bounds and edge CSR for vectorized planar slicing."""
    pts: np.ndarray
    face_min: np.ndarray
    face_max: np.ndarray
    face_e_u: np.ndarray
    face_e_v: np.ndarray
    face_e_ptr: np.ndarray
    face_e_counts: np.ndarray
    owners: np.ndarray
    neighbours: np.ndarray
    n_neigh: int


def pack_binary_payload(meta, arrays):
    """Pack JSON metadata (4-byte aligned) followed by contiguous numeric arrays."""
    meta_bytes = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    pad = (-len(meta_bytes)) % 4
    parts = [struct.pack("<I", len(meta_bytes)), meta_bytes]
    if pad:
        parts.append(b"\x00" * pad)
    for array in arrays:
        if array.size:
            parts.append(np.ascontiguousarray(array).tobytes())
    return b"".join(parts)


def build_polymesh_section_index(points, faces, owners, neighbours, cells):
    """Build face-based CSR edge and bounding-box index for fast planar slicing."""
    pts = np.asarray(points, dtype=np.float64)
    n_faces = len(faces)
    face_min = np.full((n_faces, 3), np.inf, dtype=np.float64)
    face_max = np.full((n_faces, 3), -np.inf, dtype=np.float64)
    face_e_ptr = np.zeros(n_faces + 1, dtype=np.int32)
    if n_faces:
        lengths = np.fromiter((len(face) for face in faces), dtype=np.int32, count=n_faces)
        np.cumsum(lengths, out=face_e_ptr[1:])
        total_verts = int(face_e_ptr[-1])
        if total_verts:
            flat_nodes = np.fromiter((node for face in faces for node in face), dtype=np.int32, count=total_verts)
            flat_faces = np.repeat(np.arange(n_faces, dtype=np.int32), lengths)
            coords = pts[flat_nodes]
            np.minimum.at(face_min, flat_faces, coords)
            np.maximum.at(face_max, flat_faces, coords)
            next_idx = np.arange(total_verts, dtype=np.intp) + 1
            valid_faces = lengths > 0
            next_idx[face_e_ptr[1:][valid_faces] - 1] = face_e_ptr[:-1][valid_faces]
            next_nodes = flat_nodes[next_idx]
            face_e_u = np.minimum(flat_nodes, next_nodes)
            face_e_v = np.maximum(flat_nodes, next_nodes)
        else:
            face_e_u = np.empty(0, dtype=np.int32)
            face_e_v = np.empty(0, dtype=np.int32)
        face_e_counts = lengths
    else:
        face_e_u = np.empty(0, dtype=np.int32)
        face_e_v = np.empty(0, dtype=np.int32)
        face_e_counts = np.empty(0, dtype=np.int32)
    owners_arr = np.asarray(owners, dtype=np.int32)
    neigh_arr = np.asarray(neighbours, dtype=np.int32)
    return PolyMeshSectionIndex(
        pts=pts,
        face_min=face_min,
        face_max=face_max,
        face_e_u=face_e_u,
        face_e_v=face_e_v,
        face_e_ptr=face_e_ptr,
        face_e_counts=face_e_counts,
        owners=owners_arr,
        neighbours=neigh_arr,
        n_neigh=int(neigh_arr.size),
    )


def build_polymesh_section_index_csr(pts_mm, face_ptr, face_nodes, owners_arr, neigh_arr):
    """Build PolyMeshSectionIndex directly from CSR face arrays with zero Python loops."""
    n_faces = int(face_ptr.size) - 1
    lengths = face_ptr[1:] - face_ptr[:-1]
    face_min = np.full((n_faces, 3), np.inf, dtype=np.float64)
    face_max = np.full((n_faces, 3), -np.inf, dtype=np.float64)
    if n_faces and face_nodes.size:
        flat_faces = np.repeat(np.arange(n_faces, dtype=np.int32), lengths)
        coords = pts_mm[face_nodes]
        np.minimum.at(face_min, flat_faces, coords)
        np.maximum.at(face_max, flat_faces, coords)
        next_idx = np.arange(face_nodes.size, dtype=np.intp) + 1
        valid_faces = lengths > 0
        next_idx[face_ptr[1:][valid_faces] - 1] = face_ptr[:-1][valid_faces]
        next_nodes = face_nodes[next_idx]
        face_e_u = np.minimum(face_nodes, next_nodes)
        face_e_v = np.maximum(face_nodes, next_nodes)
    else:
        face_e_u = np.empty(0, dtype=np.int32)
        face_e_v = np.empty(0, dtype=np.int32)
    return PolyMeshSectionIndex(
        pts=pts_mm,
        face_min=face_min,
        face_max=face_max,
        face_e_u=face_e_u,
        face_e_v=face_e_v,
        face_e_ptr=face_ptr,
        face_e_counts=lengths,
        owners=owners_arr,
        neighbours=neigh_arr,
        n_neigh=int(neigh_arr.size),
    )


@dataclass(eq=False)
class SharedPolyMesh:
    """Cached polyMesh arrays shared between mesh_preview and flow_contours."""
    patches: dict
    pts_mm: np.ndarray
    bounds: list
    face_ptr: np.ndarray
    face_nodes: np.ndarray
    owners_arr: np.ndarray
    neighbours_arr: np.ndarray
    cells: int
    section_index: PolyMeshSectionIndex
    _points_list: object = None
    _faces_list: object = None
    _owners_list: object = None
    _neighbours_list: object = None
    _cell_counts: object = None
    _patch_regions: object = None

    def points_list(self):
        if self._points_list is None:
            self._points_list = list(map(tuple, self.pts_mm.tolist()))
        return self._points_list

    def faces_list(self):
        if self._faces_list is None:
            nodes_list = self.face_nodes.tolist()
            ptr_list = self.face_ptr.tolist()
            self._faces_list = [tuple(nodes_list[ptr_list[i]:ptr_list[i + 1]]) for i in range(len(ptr_list) - 1)]
        return self._faces_list

    def owners_list(self):
        if self._owners_list is None:
            self._owners_list = self.owners_arr.tolist()
        return self._owners_list

    def neighbours_list(self):
        if self._neighbours_list is None:
            self._neighbours_list = self.neighbours_arr.tolist()
        return self._neighbours_list

    def cell_counts(self):
        if self._cell_counts is None:
            lengths = (self.face_ptr[1:] - self.face_ptr[:-1]).astype(np.int64)
            n_neigh = int(self.neighbours_arr.size)
            n_faces = (
                np.bincount(self.owners_arr, minlength=self.cells)
                + np.bincount(self.neighbours_arr, minlength=self.cells)
            )
            n_verts = (
                np.bincount(self.owners_arr, weights=lengths, minlength=self.cells).astype(np.int64)
                + np.bincount(self.neighbours_arr, weights=lengths[:n_neigh], minlength=self.cells).astype(np.int64)
            )
            hex_cnt = int(np.count_nonzero((n_faces == 6) & (n_verts == 24)))
            prism_cnt = int(np.count_nonzero((n_faces == 5) & (n_verts == 18)))
            tet_cnt = int(np.count_nonzero((n_faces == 4) & (n_verts == 12)))
            poly_cnt = self.cells - hex_cnt - prism_cnt - tet_cnt
            counts = {}
            if hex_cnt:
                counts["hexahedra"] = hex_cnt
            if prism_cnt:
                counts["prisms"] = prism_cnt
            if tet_cnt:
                counts["tetrahedra"] = tet_cnt
            if poly_cnt:
                counts["polyhedra"] = poly_cnt
            self._cell_counts = counts
        return self._cell_counts

    def patch_regions(self):
        if self._patch_regions is None:
            pts = self.points_list()
            faces = self.faces_list()
            regions = {}
            for name in (*PATCH_NAMES, *OPTIONAL_PATCH_NAMES):
                start, size = self.patches.get(name, (0, 0))
                if size:
                    boundary = faces[start:start + size]
                    regions[name] = list(zip(boundary, smooth_regions(boundary, pts)))
            self._patch_regions = regions
        return self._patch_regions


def _empty_section_result():
    return SectionResult(
        points_f32=np.empty((0, 3), dtype=np.float32),
        poly_offsets=np.zeros(1, dtype=np.uint32),
        poly_indices=np.empty(0, dtype=np.uint32),
        cell_ids=np.empty(0, dtype=np.int32),
        count=0,
        truncated=False,
    )


def slice_polymesh_fast(index, axis, position, epsilon, limit=SECTION_LIMIT):
    """Vectorized planar slice across all polyMesh cells."""
    cand_faces = np.flatnonzero(
        (index.face_min[:, axis] <= position + epsilon) & (index.face_max[:, axis] >= position - epsilon)
    )
    if cand_faces.size == 0:
        return _empty_section_result()
    counts = index.face_e_counts[cand_faces]
    total_edges = int(counts.sum())
    if total_edges == 0:
        return _empty_section_result()
    starts = index.face_e_ptr[cand_faces]
    cum_counts = np.cumsum(counts, dtype=np.intp)
    edge_idx = np.repeat(starts, counts) + (np.arange(total_edges, dtype=np.intp) - np.repeat(cum_counts - counts, counts))
    edge_faces = np.repeat(cand_faces, counts)

    u = index.face_e_u[edge_idx]
    v = index.face_e_v[edge_idx]
    pts = index.pts
    n_pts = np.int64(pts.shape[0])
    du = pts[u, axis] - position
    dv = pts[v, axis] - position
    du = np.where(np.abs(du) > epsilon, du, 0.0)
    dv = np.where(np.abs(dv) > epsilon, dv, 0.0)

    m1 = du == 0.0
    m2 = dv == 0.0
    m3 = ((du < 0.0) & (dv > 0.0)) | ((du > 0.0) & (dv < 0.0))
    u1 = u[m1].astype(np.int64)
    v2 = v[m2].astype(np.int64)
    u3 = u[m3].astype(np.int64)
    v3 = v[m3].astype(np.int64)
    all_keys = np.concatenate((u1 * n_pts + u1, v2 * n_pts + v2, u3 * n_pts + v3))
    if all_keys.size == 0:
        return _empty_section_result()
    all_faces = np.concatenate((edge_faces[m1], edge_faces[m2], edge_faces[m3]))

    own_cells = index.owners[all_faces]
    is_internal = all_faces < index.n_neigh
    if is_internal.any():
        neigh_cells = index.neighbours[all_faces[is_internal]]
        cell_ids = np.concatenate((own_cells, neigh_cells))
        vert_keys = np.concatenate((all_keys, all_keys[is_internal]))
    else:
        cell_ids = own_cells
        vert_keys = all_keys

    order = np.lexsort((vert_keys, cell_ids))
    cell_ids = cell_ids[order]
    vert_keys = vert_keys[order]
    uniq = np.empty(cell_ids.size, dtype=bool)
    uniq[0] = True
    uniq[1:] = (cell_ids[1:] != cell_ids[:-1]) | (vert_keys[1:] != vert_keys[:-1])
    cell_ids = cell_ids[uniq]
    vert_keys = vert_keys[uniq]

    group_start = np.flatnonzero(np.concatenate(([True], cell_ids[1:] != cell_ids[:-1])))
    group_end = np.concatenate((group_start[1:], [cell_ids.size]))
    group_len = group_end - group_start
    keep_poly = group_len >= 3
    if not keep_poly.any():
        return _empty_section_result()
    poly_cells = cell_ids[group_start[keep_poly]]
    poly_lens = group_len[keep_poly]
    v_keys = vert_keys[np.repeat(keep_poly, group_len)]

    uniq_keys, inv_keys = np.unique(v_keys, return_inverse=True)
    ku = (uniq_keys // n_pts).astype(np.intp)
    kv = (uniq_keys % n_pts).astype(np.intp)
    is_node = ku == kv
    uniq_pts = np.empty((uniq_keys.size, 3), dtype=np.float64)
    if is_node.any():
        uniq_pts[is_node] = pts[ku[is_node]]
    edge_mask = ~is_node
    if edge_mask.any():
        eu = ku[edge_mask]
        ev = kv[edge_mask]
        ea = pts[eu, axis] - position
        eb = pts[ev, axis] - position
        blend = (ea / (ea - eb))[:, None]
        uniq_pts[edge_mask] = pts[eu] + (pts[ev] - pts[eu]) * blend
    uniq_pts[:, axis] = position

    u_ax, v_ax = (i for i in range(3) if i != axis)
    n_polys = poly_lens.size
    poly_starts = np.zeros(n_polys, dtype=np.intp)
    if n_polys > 1:
        np.cumsum(poly_lens[:-1], out=poly_starts[1:])
    poly_id = np.repeat(np.arange(n_polys, dtype=np.intp), poly_lens)
    pu = uniq_pts[inv_keys, u_ax]
    pv = uniq_pts[inv_keys, v_ax]
    cu = np.add.reduceat(pu, poly_starts) / poly_lens
    cv = np.add.reduceat(pv, poly_starts) / poly_lens
    lu = pu - cu[poly_id]
    lv = pv - cv[poly_id]
    angles = np.arctan2(lv, lu)
    sort_ord = np.lexsort((angles, poly_id))
    inv_keys = inv_keys[sort_ord]
    lu = lu[sort_ord]
    lv = lv[sort_ord]

    next_v = np.arange(inv_keys.size, dtype=np.intp) + 1
    next_v[poly_starts + poly_lens - 1] = poly_starts
    cross = lu * lv[next_v] - lv * lu[next_v]
    area_twice = np.add.reduceat(cross, poly_starts)
    valid_poly = area_twice > (epsilon * epsilon)
    if not valid_poly.any():
        return _empty_section_result()

    all_nodes_poly = np.logical_and.reduceat(is_node[inv_keys], poly_starts)
    coplanar_candidates = np.flatnonzero(valid_poly & all_nodes_poly)
    if coplanar_candidates.size:
        seen = set()
        for p in coplanar_candidates.tolist():
            s = int(poly_starts[p])
            e = s + int(poly_lens[p])
            key = tuple(sorted(int(ku[k]) for k in inv_keys[s:e]))
            if key in seen:
                valid_poly[p] = False
            else:
                seen.add(key)

    valid_idx = np.flatnonzero(valid_poly)
    total_count = int(valid_idx.size)
    if total_count == 0:
        return _empty_section_result()
    stride = 1
    while (total_count + stride - 1) // stride > limit:
        stride *= 2
    kept_idx = valid_idx[::stride]
    kept_lens = poly_lens[kept_idx]
    kept_cells = poly_cells[kept_idx].astype(np.int32)
    kept_starts = poly_starts[kept_idx]

    total_kept_verts = int(kept_lens.sum())
    cum_kept = np.cumsum(kept_lens, dtype=np.intp)
    kept_v_offsets = np.repeat(kept_starts, kept_lens) + (
        np.arange(total_kept_verts, dtype=np.intp) - np.repeat(cum_kept - kept_lens, kept_lens)
    )
    kept_inv = inv_keys[kept_v_offsets]
    used_uniq, final_indices = np.unique(kept_inv, return_inverse=True)
    points_f32 = uniq_pts[used_uniq].astype(np.float32)
    poly_offsets = np.zeros(kept_idx.size + 1, dtype=np.uint32)
    np.cumsum(kept_lens, out=poly_offsets[1:])
    poly_indices = final_indices.astype(np.uint32)
    return SectionResult(
        points_f32=points_f32,
        poly_offsets=poly_offsets,
        poly_indices=poly_indices,
        cell_ids=kept_cells,
        count=total_count,
        truncated=stride > 1,
    )


def polygons_to_tris_and_edges(poly_offsets, poly_indices):
    """Fan-triangulate section polygons and extract unique undirected edges."""
    n_polys = int(poly_offsets.size) - 1
    if n_polys <= 0:
        return np.empty(0, dtype=np.uint32), np.empty(0, dtype=np.uint32)
    lens = (poly_offsets[1:] - poly_offsets[:-1]).astype(np.intp)
    starts = poly_offsets[:-1].astype(np.intp)

    # Fan triangles (v0, vk, vk+1) for k in 1 .. len-2
    tri_counts = np.maximum(0, lens - 2)
    total_tris = int(tri_counts.sum())
    if total_tris:
        cum_tris = np.cumsum(tri_counts, dtype=np.intp)
        local_k = np.arange(total_tris, dtype=np.intp) - np.repeat(cum_tris - tri_counts, tri_counts) + 1
        tri_starts = np.repeat(starts, tri_counts)
        v0 = poly_indices[tri_starts]
        v1 = poly_indices[tri_starts + local_k]
        v2 = poly_indices[tri_starts + local_k + 1]
        tri_indices = np.empty(total_tris * 3, dtype=np.uint32)
        tri_indices[0::3] = v0
        tri_indices[1::3] = v1
        tri_indices[2::3] = v2
    else:
        tri_indices = np.empty(0, dtype=np.uint32)

    # Polygon edges (vi, vi+1) deduplicated as sorted pairs
    total_edges = int(lens.sum())
    if total_edges:
        next_pos = np.arange(total_edges, dtype=np.intp) + 1
        next_pos[starts + lens - 1] = starts
        ea = poly_indices
        eb = poly_indices[next_pos]
        lo = np.minimum(ea, eb).astype(np.uint64)
        hi = np.maximum(ea, eb).astype(np.uint64)
        packed = np.unique((lo << np.uint64(32)) | hi)
        edge_indices = np.empty(packed.size * 2, dtype=np.uint32)
        edge_indices[0::2] = (packed >> np.uint64(32)).astype(np.uint32)
        edge_indices[1::2] = (packed & np.uint64(0xFFFFFFFF)).astype(np.uint32)
    else:
        edge_indices = np.empty(0, dtype=np.uint32)
    return tri_indices, edge_indices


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
def load_shared_polymesh(mesh_dir_str, stamp):
    import cfd_case  # Local: cfd_case is not needed for Gmsh previews.
    mesh_dir = Path(mesh_dir_str)
    patches = cfd_case.boundary_patches(mesh_dir / "boundary")
    owners_arr = cfd_case.labels_array(mesh_dir / "owner")
    neighbours_arr = cfd_case.labels_array(mesh_dir / "neighbour")
    count = 1 + max(int(owners_arr.max()) if owners_arr.size else -1, int(neighbours_arr.max()) if neighbours_arr.size else -1)
    if not 0 < count <= MAX_CELLS or neighbours_arr.size >= owners_arr.size:
        raise ValueError("저장된 OpenFOAM 메쉬의 셀 수가 올바르지 않습니다.")
    pts_mm = cfd_case.mesh_points_array(mesh_dir) * 1000.0
    if pts_mm.shape[0] == 0:
        raise ValueError("OpenFOAM 메쉬 범위를 읽을 수 없습니다.")
    bounds = pts_mm.min(axis=0).tolist() + pts_mm.max(axis=0).tolist()
    if len(bounds) != 6 or any(not math.isfinite(value) for value in bounds):
        raise ValueError("OpenFOAM 메쉬 범위를 읽을 수 없습니다.")
    face_ptr, face_nodes = cfd_case.mesh_faces_csr(mesh_dir, int(owners_arr.size), int(pts_mm.shape[0]))
    coverage = sorted((start, start + size) for start, size in patches.values() if size)
    if (not coverage or coverage[0][0] != int(neighbours_arr.size) or coverage[-1][1] != int(owners_arr.size)
            or any(first[1] != second[0] for first, second in zip(coverage, coverage[1:]))):
        raise ValueError("OpenFOAM 외곽 메쉬 면이 경계 패치와 일치하지 않습니다.")
    section_index = build_polymesh_section_index_csr(pts_mm, face_ptr, face_nodes, owners_arr, neighbours_arr)
    return SharedPolyMesh(
        patches=patches,
        pts_mm=pts_mm,
        bounds=bounds,
        face_ptr=face_ptr,
        face_nodes=face_nodes,
        owners_arr=owners_arr,
        neighbours_arr=neighbours_arr,
        cells=count,
        section_index=section_index,
    )


def _load_polymesh(mesh_dir_str, stamp):
    shared = load_shared_polymesh(mesh_dir_str, stamp)
    return shared.patches, shared.points_list(), shared.bounds, shared.cell_counts(), shared.section_index, shared.patch_regions()


def _compact_with_section_result(points, bounds, patch_samples, section_res, position, cells):
    point_indices, preview_points = {}, []

    def point_index(key, point):
        if key not in point_indices:
            point_indices[key] = len(preview_points)
            preview_points.append(point)
        return point_indices[key]

    patch_polygons = {
        name: [tuple(point_index(label, points[label]) for label in polygon) for polygon, _ in sample.items]
        for name, sample in patch_samples.items()
    }
    patch_regions = {name: [region for _, region in sample.items] for name, sample in patch_samples.items()}
    section_triangles, section_edges = [], []
    if section_res is not None and section_res.points_f32.size:
        base = len(preview_points)
        preview_points.extend(section_res.points_f32.tolist())
        tri_indices, edge_indices = polygons_to_tris_and_edges(section_res.poly_offsets, section_res.poly_indices)
        if tri_indices.size:
            section_triangles = [tuple(tri) for tri in (tri_indices + base).reshape(-1, 3).tolist()]
        if edge_indices.size:
            shifted = (edge_indices + base).reshape(-1, 2).tolist()
            section_edges = [tuple(edge) for edge in shifted]
    return {
        "bounds_mm": bounds, "points_mm": preview_points, "patches": patch_polygons, "patch_regions": patch_regions,
        "cell_counts": cells,
        "patch_counts": {name: sample.count for name, sample in patch_samples.items()},
        "section": section_triangles, "section_edges": section_edges,
        "section_cells": section_res.count if section_res is not None else 0,
        "section_position_mm": position,
        "truncated": any(sample.truncated for sample in patch_samples.values())
        or (position is not None and section_res is not None and section_res.truncated),
    }


def _validate_slice_args(axis, fraction):
    if axis is not None and axis not in ("x", "y", "z"):
        raise ValueError("단면 축은 X, Y 또는 Z입니다.")
    if type(fraction) not in (int, float) or not 0 <= fraction <= 1:
        raise ValueError("단면 위치는 0부터 1 사이여야 합니다.")


def preview_polymesh(mesh_dir, axis=None, fraction=0.5, clip=False):
    """The same preview from an OpenFOAM polyMesh (snappyHexMesh meshes have no Gmsh file)."""
    _validate_slice_args(axis, fraction)
    mesh_dir = Path(mesh_dir)
    try:
        patches, points, bounds, cells, section_index, cached_patches = _load_polymesh(
            str(mesh_dir), _polymesh_stamp(mesh_dir)
        )
    except (ValueError, OSError) as error:
        raise ValueError("저장된 OpenFOAM 메쉬를 읽을 수 없습니다.") from error
    position, section_res = None, None
    index = "xyz".index(axis) if axis is not None else None
    epsilon = 0.0
    if axis is not None:
        low, high = bounds[index], bounds[index + 3]
        position = low + (high - low) * fraction
        epsilon = max((high - low) * 1e-12, math.ulp(position) * 8)
        section_res = slice_polymesh_fast(section_index, index, position, epsilon, SECTION_LIMIT)
    active_names = tuple(name for name in (*PATCH_NAMES, *OPTIONAL_PATCH_NAMES) if patches.get(name, (0, 0))[1])
    patch_samples = {name: PreviewSample(PATCH_LIMITS[name]) for name in active_names}
    if axis is None or clip:
        offsets = None
        if clip:
            arr = section_index.pts[:, index] - position
            offsets = np.where(np.abs(arr) > epsilon, arr, 0.0)
        for name in active_names:
            for face, region in cached_patches[name]:
                if axis is None or all(offsets[node] <= 0 for node in face):
                    patch_samples[name].append((face, region))
    return _compact_with_section_result(points, bounds, patch_samples, section_res, position, cells)


def preview_polymesh_binary(mesh_dir, axis, fraction=0.5, draft=False):
    """Binary slice payload for non-clipped polyMesh sections."""
    _validate_slice_args(axis, fraction)
    if axis is None:
        raise ValueError("단면 축은 X, Y 또는 Z입니다.")
    mesh_dir = Path(mesh_dir)
    try:
        shared = load_shared_polymesh(str(mesh_dir), _polymesh_stamp(mesh_dir))
    except (ValueError, OSError) as error:
        raise ValueError("저장된 OpenFOAM 메쉬를 읽을 수 없습니다.") from error
    patches, bounds, cells, section_index = shared.patches, shared.bounds, shared.cell_counts(), shared.section_index
    index = "xyz".index(axis)
    low, high = bounds[index], bounds[index + 3]
    position = low + (high - low) * fraction
    epsilon = max((high - low) * 1e-12, math.ulp(position) * 8)
    limit = DRAFT_SECTION_LIMIT if draft else SECTION_LIMIT
    section_res = slice_polymesh_fast(section_index, index, position, epsilon, limit)
    tri_indices, edge_indices = polygons_to_tris_and_edges(section_res.poly_offsets, section_res.poly_indices)
    patch_counts = {name: patches[name][1] for name in (*PATCH_NAMES, *OPTIONAL_PATCH_NAMES) if patches.get(name, (0, 0))[1]}
    meta = {
        "bounds_mm": bounds,
        "cell_counts": cells,
        "patch_counts": patch_counts,
        "section_cells": section_res.count,
        "section_position_mm": position,
        "truncated": section_res.truncated,
        "n_points": int(section_res.points_f32.shape[0]),
        "n_tri_indices": int(tri_indices.size),
        "n_edge_indices": int(edge_indices.size),
    }
    return pack_binary_payload(meta, [section_res.points_f32, tri_indices, edge_indices])


def _gmsh_stamp(path):
    stat = path.stat()
    return stat.st_mtime_ns, stat.st_size


@lru_cache(maxsize=1)
def _load_gmsh(path_str, stamp):
    with Path(path_str).open(encoding="ascii") as source:
        expect(source, "$MeshFormat")
        if source.readline().split() != ["2.2", "0", "8"]:
            raise ValueError("MSH 2.2 ASCII required")
        expect(source, "$EndMeshFormat")
        groups = read_groups(source)
        points_map, bounds = read_points(source)
        active_names = PATCH_NAMES + tuple(name for name in OPTIONAL_PATCH_NAMES if (2, name) in groups.values())
        raw_patches = {name: [] for name in active_names}
        # Re-index Gmsh node IDs into dense 0-based array for vectorized slicing.
        id_to_idx = {label: idx for idx, label in enumerate(points_map)}
        points_list = [points_map[label] for label in points_map]
        pts = np.asarray(points_list, dtype=np.float64)

        expect(source, "$Elements")
        cells = {"tetrahedra": 0, "hexahedra": 0}
        cell_edge_u = []
        cell_edge_v = []
        cell_edge_counts = []
        cell_min_list = []
        cell_max_list = []
        for _ in range(read_count(source, 5 * MAX_CELLS)):
            row = [int(value) for value in source.readline().split()]
            label, kind, tag_count = row[:3]
            dimension, name = groups[row[3]]
            nodes = tuple(row[3 + tag_count:])
            if (label < 1 or tag_count < 1 or len(nodes) != ELEMENT_SIZES[dimension].get(kind)
                    or len(set(nodes)) != len(nodes) or any(node not in id_to_idx for node in nodes)):
                raise ValueError("element nodes")
            dense_nodes = tuple(id_to_idx[node] for node in nodes)
            if dimension == 2:
                region = row[4] if tag_count >= 2 else 0
                raw_patches[name].append((dense_nodes, region))
                continue
            key = {4: "tetrahedra", 5: "hexahedra", 6: "prisms"}[kind]
            cells[key] = cells.get(key, 0) + 1
            edges = VOLUME_EDGES[kind]
            cell_edge_counts.append(len(edges))
            for a, b in edges:
                na, nb = dense_nodes[a], dense_nodes[b]
                if na < nb:
                    cell_edge_u.append(na)
                    cell_edge_v.append(nb)
                else:
                    cell_edge_u.append(nb)
                    cell_edge_v.append(na)
            coords = pts[list(dense_nodes)]
            cell_min_list.append(coords.min(axis=0))
            cell_max_list.append(coords.max(axis=0))
        expect(source, "$EndElements")
        n_cells = len(cell_edge_counts)
        if not 0 < n_cells <= MAX_CELLS or any(not items for items in raw_patches.values()):
            raise ValueError("missing boundary or cells")

    counts_arr = np.asarray(cell_edge_counts, dtype=np.int32)
    ptr_arr = np.zeros(n_cells + 1, dtype=np.int32)
    np.cumsum(counts_arr, out=ptr_arr[1:])
    section_index = PolyMeshSectionIndex(
        pts=pts,
        face_min=np.asarray(cell_min_list, dtype=np.float64),
        face_max=np.asarray(cell_max_list, dtype=np.float64),
        face_e_u=np.asarray(cell_edge_u, dtype=np.int32),
        face_e_v=np.asarray(cell_edge_v, dtype=np.int32),
        face_e_ptr=ptr_arr,
        face_e_counts=counts_arr,
        owners=np.arange(n_cells, dtype=np.int32),
        neighbours=np.empty(0, dtype=np.int32),
        n_neigh=0,
    )
    return points_list, bounds, raw_patches, cells, section_index


def preview(path, axis=None, fraction=0.5, clip=False):
    """Return indexed boundary polygons and actual cell outlines in millimetres."""
    _validate_slice_args(axis, fraction)
    path_obj = Path(path)
    try:
        points, bounds, raw_patches, cells, section_index = _load_gmsh(str(path_obj), _gmsh_stamp(path_obj))
    except (ValueError, KeyError, IndexError, OverflowError, OSError) as error:
        raise ValueError("저장된 Gmsh 메쉬 파일을 읽을 수 없습니다.") from error
    position, section_res = None, None
    axis_index = "xyz".index(axis) if axis is not None else None
    epsilon = 0.0
    if axis is not None:
        low, high = bounds[axis_index], bounds[axis_index + 3]
        position = low + (high - low) * fraction
        epsilon = max((high - low) * 1e-12, math.ulp(position) * 8)
        section_res = slice_polymesh_fast(section_index, axis_index, position, epsilon, SECTION_LIMIT)
    patch_samples = {name: PreviewSample(PATCH_LIMITS[name]) for name in raw_patches}
    if axis is None or clip:
        offsets = None
        if clip:
            arr = section_index.pts[:, axis_index] - position
            offsets = np.where(np.abs(arr) > epsilon, arr, 0.0)
        for name, items in raw_patches.items():
            for nodes, region in items:
                if axis is None or all(offsets[node] <= 0 for node in nodes):
                    patch_samples[name].append((nodes, region))
    return _compact_with_section_result(points, bounds, patch_samples, section_res, position, cells)


def preview_binary(path, axis, fraction=0.5, draft=False):
    """Binary slice payload for non-clipped Gmsh sections."""
    _validate_slice_args(axis, fraction)
    if axis is None:
        raise ValueError("단면 축은 X, Y 또는 Z입니다.")
    path_obj = Path(path)
    try:
        _, bounds, raw_patches, cells, section_index = _load_gmsh(str(path_obj), _gmsh_stamp(path_obj))
    except (ValueError, KeyError, IndexError, OverflowError, OSError) as error:
        raise ValueError("저장된 Gmsh 메쉬 파일을 읽을 수 없습니다.") from error
    axis_index = "xyz".index(axis)
    low, high = bounds[axis_index], bounds[axis_index + 3]
    position = low + (high - low) * fraction
    epsilon = max((high - low) * 1e-12, math.ulp(position) * 8)
    limit = DRAFT_SECTION_LIMIT if draft else SECTION_LIMIT
    section_res = slice_polymesh_fast(section_index, axis_index, position, epsilon, limit)
    tri_indices, edge_indices = polygons_to_tris_and_edges(section_res.poly_offsets, section_res.poly_indices)
    patch_counts = {name: len(items) for name, items in raw_patches.items()}
    meta = {
        "bounds_mm": bounds,
        "cell_counts": cells,
        "patch_counts": patch_counts,
        "section_cells": section_res.count,
        "section_position_mm": position,
        "truncated": section_res.truncated,
        "n_points": int(section_res.points_f32.shape[0]),
        "n_tri_indices": int(tri_indices.size),
        "n_edge_indices": int(edge_indices.size),
    }
    return pack_binary_payload(meta, [section_res.points_f32, tri_indices, edge_indices])
