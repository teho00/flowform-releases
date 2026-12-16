const DISPLAY = new Intl.NumberFormat('ko-KR', {maximumSignificantDigits: 3});
const COUNTS = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 0});

export const SNAP_INCREMENT_PX = 8;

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

export function shortRunId(id) {
  return typeof id === 'string' && id.length > 6 ? id.slice(0, 6) : String(id ?? '');
}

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
    if (event.key === 'Enter') { event.preventDefault(); commitValue(input.valueAsNumber); input.blur(); }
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

// Smallest 1-2-5 step (…, 0.5, 1, 2, 5, 10, …) at or above `target`.
export function niceStep(target) {
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const candidates = [1, 2, 5, 10];
  return magnitude * candidates.find((factor) => target <= factor * magnitude * (1 + 1e-9));
}

export function gridSpacing(scale) {
  return niceStep(scale / 9);
}

// Drawing and dragging land on round values: the step is about
// SNAP_INCREMENT_PX on screen, so zooming in gives finer increments.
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
