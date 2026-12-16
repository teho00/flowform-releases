"""Report cell orthogonality from the saved mesh in millimetres."""
from functools import lru_cache
import numpy as np
from mesh_preview import expect, read_groups, read_points, read_count, MAX_CELLS


def tetra_quality(path):
    with path.open(encoding="ascii") as stream:
        expect(stream, "$MeshFormat")
        stream.readline()
        expect(stream, "$EndMeshFormat")
        read_groups(stream)
        points, _ = read_points(stream)
        expect(stream, "$Elements")
        nodes = []
        for _ in range(read_count(stream, 5 * MAX_CELLS)):
            row = stream.readline().split()
            if row[1] == "4":
                nodes.append([int(x) for x in row[-4:]])
    if not nodes:
        raise ValueError("사면체 메쉬가 없습니다.")
    ids = np.array(nodes)
    coordinates = np.array([[points[i] for i in cell] for cell in nodes])
    centres = coordinates.mean(axis=1)
    quality = np.ones(len(nodes))
    keys, normals = [], []
    for corners in ((0,1,2),(0,2,3),(0,3,1),(1,3,2)):
        vertices = coordinates[:,corners,:]
        normal = np.cross(vertices[:,1]-vertices[:,0], vertices[:,2]-vertices[:,0])
        normal /= np.maximum(np.linalg.norm(normal,axis=1)[:,None], 1e-30)
        delta = vertices.mean(axis=1) - centres
        alignment = abs((normal*delta).sum(axis=1))/np.maximum(np.linalg.norm(delta,axis=1),1e-30)
        quality = np.minimum(quality,alignment)
        keys.append(np.sort(ids[:,corners],axis=1))
        normals.append(normal)
    keys, normals = np.concatenate(keys), np.concatenate(normals)
    order = np.lexsort(keys.T)
    shared = (keys[order[1:]] == keys[order[:-1]]).all(axis=1)
    faces = order[:-1][shared]
    owner, neighbour = faces % len(nodes), order[1:][shared] % len(nodes)
    delta = centres[neighbour] - centres[owner]
    score = abs((normals[faces]*delta).sum(axis=1))/np.maximum(np.linalg.norm(delta,axis=1),1e-30)
    np.minimum.at(quality,owner,score)
    np.minimum.at(quality,neighbour,score)
    return quality, centres



FACES = {
    4: ((0,1,2),(0,2,3),(0,3,1),(1,3,2)),
    5: ((0,1,2,3),(4,5,6,7),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7)),
    6: ((0,1,2),(3,4,5),(0,1,4,3),(1,2,5,4),(2,0,3,5)),
}
ORTHOGONAL_BANDS = [0, 0.25, 0.5, 0.75, 0.9, 1]
SKEW_BANDS = [0, 0.25, 0.5, 0.75, 0.9, 1]


