"""Display OpenFOAM cell and boundary fields on the solved polyMesh."""

from collections import OrderedDict, defaultdict
from dataclasses import dataclass, field
from functools import lru_cache
import json
import math
import re
import threading
from time import sleep

import numpy as np

import cfd_case
from cfd_mesh import MAX_CELLS
from mesh_preview import (
    DRAFT_SECTION_LIMIT,
    PreviewSample,
    SECTION_LIMIT,
    build_polymesh_section_index,
    cell_section_index,
    cut_polygon,
    load_shared_polymesh,
    pack_binary_payload,
    slice_polymesh_fast,
)


@dataclass(frozen=True)
class Field:
    """A contour quantity: an OpenFOAM field file and how its values are shown.

    op: "value", "magnitude", or a vector component index 0-2. Kinematic
    OpenFOAM pressures and stresses are multiplied by the density (to_pa).
    """
    file: str
    kind: str
    unit: str
    op: object = "value"
    to_pa: bool = False
    surface_only: bool = False
    # Long-tailed quantities: colours span the 1st-99th percentile of the cells.
    percentile_scale: bool = False


FIELDS = {
    "total_pressure": None,    # p + ½ρ|U|², built from pressure and speed.
    "speed": Field("U", "vector", "m/s", "magnitude"),
    "dynamic_pressure": None,  # ½ρ|U|², built from speed.
    "ux": Field("U", "vector", "m/s", 0),
    "uy": Field("U", "vector", "m/s", 1),
    "uz": Field("U", "vector", "m/s", 2),
    # Vorticity and Q are also saved by the transient solver at each write time.
    "vorticity": Field("vorticity", "vector", "1/s", "magnitude", percentile_scale=True),
    "q": Field("Q", "scalar", "1/s²", percentile_scale=True),
    "pressure": Field("p", "scalar", "Pa", to_pa=True),
    "wall_shear": Field("wallShearStress", "vector", "Pa", "magnitude", to_pa=True, surface_only=True),
}
UNITS = {name: ("Pa" if spec is None else spec.unit) for name, spec in FIELDS.items()}
# Pressure and speed use a common scale across saved times.
BASE_FIELDS = ("pressure", "speed")
# The channel–GDL contact patches are mostly an internal coupled interface:
# their wall-type values (e.g. wall shear 20× the real walls) are not shown.
INTERFACE_PATCHES = frozenset(("channelCouple", "gdlCouple"))
SURFACE_LIMIT = 180_000


@lru_cache(maxsize=32)
def tetra_orthogonality(case, cells):
    """Minimum face-normal alignment with cell-to-face and cell-to-cell vectors."""
    mesh = case / "constant/polyMesh"
    points = cfd_case.mesh_points(mesh)
    owners = cfd_case.labels(mesh / "owner")
    neighbours = cfd_case.labels(mesh / "neighbour")
    time = cfd_case.latest_time(case)
    centres = cfd_case.field_values(cfd_case.foam_text(time / "C"), "internalField", "vector", cells)
    worst = 1.0
    for i, face in enumerate(cfd_case.mesh_faces(mesh, len(owners), len(points))):
        if len(face) != 3:
            return None
        a, b, c = (points[v] for v in face)
        u, v = ([p - q for p, q in zip(point, a)] for point in (b, c))
        normal = (u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0])
        area = math.hypot(*normal)
        middle = tuple(sum(coords)/3 for coords in zip(a, b, c))
        owner = centres[owners[i]]
        pairs = [(owner, middle)]
        if i < len(neighbours):
            neighbour = centres[neighbours[i]]
            pairs.extend(((middle, neighbour), (owner, neighbour)))
        for start, end in pairs:
            d = tuple(y - x for x, y in zip(start, end))
            length = area * math.hypot(*d)
            align = sum(x*y for x, y in zip(normal, d)) / length if length else 0.0
            worst = min(worst, max(0.0, align))
    return worst


def core_range(internal, lowest, highest):
    """The range holding 99.8 % of the cells (the full range when there are too few to tell)."""
    if len(internal) < 1000:
        return lowest, highest
    low, high = np.percentile(np.asarray(internal, dtype=float), (0.1, 99.9))
    return float(low), float(high)


