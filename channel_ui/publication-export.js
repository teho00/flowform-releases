import {withActivity} from '/activity.js';
import {shortRunId} from '/ui-format.js';
const SVG = 'http://www.w3.org/2000/svg';
const CM_PER_INCH = 2.54;
const DPI = 600;
const PALETTE = ['#174e86', '#ad3b18', '#007660', '#673a83', '#565b06', '#ac3065'];
const DASHES = ['', '5 2', '1.3 2', '5 2 1 2', '8 3', '3 2 1 2'];
const menus = new WeakMap();

function element(name, attrs, content) {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (content !== undefined) node.textContent = content;
  return node;
}

// Every saved picture, video and chart: FlowForm_<6-character run id>_<subject>_<YYMMDD-HHMM>.<ext>.
// The project name stands in only when there is no run (CAD). id may be a list (a comparison of
// runs); subject may be a list (field, section, options) and its empty parts are left out.
export function publicationName(project, subject, id, extension, now = new Date()) {
  const clean = value => [...String(value || '').replace(/[<>:"/\\|?*\x00-\x1f_]/g, ' ').trim().replace(/\s+/g, '-')]
    .slice(0, 30).join('').replace(/^[.\-]+|[.\-]+$/g, '');
  const pad = value => String(value).padStart(2, '0');
  const stamp = pad(now.getFullYear() % 100) + pad(now.getMonth() + 1) + pad(now.getDate())
    + '-' + pad(now.getHours()) + pad(now.getMinutes());
  const run = [id].flat().filter(Boolean).map(shortRunId).join('-');
  return ['FlowForm', run || clean(project), ...[subject].flat().map(clean), stamp].filter(Boolean).join('_') + '.' + extension;
}

export function clearPublicationDownload(link) {
  if (link.href.startsWith('blob:')) URL.revokeObjectURL(link.href);
  link.removeAttribute('href');
  link.hidden = true;
}

export function downloadPublication(blob, filename, link) {
  clearPublicationDownload(link);
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.hidden = false;
  // A direct link remains available if the browser limits automatic downloads.
  link.click();
}

export function originCsv(spec) {
  const series = spec.panels.flatMap(panel => panel.series.map(trace => ({panel, trace})));
  const csv = row => row.map(value => {
    const text = value == null ? '' : String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  }).join(',');
  const names = series.flatMap(({panel, trace}) => [spec.xLabel, trace.name || panel.yLabel]);
  const units = series.flatMap(({panel}) => [spec.xUnit, panel.yUnit]);
  const rows = [csv(names), csv(units)];
  const count = Math.max(0, ...series.map(({trace}) => trace.points.length));
  for (let i = 0; i < count; i++) {
    rows.push(csv(series.flatMap(({trace}) => (trace.points[i] || []).length
      ? trace.points[i].map(value => Number.isFinite(value) ? value : '') : ['', ''])));
  }
  return '\ufeff' + rows.join('\r\n') + '\r\n';
}

function shortNumber(value) {
  return Math.abs(value) < 0.001 && value !== 0
    ? value.toExponential(2).replace(/\.?0+e/, 'e')
    : String(Number(value.toPrecision(3)));
}

function linearAxis(values, requested, integer) {
  let low = Infinity, high = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  if (requested) [low, high] = requested;
  else if (high > low) {
    const pad = (high - low) * 0.04;
    low -= pad;
    high += pad;
  }
  if (!Number.isFinite(low) || !Number.isFinite(high)) [low, high] = [0, 1];
  if (!(high > low)) {
    const pad = integer ? 1 : Math.abs(low) * 0.05 || 1;
    low -= pad;
    high += pad;
  }
  const raw = (high - low) / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(integer ? 1 : 0, power * ([1, 2, 2.5, 5, 10].find(factor => factor * power >= raw) ?? 10));
  const first = Math.ceil(low / step - 1e-9);
  const last = Math.floor(high / step + 1e-9);
  const major = [], minor = [];
  for (let i = first; i <= last; i++) major.push(i * step);
  const sub = integer && step < 5 ? step : step / 5;
  for (let i = Math.ceil(low / sub); i <= Math.floor(high / sub); i++) {
    const tick = i * sub;
    if (Math.abs(tick / step - Math.round(tick / step)) > 1e-7) minor.push(tick);
  }
  if (!major.length) major.push(low, high);
  return {low, high, major, minor, project: value => value};
}

function logAxis(values, limits) {
  let min = Infinity, max = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    min = Math.min(min, Math.max(1e-16, value));
    max = Math.max(max, value);
  }
  const project = value => Math.log10(Math.max(1e-16, value));
  const low = limits?.[0] ?? Math.floor(project(min));
  const high = Math.max(low + 1, limits?.[1] ?? Math.ceil(project(max)));
  const major = [], minor = [];
  const step = Math.ceil((high - low) / 5);
  for (let e = low; e <= high; e++) {
    if ((e - low) % step === 0 || e === high) major.push(10 ** e);
    for (const multiplier of [2, 5]) if (e < high) minor.push(multiplier * 10 ** e);
  }
  return {low, high, major, minor, project};
}

function bounds(data, map) {
  return data.flatMap(trace => trace.points.map(map));
}

function marker(x, y, color, series) {
  const r = 1.9;
  switch (series % 3) {
    case 1: return element('rect', {x: x-r, y: y-r, width: 2*r, height: 2*r, fill: color});
    case 2: return element('path', {d: 'M' + x + ' ' + (y-r-0.4) + ' L' + (x+r) + ' ' + (y+r) + ' H' + (x-r) + ' Z', fill: color});
    default: return element('circle', {cx: x, cy: y, r, fill: color});
  }
}

function drawPanel(root, panel, spec, rect, xAxis, index, last) {
  const {left, right, top, bottom} = rect;
  const values = bounds(panel.series, point => point[1]);
  const ya = panel.log ? logAxis(values, panel.yDomain) : linearAxis(values, panel.yDomain, false);
  const project = (axis, a, b) => v => a + (b - a) * (axis.project(v) - axis.low) / (axis.high - axis.low);
  const x = project(xAxis, left, right), y = project(ya, bottom, top);
  const line = (x1, y1, x2, y2, attrs = {}) => element('line', {x1, y1, x2, y2, stroke: '#111', 'stroke-width': 0.65, ...attrs});
  const label = (x, y, text, attrs = {}) => element('text', {x, y, ...attrs}, text);
  const axisTitle = (title, unit) => unit ? title + ' (' + unit + ')' : title;
  root.append(element('rect', {x: left, y: top, width: right - left, height: bottom - top, fill: 'none', stroke: '#111', 'stroke-width': 0.8}));
  for (const v of [...xAxis.minor, ...xAxis.major]) {
    const a = x(v), major = xAxis.major.includes(v), length = major ? 4 : 2;
    root.append(line(a, bottom, a, bottom - length), line(a, top, a, top + length));
    if (major && last) root.append(label(a, bottom + 12, shortNumber(v), {'text-anchor': 'middle'}));
  }
  for (const v of [...ya.minor, ...ya.major]) {
    const a = y(v), major = ya.major.includes(v), length = major ? 4 : 2;
    root.append(line(left, a, left + length, a), line(right, a, right - length, a));
    if (major) root.append(label(left - 5, a + 2.8, shortNumber(v), {'text-anchor': 'end'}));
  }
  if (last) root.append(label((left + right) / 2, bottom + 27, axisTitle(spec.xLabel, spec.xUnit),
    {'text-anchor': 'middle', 'font-size': 10}));
  root.append(label(11, (top + bottom) / 2, axisTitle(panel.yLabel, panel.yUnit),
    {'text-anchor': 'middle', 'font-size': 10, transform: 'rotate(-90 11 ' + (top + bottom) / 2 + ')'}));

  const clip = element('clipPath', {id: 'plot-' + index});
  clip.append(element('rect', {x: left, y: top, width: right - left, height: bottom - top}));
  const plot = element('g', {'clip-path': 'url(#plot-' + index + ')'});
  root.append(clip, plot);
  const occupancy = [];
  panel.series.forEach((trace, i) => {
    const color = PALETTE[i % PALETTE.length], dash = DASHES[i % DASHES.length];
    let d = '', connected = false;
    const finite = [];
    for (const [a, b] of trace.points) {
      if (!Number.isFinite(a) || !Number.isFinite(b)) { connected = false; continue; }
      const xx = x(a), yy = y(b);
      finite.push([xx, yy]);
      occupancy.push([xx, yy]);
      if (connected && trace.step === 'before') d += 'V' + yy.toFixed(3) + 'H' + xx.toFixed(3);
      else d += (connected ? 'L' : 'M') + xx.toFixed(3) + ' ' + yy.toFixed(3);
      connected = true;
    }
    if (!trace.scatter) plot.append(element('path', {d, fill: 'none', stroke: color,
      'stroke-width': 1.5, 'stroke-dasharray': dash, 'stroke-linejoin': 'round', 'stroke-linecap': 'round'}));
    if (trace.scatter || finite.length === 1) {
      for (const [cx, cy] of finite) plot.append(marker(cx, cy, color, i));
    }
  });
  if (panel.series.length < 2) return;
  const labels = panel.series.map(trace => [...trace.name].length > 23 ? [...trace.name].slice(0, 22).join('') + '…' : trace.name);
  const measure = document.createElement('canvas').getContext('2d');
  measure.font = '8px Arial';
  const w = Math.max(...labels.map(name => measure.measureText(name).width)) + 22;
  const h = labels.length * 10;
  const positions = [[left + 8, top + 11], [right - w - 6, top + 11],
    [left + 8, bottom - h + 2], [right - w - 6, bottom - h + 2]];
  const score = ([a, b]) => occupancy.reduce((n, [px, py]) => n + (px >= a && px <= a + w && py >= b - 8 && py <= b + h), 0);
  const [lx, ly] = positions.reduce((best, point) => score(point) < score(best) ? point : best);
  labels.forEach((name, i) => {
    const yy = ly + i * 10;
    const color = PALETTE[i % PALETTE.length];
    const sample = panel.series[i].scatter ? marker(lx + 7, yy - 2.5, color, i)
      : line(lx, yy - 2.5, lx + 14, yy - 2.5, {
        stroke: color, 'stroke-width': 1.5, 'stroke-dasharray': DASHES[i % DASHES.length],
      });
    root.append(sample, label(lx + 18, yy, name, {'font-size': 8, stroke: '#fff', 'stroke-width': 2, 'paint-order': 'stroke'}));
  });
}

export function publicationSvg(spec, widthCm) {
  const heightCm = widthCm * 0.75;
  const width = widthCm * 72 / CM_PER_INCH, height = heightCm * 72 / CM_PER_INCH;
  const root = element('svg', {width: widthCm + 'cm', height: heightCm + 'cm',
    viewBox: '0 0 ' + width + ' ' + height, 'font-family': 'Arial, sans-serif', 'font-size': 8, fill: '#111'});
  root.append(element('title', {}, spec.name), element('rect', {width, height, fill: '#fff'}));
  const xAxis = linearAxis(bounds(spec.panels.flatMap(panel => panel.series), point => point[0]), spec.xDomain, spec.integerX);
  const top = 12, bottom = height - 34, gap = 10;
  const panelHeight = (bottom - top - gap * (spec.panels.length - 1)) / spec.panels.length;
  spec.panels.forEach((panel, i) => {
    const y = top + i * (panelHeight + gap);
    drawPanel(root, panel, spec, {left: 49, right: width - 17, top: y, bottom: y + panelHeight},
      xAxis, i, i === spec.panels.length - 1);
  });
  return new XMLSerializer().serializeToString(root);
}

function pngAt600Dpi(blob, widthCm) {
  return withActivity('600 dpi PNG를 만드는 중', () => pngAt600DpiImage(blob, widthCm), {delay: 200});
}

async function pngAt600DpiImage(blob, widthCm) {
  const widthPx = Math.round(widthCm * DPI / CM_PER_INCH);
  const heightPx = Math.round(widthCm * 0.75 * DPI / CM_PER_INCH);
  const url = URL.createObjectURL(blob);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = widthPx;
    canvas.height = heightPx;
    canvas.getContext('2d').drawImage(image, 0, 0, widthPx, heightPx);
    const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!png) throw new Error('PNG를 저장할 수 없습니다.');
    const bytes = new Uint8Array(await png.arrayBuffer());
    const phys = new Uint8Array(21);
    const header = new DataView(phys.buffer);
    header.setUint32(0, 9);
    phys.set([112, 72, 89, 115], 4); // pHYs
    header.setUint32(8, Math.round(DPI / 0.0254));
    header.setUint32(12, Math.round(DPI / 0.0254));
    phys[16] = 1;
    let crc = 0xffffffff;
    for (const byte of phys.subarray(4, 17)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    header.setUint32(17, crc ^ 0xffffffff);
    // IHDR is first; replace a browser-supplied pHYs if there is one.
    const parts = [bytes.subarray(0, 33), phys];
    const input = new DataView(bytes.buffer);
    for (let offset = 33; offset + 12 <= bytes.length;) {
      const next = offset + 12 + input.getUint32(offset);
      if (input.getUint32(offset + 4) !== 0x70485973) parts.push(bytes.subarray(offset, next));
      offset = next;
    }
    return new Blob(parts, {type: 'image/png'});
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function setChartPublication(host, spec, {parent = host.parentElement} = {}) {
  let menu = menus.get(host);
  if (!menu && !spec) return;
  if (!menu) {
    const details = document.createElement('details');
    details.className = 'chart-publication';
    const summary = document.createElement('summary');
    summary.textContent = 'Export (내보내기)';
    const form = document.createElement('div');
    const size = document.createElement('select');
    size.setAttribute('aria-label', '논문 그래프 너비');
    size.append(new Option('Single column · 8.5 cm', '8.5'), new Option('Double column · 17.5 cm', '17.5'));
    const message = document.createElement('span');
    message.setAttribute('role', 'status');
    const save = document.createElement('a');
    save.className = 'publication-download';
    save.textContent = 'Save File (파일 저장)';
    save.hidden = true;
    form.append(size, message, save);
    for (const [title, format] of [['SVG', 'svg'], ['PNG', 'png'], ['CSV (Origin)', 'csv']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = title;
      button.onclick = async () => {
        const data = menu.spec;
        if (!data) return;
        button.disabled = true;
        message.textContent = '';
        clearPublicationDownload(save);
        try {
          const width = Number(size.value);
          const drawing = format === 'csv' ? new Blob([originCsv(data)], {type: 'text/csv;charset=utf-8'})
            : new Blob([publicationSvg(data, width)], {type: 'image/svg+xml;charset=utf-8'});
          const file = format === 'png' ? await pngAt600Dpi(drawing, width) : drawing;
          downloadPublication(file, publicationName(data.project, data.name, data.id, format), save);
          message.textContent = format.toUpperCase() + ' 준비 완료';
        } catch (error) {
          message.textContent = '파일을 만들지 못했습니다. ' + error.message;
        } finally {
          button.disabled = false;
        }
      };
      form.insertBefore(button, message);
    }
    details.append(summary, form);
    if (parent === host.parentElement) host.before(details);
    else parent.append(details);
    menu = {details, save, spec: null};
    menus.set(host, menu);
  }
  if (menu.spec?.id !== spec?.id) clearPublicationDownload(menu.save);
  menu.spec = spec;
  menu.details.hidden = !spec?.panels.some(panel => panel.series.some(trace => trace.points.some(([, v]) => Number.isFinite(v))));
}
