import {formatDisplayNumber, niceStep} from '/ui-format.js';

export const PATH_BAND_NAMES = {straight: '직선', turn: '턴', hole: '관통 구멍', header: '헤더'};
export const PATH_BAND_STYLES = {
  straight: {color: '#53cafa', opacity: 0.07, hsl: [197, 94, 65]},
  turn: {color: '#f6ba5c', opacity: 0.18, hsl: [37, 90, 66]},
  hole: {color: '#b89cff', opacity: 0.18},
  header: {color: '#5eead4', opacity: 0.14},
};
export const PATH_LANE_COLORS = ['#53cafa', '#7ddba9', '#f6ba5c', '#f393cd', '#b89cff'];
export const PATH_SHARED_COLOR = '#c8d6e5';

export function pathLineColor(lane) {
  return lane == null ? PATH_SHARED_COLOR : PATH_LANE_COLORS[lane % PATH_LANE_COLORS.length];
}

export function svgNode(name, attributes, value) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, attribute] of Object.entries(attributes)) node.setAttribute(key, attribute);
  if (value !== undefined) node.textContent = value;
  return node;
}

// Round axis ticks (1-2-5 steps) covering [min, max]: about `count` intervals.
export function niceTicks(min, max, count = 5) {
  const step = niceStep((max - min) / count);
  const first = Math.floor(min / step + 1e-9), last = Math.ceil(max / step - 1e-9);
  // toPrecision drops floating-point noise such as 0.30000000000000004.
  return Array.from({length: last - first + 1}, (_, i) => Number(((first + i) * step).toPrecision(12)));
}