def without_peaks(core, lowest, highest):
    """Automatic colour range: leave out an end that a few cells push far beyond the rest.

    A sharp edge or a start-up jet can be three times the speed of all other cells, which would paint the
    whole flow in one colour. An end is cut only when it lies more than half the core span outside it, so
    ordinary channel flows keep their exact minimum and maximum.
    """
    low, high = core
    margin = (high - low) / 2
    if margin <= 0:
        return lowest, highest
    return (low if low - lowest > margin else lowest), (high if highest - high > margin else highest)


_timelines, _timelines_reading = {}, defaultdict(threading.Lock)


def timeline(case, rho, cells, area, between=None):
    """Index immutable snapshots after the run ends; use one scale for all frames.

    between() runs after every scene: the server lets other requests in there. A caller that holds the
    server's turn must pass it, or two requests for the same run would wait for each other.
    """
    key, reading = (case, rho, cells, area), _timelines_reading[case]
    while not reading.acquire(blocking=between is None):
        between()
        sleep(.02)
    try:
        if key not in _timelines:
            result = _read_timeline(case, rho, cells, area, between or (lambda: None))
            while len(_timelines) >= 12:
                _timelines.pop(next(iter(_timelines)), None)
            _timelines[key] = result
        return _timelines[key]
    finally:
        reading.release()


def _read_timeline(case, rho, cells, area, between):
    folder = case / "live"
    times = sorted((p for p in folder.iterdir() if p.is_dir() and
                    re.fullmatch(r"[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?", p.name)
                    and all(field_path(p, name).is_file() for name in ("p", "U"))),
                   key=lambda p: float(p.name)) if folder.is_dir() else []
    # Every saved scene is read for this (10 s and more), so the first result is kept with the case.
    stored = case / "analysis" / "timeline.json"
    key = {"version": 1, "times": [time.name for time in times], "rho": rho, "cells": cells, "area": area}
    frames, spans, limits = [], {}, None
    try:
        kept = json.loads(stored.read_text(encoding="utf-8"))
        if kept["key"] == key:
            frames, limits = kept["frames"], kept["limits"]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    if times and limits is None:
        poly = case / "constant/polyMesh"
        patches = cfd_case.boundary_patches(poly / "boundary")
        owners = cfd_case.labels(poly / "owner")
        _, areas = cfd_case.mesh_geometry(case)
        for time in times:
            between()
            drop = None
            for field in BASE_FIELDS:
                internal, boundary = read_field(time, FIELDS[field], cells, rho, patches, owners)
                arrays = [internal, *boundary.values()]
                lo, hi = min(map(min, arrays)), max(map(max, arrays))
                span = (*core_range(internal, lo, hi), lo, hi)
                previous = spans.get(field, span)
                spans[field] = tuple(pick(a, b) for pick, a, b in zip((min, max, min, max), previous, span))
                if field == "pressure":
                    def mean(patch):
                        weights = [a for _, a in areas[patch]]
                        return sum(v*w for v,w in zip(boundary[patch],weights))/sum(weights)
                    drop = mean("inlet") - mean("outlet")
                if field == "speed":
                    # The workspace prescribes one uniform normal velocity on the inlet.
                    frames.append({"time": time.name, "ml_min": boundary["inlet"][0] * area * 60, "pressure_drop_pa": drop})
    # (colour low, colour high, lowest, highest) over all saved times.
    if limits is None:
        limits = {name: [*without_peaks(span[:2], *span[2:]), *span[2:]] for name, span in spans.items()}
        if times:
            try:
                stored.parent.mkdir(exist_ok=True)
                temporary = stored.with_suffix(".tmp")
                temporary.write_text(json.dumps({"key": key, "frames": frames, "limits": limits}), encoding="utf-8")
                temporary.replace(stored)
            except (OSError, ValueError):
                pass
    fields = set(FIELDS) if times else set()
    for time in times:
        fields.intersection_update(available_fields(time))
    return {"frames": frames, "limits": limits, "frame_fields": [name for name in FIELDS if name in fields]}


@dataclass(eq=False)  # Hashed by identity: one object per cached mesh (section_layout key).
class MeshGeometry:
    _points: object
    bounds: list
    _faces: object
    _owners: object
    _neighbours: object
    patches: dict
    cells: int
    section_index: object = None
    fast_index: object = None
    surface_layouts: dict = field(default_factory=dict)
    shared: object = None

    points = property(lambda self: self.shared.points_list() if self.shared is not None else self._points)
    faces = property(lambda self: self.shared.faces_list() if self.shared is not None else self._faces)
    owners = property(lambda self: self.shared.owners_list() if self.shared is not None else self._owners)
    neighbours = property(lambda self: self.shared.neighbours_list() if self.shared is not None else self._neighbours)


