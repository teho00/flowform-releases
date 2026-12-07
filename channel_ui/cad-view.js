import {clearPublicationDownload, downloadPublication, publicationName} from '/publication-export.js';
const RAD = Math.PI / 180;
const FULL_TURN = 2 * Math.PI;
const SNAP_DISTANCE = 10;
const CURVE_TOOLS = new Set(['trim', 'split', 'round', 'offset', 'project', 'construction']);
const ARC_TOOLS = new Set(['arc', 'tangent-arc']);
const isSketchSelectionTool = (tool) => tool === 'select' || tool === 'move';
const bypassSketchSnap = (event) => event.shiftKey || event.altKey;
const OPEN_ARCS = new Set(['arc', 'ellipseArc']);
const DEPTH_DRAG_THRESHOLD = 4;
const AXIS_SIZE = 72;
const AXIS_INSET = 12;
const AXIS_BOTTOM = 45;
const AXIS_SPAN = 1.3;
const AXIS_LENGTH = 0.89;
const AXES = [
  ['x', [1, 0, 0], [0.95, 0.43, 0.47, 1]],
  ['y', [0, 1, 0], [0.44, 0.87, 0.62, 1]],
  ['z', [0, 0, 1], [0.42, 0.73, 1, 1]],
];
const PLANE_PATCH = [[0.16, 0.16], [0.57, 0.16], [0.57, 0.57], [0.16, 0.57]];
const REFERENCE_FACETS = [
  ['xy', 0, 1],
  ['yz', 1, 2],
  ['xz', 0, 2],
];
const VIEWS = {
  iso: [-55 * RAD, 30 * RAD],
  top: [-Math.PI / 2, Math.PI / 2],
  front: [-Math.PI / 2, 0],
  right: [0, 0],
  left: [Math.PI, 0],
};

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const subtract = (a, b) => a.map((value, index) => value - b[index]);
const anglesToBasis = (az, el) => ({
  right: [-Math.sin(az), Math.cos(az), 0],
  up: [-Math.sin(el) * Math.cos(az), -Math.sin(el) * Math.sin(az), Math.cos(el)],
  forward: [Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el)],
});
const rotateVec = (v, axis, angle) => {
  const c = Math.cos(angle), s = Math.sin(angle), d = dot(axis, v);
  const k = [axis[1] * v[2] - axis[2] * v[1], axis[2] * v[0] - axis[0] * v[2], axis[0] * v[1] - axis[1] * v[0]];
  return [
    v[0] * c + k[0] * s + axis[0] * d * (1 - c),
    v[1] * c + k[1] * s + axis[1] * d * (1 - c),
    v[2] * c + k[2] * s + axis[2] * d * (1 - c),
  ];
};
const unit = (vector) => {
  const length = Math.hypot(...vector);
  return length > 1e-12 ? vector.map((coordinate) => coordinate / length) : null;
};
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];
const sketchNormal = (plane) => cross(plane.x, plane.y);
const worldPoint = (plane, [u, v]) => plane.origin.map((value, axis) => value + u * plane.x[axis] + v * plane.y[axis]);
const XY = {origin: [0, 0, 0], x: [1, 0, 0], y: [0, 1, 0]};
const DISPLAY = new Intl.NumberFormat('ko-KR', {maximumSignificantDigits: 3});
const COUNTS = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 0});

export function formatDisplayNumber(value) {
  if (!Number.isFinite(value)) return '—';
  if (value === 0) return '0';
  if (Math.abs(value) >= 0.001) return DISPLAY.format(value);
  const [mantissa, exponent] = value.toExponential(2).split('e');
  const power = Number(exponent);
  return `${Number(mantissa)}e${power < 0 ? '-' : '+'}${String(Math.abs(power)).padStart(2, '0')}`;
}

export function captureLength(value) {
  const magnitude = Math.abs(value);
  const [factor, unit] = magnitude >= 1000 ? [1000, 'm']
    : magnitude >= 10 ? [10, 'cm']
      : magnitude >= 1 || magnitude === 0 ? [1, 'mm']
        : magnitude >= 0.001 ? [0.001, 'µm'] : [0.000001, 'nm'];
  return formatDisplayNumber(value / factor) + ' ' + unit;
}

export const formatCount = value => Number.isFinite(value) ? COUNTS.format(value) : '—';

// Section slider (0..max fraction of the model extent) with a mm entry in place of
// the read-only position label. A typed value is kept exactly until the slider
// moves or the axis/extent changes; apply() redraws after an entry is committed.
// CAD (cad.js), fluid domain and mesh (flow.js) and contour (contour-view.js) use it.
function niceSectionStep(span) {
  if (!Number.isFinite(span) || span <= 0) return 0.01;
  const raw = span / 50;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const nice = norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10;
  return Number((nice * mag).toPrecision(2));
}

export function sectionEntry(slider, holder, apply) {
  holder.replaceChildren();
  holder.classList.add('section-entry');
  const name = document.createElement('span');
  const input = Object.assign(document.createElement('input'), {type: 'number', step: 'any'});
  input.setAttribute('aria-label', (slider.getAttribute('aria-label') ?? '단면 위치') + ' (mm)');
  holder.append(name, input, document.createTextNode(' mm'));
  let typed = null;  // {value, fraction, slider, key}
  let range = null;  // {axis, low, high}
  const key = () => range && range.axis + ':' + range.low + ':' + range.high;
  const valid = () => typed && typed.slider === slider.value && typed.key === key();
  const fraction = () => valid() ? typed.fraction : slider.valueAsNumber / Number(slider.max);
  const coordinate = () => valid() ? typed.value : range.low + fraction() * (range.high - range.low);
  const tidy = value => Math.abs(value) < 1e-9 ? 0 : value;
  let label = '';
  let stepSize = 0.01;
  function commitValue(value) {
    if (!range || !Number.isFinite(value)) { if (range) show(range.axis, range.low, range.high); return; }
    const clamped = Math.min(range.high, Math.max(range.low, tidy(value)));
    const span = range.high - range.low;
    const exact = span > 0 ? (clamped - range.low) / span : 0.5;
    slider.value = String(Math.round(exact * Number(slider.max)));
    typed = {value: clamped, text: String(Number(clamped.toPrecision(6))), fraction: exact, slider: slider.value, key: key()};
    input.value = typed.text;
    apply();
  }
  function show(axis, low, high) {
    range = {axis, low, high};
    stepSize = niceSectionStep(high - low);
    const value = tidy(coordinate());
    label = axis + ' = ' + formatDisplayNumber(value) + ' mm';
    name.textContent = axis + ' =';
    input.min = String(Number(low.toPrecision(6)));
    input.max = String(Number(high.toPrecision(6)));
    input.step = String(stepSize);
    input.title = formatDisplayNumber(tidy(low)) + ' ~ ' + formatDisplayNumber(tidy(high)) + ' mm (증감 ' + formatDisplayNumber(stepSize) + ' mm)';
    if (document.activeElement !== input) input.value = valid() ? typed.text : String(Number(value.toPrecision(4)));
    slider.setAttribute('aria-valuetext', label);
    return label;
  }
  input.addEventListener('change', () => commitValue(input.valueAsNumber));
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape' && range) { input.blur(); show(range.axis, range.low, range.high); }
    else if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && range) {
      event.preventDefault();
      const current = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : coordinate();
      commitValue(current + (event.key === 'ArrowUp' ? stepSize : -stepSize));
    }
    event.stopPropagation();  // keep CAD shortcuts (Esc, H, digits) out of the field
  });
  return {fraction, show, label: () => label};
}

export function formatArea(mm2) {
  if (!Number.isFinite(mm2)) return '—';
  const magnitude = Math.abs(mm2);
  if (magnitude === 0) return '0 mm²';
  if (magnitude >= 1e6) return `${formatDisplayNumber(mm2 / 1e6)} m²`;
  if (magnitude >= 1e4) return `${formatDisplayNumber(mm2 / 100)} cm²`;
  if (magnitude >= 0.01) return `${formatDisplayNumber(mm2)} mm²`;
  return `${formatDisplayNumber(mm2 * 1e6)} µm²`;
}

export function formatVolume(mm3) {
  if (!Number.isFinite(mm3)) return '—';
  const magnitude = Math.abs(mm3);
  if (magnitude === 0) return '0 mm³';
  if (magnitude >= 1e9) return `${formatDisplayNumber(mm3 / 1e9)} m³`;
  if (magnitude >= 1e6) return `${formatDisplayNumber(mm3 / 1e6)} L`;
  if (magnitude >= 1e4) return `${formatDisplayNumber(mm3 / 1e3)} cm³`;
  if (magnitude >= 0.001) return `${formatDisplayNumber(mm3)} mm³`;
  return `${formatDisplayNumber(mm3 * 1e9)} µm³`;
}

