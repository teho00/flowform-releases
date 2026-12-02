"""Build exact planar PEMFC channels and their extrusion in millimetres."""

from math import cos, floor, pi, sin

from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import (
    BRepBuilderAPI_MakeEdge, BRepBuilderAPI_Transform, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeWire,
)
from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder, BRepPrimAPI_MakePrism
from OCP.GC import GC_MakeArcOfCircle
from OCP.gp import gp_Ax2, gp_Dir, gp_Pln, gp_Pnt, gp_Trsf, gp_Vec
from OCP.TopAbs import TopAbs_FACE
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS
from OCP.TopTools import TopTools_ListOfShape

from cad_sketch import MAX_COORDINATE, MIN_DIMENSION, real_number


def channel_dimensions(operation):
    labels = {"width": "활성면적 가로", "length": "활성면적 세로", "channel": "채널 폭",
              "rib": "리브 폭", "depth": "채널 깊이", "extension": "입·출구 연장 길이"}
    dimensions = {key: real_number(operation.get(key), label) for key, label in labels.items()}
    for key, value in dimensions.items():
        if value < MIN_DIMENSION:
            raise ValueError(f"{labels[key]}는 {MIN_DIMENSION:g} mm 이상으로 입력하세요.")
    width, length, channel, rib, depth, extension = (dimensions[key] for key in labels)
    lanes = operation.get("parallel")
    if type(lanes) is not int or not 1 <= lanes <= 128:
        raise ValueError("병렬 채널 수는 1~128의 정수로 입력하세요.")
    turn = operation.get("turn")
    if turn not in ("square", "curved"):
        raise ValueError("직각 또는 곡률 턴을 선택하세요.")
    pitch = channel + rib
    slots = floor((length + rib) / pitch + 1e-10)
    rows = slots // lanes
    # The parallel stripes meet common headers on opposite ends.
    if lanes > 1 and rows % 2 == 0:
        rows -= 1
    if rows < 1:
        raise ValueError("활성면적 세로를 늘리거나 채널 폭·리브 폭·병렬 수를 줄여 한 줄 이상을 확보하세요.")
    if slots > 128:
        raise ValueError("유로 줄 수는 최대 128줄입니다. 폭이나 리브를 늘리세요.")
    port = operation.get("port", "side")
    if port not in ("side", "hole"):
        raise ValueError("입·출구 형식은 옆으로 연장 또는 관통 구멍을 선택하세요.")
    hole = None
    if port == "hole":
        hole = real_number(operation.get("portDiameter"), "관통 구멍 지름")
        # The hole top must not reach the floor of the neighbouring row.
        if hole < MIN_DIMENSION or hole / 2 > pitch - channel / 2 - MIN_DIMENSION:
            raise ValueError("관통 구멍 지름은 옆 줄 채널에 닿지 않도록 (2 × 피치 − 채널 폭)보다 작게 입력하세요.")
    if port == "side" and lanes > 1 and extension < channel + 2 * MIN_DIMENSION:
        raise ValueError("병렬 유로의 입·출구 연장 길이는 공통 헤더가 들어가도록 채널 폭보다 길게 입력하세요.")
    margin = (pitch + channel) / 2 if rows > 1 else 0
    # Parallel through-hole plates keep both headers (one rib + one channel each) inside the active width.
    active = width - 2 * pitch if hole and lanes > 1 else width
    if active - 2 * margin < MIN_DIMENSION or width + extension > MAX_COORDINATE:
        raise ValueError("턴 사이에 직선 구간을 확보하도록 활성면적 가로와 연장 길이를 확인하세요.")
    radius = pitch / 2
    if turn == "curved" and operation.get("radius") is not None:
        radius = real_number(operation["radius"], "중심선 반경")
        if rows > 1 and (radius < channel / 2 + MIN_DIMENSION or radius > pitch / 2):
            raise ValueError("곡률 반경은 채널 폭의 절반보다 크고, 채널 피치의 절반 이하여야 합니다.")
    return width, length, channel, depth, extension, lanes, turn, pitch, rows, margin, radius, hole


def rectangle(x0, x1, y0, y1):
    polygon = BRepBuilderAPI_MakePolygon()
    for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1)):
        polygon.Add(gp_Pnt(x, y, 0))
    polygon.Close()
    return BRepBuilderAPI_MakeFace(polygon.Wire()).Face()


def annular_turn(x, y, side, radius, half_width, start, end):
    outer, inner = radius + half_width, radius - half_width

    def point(r, angle):
        return gp_Pnt(x + side * r * cos(angle), y + r * sin(angle), 0)

    def arc(r, first, last):
        curve = GC_MakeArcOfCircle(point(r, first), point(r, (first + last) / 2), point(r, last))
        return BRepBuilderAPI_MakeEdge(curve.Value()).Edge()

    wire = BRepBuilderAPI_MakeWire()
    wire.Add(arc(outer, start, end))
    wire.Add(BRepBuilderAPI_MakeEdge(point(outer, end), point(inner, end)).Edge())
    wire.Add(arc(inner, end, start))
    wire.Add(BRepBuilderAPI_MakeEdge(point(inner, start), point(outer, start)).Edge())
    plane = gp_Pln(gp_Pnt(0, 0, 0), gp_Dir(0, 0, 1))
    return BRepBuilderAPI_MakeFace(plane, wire.Wire(), True).Face()