@dataclass
class SolvedMesh:
    geometry: MeshGeometry
    time: object
    rho: float
    loaded: dict = field(default_factory=dict)
    ranges: dict = field(default_factory=dict)
    internal_f32: dict = field(default_factory=dict)

    # The mesh is shared by every saved time of a run; only the fields differ.
    points = property(lambda self: self.geometry.points)
    bounds = property(lambda self: self.geometry.bounds)
    faces = property(lambda self: self.geometry.faces)
    owners = property(lambda self: self.geometry.owners)
    neighbours = property(lambda self: self.geometry.neighbours)
    patches = property(lambda self: self.geometry.patches)
    cells = property(lambda self: self.geometry.cells)


def converter(spec, rho):
    """Map one raw OpenFOAM value (number or vector) to the shown number."""
    scale = rho if spec.to_pa else 1.0
    if spec.op == "magnitude":
        return lambda row: math.hypot(*row) * scale
    if isinstance(spec.op, int):
        return lambda row: row[spec.op] * scale
    return lambda value: value * scale


def file_stamp(path):
    """Change marker for cache keys: a rewritten file gets a new stamp."""
    try:
        status = path.stat()
    except OSError:
        return None
    return status.st_mtime_ns, status.st_size


# Parsed fields, kept so that replaying a transient run does not re-read the
# ascii files. Bounded by memory; values are stored as float64 so cached reads
# return exactly what a fresh parse would.
FIELD_CACHE_BYTES = 384 * 1024 * 1024
_field_cache = OrderedDict()
_field_cache_bytes = 0
_field_cache_lock = threading.Lock()


def _remember_field(key, internal, boundary):
    global _field_cache_bytes
    entry = (np.asarray(internal, dtype=float), {name: np.asarray(values, dtype=float) for name, values in boundary.items()})
    size = entry[0].nbytes + sum(values.nbytes for values in entry[1].values())
    if size > FIELD_CACHE_BYTES // 4:
        return
    with _field_cache_lock:
        if key in _field_cache:
            return
        _field_cache[key] = (entry, size)
        _field_cache_bytes += size
        while _field_cache_bytes > FIELD_CACHE_BYTES:
            _, (_, dropped) = _field_cache.popitem(last=False)
            _field_cache_bytes -= dropped


def clear_field_cache():
    global _field_cache_bytes
    with _field_cache_lock:
        _field_cache.clear()
        _field_cache_bytes = 0


def read_field(time, spec, cells, rho, patches, owners):
    path = field_path(time, spec.file)
    if not path.is_file():
        raise ValueError("이 결과에는 선택한 물리량이 저장되어 있지 않습니다. 이 기능을 넣은 뒤 계산한 실행에서 볼 수 있습니다.")
    key = (str(path), file_stamp(path), spec, cells, rho, len(owners), tuple(patches.items()))
    with _field_cache_lock:
        cached = _field_cache.get(key)
        if cached is not None:
            _field_cache.move_to_end(key)
    if cached is not None:
        internal, boundary = cached[0]
        return internal.tolist(), {name: values.tolist() for name, values in boundary.items()}
    if path.suffix == ".npz":
        is_scalar_mag = path.name == "vorticityMag.npz"
        with np.load(path, allow_pickle=False) as field:
            expected = {"internal": cells, **{name: size for name, (_, size) in patches.items() if size}}
            parsed = {}
            for name, size in expected.items():
                shape = (size,) if (is_scalar_mag or spec.kind != "vector") else (size, 3)
                array = field[name] if name in field else None
                if array is None or array.shape != shape or array.dtype != np.float32:
                    raise ValueError("저장 장면의 필드와 메쉬가 일치하지 않습니다.")
                parsed[name] = array.astype(float) if is_scalar_mag else convert_array(array, spec, rho)
        boundary = {name: array.tolist() for name, array in parsed.items()}
        values = boundary.pop("internal")
    else:
        values, boundary = parse_field(path, spec, cells, rho, patches, owners)
    _remember_field(key, values, boundary)
    return values, boundary