export function formatFlowRate(mlMin) {
  if (!Number.isFinite(mlMin)) return '—';
  const magnitude = Math.abs(mlMin);
  if (magnitude === 0) return '0 mL/min';
  if (magnitude >= 6e6) return `${formatDisplayNumber(mlMin / 6e7)} m³/s`;
  if (magnitude >= 1e3) return `${formatDisplayNumber(mlMin / 1e3)} L/min`;
  if (magnitude >= 0.01) return `${formatDisplayNumber(mlMin)} mL/min`;
  return `${formatDisplayNumber(mlMin * 1e3)} µL/min`;
}
function roundMm(value) {
  const rounded = Math.round(value * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

const positiveAngle = (angle) => ((angle % FULL_TURN) + FULL_TURN) % FULL_TURN;
const polarPoint = (x, y, radius, angle) => [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];

function arcPoint(arc, t) {
  const angle = arc.startAngle + t * arc.sweep;
  return [arc.x + (arc.radius ?? arc.rx) * Math.cos(angle), arc.y + (arc.radius ?? arc.ry) * Math.sin(angle)];
}

function arcThrough(start, through, end) {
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

function tangentArc(start, direction, end) {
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

function curveEnds(entity) {
  if (entity.kind === 'line') return [[entity.x1, entity.y1], [entity.x2, entity.y2]];
  if (OPEN_ARCS.has(entity.kind)) return [arcPoint(entity, 0), arcPoint(entity, 1)];
  return [];
}

function outwardTangent(entity, endpoint) {
  if (entity.kind === 'line') {
    const ends = curveEnds(entity);
    return unit(subtract(ends[endpoint], ends[1 - endpoint]));
  }
  const angle = entity.startAngle + endpoint * entity.sweep;
  const sense = Math.sign(entity.sweep) * (endpoint ? 1 : -1);
  return [-sense * Math.sin(angle), sense * Math.cos(angle)];
}

function sketchOutline(entity) {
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

function sketchEntity(kind, start, end) {
  const [x, y] = start, [u, v] = end;
  if (kind === 'point') return {kind, x: u, y: v};
  if (kind === 'line') return {kind, x1: x, y1: y, x2: u, y2: v};
  const width = Math.abs(x - u), length = Math.abs(y - v);
  if (kind === 'rectangle') return {kind, x: Math.min(x, u), y: Math.min(y, v), width, length};
  if (kind === 'circle') return {kind, x, y, radius: Math.hypot(width, length)};
  return {kind, x, y, rx: width, ry: length};
}

function drawable(entity) {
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

function sketchDimensions(entity) {
  const {kind, x, y, x1, y1, x2, y2, width, length, radius, rx, ry} = entity;
  const mm = formatDisplayNumber;
  if (kind === 'point') return 'X ' + mm(x) + ' · Y ' + mm(y) + ' mm';
  if (kind === 'line') return `길이 ${mm(Math.hypot(x2 - x1, y2 - y1))} mm · ${mm(Math.atan2(y2 - y1, x2 - x1) / RAD)}°`;
  if (kind === 'rectangle') return mm(width) + ' × ' + mm(length) + ' mm';
  if (kind === 'circle') return 'R ' + mm(radius) + ' mm';
  if (kind === 'arc') return `R ${mm(radius)} mm · ${mm(Math.abs(entity.sweep) / RAD)}°`;
  return 'Rx ' + mm(rx) + ' · Ry ' + mm(ry) + ' mm';
}

function precisionDimensions(entity) {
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

function preciseEntity(gesture, values) {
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

function nearestSegment(point, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const length2 = dx * dx + dy * dy;
  const t = length2 > 0 ? clamp(((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / length2, 0, 1) : 0;
  return {t, distance: Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dy))};
}

function closestCurvePoint(curve, point) {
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

function collectIntersections(segments) {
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

function footprint(positions, plane) {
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

function triangleOverlap(a, b) {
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

function footprintsOverlap(first, second) {
  for (const a of first) {
    for (const b of second) {
      if (b.bounds[0] >= a.bounds[2]) break;
      if (b.bounds[2] <= a.bounds[0] || b.bounds[3] <= a.bounds[1] || b.bounds[1] >= a.bounds[3]) continue;
      if (triangleOverlap(a.points, b.points)) return true;
    }
  }
  return false;
}

function resizeSketch(hit, start, next) {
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

function translatedSketch(entity, [dx, dy]) {
  if (entity.kind === 'line') {
    return {...entity, x1: entity.x1 + dx, y1: entity.y1 + dy, x2: entity.x2 + dx, y2: entity.y2 + dy};
  }
  return {...entity, x: entity.x + dx, y: entity.y + dy};
}

const VERTEX = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec3 aColor;
uniform vec3 uRight, uUp, uForward, uCenter, uSpan;
uniform vec2 uPan;
uniform float uBias;
varying vec3 vNormal;
varying vec3 vColor;
varying highp vec3 vWorld;
void main() {
  vWorld = aPosition;
  vec3 p = aPosition - uCenter;
  vec3 view = vec3(dot(p, uRight), dot(p, uUp), -dot(p, uForward));
  gl_Position = vec4((view.xy - uPan) / uSpan.xy, view.z / uSpan.z + uBias, 1.0);
  vNormal = aNormal;
  vColor = aColor;
}`;

const FRAGMENT = `
precision highp float;
uniform vec4 uColor;
uniform vec3 uRight, uUp, uForward;
uniform bool uLit;
uniform bool uVertexColor;
uniform vec4 uSection;
varying highp vec3 vWorld;
varying vec3 vNormal;
varying vec3 vColor;
void main() {
  if (dot(vWorld, uSection.xyz) > uSection.w) discard;
  float strength = 1.0;
  if (uLit) {
    vec3 normal = normalize(vNormal);
    if (dot(normal, uForward) < 0.0) normal = -normal;
    vec3 key = normalize(uForward * 0.60 + uUp * 0.75 - uRight * 0.36);
    strength = 0.49 + 0.51 * max(0.0, dot(normal, key));
  }
  vec3 base = uVertexColor ? vColor : uColor.rgb;
  gl_FragColor = vec4(base * strength, uColor.a);
}`;

function linkProgram(gl) {
  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader));
    }
    return shader;
  }
  const vertex = compile(gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  return program;
}

function uploadMesh(gl, mesh) {
  if (!mesh?.faces.length) return null;
  const totalFloats = mesh.faces.reduce((count, face) => count + face.positions.length * 2, 0);
  const vertices = new Float32Array(totalFloats);
  const hasVertexColors = mesh.faces.some((face) => face.colors);
  const colors = hasVertexColors ? new Float32Array(totalFloats / 2) : null;
  const ranges = new Map();
  let offset = 0;
  for (const face of mesh.faces) {
    const coordinates = face.positions;
    const firstVertex = offset / 6;
    ranges.set(face.id, [firstVertex, coordinates.length / 3]);
    if (colors && face.colors) colors.set(face.colors, firstVertex * 3);
    for (let i = 0; i < coordinates.length; i += 9) {
      const ab = [coordinates[i + 3] - coordinates[i], coordinates[i + 4] - coordinates[i + 1], coordinates[i + 5] - coordinates[i + 2]];
      const ac = [coordinates[i + 6] - coordinates[i], coordinates[i + 7] - coordinates[i + 1], coordinates[i + 8] - coordinates[i + 2]];
      const normal = [
        ab[1] * ac[2] - ab[2] * ac[1],
        ab[2] * ac[0] - ab[0] * ac[2],
        ab[0] * ac[1] - ab[1] * ac[0],
      ];
      const length = Math.hypot(normal[0], normal[1], normal[2]) || 1;
      const nx = normal[0] / length, ny = normal[1] / length, nz = normal[2] / length;
      for (let j = i; j < i + 9; j += 3) {
        vertices[offset] = coordinates[j];
        vertices[offset + 1] = coordinates[j + 1];
        vertices[offset + 2] = coordinates[j + 2];
        vertices[offset + 3] = nx;
        vertices[offset + 4] = ny;
        vertices[offset + 5] = nz;
        offset += 6;
      }
    }
  }
  const edges = wireCoordinates(mesh);
  function buffer(data) {
    const result = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, result);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return result;
  }
  return {
    mesh, ranges,
    faces: buffer(vertices), faceCount: vertices.length / 6,
    colors: colors ? buffer(colors) : null,
    edges: buffer(new Float32Array(edges)), edgeCount: edges.length / 3,
  };
}

// Smallest 1-2-5 step (…, 0.5, 1, 2, 5, 10, …) at or above `target`.
export function niceStep(target) {
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const candidates = [1, 2, 5, 10];
  return magnitude * candidates.find((factor) => target <= factor * magnitude * (1 + 1e-9));
}

function gridSpacing(scale) {
  return niceStep(scale / 9);
}

// Drawing and dragging land on round values: the step is about
// SNAP_INCREMENT_PX on screen, so zooming in gives finer increments.
const SNAP_INCREMENT_PX = 8;
const MAJOR_EVERY = 5;
export function snapIncrement(pixelsPerMm) {
  return pixelsPerMm > 0 ? niceStep(SNAP_INCREMENT_PX / pixelsPerMm) : 0;
}

export function roundToIncrement(value, increment) {
  if (!(increment > 0)) return value;
  // Rounding through the step's own decimals avoids 0.30000000000000004.
  const decimals = Math.max(0, -Math.floor(Math.log10(increment)) + 1);
  const rounded = Number((Math.round(value / increment) * increment).toFixed(decimals));
  return rounded === 0 ? 0 : rounded;
}

function circularOutline(x, y, z, radius) {
  const coordinates = [];
  for (let i = 0; i < 64; i++) {
    const angle = i * Math.PI / 32;
    coordinates.push(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius, z);
  }
  return coordinates;
}

function wireCoordinates(mesh, bodyId) {
  const values = [];
  for (const [index, line] of (mesh?.edges ?? []).entries()) {
    if (bodyId && mesh.edge_meta?.[index]?.body_id !== bodyId) continue;
    for (let i = 3; i < line.length; i += 3) values.push(...line.slice(i - 3, i + 3));
  }
  return values;
}

export const DOMAIN_COMPONENT_PALETTE = [
  [0.95, 0.68, 0.32, 0.72],
  [0.78, 0.56, 0.96, 0.72],
  [0.64, 0.86, 0.42, 0.72],
  [0.96, 0.52, 0.66, 0.72],
];

export function createViewport(canvas, {
  onPick, onSketch, onChange, onDepthChange, onDepthCommit, onDepthCancel, onSnapChange,
  onSketchCreate, onSketchEdit, onSketchMove, onSketchPull, onSketchSelect, onSketchSelectMany, onFillet, onDirectPreview, onDirectCommit, onDimensionPick,
  onSketchToolPick, onDomainComponentPick, previewSketchEdit, inspectMesh = false, captureFrames = false, allowSectionPick = false, captureName, captureEmpty = false, captureDetails, publicationModel,
} = {}) {
  const gl = canvas.getContext('webgl', {alpha: true, antialias: true, preserveDrawingBuffer: captureFrames});
  if (!gl) throw new Error('이 브라우저에서 WebGL 3D 뷰포트를 열 수 없습니다.');
  const program = linkProgram(gl);
  gl.useProgram(program);
  const position = gl.getAttribLocation(program, 'aPosition');
  const normal = gl.getAttribLocation(program, 'aNormal');
  const vcolor = gl.getAttribLocation(program, 'aColor');
  const uniforms = Object.fromEntries(
    ['Right', 'Up', 'Forward', 'Center', 'Span', 'Pan', 'Bias', 'Color', 'Lit', 'VertexColor', 'Section']
      .map((name) => [name, gl.getUniformLocation(program, `u${name}`)]),
  );
  const scratch = gl.createBuffer();
  const previewBuffer = gl.createBuffer();
  const wireframeBuffer = inspectMesh ? gl.createBuffer() : null;
  gl.enableVertexAttribArray(position);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.clearColor(0, 0, 0, 0);

  let name = 'iso';
  let basis = anglesToBasis(...VIEWS.iso);
  let center = [0, 0, 0];
  let modelCenter = [0, 0, 0];
  let pan = [0, 0];
  let scale = 40;
  let fittedScale = scale;
  let radius = 25;
  let hasFitModel = false;
  let focus = 'part';
  let selection = null;
  let faceHighlights = [];
  let refinementBox = null;
  // 'layer:faceId' keys not drawn or picked (CAD "숨기기"); cleared with setHiddenFaces([]).
  let hiddenFaces = new Set();
  let bodySelection = null;
  let previewCount = 0;
  let hovered = null;
  let sketch = null;
  let drag = null;
  let depthTool = null;
  let depthDrag = null;
  let snapEnabled = true;
  let snapTarget = null;
  let gridInfo = null;
  let frame = null;
  let workspace = {sketches: [], activeId: null, activeRegion: null, tool: 'select', pullMode: 'auto', selectedEntity: null};
  let alignedPlane = null;
  let lineAnchor = null;
  let shapeAnchor = null;
  let arcAnchors = [];
  let tangentStart = null;
  let draftHover = null;
  let lastDraftPointer = null;
  let precision = null;
  let gestureHover = null;
  const intersectionsBySketch = new WeakMap();
  const shapes = {part: null, domain: null};
  let domainPreview = null;
  let sectionAxis = -1, sectionAt = 0;
  let outlines = {};
  let portCaps = [], markedPorts = [], onPortPick;
  function sectionOutline(mesh, axis, coordinate) {
    const segments = [];
    for (const face of mesh?.faces || []) {
      const p = face.positions;
      for (let i = 0; i < p.length; i += 9) {
        const hits = [];
        for (let edge = 0; edge < 3; edge++) {
          const a = i + edge * 3, b = i + (edge + 1) % 3 * 3;
          const da = p[a + axis] - coordinate, db = p[b + axis] - coordinate;
          if ((da < 0) === (db < 0)) continue;
          const t = da / (da - db);
          hits.push(...[0, 1, 2].map(k => p[a + k] + t * (p[b + k] - p[a + k])));
        }
        if (hits.length === 6) segments.push(...hits);
      }
    }
    return segments;
  }
  function updateDomainPreviewOutlines() {
    if (!domainPreview) return;
    if (sectionAxis < 0) {
      domainPreview.prismOutline = [];
      for (const component of domainPreview.components) component.outline = [];
      return;
    }
    domainPreview.prismOutline = domainPreview.prism ? sectionOutline(domainPreview.prism.mesh, sectionAxis, sectionAt) : [];
    for (const component of domainPreview.components) {
      component.outline = component.shape ? sectionOutline(component.shape.mesh, sectionAxis, sectionAt) : [];
    }
  }
  function setSection(axis, coordinate) {
    sectionAxis = axis;
    sectionAt = coordinate;
    outlines = {};
    if (axis >= 0) for (const [layer, shape] of Object.entries(shapes)) {
      outlines[layer] = sectionOutline(shape?.mesh, axis, coordinate);
    }
    updateDomainPreviewOutlines();
    schedule();
  }
  let wireframe = null;
  let wireframePositions = null;
  let wireframeCount = 0;
  let wireframeOpacity = 0.4;
  let pathOverlay = null;
  const pathDots = [];
  const overlay = (id) => canvas.parentElement?.querySelector(`#${id}`);
  const depthHandle = overlay('depth-handle');
  const depthDimension = overlay('depth-dimension');
  const worldOrigin = overlay('world-origin');
  const snapMarker = overlay('snap-marker');
  const cursorValues = overlay('sketch-cursor-values');
  const gridScale = overlay('grid-scale');
  const gridRulers = overlay('grid-rulers');
  const selectBox = overlay('select-box');
  const precisionForm = document.createElement('form');
  precisionForm.className = 'sketch-precision';
  precisionForm.id = 'sketch-precision';
  precisionForm.setAttribute('aria-label', '그리는 중 치수 입력');
  precisionForm.autocomplete = 'off';
  precisionForm.hidden = true;
  if (!inspectMesh) canvas.parentElement?.append(precisionForm);
  const axisLabels = AXES.map(([axis]) => inspectMesh
    ? canvas.parentElement?.querySelector(`[data-view-axis="${axis}"]`) : overlay(`axis-${axis}`));
  const axisBubble = document.createElement('div');
  axisBubble.setAttribute('aria-hidden', 'true');
  axisBubble.style.cssText = `position:absolute;left:${AXIS_INSET - 6}px;bottom:${AXIS_BOTTOM - 6}px;`
    + `width:${AXIS_SIZE + 12}px;height:${AXIS_SIZE + 12}px;border-radius:50%;pointer-events:none;`
    + 'opacity:0;transform:scale(.92);transition:opacity .14s ease,transform .14s ease,background .14s ease,border-color .14s ease,box-shadow .14s ease;';
  canvas.parentElement?.append(axisBubble);
  const pivotDot = document.createElement('div');
  pivotDot.setAttribute('aria-hidden', 'true');
  pivotDot.style.cssText = 'position:absolute;width:8px;height:8px;margin:-4px 0 0 -4px;border-radius:50%;'
    + 'pointer-events:none;border:1.5px solid rgba(155,215,255,.72);background:rgba(112,185,255,.18);'
    + 'opacity:0;transition:opacity .22s ease;';
  canvas.parentElement?.append(pivotDot);
  let pivotDotTimer = null;

  function showPivotDot(visible) {
    clearTimeout(pivotDotTimer);
    if (!visible) {
      pivotDot.style.opacity = '0';
      return;
    }
    const [px, py] = project(camera(), center);
    pivotDot.style.left = `${px}px`;
    pivotDot.style.top = `${py}px`;
    pivotDot.style.opacity = '1';
    pivotDotTimer = setTimeout(() => { pivotDot.style.opacity = '0'; }, 280);
  }

  function setAxisBubble(state) {
    if (axisBubble.dataset.state === state) return;
    axisBubble.dataset.state = state;
    if (state === 'active') {
      axisBubble.style.opacity = '1';
      axisBubble.style.transform = 'scale(1.06)';
      axisBubble.style.background = 'radial-gradient(circle at 32% 28%, rgba(180,224,255,.32), rgba(112,185,255,.14) 72%)';
      axisBubble.style.border = '1px solid rgba(155,212,255,.78)';
      axisBubble.style.boxShadow = '0 0 14px rgba(112,185,255,.28), inset 0 1px 8px rgba(255,255,255,.22)';
    } else if (state === 'hover') {
      axisBubble.style.opacity = '1';
      axisBubble.style.transform = 'scale(1)';
      axisBubble.style.background = 'radial-gradient(circle at 32% 28%, rgba(180,224,255,.20), rgba(112,185,255,.07) 72%)';
      axisBubble.style.border = '1px solid rgba(145,205,255,.42)';
      axisBubble.style.boxShadow = 'inset 0 1px 6px rgba(255,255,255,.14)';
    } else {
      axisBubble.style.opacity = '0';
      axisBubble.style.transform = 'scale(.92)';
      axisBubble.style.background = 'none';
      axisBubble.style.border = '1px solid transparent';
      axisBubble.style.boxShadow = 'none';
    }
  }
  const planePicker = overlay('reference-plane-picker');
  const referenceFacets = [];
  for (const [key, first, second] of REFERENCE_FACETS) {
    const facet = planePicker?.querySelector(`[data-plane-facet="${key}"]`);
    const button = planePicker?.querySelector(`button[data-sketch-plane="${key}"]`);
    if (!facet || !button) continue;
    facet.addEventListener('click', () => button.click());
    referenceFacets.push({facet, button, world: PLANE_PATCH.map(([u, v]) => {
      const point = [0, 0, 0];
      point[first] = u;
      point[second] = v;
      return point;
    })});
  }
  canvas.dataset.preview = 'false';

  function activeSketch() {
    return workspace.sketches.find((entry) => entry.id === workspace.activeId);
  }

  function camera() {
    const width = canvas.clientWidth || 1;
    const height = canvas.clientHeight || 1;
    const aspect = width / height;
    const right = alignedPlane?.x ?? basis.right;
    const up = alignedPlane?.y ?? basis.up;
    const forward = alignedPlane ? sketchNormal(alignedPlane) : basis.forward;
    const visibleY = scale / Math.min(aspect, 1);
    const profileDepth = depthTool ? Math.abs(center[2] - depthTool.z) + depthTool.height : 0;
    const workspaceDepth = Math.abs(drag?.value ?? 0);
    const centerDrift = Math.hypot(center[0] - modelCenter[0], center[1] - modelCenter[1], center[2] - modelCenter[2]);
    const depth = Math.max(radius * 2 + centerDrift, scale * 2, profileDepth + radius,
      Math.abs(center[2] - (sketch?.planeZ ?? 0)) + radius * 1.5, workspaceDepth + radius * 2);
    return {width, height, right, up, forward, span: [visibleY * aspect, visibleY, depth]};
  }

  function project(view, point) {
    const relative = point.map((value, axis) => value - center[axis]);
    return [
      (1 + (dot(relative, view.right) - pan[0]) / view.span[0]) * view.width / 2,
      (1 - (dot(relative, view.up) - pan[1]) / view.span[1]) * view.height / 2,
    ];
  }

  function positionOverlay(element, point) {
    if (!element) return;
    element.hidden = point === null;
    if (point === null) return;
    element.style.left = `${point[0]}px`;
    element.style.top = `${point[1]}px`;
  }

  function visible(view, point, inset = 0) {
    return point[0] >= inset && point[0] <= view.width - inset &&
      point[1] >= inset && point[1] <= view.height - inset;
  }

  function change() {
    onChange?.({view: name, zoom: Math.round(fittedScale / scale * 100), sketch, gridStep: gridStep(camera())});
    schedule();
  }

  function schedule() {
    if (frame === null) frame = requestAnimationFrame(draw);
  }

  function applyCamera(view, origin = center, shift = pan) {
    gl.uniform3fv(uniforms.Right, view.right);
    gl.uniform3fv(uniforms.Up, view.up);
    gl.uniform3fv(uniforms.Forward, view.forward);
    gl.uniform3fv(uniforms.Center, origin);
    gl.uniform3fv(uniforms.Span, view.span);
    gl.uniform2fv(uniforms.Pan, shift);
  }

  function paint(buffer, first, count, mode, color, bias = 0, colorBuffer = null, unlit = false) {
    const triangles = mode === gl.TRIANGLES;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.vertexAttribPointer(position, 3, gl.FLOAT, false, triangles ? 24 : 0, 0);
    if (triangles) {
      gl.enableVertexAttribArray(normal);
      gl.vertexAttribPointer(normal, 3, gl.FLOAT, false, 24, 12);
    } else {
      gl.disableVertexAttribArray(normal);
    }
    if (colorBuffer && vcolor >= 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, colorBuffer);
      gl.enableVertexAttribArray(vcolor);
      gl.vertexAttribPointer(vcolor, 3, gl.FLOAT, false, 0, 0);
      gl.uniform1i(uniforms.VertexColor, 1);
    } else {
      if (vcolor >= 0) gl.disableVertexAttribArray(vcolor);
      gl.uniform1i(uniforms.VertexColor, 0);
    }
    gl.uniform1i(uniforms.Lit, triangles && !unlit);
    gl.uniform4fv(uniforms.Color, color);
    gl.uniform1f(uniforms.Bias, bias);
    gl.drawArrays(mode, first, count);
  }

  function lines(coordinates, color, bias = 0, mode = gl.LINES) {
    if (!coordinates.length) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, scratch);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(coordinates), gl.DYNAMIC_DRAW);
    paint(scratch, 0, coordinates.length / 3, mode, color, bias);
  }

  function gridStep(view) {
    return gridSpacing(Math.max(view.span[0], view.span[1]));
  }

  function pixelsPerMm(view) {
    return view.width / (2 * view.span[0]);
  }

  function drawIncrement(view) {
    return snapIncrement(pixelsPerMm(view));
  }

  function drawGrid(view) {
    const step = gridStep(view);
    const reach = Math.max(...view.span.slice(0, 2)) * 1.65;
    const plane = activeSketch()?.plane ?? (name === 'plane' ? alignedPlane : null) ??
      {...XY, origin: [0, 0, sketch?.planeZ ?? 0]};
    const visibleCenter = center.map((value, axis) => value + pan[0] * view.right[axis] + pan[1] * view.up[axis]);
    const relative = subtract(visibleCenter, plane.origin);
    const x = dot(relative, plane.x), y = dot(relative, plane.y);
    const xmin = Math.floor((x - reach) / step), xmax = Math.ceil((x + reach) / step);
    const ymin = Math.floor((y - reach) / step), ymax = Math.ceil((y + reach) / step);
    const major = [], minor = [];
    for (let i = xmin; i <= xmax; i++) {
      if (i === 0) continue;
      (i % MAJOR_EVERY === 0 ? major : minor).push(...worldPoint(plane, [i * step, ymin * step]), ...worldPoint(plane, [i * step, ymax * step]));
    }
    for (let i = ymin; i <= ymax; i++) {
      if (i === 0) continue;
      (i % MAJOR_EVERY === 0 ? major : minor).push(...worldPoint(plane, [xmin * step, i * step]), ...worldPoint(plane, [xmax * step, i * step]));
    }
    gridInfo = {plane, step, range: [xmin, xmax, ymin, ymax]};
    lines(minor, [0.16, 0.23, 0.33, 0.66], 0.0002);
    lines(major, [0.25, 0.34, 0.47, 0.73], 0.0002);
    if (ymin <= 0 && ymax >= 0) lines([...worldPoint(plane, [xmin * step, 0]), ...worldPoint(plane, [xmax * step, 0])], [0.69, 0.32, 0.37, 0.67], 0.0002);
    if (xmin <= 0 && xmax >= 0) lines([...worldPoint(plane, [0, ymin * step]), ...worldPoint(plane, [0, ymax * step])], [0.35, 0.68, 0.51, 0.67], 0.0002);
  }

  function drawShape(layer, ghost = false, publication = false, shape = shapes[layer]) {
    if (!shape) return;
    if (inspectMesh) {
      for (const face of shape.mesh.faces) {
        gl.depthMask(face.color[3] >= 0.99);
        paint(shape.faces, ...shape.ranges.get(face.id), gl.TRIANGLES, face.color, face.bias ?? 0,
          face.colors ? shape.colors : null, publication && (face.colors || typeof face.id === 'number' || String(face.id).startsWith('vec-')));
      }
      gl.depthMask(true);
      const picked = shape.ranges.get(selection);
      if (picked && !publication) paint(shape.faces, ...picked, gl.TRIANGLES, [1, 0.74, 0.39, 0.9], -0.00012);
      paint(shape.edges, 0, shape.edgeCount, gl.LINES, publication ? [0.17, 0.19, 0.22, 0.92] : [0.05, 0.12, 0.19, 0.92], -0.00028);
      return;
    }
    const domain = layer === 'domain';
    const baseColor = domain ? [0.19, 0.75, 0.65, 1] : [0.40, 0.63, 0.88, ghost ? 0.18 : 1];
    gl.depthMask(!ghost);
    if (hiddenFaces.size) {
      // Hidden faces (H in CAD) are simply not drawn; their edges stay as outlines.
      for (const face of shape.mesh.faces) {
        if (!hiddenFaces.has(layer + ':' + face.id)) paint(shape.faces, ...shape.ranges.get(face.id), gl.TRIANGLES, baseColor);
      }
    } else {
      paint(shape.faces, 0, shape.faceCount, gl.TRIANGLES, baseColor);
    }
    if (!publication && layer === 'part' && bodySelection) {
      for (const face of shape.mesh.faces) {
        if (face.body_id === bodySelection) {
          paint(shape.faces, ...shape.ranges.get(face.id), gl.TRIANGLES, [0.34, 0.86, 0.95, 0.24], -0.00008);
        }
      }
    }
    const active = layer === (focus === 'domain' ? 'domain' : 'part');
    if (active && !publication) {
      const hoverRange = shape.ranges.get(hovered);
      const selectedRange = shape.ranges.get(selection);
      if (hoverRange) paint(shape.faces, ...hoverRange, gl.TRIANGLES, [0.60, 0.85, 1, 0.86], -0.00012);
      if (selectedRange) paint(shape.faces, ...selectedRange, gl.TRIANGLES, [1, 0.74, 0.39, 1], -0.00018);
      for (const {id, color} of faceHighlights) {
        const range = shape.ranges.get(id);
        if (range) paint(shape.faces, ...range, gl.TRIANGLES, color, -0.00021);
      }
    }
    if (shape.edgeCount) {
      paint(shape.edges, 0, shape.edgeCount, gl.LINES,
        publication ? [0.17, 0.19, 0.22, ghost ? 0.42 : 0.92] : [0.07, 0.14, 0.22, ghost ? 0.42 : 0.92], -0.00045);
    }
    gl.depthMask(true);
  }

  function disposeShape(shape) {
    if (!shape) return;
    gl.deleteBuffer(shape.faces);
    gl.deleteBuffer(shape.edges);
  }

  function setDomainSubtractPreview(data) {
    if (domainPreview) {
      disposeShape(domainPreview.prism);
      for (const component of domainPreview.components) disposeShape(component.shape);
      domainPreview = null;
    }
    if (!data) {
      canvas.dataset.domainPreview = 'false';
      schedule();
      return;
    }
    const prism = uploadMesh(gl, data.prism);
    const components = (data.components ?? []).map((item, index) => ({
      id: item.id,
      shape: uploadMesh(gl, item.mesh),
      colorIndex: index,
      outline: [],
    })).filter((item) => item.shape);
    domainPreview = {
      prism,
      prismOutline: [],
      components,
      selectedComponent: data.selectedComponent ?? null,
    };
    updateDomainPreviewOutlines();
    canvas.dataset.domainPreview = String(Boolean(prism || components.length));
    schedule();
  }

  function drawDomainSubtractPreview() {
    if (!domainPreview) return;
    const single = domainPreview.components.length === 1;
    gl.depthMask(true);
    for (const component of domainPreview.components) {
      const picked = single || component.id === domainPreview.selectedComponent;
      const fill = picked
        ? [0.19, 0.78, 0.68, 0.90]
        : DOMAIN_COMPONENT_PALETTE[component.colorIndex % DOMAIN_COMPONENT_PALETTE.length];
      const edgeColor = picked ? [0.05, 0.22, 0.22, 0.95] : [0.24, 0.14, 0.08, 0.85];
      paint(component.shape.faces, 0, component.shape.faceCount, gl.TRIANGLES, fill, picked ? -0.0001 : 0);
      if (component.shape.edgeCount) {
        paint(component.shape.edges, 0, component.shape.edgeCount, gl.LINES, edgeColor, -0.0005);
      }
    }
    if (domainPreview.prism) {
      gl.depthMask(false);
      paint(domainPreview.prism.faces, 0, domainPreview.prism.faceCount, gl.TRIANGLES, [0.48, 0.84, 1, 0.10]);
      if (domainPreview.prism.edgeCount) {
        paint(domainPreview.prism.edges, 0, domainPreview.prism.edgeCount, gl.LINES, [0.55, 0.88, 1, 0.86], -0.0006);
      }
      gl.depthMask(true);
    }
  }

  function drawDomainSubtractPreviewOutlines() {
    if (!domainPreview) return;
    if (domainPreview.prismOutline?.length) {
      lines(domainPreview.prismOutline, [0.55, 0.88, 1, 0.95], -0.0006);
    }
    const single = domainPreview.components.length === 1;
    for (const component of domainPreview.components) {
      if (!component.outline?.length) continue;
      const picked = single || component.id === domainPreview.selectedComponent;
      lines(component.outline, picked ? [0.35, 1, 0.88, 1] : [1, 0.76, 0.40, 1], -0.0008);
    }
  }

  function setPreview(model) {
    const mesh = model?.part;
    const bodyId = drag?.operation?.body;
    const edges = wireCoordinates(mesh, mesh?.edge_meta?.some((edge) => edge?.body_id === bodyId) ? bodyId : null);
    previewCount = edges.length / 3;
    canvas.dataset.preview = String(previewCount > 0);
    if (previewCount) {
      gl.bindBuffer(gl.ARRAY_BUFFER, previewBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(edges), gl.DYNAMIC_DRAW);
    }
    schedule();
  }

  function drawDirectPreview() {
    if (!previewCount) return;
    gl.disable(gl.DEPTH_TEST);
    paint(previewBuffer, 0, previewCount, gl.LINES, [0.45, 0.97, 1, 0.92]);
    gl.enable(gl.DEPTH_TEST);
  }

  function drawSketch() {
    if (drag?.kind !== 'sketch' || !drag.end) return;
    const [x, y] = drag.start;
    const [endX, endY] = drag.end;
    const z = sketch.planeZ;
    const coordinates = sketch.profile === 'circle'
      ? circularOutline(x, y, z, Math.hypot(endX - x, endY - y))
      : [x, y, z, endX, y, z, endX, endY, z, x, endY, z];
    gl.disable(gl.DEPTH_TEST);
    lines(coordinates, [0.38, 0.88, 0.98, 1], 0, gl.LINE_LOOP);
    gl.enable(gl.DEPTH_TEST);
  }

  function drawEntity(plane, entity, color) {
    const outline = sketchOutline(entity);
    if (entity.kind === 'point') {
      const view = camera();
      const size = 5 * view.span[1] / view.height;
      const {x, y} = entity;
      lines([[x - size, y], [x + size, y], [x, y - size], [x, y + size]]
        .flatMap((point) => worldPoint(plane, point)), color);
      return;
    }
    const coordinates = outline.map((point) => worldPoint(plane, point));
    if (entity.construction && (entity.kind === 'line' || entity.kind === 'circle' ||
        entity.kind === 'ellipse' || OPEN_ARCS.has(entity.kind))) {
      const view = camera();
      const spacing = 12 * view.span[1] / view.height;
      const arc = OPEN_ARCS.has(entity.kind) ? entity : {startAngle: 0, sweep: FULL_TURN, ...entity};
      const length = entity.kind === 'line' ? Math.hypot(...subtract(outline[1], outline[0]))
        : Math.abs(arc.sweep) * (arc.radius ?? Math.max(arc.rx, arc.ry));
      const count = clamp(Math.ceil(length / spacing), 1, 192);
      const point = entity.kind === 'line'
        ? (t) => outline[0].map((value, axis) => value + t * (outline[1][axis] - value))
        : (t) => arcPoint(arc, t);
      const dashed = [];
      for (let index = 0; index < count; index++) {
        dashed.push(...worldPoint(plane, point(index / count)), ...worldPoint(plane, point((index + 0.58) / count)));
      }
      lines(dashed, color);
      return;
    }
    const mode = OPEN_ARCS.has(entity.kind) ? gl.LINE_STRIP : entity.kind === 'line' ? gl.LINES : gl.LINE_LOOP;
    lines(coordinates.flat(), color, 0, mode);
  }

  function fillRegion(positions, normalDirection, color) {
    if (!positions.length) return;
    const vertices = new Float32Array(positions.length * 2);
    for (let i = 0; i < positions.length; i += 3) {
      vertices.set(positions.slice(i, i + 3), i * 2);
      vertices.set(normalDirection, i * 2 + 3);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, scratch);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    paint(scratch, 0, positions.length / 3, gl.TRIANGLES, color);
  }

  function channelForOutline(entry, entityIds) {
    if (!entityIds?.length) return null;
    return entry.editableChannels?.find((channel) => entityIds.every((id) => channel.outlineIds.includes(id))) ?? null;
  }

  function linkedSketchPreview(gesture) {
    if (gesture?.kind !== 'work-edit' || gesture.translate || !drawable(gesture.entity)) return null;
    const next = previewSketchEdit?.(gesture.entry.id, gesture.hit.entity.id, gesture.entity);
    if (!next) return null;
    const previous = new Map(gesture.entry.entities.map((entity) => [entity.id, entity]));
    return next.filter((entity) => {
      const original = previous.get(entity.id);
      return !original || Object.keys(original).length !== Object.keys(entity).length ||
        Object.keys(entity).some((key) => entity[key] !== original[key]);
    });
  }

  function drawWorkspace() {
    if (!workspace.sketches.length) return;
    const current = activeSketch();
    const linked = linkedSketchPreview(drag);
    const changed = new Set(linked?.map((entity) => entity.id));
    const preview = linked || drag?.channel ? null : precision?.entity ?? drag?.entity ?? draftHover?.entity;
    gl.disable(gl.DEPTH_TEST);
    for (const entry of workspace.sketches) {
      const active = entry === current;
      const selected = workspace.selectedEntity?.sketchId === entry.id ? workspace.selectedEntity.entityId : null;
      const selectedIds = new Set((workspace.selectedEntities ?? [])
        .filter((item) => item.sketchId === entry.id).map((item) => item.entityId));
      const hidden = new Set(entry.hiddenEntityIds ?? []);
      const hotRegion = gestureHover?.kind === 'work-pull' && gestureHover.entry === entry ? gestureHover.region : null;
      const moving = drag?.kind === 'work-move' && drag.entry === entry ? drag : null;
      const selectedProfiles = new Set((workspace.selectedRegions ?? [])
        .filter(ref => ref.sketch === entry.id).map(ref => ref.region));
      if (active && workspace.activeRegion) selectedProfiles.add(workspace.activeRegion);
      const hotProfile = gestureHover?.entry === entry && ['work-move', 'work-select-region'].includes(gestureHover.kind)
        ? gestureHover.region : null;
      const inspectedChannel = active && entry.editableChannels?.find((channel) => channel.id === workspace.channelSelection);
      const channelOutline = active ? (gestureHover?.channel ?? inspectedChannel)?.outlineIds : null;
      const movingPlane = moving ? {...entry.plane, origin: worldPoint(entry.plane, moving.offset)} : null;
      if (current) {
        const shift = movingPlane ? subtract(movingPlane.origin, entry.plane.origin) : null;
        for (const profile of entry.profiles ?? []) {
          if (profile.entityIds?.some((id) => changed.has(id) || (preview && drag?.hit?.entity.id === id))) continue;
          const moved = moving?.region.id === profile.id;
          const highlighted = moved || (!moving && (selectedProfiles.has(profile.id) || profile === hotProfile));
          if (!highlighted && profile.entityIds?.length && profile.entityIds.every(id => hidden.has(id))) continue;
          const positions = moved ? profile.positions.map((value, index) => value + shift[index % 3]) : profile.positions;
          const fill = highlighted ? [0.96, 0.68, 0.29, 0.35] : [0.25, 0.77, 0.93, active || entry.combined ? 0.20 : 0.12];
          fillRegion(positions, sketchNormal(entry.plane), fill);
        }
      } else if (hotRegion || !shapes.part) {
        for (const region of entry.regions || []) {
          if (region === hotRegion || !shapes.part) {
            fillRegion(region.positions, sketchNormal(entry.plane), [0.25, 0.77, 0.93, region === hotRegion ? 0.44 : 0.20]);
          }
        }
      }
      const color = [0.43, 0.88, 1, active ? 1 : 0.52];
      for (const region of entry.regions || []) {
        if (region.entityIds.some((id) => changed.has(id))) continue;
        if (moving && moving.region.entityIds.some((id) => region.entityIds.includes(id))) continue;
        for (const outline of region.outlines ?? []) lines(outline, color, 0, gl.LINE_STRIP);
      }
      for (const entity of entry.entities || []) {
        if (!active && entity.construction) continue;
        const inSelected = entry.profiles?.some(profile => selectedProfiles.has(profile.id) && profile.entityIds.includes(entity.id));
        const inMove = moving?.entityIds.includes(entity.id);
        const inChannel = channelOutline?.includes(entity.id);
        if (changed.has(entity.id) || (hidden.has(entity.id) && !inSelected && !inMove && !inChannel) ||
            (preview && drag?.hit?.entity === entity)) continue;
        const hot = gestureHover?.kind === 'work-edit' && gestureHover.hit.entity === entity ||
          workspace.toolTarget?.entityId === entity.id && !workspace.toolTarget.curve;
        const tint = inChannel ? [0.55, 0.91, 0.75, 1] : entity.construction ? [0.64, 0.73, 0.84, 0.8] : color;
        drawEntity(inMove ? movingPlane : entry.plane, entity,
          hot || selected === entity.id || selectedIds.has(entity.id) || inSelected || inMove ? [1, 0.77, 0.40, 1] : tint);
      }
      if (active && !drag && (isSketchSelectionTool(workspace.tool) || CURVE_TOOLS.has(workspace.tool))) {
        for (const [x, y] of entry.openPoints ?? []) {
          drawEntity(entry.plane, {kind: 'point', x, y}, [1, 0.34, 0.32, 0.92]);
        }
      }
    }
    if (linked) {
      for (const entity of linked) drawEntity(drag.entry.plane, entity, [1, 0.77, 0.40, 1]);
    }
    if (preview && (drag?.entry || current)) drawEntity((drag?.entry || current).plane, preview, [1, 0.77, 0.40, 1]);
    if (current && workspace.toolTarget?.curve) {
      drawEntity(current.plane, workspace.toolTarget.curve, [1, 0.77, 0.40, 1]);
    }
    if (current && tangentStart) drawEntity(current.plane, tangentStart.curve, [0.55, 0.91, 0.75, 1]);
    if (current) {
      for (const [x, y] of arcAnchors) drawEntity(current.plane, {kind: 'point', x, y}, [1, 0.77, 0.40, 1]);
    }
    if (current && gestureHover?.kind === 'work-tool') {
      const tint = workspace.tool === 'trim' ? [1, 0.34, 0.32, 1] : [1, 0.77, 0.40, 1];
      const {curve, edge} = gestureHover.target;
      if (curve) drawEntity(current.plane, curve, tint);
      if (edge) lines(edge.points, tint, -0.001, gl.LINE_STRIP);
    }
    if (drag?.kind === 'work-pull' && drag.value && !previewCount && !domainPreview) {
      const {entry, region, value} = drag;
      const outward = sketchNormal(entry.plane);
      const next = {...entry.plane, origin: entry.plane.origin.map((valueAtAxis, axis) => valueAtAxis + value * outward[axis])};
      const cutting = drag.mode === 'cut' || (drag.mode === 'auto' && value < 0 && shapes.part);
      const color = drag.mode === 'domain-subtract' ? [0.35, 0.95, 0.84, 0.95]
        : cutting ? [1, 0.69, 0.42, 0.95] : [0.43, 0.88, 1, 0.95];
      if (region.outlines?.length) {
        for (const outline of region.outlines) {
          const top = outline.map((coordinate, i) => coordinate + value * outward[i % 3]);
          lines(top, color, 0, gl.LINE_STRIP);
          lines([...outline.slice(0, 3), ...top.slice(0, 3)], color);
        }
      } else {
        for (const entity of entry.entities) {
          if (!region.entityIds?.includes(entity.id)) continue;
          drawEntity(next, entity, color);
          const points = sketchOutline(entity);
          const step = Math.max(1, Math.floor(points.length / 4));
          for (let i = 0; i < points.length; i += step) {
            lines([...worldPoint(entry.plane, points[i]), ...worldPoint(next, points[i])], color);
          }
        }
      }
    }
    gl.enable(gl.DEPTH_TEST);
  }

  function drawFilletEdge() {
    const edge = drag?.kind === 'work-fillet' ? drag.edge : gestureHover?.edge;
    if (edge?.points) lines(edge.points, [1, 0.77, 0.40, 1], -0.001, gl.LINE_STRIP);
  }

  function showCursorValues(event, message) {
    if (!cursorValues) return;
    if (!event || !message) {
      positionOverlay(cursorValues, null);
      return;
    }
    cursorValues.textContent = message;
    cursorValues.hidden = false;
    positionNearPointer(cursorValues, event);
  }

  function positionNearPointer(element, event) {
    const rect = canvas.getBoundingClientRect();
    const px = event.clientX - rect.left, py = event.clientY - rect.top;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const x = px + 16 + width <= rect.width ? px + 16 : px - width - 16;
    const y = py + 16 + height <= rect.height ? py + 16 : py - height - 16;
    positionOverlay(element, [clamp(x, 4, Math.max(4, rect.width - width - 4)),
      clamp(y, 4, Math.max(4, rect.height - height - 4))]);
  }

  function draftGesture(event, entry, held = null) {
    const {tool} = workspace;
    const anchor = held?.start ?? (tool === 'line' ? lineAnchor : shapeAnchor);
    const point = localPoint(event, entry, null, true, tool === 'line' ? anchor : null);
    if (!point) return null;
    if (ARC_TOOLS.has(tool)) {
      const entity = tool === 'arc' && arcAnchors.length === 2
        ? arcThrough(...arcAnchors, point)
        : tool === 'tangent-arc' && tangentStart ? tangentArc(tangentStart.point, tangentStart.direction, point) : null;
      return {kind: 'work-arc', entry, point, entity: drawable(entity) ? entity : null};
    }
    const start = anchor ?? point;
    return {kind: 'work-create', entry, start, point, entity: sketchEntity(tool, start, point), anchored: Boolean(anchor)};
  }

  function showDraftValues(event, gesture) {
    const snapLabels = {horizontal: '수평', vertical: '수직', intersection: '교차점', endpoint: '끝점',
      midpoint: '중점', center: '중심', origin: '원점', grid: '격자', curve: '곡선'};
    const snap = snapLabels[snapTarget?.kind];
    // Where the pointer is on the sketch plane, before and while drawing.
    const at = gesture.point
      ? (snap ? snap + ' · ' : '') + 'X ' + formatDisplayNumber(gesture.point[0]) + ' · Y ' + formatDisplayNumber(gesture.point[1]) + ' mm'
      : '';
    if (gesture.entity && drawable(gesture.entity)) {
      const dimensions = gesture.entity.kind === 'point' ? '' : sketchDimensions(gesture.entity);
      showCursorValues(event, [at, dimensions, '숫자·Space: 치수 입력'].filter(Boolean).join('\n'));
    } else if (gesture.kind === 'work-arc') {
      const hint = workspace.tool === 'tangent-arc' ?
        (tangentStart ? '호의 끝점 선택' : '접선이 이어질 선·호 끝점 선택')
        : ['호의 시작점 선택', '호가 지나갈 점 선택', '호의 끝점 선택'][arcAnchors.length];
      showCursorValues(event, [at, hint].filter(Boolean).join('\n'));
    } else {
      showCursorValues(event, at || sketchDimensions(gesture.entity));
    }
  }

  function tangentReference(entry, event) {
    const view = camera(), pixel = viewPoint(event);
    let closest = null, limit = SNAP_DISTANCE;
    for (const entity of entry.entities ?? []) {
      if (entity.kind !== 'line' && entity.kind !== 'arc') continue;
      for (const [index, point] of curveEnds(entity).entries()) {
        const distance = Math.hypot(...subtract(project(view, worldPoint(entry.plane, point)), pixel));
        if (distance > limit) continue;
        const direction = outwardTangent(entity, index);
        if (!direction) continue;
        limit = distance;
        closest = {point, direction, curve: entity};
      }
    }
    return closest;
  }

  function commitDraftEntity(entity) {
    if (entity.kind === 'line') lineAnchor = [entity.x2, entity.y2];
    shapeAnchor = null;
    arcAnchors = [];
    tangentStart = null;
    draftHover = null;
    showCursorValues(null);
    onSketchCreate?.(entity);
  }

  function closePrecision(restoreFocus = false) {
    // Leaving a typed 3D value without applying it drops the gesture's preview.
    if (precision?.mode === 'gesture' && !precision.committed) clearDirectPreview(precision.gesture);
    precision = null;
    precisionForm.hidden = true;
    precisionForm.replaceChildren();
    if (restoreFocus) canvas.focus({preventScroll: true});
    schedule();
  }

  function updatePrecision() {
    if (!precision) return;
    const {gesture, fields} = precision;
    const valid = fields.every((field) => field.validity.valid && Number.isFinite(field.valueAsNumber));
    if (precision.mode === 'gesture') {
      if (valid) previewOperation(applyGestureValues(gesture, fields.map((field) => field.valueAsNumber)), gesture);
      precision.valid = valid;
      schedule();
      return;
    }
    precision.entity = valid ? preciseEntity(gesture, fields.map((field) => field.valueAsNumber)) : null;
    schedule();
  }

  function fillPrecisionForm(specs) {
    const fields = specs.map(({label, value, min, max}) => {
      const group = document.createElement('label');
      group.textContent = label;
      const field = document.createElement('input');
      field.type = 'number';
      field.step = 'any';
      field.required = true;
      if (min !== undefined) field.min = String(min);
      if (max !== undefined) field.max = String(max);
      field.value = String(value);
      group.append(field);
      precisionForm.append(group);
      return field;
    });
    if (!fields.length) return fields;
    const actions = document.createElement('div');
    actions.className = 'sketch-precision-actions';
    const submit = document.createElement('button'), cancel = document.createElement('button');
    submit.type = 'submit';
    submit.textContent = '적용';
    cancel.type = 'button';
    cancel.textContent = '취소';
    cancel.addEventListener('click', () => closePrecision(true));
    actions.append(submit, cancel);
    precisionForm.append(actions);
    return fields;
  }

  function showPrecision(event, state) {
    precision = state;
    precisionForm.hidden = false;
    positionNearPointer(precisionForm, lastDraftPointer ?? event);
    const [first] = state.fields;
    if (/^[0-9]$/.test(event.key)) first.value = event.key;
    first.focus({preventScroll: true});
    if (event.key === ' ') first.select();
    updatePrecision();
  }

  // Space or a digit during a 3D drag: type the drag's value instead.
  function openGestureValue(event) {
    if (!drag || !VALUE_GESTURES.has(drag.kind) || precision) return false;
    if (drag.kind === 'work-move' && !drag.offset) return false;
    const gesture = drag;
    const fields = fillPrecisionForm(gestureValueFields(gesture));
    if (!fields.length) return false;
    drag = null;
    if (canvas.hasPointerCapture(gesture.id)) canvas.releasePointerCapture(gesture.id);
    canvas.style.cursor = '';
    setSnapTarget(null);
    showCursorValues(null);
    lastDraftPointer = event.clientX === undefined ? {clientX: gesture.x, clientY: gesture.y} : event;
    showPrecision(event, {mode: 'gesture', gesture, fields, valid: true});
    precisionForm.setAttribute('aria-label', '드래그 작업 값 입력');
    return true;
  }

  function precisionDraft() {
    const entry = activeSketch();
    if (!entry || CURVE_TOOLS.has(workspace.tool) || isSketchSelectionTool(workspace.tool) || !lastDraftPointer) return null;
    const draft = drag?.kind === 'work-create' || drag?.kind === 'work-arc' ? drag
      : draftGesture(lastDraftPointer, entry);
    if (!draft?.entity || draft.kind === 'work-create' && !drag && !draft.anchored && draft.entity.kind !== 'point') return null;
    return draft;
  }

  function openPrecision(event, draft = precisionDraft()) {
    if (!draft || precision) return false;
    const fields = fillPrecisionForm(precisionDimensions(draft.entity));
    if (!fields.length) return false;
    precisionForm.setAttribute('aria-label', '그리는 중 치수 입력');
    const captured = drag?.id;
    if (captured !== undefined) {
      if (draft.kind === 'work-create' && draft.entity.kind !== 'point') {
        if (draft.entity.kind === 'line') lineAnchor = draft.start;
        else shapeAnchor = draft.start;
      }
      drag = null;
      if (canvas.hasPointerCapture(captured)) canvas.releasePointerCapture(captured);
    }
    draftHover = null;
    setSnapTarget(null);
    showCursorValues(null);
    showPrecision(event, {gesture: draft, fields, entity: draft.entity});
    return true;
  }

  function nudgePrecision(event) {
    if (!event.shiftKey || event.metaKey || (event.ctrlKey && event.altKey)) return false;
    const key = event.key;
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)) return false;
    const primary = key === 'ArrowUp' || key === 'ArrowDown';
    const index = primary ? 0 : 1;
    const draft = precision?.gesture ?? precisionDraft();
    const dimension = precisionDimensions(draft?.entity)[index];
    if (!dimension || (!precision && !openPrecision(event, draft))) return false;
    const field = precision.fields[index];
    const value = Number.isFinite(field.valueAsNumber) ? field.valueAsNumber : dimension.value;
    const multiplier = event.ctrlKey ? 10 : event.altKey ? 0.1 : 1;
    const sign = key === 'ArrowUp' || key === 'ArrowRight' ? 1 : -1;
    const step = (dimension.angular ? 1 : 0.1) * multiplier;
    const next = Number((value + sign * step).toFixed(12));
    field.value = String(clamp(next, dimension.min ?? -Infinity, dimension.max ?? Infinity));
    updatePrecision();
    return true;
  }

  precisionForm.addEventListener('input', updatePrecision);
  precisionForm.addEventListener('keydown', (event) => {
    if (nudgePrecision(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closePrecision(true);
  });
  precisionForm.addEventListener('submit', (event) => {
    event.preventDefault();
    updatePrecision();
    if (precision?.mode === 'gesture') {
      if (!precision.valid) return;
      const gesture = precision.gesture;
      precision.committed = true;
      if (!(gesture.kind === 'work-pull' && gesture.mode === 'domain-subtract')) clearDirectPreview(gesture);
      closePrecision(true);
      commitGestureValues(gesture);
      return;
    }
    const entity = precision?.entity;
    if (!drawable(entity)) return;
    closePrecision(true);
    commitDraftEntity(entity);
  });

  function depthDirection() {
    return depthTool.type === 'cut' ? -1 : 1;
  }

  function depthPoints() {
    const {profile, x, y, z, width, length, height} = depthTool;
    const start = profile === 'rectangle' ? [x + width / 2, y + length / 2, z] : [x, y, z];
    const end = [start[0], start[1], z + depthDirection() * height];
    return {start, end};
  }

  function drawDepth() {
    if (!depthTool || activeSketch()) return;
    const {profile, x, y, z, width, length, radius: profileRadius} = depthTool;
    const {start, end} = depthPoints();
    const base = profile === 'circle'
      ? circularOutline(x, y, z, profileRadius)
      : [x, y, z, x + width, y, z, x + width, y + length, z, x, y + length, z];
    const top = base.map((coordinate, index) => index % 3 === 2 ? end[2] : coordinate);
    const vertical = [...start, ...end];
    for (let i = 0; i < base.length; i += base.length / 4) {
      vertical.push(...base.slice(i, i + 3), ...top.slice(i, i + 3));
    }
    const color = depthTool.type === 'cut' ? [1, 0.64, 0.37, 0.94] : [0.38, 0.88, 0.98, 0.94];
    gl.disable(gl.DEPTH_TEST);
    lines(base, color, 0, gl.LINE_LOOP);
    lines(top, color, 0, gl.LINE_LOOP);
    lines(vertical, color);
    gl.enable(gl.DEPTH_TEST);
  }

  function drawAxes(view, dpr) {
    const size = Math.round(AXIS_SIZE * dpr);
    const inset = Math.round(AXIS_INSET * dpr);
    gl.viewport(inset, Math.round(AXIS_BOTTOM * dpr), size, size);
    gl.disable(gl.DEPTH_TEST);
    applyCamera({...view, span: [AXIS_SPAN, AXIS_SPAN, AXIS_SPAN]}, [0, 0, 0], [0, 0]);
    const pixels = AXIS_SIZE / (2 * AXIS_SPAN);
    const projectAxisPoint = (point) => [pixels * dot(point, view.right), -pixels * dot(point, view.up)];
    AXES.forEach(([, axis, color], index) => {
      const tip = axis.map((coordinate) => coordinate * AXIS_LENGTH);
      lines([0, 0, 0, ...tip], color);
      const [dx, dy] = projectAxisPoint(tip);
      const length = Math.hypot(dx, dy);
      const [labelX, labelY] = length < 5
        ? [-11, 11]
        : [dx + dx * 8 / length, dy + dy * 8 / length];
      positionOverlay(axisLabels[index], [AXIS_INSET + AXIS_SIZE / 2 + labelX,
        view.height - AXIS_BOTTOM - AXIS_SIZE / 2 + labelY]);
    });
    for (const {facet, button, world} of referenceFacets) {
      const projected = world.map(projectAxisPoint);
      const [[x, y], [u, v], , [s, t]] = projected;
      const area = Math.abs((u - x) * (t - y) - (v - y) * (s - x));
      facet.toggleAttribute('hidden', area < 12);
      facet.setAttribute('points', projected.map(([x, y]) => `${x + AXIS_SIZE / 2},${y + AXIS_SIZE / 2}`).join(' '));
      facet.dataset.active = button.getAttribute('aria-pressed');
    }
    gl.enable(gl.DEPTH_TEST);
  }

  function depthPixels(view) {
    const sign = depthDirection();
    return [sign * view.right[2] * view.width / (2 * view.span[0]),
      -sign * view.up[2] * view.height / (2 * view.span[1])];
  }

  // Distances from the origin on the bold grid lines, plus the grid and snap
  // steps, so sizes are readable before anything is drawn.
  function drawRulers(view) {
    if (!gridRulers || !gridInfo) return;
    const {plane, step, range: [xmin, xmax, ymin, ymax]} = gridInfo;
    const major = step * MAJOR_EVERY;
    const labels = [];
    const axisLabels = (axis, low, high, every) => {
      const placed = [];
      let previous = null;
      for (let i = Math.ceil(low / every); i <= Math.floor(high / every); i++) {
        if (i === 0) continue;
        const value = roundToIncrement(i * every * step, step);
        const screen = project(view, worldPoint(plane, axis === 'x' ? [value, 0] : [0, value]));
        if (!visible(view, screen, 16)) continue;
        // Skip labels that would touch the previous one on an oblique view.
        if (previous && Math.hypot(screen[0] - previous[0], screen[1] - previous[1]) < 34) continue;
        previous = screen;
        placed.push({axis, screen, text: formatDisplayNumber(value)});
      }
      return placed;
    };
    for (const [axis, low, high] of [['x', xmin, xmax], ['y', ymin, ymax]]) {
      const bold = axisLabels(axis, low, high, MAJOR_EVERY);
      // Few bold lines in view (a small part): number every grid line instead.
      labels.push(...(bold.length < 3 ? axisLabels(axis, low, high, 1) : bold));
    }
    while (gridRulers.children.length < labels.length) gridRulers.append(document.createElement('span'));
    [...gridRulers.children].forEach((element, index) => {
      const label = labels[index];
      element.hidden = !label;
      if (!label) return;
      if (element.textContent !== label.text) element.textContent = label.text;
      element.dataset.axis = label.axis;
      element.style.left = `${label.screen[0]}px`;
      element.style.top = `${label.screen[1]}px`;
    });
    if (gridScale) {
      const text = '격자 ' + formatDisplayNumber(step) + ' mm · 굵은 선 ' + formatDisplayNumber(major) + ' mm · '
        + (snapEnabled ? '스냅 ' + formatDisplayNumber(drawIncrement(view)) + ' mm' : '스냅 꺼짐');
      if (gridScale.textContent !== text) gridScale.textContent = text;
      gridScale.hidden = false;
    }
  }

  function drawOverlays(view) {
    if (!inspectMesh) drawRulers(view);
    const origin = project(view, [0, 0, 0]);
    if (worldOrigin) worldOrigin.dataset.side = view.width - origin[0] < 92 ? 'left' : 'right';
    positionOverlay(worldOrigin, visible(view, origin, 8) ? origin : null);
    const marker = snapTarget?.world ? project(view, snapTarget.world)
      : sketch && snapTarget ? project(view, [...snapTarget.point, sketch.planeZ]) : null;
    positionOverlay(snapMarker, marker && visible(view, marker, 4) ? marker : null);
    const canDrag = depthTool && !activeSketch() && Math.abs(view.up[2]) > 0.06;
    if (!canDrag) {
      positionOverlay(depthHandle, null);
      positionOverlay(depthDimension, null);
      return;
    }
    const [x, y] = project(view, depthPoints().end);
    const handle = [clamp(x, 22, view.width - 22), clamp(y, 22, view.height - 22)];
    positionOverlay(depthHandle, handle);
    const label = `${depthTool.height.toLocaleString('ko-KR', {maximumFractionDigits: 3})} mm`;
    if (depthDimension && depthDimension.textContent !== label) depthDimension.textContent = label;
    const offset = handle[0] + 100 < view.width ? 57 : -57;
    positionOverlay(depthDimension, [clamp(handle[0] + offset, 47, view.width - 47), handle[1]]);
  }

  function setSnapTarget(target) {
    const before = snapTarget?.kind ?? null;
    snapTarget = target;
    const after = target?.kind ?? null;
    if (before !== after) onSnapChange?.(after);
    schedule();
  }

  function snapPoint(view, point, z) {
    if (!snapEnabled) return point;
    const pixel = project(view, [...point, z]);
    const near = (target) => {
      const projected = project(view, [...target, z]);
      return Math.hypot(projected[0] - pixel[0], projected[1] - pixel[1]) <= SNAP_DISTANCE;
    };
    const origin = [0, 0];
    if (near(origin)) {
      setSnapTarget({point: origin, kind: 'origin'});
      return origin;
    }
    const rounded = point.map((value) => roundToIncrement(value, drawIncrement(view)));
    setSnapTarget(onGridLine(view, rounded) && near(rounded) ? {point: rounded, kind: 'grid'} : null);
    return rounded;
  }

  // A point on a grid intersection (both coordinates multiples of the grid step).
  function onGridLine(view, point) {
    const step = gridStep(view);
    return point.every((value) => Math.abs(value / step - Math.round(value / step)) < 1e-6);
  }

  function updateDepth(event) {
    const {start, direction, pixelsPerMm, height: initialHeight} = depthDrag;
    const motion = (event.clientX - start[0]) * direction[0] + (event.clientY - start[1]) * direction[1];
    const height = roundMm(clamp(initialHeight + motion / pixelsPerMm, 0.001, 1_000_000));
    if (depthTool.height !== height) {
      depthTool = {...depthTool, height};
      onDepthChange?.(height);
      schedule();
    }
          showCursorValues(event, (depthTool.type === 'cut' ? '깊이 ' : '높이 ') + formatDisplayNumber(height) + ' mm');
    return Math.abs(motion) >= DEPTH_DRAG_THRESHOLD && height !== initialHeight;
  }

  function cancelDepthDrag() {
    if (!depthDrag) return;
    const {id, height} = depthDrag;
    depthDrag = null;
    if (depthHandle.hasPointerCapture(id)) depthHandle.releasePointerCapture(id);
    depthTool = {...depthTool, height};
    onDepthCancel?.(height);
    showCursorValues(null);
    schedule();
  }

  // Path overlay (flow.js Path Pressure): centerline polylines drawn on top of the model
  // (no depth test, so the path inside the channel stays visible) and DOM dots for the
  // graph's hover position. lines: [{coords: [x, y, z, ...] mm, color: [r, g, b, a]}],
  // markers: [{point: [x, y, z] mm, color: CSS color}].
  function drawPathOverlay(view) {
    if (!pathOverlay) {
      for (const dot of pathDots) dot.hidden = true;
      return;
    }
    gl.uniform4f(uniforms.Section, 0, 0, 0, 0);
    gl.disable(gl.DEPTH_TEST);
    // WebGL draws 1 px lines only: repeat each line shifted by whole pixels on the screen
    // plane, a dark 5 px halo first and the 3 px colored line on top.
    const pixel = 2 * view.span[1] / view.height;
    const shifted = (coords, dx, dy) => coords.map((value, index) =>
      value + (dx * view.right[index % 3] + dy * view.up[index % 3]) * pixel);
    const halo = [[-2, 0], [2, 0], [0, -2], [0, 2], [-1, -1], [1, 1], [-1, 1], [1, -1]];
    const core = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]];
    for (const line of pathOverlay.lines) for (const [dx, dy] of halo) lines(shifted(line.coords, dx, dy), [0.03, 0.06, 0.1, 0.85], 0, gl.LINE_STRIP);
    for (const line of pathOverlay.lines) for (const [dx, dy] of core) lines(shifted(line.coords, dx, dy), line.color, 0, gl.LINE_STRIP);
    gl.enable(gl.DEPTH_TEST);
    if (sectionAxis >= 0) gl.uniform4f(uniforms.Section, +(sectionAxis === 0), +(sectionAxis === 1), +(sectionAxis === 2), sectionAt);
    const markers = pathOverlay.markers || [];
    while (pathDots.length < markers.length && canvas.parentElement) {
      const dot = document.createElement('span');
      dot.className = 'path-marker';
      dot.setAttribute('aria-hidden', 'true');
      canvas.parentElement.append(dot);
      pathDots.push(dot);
    }
    pathDots.forEach((dot, index) => {
      const marker = markers[index];
      const point = marker ? project(view, marker.point) : null;
      positionOverlay(dot, point && visible(view, point) ? point : null);
      if (marker) dot.style.setProperty('--marker', marker.color);
    });
  }

  function draw() {
    frame = null;
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    const view = camera();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.round(view.width * dpr), height = Math.round(view.height * dpr);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    gl.viewport(0, 0, width, height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    applyCamera(view);
    gl.depthMask(false);
    if (!inspectMesh) drawGrid(view);
    if (wireframeCount && wireframeOpacity > 0.001) paint(wireframeBuffer, 0, wireframeCount, gl.LINES, [0.54, 0.68, 0.83, wireframeOpacity]);
    gl.depthMask(true);
    if (sectionAxis >= 0) gl.uniform4f(uniforms.Section, +(sectionAxis === 0), +(sectionAxis === 1), +(sectionAxis === 2), sectionAt);
    if (!domainPreview && focus !== 'part') drawShape('domain');
    if (focus !== 'domain') drawShape('part', sectionAxis >= 0 || Boolean(domainPreview) || (focus === 'both' && !!shapes.domain));
    if (domainPreview) drawDomainSubtractPreview();
    if (refinementBox) {
      const [x0, y0, z0] = refinementBox.min_mm;
      const [x1, y1, z1] = refinementBox.max_mm;
      const c = [
        [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
        [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
      ];
      const edges = [
        ...c[0], ...c[1], ...c[1], ...c[2], ...c[2], ...c[3], ...c[3], ...c[0],
        ...c[4], ...c[5], ...c[5], ...c[6], ...c[6], ...c[7], ...c[7], ...c[4],
        ...c[0], ...c[4], ...c[1], ...c[5], ...c[2], ...c[6], ...c[3], ...c[7],
      ];
      gl.uniform4f(uniforms.Section, 0, 0, 0, 0);
      lines(edges, [0.38, 0.92, 0.98, 0.95], -0.0008);
      if (sectionAxis >= 0) gl.uniform4f(uniforms.Section, +(sectionAxis === 0), +(sectionAxis === 1), +(sectionAxis === 2), sectionAt);
    }
    drawPathOverlay(view);
    if (sectionAxis >= 0) {
      gl.uniform4f(uniforms.Section, 0, 0, 0, 0);
      if (focus !== 'domain') lines(outlines.part || [], [0.99, 0.79, 0.45, 1], -0.0005);
      if (!domainPreview && focus !== 'part') lines(outlines.domain || [], [0.49, 1, 0.85, 1], -0.0007);
      if (domainPreview) drawDomainSubtractPreviewOutlines();
      drawAxes(view, dpr);
      drawOverlays(view);
      return;
    }
    if (portCaps.length) {
      gl.disable(gl.DEPTH_TEST);
      for (const cap of portCaps) for (const edge of cap.edges)
        lines(edge, markedPorts.includes(cap.ref) ? [1,0.78,0.2,1] : [0.2,0.95,0.9,1], 0, gl.LINE_STRIP);
      gl.enable(gl.DEPTH_TEST);
    }
    drawSketch();
    drawDepth();
    drawWorkspace();
    drawFilletEdge();
    drawDirectPreview();
    drawAxes(view, dpr);
    drawOverlays(view);
  }

  function visibleBounds() {
    const bounds = Object.entries(shapes)
      .filter(([layer, shape]) => shape && (focus === 'both' || layer === focus))
      .map(([, shape]) => shape.mesh.bounds);
    if (domainPreview?.prism) bounds.push(domainPreview.prism.mesh.bounds);
    for (const component of domainPreview?.components ?? []) {
      if (component.shape) bounds.push(component.shape.mesh.bounds);
    }
    if (wireframe) bounds.push(wireframe.bounds);
    if (!bounds.length) return null;
    return [0, 1, 2, 3, 4, 5].map((axis) => {
      const values = bounds.map((value) => value[axis]);
      return axis < 3 ? Math.min(...values) : Math.max(...values);
    });
  }

  function fit() {
    const bounds = visibleBounds() ?? sketchBounds();
    center = bounds ? bounds.slice(0, 3).map((value, axis) => (value + bounds[axis + 3]) / 2) : [0, 0, 0];
    modelCenter = [...center];
    radius = bounds ? Math.hypot(...bounds.slice(0, 3).map((value, axis) => (bounds[axis + 3] - value) / 2)) : 25;
    let fitRadius = radius;
    if (inspectMesh && bounds) {
      const view = camera();
      const aspect = view.width / view.height;
      const half = bounds.slice(0, 3).map((value, axis) => (bounds[axis + 3] - value) / 2);
      const horizontal = dot(half, view.right.map(Math.abs));
      const vertical = dot(half, view.up.map(Math.abs));
      fitRadius = Math.max(horizontal / aspect, vertical) * Math.min(aspect, 1);
    }
    scale = fittedScale = bounds ? Math.max(fitRadius * 1.18, 0.001) : 40;
    pan = [0, 0];
    change();
  }

  function goToOrigin() {
    const view = camera();
    pan = [-dot(center, view.right), -dot(center, view.up)];
    change();
  }

  function sketchBounds() {
    let bounds = null;
    for (const entry of workspace.sketches) {
      for (const entity of entry.entities || []) {
        if (entry.id !== workspace.activeId && entity.construction) continue;
        for (const local of sketchOutline(entity)) {
          const world = worldPoint(entry.plane, local);
          bounds ??= [...world, ...world];
          for (let axis = 0; axis < 3; axis++) {
            bounds[axis] = Math.min(bounds[axis], world[axis]);
            bounds[axis + 3] = Math.max(bounds[axis + 3], world[axis]);
          }
        }
      }
    }
    return bounds;
  }

  function setView(next) {
    if (activeSketch() || !Object.hasOwn(VIEWS, next)) return;
    name = next;
    basis = anglesToBasis(...VIEWS[next]);
    alignedPlane = null;
    hovered = null;
    change();
  }

  function pointOnView(event, view) {
    const rect = canvas.getBoundingClientRect();
    return [
      ((event.clientX - rect.left) / view.width * 2 - 1) * view.span[0] + pan[0],
      (1 - (event.clientY - rect.top) / view.height * 2) * view.span[1] + pan[1],
    ];
  }

  function sketchPoint(event) {
    const view = camera();
    if (Math.abs(view.forward[2]) < 0.000001) return null;
    const [x, y] = pointOnView(event, view);
    const origin = center.map((value, axis) => value + x * view.right[axis] + y * view.up[axis]);
    const travel = (sketch.planeZ - origin[2]) / view.forward[2];
    const point = [origin[0] + travel * view.forward[0], origin[1] + travel * view.forward[1]];
    if (bypassSketchSnap(event)) {
      setSnapTarget(null);
      return point;
    }
    return snapPoint(view, point, sketch.planeZ);
  }

  function viewPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  function localPoint(event, entry, exceptId = null, snapping = true, anchor = null) {
    const view = camera();
    const plane = entry.plane;
    const normalDirection = sketchNormal(plane);
    const divisor = dot(view.forward, normalDirection);
    if (Math.abs(divisor) < 1e-7) return null;
    const [x, y] = pointOnView(event, view);
    const near = center.map((value, axis) => value + x * view.right[axis] + y * view.up[axis]);
    const travel = dot(subtract(plane.origin, near), normalDirection) / divisor;
    const relative = subtract(near.map((value, axis) => value + travel * view.forward[axis]), plane.origin);
    const local = [dot(relative, plane.x), dot(relative, plane.y)];
    if (!snapping) return local;
    if (bypassSketchSnap(event)) {
      setSnapTarget(null);
      return local;
    }
    return snapLocalPoint(entry, local, [exceptId], anchor);
  }

  function snapLocalPoint(entry, local, exceptIds, anchor = null) {
    if (!snapEnabled) return local;
    const view = camera(), {plane} = entry;
    const pixel = project(view, worldPoint(plane, local));
    let nearest = SNAP_DISTANCE;
    let target = null;
    function consider(candidate, kind) {
      const world = worldPoint(plane, candidate);
      const projected = project(view, world);
      const distance = Math.hypot(projected[0] - pixel[0], projected[1] - pixel[1]);
      if (distance > nearest || target && distance === nearest) return;
      target = {kind, world, point: candidate};
      nearest = distance;
    }
    const hidden = new Set(entry.hiddenEntityIds ?? []);
    const entities = (entry.entities ?? []).filter((entity) => !exceptIds.includes(entity.id) && !hidden.has(entity.id));
    if (!intersectionsBySketch.has(entry)) intersectionsBySketch.set(entry, collectIntersections(entry.segments));
    for (const {point, entities: sources} of intersectionsBySketch.get(entry)) {
      if ([...sources].every((id) => !exceptIds.includes(id) && !hidden.has(id))) consider(point, 'intersection');
    }
    for (const entity of entities) {
      const isConic = entity.kind === 'circle' || entity.kind === 'ellipse' || OPEN_ARCS.has(entity.kind);
      if (isConic) {
        consider([entity.x, entity.y], 'center');
      }
      if (!isConic) {
        for (const point of sketchOutline(entity)) consider(point, 'endpoint');
      }
      if (entity.kind === 'line') {
        consider([(entity.x1 + entity.x2) / 2, (entity.y1 + entity.y2) / 2], 'midpoint');
      } else if (OPEN_ARCS.has(entity.kind)) {
        for (const point of curveEnds(entity)) consider(point, 'endpoint');
        consider(arcPoint(entity, 0.5), 'midpoint');
      }
    }
    consider([0, 0], 'origin');
    if (!target && anchor) {
      // Lengths along the locked direction stay round too.
      const increment = drawIncrement(view);
      const along = (value, from) => from + roundToIncrement(value - from, increment);
      consider([along(local[0], anchor[0]), anchor[1]], 'horizontal');
      consider([anchor[0], along(local[1], anchor[1])], 'vertical');
    }
    if (!target) {
      for (const entity of entities) {
        const onCurve = closestCurvePoint(entity, local);
        if (onCurve) consider(onCurve, 'curve');
      }
    }
    if (!target) {
      // No geometry nearby: land on round coordinates, marked when on a grid intersection.
      const rounded = local.map((value) => roundToIncrement(value, drawIncrement(view)));
      if (onGridLine(view, rounded)) consider(rounded, 'grid');
      setSnapTarget(target);
      return target?.point ?? rounded;
    }
    setSnapTarget(target);
    return target.point;
  }

  function triangleDepthRange(points, view, worldX, worldY, clipSection = false) {
    let nearest = -Infinity;
    let farthest = Infinity;
    for (let i = 0; i < points.length; i += 9) {
      const a = points.slice(i, i + 3), b = points.slice(i + 3, i + 6), c = points.slice(i + 6, i + 9);
      const ax = dot(a, view.right) - worldX, bx = dot(b, view.right) - worldX, cx = dot(c, view.right) - worldX;
      if ((ax > 0 && bx > 0 && cx > 0) || (ax < 0 && bx < 0 && cx < 0)) continue;
      const ay = dot(a, view.up) - worldY, by = dot(b, view.up) - worldY, cy = dot(c, view.up) - worldY;
      if ((ay > 0 && by > 0 && cy > 0) || (ay < 0 && by < 0 && cy < 0)) continue;
      const area = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(area) < 1e-16) continue;
      const u = ((by - cy) * -cx + (cx - bx) * -cy) / area;
      const v = ((cy - ay) * -cx + (ax - cx) * -cy) / area;
      const w = 1 - u - v;
      if (Math.min(u, v, w) < -1e-8) continue;
      if (clipSection && sectionAxis >= 0) {
        const coord = u * a[sectionAxis] + v * b[sectionAxis] + w * c[sectionAxis];
        if (coord > sectionAt + 1e-6) continue;
      }
      const d = u * dot(a, view.forward) + v * dot(b, view.forward) + w * dot(c, view.forward);
      if (d > nearest) nearest = d;
      if (d < farthest) farthest = d;
    }
    return [nearest, farthest];
  }

  function triangleHit(points, view, worldX, worldY, clipSection = false) {
    return triangleDepthRange(points, view, worldX, worldY, clipSection)[0];
  }

  function pickDomainComponent(event) {
    if (!domainPreview || domainPreview.components.length < 2) return null;
    const view = camera();
    const [x, y] = pointOnView(event, view);
    const worldX = x + dot(center, view.right), worldY = y + dot(center, view.up);
    let nearestDepth = -Infinity;
    let nearestId = null;
    for (const component of domainPreview.components) {
      for (const face of component.shape.mesh.faces) {
        const depth = triangleHit(face.positions, view, worldX, worldY);
        if (depth > nearestDepth) {
          nearestDepth = depth;
          nearestId = component.id;
        }
      }
    }
    return nearestId;
  }

  function pick(event) {
    const layer = focus === 'domain' ? 'domain' : 'part';
    const shape = shapes[layer];
    if (!shape) return null;
    const view = camera();
    const [x, y] = pointOnView(event, view);
    const worldX = x + dot(center, view.right), worldY = y + dot(center, view.up);
    let nearestDepth = -Infinity;
    let nearestFace = null;
    for (const face of shape.mesh.faces) {
      if (hiddenFaces.has(layer + ':' + face.id)) continue;
      const depth = triangleHit(face.positions, view, worldX, worldY, true);
      if (depth > nearestDepth) {
        nearestDepth = depth;
        nearestFace = face;
      }
    }
    if (!nearestFace) return null;
    const point = view.right.map((value, axis) => worldX * value + worldY * view.up[axis] + nearestDepth * view.forward[axis]);
    return {
      id: nearestFace.id, plane_z: nearestFace.plane_z, plane: nearestFace.plane ?? null, layer, depth: nearestDepth,
      point, ref: nearestFace.ref, body_id: nearestFace.body_id, surface: nearestFace.surface,
      fillet_index: nearestFace.fillet_index, fillet_radius: nearestFace.fillet_radius, cylinder: nearestFace.cylinder,
    };
  }

  function faceNormal(face) {
    if (face.plane) return sketchNormal(face.plane);
    if (face.surface?.kind !== 'cylinder') return null;
    const {origin, axis, sense} = face.surface;
    const offset = subtract(face.point, origin);
    const radial = unit(offset.map((value, index) => value - dot(offset, axis) * axis[index]));
    return radial?.map((value) => value * (sense ?? 1)) ?? null;
  }

  function sketchEdgeHit(entry, view, pixel) {
    let best = null;
    const hidden = new Set(entry.hiddenEntityIds ?? []);
    const selected = entry.profiles?.find((profile) => profile.id === workspace.activeRegion)?.entityIds ?? [];
    const channel = entry.editableChannels?.find((item) => item.id === workspace.channelSelection);
    const visible = new Set([...selected, ...(channel?.outlineIds ?? [])]);
    const entities = entry.entities || [];
    const ordered = visible.size ? [...entities].sort((a, b) => Number(visible.has(b.id)) - Number(visible.has(a.id))) : entities;
    for (const entity of ordered) {
      if (hidden.has(entity.id) && !visible.has(entity.id)) continue;
      const local = sketchOutline(entity);
      const outline = local.map((point) => project(view, worldPoint(entry.plane, point)));
      if (entity.kind === 'rectangle' || entity.kind === 'point' || entity.kind === 'line') {
        for (let i = 0; i < outline.length; i++) {
          const distance = Math.hypot(pixel[0] - outline[i][0], pixel[1] - outline[i][1]);
          if (distance <= 8 && (!best || best.corner === null || distance < best.distance)) {
            best = {entity, corner: i, side: null, distance, point: local[i]};
          }
        }
      }
      if (best?.corner != null || outline.length < 2) continue;
      const count = entity.kind === 'line' || OPEN_ARCS.has(entity.kind) ? outline.length - 1 : outline.length;
      for (let i = 0; i < count; i++) {
        const next = (i + 1) % outline.length;
        const {distance, t} = nearestSegment(pixel, outline[i], outline[next]);
        if (distance <= 7 && (!best || distance < best.distance)) {
          const point = local[i].map((value, axis) => value + (local[next][axis] - value) * t);
          best = {entity, corner: null, side: i, distance, point};
        }
      }
    }
    return best;
  }

  function internalOverlap(entry, hit) {
    if (hit.entity.kind === 'point' || !entry.overlapGroups?.length) return undefined;
    const regions = entry.regions ?? [];
    const {plane} = entry;
    const basis = {right: plane.x, up: plane.y, forward: sketchNormal(plane)};
    const outline = sketchOutline(hit.entity);
    const side = hit.side ?? hit.corner;
    const tangent = unit(subtract([...outline[(side + 1) % outline.length], 0], [...outline[side], 0]));
    if (!tangent) return undefined;
    const tolerance = Math.max(camera().span[1] / camera().height, 1e-5);
    const normal = [-tangent[1] * tolerance, tangent[0] * tolerance];
    // Testing on both sides leaves coincident outside edges as ordinary elements.
    const stableInterior = (region) => [-1, 1].every((sign) => {
      const point = worldPoint(plane, hit.point.map((value, axis) => value + sign * normal[axis]));
      return Number.isFinite(triangleHit(region.positions, basis, dot(point, plane.x), dot(point, plane.y)));
    });
    for (const group of entry.overlapGroups) {
      const members = regions.filter((region) => group.includes(region.id));
      const owner = members.find((region) => region.entityIds?.includes(hit.entity.id));
      if (owner && members.some((region) => !region.entityIds?.includes(hit.entity.id) && stableInterior(region))) {
        return owner.id;
      }
    }
    return undefined;
  }

  function partEdgeHit(view, pixel, frontDepth, projecting = false) {
    const mesh = shapes.part?.mesh;
    if (focus === 'domain' || !mesh?.edge_refs) return null;
    const tolerance = view.span[1] * 18 / view.height;
    let best = null;
    for (let index = 0; index < mesh.edges.length; index++) {
      const ref = mesh.edge_refs[index];
      const metadata = mesh.edge_meta?.[index];
      if (!ref || (projecting ? !metadata?.curve : metadata?.fillet_enabled === false)) continue;
      const points = mesh.edges[index];
      let previous = points.slice(0, 3);
      let a = project(view, previous);
      for (let i = 3; i < points.length; i += 3) {
        const next = points.slice(i, i + 3);
        const b = project(view, next);
        const {t, distance} = nearestSegment(pixel, a, b);
        const depth = (1 - t) * dot(previous, view.forward) + t * dot(next, view.forward);
        if (distance <= 7 && depth + tolerance >= frontDepth &&
            (!best || distance < best.distance - 1 || (Math.abs(distance - best.distance) <= 1 && depth > best.depth))) {
          best = {...metadata, ref, points, distance, depth,
            point: previous.map((value, axis) => value + t * (next[axis] - value))};
        }
        a = b;
        previous = next;
      }
    }
    return best;
  }

  function toolTarget(event, entry) {
    const {tool} = workspace, view = camera(), pixel = viewPoint(event);
    const point = localPoint(event, entry, null, false);
    if (!point) return null;
    const target = {tool, sketchId: entry.id, point, at: [event.clientX, event.clientY]};
    if (tool === 'project') {
      const edge = partEdgeHit(view, pixel, pick(event)?.depth ?? -Infinity, true);
      return edge ? {...target, edge} : null;
    }
    if (tool === 'trim' || tool === 'split' || tool === 'round') {
      let nearest = 8;
      let closest = null;
      for (const [segmentIndex, segment] of (entry.segments ?? []).entries()) {
        const {entityId, curve} = segment;
        if (tool === 'round' && curve.kind !== 'line') continue;
        const onCurve = closestCurvePoint(curve, point);
        if (!onCurve) continue;
        const distance = Math.hypot(...subtract(project(view, worldPoint(entry.plane, onCurve)), pixel));
        if (distance < nearest) {
          nearest = distance;
          closest = {...target, entityId, curve, segmentIndex, point: onCurve};
        }
      }
      if (closest || tool === 'trim' || tool === 'split') return closest;
    }
    const boundary = sketchEdgeHit(entry, view, pixel);
    return boundary ? {...target, entityId: boundary.entity.id, curve: boundary.entity} : null;
  }

  function setToolHover(target) {
    gestureHover = target ? {kind: 'work-tool', target} : null;
    if (target) canvas.dataset.sketchToolHover = target.tool;
    else delete canvas.dataset.sketchToolHover;
  }

  function regionHit(event, view, entries, frontDepth) {
    const [x, y] = pointOnView(event, view);
    const worldX = x + dot(center, view.right), worldY = y + dot(center, view.up);
    let depth = frontDepth - 1e-6;
    let hit = null;
    for (const entry of entries) {
      for (const region of entry.regions || []) {
        const at = triangleHit(region.positions, view, worldX, worldY);
        if (at > depth) {
          const used = workspace.pullMode !== 'domain-subtract' &&
            entry.pulledRegionIds?.some((id) => id === region.id || region.entityIds.includes(id));
          if (used && Math.abs(at - frontDepth) < 1e-6) continue;
          hit = {kind: 'work-pull', entry, region};
          depth = at;
        }
      }
    }
    return hit;
  }

  function profileHit(event, view, entry) {
    const [x, y] = pointOnView(event, view);
    const worldX = x + dot(center, view.right), worldY = y + dot(center, view.up);
    let top = null;
    for (const profile of entry.profiles ?? []) {
      if (!Number.isFinite(triangleHit(profile.positions, view, worldX, worldY))) continue;
      if (entry.id === workspace.activeId && profile.id === workspace.activeRegion) return profile;
      top = profile;
    }
    return top;
  }

  let hitIndex = 0, lastHitEvent = null;
  function gestureHit(event, face) {
    const view = camera(), pixel = viewPoint(event), current = activeSketch();
    if (current) {
      const hit = sketchEdgeHit(current, view, pixel);
      if (hit) {
        const channel = channelForOutline(current, [hit.entity.id]);
        if (workspace.tool === 'move') {
          const profiles = (current.profiles ?? []).filter((profile) => profile.entityIds.includes(hit.entity.id));
          const region = profiles.find((profile) => profile.id === workspace.activeRegion) ?? profiles.at(-1);
          if (region) return {kind: 'work-move', entry: current, region, channel: channelForOutline(current, region.entityIds)};
        }
        return {kind: 'work-edit', entry: current, hit, channel, locked: channel && (hit.entity.kind !== 'arc' || workspace.tool === 'move'),
          translate: workspace.tool === 'move' && !channel};
      }
      const region = profileHit(event, view, current);
      if (region) return {kind: 'work-move', entry: current, region, channel: channelForOutline(current, region.entityIds)};
      if (workspace.tool !== 'select') return null;
      for (const entry of [...workspace.sketches].reverse()) {
        if (entry === current) continue;
        const neighbor = profileHit(event, view, entry);
        if (neighbor) return {kind: 'work-select-region', entry, region: neighbor};
      }
      return null;
    }
    const frontDepth = face?.depth ?? -Infinity;
    const edge = partEdgeHit(view, pixel, frontDepth);
    const choices = [];
    if (edge) choices.push({kind:'work-fillet',edge});
    const pull = regionHit(event, view, workspace.sketches, frontDepth);
    if (pull) choices.push({...pull, body:pull.entry.body_id});
    if (face?.layer === 'part' && face.ref && face.body_id) {
      const normalDirection = faceNormal(face);
      if (normalDirection) {
        if (Number.isInteger(face.fillet_index) && Number.isFinite(face.fillet_radius)) {
          choices.push({kind: 'work-fillet', edge: {ref: face.ref, body_id: face.body_id, point: face.point,
            inward: normalDirection.map((value) => -value), fillet_index: face.fillet_index, radius: face.fillet_radius}});
        } else if (face.surface?.editable !== false) choices.push({kind:'work-face',face,normalDirection,anchor:face.point});
      }
    }
    return choices.length ? {...choices[hitIndex % choices.length], choices:choices.length} : null;
  }

  function dimensionTarget(event) {
    if (sketch || !isSketchSelectionTool(workspace.tool)) return null;
    const current = activeSketch();
    const view = camera();
    const pixel = viewPoint(event);
    const at = [event.clientX, event.clientY];
    const sketchTarget = (entry) => {
      const boundary = sketchEdgeHit(entry, view, pixel);
      if (boundary) {
        const entityId = boundary.entity.id;
        if (workspace.tool === 'select' || channelForOutline(entry, [entityId])) return {kind: 'sketch', sketchId: entry.id, entityId, at};
        return null;
      }
      const region = profileHit(event, view, entry);
      if (channelForOutline(entry, region?.entityIds)) {
        const wall = entry.entities.find((entity) => entity.kind === 'line' && region.entityIds.includes(entity.id));
        return {kind: 'sketch', sketchId: entry.id, entityId: wall?.id ?? region.entityIds[0], at};
      }
      if (workspace.tool === 'select' && region?.entityIds?.length === 1) {
        return {kind: 'sketch', sketchId: entry.id, entityId: region.entityIds[0], at};
      }
      return null;
    };
    if (current) return sketchTarget(current);
    if (workspace.tool !== 'select') return null;
    const face = pick(event);
    if (face?.layer === 'part' && Number.isInteger(face.fillet_index)) return {kind: 'face', face, at};
    const edge = partEdgeHit(view, pixel, face?.depth ?? -Infinity);
    if (edge) return {kind: 'edge', edge, at};
    if (face?.layer === 'part') return {kind: 'face', face, at};
    return null;
  }

  function alignToPlane(plane, viewName = null) {
    const previous = camera();
    alignedPlane = plane;
    const normalDirection = sketchNormal(plane);
    const visibleCenter = center.map((value, axis) => value + pan[0] * previous.right[axis] + pan[1] * previous.up[axis]);
    const distance = dot(subtract(plane.origin, visibleCenter), normalDirection);
    center = visibleCenter.map((value, axis) => value + distance * normalDirection[axis]);
    pan = [0, 0];
    basis = {right: [...plane.x], up: [...plane.y], forward: [...normalDirection]};
    name = viewName ?? (Math.abs(normalDirection[2] - 1) < 1e-7 ? 'top' : 'free');
    change();
  }

  function viewSketchPlane(plane = activeSketch()?.plane) {
    if (!plane) return false;
    hovered = null;
    setToolHover(null);
    setSnapTarget(null);
    alignToPlane(plane, 'plane');
    return true;
  }

  function vectorDirection(normalDirection) {
    const view = camera();
    return [dot(normalDirection, view.right) * view.width / (2 * view.span[0]),
      -dot(normalDirection, view.up) * view.height / (2 * view.span[1])];
  }

  function tiltPullView(gesture) {
    const {plane} = gesture.entry;
    const anchor = gesture.anchor;
    const previous = project(camera(), anchor);
    const angle = 28 * RAD;
    const normalDirection = sketchNormal(plane);
    alignedPlane = {...plane, y: plane.y.map((value, axis) => value * Math.cos(angle) + normalDirection[axis] * Math.sin(angle))};
    const viewed = camera();
    const next = project(viewed, anchor);
    pan[0] += 2 * viewed.span[0] * (next[0] - previous[0]) / viewed.width;
    pan[1] -= 2 * viewed.span[1] * (next[1] - previous[1]) / viewed.height;
    basis = {right: [...viewed.right], up: [...viewed.up], forward: [...viewed.forward]};
    name = 'free';
    change();
  }

  function tiltToShowVector(vector, anchor) {
    const view = camera();
    const toward = dot(vector, view.forward) < 0 ? vector.map((value) => -value) : vector;
    const x = unit(view.right.map((value, axis) => value - dot(view.right, toward) * toward[axis]));
    if (!x) return;
    tiltPullView({entry: {plane: {origin: anchor, x, y: cross(toward, x)}}, anchor});
  }

  function movementAlong(direction, motion) {
    const length2 = direction[0] ** 2 + direction[1] ** 2;
    return length2 > 1e-12 ? (motion[0] * direction[0] + motion[1] * direction[1]) / length2 : 0;
  }

  function snapPullDistance(gesture, distance, direction) {
    if (!snapEnabled || !distance || gesture.mode === 'cut' ||
        (gesture.mode === 'auto' && distance < 0 && shapes.part)) return null;
    const pixelsPerMm = Math.hypot(...direction);
    if (pixelsPerMm < 1e-9) return null;
    const {plane} = gesture.entry;
    if (!gesture.snapDistances) {
      const normal = sketchNormal(plane);
      gesture.snapDistances = (shapes.part?.mesh.faces ?? []).flatMap((face) => {
        if (!face.plane || Math.abs(dot(sketchNormal(face.plane), normal)) < 1 - 1e-7) return [];
        const offset = dot(subtract(face.plane.origin, plane.origin), normal);
        return Math.abs(offset) > 1e-7 ? [{offset, face}] : [];
      });
    }
    let closest = SNAP_DISTANCE;
    let snapped = null;
    for (const candidate of gesture.snapDistances) {
      const delta = Math.abs(candidate.offset - distance) * pixelsPerMm;
      if (delta > closest || Math.sign(candidate.offset) !== Math.sign(distance)) continue;
      if (candidate.overlap === undefined) {
        gesture.footprint ??= footprint(gesture.region.positions, plane);
        candidate.overlap = footprintsOverlap(gesture.footprint, footprint(candidate.face.positions, plane));
      }
      if (candidate.overlap) {
        closest = delta;
        snapped = candidate.offset;
      }
    }
    return snapped;
  }

  function previewOperation(operation, gesture = drag) {
    if (!operation && !gesture.operation) return;
    if (operation && gesture.operation && operation.type === gesture.operation.type &&
        operation.mode === gesture.operation.mode &&
        operation.radius === gesture.operation.radius && operation.distance === gesture.operation.distance) return;
    gesture.operation = operation;
    if (!operation) setPreview(null);
    onDirectPreview?.(operation);
  }

  // Space or a digit during a 3D drag types the value instead (gestureValueFields).
  const VALUE_GESTURES = new Set(['work-pull', 'work-face', 'work-fillet', 'work-move']);

  function gestureValueFields(gesture) {
    if (gesture.kind === 'work-pull') {
      const label = gesture.mode === 'domain-subtract' ? '유체 체적 돌출'
        : gesture.mode === 'cut' ? '절삭' : gesture.mode === 'join' ? '결합' : '돌출';
      return [{label: label + ' 거리 (mm) · 음수는 반대 방향', value: gesture.value ?? 0}];
    }
    if (gesture.kind === 'work-face') {
      const surface = gesture.face.surface;
      if (surface?.kind === 'cylinder') {
        const radius = surface.radius + (gesture.value ?? 0) * (surface.sense ?? 1);
        return [{label: '반지름 R (mm)', value: roundMm(radius), min: 0.001}];
      }
      return [{label: '면 이동 거리 (mm) · 바깥쪽 +', value: gesture.value ?? 0}];
    }
    if (gesture.kind === 'work-fillet') {
      return [{label: '필렛 반지름 R (mm)', value: gesture.value ?? gesture.edge.radius ?? 0, min: 0}];
    }
    const [dx, dy] = gesture.offset ?? [0, 0];
    return [{label: '이동 ΔX (mm)', value: roundMm(dx)}, {label: '이동 ΔY (mm)', value: roundMm(dy)}];
  }

  // Apply typed values to a 3D gesture; returns the operation to preview, if any.
  function applyGestureValues(gesture, values) {
    if (gesture.kind === 'work-move') {
      gesture.offset = values.slice(0, 2);
      return null;
    }
    const [value] = values;
    if (gesture.kind === 'work-pull') {
      gesture.value = value;
      return value ? {type: 'pull', sketch: gesture.entry.id, region: gesture.region.id, distance: value,
        body: gesture.body, mode: gesture.mode} : null;
    }
    if (gesture.kind === 'work-face') {
      const {face} = gesture;
      const surface = face.surface;
      gesture.value = surface?.kind === 'cylinder' ? roundMm((value - surface.radius) * (surface.sense ?? 1)) : value;
      return gesture.value ? {type: 'face_edit', body: face.body_id, face: face.ref, distance: gesture.value} : null;
    }
    gesture.value = value;
    const index = Number.isInteger(gesture.edge.fillet_index) ? gesture.edge.fillet_index : undefined;
    return value !== (gesture.edge.radius ?? 0) && (value > 0 || index !== undefined)
      ? {type: 'fillet', body: gesture.edge.body_id, edge: gesture.edge.ref, radius: value, index} : null;
  }

  function commitGestureValues(gesture) {
    const {kind, entry, region, value} = gesture;
    if (kind === 'work-move') {
      onSketchSelect?.({kind: 'region', sketch: entry.id, region: region.id});
      if (gesture.offset.some(Boolean)) onSketchMove?.(entry.id, region.id, ...gesture.offset);
    } else if (kind === 'work-pull') {
      if (value) onSketchPull?.(entry.id, region.id, value, gesture.body, gesture.mode);
    } else if (gesture.operation) {
      if (onDirectCommit) onDirectCommit(gesture.operation);
      else if (kind === 'work-fillet' && value > 0) onFillet?.(gesture.edge.ref, value);
    }
  }

  function clearDirectPreview(gesture) {
    if (gesture?.operation || previewCount) {
      setPreview(null);
      onDirectPreview?.(null);
    }
  }

  function dragDirection(gesture, vector, anchor, motion) {
    let direction = vectorDirection(vector);
    const view = camera();
    if (!gesture.tilted && Math.hypot(...motion) >= DEPTH_DRAG_THRESHOLD &&
        Math.hypot(...direction) < 0.12 * view.height / (2 * view.span[1])) {
      if (gesture.kind === 'work-pull') tiltPullView(gesture);
      else tiltToShowVector(vector, anchor);
      gesture.tilted = true;
      direction = vectorDirection(vector);
    }
    return direction;
  }

  function beginWorkspaceGesture(event) {
    const entry = activeSketch();
    if (entry && !isSketchSelectionTool(workspace.tool)) {
      if (CURVE_TOOLS.has(workspace.tool)) return {kind: 'work-tool', entry, target: toolTarget(event, entry)};
      const draft = draftGesture(event, entry);
      if (!draft) return null;
      lastDraftPointer = event;
      draftHover = null;
      showDraftValues(event, draft);
      return draft;
    }
    const hit = gestureHit(event, entry ? null : pick(event));
    if (!hit) return null;
    if (hit.kind === 'work-edit' && !hit.translate && !hit.locked) {
      return {...hit, start: localPoint(event, hit.entry, hit.hit.entity.id, false)};
    }
    if (hit.kind === 'work-move' && addsToSelection(event)) {
      return {kind: 'work-select-region', entry: hit.entry, region: hit.region, additive: true};
    }
    if (hit.kind === 'work-move' || hit.translate) {
      const start = localPoint(event, entry, null, false);
      const source = hit.hit?.entity ?? entry.entities.find((entity) => hit.region.entityIds.includes(entity.id));
      if (!start || !source) return null;
      const entityIds = hit.channel ? [...hit.channel.centerlineIds, ...hit.channel.outlineIds] : hit.region?.entityIds ?? [source.id];
      return {...hit, start, entityIds, anchor: [source.x ?? source.x1, source.y ?? source.y1], offset: [0, 0]};
    }
    if (hit.kind === 'work-pull') {
      const location = localPoint(event, hit.entry, null, false);
      const mode = workspace.pullMode ?? 'auto';
      return location ? {...hit, mode, anchor: worldPoint(hit.entry.plane, location), snapDistances: null} : null;
    }
    if (hit.kind === 'work-fillet') {
      const actualBounds = shapes.part?.mesh.bounds;
      const bodyCenter = actualBounds?.slice(0, 3).map((value, axis) => (value + actualBounds[axis + 3]) / 2);
      const inward = unit(hit.edge.inward ?? subtract(bodyCenter ?? center, hit.edge.point));
      if (!inward) return null;
      return {...hit, inward};
    }
    return hit;
  }

  function moveWorkspaceGesture(event) {
    const motion = [event.clientX - drag.downX, event.clientY - drag.downY];
    if (drag.kind === 'work-create' || drag.kind === 'work-arc') {
      const draft = draftGesture(event, drag.entry, drag);
      if (!draft) return;
      lastDraftPointer = event;
      drag.entity = draft.entity;
      drag.point = draft.point;
      showDraftValues(event, draft);
    } else if (drag.kind === 'work-tool') {
      drag.target = toolTarget(event, drag.entry);
      setToolHover(drag.target);
    } else if (drag.kind === 'work-move' || drag.translate) {
      const point = localPoint(event, drag.entry, null, false);
      if (!point) return;
      const next = point.map((value, axis) => drag.anchor[axis] + value - drag.start[axis]);
      const bypass = bypassSketchSnap(event);
      const snapped = bypass ? next : snapLocalPoint(drag.entry, next, drag.entityIds);
      if (bypass) setSnapTarget(null);
      drag.offset = snapped.map((value, axis) => value - drag.anchor[axis]);
      if (drag.translate) drag.entity = translatedSketch(drag.hit.entity, drag.offset);
        const [dx, dy] = drag.offset.map((value) => `${value > 0 ? '+' : ''}${formatDisplayNumber(value)}`);
      showCursorValues(event, `이동 ΔX ${dx} · ΔY ${dy} mm\nSpace: 수치 입력`);
    } else if (drag.kind === 'work-edit' && drag.start) {
      const point = localPoint(event, drag.entry, drag.hit.entity.id, !drag.channel);
      if (!point) return;
      drag.entity = resizeSketch(drag.hit, drag.start, point);
      const dimensions = sketchDimensions(drag.entity);
      showCursorValues(event, drag.channel ? '유로 벽 ' + dimensions : dimensions);
    } else if (drag.kind === 'work-pull') {
      const direction = dragDirection(drag, sketchNormal(drag.entry.plane), drag.anchor, motion);
      const distance = clamp(movementAlong(direction, motion), -1_000_000, 1_000_000);
      const snapped = snapPullDistance(drag, distance, direction);
      drag.value = snapped ?? (snapEnabled && !bypassSketchSnap(event)
        ? roundToIncrement(distance, snapIncrement(Math.hypot(...direction))) : roundMm(distance));
      previewOperation(Math.hypot(...motion) >= DEPTH_DRAG_THRESHOLD && drag.value ?
        {type: 'pull', sketch: drag.entry.id, region: drag.region.id, distance: drag.value, body: drag.body, mode: drag.mode} : null);
      const label = drag.mode === 'domain-subtract' ? '유체 체적 '
        : drag.mode === 'cut' || (drag.mode === 'auto' && drag.value < 0 && shapes.part) ? '절삭 '
        : drag.mode === 'join' ? '결합 ' : '돌출 ';
        showCursorValues(event, (snapped === null ? '' : '면 스냅 · ') + label + formatDisplayNumber(Math.abs(drag.value)) + ' mm\nSpace: 수치 입력');
    } else if (drag.kind === 'work-face') {
      const {face, normalDirection, anchor} = drag;
      const direction = dragDirection(drag, normalDirection, anchor, motion);
      const raw = clamp(movementAlong(direction, motion), -1_000_000, 1_000_000);
      let distance = snapEnabled && !bypassSketchSnap(event)
        ? roundToIncrement(raw, snapIncrement(Math.hypot(...direction))) : roundMm(raw);
      if (face.surface?.kind === 'cylinder') {
        const {radius: previous, sense = 1} = face.surface;
        const next = roundMm(clamp(previous + distance * sense, 0.001, 1_000_000));
        distance = roundMm((next - previous) * sense);
          showCursorValues(event, '반지름 R ' + formatDisplayNumber(next) + ' mm\nSpace: 수치 입력');
      } else {
          showCursorValues(event, '면 이동 ' + (distance > 0 ? '+' : '') + formatDisplayNumber(distance) + ' mm\nSpace: 수치 입력');
      }
      drag.value = distance;
      previewOperation(Math.hypot(...motion) >= DEPTH_DRAG_THRESHOLD && distance ?
        {type: 'face_edit', body: face.body_id, face: face.ref, distance} : null);
    } else if (drag.kind === 'work-fillet') {
      const {edge, inward} = drag;
      const direction = dragDirection(drag, inward, edge.point, motion);
      const start = edge.radius ?? 0;
      drag.value = roundMm(clamp(start + movementAlong(direction, motion), 0, 1_000_000));
      const index = Number.isInteger(edge.fillet_index) ? edge.fillet_index : undefined;
      previewOperation(Math.hypot(...motion) >= DEPTH_DRAG_THRESHOLD && drag.value !== start &&
        (drag.value > 0 || index !== undefined) ?
        {type: 'fillet', body: edge.body_id, edge: edge.ref, radius: drag.value, index} : null);
        showCursorValues(event, '필렛 R ' + formatDisplayNumber(drag.value) + ' mm\nSpace: 수치 입력');
    }
    schedule();
  }

  function finishWorkspaceGesture(event, gesture) {
    const {kind, entry, region, entity, value, hit} = gesture;
    const motion = Math.hypot(event.clientX - gesture.downX, event.clientY - gesture.downY);
    if (kind === 'work-tool') {
      if (gesture.target && motion < DEPTH_DRAG_THRESHOLD) onSketchToolPick?.(gesture.target);
    } else if (kind === 'work-arc') {
      if (motion >= DEPTH_DRAG_THRESHOLD) return;
      if (workspace.tool === 'tangent-arc' && !tangentStart) {
        tangentStart = tangentReference(entry, event);
      } else if (workspace.tool === 'arc' && arcAnchors.length < 2) {
        if (!arcAnchors.length || Math.hypot(...subtract(gesture.point, arcAnchors[0])) > 1e-7) {
          arcAnchors.push(gesture.point);
        }
      } else if (drawable(entity)) {
        commitDraftEntity(entity);
        return;
      }
      showDraftValues(event, {...gesture, entity: null});
    } else if (kind === 'work-create') {
      if (workspace.tool !== 'point' && !gesture.anchored && motion < DEPTH_DRAG_THRESHOLD) {
        if (workspace.tool === 'line') lineAnchor = gesture.start;
        else shapeAnchor = gesture.start;
      } else if (drawable(entity)) {
        commitDraftEntity(entity);
      }
    } else if (kind === 'work-select-region') {
      if (motion < DEPTH_DRAG_THRESHOLD) {
        onSketchSelect?.({kind: 'region', sketch: entry.id, region: region.id},
          {toggle: gesture.additive || addsToSelection(event)});
      }
    } else if (kind === 'work-move') {
      onSketchSelect?.({kind: 'region', sketch: entry.id, region: region.id});
      if (motion >= DEPTH_DRAG_THRESHOLD && gesture.offset.some(Boolean)) {
        onSketchMove?.(entry.id, region.id, ...gesture.offset);
      }
    } else if (motion >= 4) {
      if (kind === 'work-edit' && drawable(entity) && JSON.stringify(entity) !== JSON.stringify(hit.entity)) {
        onSketchEdit?.(entry.id, hit.entity.id, entity);
      } else if (kind === 'work-pull' && value) {
        onSketchPull?.(entry.id, region.id, value, gesture.body, gesture.mode);
      } else if (gesture.operation && (kind === 'work-face' || kind === 'work-fillet')) {
        if (onDirectCommit) onDirectCommit(gesture.operation);
        else if (kind === 'work-fillet' && value > 0) onFillet?.(gesture.edge.ref, value);
      }
    } else if (kind === 'work-edit') {
      const selection = {sketchId: entry.id, entityId: hit.entity.id};
      const overlapRegion = internalOverlap(entry, hit);
      if (overlapRegion) selection.overlapRegion = overlapRegion;
      onSketchSelect?.(selection, {toggle: addsToSelection(event) && !overlapRegion});
    } else {
      const pickedComponent = pickDomainComponent(event);
      if (pickedComponent) {
        onDomainComponentPick?.(pickedComponent);
        return;
      }
      if (!addsToSelection(event)) onSketchSelect?.(null);
      onPick?.(pick(event));
    }
  }

  function addsToSelection(event) {
    return event.ctrlKey || event.metaKey || event.shiftKey;
  }

  // Curves joined end to end with `start`: a polyline, a channel centreline or a closed loop.
  function connectedChain(entry, start) {
    const tolerance = 1e-6 * Math.max(1, radius);
    const openCurve = (entity) => entity.kind === 'line' || OPEN_ARCS.has(entity.kind);
    const hidden = new Set(entry.hiddenEntityIds ?? []);
    const curves = (entry.entities ?? []).filter((entity) => openCurve(entity) && !hidden.has(entity.id));
    if (!openCurve(start)) return [start.id];
    const ends = new Map(curves.map((entity) => [entity.id, curveEnds(entity)]));
    const touches = (a, b) => ends.get(a.id).some((p) => ends.get(b.id).some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tolerance));
    const chain = new Set([start.id]);
    const queue = [start];
    while (queue.length) {
      const current = queue.pop();
      for (const other of curves) {
        if (chain.has(other.id) || other.construction !== current.construction || !touches(current, other)) continue;
        chain.add(other.id);
        queue.push(other);
      }
    }
    return [...chain];
  }

  // Box selection on empty sketch space, as in SpaceClaim: dragging to the
  // right takes curves fully inside, to the left anything the box touches.
  function boxSelectable() {
    return Boolean(activeSketch()) && workspace.tool === 'select' && !sketch;
  }

  function showSelectBox(rect) {
    if (!selectBox) return;
    selectBox.hidden = !rect;
    if (!rect) return;
    const [x0, y0, x1, y1] = rect;
    Object.assign(selectBox.style, {left: `${Math.min(x0, x1)}px`, top: `${Math.min(y0, y1)}px`,
      width: `${Math.abs(x1 - x0)}px`, height: `${Math.abs(y1 - y0)}px`});
    selectBox.dataset.mode = x1 >= x0 ? 'window' : 'crossing';
  }

  function boxSelection(entry, rect) {
    const view = camera();
    const [x0, y0, x1, y1] = rect;
    const [left, right, top, bottom] = [Math.min(x0, x1), Math.max(x0, x1), Math.min(y0, y1), Math.max(y0, y1)];
    const fullyInside = x1 >= x0;
    const inside = ([x, y]) => x >= left && x <= right && y >= top && y <= bottom;
    const hidden = new Set(entry.hiddenEntityIds ?? []);
    return (entry.entities ?? []).filter((entity) => !hidden.has(entity.id)).filter((entity) => {
      const samples = entityScreenSamples(entry, entity, view);
      return samples.length && (fullyInside ? samples.every(inside) : samples.some(inside));
    }).map((entity) => entity.id);
  }

  function entityScreenSamples(entry, entity, view) {
    let local;
    if (entity.kind === 'line') local = [[entity.x1, entity.y1], [entity.x2, entity.y2]];
    else if (OPEN_ARCS.has(entity.kind)) local = Array.from({length: 9}, (_, i) => arcPoint(entity, i / 8));
    else local = sketchOutline(entity);
    return local.map((point) => project(view, worldPoint(entry.plane, point)));
  }

  function cancelCanvasGesture() {
    showSelectBox(null);
    const captured = drag?.id;
    clearDirectPreview(drag);
    drag = null;
    if (captured !== undefined && canvas.hasPointerCapture(captured)) canvas.releasePointerCapture(captured);
    closePrecision();
    lineAnchor = shapeAnchor = draftHover = lastDraftPointer = tangentStart = null;
    arcAnchors = [];
    setToolHover(null);
    setSnapTarget(null);
    showCursorValues(null);
    canvas.style.cursor = sketch || !isSketchSelectionTool(workspace.tool) ? 'crosshair' : '';
  }

  depthHandle?.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !depthTool || depthDrag || drag || activeSketch()) return;
    const pixels = depthPixels(camera());
    const pixelsPerMm = Math.hypot(...pixels);
    if (pixelsPerMm < 1e-9) return;
    event.preventDefault();
    depthDrag = {id: event.pointerId, start: [event.clientX, event.clientY],
      direction: pixels.map((component) => component / pixelsPerMm), pixelsPerMm, height: depthTool.height};
    depthHandle.setPointerCapture(event.pointerId);
  });

  depthHandle?.addEventListener('pointermove', (event) => {
    if (depthDrag?.id === event.pointerId) updateDepth(event);
  });

  depthHandle?.addEventListener('pointerup', (event) => {
    if (depthDrag?.id !== event.pointerId) return;
    if (updateDepth(event)) {
      depthDrag = null;
      showCursorValues(null);
      onDepthCommit?.(depthTool.height);
    } else {
      cancelDepthDrag();
    }
  });

  for (const eventName of ['pointercancel', 'lostpointercapture']) {
    depthHandle?.addEventListener(eventName, (event) => {
      if (depthDrag?.id === event.pointerId) cancelDepthDrag();
    });
  }

  function onAxisTriad(event) {
    const view = camera();
    const [px, py] = viewPoint(event);
    const ax = AXIS_INSET + AXIS_SIZE / 2;
    const ay = view.height - AXIS_BOTTOM - AXIS_SIZE / 2;
    return Math.hypot(px - ax, py - ay) <= AXIS_SIZE * 0.62;
  }

  function snapAxisFromTriad(event) {
    const view = camera();
    const [px, py] = viewPoint(event);
    const cx = AXIS_INSET + AXIS_SIZE / 2;
    const cy = view.height - AXIS_BOTTOM - AXIS_SIZE / 2;
    const pixels = AXIS_SIZE / (2 * AXIS_SPAN);
    let bestAxis = null;
    let bestDist = 26;
    for (const [axisName, vec] of AXES) {
      const tip = vec.map((c) => c * AXIS_LENGTH);
      const dx = pixels * dot(tip, view.right);
      const dy = -pixels * dot(tip, view.up);
      const len = Math.hypot(dx, dy);
      const lx = len < 5 ? -11 : dx + (dx * 8) / len;
      const ly = len < 5 ? 11 : dy + (dy * 8) / len;
      const dist = Math.min(Math.hypot(px - (cx + dx), py - (cy + dy)), Math.hypot(px - (cx + lx), py - (cy + ly)));
      if (dist < bestDist) {
        bestDist = dist;
        bestAxis = {axisName, vec};
      }
    }
    if (!bestAxis) return false;
    const flip = dot(basis.forward, bestAxis.vec) > 0.98;
    const s = flip ? -1 : 1;
    const f = bestAxis.vec.map((c) => c * s);
    // Pick a clean up vector (Z-up for X/Y views, Y-up for Z views).
    const refUp = bestAxis.axisName === 'z' ? [0, s > 0 ? 1 : -1, 0] : [0, 0, 1];
    const r = unit(cross(refUp, f)) ?? [1, 0, 0];
    const u = unit(cross(f, r)) ?? refUp;
    alignedPlane = null;
    basis = {right: r, up: u, forward: f};
    name = bestAxis.axisName === 'z' && !flip ? 'top'
      : bestAxis.axisName === 'x' ? (flip ? 'left' : 'right')
        : bestAxis.axisName === 'y' && flip ? 'front' : 'free';
    center = [...modelCenter];
    pan = [0, 0];
    change();
    return true;
  }

  function visibleShapeEntries() {
    const entries = [];
    if (inspectMesh) {
      if (shapes.domain) entries.push(['domain', shapes.domain]);
      if (shapes.part) entries.push(['part', shapes.part]);
    } else {
      if (focus !== 'domain' && shapes.part) entries.push(['part', shapes.part]);
      if (focus !== 'part' && shapes.domain) entries.push(['domain', shapes.domain]);
    }
    return entries;
  }

  function surfaceHitPoint(view, viewX, viewY, includeVectors = false) {
    const worldX = viewX + dot(center, view.right);
    const worldY = viewY + dot(center, view.up);
    let nearestDepth = -Infinity;
    for (const [layer, shape] of visibleShapeEntries()) {
      for (const face of shape.mesh.faces) {
        if (hiddenFaces.has(layer + ':' + face.id)) continue;
        const isVec = String(face.id).startsWith('vec-');
        if (isVec !== includeVectors) continue;
        const depth = triangleHit(face.positions, view, worldX, worldY, true);
        if (depth > nearestDepth) nearestDepth = depth;
      }
    }
    if (!Number.isFinite(nearestDepth)) return null;
    return view.right.map((value, axis) => worldX * value + worldY * view.up[axis] + nearestDepth * view.forward[axis]);
  }

  // If the cursor landed in a narrow gap (e.g., between serpentine ribs), snap to the nearest visible vertex within ~24 px.
  function nearestSurfaceVertex(view, viewX, viewY, maxPx = 24) {
    const worldX = viewX + dot(center, view.right);
    const worldY = viewY + dot(center, view.up);
    const pxToWorldX = (2 * view.span[0]) / view.width;
    const pxToWorldY = (2 * view.span[1]) / view.height;
    const maxDist2 = maxPx * maxPx;
    let bestPoint = null;
    let bestScore = Infinity;
    for (const [layer, shape] of visibleShapeEntries()) {
      for (const face of shape.mesh.faces) {
        if (hiddenFaces.has(layer + ':' + face.id)) continue;
        const pts = face.positions;
        for (let i = 0; i < pts.length; i += 3) {
          const x = pts[i], y = pts[i + 1], z = pts[i + 2];
          if (sectionAxis >= 0 && (sectionAxis === 0 ? x : sectionAxis === 1 ? y : z) > sectionAt + 1e-6) continue;
          const dx = (x * view.right[0] + y * view.right[1] + z * view.right[2] - worldX) / pxToWorldX;
          const dy = (x * view.up[0] + y * view.up[1] + z * view.up[2] - worldY) / pxToWorldY;
          const d2 = dx * dx + dy * dy;
          if (d2 <= maxDist2 && d2 < bestScore) {
            bestScore = d2;
            bestPoint = [x, y, z];
          }
        }
      }
    }
    return bestPoint;
  }

  // In mesh/contour section views, the outer shell is drawn as wireframe edges rather than filled faces.
  // Treat those wireframe edges as pickable model geometry so orbiting on the skeleton pivots on it.
  function nearestWireframePoint(view, viewX, viewY, maxPx = 36) {
    if (!wireframePositions || !wireframePositions.length || wireframeOpacity <= 0.001) return null;
    const worldX = viewX + dot(center, view.right);
    const worldY = viewY + dot(center, view.up);
    const invPxX = view.width / (2 * view.span[0] || 1);
    const invPxY = view.height / (2 * view.span[1] || 1);
    const rx = view.right[0], ry = view.right[1], rz = view.right[2];
    const ux = view.up[0], uy = view.up[1], uz = view.up[2];
    const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2];
    const maxDist2 = maxPx * maxPx;
    const directDist2 = 36; // within 6 px: prefer frontmost edge along view forward
    let bestDirect = null;
    let bestDirectDepth = -Infinity;
    let bestNear = null;
    let bestNearD2 = Infinity;
    const pts = wireframePositions;
    for (let i = 0; i < pts.length; i += 6) {
      const ax = pts[i], ay = pts[i + 1], az = pts[i + 2];
      const bx = pts[i + 3], by = pts[i + 4], bz = pts[i + 5];
      const p0x = (ax * rx + ay * ry + az * rz - worldX) * invPxX;
      const p1x = (bx * rx + by * ry + bz * rz - worldX) * invPxX;
      if ((p0x > maxPx && p1x > maxPx) || (p0x < -maxPx && p1x < -maxPx)) continue;
      const p0y = (ax * ux + ay * uy + az * uz - worldY) * invPxY;
      const p1y = (bx * ux + by * uy + bz * uz - worldY) * invPxY;
      if ((p0y > maxPx && p1y > maxPx) || (p0y < -maxPx && p1y < -maxPx)) continue;
      const dx = p1x - p0x, dy = p1y - p0y;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 1e-9 ? clamp(-(p0x * dx + p0y * dy) / len2, 0, 1) : 0;
      const cx = p0x + t * dx, cy = p0y + t * dy;
      const d2 = cx * cx + cy * cy;
      if (d2 > maxDist2) continue;
      const px = ax + t * (bx - ax), py = ay + t * (by - ay), pz = az + t * (bz - az);
      if (d2 <= directDist2) {
        const depth = px * fx + py * fy + pz * fz;
        if (depth > bestDirectDepth) {
          bestDirectDepth = depth;
          bestDirect = [px, py, pz];
        }
      } else if (!bestDirect && d2 < bestNearD2) {
        bestNearD2 = d2;
        bestNear = [px, py, pz];
      }
    }
    return bestDirect ?? bestNear;
  }

  // SpaceClaim-style pivot: cursor front-surface hit -> nearby surface/wireframe snap -> screen-center gaze hit -> model depth.
  // Dragging the bottom-left XYZ triad pivots around the whole model center.
  function rebaseOrbitPivot(event, useModelCenter = false) {
    const view = camera();
    let pivot;
    if (useModelCenter) {
      pivot = [...modelCenter];
    } else {
      const [x, y] = pointOnView(event, view);
      pivot = surfaceHitPoint(view, x, y, false)
        ?? surfaceHitPoint(view, x, y, true)
        ?? nearestSurfaceVertex(view, x, y, 24)
        ?? nearestWireframePoint(view, x, y, 36)
        ?? surfaceHitPoint(view, pan[0], pan[1], false)
        ?? surfaceHitPoint(view, pan[0], pan[1], true)
        ?? nearestWireframePoint(view, pan[0], pan[1], 36);
      if (!pivot) {
        const screenCenter = center.map((value, axis) => value + pan[0] * view.right[axis] + pan[1] * view.up[axis]);
        const depthShift = dot(subtract(modelCenter, screenCenter), view.forward);
        pivot = screenCenter.map((value, axis) => value + depthShift * view.forward[axis]);
      }
    }
    const shift = subtract(pivot, center);
    center = pivot;
    pan = [pan[0] - dot(shift, view.right), pan[1] - dot(shift, view.up)];
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (portCaps.length && event.button === 0) {
      const point = viewPoint(event), view = camera();
      let best = 12, ref = null;
      for (const cap of portCaps) for (const edge of cap.edges) {
        let prev = project(view, edge.slice(0,3));
        for (let i=3;i<edge.length;i+=3) {
          const next = project(view, edge.slice(i,i+3));
          const dx=next[0]-prev[0], dy=next[1]-prev[1];
          const t=clamp(((point[0]-prev[0])*dx+(point[1]-prev[1])*dy)/(dx*dx+dy*dy || 1),0,1);
          const dist=Math.hypot(point[0]-prev[0]-t*dx,point[1]-prev[1]-t*dy);
          if(dist<best){best=dist;ref=cap.ref;}
          prev=next;
        }
      }
      if(ref) onPortPick(ref);
      return;
    }
    if (sectionAxis >= 0 && event.button === 0 && !allowSectionPick) return;
    if (drag || depthDrag || ![0, 1, 2].includes(event.button)) return;
    if (event.button !== 0 || inspectMesh) event.preventDefault();
    if (precision) closePrecision();
    const point = sketch && event.button === 0 ? sketchPoint(event) : null;
    // ANSYS-style controls:
    // Middle drag: orbit (outer rim: roll), Ctrl+Middle: pan, Shift+Middle: zoom.
    // Right drag: pan (Shift+Right: orbit). Mesh/contour left drag: orbit (Ctrl/Shift+Left: pan).
    // Axis triad drag: orbit around model center; triad click: snap to X/Y/Z axis.
    const flat = sketch || activeSketch();
    const triad = !flat && onAxisTriad(event);
    const kind = triad && (event.button === 0 || event.button === 1 || (event.button === 2 && event.shiftKey))
      ? 'orbit'
      : event.button === 1
        ? (event.ctrlKey || flat ? 'pan' : event.shiftKey ? 'zoom' : 'orbit')
        : event.button === 2 ? (event.shiftKey && !flat ? 'orbit' : 'pan')
          : inspectMesh ? ((event.ctrlKey || event.shiftKey) ? 'pan' : 'orbit')
            : point ? 'sketch' : 'pick';
    if (triad && kind === 'orbit') {
      event.preventDefault();
      setAxisBubble('active');
    }
    const workspaceGesture = !triad && !inspectMesh && sectionAxis < 0 && event.button === 0 && !sketch ? beginWorkspaceGesture(event) : null;
    let roll = false;
    let zoomAnchor = null;
    if (kind === 'orbit') {
      if (alignedPlane) {
        basis = {right: [...alignedPlane.x], up: [...alignedPlane.y], forward: sketchNormal(alignedPlane)};
        alignedPlane = null;
      }
      if (!triad) {
        const view = camera();
        const [px, py] = viewPoint(event);
        const nx = (px - view.width / 2) / (view.width / 2 || 1);
        const ny = (py - view.height / 2) / (view.height / 2 || 1);
        roll = Math.hypot(nx, ny) > 0.80;
      }
      rebaseOrbitPivot(event, triad);
      showPivotDot(!triad && !roll);
    } else if (kind === 'zoom') {
      zoomAnchor = pointOnView(event, camera());
    }
    drag = {kind, triad, roll, zoomAnchor, button: event.button, id: event.pointerId,
      x: event.clientX, y: event.clientY, distance: 0, start: point, end: point,
      downX: event.clientX, downY: event.clientY, ...workspaceGesture};
    canvas.setPointerCapture(event.pointerId);
    if (kind === 'pan' || kind === 'orbit') canvas.style.cursor = 'grabbing';
    else if (kind === 'zoom') canvas.style.cursor = 'ns-resize';
  });

  canvas.addEventListener('pointermove', (event) => {
    if (drag?.id === event.pointerId) {
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      drag.x = event.clientX;
      drag.y = event.clientY;
      drag.distance += Math.hypot(dx, dy);
      if (drag.kind === 'pan') {
        const view = camera();
        pan[0] -= 2 * view.span[0] * dx / view.width;
        pan[1] += 2 * view.span[1] * dy / view.height;
        if (sketch) setSnapTarget(null);
        schedule();
      } else if (drag.kind === 'zoom') {
        const previous = scale;
        scale = clamp(scale * Math.exp(clamp(dy, -120, 120) * 0.008), fittedScale / 200, fittedScale * 200);
        if (drag.zoomAnchor) {
          pan = pan.map((value, axis) => drag.zoomAnchor[axis] - (drag.zoomAnchor[axis] - value) * scale / previous);
        }
        change();
      } else if (drag.kind === 'orbit') {
        alignedPlane = null;
        name = 'free';
        if (drag.roll) {
          const rect = canvas.getBoundingClientRect();
          const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
          const a0 = Math.atan2((drag.y - dy) - cy, (drag.x - dx) - cx);
          const a1 = Math.atan2(drag.y - cy, drag.x - cx);
          let dTheta = a1 - a0;
          if (dTheta > Math.PI) dTheta -= 2 * Math.PI;
          if (dTheta < -Math.PI) dTheta += 2 * Math.PI;
          const r = unit(rotateVec(basis.right, basis.forward, dTheta)) ?? basis.right;
          const u = unit(cross(basis.forward, r)) ?? basis.up;
          basis = {right: r, up: u, forward: basis.forward};
        } else {
          const radPerPx = (Math.PI * 0.65) / Math.max(520, Math.min(canvas.clientWidth || 1, canvas.clientHeight || 1));
          const yaw = -dx * radPerPx;
          const pitch = -dy * radPerPx;
          let r = rotateVec(basis.right, basis.up, yaw);
          let f = rotateVec(basis.forward, basis.up, yaw);
          let u = rotateVec(basis.up, r, pitch);
          f = rotateVec(f, r, pitch);
          f = unit(f) ?? basis.forward;
          r = unit(cross(u, f)) ?? basis.right;
          u = unit(cross(f, r)) ?? basis.up;
          basis = {right: r, up: u, forward: f};
        }
        change();
      } else if (drag.kind === 'sketch') {
        drag.end = sketchPoint(event);
        if (drag.end) showCursorValues(event, sketchDimensions(sketchEntity(sketch.profile, drag.start, drag.end)));
        schedule();
      } else if (drag.kind.startsWith('work-')) {
        if (!drag.locked && !['work-create', 'work-arc', 'work-tool'].includes(drag.kind)) canvas.style.cursor = 'grabbing';
        moveWorkspaceGesture(event);
      } else if (drag.kind === 'pick' && boxSelectable() && drag.distance >= 4) {
        const [x, y] = viewPoint(event);
        const [sx, sy] = viewPoint({clientX: drag.downX, clientY: drag.downY});
        showSelectBox([sx, sy, x, y]);
      }
      return;
    }
    const flat = sketch || activeSketch();
    const overTriad = !flat && onAxisTriad(event);
    setAxisBubble(overTriad ? 'hover' : 'idle');
    if (overTriad) {
      canvas.style.cursor = 'grab';
      return;
    }
    if (inspectMesh) {
      canvas.style.cursor = '';
      return;
    }
    if (sketch) {
      sketchPoint(event);
      return;
    }
    const entry = activeSketch();
    if (entry && !isSketchSelectionTool(workspace.tool)) {
      if (precision) return;
      if (CURVE_TOOLS.has(workspace.tool)) {
        const target = toolTarget(event, entry);
        setToolHover(target);
        canvas.style.cursor = target ? 'pointer' : 'crosshair';
        schedule();
        return;
      }
      lastDraftPointer = event;
      const draft = draftGesture(event, entry);
      if (!draft) return;
      draftHover = drawable(draft.entity) && (draft.anchored || draft.kind === 'work-arc') ? draft : null;
      showDraftValues(event, draft);
      schedule();
      return;
    }
    if (!lastHitEvent || Math.hypot(event.clientX-lastHitEvent.clientX,event.clientY-lastHitEvent.clientY)>2) hitIndex=0;
    lastHitEvent=event;
    const face = entry ? null : pick(event);
    const id = face?.id ?? null;
    const nextGesture = gestureHit(event, face);
    if (hovered !== id || gestureHover || nextGesture) {
      if (nextGesture?.channel || gestureHover?.channel) {
      const hint = nextGesture?.channel && '유로 폭 ' + formatDisplayNumber(nextGesture.channel.width) + ' mm · 두 번 클릭해 편집';
        showCursorValues(event, hint);
      } else if (!inspectMesh && !portCaps.length) {
        const labels = {'work-face':'파트 면 · 크기 변경','work-fillet':'솔리드 모서리 · 필렛','work-move':'스케치 영역 · 이동','work-edit':'스케치 모서리 · 치수 변경','work-pull':'스케치 영역 · 돌출 또는 절삭'};
        const label = labels[nextGesture?.kind] || (face?'파트 면':'');
        showCursorValues(event, sectionAxis >= 0 && !allowSectionPick ? '단면 검사 · 편집하려면 단면 검사 해제' : label + (nextGesture?.choices>1?' · N 다음 후보':''));
      }
      gestureHover = nextGesture;
      hovered = id;
      canvas.style.cursor = nextGesture && !nextGesture.locked ? 'grab' : nextGesture || id !== null ? 'pointer' : '';
      schedule();
    }
  });

  canvas.addEventListener('pointerup', (event) => {
    if (drag?.id !== event.pointerId) return;
    if (drag.kind.startsWith('work-')) {
      if (drag.kind !== 'work-edit' || drag.start) moveWorkspaceGesture(event);
      const current = drag;
      const keepDomainPreview = current.kind === 'work-pull' && current.mode === 'domain-subtract' && Math.hypot(event.clientX - current.downX, event.clientY - current.downY) >= 4 && Boolean(current.value);
      if (!keepDomainPreview) clearDirectPreview(current);
      drag = null;
      canvas.style.cursor = isSketchSelectionTool(workspace.tool) ? '' : 'crosshair';
      setSnapTarget(null);
      showCursorValues(null);
      finishWorkspaceGesture(event, current);
      schedule();
      return;
    }
    const drag0 = drag;
    const {kind, start, distance} = drag;
    drag = null;
    showPivotDot(false);
    setAxisBubble(!(sketch || activeSketch()) && onAxisTriad(event) ? 'hover' : 'idle');
    showCursorValues(null);
    canvas.style.cursor = sketch ? 'crosshair' : '';
    if (drag0.triad && distance < 4 && (event.button === 0 || event.button === 1)) {
      snapAxisFromTriad(event);
    } else if (!drag0.triad && kind === 'orbit' && distance < 4 && event.button === 1 && !(sketch || activeSketch())) {
      // ANSYS middle-click: lock clicked 3D point as Center of Rotation and center view on it.
      pan = [0, 0];
      showPivotDot(true);
      change();
    } else if (inspectMesh && kind === 'orbit' && distance < 4 && event.button === 0) {
      // A click (no drag) in a mesh or contour view picks a boundary face.
      onPick?.(pick(event));
    } else if (kind === 'pick' && distance < 4) {
      if (!addsToSelection(event)) onSketchSelect?.(null);
      if (!activeSketch()) onPick?.(pick(event));
    } else if (kind === 'pick' && boxSelectable()) {
      const [x, y] = viewPoint(event);
      const [sx, sy] = viewPoint({clientX: drag0.downX, clientY: drag0.downY});
      showSelectBox(null);
      const entry = activeSketch();
      onSketchSelectMany?.(entry.id, boxSelection(entry, [sx, sy, x, y]), addsToSelection(event));
    } else if (kind === 'sketch' && distance >= 4) {
      const end = sketchPoint(event);
      if (!end) return;
      if (sketch.profile === 'circle') {
        const radius = roundMm(Math.hypot(end[0] - start[0], end[1] - start[1]));
        if (radius > 0) onSketch?.({x: roundMm(start[0]), y: roundMm(start[1]), radius});
      } else {
        const width = roundMm(Math.abs(end[0] - start[0]));
        const length = roundMm(Math.abs(end[1] - start[1]));
        if (width > 0 && length > 0) onSketch?.({x: roundMm(Math.min(start[0], end[0])),
          y: roundMm(Math.min(start[1], end[1])), width, length});
      }
    }
    schedule();
  });

  canvas.addEventListener('pointerleave', () => {
    if (!drag) setAxisBubble('idle');
  });
  for (const eventName of ['pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(eventName, (event) => {
      if (drag?.id === event.pointerId) {
        showPivotDot(false);
        setAxisBubble('idle');
        cancelCanvasGesture();
      }
    });
  }
  canvas.addEventListener('dblclick', (event) => {
    if (inspectMesh || sectionAxis >= 0) return;
    // Double-click a curve: take the whole connected chain or loop (SpaceClaim's
    // loop selection). A lone curve or a channel wall still opens its dimensions.
    const entry = activeSketch();
    if (entry && workspace.tool === 'select' && !sketch) {
      const hit = sketchEdgeHit(entry, camera(), viewPoint(event));
      if (hit && !channelForOutline(entry, [hit.entity.id])) {
        const chain = connectedChain(entry, hit.entity);
        if (chain.length > 1) {
          onSketchSelectMany?.(entry.id, chain, addsToSelection(event));
          return;
        }
      }
    }
    const target = dimensionTarget(event);
    if (target) onDimensionPick?.(target);
  });
  window.addEventListener('keydown', (event) => {
    if (inspectMesh) return;
    // Escape is handled one step at a time by the page (cancelInteraction first).
    if (event.defaultPrevented || event.isComposing ||
      event.target instanceof HTMLElement && event.target.closest('button, input, select, textarea, [contenteditable]')) return;
    if (event.key === 'Shift' && (activeSketch() || sketch)) setSnapTarget(null);
    if (event.key.toLowerCase()==='n' && !event.ctrlKey && !event.altKey && !event.metaKey && !drag && !activeSketch() && lastHitEvent && gestureHover?.choices>1) {
      hitIndex++;
      gestureHover=gestureHit(lastHitEvent,pick(lastHitEvent));
      if (gestureHover) {
        const labels={'work-face':'면','work-fillet':'필렛 모서리','work-pull':'스케치 영역'};
        showCursorValues(lastHitEvent,labels[gestureHover.kind]+' · 후보 '+(hitIndex%gestureHover.choices+1)+'/'+gestureHover.choices);
      }
      schedule(); event.preventDefault(); return;
    }
    if (nudgePrecision(event)) {
      event.preventDefault();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if ((event.key === ' ' || /^[0-9]$/.test(event.key))
        && (openGestureValue(event) || openPrecision(event))) event.preventDefault();
  });

  // Right drag navigates the view; the browser's own menu would interrupt it.
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());

  canvas.addEventListener('pointerleave', () => {
    lastHitEvent=null; hitIndex=0;
    if (!drag && snapTarget) setSnapTarget(null);
    if (!drag) {
      draftHover = null;
      showCursorValues(null);
    }
    hovered = null;
    setToolHover(null);
    schedule();
  });

  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const before = camera();
    const anchor = pointOnView(event, before);
    const previous = scale;
    const delta = event.deltaY * [1, 16, before.height][event.deltaMode];
    scale = clamp(scale * Math.exp(clamp(delta, -600, 600) * 0.0016), fittedScale / 200, fittedScale * 200);
    pan = pan.map((value, axis) => anchor[axis] - (anchor[axis] - value) * scale / previous);
    if (sketch) sketchPoint(event);
    else if (activeSketch() && !isSketchSelectionTool(workspace.tool) && !CURVE_TOOLS.has(workspace.tool)) {
      const draft = draftGesture(event, activeSketch());
      if (draft && draftHover) draftHover = draft;
    }
    change();
  }, {passive: false});

  new ResizeObserver(schedule).observe(canvas);
  schedule();

  // One Escape step inside the view: a value being typed, a drag, or a
  // half-drawn curve. Returns whether anything was cancelled.
  function cancelInteraction() {
    if (precision) {
      closePrecision(true);
      return true;
    }
    if (drag?.kind.startsWith('work-') || lineAnchor || shapeAnchor || arcAnchors.length || tangentStart) {
      cancelCanvasGesture();
      return true;
    }
    return false;
  }

  function captureTo(context, x, y, width, height) {
    if (!canvas.clientWidth || !canvas.clientHeight || gl.isContextLost()) return false;
    if (frame !== null) cancelAnimationFrame(frame);
    // The default WebGL buffer is cleared after compositing. Copy within this draw.
    draw();
    context.drawImage(canvas, x, y, width, height);
    return true;
  }

  function publicationScene(view, width, height, model) {
    const framebuffer = gl.createFramebuffer();
    const color = gl.createTexture();
    const depth = gl.createRenderbuffer();
    let replacement;
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.bindTexture(gl.TEXTURE_2D, color);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
      gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, width, height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;

      if (model?.domain) replacement = uploadMesh(gl, model.domain);
      gl.clearColor(1, 1, 1, 1);
      gl.viewport(0, 0, width, height);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      applyCamera(view);
      gl.uniform4f(uniforms.Section, 0, 0, 0, 0);
      if (wireframeCount && wireframeOpacity > 0.001) {
        gl.depthMask(false);
        paint(wireframeBuffer, 0, wireframeCount, gl.LINES, [0.20, 0.23, 0.27, wireframeOpacity]);
        gl.depthMask(true);
      }
      if (sectionAxis >= 0) gl.uniform4f(uniforms.Section, +(sectionAxis === 0), +(sectionAxis === 1), +(sectionAxis === 2), sectionAt);
      if (focus !== 'part') drawShape('domain', false, true, replacement ?? shapes.domain);
      if (focus !== 'domain') drawShape('part', sectionAxis >= 0 || (focus === 'both' && !!shapes.domain), true);
      gl.uniform4f(uniforms.Section, 0, 0, 0, 0);
      if (sectionAxis >= 0) {
        if (focus !== 'domain') lines(outlines.part || [], [0.17, 0.19, 0.22, 1], -0.0005);
        if (focus !== 'part') lines(outlines.domain || [], [0.17, 0.19, 0.22, 1], -0.0007);
      } else if (!inspectMesh) {
        if (activeSketch()) drawWorkspace();
        else drawSketch();
      }
      const pixels = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return pixels;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.clearColor(0, 0, 0, 0);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.depthMask(true);
      gl.uniform4f(uniforms.Section, 0, 0, 0, 0);
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(color);
      gl.deleteRenderbuffer(depth);
      if (replacement) {
        disposeShape(replacement);
        if (replacement.colors) gl.deleteBuffer(replacement.colors);
      }
      schedule();
    }
  }

  function paintPublicationColorbars(context, legends, sceneWidth, height, top) {
    legends.forEach((legend, index) => {
      const x = sceneWidth + 12 + index * 110;
      const barTop = top + 31, barHeight = Math.max(24, height - top - 70);
      const bottom = barTop + barHeight;
      const span = legend.high - legend.low;
      context.textAlign = 'left';
      context.fillStyle = '#111';
      context.font = '600 12px Arial, sans-serif';
      context.fillText(legend.publicationTitle || legend.title, x, barTop - 13, 100);
      const gradient = context.createLinearGradient(0, bottom, 0, barTop);
      legend.colors.forEach((color, i) => gradient.addColorStop(i / (legend.colors.length - 1), color));
      context.fillStyle = legend.flat || gradient;
      context.fillRect(x, barTop, 14, barHeight);
      context.strokeStyle = '#222';
      context.lineWidth = 0.75;
      context.strokeRect(x, barTop, 14, barHeight);
      context.fillStyle = '#111';
      context.font = '12px Arial, sans-serif';
      const tick = (value, fraction, prefix = '') => {
        const y = bottom - fraction * barHeight;
        context.beginPath();
        context.moveTo(x + 14, y);
        context.lineTo(x + 19, y);
        context.stroke();
        context.fillText(prefix + formatDisplayNumber(value), x + 23, y, 72);
      };
      if (span > 0 && Number.isFinite(span)) {
        tick(legend.low, 0, legend.min.startsWith('≤') ? '≤ ' : '');
        const step = niceStep(span / 5);
        const first = Math.ceil(legend.low / step);
        for (let i = 0; i < 6; i++) {
          const value = (first + i) * step;
          const fraction = (value - legend.low) / span;
          if (fraction <= 0.07 || fraction >= 0.93) continue;
          tick(value, fraction);
        }
        tick(legend.high, 1, legend.max.startsWith('≥') ? '≥ ' : '');
      } else tick(legend.low, 0.5);
    });
  }

  async function savePublication(view, details, requestedScale, palette, includeDetails, save) {
    if (gl.isContextLost()) throw new Error('3D 보기를 다시 열고 캡처해 주세요.');
    const model = palette === 'viridis' ? publicationModel?.(palette) : null;
    const conditions = includeDetails ? (details.lines ?? []).filter(Boolean) : [];
    if (includeDetails && sectionAxis >= 0) conditions.push('단면 ' + 'XYZ'[sectionAxis] + ' = ' + captureLength(sectionAt));
    const header = includeDetails ? 38 + conditions.length * 19 : 0;
    const legends = details.legends ?? [];
    const totalWidth = view.width + 110 * legends.length;
    const totalHeight = view.height + header + 40;
    const sizeLimit = Math.min(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), gl.getParameter(gl.MAX_TEXTURE_SIZE), 16384);
    const [maxX, maxY] = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    let factor = Math.min(requestedScale, sizeLimit / Math.max(totalWidth, totalHeight),
      maxX / view.width, maxY / view.height, Math.sqrt(32_000_000 / (totalWidth * totalHeight)));
    let pixels, width, height;
    // A driver can refuse an allocation even below its advertised dimensions.
    for (let i = 0; i < 4 && factor > 0.1; i++) {
      width = Math.max(1, Math.floor(view.width * factor));
      height = Math.max(1, Math.floor(view.height * factor));
      pixels = publicationScene(view, width, height, model);
      if (pixels) break;
      factor *= 0.75;
    }
    if (!pixels) throw new Error('그래픽 메모리가 부족합니다. 배율을 낮춰 다시 시도하세요.');
    const output = document.createElement('canvas');
    output.width = Math.floor(totalWidth * factor);
    output.height = Math.floor(totalHeight * factor);
    const context = output.getContext('2d', {alpha: false});
    if (!context) throw new Error('PNG 파일을 만들 수 없습니다.');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, output.width, output.height);
    const image = context.createImageData(width, height);
    for (let y = 0; y < height; y++) {
      const source = (height - y - 1) * width * 4;
      image.data.set(pixels.subarray(source, source + width * 4), y * width * 4);
    }
    context.putImageData(image, 0, Math.round(header * factor));
    context.scale(factor, factor);
    paintCaptureLabels(context, view.width, header + view.height, {...details, legends: [],
      inletDirection: includeDetails ? details.inletDirection : null}, conditions, {publication: true, showHeader: includeDetails});
    paintPublicationColorbars(context, legends, view.width, totalHeight, header);
    const blob = await new Promise(resolve => output.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('PNG 파일을 만들 수 없습니다.');
    downloadPublication(blob, publicationName(details.project, details.subject || captureName, details.id, 'png'), save);
    return factor < requestedScale - 0.005
      ? requestedScale + '×에서 ' + formatDisplayNumber(factor) + '×로 줄여 저장했습니다.'
      : output.width + ' × ' + output.height + ' px PNG를 저장합니다.';
  }

  function paintCaptureLabels(context, width, bottom, details, lines, {publication = false, showHeader = true} = {}) {
    const margin = 14;
    const contentWidth = width - 2 * margin;
    context.textAlign = 'left';
    context.textBaseline = 'middle';
    context.fillStyle = publication ? '#111' : '#eef5fc';
    context.font = '600 16px system-ui, sans-serif';
    const view = camera();
    const direction = details.inletDirection;
    const dx = direction ? dot(direction, view.right) : 0;
    const dy = direction ? -dot(direction, view.up) : 0;
    const projected = Math.hypot(dx, dy);
    const showInlet = direction && projected > 0 && projected >= 0.25 * Math.hypot(...direction);
    const titleWidth = contentWidth - (showInlet ? 103 : 0);
    if (showHeader) context.fillText(details.title || captureName, margin, 20, titleWidth);
    context.font = '13px system-ui, sans-serif';
    context.fillStyle = publication ? '#111' : '#bfd1df';
    lines.forEach((line, index) => context.fillText(line, margin, 42 + 19 * index, titleWidth));
    if (showInlet) paintCaptureInlet(context, width - 61, 25, Math.atan2(dy, dx), publication);
    const legends = details.legends ?? [];
    legends.forEach((legend, index) => {
      const top = bottom + 57 * index;
      context.textAlign = 'left';
      context.fillStyle = '#bfd1df';
      context.fillText(legend.title, margin, top + 10, contentWidth);
      const gradient = context.createLinearGradient(margin, 0, width - margin, 0);
      legend.colors.forEach((color, stop) => gradient.addColorStop(stop / (legend.colors.length - 1), color));
      context.fillStyle = legend.flat || gradient;
      context.fillRect(margin, top + 21, contentWidth, 10);
      context.fillStyle = '#eef5fc';
      context.fillText(legend.min, margin, top + 44, contentWidth / 2);
      context.textAlign = 'right';
      context.fillText(legend.max, width - margin, top + 44, contentWidth / 2);
      const span = legend.high - legend.low;
      if (!Number.isFinite(span) || span <= 0) return;
      const step = niceStep(span / (contentWidth < 400 ? 3 : 5));
      if (!Number.isFinite(step) || step <= 0) return;
      const first = Math.ceil(legend.low / step) * step;
      const leftGap = context.measureText(legend.min).width + 6;
      const rightLimit = contentWidth - context.measureText(legend.max).width - 6;
      context.textAlign = 'center';
      context.strokeStyle = '#d8e7f4';
      context.lineWidth = 1;
      for (let i = 0; i <= 5; i++) {
        const value = first + i * step;
        if (value >= legend.high) break;
        const label = formatDisplayNumber(value);
        const offset = (value - legend.low) / span * contentWidth;
        const half = context.measureText(label).width / 2;
        if (offset - half < leftGap || offset + half > rightLimit) continue;
        const x = margin + offset;
        context.beginPath();
        context.moveTo(x, top + 31);
        context.lineTo(x, top + 36);
        context.stroke();
        context.fillText(label, x, top + 44);
      }
    });

    const mmPerPixel = 2 * view.span[0] / view.width;
    const distance = niceStep(mmPerPixel * Math.min(96, contentWidth / 5));
    // Orthographic scale is measured in the plane of the screen.
    const length = distance / mmPerPixel;
    const y = bottom + 57 * legends.length + 16;
    context.strokeStyle = publication ? '#111' : '#d8e7f4';
    context.lineWidth = 1.5;
    context.beginPath();
    context.moveTo(margin, y - 4);
    context.lineTo(margin, y);
    context.lineTo(margin + length, y);
    context.lineTo(margin + length, y - 4);
    context.stroke();
    context.fillStyle = publication ? '#111' : '#eef5fc';
    context.textAlign = 'left';
    context.fillText(captureLength(distance), margin + length + 8, y, Math.max(18, contentWidth - length - 8));
  }

  function paintCaptureInlet(context, x, y, angle, publication) {
    context.save();
    context.translate(x, y);
    context.rotate(angle);
    context.strokeStyle = publication ? '#111' : '#eef5fc';
    context.lineWidth = 2;
    context.beginPath();
    context.moveTo(-17, 0);
    context.lineTo(17, 0);
    context.moveTo(8, -6);
    context.lineTo(17, 0);
    context.lineTo(8, 6);
    context.stroke();
    context.restore();
    context.font = '12px system-ui, sans-serif';
    context.textAlign = 'center';
    context.fillStyle = publication ? '#111' : '#eef5fc';
    context.fillText('입구 유동 방향', x, y + 23);
  }

  let syncCaptureButton;
  if (captureName) {
    const controls = document.createElement('div');
    controls.className = 'viewport-capture';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'PNG 캡처';
    button.title = '현재 뷰포트를 PNG로 저장';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const options = document.createElement('details');
    options.className = 'publication-options';
    options.innerHTML = '<summary>Publication (논문용)</summary><div>' +
      '<label><input type="checkbox"> 논문용 캡처</label>' +
      '<label>Scale (배율)<select><option>1×</option><option>2×</option><option selected>3×</option><option>4×</option></select></label>' +
      (publicationModel ? '<label>Color Map (컬러맵)<select><option value="rainbow">Rainbow</option><option value="viridis">Viridis</option></select></label>' : '') +
      '<label><input type="checkbox"> 조건·입구 방향 표시</label></div>';
    const [usePublication, includeDetails] = options.querySelectorAll('input');
    const [resolution, palette] = options.querySelectorAll('select');
    usePublication.addEventListener('change', () => {
      button.textContent = usePublication.checked ? '논문용 PNG' : 'PNG 캡처';
      options.dataset.enabled = String(usePublication.checked);
    });
    const save = document.createElement('a');
    save.className = 'publication-download';
    save.hidden = true;
    save.textContent = 'PNG 파일 저장';
    controls.append(button, options, save, status);
    canvas.after(controls);
    let statusTimer, saving = false;
    syncCaptureButton = () => {
      button.disabled = saving || !(captureEmpty || shapes.part || shapes.domain || wireframeCount);
    };
    syncCaptureButton();
    button.onclick = async () => {
      clearTimeout(statusTimer);
      saving = true;
      syncCaptureButton();
      status.textContent = '';
      clearPublicationDownload(save);
      try {
        const viewport = canvas.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        if (!viewport.width || !viewport.height) throw new Error('뷰포트가 표시된 상태에서 캡처해 주세요.');
        const details = captureDetails?.(usePublication.checked ? palette?.value : undefined) ?? {};
        if (usePublication.checked) {
          options.open = false;
          status.textContent = await savePublication(camera(), details, Number.parseInt(resolution.value, 10),
            palette?.value, includeDetails.checked, save);
          return;
        }
        const lines = (details.lines ?? []).filter(Boolean);
        if (sectionAxis >= 0) lines.push('단면 ' + 'XYZ'[sectionAxis] + ' = ' + captureLength(sectionAt));
        const header = 38 + lines.length * 19;
        const footer = 40 + 57 * (details.legends?.length ?? 0);
        const output = document.createElement('canvas');
        output.width = Math.round(viewport.width * dpr);
        output.height = Math.round((header + viewport.height + footer) * dpr);
        const context = output.getContext('2d', {alpha: false});
        if (!context) throw new Error('PNG 파일을 만들 수 없습니다.');
        context.scale(dpr, dpr);
        context.fillStyle = '#101923';
        context.fillRect(0, 0, viewport.width, output.height / dpr);
        if (!captureTo(context, 0, header, viewport.width, viewport.height)) throw new Error('뷰포트를 캡처할 수 없습니다.');
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        for (const label of axisLabels) {
          if (!label || label.hidden) continue;
          const rect = label.getBoundingClientRect();
          if (!rect.width || !rect.height) continue;
          const style = getComputedStyle(label);
          context.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
          context.fillStyle = style.color;
          context.fillText(label.textContent, rect.x + rect.width / 2 - viewport.x, header + rect.y + rect.height / 2 - viewport.y);
        }
        paintCaptureLabels(context, viewport.width, header + viewport.height, details, lines);
        const blob = await new Promise(resolve => output.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('PNG 파일을 만들 수 없습니다.');
        const link = document.createElement('a');
        const url = URL.createObjectURL(blob);
        link.href = url;
        link.download = 'FlowForm-' + captureName + '-' + new Date().toISOString().slice(0, 23).replaceAll(':', '-') + '.png';
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        status.textContent = 'PNG 다운로드를 시작했습니다.';
      } catch (error) {
        status.textContent = error.message;
      } finally {
        saving = false;
        syncCaptureButton();
        statusTimer = setTimeout(() => { status.textContent = ''; }, 3500);
      }
    };
  }

  return {
    fit, goToOrigin, setView, setPreview, setDomainSubtractPreview, viewSketchPlane, setSection, cancelInteraction, captureTo,
    setWireframeOpacity(alpha) {
      wireframeOpacity = clamp(Number(alpha), 0, 1);
      schedule();
    },
    setPathOverlay(overlay) {
      pathOverlay = overlay?.lines?.length || overlay?.markers?.length ? overlay : null;
      schedule();
    },
    setPortPicker(caps, marked, pick) {portCaps = caps; markedPorts = marked; onPortPick = pick; schedule();},
    setModel(model) {
      hovered = null;
      const nextWireframe = inspectMesh ? model?.wireframe ?? null : null;
      if (nextWireframe !== wireframe) {
        wireframe = nextWireframe;
        wireframePositions = wireframe ? new Float32Array(wireframe.edges.flat()) : null;
        wireframeCount = wireframePositions ? wireframePositions.length / 3 : 0;
        if (wireframeCount) {
          gl.bindBuffer(gl.ARRAY_BUFFER, wireframeBuffer);
          gl.bufferData(gl.ARRAY_BUFFER, wireframePositions, gl.STATIC_DRAW);
        }
      }
      for (const layer of ['part', 'domain']) {
        if (shapes[layer]) {
          gl.deleteBuffer(shapes[layer].faces);
          if (shapes[layer].colors) gl.deleteBuffer(shapes[layer].colors);
          gl.deleteBuffer(shapes[layer].edges);
        }
        shapes[layer] = uploadMesh(gl, model?.[layer]);
      }
      syncCaptureButton?.();
      if (!shapes[focus] && focus !== 'both') focus = shapes.part ? 'part' : shapes.domain ? 'domain' : 'part';
      if (!hasFitModel && visibleBounds()) {
        hasFitModel = true;
        fit();
      } else {
        const modelBounds = Object.values(shapes).filter(Boolean).map((shape) => shape.mesh.bounds);
        if (wireframe) modelBounds.push(wireframe.bounds);
        for (const bounds of modelBounds) {
          radius = Math.max(radius, Math.hypot(...center.map((value, axis) =>
            Math.max(Math.abs(value - bounds[axis]), Math.abs(value - bounds[axis + 3])))));
        }
        schedule();
      }
    },
    setSelection(faceId) {
      selection = faceId;
      schedule();
    },
    setFaceHighlights(highlights) {
      faceHighlights = highlights;
      schedule();
    },
    setRefinementBox(box) {
      refinementBox = box && Array.isArray(box.min_mm) && Array.isArray(box.max_mm) ? box : null;
      schedule();
    },
    setHiddenFaces(ids) {
      hiddenFaces = new Set(ids);
      hovered = null;
      schedule();
    },
    setBodySelection(bodyId) {
      bodySelection = bodyId;
      schedule();
    },
    setSketch(next) {
      sketch = next;
      const captured = drag?.id;
      drag = null;
      if (captured !== undefined && canvas.hasPointerCapture(captured)) canvas.releasePointerCapture(captured);
      hovered = null;
      setSnapTarget(null);
      canvas.style.cursor = sketch ? 'crosshair' : '';
      if (sketch) setView('top');
      else change();
    },
    setSketchWorkspace(next) {
      const previous = workspace;
      const previousPlane = activeSketch()?.plane;
      workspace = next;
      if (gestureHover?.channel) showCursorValues(null);
      setToolHover(null);
      const current = activeSketch();
      const planeChanged = current && previousPlane && ['origin', 'x', 'y'].some((key) =>
        current.plane[key].some((value, axis) => value !== previousPlane[key][axis]));
      const sketchChanged = previous.activeId !== next.activeId || planeChanged;
      if (sketchChanged || previous.tool !== next.tool) cancelCanvasGesture();
      if (current && sketchChanged) {
        alignToPlane(current.plane);
      }
      schedule();
    },
    setDepthTool(next) {
      cancelDepthDrag();
      depthTool = next;
      if (depthTool && Math.abs(camera().up[2]) < 0.12) setView('iso');
      if (depthHandle && depthTool) {
        const label = depthTool.type === 'cut' ? '절삭 깊이 드래그' : '돌출 높이 드래그';
        depthHandle.setAttribute('aria-label', label);
      }
      schedule();
    },
    setSnap(enabled) {
      snapEnabled = Boolean(enabled);
      setSnapTarget(null);
    },
    setFocus(layer) {
      if (layer !== 'both' && !Object.hasOwn(shapes, layer)) return;
      focus = layer;
      hovered = null;
      schedule();
    },
  };
}
