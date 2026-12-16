import {captureLength, formatDisplayNumber, niceStep} from '/ui-format.js';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function paintPublicationColorbars(context, legends, sceneWidth, height, top) {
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

export function paintCaptureInlet(context, x, y, angle, publication) {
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

export function paintCaptureLabels(context, width, bottom, details, lines, view, captureName, {publication = false, showHeader = true} = {}) {
  const margin = 14;
  const contentWidth = width - 2 * margin;
  context.textAlign = 'left';
  context.textBaseline = 'middle';
  context.fillStyle = publication ? '#111' : '#eef5fc';
  context.font = '600 16px system-ui, sans-serif';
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