def parse_field(path, spec, cells, rho, patches, owners):
    values, boundary = raw_field(path, spec.kind, cells, patches, owners)
    return convert_field(values, boundary, spec, rho)


def field_path(time, name):
    if name == "vorticity":
        mag = time / "vorticityMag.npz"
        if mag.is_file():
            return mag
    compressed = time / (name + ".npz")
    return compressed if compressed.is_file() else time / name


def write_frame(source, snapshot, fields, cells, patches, owners):
    """Copy physical scalar/vector values for display; OpenFOAM files stay intact."""
    kinds = {spec.file: spec.kind for spec in FIELDS.values() if spec}
    for name in fields:
        path = source / name
        if not path.is_file():
            continue
        values, boundary = raw_field(path, kinds[name], cells, patches, owners)
        with np.errstate(over="ignore"):
            if name == "vorticity":
                arrays = {key: np.linalg.norm(np.asarray(data, dtype=np.float32), axis=-1).astype(np.float32, copy=False)
                          for key, data in {"internal": values, **boundary}.items()}
                target = snapshot / "vorticityMag.npz"
            else:
                arrays = {key: np.asarray(data, dtype=np.float32)
                          for key, data in {"internal": values, **boundary}.items()}
                target = snapshot / (name + ".npz")
        if not all(np.isfinite(values).all() for values in arrays.values()):
            # Retain the original precision if a field is outside float32's range.
            (snapshot / name).write_bytes(path.read_bytes())
            continue
        np.savez_compressed(target, **arrays)


def raw_field(path, kind, cells, patches, owners):
    text = cfd_case.foam_text(path)
    values = cfd_case.field_values(text, "internalField", kind, cells)
    boundary = {}
    for name, (start, size) in patches.items():
        if not size:
            continue
        block = cfd_case.patch_content(text, name)
        if re.search(r"\bvalue\s+(?:uniform|nonuniform)\b", block):
            data = cfd_case.field_values(block, "value", kind, size)
        elif kind == "vector" and re.search(r"\btype\s+noSlip\s*;", block):
            data = [(0.0, 0.0, 0.0)] * size
        else:
            data = [values[owner] for owner in owners[start:start + size]]
        boundary[name] = data
    return values, boundary


def convert_field(values, boundary, spec, rho):
    convert = converter(spec, rho)
    values = list(map(convert, values))
    boundary = {name: list(map(convert, data)) for name, data in boundary.items()}
    if any(not math.isfinite(value) for value in values) or any(
        not math.isfinite(value) for patch in boundary.values() for value in patch
    ):
        raise ValueError("컨투어에 표시할 필드에 유한하지 않은 값이 있습니다.")
    return values, boundary


def convert_array(array, spec, rho):
    """convert_field for one saved float32 array: same rules as converter(), without a Python loop."""
    data = array.astype(float)
    if spec.op == "magnitude":
        data = np.sqrt(np.einsum("ij,ij->i", data, data))
    elif isinstance(spec.op, int):
        data = data[:, spec.op]
    if spec.to_pa:
        data = data * rho
    if not np.isfinite(data).all():
        raise ValueError("컨투어에 표시할 필드에 유한하지 않은 값이 있습니다.")
    return data


def field_data(mesh, name):
    """Cell and boundary values of one contour quantity, read once per loaded result."""
    if name not in mesh.loaded:
        if name == "total_pressure":
            (p, p_wall), (u, u_wall) = field_data(mesh, "pressure"), field_data(mesh, "speed")
            dynamic = 0.5 * mesh.rho
            mesh.loaded[name] = ([a + dynamic * b * b for a, b in zip(p, u)],
                                 {patch: [a + dynamic * b * b for a, b in zip(p_wall[patch], u_wall[patch])]
                                  for patch in p_wall})
        elif name == "dynamic_pressure":
            u, u_wall = field_data(mesh, "speed")
            dynamic = 0.5 * mesh.rho
            mesh.loaded[name] = ([dynamic * b * b for b in u],
                                 {patch: [dynamic * b * b for b in values]
                                  for patch, values in u_wall.items()})
        else:
            mesh.loaded[name] = read_field(mesh.time, FIELDS[name], mesh.cells, mesh.rho, mesh.patches, mesh.owners)
    return mesh.loaded[name]