def quality_fields(path):
    groups = {kind: [] for kind in FACES}
    with path.open(encoding="ascii") as stream:
        expect(stream, "$MeshFormat")
        stream.readline()
        expect(stream, "$EndMeshFormat")
        read_groups(stream)
        points, _ = read_points(stream)
        expect(stream, "$Elements")
        for _ in range(read_count(stream, 5 * MAX_CELLS)):
            row = stream.readline().split()
            kind = int(row[1])
            if kind in groups:
                groups[kind].append(tuple(map(int, row[3 + int(row[2]):])))
    if not any(groups.values()):
        raise ValueError("품질을 계산할 셀이 없습니다.")

    all_centres, all_quality, all_skew, all_volume = [], [], [], []
    face_groups = {3: [], 4: []}
    offset = 0
    for kind, nodes in groups.items():
        if not nodes:
            continue
        ids = np.array(nodes)
        xyz = np.array([[points[i] for i in cell] for cell in nodes])
        centres = xyz.mean(axis=1)
        quality = np.ones(len(nodes))
        skew = np.zeros(len(nodes))
        volume = np.zeros(len(nodes))
        owners = np.arange(offset, offset + len(nodes))
        offset += len(nodes)
        for corners in FACES[kind]:
            vertices = xyz[:, corners]
            n = len(corners)
            if n == 3:
                normal = np.cross(vertices[:, 1] - vertices[:, 0], vertices[:, 2] - vertices[:, 0])
            else:
                normal = np.cross(vertices[:, 2] - vertices[:, 0], vertices[:, 3] - vertices[:, 1])
            delta = vertices.mean(axis=1) - centres
            # Pyramid on the face about the cell centroid (twice the face area here).
            volume += abs((normal * delta).sum(axis=1)) / 6
            normal /= np.maximum(np.linalg.norm(normal, axis=1)[:, None], 1e-30)
            alignment = abs((normal * delta).sum(axis=1)) / np.maximum(np.linalg.norm(delta, axis=1), 1e-30)
            quality = np.minimum(quality, alignment)
            face_groups[n].append((np.sort(ids[:, corners], axis=1), normal, owners))

            a = np.roll(vertices, -1, axis=1) - vertices
            b = np.roll(vertices, 1, axis=1) - vertices
            denom = np.linalg.norm(a, axis=2) * np.linalg.norm(b, axis=2)
            angles = np.degrees(np.arccos(np.clip((a * b).sum(axis=2) / np.maximum(denom, 1e-30), -1, 1)))
            ideal = 60 if n == 3 else 90
            face_skew = np.maximum((angles.max(axis=1)-ideal)/(180-ideal), (ideal-angles.min(axis=1))/ideal)
            skew = np.maximum(skew, np.where((denom <= 1e-30).any(axis=1), 1, face_skew))
        all_centres.append(centres)
        all_quality.append(quality)
        all_skew.append(skew)
        all_volume.append(volume)

    centres = np.concatenate(all_centres)
    quality = np.concatenate(all_quality)
    volumes = np.concatenate(all_volume)
    ratio = np.ones(len(centres))
    for group in face_groups.values():
        if not group:
            continue
        keys, normals, owners = (np.concatenate(parts) for parts in zip(*group))
        order = np.lexsort(keys.T)
        shared = (keys[order[1:]] == keys[order[:-1]]).all(axis=1)
        faces = order[:-1][shared]
        owner, neighbour = owners[faces], owners[order[1:][shared]]
        delta = centres[neighbour] - centres[owner]
        score = abs((normals[faces] * delta).sum(axis=1)) / np.maximum(np.linalg.norm(delta, axis=1), 1e-30)
        np.minimum.at(quality, owner, score)
        np.minimum.at(quality, neighbour, score)
        pair_ratio = size_ratio(volumes[owner], volumes[neighbour])
        np.maximum.at(ratio, owner, pair_ratio)
        np.maximum.at(ratio, neighbour, pair_ratio)
    return np.clip(quality, 0, 1), np.clip(np.concatenate(all_skew), 0, 1), centres, ratio


def size_ratio(first, second):
    """Edge-length ratio of two neighbouring cells, cbrt(larger / smaller volume):
    a snappyHexMesh 2:1 refinement step gives 2."""
    low, high = np.minimum(first, second), np.maximum(first, second)
    return np.where(low > 1e-30, np.cbrt(high / np.maximum(low, 1e-30)), 1.0)


# OpenFOAM skewness (checkMesh flags faces above 4); the last band holds the rest.
FOAM_SKEW_BANDS = [0, 0.25, 0.5, 1, 2, 4]