def union_face(faces):
    if len(faces) == 1:
        return faces[0]
    args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
    args.Append(faces[0])
    for face in faces[1:]:
        tools.Append(face)
    fuse = BRepAlgoAPI_Fuse()
    fuse.SetArguments(args)
    fuse.SetTools(tools)
    fuse.Build()
    if not fuse.IsDone():
        raise ValueError("사행 유로 윤곽을 결합하지 못했습니다. 채널 치수를 확인하세요.")
    fuse.SimplifyResult()
    explorer = TopExp_Explorer(fuse.Shape(), TopAbs_FACE)
    if not explorer.More():
        raise ValueError("사행 유로에서 닫힌 면을 찾지 못했습니다.")
    face = TopoDS.Face_s(explorer.Current())
    explorer.Next()
    if explorer.More():
        raise ValueError("사행 유로를 연결된 하나의 면으로 만들지 못했습니다.")
    return face


def serpentine_channel(operation):
    width, length, channel, depth, extension, lanes, turn, pitch, rows, margin, radius, hole = channel_dimensions(operation)
    shift = pitch if hole and lanes > 1 else 0
    width -= 2 * shift
    half = channel / 2
    first_y = (length - (rows * lanes - 1) * pitch) / 2
    last_y = length - first_y
    faces = []
    # Side ports put the headers half the remaining extension away; through-holes keep one rib to the turns.
    gap = 0 if lanes == 1 else (pitch - channel if hole else (extension - channel) / 2)
    terminal = 0 if hole else (extension if lanes == 1 else gap)

    def across(first, last, y):
        return rectangle(min(first, last), max(first, last), y - half, y + half)

    for lane in range(lanes):
        base = first_y + lane * rows * pitch
        for row in range(rows):
            y = base + row * pitch
            x0, x1 = margin, width - margin
            if row == 0:
                x0 = -terminal if lanes == 1 else -gap
            if row == rows - 1:
                end = terminal if lanes == 1 else gap
                if row % 2 == 0:
                    x1 = width + end
                else:
                    x0 = -end
            faces.append(across(x0, x1, y))
            if row == rows - 1:
                continue
            side = 1 if row % 2 == 0 else -1
            cx = width - margin if side == 1 else margin
            if turn == "square":
                edge = width if side == 1 else 0
                faces.extend([across(cx, edge, y), across(cx, edge, y + pitch),
                              rectangle(min(edge, edge - side * channel), max(edge, edge - side * channel),
                                        y + half, y + pitch - half)])
            elif abs(pitch - 2 * radius) < 1e-9:
                faces.append(annular_turn(cx, y + radius, side, radius, half, -pi / 2, pi / 2))
            else:
                faces.extend([annular_turn(cx, y + radius, side, radius, half, -pi / 2, 0),
                              annular_turn(cx, y + pitch - radius, side, radius, half, 0, pi / 2),
                              rectangle(cx + side * radius - half, cx + side * radius + half,
                                        y + radius, y + pitch - radius)])

    ports = ((-extension, first_y, depth / 2),
             (width + extension if rows % 2 else -extension, last_y, depth / 2))
    if lanes > 1:
        middle = length / 2
        faces.extend([rectangle(-gap - channel, -gap, first_y - half, last_y + half),
                      rectangle(width + gap, width + gap + channel, first_y - half, last_y + half)])
        if not hole:
            faces.extend([across(-extension, -gap - channel, middle),
                          across(width + gap + channel, width + extension, middle)])
        ports = ((-extension, middle, depth / 2), (width + extension, middle, depth / 2))
    solid = BRepPrimAPI_MakePrism(union_face(faces), gp_Vec(0, 0, depth), True).Shape()
    if hole:
        # Through-holes sit at the diagonal channel ends (header ends when parallel) and drop below the floor.
        # A hole wider than the channel is pulled inward so it stays inside the outline.
        inset = max(half, hole / 2)
        if lanes > 1:
            centers = ((-gap - channel + inset, last_y), (width + gap + channel - inset, first_y))
        else:
            centers = ((inset, first_y), (width - inset if (rows - 1) % 2 == 0 else inset, last_y))
        for x, y in centers:
            cylinder = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(x, y, -extension), gp_Dir(0, 0, 1)), hole / 2, extension).Shape()
            fuse = BRepAlgoAPI_Fuse(solid, cylinder)
            if not fuse.IsDone():
                raise ValueError("관통 구멍을 유로와 결합하지 못했습니다. 구멍 지름과 연장 길이를 확인하세요.")
            fuse.SimplifyResult()
            solid = fuse.Shape()
        ports = tuple((x, y, -extension) for x, y in centers)
    if shift:
        move = gp_Trsf()
        move.SetTranslation(gp_Vec(shift, 0, 0))
        solid = BRepBuilderAPI_Transform(solid, move, True).Shape()
        ports = tuple((x + shift, y, z) for x, y, z in ports)
    return solid, ports