def available_fields(time):
    """Contour quantities a solved time folder can show."""
    present = {spec.file for spec in FIELDS.values() if spec and field_path(time, spec.file).is_file()}
    return [
        name for name, spec in FIELDS.items()
        if (spec.file in present if spec is not None
            else ("U" in present and (name != "total_pressure" or "p" in present)))
    ]


MESH_FILES = ("points", "faces", "owner", "neighbour", "boundary")


_last_geometry = None


def geometry(case):
    """The run's mesh, kept for one run at a time like load() (meshes can be large)."""
    global _last_geometry
    mesh = case / "constant" / "polyMesh"
    shape = mesh_geometry(mesh, tuple(file_stamp(mesh / name) for name in MESH_FILES))
    if shape is not _last_geometry:
        section_layout.cache_clear()  # Its entries hold the previous mesh.
        section_layout_fast.cache_clear()
        _last_geometry = shape
    return shape


@lru_cache(maxsize=1)
def mesh_geometry(mesh, stamp):
    """Read and check one polyMesh; shares cached arrays with mesh_preview."""
    shared = load_shared_polymesh(str(mesh), stamp)
    return MeshGeometry(
        None, shared.bounds, None, None, None,
        shared.patches, shared.cells,
        fast_index=shared.section_index, shared=shared,
    )


@lru_cache(maxsize=1)
def load(case, time_name, rho, expected_cells, live=False):
    """Load one result at a time. Completed cases have immutable fields."""
    time = case / "live" / time_name if live else cfd_case.latest_time(case)
    if time.name != time_name:
        raise ValueError("저장 결과와 OpenFOAM 필드의 시점이 일치하지 않습니다.")
    shape = geometry(case)
    if shape.cells != expected_cells:
        raise ValueError("저장 결과와 OpenFOAM 메쉬의 셀 수가 일치하지 않습니다.")
    solved = SolvedMesh(shape, time, rho)
    for name in BASE_FIELDS:  # Checked on load so a broken result fails early.
        field_data(solved, name)
    return solved


@dataclass
class Samples:
    items: list
    count: int
    truncated: bool


def surface_samples(mesh, field):
    samples = PreviewSample(SURFACE_LIMIT)
    for name, values in field_data(mesh, field)[1].items():
        if name in INTERFACE_PATCHES:
            continue
        start, _ = mesh.patches[name]
        for face, value in zip(mesh.faces[start:start + len(values)], values):
            samples.append(([(node, mesh.points[node]) for node in face], value))
    return samples


def cell_faces(mesh, count):
    by_cell = [[] for _ in range(count)]
    for index, cell in enumerate(mesh.owners):
        by_cell[cell].append(mesh.faces[index])
    for index, cell in enumerate(mesh.neighbours):
        by_cell[cell].append(mesh.faces[index])
    return by_cell


def cell_edges(faces):
    indices, edges = {}, set()
    for face in faces:
        for node in face:
            indices.setdefault(node, len(indices))
        for a, b in zip(face, (*face[1:], face[0])):
            edges.add(tuple(sorted((indices[a], indices[b]))))
    return tuple(indices), sorted(edges)


def section_samples(mesh, field, axis, position):
    """Cells cut by the plane with this field's values; the cut is reused across saved times."""
    layout = section_layout(mesh.geometry, axis, position)
    values = field_data(mesh, field)[0]
    return Samples([(polygon, values[cell]) for polygon, cell in layout.items], layout.count, layout.truncated)


@lru_cache(maxsize=32)
def section_layout(mesh, axis, position):
    if mesh.section_index is None:
        mesh.section_index = cell_section_index(mesh.points, mesh.faces, mesh.owners, mesh.neighbours, mesh.cells)
    by_cell, cell_min, cell_max = mesh.section_index
    samples = PreviewSample(SECTION_LIMIT)
    delta = mesh.bounds[axis + 3] - mesh.bounds[axis]
    epsilon = max(delta * 1e-12, math.ulp(position) * 8)
    candidates = np.flatnonzero((cell_min[:, axis] <= position + epsilon) & (cell_max[:, axis] >= position - epsilon))
    offsets = {}
    coplanar = set()
    for value in candidates.tolist():
        faces = by_cell[value]
        nodes, edges = cell_edges(faces)
        for node in nodes:
            if node not in offsets:
                off = mesh.points[node][axis] - position
                offsets[node] = off if abs(off) > epsilon else 0.0
        polygon = cut_polygon(nodes, edges, mesh.points, offsets, axis, position, epsilon)
        if polygon is None:
            continue
        if all(key[0] == key[1] for key, _ in polygon):
            face = tuple(sorted(key[0] for key, _ in polygon))
            if face in coplanar:
                continue
            coplanar.add(face)
        samples.append((polygon, value))
    return samples