def polymesh_quality(mesh):
    """Orthogonality and OpenFOAM skewness per cell of a polyMesh (snappyHexMesh:
    Hex Dominant has no Gmsh file), cell centres in mm.

    Cell and face centres follow OpenFOAM: faces split into triangles about
    their vertex average, cells into pyramids on their faces. Orthogonality of a
    face is |S·d| / (|S||d|) with d from the owner centre to the neighbour centre
    (boundary faces: to the face centre); a cell takes its worst face, like the
    Gmsh meshes (quality_fields). Its arccos is checkMesh's non-orthogonality.
    Skewness is checkMesh's: the distance between the face centre and where d
    crosses the face, over |d|."""
    import cfd_case

    owners = np.array(cfd_case.labels(mesh / "owner"))
    neighbours = np.array(cfd_case.labels(mesh / "neighbour"))
    points = np.array(cfd_case.mesh_points(mesh), dtype=float) * 1000
    faces = list(cfd_case.mesh_faces(mesh, len(owners), len(points)))
    cells = int(max(owners.max(initial=-1), neighbours.max(initial=-1))) + 1
    if not 0 < cells <= MAX_CELLS or len(neighbours) >= len(owners):
        raise ValueError("OpenFOAM 메쉬의 셀 목록이 올바르지 않습니다.")
    centre = np.zeros((len(faces), 3))
    area = np.zeros((len(faces), 3))
    by_size = {}
    for index, face in enumerate(faces):
        by_size.setdefault(len(face), []).append(index)
    for size, indices in by_size.items():
        indices = np.array(indices)
        xyz = points[np.array([faces[i] for i in indices])]
        middle = xyz.mean(axis=1)
        following = np.roll(xyz, -1, axis=1)
        normals = np.cross(xyz - middle[:, None], following - middle[:, None])
        weights = np.linalg.norm(normals, axis=2)
        centroids = (xyz + following + middle[:, None]) / 3
        total = weights.sum(axis=1)
        centre[indices] = np.where(total[:, None] > 1e-30,
                                   (centroids * weights[..., None]).sum(axis=1) / np.maximum(total, 1e-30)[:, None], middle)
        area[indices] = normals.sum(axis=1) / 2
    # Pyramid decomposition about a first estimate (mean of face centres).
    count = np.bincount(owners, minlength=cells) + np.bincount(neighbours, minlength=cells)
    estimate = np.zeros((cells, 3))
    np.add.at(estimate, owners, centre)
    np.add.at(estimate, neighbours, centre[:len(neighbours)])
    estimate /= np.maximum(count, 1)[:, None]
    volume = np.zeros(cells)
    moment = np.zeros((cells, 3))
    for side, sign in ((owners, 1), (neighbours, -1)):
        f = np.arange(len(side))
        pyramid = np.abs(sign * (area[f] * (centre[f] - estimate[side])).sum(axis=1)) / 3
        np.add.at(volume, side, pyramid)
        np.add.at(moment, side, pyramid[:, None] * (0.75 * centre[f] + 0.25 * estimate[side]))
    cell_centre = np.where(volume[:, None] > 1e-30, moment / np.maximum(volume, 1e-30)[:, None], estimate)

    internal = len(neighbours)
    inner = owners[:internal]
    s, fc = area[:internal], centre[:internal]
    delta = cell_centre[neighbours] - cell_centre[inner]
    along = (s * delta).sum(axis=1)
    size = np.linalg.norm(s, axis=1) * np.linalg.norm(delta, axis=1)
    orthogonality = np.where(size > 1e-30, np.abs(along) / np.maximum(size, 1e-30), 0)
    # primitiveMeshTools face skewness: sv runs from where d crosses the face
    # plane to the face centre, over the face's extent along sv (at least 0.2|d|;
    # boundary faces use d along the normal and at least 0.4|d|).
    outer = owners[internal:]
    offset = centre - cell_centre[owners]
    d = np.empty((len(faces), 3))
    d[:internal] = delta
    unit = area[internal:] / np.maximum(np.linalg.norm(area[internal:], axis=1), 1e-30)[:, None]
    d[internal:] = unit * (unit * offset[internal:]).sum(axis=1)[:, None]
    along_d = (area * d).sum(axis=1)
    sv = offset - ((area * offset).sum(axis=1) / np.where(np.abs(along_d) > 1e-30, along_d, 1e-30))[:, None] * d
    sv_length = np.linalg.norm(sv, axis=1)
    direction = sv / np.maximum(sv_length, 1e-30)[:, None]
    extent = np.linalg.norm(d, axis=1) * np.where(np.arange(len(faces)) < internal, 0.2, 0.4)
    for size, indices in by_size.items():
        indices = np.array(indices)
        corners = points[np.array([faces[i] for i in indices])] - centre[indices][:, None]
        reach = np.abs((corners * direction[indices][:, None]).sum(axis=2)).max(axis=1)
        extent[indices] = np.maximum(extent[indices], reach)
    face_skew = sv_length / np.maximum(extent, 1e-30)
    skew, boundary_skew = face_skew[:internal], face_skew[internal:]

    # Orthogonality over internal faces as checkMesh reports non-orthogonality;
    # a cell with none (a lone cell) stays 1.
    quality = np.ones(cells)
    skewness = np.zeros(cells)
    for side in (inner, neighbours):
        np.minimum.at(quality, side, orthogonality)
        np.maximum.at(skewness, side, skew)
    np.maximum.at(skewness, outer, boundary_skew)
    ratio = np.ones(cells)
    pair_ratio = size_ratio(volume[inner], volume[neighbours])
    for side in (inner, neighbours):
        np.maximum.at(ratio, side, pair_ratio)
    return np.clip(quality, 0, 1), skewness, cell_centre, ratio


