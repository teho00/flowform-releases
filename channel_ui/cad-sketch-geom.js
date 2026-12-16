import {formatDisplayNumber} from '/ui-format.js';

const RAD = Math.PI / 180;
const FULL_TURN = 2 * Math.PI;
const OPEN_ARCS = new Set(['arc', 'ellipseArc']);

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const subtract = (a, b) => a.map((value, index) => value - b[index]);
const unit = (vector) => {
  const length = Math.hypot(...vector);
  return length > 1e-12 ? vector.map((coordinate) => coordinate / length) : null;
};

export function roundMm(value) {
  const rounded = Math.round(value * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

const positiveAngle = (angle) => ((angle % FULL_TURN) + FULL_TURN) % FULL_TURN;
const polarPoint = (x, y, radius, angle) => [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];

export function arcPoint(arc, t) {
  const angle = arc.startAngle + t * arc.sweep;
  return [arc.x + (arc.radius ?? arc.rx) * Math.cos(angle), arc.y + (arc.radius ?? arc.ry) * Math.sin(angle)];
}

export function arcThrough(start, through, end) {
  const [a, b] = subtract(through, start), [c, d] = subtract(end, start);
  const divisor = 2 * (a * d - b * c);
  if (Math.abs(divisor) <= 1e-9 * Math.hypot(a, b) * Math.hypot(c, d)) return null;
  const first = a * a + b * b, second = c * c + d * d;
  const offset = [(d * first - b * second) / divisor, (a * second - c * first) / divisor];
  const [x, y] = offset.map((value, axis) => start[axis] + value);
  const startAngle = Math.atan2(-offset[1], -offset[0]);
  const toThrough = positiveAngle(Math.atan2(through[1] - y, through[0] - x) - startAngle);
  const toEnd = positiveAngle(Math.atan2(end[1] - y, end[0] - x) - startAngle);
  return {kind: 'arc', x, y, radius: Math.hypot(...offset), startAngle,
    sweep: toThrough < toEnd ? toEnd : toEnd - FULL_TURN};
}

export function tangentArc(start, direction, end) {
  const delta = subtract(end, start), normal = [-direction[1], direction[0]];
  const height = delta[0] * normal[0] + delta[1] * normal[1];
  if (Math.abs(height) < 1e-8) return null;
  const distance = (delta[0] ** 2 + delta[1] ** 2) / (2 * height);
  const [x, y] = start.map((value, axis) => value + distance * normal[axis]);
  const startAngle = Math.atan2(start[1] - y, start[0] - x);
  const endAngle = Math.atan2(end[1] - y, end[0] - x);
  const sense = Math.sign(distance);
  return {kind: 'arc', x, y, radius: Math.abs(distance), startAngle,
    sweep: sense * positiveAngle(sense * (endAngle - startAngle))};
}

export function curveEnds(entity) {
  if (entity.kind === 'line') return [[entity.x1, entity.y1], [entity.x2, entity.y2]];
  if (OPEN_ARCS.has(entity.kind)) return [arcPoint(entity, 0), arcPoint(entity, 1)];
  return [];
}

export function outwardTangent(entity, endpoint) {
  if (entity.kind === 'line') {
    const ends = curveEnds(entity);
    return unit(subtract(ends[endpoint], ends[1 - endpoint]));
  }
  const angle = entity.startAngle + endpoint * entity.sweep;
  const sense = Math.sign(entity.sweep) * (endpoint ? 1 : -1);
  return [-sense * Math.sin(angle), sense * Math.cos(angle)];
}

export function sketchOutline(entity) {
  const {kind, x, y, x1, y1, x2, y2, width, length, radius, rx, ry} = entity;
  if (kind === 'point') return [[x, y]];
  if (kind === 'line') return [[x1, y1], [x2, y2]];
  if (kind === 'rectangle') return [[x, y], [x + width, y], [x + width, y + length], [x, y + length]];
  if (OPEN_ARCS.has(kind)) {
    const divisions = Math.max(4, Math.ceil(64 * Math.abs(entity.sweep) / FULL_TURN));
    return Array.from({length: divisions + 1}, (_, i) => arcPoint(entity, i / divisions));
  }
  return Array.from({length: 64}, (_, i) => {
    const angle = i * Math.PI / 32;
    return [x + Math.cos(angle) * (radius ?? rx), y + Math.sin(angle) * (radius ?? ry)];
  });
}

export function sketchEntity(kind, start, end) {
  const [x, y] = start, [u, v] = end;
  if (kind === 'point') return {kind, x: u, y: v};
  if (kind === 'line') return {kind, x1: x, y1: y, x2: u, y2: v};
  const width = Math.abs(x - u), length = Math.abs(y - v);
  if (kind === 'rectangle') return {kind, x: Math.min(x, u), y: Math.min(y, v), width, length};
  if (kind === 'circle') return {kind, x, y, radius: Math.hypot(width, length)};
  return {kind, x, y, rx: width, ry: length};
}

export function drawable(entity) {
  if (!entity) return false;
  const {kind, x1, y1, x2, y2, width, length, radius, rx, ry} = entity;
  if (kind === 'point') return true;
  if (kind === 'line') return Math.hypot(x2 - x1, y2 - y1) > 0;
  if (kind === 'rectangle') return width > 0 && length > 0;
  if (kind === 'circle') return radius > 0;
  if (kind === 'arc') return radius >= 0.0001 && radius <= 1_000_000 &&
    Math.abs(entity.sweep) >= 1e-8 && Math.abs(entity.sweep) < FULL_TURN - 1e-8;
  return rx > 0 && ry > 0;
}

export function sketchDimensions(entity) {
  const {kind, x, y, x1, y1, x2, y2, width, length, radius, rx, ry} = entity;
  const mm = formatDisplayNumber;
  if (kind === 'point') return 'X ' + mm(x) + ' · Y ' + mm(y) + ' mm';
  if (kind === 'line') return `길이 ${mm(Math.hypot(x2 - x1, y2 - y1))} mm · ${mm(Math.atan2(y2 - y1, x2 - x1) / RAD)}°`;
  if (kind === 'rectangle') return mm(width) + ' × ' + mm(length) + ' mm';
  if (kind === 'circle') return 'R ' + mm(radius) + ' mm';
  if (kind === 'arc') return `R ${mm(radius)} mm · ${mm(Math.abs(entity.sweep) / RAD)}°`;
  return 'Rx ' + mm(rx) + ' · Ry ' + mm(ry) + ' mm';
}

export function precisionDimensions(entity) {
  if (!entity) return [];
  const {kind, x, y, x1, y1, x2, y2, width, length, radius, rx, ry} = entity;
  const distance = (value) => ({value, min: 0.0001, max: 1_000_000});
  if (kind === 'point') return [{label: 'X 위치 (mm)', value: x}, {label: 'Y 위치 (mm)', value: y}];
  if (kind === 'line') return [
    {label: '길이 (mm)', ...distance(Math.hypot(x2 - x1, y2 - y1))},
    {label: '각도 (°)', value: Math.atan2(y2 - y1, x2 - x1) / RAD, angular: true},
  ];
  if (kind === 'rectangle') return [{label: '폭 (mm)', ...distance(width)}, {label: '높이 (mm)', ...distance(length)}];
  if (kind === 'ellipse') return [{label: 'X 반지름 (mm)', ...distance(rx)}, {label: 'Y 반지름 (mm)', ...distance(ry)}];
  if (kind === 'arc') return [
    {label: '반지름 (mm)', ...distance(radius)},
    {label: '중심각 (°)', value: Math.abs(entity.sweep) / RAD, min: 0.000001, max: 359.999999, angular: true},
  ];
  return [{label: '반지름 (mm)', ...distance(radius)}];
}

export function preciseEntity(gesture, values) {
  const {entity, start, point} = gesture;
  const [first, second] = values;
  if (entity.kind === 'point') return sketchEntity('point', start, values);
  if (entity.kind === 'line') return sketchEntity('line', start, polarPoint(...start, first, second * RAD));
  if (entity.kind === 'arc') {
    const anchor = arcPoint(entity, 0);
    const [x, y] = polarPoint(...anchor, -first, entity.startAngle);
    return {...entity, x, y, radius: first, sweep: Math.sign(entity.sweep) * second * RAD};
  }
  if (entity.kind === 'circle') return {...entity, radius: first};
  const next = values.map((value, axis) => start[axis] + (point[axis] < start[axis] ? -value : value));
  const result = sketchEntity(entity.kind, start, next);
  if (entity.kind === 'rectangle') return {...result, width: first, length: second};
  return {...result, rx: first, ry: second};
}

export function nearestSegment(point, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const length2 = dx * dx + dy * dy;
  const t = length2 > 0 ? clamp(((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / length2, 0, 1) : 0;
  return {t, distance: Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dy))};
}

export function closestCurvePoint(curve, point) {
  if (curve.kind === 'line') {
    const [a, b] = curveEnds(curve);
    const {t} = nearestSegment(point, a, b);
    return a.map((value, axis) => value + (b[axis] - value) * t);
  }
  if (curve.kind === 'circle' || curve.kind === 'ellipse' || OPEN_ARCS.has(curve.kind)) {
    const {x, y, radius, startAngle, sweep} = curve;
    const rx = radius ?? curve.rx, ry = radius ?? curve.ry;
    const angle = Math.atan2((point[1] - y) / ry, (point[0] - x) / rx);
    if (OPEN_ARCS.has(curve.kind)) {
      const sense = Math.sign(sweep);
      if (positiveAngle(sense * (angle - startAngle)) > Math.abs(sweep)) {
        const [a, b] = curveEnds(curve);
        return Math.hypot(...subtract(point, a)) < Math.hypot(...subtract(point, b)) ? a : b;
      }
    }
    return [x + rx * Math.cos(angle), y + ry * Math.sin(angle)];
  }
  if (curve.kind === 'rectangle') {
    const outline = sketchOutline(curve);
    let best, distance = Infinity;
    for (const [index, a] of outline.entries()) {
      const b = outline[(index + 1) % outline.length];
      const hit = nearestSegment(point, a, b);
      if (hit.distance < distance) {
        distance = hit.distance;
        best = a.map((value, axis) => value + (b[axis] - value) * hit.t);
      }
    }
    return best;
  }
  return null;
}

export function collectIntersections(segments) {
  const points = new Map();
  for (const {entityId, curve} of segments ?? []) {
    for (const point of curveEnds(curve)) {
      const key = point.map((coordinate) => Math.round(coordinate / 1e-7)).join(',');
      const match = points.get(key);
      if (match) match.entities.add(entityId);
      else points.set(key, {point, entities: new Set([entityId])});
    }
  }
  return [...points.values()].filter(({entities}) => entities.size > 1);
}

export function footprint(positions, plane) {
  const triangles = [];
  for (let i = 0; i < positions.length; i += 9) {
    const points = [i, i + 3, i + 6].map((offset) => {
      const relative = subtract(positions.slice(offset, offset + 3), plane.origin);
      return [dot(relative, plane.x), dot(relative, plane.y)];
    });
    const [xs, ys] = [0, 1].map((axis) => points.map((point) => point[axis]));
    const bounds = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    if (bounds[2] > bounds[0] && bounds[3] > bounds[1]) triangles.push({points, bounds});
  }
  return triangles.sort((first, second) => first.bounds[0] - second.bounds[0]);
}

export function triangleOverlap(a, b) {
  for (const triangle of [a, b]) {
    for (let i = 0; i < 3; i++) {
      const p = triangle[i], q = triangle[(i + 1) % 3];
      const [x, y] = [q[1] - p[1], p[0] - q[0]];
      const limit = 1e-8 * Math.hypot(x, y);
      const samples = (points) => points.map((point) => x * (point[0] - p[0]) + y * (point[1] - p[1]));
      const first = samples(a), second = samples(b);
      if (Math.min(Math.max(...first), Math.max(...second)) - Math.max(Math.min(...first), Math.min(...second)) <= limit) {
        return false;
      }
    }
  }
  return true;
}

export function footprintsOverlap(first, second) {
  for (const a of first) {
    for (const b of second) {
      if (b.bounds[0] >= a.bounds[2]) break;
      if (b.bounds[2] <= a.bounds[0] || b.bounds[3] <= a.bounds[1] || b.bounds[1] >= a.bounds[3]) continue;
      if (triangleOverlap(a.points, b.points)) return true;
    }
  }
  return false;
}

export function resizeSketch(hit, start, next) {
  const {entity, corner, side} = hit;
  const {kind, x, y, x1, y1, x2, y2, width, length, rx, ry} = entity;
  const [u, v] = next;
  if (kind === 'point') return {...entity, x: u, y: v};
  if (kind === 'line') {
    if (corner === 0) return {...entity, x1: u, y1: v};
    if (corner === 1) return {...entity, x2: u, y2: v};
    const [du, dv] = [u - start[0], v - start[1]];
    return {...entity, x1: x1 + du, y1: y1 + dv, x2: x2 + du, y2: y2 + dv};
  }
  if (kind === 'circle' || kind === 'arc') return {...entity, radius: Math.hypot(u - x, v - y)};
  if (kind === 'ellipse' || kind === 'ellipseArc') return Math.abs((start[0] - x) / rx) >= Math.abs((start[1] - y) / ry)
    ? {...entity, rx: Math.abs(u - x)} : {...entity, ry: Math.abs(v - y)};
  const outline = sketchOutline(entity);
  if (corner !== null) return {...entity, ...sketchEntity('rectangle', outline[(corner + 2) % 4], [u, v])};
  const opposite = [x + width, y + length];
  if (side === 0) return {...entity, ...sketchEntity('rectangle', [x, v], opposite)};
  if (side === 1) return {...entity, ...sketchEntity('rectangle', [x, y], [u, opposite[1]])};
  if (side === 2) return {...entity, ...sketchEntity('rectangle', [x, y], [opposite[0], v])};
  return {...entity, ...sketchEntity('rectangle', [u, y], opposite)};
}

export function translatedSketch(entity, [dx, dy]) {
  if (entity.kind === 'line') {
    return {...entity, x1: entity.x1 + dx, y1: entity.y1 + dy, x2: entity.x2 + dx, y2: entity.y2 + dy};
  }
  return {...entity, x: entity.x + dx, y: entity.y + dy};
}