@lru_cache(maxsize=64)
def section_layout_fast(mesh, axis, position, limit=SECTION_LIMIT):
    if mesh.fast_index is None:
        mesh.fast_index = build_polymesh_section_index(
            mesh.points, mesh.faces, mesh.owners, mesh.neighbours, mesh.cells
        )
    delta = mesh.bounds[axis + 3] - mesh.bounds[axis]
    epsilon = max(delta * 1e-12, math.ulp(position) * 8)
    return slice_polymesh_fast(mesh.fast_index, axis, position, epsilon, limit)


def field_values_f32(mesh, field):
    """Cached float32 internal field array per SolvedMesh to avoid per-slice conversion."""
    cached = mesh.internal_f32.get(field)
    if cached is None:
        cached = np.asarray(field_data(mesh, field)[0], dtype=np.float32)
        mesh.internal_f32[field] = cached
    return cached


def field_range(mesh, field):
    """Cached (low, high, lowest, highest, clipped) for one field of a SolvedMesh."""
    cached = mesh.ranges.get(field)
    if cached is not None:
        return cached
    internal, boundary = field_data(mesh, field)
    scale = [internal, *(values for name, values in boundary.items() if name not in INTERFACE_PATCHES)]
    lowest, highest = min(map(min, scale)), max(map(max, scale))
    low, high, clipped = lowest, highest, False
    if FIELDS[field] is not None and FIELDS[field].percentile_scale and len(internal) >= 100:
        ordered = sorted(internal)
        low, high = ordered[len(ordered) // 100], ordered[-1 - len(ordered) // 100]
        clipped = low < high and (low > lowest or high < highest)
        if not clipped:
            low, high = lowest, highest
    elif FIELDS[field] is None or not FIELDS[field].surface_only:
        low, high = without_peaks(core_range(internal, lowest, highest), lowest, highest)
        clipped = low > lowest or high < highest
    result = (low, high, lowest, highest, clipped)
    mesh.ranges[field] = result
    return result


def clip_height(polygon, z, above):
    result = []
    for start, end in zip(polygon[-1:]+polygon[:-1], polygon):
        a, b = start[1]-z, end[1]-z
        if (a > 0) != (b > 0):
            result.append((start[0]+(end[0]-start[0])*a/(a-b), z))
        if (b >= 0 if above else b <= 0):
            result.append(end)
    return result


@lru_cache(maxsize=48)
def middle_profile(case, instant, rho, cells):
    mesh = load(case,instant,rho,cells)
    samples = section_samples(mesh,"speed",0,(mesh.bounds[0]+mesh.bounds[3])/2)
    if samples.truncated:
        raise ValueError("해당 단면은 비교 표본 한도를 초과합니다.")
    z0,z1 = mesh.bounds[2],mesh.bounds[5]
    edges = [z0+(z1-z0)*i/8 for i in range(9)]
    totals, weights = [0.0]*8,[0.0]*8
    for polygon,value in samples.items:
        yz = [(point[1],point[2]) for _,point in polygon]
        for i in range(8):
            piece = clip_height(clip_height(yz,edges[i],True),edges[i+1],False)
            if len(piece)<3: continue
            area = abs(sum(a*d-b*c for (a,b),(c,d) in zip(piece,piece[1:]+piece[:1])))/2
            totals[i] += area*value
            weights[i] += area
    return [total/weight if weight else None for total,weight in zip(totals,weights)]


VECTOR_DENSITIES = {"coarse": 600, "medium": 1500, "fine": 3000}


def section_vectors(mesh, axis_index, position, density="medium"):
    """Spatially uniform velocity vector samples on one section plane."""
    target = VECTOR_DENSITIES[density]
    layout = section_layout_fast(mesh.geometry, axis_index, position)
    n_polys = int(layout.cell_ids.size)
    if n_polys == 0:
        return {"origins_mm": [], "velocities_m_s": [], "spacing_mm": 0.0,
                "p98_speed_m_s": 0.0, "max_speed_m_s": 0.0, "count": 0}
    u_ax, v_ax = [i for i in range(3) if i != axis_index]
    pts = layout.points_f32[layout.poly_indices]
    starts = layout.poly_offsets[:-1].astype(np.intp)
    lens = (layout.poly_offsets[1:] - layout.poly_offsets[:-1]).astype(np.float64)
    centroids_arr = np.add.reduceat(pts.astype(np.float64), starts, axis=0) / lens[:, None]
    u_coords = centroids_arr[:, u_ax]
    v_coords = centroids_arr[:, v_ax]
    u_lo, u_hi = float(u_coords.min()), float(u_coords.max())
    v_lo, v_hi = float(v_coords.min()), float(v_coords.max())
    span_u = max(u_hi - u_lo, 1e-6)
    span_v = max(v_hi - v_lo, 1e-6)
    step = math.sqrt((span_u * span_v) / max(target, 1))
    buckets = {}
    for pt, cu, cv, cell in zip(centroids_arr.tolist(), u_coords.tolist(), v_coords.tolist(), layout.cell_ids.tolist()):
        bu = int((cu - u_lo) // step)
        bv = int((cv - v_lo) // step)
        key = (bu, bv)
        du = cu - (u_lo + (bu + 0.5) * step)
        dv = cv - (v_lo + (bv + 0.5) * step)
        dist2 = du * du + dv * dv
        prev = buckets.get(key)
        if prev is None or dist2 < prev[0]:
            buckets[key] = (dist2, pt, cell)
    ux_all = field_data(mesh, "ux")[0]
    uy_all = field_data(mesh, "uy")[0]
    uz_all = field_data(mesh, "uz")[0]
    origins, velocities, speeds = [], [], []
    for _, pt, cell in buckets.values():
        vx, vy, vz = ux_all[cell], uy_all[cell], uz_all[cell]
        spd = math.hypot(vx, vy, vz)
        if not math.isfinite(spd) or spd < 1e-12:
            continue
        origins.append([round(pt[0], 4), round(pt[1], 4), round(pt[2], 4)])
        velocities.append([vx, vy, vz])
        speeds.append(spd)
    if speeds:
        ordered = sorted(speeds)
        vmax = ordered[-1]
        p98 = ordered[min(len(ordered) - 1, int(len(ordered) * 0.98))] if len(ordered) >= 10 else vmax
    else:
        vmax = p98 = 0.0
    return {
        "origins_mm": origins,
        "velocities_m_s": velocities,
        "spacing_mm": round(step, 5),
        "p98_speed_m_s": p98,
        "max_speed_m_s": vmax,
        "count": len(origins),
    }


def preview(mesh, field, axis=None, fraction=0.5, vector_density=None):
    if FIELDS[field] is not None and FIELDS[field].surface_only and axis is not None:
        raise ValueError("벽 전단응력은 전체 표면 보기에서만 볼 수 있습니다.")
    position = None
    index = None
    if axis is None:
        samples = surface_samples(mesh, field)
        points, indices, polygons, values = [], {}, [], []
        for polygon, value in samples.items:
            ids = []
            for key, point in polygon:
                if key not in indices:
                    indices[key] = len(points)
                    points.append(point)
                ids.append(indices[key])
            polygons.append(ids)
            values.append(value)
        count = samples.count
        truncated = samples.truncated
    else:
        index = "xyz".index(axis)
        low_b, high_b = mesh.bounds[index], mesh.bounds[index + 3]
        position = low_b + fraction * (high_b - low_b)
        layout = section_layout_fast(mesh.geometry, index, position)
        points = layout.points_f32.tolist()
        flat_idx = layout.poly_indices.tolist()
        offsets = layout.poly_offsets.tolist()
        polygons = [flat_idx[offsets[i]:offsets[i + 1]] for i in range(len(offsets) - 1)]
        internal = field_data(mesh, field)[0]
        values = [internal[cell] for cell in layout.cell_ids.tolist()]
        count = layout.count
        truncated = layout.truncated
    low, high, lowest, highest, clipped = field_range(mesh, field)
    result = {
        "bounds_mm": mesh.bounds, "points_mm": points, "polygons": polygons, "values": values,
        "minimum": low, "maximum": high, "unit": UNITS[field],
        "clipped": clipped, "range_minimum": lowest, "range_maximum": highest,
        "position_mm": position, "count": count, "truncated": truncated,
    }
    if index is not None and vector_density is not None:
        result["vectors"] = section_vectors(mesh, index, position, vector_density)
    return result


def surface_layout(mesh, sizes):
    """Polygons of the wall surface and which boundary value each one shows; the same for every saved time.

    sizes: ((patch, face count), ...) of the field, whose patch values are joined in that order.
    """
    cached = mesh.geometry.surface_layouts.get(sizes)
    if cached is not None:
        return cached
    samples, at = PreviewSample(SURFACE_LIMIT), 0
    for name, size in sizes:
        if name not in INTERFACE_PATCHES:
            start, _ = mesh.patches[name]
            for offset, face in enumerate(mesh.faces[start:start + size]):
                samples.append((face, at + offset))
        at += size
    used, picks, offsets, flat = {}, [], [0], []
    for face, pick in samples.items:
        flat.extend(used.setdefault(node, len(used)) for node in face)
        offsets.append(len(flat))
        picks.append(pick)
    points = mesh.points
    layout = (np.asarray([points[node] for node in used], dtype=np.float32).reshape(-1, 3),
              np.asarray(offsets, dtype=np.uint32), np.asarray(flat, dtype=np.uint32),
              np.asarray(picks, dtype=np.int64), samples.count, samples.truncated)
    mesh.geometry.surface_layouts[sizes] = layout
    return layout


def surface_binary(mesh, field, extra_meta=None, limits_override=None):
    """preview(axis=None) in the binary layout of preview_binary."""
    boundary = field_data(mesh, field)[1]
    points, offsets, indices, picks, count, truncated = surface_layout(
        mesh, tuple((name, len(values)) for name, values in boundary.items()))
    joined = np.concatenate([np.asarray(values, dtype=np.float32) for values in boundary.values()])
    low, high, lowest, highest, clipped = field_range(mesh, field)
    if limits_override is not None:
        low, high, lowest, highest = limits_override
        clipped = low > lowest or high < highest
    meta = {
        "bounds_mm": mesh.bounds, "minimum": low, "maximum": high, "unit": UNITS[field],
        "clipped": clipped, "range_minimum": lowest, "range_maximum": highest,
        "position_mm": None, "count": count, "truncated": truncated,
        "n_points": len(points), "n_polys": len(picks), "n_poly_indices": len(indices),
        **(extra_meta or {}),
    }
    return pack_binary_payload(meta, [points, offsets, indices, joined[picks]])


def preview_binary(mesh, field, axis, fraction=0.5, vector_density=None, extra_meta=None, limits_override=None, draft=False):
    """Binary slice payload for planar contours (zero-copy TypedArrays on the client)."""
    if axis is None or axis not in ("x", "y", "z"):
        raise ValueError("단면 축은 X, Y 또는 Z입니다.")
    if FIELDS[field] is not None and FIELDS[field].surface_only:
        raise ValueError("벽 전단응력은 전체 표면 보기에서만 볼 수 있습니다.")
    index = "xyz".index(axis)
    low_b, high_b = mesh.bounds[index], mesh.bounds[index + 3]
    position = low_b + fraction * (high_b - low_b)
    limit = DRAFT_SECTION_LIMIT if draft else SECTION_LIMIT
    layout = section_layout_fast(mesh.geometry, index, position, limit)
    internal_f32 = field_values_f32(mesh, field)
    values_f32 = internal_f32[layout.cell_ids] if layout.cell_ids.size else np.empty(0, dtype=np.float32)
    low, high, lowest, highest, clipped = field_range(mesh, field)
    if limits_override is not None:
        low, high, lowest, highest = limits_override
        clipped = low > lowest or high < highest
    meta = {
        "bounds_mm": mesh.bounds,
        "minimum": low,
        "maximum": high,
        "unit": UNITS[field],
        "clipped": clipped,
        "range_minimum": lowest,
        "range_maximum": highest,
        "position_mm": position,
        "count": layout.count,
        "truncated": layout.truncated,
        "n_points": int(layout.points_f32.shape[0]),
        "n_polys": int(layout.cell_ids.size),
        "n_poly_indices": int(layout.poly_indices.size),
    }
    if extra_meta:
        meta.update(extra_meta)
    if vector_density is not None:
        meta["vectors"] = section_vectors(mesh, index, position, vector_density)
    return pack_binary_payload(meta, [layout.points_f32, layout.poly_offsets, layout.poly_indices, values_f32])