// Draws the path-pressure chart into `svg` with a width x height viewBox. The results panel
// uses 700 x 260 (scaled with the panel); the enlarged dialog passes its pixel size so the
// text stays at page size. Hovering shows s, the band and each line's pressure at that s.
export function renderPathPressureChart(svg, data, width, height, {
  pathLaneVisible = () => true,
  onChartPublication,
  onClearPublication,
  onHover,
} = {}) {
  const tip = svg.parentElement?.querySelector('.chart-tip');
  if (tip) tip.hidden = true;
  const g = data.geometry;
  const series = data.series.filter((ser) => pathLaneVisible(ser.lane));
  const allPts = series.flatMap((s) => s.points);
  if (!allPts.length) {
    svg.replaceChildren();
    onClearPublication?.(svg);
    return;
  }
  // The cached centerline path carries every lane. Legacy bands carry only the first lane.
  const bands = data.bands ?? [];
  const shared = bands.filter((band) => band.kind === 'hole' || band.kind === 'header');
  const useTracks = g.lanes > 1 && data.path?.some((seg) => seg.lane != null);
  const tracks = useTracks ? series.filter((ser) => ser.lane != null).map((ser) => ({
    lane: ser.lane, label: ser.label, color: pathLineColor(ser.lane),
    segments: data.path.filter((seg) => seg.lane === ser.lane),
  })) : [];
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const x0 = 70, x1 = width - (useTracks ? 70 : 20), y0 = 20, y1 = height - 48;
  const laneHeight = (y1 - y0) / Math.max(1, tracks.length);
  const sMax = Math.max(g.total_length_mm || 0, ...allPts.map((p) => p.s_mm), 1e-6);
  let pMin = Math.min(...allPts.map((p) => p.p_pa));
  let pMax = Math.max(...allPts.map((p) => p.p_pa));
  if (pMax - pMin < 1e-9) { pMin -= 1; pMax += 1; }
  const pad = (pMax - pMin) * 0.06;
  pMin -= pad; pMax += pad;
  const xOf = (s) => x0 + (x1 - x0) * (s / sMax);
  const yOf = (p) => y1 - (y1 - y0) * ((p - pMin) / (pMax - pMin));
  onChartPublication?.(svg, 'path-pressure', 'Path Distance', 'mm', 'Pressure', 'Pa',
    series.filter(item => item.points.length).map(item => ({name: item.label || 'Pressure',
      points: item.points.map(point => [point.s_mm, point.p_pa])})),
    {xDomain: [0, sMax], panel: {yDomain: [pMin, pMax]}});

  const frag = document.createDocumentFragment();
  function paintBands(parent, segments, y, bandHeight, lane = null) {
    for (const segment of segments) {
      const style = PATH_BAND_STYLES[segment.kind];
      const left = xOf(segment.s_start_mm), right = xOf(segment.s_end_mm);
      if (!style || !(right > left)) continue;
      let fill = style.color;
      let opacity = style.opacity;
      if (lane != null && tracks.length > 1 && style.hsl) {
        const [hue, saturation, lightness] = style.hsl;
        const saturationFactor = 1 - 0.52 * lane / (g.lanes - 1);
        fill = `hsl(${hue}, ${saturation * saturationFactor}%, ${lightness}%)`;
        opacity += 0.04;
      }
      parent.append(svgNode('rect', {x: left, y, width: right - left, height: bandHeight,
        fill, 'fill-opacity': opacity, 'data-kind': segment.kind,
        'data-start-mm': segment.s_start_mm, 'data-end-mm': segment.s_end_mm}));
    }
  }
  if (useTracks) {
    const common = svgNode('g', {'data-path-lane': 'shared', 'aria-label': '공통 유로 구간'});
    paintBands(common, shared, y0, y1 - y0);
    frag.append(common);
  } else {
    paintBands(frag, bands, y0, y1 - y0);
  }
  tracks.forEach(({lane, label, color, segments}, index) => {
    const top = y0 + laneHeight * index;
    const row = svgNode('g', {'data-path-lane': lane, 'aria-label': label + ' 유로 구간'});
    paintBands(row, segments, top, laneHeight, lane);
    if (index > 0) row.append(svgNode('line', {x1: x0, x2: x1, y1: top, y2: top,
      stroke: 'currentColor', opacity: 0.24, 'stroke-dasharray': '3 4'}));
    row.append(svgNode('text', {x: x1 + 8, y: top + laneHeight / 2, fill: color,
      'dominant-baseline': 'middle', 'font-size': Math.min(12, laneHeight * 0.78)}, label));
    frag.append(row);
  });
  const yTicks = niceTicks(pMin, pMax, Math.max(5, Math.round((y1 - y0) / 60))).filter((v) => v >= pMin && v <= pMax);
  for (const v of yTicks) {
    const yy = yOf(v);
    frag.append(
      svgNode('line', {x1: x0, y1: yy, x2: x1, y2: yy, stroke: 'currentColor', opacity: 0.25}),
      svgNode('text', {x: x0 - 8, y: yy + 4, fill: 'currentColor', 'text-anchor': 'end'}, formatDisplayNumber(v)),
    );
  }
  const xTicks = niceTicks(0, sMax, Math.max(6, Math.round((x1 - x0) / 110))).filter((v) => v >= 0 && v <= sMax + 1e-9);
  frag.append(svgNode('line', {x1: x0, y1: y1, x2: x1, y2: y1, stroke: 'currentColor', opacity: 0.6}));
  for (const v of xTicks) {
    const xx = xOf(v);
    frag.append(
      svgNode('line', {x1: xx, y1: y1, x2: xx, y2: y1 + 5, stroke: 'currentColor', opacity: 0.6}),
      svgNode('text', {x: xx, y: y1 + 19, fill: 'currentColor', 'text-anchor': 'middle'}, formatDisplayNumber(v)),
    );
  }
  frag.append(
    svgNode('text', {x: (x0 + x1) / 2, y: height - 12, fill: 'currentColor', 'text-anchor': 'middle'}, 'Path Distance s (유로 경로 거리, mm)'),
    svgNode('text', {x: 16, y: (y0 + y1) / 2, fill: 'currentColor', 'text-anchor': 'middle',
      transform: `rotate(-90 16 ${(y0 + y1) / 2})`}, 'Pressure (Pa)'),
  );

  const drawn = [];
  for (const ser of series) {
    if (!ser.points.length) continue;
    const color = pathLineColor(ser.lane);
    const ptsAttr = ser.points.map((p) => `${xOf(p.s_mm).toFixed(1)},${yOf(p.p_pa).toFixed(1)}`).join(' ');
    frag.append(svgNode('polyline', {
      points: ptsAttr, fill: 'none', stroke: color,
      'stroke-width': ser.lane == null ? 1.8 : 2.2,
      'stroke-dasharray': ser.lane == null ? '4 2' : 'none',
    }));
    drawn.push({ser, color});
  }

  // Hover guide: a vertical line, one dot per line at the nearest bin, and the small tip box.
  const guide = svgNode('g', {visibility: 'hidden', 'pointer-events': 'none'});
  const guideLine = svgNode('line', {y1: y0, y2: y1, stroke: 'currentColor', opacity: 0.55, 'stroke-dasharray': '3 3'});
  const dots = drawn.map(({color}) => svgNode('circle', {r: 3.5, fill: color, stroke: 'var(--field, #0b121e)', 'stroke-width': 1}));
  guide.append(guideLine, ...dots);
  frag.append(guide);
  svg.replaceChildren(frag);

  const nearest = (points, s) => {
    let best = null;
    for (const point of points) {
      if (!best || Math.abs(point.s_mm - s) < Math.abs(best.s_mm - s)) best = point;
    }
    return best;
  };
  const hide = () => {
    guide.setAttribute('visibility', 'hidden');
    if (tip) tip.hidden = true;
    onHover?.();
  };
  svg.onpointerleave = hide;
  svg.onpointermove = (event) => {
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const local = new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
    if (local.x < x0 || local.x > x1 || local.y < y0 || local.y > y1) {
      hide();
      return;
    }
    const s = (local.x - x0) / (x1 - x0) * sMax;
    const hits = drawn.map(({ser, color}) => ({ser, color, point: nearest(ser.points, s)}));
    // Lines that have no bin near the pointer (a lane outside its own path) are left out.
    const reach = Math.max(2 * (data.bin_width_mm || 0), sMax / 200);
    const shown = hits.filter((hit) => hit.point && Math.abs(hit.point.s_mm - s) <= reach);
    if (!shown.length) {
      hide();
      return;
    }
    guideLine.setAttribute('x1', xOf(s));
    guideLine.setAttribute('x2', xOf(s));
    hits.forEach((hit, idx) => {
      const visible = shown.includes(hit);
      dots[idx].setAttribute('visibility', visible ? 'visible' : 'hidden');
      if (visible) {
        dots[idx].setAttribute('cx', xOf(hit.point.s_mm));
        dots[idx].setAttribute('cy', yOf(hit.point.p_pa));
      }
    });
    guide.setAttribute('visibility', 'visible');
    onHover?.(shown);
    if (!tip) return;
    const head = document.createElement('strong');
    head.textContent = `s = ${formatDisplayNumber(s)} mm`;
    const lines = shown.map(({ser, color, point}) => {
      const line = document.createElement('span');
      const swatch = document.createElement('i');
      swatch.style.background = color;
      const candidates = !useTracks ? bands : (ser.lane == null
        ? shared.filter((band) => band.role === (ser.id === 'shared-in' ? 'inlet' : 'outlet'))
        : tracks.find((track) => track.lane === ser.lane)?.segments ?? []);
      const band = candidates.find((item) => s >= item.s_start_mm && s < item.s_end_mm)
        ?? candidates.find((item) => s === item.s_end_mm);
      const segment = band ? ' · ' + PATH_BAND_NAMES[band.kind] : '';
      const name = g.lanes > 1 ? ser.label || '공통' : 'p';
      line.append(swatch, `${name}${segment} · ${formatDisplayNumber(point.p_pa)} Pa`);
      return line;
    });
    tip.replaceChildren(head, ...lines);
    tip.hidden = false;
    const box = svg.parentElement.getBoundingClientRect();
    const left = event.clientX - box.left + 14;
    const top = event.clientY - box.top + 14;
    tip.style.left = Math.min(left, box.width - tip.offsetWidth - 4) + 'px';
    tip.style.top = (top + tip.offsetHeight > box.height ? top - tip.offsetHeight - 22 : top) + 'px';
  };
}