def spectrum(values, bands):
    # The last band also holds values above it (OpenFOAM skewness is unbounded).
    edges = [*bands[:-1], max(bands[-1], float(values.max()))]
    return dict(min=float(values.min()), mean=float(values.mean()), max=float(values.max()),
                bands=bands, counts=np.histogram(values, bins=edges)[0].tolist())


def polymesh(case):
    """The case's polyMesh: snappyHexMesh output, or the solver's copy."""
    import cfd_case

    for mesh in (case / cfd_case.SNAPPY_MESH / "polyMesh", case / "constant" / "polyMesh"):
        if (mesh / "faces").is_file():
            return mesh
    return None


# Non-orthogonality as OpenFOAM treats it: up to 20° needs no correctors, up to
# 45° correctors keep it accurate, 65-70° is risky and checkMesh fails above 70°.
ANGLE_BANDS = [0, 20, 45, 65, 70, 90]
ANGLE_GRADES = ["보정 불필요", "보정으로 충분", "주의", "위험", "불합격"]
# Neighbour edge-length ratio: 2 is one snappyHexMesh refinement step.
RATIO_BANDS = [1, 1.25, 1.5, 2, 3, 4]
RATIO_GRADES = ["매우 완만", "완만", "보통", "세분화 경계", "급격"]
# Cells drawn on the map: worst first from this angle, so any threshold the
# screen offers (20, 45, 65°) is a prefix of the list.
MAP_FROM_DEG = 20
MAP_POINTS = 2000


@lru_cache(maxsize=6)
def inspect(case):
    if (case / "domain.msh").is_file():
        quality, skew, centres, ratio = quality_fields(case / "domain.msh")
        skew_label, skew_bands = "equiangle", SKEW_BANDS
    else:
        mesh = polymesh(case)
        if mesh is None:
            raise ValueError("이 실행에는 품질을 계산할 메쉬가 없습니다.")
        quality, skew, centres, ratio = polymesh_quality(mesh)
        skew_label, skew_bands = "openfoam", FOAM_SKEW_BANDS
    angle = np.degrees(np.arccos(np.clip(quality, 0, 1)))
    bad = np.flatnonzero(quality < 0.9)
    over = np.flatnonzero(angle > MAP_FROM_DEG)
    worst = over[np.argsort(-angle[over], kind="stable")][:MAP_POINTS]
    legacy_counts = np.histogram(quality, bins=[0, 0.5, 0.75, 0.9, 0.99, 1])[0].tolist()
    return dict(minimum=float(quality.min()), counts=legacy_counts, below=len(bad),
                points=centres[worst].tolist(), angles=np.round(angle[worst], 2).tolist(),
                map_from_deg=MAP_FROM_DEG,
                orthogonality=spectrum(quality, ORTHOGONAL_BANDS),
                non_orthogonality={**spectrum(angle, ANGLE_BANDS), "grades": ANGLE_GRADES},
                size_ratio={**spectrum(ratio, RATIO_BANDS), "grades": RATIO_GRADES},
                skewness={**spectrum(skew, skew_bands), "kind": skew_label},
                max_non_orthogonality_deg=float(angle.max()))