export function pressureSeries(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.geometry_key || row.id, row.condition_key || row.id,
      row.mesh_method, row.mesh_mm, row.mesh_divisions, row.cells, row.solver_profile, row.flow_sweep_group]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()].map((items, index) => {
    items.sort((a, b) => a.flow_ml_min - b.flow_ml_min);
    const row = items[0];
    const name = [String(index + 1), row.project_name || row.label || '유로', row.cad_revision?.slice(0, 6),
      row.fluid, row.flow_model, row.mesh_method, row.mesh_mm + ' mm',
      row.gdl_thickness_mm ? 'GDL ' + row.gdl_thickness_mm + ' mm' : 'GDL 없음',
      row.flow_sweep_group?.slice(0, 6)].filter(Boolean).join(' · ');
    const flow = item => item.flow_ml_min.toPrecision(6);
    const line = items.filter(item => item.converged === true && item.mode === 'steady'
      && items.filter(other => flow(other) === flow(item)).length === 1);
    return {name, items, line, color: PATH_LANE_COLORS[index % PATH_LANE_COLORS.length]};
  });
}

// Draws ΔP-Q (pressure drop vs flow rate) curves grouped by geometry, fluid, model, and mesh.
// Returns true when at least two distinct flow rates exist; otherwise clears the SVG and returns false.
export function renderDpQChart(svg, rows, width = 700, height = 260, {
  onChartPublication,
  onClearPublication,
} = {}) {
  const tip = svg.parentElement?.querySelector('.chart-tip');
  if (tip) tip.hidden = true;
  const valid = (rows ?? []).filter((row) =>
    !row.error && Number.isFinite(row.flow_ml_min) && Number.isFinite(row.pressure_drop_pa));
  const distinctFlows = new Set(valid.map((row) => Number(row.flow_ml_min.toPrecision(6))));
  if (valid.length < 2 || distinctFlows.size < 2) {
    svg.replaceChildren();
    onClearPublication?.(svg);
    return false;
  }

  const series = pressureSeries(valid);

  height = Math.max(height, 200 + 16 * series.length);
  svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  const x0 = 72, x1 = width - 22;
  const legendItems = series.length > 1 ? series.map((ser, index) => {
    const row = ser.items[0];
    const differs = key => series.some(s => s.items[0][key] !== row[key]);
    const label = [index + 1, (row.project_name || '유로').slice(0, 12),
      differs('cad_revision') && row.cad_revision?.slice(0, 6),
      differs('fluid') && row.fluid, differs('flow_model') && row.flow_model,
      differs('mesh_method') && row.mesh_method, differs('mesh_mm') && row.mesh_mm + 'mm',
      differs('gdl_thickness_mm') && (row.gdl_thickness_mm ? 'GDL ' + row.gdl_thickness_mm + 'mm' : 'GDL 없음'),
      differs('gdl_permeability_in_plane_m2') && row.gdl_permeability_in_plane_m2 && 'K∥ ' + row.gdl_permeability_in_plane_m2.toExponential(1),
      differs('gdl_permeability_through_m2') && row.gdl_permeability_through_m2 && 'K⊥ ' + row.gdl_permeability_through_m2.toExponential(1),
      differs('rho') && 'ρ ' + formatDisplayNumber(row.rho),
      differs('mu') && 'μ ' + formatDisplayNumber(row.mu),
      differs('flow_sweep_group') && (row.flow_sweep_group ? '유량 묶음 ' + row.flow_sweep_group.slice(0, 5) : '개별 실행'),
    ].filter(Boolean).join(' · ');
    return {...ser, label: label.length > 68 ? label.slice(0, 67) + '…' : label};
  }) : [];
  const legendPlaced = [];
  if (legendItems.length) {
    let lx = x0, ly = 14;
    for (const item of legendItems) {
      const itemW = x1 - x0;
      if (lx > x0 && lx + itemW > x1) { lx = x0; ly += 16; }
      legendPlaced.push({cx: lx + 5, cy: ly, tx: lx + 13, ty: ly + 4, color: item.color, label: item.label});
      lx += itemW;
    }
  }
  const legendBottom = legendPlaced.length ? legendPlaced[legendPlaced.length - 1].cy + 14 : 18;
  const y0 = Math.max(18, legendBottom), y1 = height - 46;
  const qValues = valid.map((row) => row.flow_ml_min);
  const pValues = valid.map((row) => row.pressure_drop_pa);
  let qMin = Math.min(...qValues), qMax = Math.max(...qValues);
  let pMin = Math.min(...pValues), pMax = Math.max(...pValues);
  if (qMax - qMin < 1e-9) { qMin = Math.max(0, qMin - 1); qMax += 1; }
  if (pMax - pMin < 1e-9) { pMin -= 1; pMax += 1; }
  const qPad = (qMax - qMin) * 0.08, pPad = (pMax - pMin) * 0.08;
  qMin = Math.max(0, qMin - qPad);
  qMax += qPad;
  pMin -= pPad;
  pMax += pPad;
  const xOf = (q) => x0 + (x1 - x0) * ((q - qMin) / (qMax - qMin));
  const yOf = (p) => y1 - (y1 - y0) * ((p - pMin) / (pMax - pMin));

  onChartPublication?.(svg, 'dp-q-curve', 'Flow Rate', 'mL/min', 'Pressure Drop', 'Pa',
    series.flatMap(ser => {
      const points = items => items.map(item => [item.flow_ml_min, item.pressure_drop_pa]);
      const extra = ser.items.filter(item => !ser.line.includes(item));
      return [
        ...(ser.line.length ? [{name: ser.name, points: points(ser.line)}] : []),
        ...(extra.length ? [{name: ser.name + ' (개별 점)', scatter: true, points: points(extra)}] : []),
      ];
    }),
    {xDomain: [qMin, qMax], panel: {yDomain: [pMin, pMax]}});

  const frag = document.createDocumentFragment();
  const yTicks = niceTicks(pMin, pMax, 5).filter((v) => v >= pMin && v <= pMax);
  for (const v of yTicks) {
    const yy = yOf(v);
    frag.append(
      svgNode('line', {x1: x0, y1: yy, x2: x1, y2: yy, stroke: 'currentColor', opacity: 0.22}),
      svgNode('text', {x: x0 - 8, y: yy + 4, fill: 'currentColor', 'text-anchor': 'end'}, formatDisplayNumber(v)),
    );
  }
  const xTicks = niceTicks(qMin, qMax, 6).filter((v) => v >= qMin - 1e-9 && v <= qMax + 1e-9);
  frag.append(svgNode('line', {x1: x0, y1: y1, x2: x1, y2: y1, stroke: 'currentColor', opacity: 0.6}));
  for (const v of xTicks) {
    const xx = xOf(v);
    frag.append(
      svgNode('line', {x1: xx, y1: y1, x2: xx, y2: y1 + 5, stroke: 'currentColor', opacity: 0.6}),
      svgNode('text', {x: xx, y: y1 + 19, fill: 'currentColor', 'text-anchor': 'middle'}, formatDisplayNumber(v)),
    );
  }
  frag.append(
    svgNode('text', {x: (x0 + x1) / 2, y: height - 10, fill: 'currentColor', 'text-anchor': 'middle'}, 'Flow Rate Q (입구 유량, mL/min)'),
    svgNode('text', {x: 16, y: (y0 + y1) / 2, fill: 'currentColor', 'text-anchor': 'middle',
      transform: `rotate(-90 16 ${(y0 + y1) / 2})`}, 'Pressure Drop ΔP (Pa)'),
  );

  for (const item of legendPlaced) {
    frag.append(
      svgNode('circle', {cx: item.cx, cy: item.cy, r: 4, fill: item.color}),
      svgNode('text', {x: item.tx, y: item.ty, fill: 'currentColor', 'font-size': 11}, item.label),
    );
  }

  const pointRecords = [];
  for (const ser of series) {
    if (ser.line.length >= 2) {
      const pts = ser.line.map((item) => `${xOf(item.flow_ml_min).toFixed(1)},${yOf(item.pressure_drop_pa).toFixed(1)}`).join(' ');
      frag.append(svgNode('polyline', {points: pts, fill: 'none', stroke: ser.color, 'stroke-width': 2.2}));
    }
    for (const item of ser.items) {
      const cx = xOf(item.flow_ml_min), cy = yOf(item.pressure_drop_pa);
      frag.append(svgNode('circle', {cx, cy, r: 4.2, fill: item.converged === true ? ser.color : 'var(--field, #0b121e)',
        stroke: ser.color, 'stroke-width': 1.7}));
      pointRecords.push({cx, cy, color: ser.color, item, seriesName: ser.name});
    }
  }

  const ring = svgNode('circle', {r: 6.5, fill: 'none', stroke: 'var(--ink, #eef5fc)', 'stroke-width': 1.5, visibility: 'hidden', 'pointer-events': 'none'});
  frag.append(ring);
  svg.replaceChildren(frag);

  const hide = () => {
    ring.setAttribute('visibility', 'hidden');
    if (tip) tip.hidden = true;
  };
  svg.onpointerleave = hide;
  svg.onpointermove = (event) => {
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const local = new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
    let best = null, bestDist = 28;
    for (const rec of pointRecords) {
      const d = Math.hypot(rec.cx - local.x, rec.cy - local.y);
      if (d < bestDist) { bestDist = d; best = rec; }
    }
    if (!best) { hide(); return; }
    ring.setAttribute('cx', best.cx);
    ring.setAttribute('cy', best.cy);
    ring.setAttribute('visibility', 'visible');
    if (!tip) return;
    const {item} = best;
    const head = document.createElement('strong');
    head.textContent = best.seriesName + ' · ' + (item.label || item.id);
    const row1 = document.createElement('span');
    const swatch = document.createElement('i');
    swatch.style.background = best.color;
    const reText = Number.isFinite(item.re) ? ` · Re ${Math.round(item.re)}` : '';
    row1.append(swatch, `Q = ${formatDisplayNumber(item.flow_ml_min)} mL/min · ΔP = ${formatDisplayNumber(item.pressure_drop_pa)} Pa${reText}`);
    tip.replaceChildren(head, row1);
    tip.hidden = false;
    const box = svg.parentElement.getBoundingClientRect();
    const left = event.clientX - box.left + 14;
    const top = event.clientY - box.top + 14;
    tip.style.left = Math.min(left, box.width - tip.offsetWidth - 4) + 'px';
    tip.style.top = (top + tip.offsetHeight > box.height ? top - tip.offsetHeight - 22 : top) + 'px';
  };
  return true;
}
