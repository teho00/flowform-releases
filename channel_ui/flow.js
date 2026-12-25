import '/activity.js';
import {captureLength, createViewport, formatArea, formatCount, formatDisplayNumber, formatFlowRate, formatVolume, niceStep, parseBinaryPayload, sectionEntry, shortRunId} from '/cad-view.js';
import {contourModel, createContourPanel, pairedContours} from '/contour-view.js';
import {encodeWebm, sweepPlan, webmAvailable} from '/contour-webm.js';
import {createTimeHistory} from '/time-history.js';
import {publicationName, setChartPublication} from '/publication-export.js';
import {estimateCells, estimateRun, formatClock, overheadKey, formatDuration as formatPhysicalTime, PEAK_SPEED_FACTOR, rectangleSides, solverProcesses} from '/run-estimate.js';
import {CUSTOM_FLUID, FLUIDS as fluidModels, MACH_INCOMPRESSIBLE_LIMIT, actualFlowRate, fluidProperties, gasThermalFactor, isGasFluid, isHumidifiedFluid, isPemfcFluid, pemfcStoichiometry} from '/fluid-properties.js';
import {buildComparisonCsv, compareChange, compareNotes, convergenceCell} from '/flow-compare.js';
import {niceTicks, PATH_BAND_NAMES, pathLineColor, renderDpQChart, renderPathPressureChart, svgNode} from '/flow-charts.js';

const byId = (id) => document.getElementById(id);
const stages = [...document.querySelectorAll('#flow-stages li')];
const ports = {inlet: byId('inlet-face'), outlet: byId('outlet-face')};
const portColors = {inlet: [.44, .73, 1, 1], outlet: [1, .71, .42, 1], gdl: [.77, .61, 1, 1], slip: [.37, .92, .83, 1], freestream: [.29, .87, .50, 1], movingGround: [.98, .80, .08, 1]};  // flow.css .port-color
const gridColors = {inlet: portColors.inlet, outlet: portColors.outlet, walls: [.63, .72, .81, 1], body: [.82, .86, .92, 1], slip: portColors.slip, freestream: portColors.freestream, movingGround: portColors.movingGround, section: [.34, .8, .69, 1]};
let slipRefs = new Set();
let freestreamRefs = new Set();
let movingGroundRefs = new Set();
let refineRefs = new Set();  // Walls meshed one level finer; not a boundary role.
let wallFaces = new Map();  // Every face of the fluid domain by ref, curved ones included.
const refineColor = [1, .42, .62, 1];  // flow.css .port-color.refine
const specialRoleLabels = {slip: '미끄럼 외벽', freestream: '자유류', movingGround: '움직이는 바닥'};
const specialRoleSet = (role) => role === 'slip' ? slipRefs : role === 'freestream' ? freestreamRefs : role === 'movingGround' ? movingGroundRefs : null;
let interiorBounds = null;
const boxCoordIds = ['box-xmin', 'box-ymin', 'box-zmin', 'box-xmax', 'box-ymax', 'box-zmax'];
const sectionAxes = ['x', 'y', 'z'];
const sectionViews = {x: 'right', y: 'front', z: 'top'};
const roleLabels = {inlet: '입구', outlet: '출구'};
const faceHelp = '목록에서도 면을 고를 수 있습니다. 가운데 버튼 또는 Shift + 우클릭 드래그로 회전, 우클릭 드래그로 이동, 휠로 확대합니다.';
const states = {
  queued: ['대기', ''], running: ['실행 중', 'active'],
  complete: ['완료', 'success'], failed: ['실패', 'error'], stopped:['중지','warning'],
};
const logForStage = {
  prepare: 'log.prepare', mesh: 'log.gmsh', convert: 'log.gmshToFoam',
  checkMesh: 'log.checkMesh', foamRun: 'log.foamRun', postprocess: 'log.postprocess',
  // GDL porous layer steps (app.GDL_STEPS); shown under the convert stage.
  gdlZone: 'log.topoSet', gdlPatch: 'log.createPatch', gdlMesh: 'log.blockMesh',
  gdlMerge: 'log.mergeMeshes', gdlCouple: 'log.createNonConformalCouples',
  fields: 'log.fieldFunctions',
  background: 'log.blockMeshBackground', features: 'log.surfaceFeatures', snappy: 'log.snappyHexMesh',
  mergeWalls: 'log.mergeWalls',
  // MPI runs (app.FLOW_LOGS): shown under the solver and post-processing stages.
  decompose: 'log.decomposePar', reconstruct: 'log.reconstructPar',
};
const stageShownAs = (stage) => stage?.startsWith('gdl') ? 'convert'
  : ['fields', 'reconstruct'].includes(stage) ? 'postprocess' : stage === 'decompose' ? 'foamRun'
  : ['background', 'features', 'snappy', 'mergeWalls'].includes(stage) ? 'mesh' : stage;
const runPath = '/api/flow/runs';
const projectKey = 'openfoam-cad-project-v1';
// Last inlet/outlet picks, so a CAD dimension edit does not reset them.
// The server re-finds them on the rebuilt volume (flow_setup.match_ports).
const portsKey = 'flowform-flow-ports-v1';
let chosen = new URL(location.href).searchParams.get('run');
let shownRun;
let pollId;
let pendingMeshPreview;
let uiStateTimer = null;

function reportUiState() {
  clearTimeout(uiStateTimer);
  uiStateTimer = setTimeout(() => {
    const pos = byId('contour-position');
    const maxVal = Number(pos?.max || 1000);
    const body = {
      step: document.body.dataset.step || 'setup',
      run_id: chosen || null,
      contour_field: byId('contour-field')?.value || null,
      contour_axis: byId('contour-axis')?.value ?? '',
      contour_fraction: pos && maxVal > 0 ? Math.min(1, Math.max(0, Number(pos.value) / maxVal)) : null,
      contour_vectors: Boolean(byId('contour-vectors')?.checked),
      contour_smooth: Boolean(byId('contour-smooth')?.checked),
      mesh_section: byId('mesh-section')?.value ?? '',
    };
    fetch('/api/flow/ui-state', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    }).catch(() => {});
  }, 150);
}
let pendingFinishPreview;
let pendingTransient;  // Steady run being finished to continue as a transient run.
const adviceDismissed = new Set();
let requestingFinish;
const inletUnits = {
  speed: {'m/s': 1, 'km/h': 1 / 3.6, 'cm/s': 0.01, 'mm/s': 0.001},
  flow: {'mL/min': 1, 'L/min': 1000, 'mL/s': 60, 'm³/s': 6e7},
};
const inletUnitLabel = (unit) => unit === 'mL/min' ? 'mL/min (ccm)' : unit;
let refreshVersion = 0;
let domainVersion = 0;
let submitting = false;
let viewport;
let documentState;
let planarFaces = new Map();
let environment;
let logKey = '';
let logVersion = 0;
let historyKey = '';
let resultKey = '';
let activePort = 'inlet';
let meshViewport;
let meshRunId;
let meshBounds;
let previewAbort;
let previewTimer;
let meshSliceBusy = false;
let meshSliceQueued = false;
const meshSliceCache = new Map();
let meshPreloadAbort = null;
let lastMeshWireframe = null;
const MESH_SLICE_MODE_KEY = 'flowform-slice-mode-v1';
const MESH_PRELOAD_STEPS = 200;

function readMeshSliceMode() {
  try {
    const mode = localStorage.getItem(MESH_SLICE_MODE_KEY);
    return mode === 'fast' || mode === 'preload' ? mode : 'standard';
  } catch {
    return 'standard';
  }
}

function writeMeshSliceMode(mode) {
  try { localStorage.setItem(MESH_SLICE_MODE_KEY, mode); } catch {}
  window.dispatchEvent(new CustomEvent('flowform:slice-mode', {detail: mode}));
}
let solveSource;
const meshSurfaceCache = new Map();
const orthogonalityFormat = new Intl.NumberFormat('ko-KR', {maximumSignificantDigits: 6});

// y⁺ bands for SST walls with Spalding's law (cfd_case.write_case); the server's
// aerodynamics yplus_warning uses the same > 300 limit.
// Blockage limit (%), same as cfd_case.BLOCKAGE_LIMIT_PERCENT (CFD guideline 3 %, user decision 2026-12-02).
const BLOCKAGE_LIMIT = 3;

function yPlusBand(yPlus) {
  return yPlus <= 2 ? '점성저층까지 해상 · 가장 정확'
    : yPlus < 30 ? '완충층 · Spalding 벽함수로 근사'
    : yPlus <= 300 ? '벽함수 범위 · 압력강하 근사 가능'
    : '너무 큼 · 메쉬 길이를 줄이세요';
}

function format(value, unit = '') {
  // Degrees sit on the number (40.2°); other units after a space.
  return Number.isFinite(value) ? formatDisplayNumber(value) + (unit === '°' ? unit : unit ? ' ' + unit : '') : '—';
}

function formatOrthogonality(value) {
  const display = format(value);
  if (value >= 1 || display !== '1') return display;
  const precise = orthogonalityFormat.format(value);
  return precise === '1' ? '< 1' : precise;
}

function notice(id, message) {
  const node = byId(id);
  if (node.textContent !== message) node.textContent = message;
  node.hidden = !message;
}

function badge(node, label, tone = '') {
  if (node.textContent !== label) node.textContent = label;
  node.dataset.tone = tone;
}

// A large figure with an optional small line under it.
function readoutCard([term, value, detail]) {
  const item = description(term, value);
  if (detail) {
    const small = document.createElement('dd');
    small.className = 'result-detail';
    small.textContent = detail;
    item.append(small);
  }
  return item;
}

function description(term, value) {
  const wrapper = document.createElement('div');
  const name = document.createElement('dt');
  const data = document.createElement('dd');
  name.textContent = term;
  data.textContent = value;
  wrapper.append(name, data);
  return wrapper;
}

// Reads for the shown run end when another run is opened: a browser keeps only six requests going, and
// six slow ones for the run just left would hold back everything of the new one.
let runReads = new AbortController();

async function request(path, body, signal) {
  if (body === undefined && !signal && chosen && path.startsWith(runPath + '/' + chosen + '/')) signal = runReads.signal;
  const options = body === undefined ? {} : {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  };
  const response = await fetch(path, {cache: 'no-store', signal, ...options});
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) throw new Error(data?.error || '서버 요청에 실패했습니다 (' + response.status + ').');
  return data;
}

let cadVolume=0;
// Hex cross-section divisions for the selected rectangular inlet, or null.
function sweepDivisions() {
  const face=planarFaces.get(ports.inlet.value);
  const size=byId('mesh-size').valueAsNumber;
  if(!byId('mesh-method').value.startsWith('hex-') || !face?.rectangle_mm || !(size>0) || !(cadVolume>0)) return null;
  const [w,h]=face.rectangle_mm;
  const nw=byId('width-cells').valueAsNumber || Math.max(2,Math.ceil(Number((w/size).toFixed(8))));
  const nh=byId('height-cells').valueAsNumber || Math.max(2,Math.ceil(Number((h/size).toFixed(8))));
  const length=Math.ceil(cadVolume/face.area_mm2/size);
  return {w, h, nw, nh, cells: nw*nh*length};
}
// Wall-layer thickness, the same rule as flow_setup.first_layer_mm.
const LAYER_EXPANSION = 1.2, LAYER_FINAL_RELATIVE = 0.3;
function layerSizes(layers, totalMm, sizeMm) {
  if (!(layers > 0) || !(sizeMm > 0)) return null;
  const sum = (LAYER_EXPANSION ** layers - 1) / (LAYER_EXPANSION - 1);
  const first = totalMm > 0 ? totalMm / sum : LAYER_FINAL_RELATIVE * sizeMm / LAYER_EXPANSION ** (layers - 1);
  return {first, total: first * sum};
}
function snappyLayers() {
  if (byId('mesh-method').value !== 'snappy-hex') return null;
  return layerSizes(byId('boundary-layers').valueAsNumber, byId('layer-thickness').valueAsNumber, byId('mesh-size').valueAsNumber);
}
function updateLayerNote() {
  const sizes = snappyLayers();
  const total = byId('layer-thickness').valueAsNumber;
  const face = planarFaces.get(ports.inlet.value);
  const short = rectangleSides(face)?.[1];
  const note = byId('layer-note');
  note.dataset.tone = sizes && short > 0 && sizes.total > 0.3 * short ? 'warning' : '';
  note.textContent = !sizes ? (byId('boundary-layers').valueAsNumber === 0 ? '경계층을 넣지 않습니다.' : '')
    : (total > 0 ? '지정 두께' : '자동(마지막 층 = 셀의 0.3)') + ' · 첫 층 ' + format(sizes.first, 'mm') + ' · 전체 '
      + format(sizes.total, 'mm') + ' · 층마다 ' + LAYER_EXPANSION + '배'
      + (note.dataset.tone ? ' · 입구 짧은 변(' + format(short, 'mm') + ')의 30 %를 넘어 모서리에서 층이 빠지기 쉽습니다.' : '');
}
function refinementBoxRequest() {
  if (byId('mesh-method').value !== 'snappy-hex' || !byId('refinement-box-enabled').checked) return null;
  const nums = boxCoordIds.map(id => byId(id).valueAsNumber);
  if (nums.some(v => !Number.isFinite(v))) return null;
  const min_mm = nums.slice(0, 3), max_mm = nums.slice(3, 6);
  if (min_mm.some((v, i) => v >= max_mm[i])) return null;
  return {min_mm, max_mm, level: Number(byId('refinement-box-level').value) || 1};
}

function updateRefinementBoxUi() {
  const snappy = byId('mesh-method').value === 'snappy-hex';
  const enabled = snappy && byId('refinement-box-enabled').checked;
  byId('refinement-box-wrap').hidden = !snappy;
  byId('refinement-box-fields').hidden = !enabled;
  for (const id of ['refinement-box-level', ...boxCoordIds]) byId(id).disabled = !enabled;
  const box = refinementBoxRequest();
  viewport?.setRefinementBox(enabled ? box : null);
  const note = byId('refinement-box-note');
  if (!note) return;
  if (!enabled) {
    note.textContent = '';
    return;
  }
  if (!box) {
    note.textContent = '각 축의 최대 좌표가 최소 좌표보다 커야 합니다.';
    return;
  }
  const size = byId('mesh-size').valueAsNumber;
  const boxSize = size > 0 ? format(size / (2 ** box.level), 'mm') : `1/${2 ** box.level}`;
  const base = size > 0 ? format(size, 'mm') : '배경';
  note.textContent = `배경 ${base} → 박스 내부 ${boxSize} · 크기 ${format(box.max_mm[0] - box.min_mm[0])} × ${format(box.max_mm[1] - box.min_mm[1])} × ${format(box.max_mm[2] - box.min_mm[2])} mm`;
}

function autoFitRefinementBox(silent = false) {
  if (!domainBounds) return;
  const [dxmin, dymin, dzmin, dxmax, dymax, dzmax] = domainBounds;
  const dLo = [dxmin, dymin, dzmin], dHi = [dxmax, dymax, dzmax];
  let lo, hi;
  if (Array.isArray(interiorBounds) && interiorBounds.length === 6) {
    const iLo = interiorBounds.slice(0, 3), iHi = interiorBounds.slice(3, 6);
    const spans = [0, 1, 2].map(i => Math.max(iHi[i] - iLo[i], 1));
    let mainAxis = 0, dir = 1;
    const inFace = planarFaces.get(ports.inlet.value);
    const outFace = planarFaces.get(ports.outlet.value);
    if (inFace?.center_mm && outFace?.center_mm) {
      const delta = [0, 1, 2].map(i => outFace.center_mm[i] - inFace.center_mm[i]);
      mainAxis = [0, 1, 2].reduce((best, i) => Math.abs(delta[i]) > Math.abs(delta[best]) ? i : best, 0);
      dir = delta[mainAxis] >= 0 ? 1 : -1;
    }
    const tol = Math.max(1e-2, Math.max(...[0, 1, 2].map(i => dHi[i] - dLo[i])) * 1e-3);
    lo = [0, 1, 2].map(i => {
      const pad = i === mainAxis ? (dir > 0 ? 0.4 * spans[i] : 1.8 * spans[i]) : 0.4 * spans[i];
      if (i === 2 && iLo[2] <= dzmin + tol) return dzmin;
      return Math.max(dLo[i], iLo[i] - pad);
    });
    hi = [0, 1, 2].map(i => {
      const pad = i === mainAxis ? (dir > 0 ? 1.8 * spans[i] : 0.4 * spans[i]) : 0.4 * spans[i];
      return Math.min(dHi[i], iHi[i] + pad);
    });
  } else {
    lo = [0, 1, 2].map(i => dLo[i] + 0.25 * (dHi[i] - dLo[i]));
    hi = [0, 1, 2].map(i => dHi[i] - 0.25 * (dHi[i] - dLo[i]));
  }
  const round2 = v => String(Math.round(v * 100) / 100);
  [...lo, ...hi].forEach((v, idx) => { byId(boxCoordIds[idx]).value = round2(v); });
  if (!silent) {
    byId('pick-status').textContent = interiorBounds
      ? '내부 물체와 출구 방향 후류 영역에 맞춰 세분화 박스를 배치했습니다.'
      : '내부 물체가 감지되지 않아 유체 체적 중앙에 기본 박스를 배치했습니다.';
  }
  updateRefinementBoxUi();
}

// PEMFC channel mesh standard, the same rule as flow_setup.channel_mesh_standard.
const CHANNEL_CELLS_ACROSS = 10, CHANNEL_SIZE_TOLERANCE = 1.06;
let cadChannel = null;  // Smaller of channel width and depth of the CAD serpentine channel (mm).
function channelPreset() {
  const channel = byId('preset-channel').valueAsNumber;
  return channel > 0 ? Number((channel / CHANNEL_CELLS_ACROSS).toPrecision(3)) : null;
}
function fillPresetChannel() {
  if (cadChannel) byId('preset-channel').value = cadChannel;
  updateMeshPreset();
}
function updateMeshPreset() {
  byId('mesh-preset').hidden = outerRolesSet();  // Channels only; a wind tunnel has its own rules.
  const target = channelPreset();
  const note = byId('preset-note');
  byId('preset-apply').disabled = !target;
  note.dataset.tone = '';
  if (!target) {
    note.textContent = '채널 폭과 깊이 중 작은 값을 넣으면 검증한 유로 표준 메쉬를 적용할 수 있습니다.';
    return;
  }
  const size = byId('mesh-size').valueAsNumber;
  const differences = [
    byId('mesh-method').value !== 'snappy-hex' && '메쉬 방식',
    !(size <= channelPreset() * CHANNEL_SIZE_TOLERANCE) && '메쉬 길이',
    byId('boundary-layers').valueAsNumber !== 3 && '경계층 수',
    byId('layer-thickness').value !== '' && '경계층 두께',
    (byId('curvature-refinement').value !== '1' || byId('surface-refinement-target').value !== 'curved') && '표면 세분화',
    (byId('refinement-box-enabled').checked || refineRefs.size > 0) && '추가 세분화',
    byId('convection-scheme').value !== 'upwind' && '대류항',
  ].filter(Boolean);
  const rule = '배경 ' + format(target, 'mm') + '(채널당 ' + CHANNEL_CELLS_ACROSS + '셀) · 경계층 3층 · 곡면 1단계 · 1차 대류항';
  note.textContent = differences.length ? '유로 표준: ' + rule + '. 지금 다른 항목: ' + differences.join(', ')
    : (size < target / CHANNEL_SIZE_TOLERANCE ? '유로 표준보다 촘촘함(지금 ' + format(size, 'mm') + ') · 표준은 ' : '유로 표준 적용됨 · ') + rule + '. 정상 층류·GDL 없음에서 확인한 압력차의 메쉬 영향은 약 5 %입니다.';
}
byId('preset-apply').onclick = () => {
  const target = channelPreset();
  if (!target) return;
  byId('mesh-method').value = 'snappy-hex';
  byId('mesh-size').value = target;
  byId('boundary-layers').value = 3;
  byId('layer-thickness').value = '';
  byId('curvature-refinement').value = '1';
  byId('surface-refinement-target').value = 'curved';
  byId('refinement-box-enabled').checked = false;
  byId('convection-scheme').value = 'upwind';
  refineRefs.clear();
  syncPorts();
  updateConditionNotes('');
  rememberConditions();
};
for (const type of ['input', 'change']) byId('setup-fields').addEventListener(type, () => updateMeshPreset());

const outerRolesSet = () => slipRefs.size + freestreamRefs.size + movingGroundRefs.size > 0;
const bodyEdges = () => byId('mesh-method').value === 'snappy-hex' && outerRolesSet() && byId('body-edge-refinement').checked;

function updateRefinementNote() {
  byId('body-edges-wrap').hidden = byId('mesh-method').value !== 'snappy-hex' || !outerRolesSet();
  byId('refine-clear').disabled = !refineRefs.size;
  const spacing = byId('mesh-size').valueAsNumber, finest = 2 ** (Number(byId('curvature-refinement').value) + 1);
  byId('refine-summary').textContent = refineRefs.size
    ? '면 ' + refineRefs.size + '개 · 세분화 대상이면 ' + (spacing > 0 ? format(spacing / finest, 'mm') : '1/' + finest) + ' 셀, 아니면 배경의 1/2'
    : '고른 면 없음 · 경계층이 부족하거나 곡률이 큰 면만 골라 촘촘하게 할 수 있습니다.';
  const note = byId('surface-refinement-note');
  if (!note) return;
  const level = Number(byId('curvature-refinement').value) || 0;
  const target = byId('surface-refinement-target').value;
  const size = byId('mesh-size').valueAsNumber;
  const targetText = {curved: '곡면 벽', interior: '내부 물체 벽', all: '모든 일반 벽'}[target] || '곡면 벽';
  if (!level) {
    note.textContent = '표면 추가 세분화 없음 · 전체 공간이 배경 메쉬 길이로 채워집니다.';
    return;
  }
  const surface = size > 0 ? format(size / (2 ** level), 'mm') : `1/${2 ** level}`;
  const base = size > 0 ? format(size, 'mm') : '배경';
  note.textContent = `배경 ${base} → ${targetText} ${surface}` + ((slipRefs.size || freestreamRefs.size) ? ' (미끄럼·자유류 제외)' : '');
}
for (const id of ['boundary-layers', 'layer-thickness', 'mesh-size', 'curvature-refinement', 'surface-refinement-target']) {
  byId(id).addEventListener('input', () => {
    updateLayerNote();
    updateRefinementNote();
    updateConditionNotes('');
  });
  if (byId(id).tagName === 'SELECT') {
    byId(id).addEventListener('change', () => {
      updateLayerNote();
      updateRefinementNote();
      updateConditionNotes('');
    });
  }
}

function sweepEstimate() {
  const method = byId('mesh-method').value;
  const hex = method.startsWith('hex-');
  const snappy = method === 'snappy-hex';
  updateMeshPreset();
  byId('layers-field').hidden = !snappy;
  byId('layer-note').hidden = !snappy;
  byId('boundary-layers').disabled = !snappy;
  byId('layer-thickness').disabled = !snappy;
  byId('curvature-field').hidden = !snappy;
  byId('curvature-refinement').disabled = !snappy;
  byId('surface-refinement-target').disabled = !snappy;
  byId('refine-faces-wrap').hidden = byId('pick-refine').hidden = !snappy;
  if (!snappy && activePort === 'refine') setActivePort('inlet');
  byId('surface-refinement-note').hidden = !snappy;
  updateRefinementBoxUi();
  if (snappy) {
    updateLayerNote();
    updateRefinementNote();
  }
  const note = byId('mesh-method-note');
  note.dataset.tone = method === 'tetra-hxt' ? 'warning' : '';
  note.textContent = snappy
    ? '설계 비교의 표준 메쉬입니다. 배경 메쉬 길이로 공간을 채우고, 선택한 표면 세분화 대상만 잘게 나눈 뒤 일반 벽에 경계층을 넣습니다(OpenFOAM snappyHexMesh, WSL 필요). 외부 유동은 배경을 크게 두고 "내부 물체 벽" 세분화와 미끄럼 외벽을 함께 쓰면 효율적입니다.'
    : hex ? '일정한 직사각 단면이 직선·원호로만 이어진 유로를 입구에서 출구까지 쓸어 만든 구조 메쉬입니다. 직각으로 꺾이는 턴, 단면 변화, 분기에는 쓸 수 없고 경계층이 없습니다. 원호 턴 형상의 검산용으로 씁니다.'
      : '검산·미리보기용 사면체 메쉬입니다. 경계층이 없고, 같은 목표 길이에서 Hex Dominant보다 압력차가 크게 나옵니다(U자 유로 약 35 %). 설계 비교에는 Hex Dominant를 쓰세요.';
  byId('sweep-settings').hidden=!hex;
  if (!hex) return;
  const sweep=sweepDivisions();
  byId('sweep-estimate').textContent=sweep
    ? '입구 '+format(sweep.w)+' × '+format(sweep.h)+' mm · '+sweep.nw+' × '+sweep.nh+'셀 · 중심선 길이 기준 약 '+format(sweep.cells)+'셀'
    : '직사각 입구를 선택하면 단면 분할과 예상 셀 수가 표시됩니다.';
}
for(const id of ['mesh-method','mesh-size','width-cells','height-cells']) byId(id).addEventListener('input',sweepEstimate);
byId('mesh-method').addEventListener('change', syncPorts);
function refreshButtons() {
  sweepEstimate();
  const selected = Boolean(ports.inlet.value && ports.outlet.value) && ports.inlet.value !== ports.outlet.value;
  const setUp = Boolean(documentState) && planarFaces.size >= 2;
  const hasMesh = Boolean(environment?.mesh_ready);
  const hasSolver = Boolean(environment?.ready);
  byId('setup-fields').disabled = !setUp || submitting;
  byId('open-model').disabled = submitting;
  byId('mesh-button').disabled = submitting || !selected || !setUp || !hasMesh;
  byId('solve-button').disabled = submitting || !selected || !setUp || !hasMesh || !hasSolver;
  byId('mesh-button').classList.toggle('mesh-secondary', hasSolver);
  let text = '';
  if (environment) {
    if (!hasMesh) text = '메쉬를 생성하려면 Gmsh 실행 환경이 필요합니다.';
    else if (!hasSolver) text = '이 환경에서는 메쉬를 만들고 케이스 파일을 저장할 수 있습니다. 솔버 실행에는 OpenFOAM v14가 필요합니다.';
    else if (setUp && !selected) text = '입구와 출구를 서로 다른 면으로 지정하세요.';
  }
  byId('flow-availability').textContent = text;
  const savedGrid = canReuseMesh(shownRun);
  const solverReady = canRunSolver();
  byId('solve-mesh-button').disabled = submitting || !savedGrid || !solverReady;
  byId('continue-transient').disabled = byId('solve-mesh-button').disabled;
  byId('refine-three').disabled = submitting || !savedGrid || !solverReady;
  byId('mesh-solve-fields').disabled = submitting;
  byId('mesh-solve-cancel').disabled = submitting;
  byId('mesh-solve-submit').disabled = submitting || !solverReady;
  byId('mesh-solve-availability').textContent = !savedGrid
    ? shownRun?.files?.mesh ? '저장 메쉬의 생성 방식을 확인할 수 없습니다. 새 메쉬를 생성하세요.'
      : '메쉬가 저장되면 이 메쉬로 해석할 수 있습니다.'
    : !environment ? 'OpenFOAM 실행 환경 확인 중'
    : solverReady ? '선택한 메쉬와 입구·출구를 그대로 사용합니다.'
    : environment.solver_problems?.[0] || 'OpenFOAM Foundation v14가 준비되면 이 메쉬로 해석할 수 있습니다.';
}

function canRunSolver() {
  return Boolean(environment?.solver_ready ?? environment?.ready);
}

function canReuseMesh(run) {
  return run?.mesh_reusable === true;
}

// CPU is the default (2026-11-30, P2): with the current solver settings the GPU pressure
// module was 1.6-2.9 times slower than one CPU core and cannot run in parallel, while
// CPU runs from flow_setup.PARALLEL_MIN_CELLS use every physical core (README "GPU와 병렬").
const BACKEND_DEFAULT_VERSION = 2;

function defaultComputeBackend() {
  return 'cpu';
}

function showEnvironment(value) {
  const previousBackend = environment && byId('compute-backend').value;
  environment = value;
  for (const prefix of ['', 'saved-']) {
    byId(prefix + 'compute-backend').options[1].disabled = !value.gpu_pressure_ready;
    const countOption = byId(prefix + 'save-mode').querySelector('option[value="count"]');
    countOption.disabled = !value.contour_save_count;
    byId(prefix + 'save-mode').querySelector('option[value="video"]').disabled = !value.contour_save_count;
    countOption.textContent = value.contour_save_count ? 'By Count (저장 개수)' : '저장 개수 · 서비스 재시작 후 사용';
  }
  const backend = previousBackend || restoredBackend;
  const usable = backend === 'cpu' || (backend === 'gpu-pressure' && value.gpu_pressure_ready);
  byId('compute-backend').value = gdlEnabled() ? 'cpu' : usable ? backend : defaultComputeBackend();
  if (!value.gpu_pressure_ready) byId('saved-compute-backend').value = 'cpu';
  updateGdlNote();
  const {ready, version, commands, mesh_ready: meshReady} = value;
  const solverReady = canRunSolver();
  const label = ready ? 'OpenFOAM v14 준비됨' : solverReady ? '저장 메쉬 해석 가능'
    : meshReady ? '메쉬 생성 가능' : '실행 환경 미준비';
  badge(byId('environment-badge'), label, solverReady ? 'success' : 'warning');
  byId('environment-caption').textContent = ready ? '메쉬와 솔버 사용 가능'
    : solverReady ? '저장된 메쉬로 해석 가능' : '환경 세부 정보';
  const setup = byId('environment-setup');
  setup.hidden = !value.solver_setup || (solverReady && (!value.solver_setup.gpu || value.gpu_pressure_ready));
  setup.textContent = solverReady ? 'CUDA 압력 가속 설치' : 'OpenFOAM 설치 도우미 열기';
  const gmshInstall = byId('environment-gmsh-install');
  gmshInstall.hidden = !value.installed || meshReady;
  byId('environment-actions').hidden = setup.hidden && gmshInstall.hidden;
  const rows = [
    ['Gmsh', meshReady ? '사용 가능' : '미준비'],
    ['CUDA 압력 가속', value.gpu_pressure_ready ? '사용 가능' : '미준비'],
    ['OpenFOAM', version ? version + (value.solver_backend === 'wsl' ? ' (WSL)' : '') : '감지되지 않음'],
    ...Object.entries(commands ?? {}).map(([name, path]) => [name, path || '찾을 수 없음']),
  ];
  byId('command-list').replaceChildren(...rows.map(([term, result]) => description(term, result)));
  const problems = [...new Set([...(value.mesh_problems ?? []), ...(value.problems ?? [])])];
  const list = byId('environment-problems');
  list.replaceChildren(...problems.map((problem) => {
    const item = document.createElement('li');
    item.textContent = problem;
    return item;
  }));
  list.hidden = !problems.length;
  for (const prefix of ['', 'saved-']) updateEstimate(prefix);
  refreshButtons();
}

function environmentFeedback(message) {
  const feedback = byId('environment-feedback');
  feedback.textContent = message;
  feedback.hidden = !message;
}

async function refreshEnvironment(refresh = false) {
  const button = byId('environment-refresh');
  if (button.disabled) return;
  button.disabled = true;
  if (refresh) {
    button.setAttribute('aria-busy', 'true');
    environmentFeedback('메쉬와 솔버 상태를 다시 확인하는 중입니다.');
  }
  try {
    const value = await request('/api/flow/environment' + (refresh ? '?refresh=1' : ''));
    showEnvironment(value);
    environmentFeedback(refresh ? (value.solver_setup?.restart_needed
      ? '설치 설정이 바뀌었습니다. FlowForm을 완전히 닫았다가 다시 열어 적용하세요.'
      : '실행 환경을 새로 확인했습니다.') : '');
  } catch (error) {
    environmentFeedback('실행 환경을 확인하지 못했습니다. 새로고침으로 다시 시도하세요. ' + error.message);
  } finally {
    button.removeAttribute('aria-busy');
    button.disabled = false;
  }
}

async function openSolverSetup() {
  const button = byId('environment-setup');
  button.disabled = true;
  try {
    await request('/api/flow/environment/setup', {});
    environmentFeedback('설치 도우미 창의 안내를 따르세요. 설치가 끝나면 새로고침을 누르세요.');
  } catch (error) {
    environmentFeedback(error.message);
  } finally {
    button.disabled = false;
  }
}

function faceLabel(face) {
  const normal=face.normal||[];
  const axis=normal.findIndex(v=>Math.abs(v)>.99999);
  const direction=axis>=0?(normal[axis]>0?'+':'−')+'XYZ'[axis]:normal.map(v=>format(v)).join(', ');
  const size=rectangleSides(face)?.map(v=>format(v)).join(' × ');
  const point = face.center_mm.map((value) => format(Math.abs(value) < 1e-9 ? 0 : value)).join(', ');
  return '면 ' + (face.id + 1) + ' · ' + (size?size+' mm · ':'') + formatArea(face.area_mm2) + ' · '+direction+' · (' + point + ') mm';
}

let highlightedPorts=[];
function drawPortArrows(){
  const canvas=byId('domain-canvas'), parent=canvas.parentElement;
  if(!viewport || !canvas.clientWidth)return;
  let overlay=byId('port-arrows');
  if(!overlay){
    overlay=document.createElement('canvas');overlay.id='port-arrows';
    overlay.setAttribute('aria-hidden','true');parent.append(overlay);
  }
  overlay.width=canvas.clientWidth;overlay.height=canvas.clientHeight;
  const ctx=overlay.getContext('2d');
  for(const [role,select] of Object.entries(ports)){
    const f=planarFaces.get(select.value);
    if(!f?.normal)continue;
    const [x,y]=viewport.projectPoint(f.center_mm);
    const [u,v]=viewport.projectPoint(f.center_mm.map((p,i)=>p+f.normal[i]));
    const len=Math.hypot(u-x,v-y), a=Math.atan2(v-y,u-x);
    const enter=role==='inlet', color=enter?'#70baff':'#ffb56b';
    ctx.save();ctx.translate(x,y);ctx.lineWidth=3;ctx.strokeStyle=color;ctx.fillStyle=color;
    ctx.shadowColor='#071424';ctx.shadowBlur=3;
    if(len<1e-6){
      ctx.beginPath();ctx.arc(0,0,8,0,Math.PI*2);ctx.stroke();
      ctx.font='bold 15px sans-serif';ctx.fillText(enter?'×':'•',-5,5);
    }else{
      ctx.rotate(a);
      ctx.beginPath();ctx.moveTo(0,0);ctx.lineTo(44,0);ctx.stroke();
      ctx.translate(enter?0:44,0);if(enter)ctx.rotate(Math.PI);
      ctx.beginPath();ctx.moveTo(0,0);ctx.lineTo(-12,-6);ctx.lineTo(-12,6);ctx.fill();
    }
    ctx.restore();
  }
}
function reviewSetup(){
  const box=byId('setup-review');box.hidden=!planarFaces.size;
  if(box.hidden)return;
  const text=id=>byId(id).selectedOptions[0]?.textContent||'—';
  box.textContent=[text('fluid'),byId('temperature').value+' °C',text('flow-model'),
    byId('inlet-value').value+' '+text('inlet-unit'),byId('inlet-equivalent').textContent,
    text('mesh-method')+' '+byId('mesh-size').value+' mm',gdlEnabled()?'GDL '+byId('gdl-thickness').value+' mm':'GDL 없음',
    text('compute-backend'), ...Object.entries(ports).map(([role,select])=>(role==='inlet'?'입구 ':'출구 ')+
      (planarFaces.has(select.value)?'면 '+(planarFaces.get(select.value).id+1):'미지정'))].filter(Boolean).join(' · ');
}
function renderFaceOptions() {
  const list=byId('face-list');
  list.replaceChildren(...[...planarFaces.values()].map(face=>{
    const item=workButton(faceLabel(face),()=>setPort(activePort,face.ref));
    item.onmouseenter=item.onfocus=()=>viewport?.setFaceHighlights([...highlightedPorts,{id:face.id,color:[1,.93,.45,.95]}]);
    item.onmouseleave=item.onblur=()=>viewport?.setFaceHighlights(highlightedPorts);
    return item;
  }));
  for (const select of [...Object.values(ports), byId('gdl-face')]) {
    const first = new Option('면 선택', '');
    first.disabled = true;
    select.replaceChildren(first, ...[...planarFaces.values()].map((face) => new Option(faceLabel(face), face.ref)));
    select.value = '';
    select.onmouseover=e=>{
      const face=planarFaces.get(e.target.value);
      if(face)viewport?.setFaceHighlights([...highlightedPorts,{id:face.id,color:[1,.93,.45,.95]}]);
    };
    select.onmouseleave=()=>viewport?.setFaceHighlights(highlightedPorts);
  }
}

// GDL porous layer (flow_setup.parse_gdl): laminar and CPU only on the server.
const gdlInputs = ['gdl-face', 'gdl-thickness', 'gdl-layers', 'gdl-k-in', 'gdl-k-through'];
function gdlEnabled() {
  return byId('gdl-enabled').checked;
}
function showGdlFields() {
  const on = gdlEnabled();
  byId('gdl-fields').hidden = !on;
  byId('gdl-porous-fields').hidden = !on;
  byId('pick-gdl').hidden = !on;
  if (!on && activePort === 'gdl') setActivePort('inlet');
  for (const id of gdlInputs) byId(id).disabled = !on;
  byId('gdl-face').required = on;
  byId('wall-note').textContent = on
    ? 'GDL 접촉 면과 같은 평면의 유로 개구부는 GDL과 연결됩니다. 나머지 면에는 고정 벽과 무미끄럼 조건을 적용합니다.'
    : '나머지 면에는 고정 벽과 무미끄럼 조건을 적용합니다.';
  if (on) {
    byId('compute-backend').value = 'cpu';
    // A GDL face suggestion: the largest face that is neither inlet nor outlet,
    // only when it is clearly the largest (a channel's floor often has the same area).
    if (!byId('gdl-face').value) {
      const free = [...planarFaces.values()].filter(face => face.ref !== ports.inlet.value && face.ref !== ports.outlet.value)
        .sort((a, b) => b.area_mm2 - a.area_mm2);
      if (free[0] && !(free[1]?.area_mm2 >= free[0].area_mm2 * (1 - 1e-6))) byId('gdl-face').value = free[0].ref;
    }
  }
  updateGdlNote();
  syncPorts();
}
function updateGdlNote() {
  const note = byId('gdl-note');
  const problems = [];
  if (gdlEnabled()) {
    if (byId('flow-model').value !== 'laminar') problems.push('GDL은 층류에서만 계산합니다. Solver 탭에서 Laminar를 고르세요.');
    if (byId('compute-backend').value !== 'cpu') problems.push('GDL은 CPU 계산 장치로만 계산합니다.');
    const face = byId('gdl-face').value;
    if (face && (face === ports.inlet.value || face === ports.outlet.value)) problems.push('GDL 접촉 면은 입구·출구와 다른 면이어야 합니다.');
  }
  note.dataset.tone = problems.length ? 'warning' : '';
  note.textContent = problems.length ? problems.join(' ')
    : 'GDL 접촉 면 평면의 유로 개구부를 모두 덮는 판(리브 아래 포함)을 Darcy 다공 영역으로 붙입니다. 층류와 CPU 계산 장치로만 계산합니다. 기본값은 압축된 탄소지 GDL의 대표값입니다.';
}
// GDL slab cells, the same slab as flow_setup.gdl_block: every face on the
// contact plane facing the same way, in-plane cells of the target length.
function gdlCellEstimate() {
  const face = gdlEnabled() && planarFaces.get(byId('gdl-face').value);
  const size = byId('mesh-size').valueAsNumber;
  const layers = byId('gdl-layers').valueAsNumber;
  if (!face?.normal || !face.bounds_mm || !(size > 0) || !(layers > 0)) return 0;
  const axis = [0, 1, 2].reduce((best, i) => Math.abs(face.normal[i]) > Math.abs(face.normal[best]) ? i : best, 0);
  const offset = face.center_mm[axis];
  const coplanar = [...planarFaces.values()].filter(other => other.normal && other.bounds_mm
    && other.normal[axis] * face.normal[axis] > 0.999999 && Math.abs(other.center_mm[axis] - offset) < 1e-6 * Math.max(1, Math.abs(offset)));
  let cells = layers;
  for (const i of [0, 1, 2]) {
    if (i === axis) continue;
    const span = Math.max(...coplanar.map(f => f.bounds_mm[3 + i])) - Math.min(...coplanar.map(f => f.bounds_mm[i]));
    cells *= Math.max(1, Math.ceil(Number((span / size).toFixed(8))));
  }
  return cells;
}

function gdlRequest() {
  if (!gdlEnabled()) return null;
  return {ref: byId('gdl-face').value, thickness_mm: byId('gdl-thickness').valueAsNumber,
    layers: byId('gdl-layers').valueAsNumber, permeability_in_plane_m2: byId('gdl-k-in').valueAsNumber,
    permeability_through_m2: byId('gdl-k-through').valueAsNumber};
}
byId('gdl-enabled').addEventListener('change', () => {
  showGdlFields();
  updateConditionNotes('');
});
for (const id of ['gdl-face', 'flow-model', 'compute-backend', 'inlet-face', 'outlet-face']) {
  byId(id).addEventListener('change', updateGdlNote);
}
for (const id of ['gdl-face', 'gdl-layers', 'mesh-size']) {
  byId(id).addEventListener('input', () => {
    updateGdlNote();
    updateConditionNotes('');
  });
}

// The face list a 3D pick fills: inlet, outlet, or the GDL contact face.
const pickSelect = (role) => role === 'gdl' ? byId('gdl-face') : ports[role];

// Picking walls to refine: the outer box would hide the body, so leave its flat faces out.
let shownDomain = null, bodyShown = false;
function showBodyFaces(on) {
  on = Boolean(on && shownDomain && interiorBounds);
  if (on === bodyShown || !viewport) return;
  bodyShown = on;
  const onBox = face => face.bounds_mm && [0, 1, 2].some(i => [domainBounds[i], domainBounds[i + 3]].some(side =>
    Math.abs(face.bounds_mm[i] - side) < 1e-3 && Math.abs(face.bounds_mm[i + 3] - side) < 1e-3));
  viewport.setModel({domain: on
    ? {...shownDomain, bounds: interiorBounds, faces: shownDomain.faces.filter(face => !onBox(face))} : shownDomain});
  viewport.fit();
}

function setActivePort(role) {
  activePort = role;
  showBodyFaces(role === 'refine');
  const radio = document.querySelector('input[name="pick-role"][value="' + role + '"]');
  if (radio) radio.checked = true;
  const nonSelectRole = role === 'wall' || role === 'slip' || role === 'freestream' || role === 'movingGround' || role === 'refine';
  byId('port-view').disabled = nonSelectRole || !planarFaces.get(pickSelect(role)?.value)?.plane;
}

function inletArea() {
  return planarFaces.get(ports.inlet.value)?.area_mm2;
}

function currentVaporFraction(prefix) {
  const key = byId(prefix + 'fluid')?.value;
  if (!isHumidifiedFluid(key)) return 0;
  const props = fluidProperties(key,
    byId(prefix + 'temperature').valueAsNumber,
    byId(prefix + 'reference-pressure').valueAsNumber,
    byId(prefix + 'humidifier-temperature').valueAsNumber);
  return Number.isFinite(props?.vaporFraction) ? props.vaporFraction : 0;
}

function currentFlowRefC(prefix) {
  const raw = byId(prefix + 'inlet-flow-ref')?.value;
  return raw === '0' || raw === '20' || raw === '25' ? Number(raw) : null;
}

function showHumidifiedControls(prefix) {
  const fluidKey = byId(prefix + 'fluid')?.value;
  const humid = isHumidifiedFluid(fluidKey);
  const gas = isGasFluid(fluidKey);
  const isFlow = byId(prefix + 'inlet-condition')?.value === 'flow';
  const humField = byId(prefix + 'humidifier-field');
  const humInput = byId(prefix + 'humidifier-temperature');
  if (humField) humField.hidden = !humid;
  if (humInput) humInput.disabled = !humid;
  const basisField = byId(prefix + 'inlet-flow-basis-field');
  if (basisField) basisField.hidden = !humid || !isFlow;
  const refField = byId(prefix + 'inlet-flow-ref-field');
  if (refField) refField.hidden = !gas || !isFlow;
  const stoichBox = byId(prefix + 'pemfc-stoich-box');
  if (stoichBox) stoichBox.hidden = !isPemfcFluid(fluidKey);
}

function updatePemfcStoichiometry(prefix, area, speed) {
  const note = byId(prefix + 'pemfc-stoich-note');
  const fluidKey = byId(prefix + 'fluid')?.value;
  if (!note) return;
  if (!isPemfcFluid(fluidKey)) {
    note.textContent = '';
    delete note.dataset.tone;
    return;
  }
  const tempC = byId(prefix + 'temperature')?.valueAsNumber;
  const pressKpa = byId(prefix + 'reference-pressure')?.valueAsNumber;
  const areaCm2 = byId(prefix + 'pemfc-area')?.valueAsNumber;
  const jACm2 = byId(prefix + 'pemfc-current')?.valueAsNumber;
  const refTempC = currentFlowRefC(prefix);
  const basis = byId(prefix + 'inlet-flow-basis')?.value ?? 'dry';
  const xv = isHumidifiedFluid(fluidKey) ? currentVaporFraction(prefix) : 0;
  const actualMlMin = area > 0 && speed >= 0 ? speed * 60 * area : NaN;
  const info = pemfcStoichiometry({
    fluidKey,
    actualMlMin,
    temperatureC: tempC,
    pressureKpa: pressKpa,
    vaporFraction: xv,
    refTempC,
    basis,
    activeAreaCm2: areaCm2,
    currentDensityACm2: jACm2,
  });
  if (!info) {
    note.textContent = '활성면적과 전류밀도에 0보다 큰 값을 입력하세요.';
    delete note.dataset.tone;
    return;
  }
  const unitLabel = refTempC !== null ? 'sccm' : 'mL/min';
  const dryPct = format(info.dryFraction * 100, '%');
  const gasMix = xv > 0 ? ` · ${info.reactantLabel} ${dryPct} / H₂O ${format(xv * 100, '%')}` : '';
  if (info.lambda !== null) {
    const low = info.lambda < 1;
    note.textContent = `현재 λ = ${format(info.lambda)} · 소모율 ${format(info.utilizationPercent, '%')} · 이론 소비 ${format(info.stoichMlMin, unitLabel)} (${format(info.currentA, 'A')})${gasMix}`
      + (low ? ' · 공급량 부족(λ < 1)' : '');
    if (low) note.dataset.tone = 'warning'; else delete note.dataset.tone;
  } else {
    note.textContent = `이론 소비 ${format(info.stoichMlMin, unitLabel)} (${format(info.currentA, 'A')})${gasMix}`;
    delete note.dataset.tone;
  }
}

function updateInletEquivalent(prefix = '') {
  const area = prefix ? sourceInletArea(solveSource) : inletArea();
  if(!prefix)requestAnimationFrame(reviewSetup);
  const speed = inletSpeed(prefix, area);
  const help = byId(prefix + 'inlet-equivalent');
  if (!help) return;
  help.hidden = !(area > 0 && speed >= 0);
  if (help.hidden) {
    help.textContent = '';
    updatePemfcStoichiometry(prefix, area, speed);
    return;
  }
  if (byId(prefix + 'inlet-condition').value === 'flow') {
    const fluidKey = byId(prefix + 'fluid')?.value;
    const humid = isHumidifiedFluid(fluidKey);
    const gas = isGasFluid(fluidKey);
    const basis = byId(prefix + 'inlet-flow-basis')?.value ?? 'dry';
    const refTempC = gas ? currentFlowRefC(prefix) : null;
    const tempC = byId(prefix + 'temperature')?.valueAsNumber;
    const pressKpa = byId(prefix + 'reference-pressure')?.valueAsNumber;
    const x = humid ? currentVaporFraction(prefix) : 0;
    const actualMlMin = speed * 60 * area;
    const rawVal = byId(prefix + 'inlet-value').valueAsNumber;
    const unit = byId(prefix + 'inlet-unit').value;
    const parts = [];
    if (refTempC !== null && Number.isFinite(rawVal) && rawVal >= 0) {
      const cellDryMlMin = actualMlMin * (1 - x);
      parts.push(`${format(rawVal * inletUnits.flow[unit])} sccm (${refTempC} °C) → 셀 조건 ${formatFlowRate(cellDryMlMin)}`);
    }
    if (humid) {
      parts.push(basis === 'dry' && x > 0
        ? `가습 총유량 ${formatFlowRate(actualMlMin)} (수증기 ${format(x * 100, '%')})`
        : `가습 총유량 ${formatFlowRate(actualMlMin)} (입력 그대로)`);
    }
    const flowPrefix = parts.length ? parts.join(' → ') + ' · ' : '';
    help.textContent = flowPrefix + '입구 평균속도 ' + format(speed, 'm/s') + ' · ' + format(speed * 3.6, 'km/h');
    updatePemfcStoichiometry(prefix, area, speed);
    return;
  }
  const altSpeed = byId(prefix + 'inlet-unit').value === 'km/h' ? format(speed, 'm/s') : format(speed * 3.6, 'km/h');
  help.textContent = '입구 체적 유량 ' + formatFlowRate(speed * 60 * area) + ' · ' + altSpeed;
  updatePemfcStoichiometry(prefix, area, speed);
}

// Same rule as flow_setup.reynolds on the server.
const reynoldsLimits = [2000, 4000];
const reynoldsRegimes = {
  laminar: '층류 범위',
  transitional: '천이 영역 · 내부 유동의 천이를 믿을 만하게 푸는 모델이 없어 결과가 실제와 다를 수 있습니다',
  turbulent: '난류 영역 · 층류로 계산하면 결과를 신뢰하기 어렵습니다',
};
const flowModelNames = {laminar: 'Laminar (층류)', kOmegaSST: 'k-ω SST (난류)'};
// The user's own choice of flow model; until then it follows the Reynolds number.
const modelChosen = {'': false, 'saved-': false};

function regimeOf(re) {
  return re < reynoldsLimits[0] ? 'laminar' : re < reynoldsLimits[1] ? 'transitional' : 'turbulent';
}

// Same rule as flow_setup.recommended_flow_model.
function recommendedModel(re) {
  return re >= reynoldsLimits[1] ? 'kOmegaSST' : 'laminar';
}

function hydraulicDiameter(face) {
  const area = face?.area_mm2;
  if (!(area > 0)) return [null, null];
  if (face.perimeter_mm > 0) return [4 * area / face.perimeter_mm, 'perimeter'];
  const bounds = face.bounds_mm;
  if (Array.isArray(bounds) && bounds.length === 6) {
    const sides = [0, 1, 2].map(i => Math.abs(bounds[i + 3] - bounds[i])).sort((a, b) => b - a);
    if (sides[1] > 0 && Math.abs(sides[0] * sides[1] - area) <= 1e-3 * area) {
      return [2 * sides[0] * sides[1] / (sides[0] + sides[1]), 'rectangle'];
    }
  }
  return [Math.sqrt(4 * area / Math.PI), 'circle'];
}

function reynoldsText(info) {
  if (!info) return '';
  const regime = regimeOf(info.re);
  const sst = info.flow_model === 'kOmegaSST';
  return 'Reynolds Number (레이놀즈 수) ≈ ' + formatCount(Math.round(info.re))
    + (info.peak ? ' (최대 유량 기준)' : '')
    + ' · 수력직경 ' + (info.diameter_basis === 'circle' ? '약 ' : '') + format(info.hydraulic_diameter_mm, 'mm')
    + ' · ' + (regime === 'turbulent' && sst ? '난류 영역 · k-ω SST로 계산' : reynoldsRegimes[regime]);
}

function reynoldsWarns(info) {
  if (!info || !Number.isFinite(info.re)) return false;
  const regime = regimeOf(info.re);
  return regime === 'transitional' || (regime === 'turbulent') !== (info.flow_model === 'kOmegaSST');
}

function showReynolds(id, info) {
  notice(id, reynoldsText(info));
  byId(id).dataset.tone = reynoldsWarns(info) ? 'warning' : '';
}

function machWarns(info) {
  const ma = info?.mach ?? info?.max_mach;
  return Boolean(info && Number.isFinite(ma) && ma >= MACH_INCOMPRESSIBLE_LIMIT);
}

function machText(info) {
  if (!info || !Number.isFinite(info.mach)) return '';
  const lead = info.basis === 'max_speed'
    ? 'Maximum Mach (최대 마하수) ≈ ' + format(info.mach)
    : 'Mach Number (입구 예상 마하수) ≈ ' + format(info.mach) + (info.peak ? ' (최대 유량 기준)' : '');
  const sound = Number.isFinite(info.speed_of_sound_m_s) ? ' · 음속 ' + format(info.speed_of_sound_m_s, 'm/s') : '';
  const state = machWarns(info)
    ? ' · 비압축 가정 한계(Ma ≥ 0.3) 초과 · 현재 솔버는 비압축성이라 압축성 오차가 큽니다'
    : ' · 비압축 가정 범위 (Ma < 0.3)';
  return lead + sound + state;
}

function showMach(id, info) {
  notice(id, machText(info));
  byId(id).dataset.tone = machWarns(info) ? 'warning' : '';
}

function updateMach(prefix) {
  const props = fluidProperties(byId(prefix + 'fluid').value,
    byId(prefix + 'temperature').valueAsNumber, byId(prefix + 'reference-pressure').valueAsNumber,
    byId(prefix + 'humidifier-temperature')?.valueAsNumber);
  const sound = props?.speedOfSound;
  const area = prefix ? sourceInletArea(solveSource) : inletArea();
  const speed = inletSpeed(prefix, area);
  const peak = Math.max(...scheduleRows(prefix).map(row => row.rate / (60 * area)));
  const valid = Number.isFinite(sound) && sound > 0 && Number.isFinite(speed) && speed >= 0;
  const maxSpeed = valid ? Math.max(speed, Number.isFinite(peak) ? peak : 0) : NaN;
  showMach(prefix + 'mach-note', valid ? {
    mach: maxSpeed / sound,
    speed_of_sound_m_s: sound,
    peak: peak > speed,
    basis: 'inlet',
  } : null);
}

function updateFlowModel(prefix, re) {
  const select = byId(prefix + 'flow-model');
  const note = byId(prefix + 'flow-model-note');
  if (!Number.isFinite(re)) {
    note.textContent = '';
    note.dataset.tone = '';
    return;
  }
  const recommended = recommendedModel(re);
  if (!modelChosen[prefix]) select.value = recommended;
  const regime = regimeOf(re);
  let text;
  if (select.value !== recommended) {
    text = 'Re 기준 추천은 ' + flowModelNames[recommended] + '입니다. '
      + (select.value === 'kOmegaSST'
        ? '층류 범위에서 난류 모델은 벽 마찰을 과대평가할 수 있습니다.'
        : '난류 영역을 층류로 계산하면 압력강하를 작게 예측할 수 있습니다.');
  } else if (regime === 'transitional') {
    text = 'Re 2,000~4,000 천이 영역이라 층류로 계산합니다. 이 구간을 믿을 만하게 푸는 모델이 없으니 결과를 근거로 결론을 내지 마세요.';
  } else {
    text = (modelChosen[prefix] ? '' : 'Re 기준으로 자동 선택했습니다. ')
      + (recommended === 'kOmegaSST' ? '벽 첫 셀 y⁺는 아래 Run Estimate에서 확인하세요.' : '');
  }
  note.textContent = text;
  note.dataset.tone = select.value !== recommended || regime === 'transitional' ? 'warning' : '';
}

function updateReynolds(prefix) {
  const face = prefix ? solveSource?.setup?.inlet : planarFaces.get(ports.inlet.value);
  const area = prefix ? sourceInletArea(solveSource) : inletArea();
  const [diameter, basis] = hydraulicDiameter(face && {...face, area_mm2: area});
  const rho = byId(prefix + 'rho').valueAsNumber;
  const mu = byId(prefix + 'mu').valueAsNumber;
  const speed = inletSpeed(prefix, area);
  const peak = Math.max(...scheduleRows(prefix).map(row => row.rate / (60 * area)));
  const valid = diameter && rho > 0 && mu > 0 && speed >= 0;
  const re = valid ? rho * Math.max(speed, peak) * diameter / 1000 / mu : NaN;
  updateFlowModel(prefix, re);
  showReynolds(prefix + 'reynolds-note', valid ? {
    re, hydraulic_diameter_mm: diameter, diameter_basis: basis, peak: peak > speed,
    flow_model: byId(prefix + 'flow-model').value,
  } : null);
}

// Rows of an open inlet flow schedule in a transient setup.
function scheduleRows(prefix) {
  if (byId(prefix + 'mode').value !== 'transient' || byId(prefix + 'schedule-fields').disabled) return [];
  return [...byId(prefix + 'schedule').children].map(row => ({
    time: row.querySelector('input[name="time_s"]').valueAsNumber,
    rate: row.querySelector('input[name="ml_min"]').valueAsNumber,
  })).filter(row => row.rate >= 0);
}

// Same rule as the server's automatic contour save times (flow_setup.contour_times).
function contourSaveCount(prefix, end, baseSteps) {
  const mode = byId(prefix + 'save-mode').value;
  const start = byId(prefix + 'save-start').valueAsNumber;
  const fixed = byId(prefix + 'time-step-mode').value === 'fixed';
  const dt = end / baseSteps;
  const first = start > 0 && fixed ? Math.max(1, Math.ceil(start / dt - 1e-9)) * dt : start;
  if (!(start >= 0 && start < end)) return null;
  if (mode === 'video') {
    const sec = Number(byId(prefix + 'save-video-seconds')?.valueAsNumber) || 5;
    const fps = Number(byId(prefix + 'save-video-fps')?.value) || 24;
    return Math.min(200, Math.max(2, Math.round(sec * fps)));
  }
  if (mode === 'count') return byId(prefix + 'save-count').valueAsNumber;
  if (mode === 'interval') {
    const interval = byId(prefix + 'save-interval').valueAsNumber;
    return interval > 0 ? Math.ceil((end - first) / interval - 1e-9) + Number(start > 0) : null;
  }
  if (start > 0) return Math.min(20, Math.max(1, Math.floor((end - first) / dt + (fixed ? 1e-9 : 0)) + 1));
  const segments = Math.min(20, Math.max(1, Math.ceil(baseSteps)));
  return fixed ? Math.ceil(baseSteps / Math.ceil(baseSteps / segments)) : segments;
}

const backendNames = {'gpu-pressure': 'GPU', cpu: 'CPU'};

function estimateInput(prefix) {
  const transient = byId(prefix + 'mode').value === 'transient';
  const backend = byId(prefix + 'compute-backend').value;
  let face, area, volume, sizeMm, cells, cellsExact = false, acrossCells = null, wallLayerMm = null;
  if (prefix) {
    const mesh = solveSource?.mesh;
    face = solveSource?.setup?.inlet;
    area = sourceInletArea(solveSource);
    volume = mesh?.volume_mm3;
    sizeMm = mesh?.mesh_mm ?? solveSource?.setup?.mesh_mm;
    cells = mesh?.cells;
    cellsExact = cells > 0;
    const divisions = mesh?.divisions;
    if (divisions?.width > 0 && divisions?.thickness > 0) acrossCells = Math.min(divisions.width, divisions.thickness);
    // Achieved layers can be partial; the requested first layer is still the wall cell where it exists.
    if (mesh?.first_layer_mm > 0 && mesh?.layers?.average > 0) wallLayerMm = mesh.first_layer_mm;
  } else {
    face = planarFaces.get(ports.inlet.value);
    if (!face || !ports.outlet.value) return null;
    area = inletArea();
    volume = cadVolume;
    sizeMm = byId('mesh-size').valueAsNumber;
    const sweep = sweepDivisions();
    if (sweep) acrossCells = Math.min(sweep.nw, sweep.nh);
    wallLayerMm = snappyLayers()?.first ?? null;
    cells = estimateCells({method: byId('mesh-method').value, sizeMm, volumeMm3: volume, sweepCells: sweep?.cells});
    if (cells) cells += gdlCellEstimate();
  }
  if (!(area > 0)) return null;
  const end = byId(prefix + 'end-time').valueAsNumber;
  const stepCount = byId(prefix + 'time-step').valueAsNumber;
  const schedule = scheduleRows(prefix);
  const gdl = prefix ? Boolean(solveSource?.setup?.gdl) : gdlEnabled();
  const external = prefix ? externalFlow(solveSource?.setup ?? {}) : outerRolesSet();
  const snappy = prefix ? solveSource?.mesh?.curvature_refinement != null : byId('mesh-method').value === 'snappy-hex';
  const refinement = (prefix ? solveSource?.mesh?.curvature_refinement : Number(byId('curvature-refinement').value))
    + Boolean(prefix ? solveSource?.setup?.refined_faces?.length || solveSource?.setup?.body_edge_refinement
      : refineRefs.size || bodyEdges());
  return {
    surfaceMm: external && snappy ? sizeMm / 2 ** (refinement || 0) : null,
    maxCourant: prefix ? Number(byId(prefix + 'max-courant').value) : null,
    mode: transient ? 'transient' : 'steady', model: byId(prefix + 'flow-model').value,
    backend, cells, cellsExact, volumeMm3: volume, sizeMm, acrossCells, wallLayerMm,
    processes: solverProcesses({backend, cells, gdl, cores: environment?.solver_cores,
      minCells: environment?.parallel_min_cells, perProcess: environment?.min_cells_per_process}),
    meshMethod: prefix ? null : byId('mesh-method').value, gdl,
    inletAreaMm2: area, inletFace: face && {...face, area_mm2: area},
    hydraulicDiameterMm: hydraulicDiameter(face && {...face, area_mm2: area})[0],
    rho: byId(prefix + 'rho').valueAsNumber, mu: byId(prefix + 'mu').valueAsNumber,
    speed: inletSpeed(prefix, area), peakSpeed: Math.max(0, ...schedule.map(row => row.rate / (60 * area))),
    endTime: end, fixed: byId(prefix + 'time-step-mode').value === 'fixed', stepCount,
    saves: transient ? contourSaveCount(prefix, end, stepCount) : null,
    restarts: transient ? schedule.length : 0,
    lastChange: Math.max(0, ...schedule.filter(row => row.time >= 0).map(row => row.time)),
    speedStats: environment?.solver_speed,
    // The saved-mesh form solves an existing mesh; the new-run form meshes first.
    overheadKey: overheadKey(Boolean(prefix), prefix ? null : byId('mesh-method').value),
  };
}

// Estimated counts carry about three significant digits.
const roughCount = value => formatCount(value >= 1000 ? Number(value.toPrecision(3)) : Math.round(value));

function estimateItem(term, value, note) {
  const item = description(term, value);
  if (note) {
    const detail = document.createElement('small');
    detail.textContent = note;
    item.querySelector('dd').append(detail);
  }
  return item;
}

// Hybrid CPUs solve on their performance cores only (flow_setup.performance_cores).
const coreText = count => (environment?.hybrid_cpu ? 'CPU 성능 코어 ' : 'CPU 물리 코어 ') + count;

// How the solver will run, under Compute Device (flow_setup.solver_processes).
function updateComputeNote(prefix, input) {
  const note = byId(prefix + 'compute-note');
  const gpu = byId(prefix + 'compute-backend').value !== 'cpu';
  const cells = !(input?.cells > 0) ? ''
    : (input.cellsExact ? formatCount(input.cells) : '약 ' + roughCount(input.cells)) + '셀: ';
  note.textContent = gpu ? 'GPU 압력 계산은 1프로세스로 풉니다. 지금 솔버 설정에서는 CPU보다 느립니다.'
    : !cells ? ''
    : input.processes > 1 ? cells + coreText(input.processes) + '개로 나눠 동시에 계산합니다.'
      + (input.processes < (environment?.solver_cores ?? 0)
        ? ` (코어 ${environment.solver_cores}개 중, 프로세스당 ${formatCount(environment.min_cells_per_process)}셀 이상)` : '')
    : cells + formatCount(environment?.parallel_min_cells ?? 20000) + '셀 미만이라 CPU 1코어로 계산합니다(나누는 비용이 더 큼).';
  note.hidden = !note.textContent;
}

function updateEstimate(prefix) {
  const input = estimateInput(prefix);
  updateComputeNote(prefix, input);
  const estimate = input && estimateRun(input);
  const panel = byId(prefix + 'run-estimate');
  const summary = byId(prefix ? 'saved-estimate-summary' : 'estimate-summary');
  panel.hidden = !estimate;
  summary.hidden = !estimate;
  if (!prefix) byId('estimate-empty').hidden = Boolean(estimate);
  if (!estimate) return;
  const tone = estimate.warnings.length ? 'warning' : '';
  panel.dataset.tone = tone;
  const transient = input.mode === 'transient';
  const overheadNote = {reuse: '저장 메쉬 변환', snappy: 'snappyHexMesh 메쉬 생성', gmsh: 'Gmsh 메쉬 생성'}[input.overheadKey]
    + '·검사·후처리 약 ' + formatClock(estimate.overhead.seconds).replace('약 ', '')
    + (estimate.overhead.learned ? ' (이 PC 기록 ' + estimate.overhead.learned.runs + '건)' : ' (기준 측정값)');
  const rows = [['Estimated Total Wait (예상 총 대기 시간)', formatClock(estimate.totalSeconds), overheadNote + ' 포함']];
  if (transient) {
    const stepNote = {
      courant: '기준 ' + formatCount(input.stepCount) + '스텝보다 많음 · Courant 수 제한',
      maximum: '기준 스텝 수와 같음 · Courant 수 여유 있음',
      fixed: '고정 스텝 수',
    }[estimate.limitedBy];
    const deltaNote = estimate.limitedBy === 'courant' ? '최대 Δt ' + formatPhysicalTime(estimate.baseStep) + '보다 작음'
      : estimate.limitedBy === 'fixed' ? 'Courant 수 약 ' + Number(estimate.courant.toPrecision(2)).toLocaleString('ko-KR')
      : 'Courant 제한 Δt 약 ' + formatPhysicalTime(estimate.courantStep);
    rows.push(
      ['Estimated Solver Time (예상 계산 시간)', formatClock(estimate.seconds),
        estimate.diverges ? '이 설정은 발산해 도중에 멈출 가능성이 큽니다' : null],
      ['Solver Steps (계산 스텝)', (estimate.limitedBy === 'fixed' ? '' : '약 ') + roughCount(estimate.steps), stepNote],
      ['Solver Δt (계산 Δt)', (estimate.limitedBy === 'fixed' ? '' : '약 ') + formatPhysicalTime(estimate.deltaT), deltaNote],
      ['Contour Saves (컨투어 저장)', estimate.saves > 0 ? formatCount(estimate.saves) + '장' : '—', '계획 장면 수 · 저장 구간의 유량 변경 시점이 추가될 수 있습니다.'],
    );
  } else {
    rows.push(
      ['Estimated Solver Time (예상 계산 시간)', formatClock(estimate.seconds), '최대 ' + formatClock(estimate.maxSeconds).replace('약 ', '') + ' (' + formatCount(estimate.maxIterations) + '회 반복)'],
      ['Iterations (반복 수)', '약 ' + formatCount(estimate.iterations) + '회', (estimate.iterationsLearned
        ? '이 PC 정상 해석의 중앙값' : '일반적인 수렴 반복 수') + ' · 압력차·잔차 안정 시 자동 조기 종료'],
    );
  }
  rows.push(
    ['Cells (셀 수)', estimate.cellsExact ? formatCount(estimate.cells) : '약 ' + roughCount(estimate.cells), estimate.cellsExact ? '저장 메쉬' : '목표 메쉬 길이 기준'],
    ['Flow-through Time (유로 통과 시간)', estimate.throughTime ? formatPhysicalTime(estimate.throughTime) : '—', '유체 체적 ÷ 입구 면적 ÷ 평균속도'],
  );
  if (input.model === 'kOmegaSST') {
    const yPlus = estimate.yPlus;
    const band = Number.isFinite(yPlus) ? yPlusBand(yPlus) : '입구 수력직경을 알 수 없음';
    rows.push(['First-cell y⁺ (벽 첫 셀 y⁺)', Number.isFinite(yPlus) ? '약 ' + format(yPlus) : '—',
      band + ' · 매끈한 관 마찰계수 기준 추정']);
  }
  if (transient) {
    const developing = estimate.settleTime > input.endTime && !(input.lastChange > 0);
    rows.push(['Settling Time (정상 상태 도달)', estimate.settleTime ? '약 ' + formatPhysicalTime(estimate.settleTime) : '—',
      developing ? '종료 시간보다 김 · 결과는 아직 발달 중인 유동' : '점성 확산·통과 시간 기준']);
  }
  byId(prefix + 'estimate-data').replaceChildren(...rows.map(row => estimateItem(...row)));
  const warnings = byId(prefix + 'estimate-warnings');
  warnings.replaceChildren(...estimate.warnings.map(text => Object.assign(document.createElement('li'), {textContent: text})));
  warnings.hidden = !estimate.warnings.length;
  const learned = estimate.step.learned;
  const sst = input.model === 'kOmegaSST';
  const mode = (transient ? '비정상' : '정상') + (sst ? ' k-ω SST' : '');
  const device = backendNames[input.backend] + (input.processes > 1 ? ' ' + input.processes + '코어 병렬' : '');
  byId(prefix + 'estimate-basis').textContent = (learned
    ? '계산 시간은 이 PC의 ' + device + ' ' + mode + ' 해석 기록 ' + learned.runs + '건 기준입니다'
    : '현재 솔버 설정으로 끝난 ' + device + ' ' + mode + ' 해석 기록이 아직 없어 '
      + (sst ? '층류 기준 측정값의 1.4배로 ' : '기준 측정값으로 ') + '추정했습니다')
    + ' (셀당 ' + Number((estimate.step.perCell * 1e6).toPrecision(2)) + ' µs/' + (transient ? '스텝' : '반복') + ').'
    + (input.processes > 1 ? ' ' + formatCount(environment.parallel_min_cells) + '셀 이상 CPU 계산은 물리 코어 '
      + input.processes + '개로 나눠 동시에 풉니다.' : '')
    + ' 총 대기 시간에는 메쉬 생성·변환·후처리 시간을 더했습니다.'
    + (learned && estimate.cells > 3 * learned.max_cells
      ? ' 기록된 가장 큰 메쉬(' + formatCount(learned.max_cells) + '셀)보다 커서 오차가 클 수 있습니다.' : '')
    + (transient ? ' 국소 최대 속도를 평균의 ' + PEAK_SPEED_FACTOR + '배로 본 근사치입니다.' : '');
  summary.textContent = '예상 총 대기 시간 ' + formatClock(estimate.totalSeconds)
    + ' (계산 ' + formatClock(estimate.seconds).replace('약 ', '') + ')'
    + (transient ? ' · 계산 ' + (estimate.limitedBy === 'fixed' ? '' : '약 ') + roughCount(estimate.steps) + '스텝' : '')
    + (estimate.warnings.length ? ' · ' + (prefix ? '아래 실행 예상' : 'Estimate 탭') + '의 주의 ' + estimate.warnings.length + '건' : '');
  summary.dataset.tone = tone;
}

function updateConditionNotes(prefix) {
  updateReynolds(prefix);
  updateMach(prefix);
  updateEstimate(prefix);
  if (!prefix) updateSetupAlerts();
}

// Setup condition tabs: one group of conditions at a time beside the 3D domain.
const setupTabs = [...document.querySelectorAll('[data-setup-tab]')];

function showSetupTab(name, focus = false) {
  for (const tab of setupTabs) {
    const active = tab.dataset.setupTab === name;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    byId(tab.getAttribute('aria-controls')).classList.toggle('active', active);
    if (active && focus) tab.focus();
  }
}

// A dot on a tab whose contents need a look: missing faces, a Reynolds or
// flow model mismatch, or estimate warnings.
function updateSetupAlerts() {
  const alerts = {
    mesh: Boolean(documentState) && (!ports.inlet.value || !ports.outlet.value || (gdlEnabled() && !byId('gdl-face').value)),
    fluid: gdlEnabled() && byId('gdl-note').dataset.tone === 'warning',
    boundary: byId('reynolds-note').dataset.tone === 'warning' || byId('mach-note').dataset.tone === 'warning',
    solver: byId('flow-model-note').dataset.tone === 'warning',
    estimate: byId('run-estimate').dataset.tone === 'warning' && !byId('run-estimate').hidden,
  };
  for (const tab of setupTabs) {
    const alert = alerts[tab.dataset.setupTab];
    tab.toggleAttribute('data-alert', Boolean(alert));
    tab.title = alert ? '확인할 내용이 있습니다' : '';
  }
}

for (const tab of setupTabs) {
  tab.onclick = () => showSetupTab(tab.dataset.setupTab);
  tab.onkeydown = event => {
    const step = {ArrowRight: 1, ArrowLeft: -1}[event.key];
    const index = setupTabs.indexOf(tab);
    const next = step ? setupTabs[(index + step + setupTabs.length) % setupTabs.length]
      : event.key === 'Home' ? setupTabs[0] : event.key === 'End' ? setupTabs.at(-1) : null;
    if (!next) return;
    event.preventDefault();
    showSetupTab(next.dataset.setupTab, true);
  };
}
// A required field left invalid in a hidden tab: show that tab so the browser can point at it.
// Every invalid field fires in document order; only the first one picks the tab.
let invalidShown = false;
byId('flow-form').addEventListener('invalid', event => {
  if (invalidShown) return;
  invalidShown = true;
  setTimeout(() => { invalidShown = false; });
  const panel = event.target.closest('[data-setup-panel]');
  if (panel && !panel.classList.contains('active')) showSetupTab(panel.dataset.setupPanel);
}, true);

function updateBlockagePreview() {
  const note = byId('blockage-preview');
  if (!note) return;
  // The walls between the turns of a CAD channel are no body in a wind tunnel.
  if (cadChannel || !domainBounds || !Array.isArray(interiorBounds) || interiorBounds.length !== 6) {
    notice('blockage-preview', '');
    note.dataset.tone = '';
    return;
  }
  const dLo = domainBounds.slice(0, 3), dHi = domainBounds.slice(3, 6);
  const iLo = interiorBounds.slice(0, 3), iHi = interiorBounds.slice(3, 6);
  let mainAxis = 0, dir = 1;
  const inFace = planarFaces.get(ports.inlet.value);
  const outFace = planarFaces.get(ports.outlet.value);
  if (inFace?.center_mm && outFace?.center_mm) {
    const delta = [0, 1, 2].map(i => outFace.center_mm[i] - inFace.center_mm[i]);
    mainAxis = [0, 1, 2].reduce((best, i) => Math.abs(delta[i]) > Math.abs(delta[best]) ? i : best, 0);
    dir = delta[mainAxis] >= 0 ? 1 : -1;
  }
  const bodyLen = iHi[mainAxis] - iLo[mainAxis];
  const hAxis = mainAxis === 2 ? 1 : 2;
  const wAxis = 3 - mainAxis - hAxis;
  const bodyW = iHi[wAxis] - iLo[wAxis], bodyH = iHi[hAxis] - iLo[hAxis];
  const domW = dHi[wAxis] - dLo[wAxis], domH = dHi[hAxis] - dLo[hAxis];
  if (!(bodyLen > 0 && bodyW > 0 && bodyH > 0 && domW > 0 && domH > 0)) {
    notice('blockage-preview', '');
    note.dataset.tone = '';
    return;
  }
  const blockage = 100 * (bodyW * bodyH) / (domW * domH);
  const front = dir > 0 ? (iLo[mainAxis] - dLo[mainAxis]) : (dHi[mainAxis] - iHi[mainAxis]);
  const back = dir > 0 ? (dHi[mainAxis] - iHi[mainAxis]) : (iLo[mainAxis] - dLo[mainAxis]);
  const frontL = front / bodyLen, backL = back / bodyLen;
  const warn = blockage > BLOCKAGE_LIMIT || frontL < 3 || backL < 10;
  let text = `Blockage Estimate (예상 막힘 · 물체 박스 기준) ${format(blockage, '%')} · 앞 ${format(frontL)} L · 뒤 ${format(backL)} L`;
  if (warn) {
    const scale = blockage > BLOCKAGE_LIMIT ? Math.sqrt((bodyW * bodyH / (BLOCKAGE_LIMIT / 100)) / (domW * domH)) : 1;
    const needW = Math.ceil(domW * scale), needH = Math.ceil(domH * scale);
    const needFront = Math.ceil(3 * bodyLen), needBack = Math.ceil(10 * bodyLen);
    text += ` — 권장 기준(막힘 ≤ ${BLOCKAGE_LIMIT} %, 앞 ≥ 3 L, 뒤 ≥ 10 L) 미달. 필요 크기: 폭 ${formatCount(needW)} · 높이 ${formatCount(needH)} mm, 앞 ${formatCount(needFront)} · 뒤 ${formatCount(needBack)} mm`;
  } else {
    text += ' — 외부 유동 권장 기준 충족';
  }
  notice('blockage-preview', text);
  note.dataset.tone = warn ? 'warning' : '';
}

function updateSlipUi() {
  const summary = byId('slip-summary');
  const clear = byId('slip-clear');
  const groundField = byId('ground-speed-field');
  if (!summary || !clear) return;
  const total = slipRefs.size + freestreamRefs.size + movingGroundRefs.size;
  clear.disabled = total === 0;
  if (groundField) groundField.hidden = movingGroundRefs.size === 0;
  const parts = [];
  if (slipRefs.size) parts.push(`미끄럼 외벽 ${slipRefs.size}면`);
  if (freestreamRefs.size) parts.push(`자유류 ${freestreamRefs.size}면`);
  if (movingGroundRefs.size) parts.push(`움직이는 바닥 ${movingGroundRefs.size}면`);
  summary.textContent = parts.length
    ? `${parts.join(' · ')} (3D에서 역할을 고르고 면 클릭)`
    : '미지정 · 모든 벽에 무미끄럼 조건과 경계층을 적용합니다.';
  updateRefinementNote();
}

function autoSelectOuterSlip() {
  if (!domainBounds || !planarFaces.size) return;
  const role = byId('outer-auto-role')?.value === 'freestream' ? 'freestream' : 'slip';
  const [xmin, ymin, zmin, xmax, ymax, zmax] = domainBounds;
  const tol = Math.max(1e-2, Math.max(xmax - xmin, ymax - ymin, zmax - zmin) * 1e-3);
  const gdlRef = gdlEnabled() ? byId('gdl-face').value : '';
  const candidates = [];
  for (const [ref, face] of planarFaces.entries()) {
    if (ref === ports.inlet.value || ref === ports.outlet.value || ref === gdlRef) continue;
    const b = face.bounds_mm;
    if (!Array.isArray(b) || b.length !== 6) continue;
    const onFloor = Math.abs(b[2] - zmin) <= tol && Math.abs(b[5] - zmin) <= tol;
    if (onFloor) continue;
    const onOuter = (Math.abs(b[0] - xmin) <= tol && Math.abs(b[3] - xmin) <= tol)
      || (Math.abs(b[0] - xmax) <= tol && Math.abs(b[3] - xmax) <= tol)
      || (Math.abs(b[1] - ymin) <= tol && Math.abs(b[4] - ymin) <= tol)
      || (Math.abs(b[1] - ymax) <= tol && Math.abs(b[4] - ymax) <= tol)
      || (Math.abs(b[2] - zmax) <= tol && Math.abs(b[5] - zmax) <= tol);
    if (onOuter) candidates.push(ref);
  }
  const availableWalls = [...planarFaces.keys()].filter(ref => ref !== ports.inlet.value && ref !== ports.outlet.value && ref !== gdlRef);
  if (!candidates.length || (!interiorBounds && candidates.length >= availableWalls.length)) {
    byId('pick-status').textContent = '자동 선택할 외곽 외벽(입구·출구·바닥 제외)이 없습니다. 3D에서 직접 면을 선택하세요.';
    return;
  }
  for (const ref of candidates) {
    slipRefs.delete(ref);
    freestreamRefs.delete(ref);
    movingGroundRefs.delete(ref);
  }
  if (role === 'freestream') {
    freestreamRefs = new Set(candidates);
  } else {
    slipRefs = new Set(candidates);
  }
  setActivePort(role);
  byId('pick-status').textContent = `외곽 외벽 ${candidates.length}개 면을 ${specialRoleLabels[role]}(으)로 지정했습니다(바닥 제외).`;
  syncPorts();
  rememberConditions();
}

function syncPorts() {
  ports.inlet.querySelectorAll('option').forEach((option) => {
    option.disabled = !option.value || option.value === ports.outlet.value;
  });
  ports.outlet.querySelectorAll('option').forEach((option) => {
    option.disabled = !option.value || option.value === ports.inlet.value;
  });
  const gdlRef = gdlEnabled() ? byId('gdl-face').value : '';
  const seen = new Set();
  for (const set of [slipRefs, freestreamRefs, movingGroundRefs]) {
    for (const ref of [...set]) {
      if (!planarFaces.has(ref) || ref === ports.inlet.value || ref === ports.outlet.value || ref === gdlRef || seen.has(ref)) {
        set.delete(ref);
      } else {
        seen.add(ref);
      }
    }
  }
  for (const ref of [...refineRefs]) {
    if (!wallFaces.has(ref) || ref === ports.inlet.value || ref === ports.outlet.value || seen.has(ref)) refineRefs.delete(ref);
  }
  const gdlFace = gdlEnabled() && planarFaces.get(byId('gdl-face').value);
  const roleHighlights = (set, color) => [...set].flatMap((ref) => {
    const face = planarFaces.get(ref);
    return face ? [{id: face.id, color}] : [];
  });
  highlightedPorts=[...Object.entries(ports).flatMap(([role, select]) => {
    const face = planarFaces.get(select.value);
    return face ? [{id: face.id, color: portColors[role]}] : [];
  }), ...(gdlFace ? [{id: gdlFace.id, color: [...portColors.gdl.slice(0,3),.64]}] : []),
  ...roleHighlights(slipRefs, portColors.slip),
  ...roleHighlights(freestreamRefs, portColors.freestream),
  ...roleHighlights(movingGroundRefs, portColors.movingGround),
  ...(byId('mesh-method').value === 'snappy-hex' ? [...refineRefs].map(ref => ({id: wallFaces.get(ref).id, color: refineColor})) : [])];
  viewport?.setFaceHighlights(highlightedPorts);
  requestAnimationFrame(drawPortArrows);
  reviewSetup();
  updateSlipUi();
  updateBlockagePreview();
  setActivePort(activePort);
  updateInletEquivalent();
  updateConditionNotes('');
  refreshButtons();
}

// The face across the body's middle plane, side to side, with the same area; null when there is none.
function mirrorFace(face) {
  const inlet = planarFaces.get(ports.inlet.value)?.normal, box = interiorBounds ?? domainBounds;
  if (!inlet || !box) return null;
  const drag = [0, 1, 2].reduce((best, i) => Math.abs(inlet[i]) > Math.abs(inlet[best]) ? i : best, 0);
  const side = 3 - drag - (drag === 2 ? 1 : 2);  // Lift is z unless the flow runs along z (cfd_case.aero_axes).
  const target = face.wall_center_mm.map((value, i) => i === side ? box[i] + box[i + 3] - value : value);
  const near = 5e-3 * Math.sqrt(face.wall_area_mm2);
  return [...wallFaces.values()].find(other => other.ref !== face.ref
    && Math.abs(other.wall_area_mm2 / face.wall_area_mm2 - 1) < 5e-3
    && Math.hypot(...other.wall_center_mm.map((value, i) => value - target[i])) <= near) ?? null;
}

function wallFaceLabel(face) {
  return planarFaces.has(face.ref) ? faceLabel(planarFaces.get(face.ref))
    : '곡면 ' + (face.id + 1) + ' · ' + formatArea(face.wall_area_mm2) + ' · (' + face.wall_center_mm.map(v => format(v)).join(', ') + ') mm';
}

function toggleRefinedFace(ref) {
  const face = wallFaces.get(ref);
  const taken = [ports.inlet.value, ports.outlet.value, gdlEnabled() ? byId('gdl-face').value : ''].includes(ref)
    || [slipRefs, freestreamRefs, movingGroundRefs].some(set => set.has(ref));
  if (!face || taken) {
    byId('pick-status').textContent = '세분화 면은 입구·출구·미끄럼·자유류·움직이는 바닥이 아닌 벽에서 고르세요.';
    return;
  }
  const mirror = byId('refine-mirror').checked ? mirrorFace(face) : null;
  const on = !refineRefs.has(ref);
  for (const item of [face, mirror]) if (item) on ? refineRefs.add(item.ref) : refineRefs.delete(item.ref);
  byId('pick-status').textContent = (on ? '한 단계 더 촘촘하게' : '세분화 해제') + ' · ' + wallFaceLabel(face)
    + (mirror ? ' · 좌우 짝 포함' : '');
  syncPorts();
  rememberConditions();
}

// Mesh Check → Setup: the open CAD project must have the faces of the checked mesh.
function refineCheckedFaces() {
  const status = byId('mesh-check-refine-note');
  const found = meshCheckRegions.flatMap(region => {
    const face = region.center_mm && [...wallFaces.values()].find(item =>
      Math.hypot(...item.wall_center_mm.map((value, i) => value - region.center_mm[i])) <= 1e-3 * Math.sqrt(item.wall_area_mm2));
    return face ? [face, mirrorFace(face)].filter(Boolean) : [];
  });
  status.hidden = false;
  if (!found.length) {
    status.textContent = '지금 열린 CAD 프로젝트에서 이 면들을 찾지 못했습니다. 이 메쉬를 만든 CAD 프로젝트를 연 뒤 다시 누르세요.';
    return;
  }
  // The faces already refined for this mesh stay refined, or fixing one part would undo another.
  const already = new Set((shownRun?.setup?.refined_faces ?? []).map(saved => saved.ref));
  if (found.every(face => already.has(face.ref))) {
    status.textContent = '이 면들은 이 메쉬에서 이미 한 단계 더 촘촘합니다. 배경 메쉬 길이를 줄이거나 경계층 두께를 줄여 보세요.';
    return;
  }
  for (const saved of shownRun?.setup?.refined_faces ?? []) if (wallFaces.has(saved.ref)) refineRefs.add(saved.ref);
  for (const face of found) refineRefs.add(face.ref);
  syncPorts();
  rememberConditions();
  status.textContent = '면 ' + refineRefs.size + '개를 Setup의 세분화 면에 넣었습니다. 메쉬 조건을 확인하고 메쉬를 다시 만드세요.';
  location.hash = '#domain-preview';
}
byId('mesh-check-refine').onclick = refineCheckedFaces;
byId('refine-pick').onclick = () => {
  setActivePort('refine');
  byId('pick-status').textContent = '3D에서 촘촘하게 할 면을 클릭하세요. 다시 클릭하면 해제됩니다.';
};
byId('refine-clear').onclick = () => {
  refineRefs.clear();
  syncPorts();
  rememberConditions();
};

function setPort(role, ref) {
  if (role === 'refine') {
    toggleRefinedFace(ref);
    return;
  }
  const gdlRef = gdlEnabled() ? byId('gdl-face').value : '';
  if (role === 'wall') {
    const face = planarFaces.get(ref);
    if (!face || ref === ports.inlet.value || ref === ports.outlet.value || ref === gdlRef) {
      byId('pick-status').textContent = '입구·출구·GDL이 아닌 면을 선택하면 일반 벽(무미끄럼)으로 되돌립니다.';
      return;
    }
    slipRefs.delete(ref);
    freestreamRefs.delete(ref);
    movingGroundRefs.delete(ref);
    byId('pick-status').textContent = '일반 벽(무미끄럼) 지정 · ' + faceLabel(face);
    syncPorts();
    rememberConditions();
    return;
  }
  const targetSet = specialRoleSet(role);
  if (targetSet) {
    const face = planarFaces.get(ref);
    const label = specialRoleLabels[role];
    if (!face || ref === ports.inlet.value || ref === ports.outlet.value || ref === gdlRef) {
      byId('pick-status').textContent = `${label}은(는) 입구·출구·GDL이 아닌 유체 체적의 평면을 선택하세요.`;
      return;
    }
    if (targetSet.has(ref)) {
      targetSet.delete(ref);
      byId('pick-status').textContent = `${label} 해제(일반 벽) · ` + faceLabel(face);
    } else {
      if (role !== 'movingGround' && !interiorBounds) {
        const remainingWalls = [...planarFaces.keys()].filter(k =>
          k !== ports.inlet.value && k !== ports.outlet.value && k !== gdlRef
          && !slipRefs.has(k) && !freestreamRefs.has(k) && k !== ref);
        if (remainingWalls.length < 1) {
          byId('pick-status').textContent = '최소 1개 이상의 벽면(일반 벽 또는 움직이는 바닥)이 남아 있어야 합니다.';
          return;
        }
      }
      slipRefs.delete(ref);
      freestreamRefs.delete(ref);
      movingGroundRefs.delete(ref);
      targetSet.add(ref);
      byId('pick-status').textContent = `${label} 지정 · ` + faceLabel(face);
    }
    syncPorts();
    rememberConditions();
    return;
  }
  if (role === 'gdl') {
    const face = planarFaces.get(ref);
    if (!face || ref === ports.inlet.value || ref === ports.outlet.value) {
      byId('pick-status').textContent = 'GDL 접촉 면은 입구·출구가 아닌 유체 체적의 평면을 지정하세요.';
      return;
    }
    byId('gdl-face').value = ref;
    byId('pick-status').textContent = 'GDL 접촉 면 · ' + faceLabel(face);
    updateGdlNote();
    syncPorts();
    rememberConditions();
    return;
  }
  const other = role === 'inlet' ? 'outlet' : 'inlet';
  if (ref === ports[other].value) {
    byId('pick-status').textContent = '이 면은 이미 ' + roleLabels[other] + '입니다. 다른 면을 지정하세요.';
    return;
  }
  const face = planarFaces.get(ref);
  if (!face) {
    byId('pick-status').textContent = '입구와 출구에는 유체 체적의 평면을 지정하세요.';
    return;
  }
  ports[role].value = ref;
  setActivePort(ports[other].value ? role : other);
  byId('pick-status').textContent = roleLabels[role] + ' · ' + faceLabel(face);
  syncPorts();
  rememberPorts();
}

function projectName(source) {
  return typeof source?.projectName === 'string' ? source.projectName : null;
}

function rememberPorts() {
  const saved = {project: projectName(documentState)};
  for (const [role, select] of Object.entries(ports)) {
    const face = planarFaces.get(select.value);
    if (face?.normal) saved[role] = {ref: face.ref, center_mm: face.center_mm, normal: face.normal};
  }
  try { localStorage.setItem(portsKey, JSON.stringify(saved)); } catch { /* Selection still works without storage. */ }
}

function previousPorts(source) {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(portsKey)); } catch { return null; }
  // Another project's picks could land on look-alike faces, so only reuse the same project's.
  if (!saved || saved.project !== projectName(source)) return null;
  return {inlet: saved.inlet ?? null, outlet: saved.outlet ?? null};
}

// Setup conditions per CAD project name, so returning from a CAD edit keeps
// the fluid, inlet flow, solver and mesh settings of the last attempt.
const conditionsKey = 'flowform-flow-conditions-v1';
const conditionProjects = 20;
const conditionFields = ['fluid', 'rho', 'mu', 'temperature', 'reference-pressure', 'humidifier-temperature',
  'inlet-condition', 'inlet-unit', 'inlet-flow-basis', 'inlet-flow-ref', 'pemfc-area', 'pemfc-current', 'pemfc-target-lambda',
  'inlet-value', 'outlet-mode', 'outlet-pressure', 'mode', 'flow-model', 'convection-scheme', 'compute-backend', 'end-time',
  'time-step-mode', 'time-step', 'save-mode', 'save-start', 'save-video-seconds', 'save-video-fps', 'save-count', 'save-interval', 'save-vorticity', 'mesh-size', 'mesh-method',
  'width-cells', 'height-cells', 'preset-channel', 'boundary-layers', 'layer-thickness', 'curvature-refinement', 'surface-refinement-target',
  'refinement-box-level', ...boxCoordIds, 'outer-auto-role', 'ground-speed', 'gdl-enabled', 'gdl-thickness', 'gdl-layers', 'gdl-k-in', 'gdl-k-through'];
let restoredBackend = null;

function storedConditions() {
  try {
    const saved = JSON.parse(localStorage.getItem(conditionsKey));
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

function rememberConditions() {
  if (!documentState) return;
  const values = Object.fromEntries(conditionFields.map(id => [id, byId(id).value]));
  values['save-vorticity'] = byId('save-vorticity').checked;
  values['gdl-enabled'] = gdlEnabled();
  values['gdl-face'] = byId('gdl-face').value;
  values['slip-refs'] = [...slipRefs];
  values['freestream-refs'] = [...freestreamRefs];
  values['moving-ground-refs'] = [...movingGroundRefs];
  values['refine-refs'] = [...refineRefs];
  values['refine-mirror'] = byId('refine-mirror').checked;
  values['body-edge-refinement'] = byId('body-edge-refinement').checked;
  values['refinement-box-enabled'] = byId('refinement-box-enabled').checked;
  values.model_chosen = modelChosen[''];
  values.backend_default = BACKEND_DEFAULT_VERSION;
  values.schedule = byId('schedule-fields').hidden ? [] : [...byId('schedule').children].map(row => ({
    time_s: row.querySelector('input[name="time_s"]').value, ml_min: row.querySelector('input[name="ml_min"]').value,
  }));
  values.saved_at = Date.now();
  const all = storedConditions();
  all[projectName(documentState) ?? ''] = values;
  const kept = Object.entries(all).sort(([, a], [, b]) => (b.saved_at ?? 0) - (a.saved_at ?? 0)).slice(0, conditionProjects);
  try { localStorage.setItem(conditionsKey, JSON.stringify(Object.fromEntries(kept))); } catch { /* Conditions still work for this page. */ }
}

function restoreConditions(source) {
  const values = storedConditions()[projectName(source) ?? ''];
  if (!values) return false;
  const set = (id) => {
    const element = byId(id);
    if (typeof values[id] !== 'string') return;
    if (element.tagName === 'SELECT' && ![...element.options].some(option => option.value === values[id])) return;
    element.value = values[id];
  };
  for (const id of ['fluid', 'rho', 'mu', 'temperature', 'reference-pressure', 'humidifier-temperature', 'inlet-condition', 'inlet-flow-basis', 'inlet-flow-ref', 'pemfc-area', 'pemfc-current', 'pemfc-target-lambda']) set(id);
  showInletUnits('', values['inlet-unit']);
  for (const id of ['inlet-value', 'outlet-mode', 'outlet-pressure', 'mode', 'flow-model', 'convection-scheme', 'end-time', 'time-step-mode',
    'time-step', 'save-mode', 'save-start', 'save-video-seconds', 'save-video-fps', 'save-count', 'save-interval', 'mesh-size', 'mesh-method', 'width-cells', 'height-cells', 'preset-channel', 'boundary-layers', 'layer-thickness',
    'curvature-refinement', 'surface-refinement-target', 'refinement-box-level', ...boxCoordIds, 'outer-auto-role', 'ground-speed', 'gdl-thickness', 'gdl-layers', 'gdl-k-in', 'gdl-k-through', 'gdl-face']) set(id);
  byId('save-vorticity').checked = values['save-vorticity'] === true;
  byId('gdl-enabled').checked = values['gdl-enabled'] === true;
  byId('refinement-box-enabled').checked = values['refinement-box-enabled'] === true;
  slipRefs = new Set((Array.isArray(values['slip-refs']) ? values['slip-refs'] : []).filter(ref => planarFaces.has(ref)));
  freestreamRefs = new Set((Array.isArray(values['freestream-refs']) ? values['freestream-refs'] : []).filter(ref => planarFaces.has(ref)));
  movingGroundRefs = new Set((Array.isArray(values['moving-ground-refs']) ? values['moving-ground-refs'] : []).filter(ref => planarFaces.has(ref)));
  refineRefs = new Set((Array.isArray(values['refine-refs']) ? values['refine-refs'] : []).filter(ref => wallFaces.has(ref)));
  byId('refine-mirror').checked = values['refine-mirror'] !== false;
  byId('body-edge-refinement').checked = values['body-edge-refinement'] !== false;
  modelChosen[''] = values.model_chosen === true;
  // The GPU option is enabled only once the environment answers (showEnvironment).
  restoredBackend = typeof values['compute-backend'] === 'string' ? values['compute-backend'] : null;
  // GPU was the default before BACKEND_DEFAULT_VERSION 2, so a stored GPU then was usually not a choice.
  if (restoredBackend === 'gpu-pressure' && values.backend_default !== BACKEND_DEFAULT_VERSION) restoredBackend = null;
  if (restoredBackend && !byId('compute-backend').querySelector(`option[value="${restoredBackend}"]`)?.disabled) {
    byId('compute-backend').value = restoredBackend;
  }
  const schedule = Array.isArray(values.schedule) ? values.schedule.filter(row => row && typeof row === 'object') : [];
  resetSchedule('', schedule);
  showOutletFields('');
  showTransientFields('');
  showContourSaveFields('');
  sweepEstimate();
  updateInletEquivalent();
  updateConditionNotes('');
  showGdlFields();
  refreshFluidNote('');
  return true;
}

function restorePorts(found) {
  const roles = Object.keys(ports).filter(role => planarFaces.has(found?.[role]?.ref));
  if (!roles.length) return;
  for (const role of roles) ports[role].value = found[role].ref;
  const missing = Object.keys(ports).filter(role => !roles.includes(role));
  const moved = roles.some(role => found[role].match === 'moved');
  const generated = roles.every(role => found[role].match === 'generated');
  const names = roles.map(role => roleLabels[role]).join('·');
  byId('pick-status').textContent = (generated ? '사행 유로의 입·출구 연장부 끝 면을 자동 지정했습니다.' : moved
    ? '형상이 바뀌어 이전 ' + names + '와 같은 쪽을 향하는 가장 가까운 면으로 다시 지정했습니다. 3D 보기에서 확인하세요.'
    : '이전 ' + names + ' 선택을 유지했습니다.')
    + (missing.length ? ' ' + missing.map(role => roleLabels[role]).join('·') + '는 확실히 찾지 못했으니 다시 지정하세요.' : '');
  setActivePort(missing[0] ?? 'inlet');
  syncPorts();
  rememberPorts();
}

let domainBounds = null;

const domainCutEntry = sectionEntry(byId('domain-cut-fraction'), byId('domain-cut-location'), updateDomainSection);
function updateDomainSection() {
  const button = byId('domain-section');
  const controls = byId('domain-section-controls');
  if (!button || !controls) return;
  button.disabled = !domainBounds;
  if (!domainBounds) button.setAttribute('aria-pressed', 'false');
  const active = button.getAttribute('aria-pressed') === 'true';
  controls.hidden = !active;
  if (!active) {
    viewport?.setSection(-1, 0);
    return;
  }
  const axis = Number(byId('domain-cut-axis').value);
  const low = domainBounds[axis];
  const high = domainBounds[axis + 3];
  domainCutEntry.show('XYZ'[axis], low, high);
  viewport?.setSection(axis, low + (high - low) * domainCutEntry.fraction());
}

function clearDomain() {
  documentState = null;
  cadChannel = null;
  domainBounds = null;
  interiorBounds = null;
  byId('project-name-note').hidden = true;
  planarFaces = new Map();
  slipRefs = new Set();
  freestreamRefs = new Set();
  movingGroundRefs = new Set();
  refineRefs = new Set();
  wallFaces = new Map();
  viewport?.setRefinementBox(null);
  byId('domain-preview').hidden = true;
  byId('domain-volume').hidden = true;
  byId('domain-status').hidden = false;
  shownDomain = null;
  bodyShown = false;
  viewport?.setModel(null);
  updateDomainSection();
  renderFaceOptions();
  syncPorts();
}

function showDomain(domain, source) {
  cadVolume=domain.volume;
  if (!domain) throw new Error('3D CAD에서 절삭으로 유체 체적을 지정하거나 유체 체적이 있는 프로젝트를 여세요.');
  documentState = source;
  domainBounds = domain.bounds ?? null;
  interiorBounds = domain.interior_bounds_mm ?? null;
  wallFaces = new Map(domain.faces.filter(face => typeof face.ref === 'string' && face.wall_area_mm2 > 0)
    .map(face => [face.ref, face]));
  planarFaces = new Map(domain.faces.filter((face) =>
    typeof face.ref === 'string' && face.area_mm2 > 0 && Array.isArray(face.center_mm),
  ).map((face) => [face.ref, face]));
  const dimensions = domain.bounds.slice(3).map((value, axis) => format(value - domain.bounds[axis])).join(' × ');
  badge(byId('domain-volume'), formatVolume(domain.volume));
  byId('domain-volume').hidden = false;
  byId('domain-status').textContent = dimensions + ' mm (X × Y × Z) · ' + planarFaces.size + '개 선택 가능한 평면';
  if (domain.solids !== 1) {
    byId('domain-status').textContent += ' · 연결된 유체 체적 하나를 사용하세요.';
    documentState = null;
  } else if (planarFaces.size < 2) {
    byId('domain-status').textContent += ' · 입구와 출구에 쓸 평면이 두 개 필요합니다.';
  }
  renderFaceOptions();
  byId('pick-status').textContent = faceHelp;
  setActivePort('inlet');
  if (viewport) {
    byId('domain-preview').hidden = false;
    shownDomain = domain;
    bodyShown = false;
    viewport.setModel({domain});
    viewport.setFocus('domain');
    viewport.setView('iso');
    viewport.fit();
  }
  updateDomainSection();
  syncPorts();
}

let currentRevision = null;
async function loadDomain(source) {
  currentRevision = null;
  const version = ++domainVersion;
  clearDomain();
  byId('domain-status').textContent = 'CAD 모델 불러오는 중';
  if (!source || source.version !== 1 || !Array.isArray(source.operations)) {
    byId('domain-status').textContent = '3D CAD에서 유체 체적을 만든 뒤 유동해석 설정을 열거나 CAD 프로젝트를 여세요.';
    return;
  }
  try {
    const previous = previousPorts(source);
    const {domain, revision, ports: found, preferredPorts, serpentine} = await request('/api/flow/domain', previous ? {...source, previousPorts: previous} : source);
    if (version === domainVersion) {
      currentRevision = revision;
      const sizes = [serpentine?.channel, serpentine?.depth];
      cadChannel = sizes.every(value => value > 0) ? Math.min(...sizes) : null;
      showDomain(domain, source);
      byId('project-name-note').hidden = !documentState || Boolean(projectName(source)?.trim());
      if (documentState) {
        byId('preset-channel').value = '';
        const restored = restoreConditions(source);
        fillPresetChannel();
        restorePorts(preferredPorts ?? found);
        if (restored) byId('pick-status').textContent += ' 지난 해석 조건(유체·입구·솔버·메쉬)를 불러왔습니다.';
      }
      showProgress(shownRun);
      if (!chosen) refresh();
    }
  } catch (error) {
    if (version === domainVersion) byId('domain-status').textContent = error.message;
  }
}

function runLabel(run) {
  if (run.result_source === 'sample') return '컨투어 예시 · 시험용 데이터';
  const type = run.setup?.mesh_only || run.mesh_only
    ? (meshNames[run.mesh?.method ?? run.setup?.mesh_method ?? 'gmsh-tetra'])
    : run.setup?.mode === 'transient' ? '비정상 유동' : '정상 유동';
  const gpu = !run.mesh_only && run.setup?.compute_backend === 'gpu-pressure' ? ' · GPU 압력' : '';
  const sst = !run.mesh_only && run.setup?.flow_model === 'kOmegaSST' ? ' · 난류 SST' : '';
  const scheme = !run.mesh_only && run.setup?.convection_scheme === 'linearUpwind' ? ' · 2차 대류항' : '';
  const gdl = run.setup?.gdl ? ' · GDL ' + format(run.setup.gdl.thickness_mm, 'mm') : '';
  const inlet = inletSizeText(run.setup?.inlet);
  return (inlet ? inlet + ' · ' : '') + type + sst + scheme + gdl + gpu + ' · ' + format(run.setup?.mesh_mm, 'mm') + (run.source_mesh_id ? ' · 저장 메쉬 사용' : '');
}

// "입구 2 × 1 mm": what tells otherwise same-named design runs apart.
function inletSizeText(face, sides = rectangleSides(face)) {
  if (sides) return '입구 ' + sides.map(side => format(side)).join(' × ') + ' mm';
  return face?.area_mm2 > 0 ? '입구 ' + formatArea(face.area_mm2) : '';
}

function chooseRun(id, method) {
  if (method) {
    const url = new URL(location.href);
    if (id) url.searchParams.set('run', id);
    else url.searchParams.delete('run');
    if (url.href !== location.href) history[method](null, '', url);
  }
  if (id === chosen) return;
  chosen = id;
  logKey = '';
  logVersion++;
  showRun(null);
  runReads.abort();
  runReads = new AbortController();
  reportUiState();
}

// History cards: what was solved (shape), how (conditions) and what came out (results).
const meshShortNames = {'gmsh-tetra': '사면체', 'tetra-hxt': '사면체 HXT', 'hex-sweep': '육면체 스윕',
  'hex-dominant': '스윕+프리즘', 'snappy-hex': '헥스 도미넌트'};
let renamingRun = null;

const shortFluid = key => (fluidModels[key]?.name.match(/\((.+)\)/)?.[1]) ?? (key === 'custom' ? '직접 입력 유체' : key ?? '');

function runTitle(run) {
  return run.label || run.setup?.project_name || '이름 없는 실행';
}

function runWhen(run) {
  const date = new Date(run.created_at);
  if (Number.isNaN(date.valueOf())) return '';
  return (date.getMonth() + 1) + '/' + date.getDate() + ' ' + String(date.getHours()).padStart(2, '0') + ':'
    + String(date.getMinutes()).padStart(2, '0');
}

function shapeFacts(run) {
  const brief = run.brief ?? {};
  const setup = run.setup ?? {};
  const parts = [];
  const inlet = inletSizeText(setup.inlet, brief.inlet_sides_mm ?? undefined);
  if (inlet) parts.push(inlet);
  if (brief.volume_mm3 > 0) parts.push('체적 ' + formatVolume(brief.volume_mm3));
  const method = brief.mesh_method ?? setup.mesh_method;
  parts.push((meshShortNames[method] ?? '메쉬') + ' ' + format(setup.mesh_mm, 'mm')
    + (brief.cells > 0 ? ' · ' + formatCount(brief.cells) + '셀' : '')
    + (run.source_mesh_id ? ' (저장 메쉬)' : ''));
  return parts.join(' · ');
}

function conditionFacts(run) {
  const setup = run.setup ?? {};
  const brief = run.brief ?? {};
  if (run.mesh_only || setup.mesh_only) return '메쉬만 생성';
  const parts = [shortFluid(setup.fluid),
    (setup.mode === 'transient' ? '비정상' : '정상') + ' ' + (setup.flow_model === 'kOmegaSST' ? 'k-ω SST' : '층류')];
  if (brief.flow_ml_min > 0) parts.push(formatFlowRate(brief.flow_ml_min) + ' (' + format(brief.mean_speed_m_s, 'm/s') + ')');
  else if (setup.inlet_speed_m_s > 0) parts.push('입구 ' + format(setup.inlet_speed_m_s, 'm/s'));
  if (brief.re > 0) parts.push('Re ' + format(brief.re));
  if (setup.mode === 'transient' && setup.end_time_s > 0) parts.push(format(setup.end_time_s, 's') + '까지');
  if (setup.convection_scheme === 'linearUpwind') parts.push('2차 대류항');
  if (setup.gdl) parts.push('GDL ' + format(setup.gdl.thickness_mm, 'mm'));
  if (setup.compute_backend === 'gpu-pressure') parts.push('GPU');
  const processes = run.solver_settings?.processes;
  if (processes > 1) parts.push('CPU ' + processes + '코어 병렬');
  return parts.filter(Boolean).join(' · ');
}

// [text, tone]; the pressure drop leads because design comparisons rank by it.
function resultFacts(run) {
  const brief = run.brief;
  if (run.status === 'failed') return ['실패: ' + (run.error || '로그를 확인하세요.').split('\n')[0].slice(0, 140), 'error'];
  if (run.status === 'stopped') return ['사용자가 중지함', 'warning'];
  if (run.status === 'running') return ['진행 중 · ' + ({prepare: '준비', mesh: '메쉬 생성', convert: '메쉬 변환',
    checkMesh: '메쉬 검사', foamRun: '계산', postprocess: '후처리'}[stageShownAs(run.stage)] ?? run.stage ?? ''), ''];
  if (run.status === 'queued') return ['실행 대기 중', ''];
  if (run.result_source === 'sample') return ['컨투어 예시 · 시험용 데이터', ''];
  if (run.mesh_only || run.setup?.mesh_only) return [brief?.cells > 0 ? '메쉬 ' + formatCount(brief.cells) + '셀 생성' : '메쉬 생성 완료', ''];
  if (!brief) return ['결과 요약을 읽지 못했습니다. 실행을 열어 확인하세요.', 'warning'];
  const parts = ['ΔP ' + format(brief.pressure_drop_pa, 'Pa'), '최대 속도 ' + format(brief.max_speed_m_s, 'm/s')];
  if (brief.result_time_s > 0) parts.push(format(brief.result_time_s, 's') + ' 시점');
  if (brief.gdl_inflow_percent !== null && brief.gdl_inflow_percent !== undefined) parts.push('GDL 유입 ' + format(brief.gdl_inflow_percent, '%'));
  let tone = '';
  if (run.setup?.mode === 'steady') {
    parts.push(convergenceCell(brief));
    if (brief.stop_reason && !brief.steady_early_converged) parts.push(brief.stop_reason);
    if (brief.converged !== true) tone = 'warning';
  }
  if(run.note)parts.push(run.note.slice(0,100));
  if(run.actual_s) parts.push('실제 '+formatDuration(run.actual_s));
  if(run.predicted_s) parts.push('예상 '+formatDuration(run.predicted_s)+' · 신뢰도 '+(run.estimate_confidence||'낮음')
    +(run.prediction_error_pct!=null?' · 오차 '+format(run.prediction_error_pct,'%'):''));
  if (brief.current_solver === false) parts.push('이전 솔버 설정');
  return [parts.join(' · '), tone];
}

function historyFact(term, text, tone = '') {
  const row = document.createElement('div');
  const dt = document.createElement('dt');
  const dd = document.createElement('dd');
  dt.textContent = term;
  dd.textContent = text;
  if (tone) dd.dataset.tone = tone;
  row.append(dt, dd);
  return row;
}

function startRename(run, title) {
  renamingRun = run.id;
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 80;
  input.value = run.label || '';
  input.placeholder = run.setup?.project_name || '실행 이름';
  input.className = 'history-rename';
  input.setAttribute('aria-label', '실행 이름 (Enter 저장, Esc 취소)');
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    renamingRun = null;
    historyKey = '';
    if (save && input.value.trim() !== (run.label || '')) changeHistoryRun(run.id, 'label', {label: input.value});
    else refresh();
  };
  input.onkeydown = (event) => {
    event.stopPropagation();
    if (event.key === 'Enter') finish(true);
    else if (event.key === 'Escape') finish(false);
  };
  input.onblur = () => finish(true);
  input.onclick = event => event.stopPropagation();
  (title.closest("button") ?? title).replaceWith(input);
  input.focus();
  input.select();
}

// History search and filters: every search word must appear in the card's text or ID.
let historyRuns = [];
const isMeshRun = (run) => Boolean(run.mesh_only || run.setup?.mesh_only);
const PROBLEM_STATES = ['failed', 'stopped'];
const ACTIVE_STATES = ['queued', 'running'];

const marked = new Set(), collapsed = new Set(), cancelling = new Set();
const workFields = ['filter-project','filter-fluid','filter-mesh','filter-gdl','filter-result','min-cells','max-cells','date-from','date-to','group-mode','work-sort','keep-mode','star-only'];
const readWork = id => byId(id).type === 'checkbox' ? byId(id).checked : byId(id).value;
function reviewState(run) {
  if (run.setup?.mode !== 'steady' || !run.brief || run.mesh_only) return '';
  const text = convergenceCell(run.brief);
  return run.brief.converged ? '수렴' : text.startsWith('차압') ? '차압 안정' : text;
}
function matchExtra(run) {
  const s = run.setup||{}, n = run.brief?.cells;
  const date=new Date(run.created_at);
  const day=Number.isFinite(date.getTime()) ? new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,10) : '';
  return [['filter-project',s.project_name],['filter-fluid',s.fluid],['filter-mesh',s.mesh_method],
    ['filter-result',reviewState(run)],['filter-gdl',s.gdl?'yes':'no'],['keep-mode',run.keep?'yes':'no']]
    .every(([id,value]) => !readWork(id) || readWork(id) === value)
    && (!readWork('star-only') || run.star)
    && (!readWork('min-cells') || n >= +readWork('min-cells')) && (!readWork('max-cells') || n <= +readWork('max-cells'))
    && (!readWork('date-from') || day >= readWork('date-from')) && (!readWork('date-to') || day <= readWork('date-to'));
}
function fillChoices(runs) {
  for (const [id,key,title] of [['filter-project','project_name','프로젝트'],['filter-fluid','fluid','유체'],['filter-mesh','mesh_method','메쉬']]) {
    const choices = [...new Set(runs.map(r=>r.setup?.[key]).filter(Boolean))].sort();
    const select = byId(id), saved = select.value;
    if (select.dataset.values === JSON.stringify(choices)) continue;
    select.dataset.values = JSON.stringify(choices);
    select.replaceChildren(new Option(title + ' 전체',''), ...choices.map(v=>new Option(key==='fluid'?fluidNames[v]||v:key==='mesh_method'?meshNames[v]||v:v,v)));
    if (choices.includes(saved)) select.value = saved;
  }
}
async function manage(action, ids=[], fields={}) {
  try {
    await request('/api/flow/manage',{action,ids,...fields});
    if (action==='keep') marked.clear();
    historyKey='';
    await refresh();
  } catch (e) { alert(e.message); await refresh(); }
}
function workButton(label, click, title=label) {
  const b=node('button','quiet',label);
  b.type='button'; b.title=title; b.onclick=click;
  return b;
}
function pickCount() {
  for (const id of ['keep-picked','unkeep-picked']) byId(id).disabled = !marked.size;
  byId('keep-picked').textContent = '선택 보관' + (marked.size ? ' (' + marked.size + ')' : '');
}
for (const id of ['keep-picked','unkeep-picked']) byId(id).onclick=()=>manage('keep',[...marked],{value:id==='keep-picked'});
for (const id of workFields) byId(id).onchange=()=>{
  if(id==='work-sort') {
    historySort.key=readWork(id); historySort.ascending=false;
    if(historySort.key!=='date') byId('group-mode').value='all';
  }
  showHistory(historyRuns);
};
byId('filter-reset').onclick=()=>{
  for(const id of [...workFields,'history-search','history-kind','history-state']) {
    const el=byId(id);
    if(el.tagName==='SELECT') el.selectedIndex=0; else if(el.type==='checkbox') el.checked=false; else el.value='';
  }
  historySort.key='date';historySort.ascending=false;
  showHistory(historyRuns);
};
byId('extra-filters-toggle')?.addEventListener('click',()=>{
  const panel=byId('extra-filters-panel'), btn=byId('extra-filters-toggle');
  if(!panel||!btn)return;
  const open=panel.hidden;
  panel.hidden=!open;
  btn.setAttribute('aria-expanded',String(open));
  btn.textContent='상세 조건 '+(open?'▴':'▾');
});
let queueSignature='', liveEta=null;
function predictionText(r){
  if(!r.predicted_s)return '';
  return '최초 예상 '+formatDuration(r.predicted_s)+' · 신뢰도 '+(r.estimate_confidence||'낮음')
    +' (유사 기록 '+(r.similar_runs||0)+'건)'
    +(r.actual_s?' · 실제 '+formatDuration(r.actual_s):'')
    +(r.prediction_error_pct!=null?' · 오차 '+format(r.prediction_error_pct,'%'):'');
}
function renderQueue(queue,runs) {
  const {order=[],paused=false}=queue;
  const running=runs.filter(r=>r.status==='running');
  const waiting=order.map(id=>runs.find(r=>r.id===id)).filter(Boolean);
  for(const id of cancelling) if(!order.includes(id)) cancelling.delete(id);
  const cancel=byId('queue-cancel'), toggle=byId('queue-toggle');
  cancel.disabled=!cancelling.size;
  cancel.onclick=()=>{if(confirm('선택한 대기 작업 ' + cancelling.size + '건을 취소할까요?')) manage('cancel',[...cancelling]);};
  toggle.textContent=paused?'대기열 재개':'일시정지';
  toggle.onclick=()=>manage(paused?'resume':'pause');
  byId('queue-count').textContent='Queue · 실행 '+running.length+' / 대기 '+waiting.length+(paused?' · 일시정지':'');
  const queueBox=byId('work-queue-box'), idleChip=byId('queue-idle-chip');
  const queueActive=running.length>0||waiting.length>0||paused;
  if(queueBox) queueBox.hidden=!queueActive;
  if(idleChip){
    idleChip.hidden=queueActive;
    idleChip.textContent='대기열 0';
  }
  const rows=[...running,...waiting];
  let at=Date.now(), known=true, total=0;
  const move=(id,index)=>{
    if (!order.includes(id)) return;
    const next=order.filter(x=>x!==id); next.splice(index,0,id); manage('order',next);
  };
  const signature=JSON.stringify([order,rows.map(r=>[r.id,r.status,r.label])]);
  if(signature!==queueSignature){
    queueSignature=signature;
    byId('queue-list').replaceChildren(...rows.map(run=>{
      const id=run.id, i=order.indexOf(id), row=node('div','queue-row');
      if(i>=0){
        const box=node('input');box.type='checkbox';box.checked=cancelling.has(id);box.title='취소할 작업 선택';
        box.onchange=()=>{if(box.checked)cancelling.add(id);else cancelling.delete(id);cancel.disabled=!cancelling.size;};
        row.append(box,node('b','',String(i+1)));
        row.draggable=true;
        row.ondragstart=e=>e.dataTransfer.setData('text/plain',id);
        row.ondragover=e=>e.preventDefault();
        row.ondrop=e=>{e.preventDefault();move(e.dataTransfer.getData('text/plain'),i);};
      } else row.append(node('b','','실행 중'));
      const link=node('a','',runTitle(run));link.href='/flow?run='+id+'#run-progress';
      row.append(link,node('span','eta'));
      if(i>=0) for(const [label,to,title] of [['⇈',0,'맨 앞으로'],['↑',i-1,'위로'],['↓',i+1,'아래로']]){
        const b=workButton(label,()=>move(id,to),title);b.disabled=to<0||to>=order.length||to===i;row.append(b);
      }
      return row;
    }));
  }
  const labels=byId('queue-list').querySelectorAll('.eta');
  rows.forEach((r,i)=>{
    const active=r.status==='running';
    const elapsed=active?(Date.now()-Date.parse(r.started_at))/1000:0;
    const seconds=active && liveEta?.id===r.id && liveEta.at>Date.now() ? (liveEta.at-Date.now())/1000 : r.predicted_s-elapsed;
    known=known && seconds>0 && (active || !paused);
    if(seconds>0){at+=seconds*1000;total+=seconds;}
    labels[i].title=predictionText(r);
    const progress=active && solverStage?.id===r.id && r.stage==='foamRun'
      ? solverStage.text || (Number.isFinite(solverStage.pct)?format(solverStage.pct,'%'):'해석 중')
      : active ? (Number.isFinite(r.mesh_progress) && r.stage==='mesh'?'메쉬 '+format(r.mesh_progress,'%'):r.stage) : '';
    labels[i].textContent=(progress?progress+' · ':'')+(seconds>0?'약 '+formatDuration(seconds):'추정 중')+(known?' · '+runTimeFormat.format(at):'')+(r.predicted_s?' · 신뢰도 '+(r.estimate_confidence||'낮음'):'');
  });
  byId('queue-end').textContent=paused?'현재 실행은 계속됩니다. 재개 후 다음 작업을 시작합니다.':!rows.length?'등록된 작업 없음':
    known?'총 약 '+formatDuration(total)+' · '+runTimeFormat.format(at)+' 완료 예정':'시간을 추정할 자료가 부족합니다.';
}

function historyFilters() {
  return {
    work: workFields.map(readWork),
    words: byId('history-search').value.toLowerCase().split(/\s+/).filter(Boolean),
    kind: byId('history-kind').value,
    state: byId('history-state').value,
  };
}

function historyMatches(run, {words, kind, state}) {
  if (!matchExtra(run) || (['failed','running','queued','stopped'].includes(state) && run.status!==state)) return false;
  if (kind === 'mesh' ? !isMeshRun(run) : kind && (isMeshRun(run) || run.setup?.mode !== kind)) return false;
  if (state === 'complete' && run.status !== 'complete') return false;
  if (state === 'problem' && !PROBLEM_STATES.includes(run.status)) return false;
  if (state === 'active' && !ACTIVE_STATES.includes(run.status)) return false;
  if (!words.length) return true;
  const text = [runTitle(run), run.note, run.label, run.setup?.project_name, run.id, shapeFacts(run), conditionFacts(run),
    resultFacts(run)[0]].join(' ').toLowerCase();
  return words.every((word) => text.includes(word));
}

const DAY = new Intl.DateTimeFormat('ko-KR', {month: 'long', day: 'numeric', weekday: 'short'});
function runDay(run) {
  const date = new Date(run.created_at);
  return Number.isNaN(date.valueOf()) ? '날짜 없음' : DAY.format(date);
}

// One bulk action per view: failed and stopped runs to the deleted view, or the shown deleted runs for good.
function updateHistoryBulk(shown) {
  const button = byId('history-bulk');
  const archived = byId('archived-runs').checked;
  const targets = shown.filter((run) => archived ? !ACTIVE_STATES.includes(run.status) : PROBLEM_STATES.includes(run.status));
  button.hidden = !targets.length;
  button.className = archived ? 'secondary-button danger' : 'secondary-button';
  button.textContent = archived ? '표시된 ' + formatCount(targets.length) + '건 영구 삭제'
    : '실패·중지 ' + formatCount(targets.length) + '건 삭제';
  button.title = archived ? '메쉬·결과·로그 파일을 지웁니다. 되돌릴 수 없습니다.'
    : '삭제된 기록으로 옮깁니다. "삭제된 기록 보기"에서 복원할 수 있습니다.';
  button.onclick = async () => {
    if (archived && !confirm('삭제된 기록 ' + formatCount(targets.length)
      + '건의 메쉬·결과·로그 파일을 지웁니다. 되돌릴 수 없습니다. 계속할까요?')) return;
    button.disabled = true;
    notice('request-error', '');
    let failed = 0;
    for (const run of targets) {
      try {
        await request(runPath + '/' + run.id + '/' + (archived ? 'purge' : 'archive'), {});
        if (run.id === chosen) chooseRun(null, 'replaceState');
      } catch { failed += 1; }
    }
    button.disabled = false;
    if (failed) notice('request-error', formatCount(failed) + '건을 처리하지 못했습니다. 진행 중인 실행이 아닌지 확인하고 다시 시도하세요.');
    historyKey = '';
    await refresh();
    refreshStorage();
  };
}

let historyTab = 'solve';
const historyViews = ['list', 'details', 'medium', 'large'];
const historyViewKey = 'flowform-history-view-v1';
const historyView = byId('history-view');
const historyList = byId('history-list');

function setHistoryView(value) {
  historyView.value = value;
  historyList.dataset.view = value;
  showHistory(historyRuns);
}

let savedHistoryView;
try { savedHistoryView = localStorage.getItem(historyViewKey); } catch { /* Use the default. */ }
historyView.value = historyViews.includes(savedHistoryView) ? savedHistoryView : 'details';
historyList.dataset.view = historyView.value;
historyView.onchange = () => {
  try { localStorage.setItem(historyViewKey, historyView.value); } catch { /* Use it for this session. */ }
  setHistoryView(historyView.value);
};

let lastHistoryWheel = -Infinity;
historyList.addEventListener('wheel', event => {
  if (!event.ctrlKey || !event.deltaY) return;
  event.preventDefault();
  if (event.timeStamp - lastHistoryWheel < 160) return;
  lastHistoryWheel = event.timeStamp;
  const index = historyViews.indexOf(historyView.value);
  const next = Math.min(historyViews.length - 1, Math.max(0, index - Math.sign(event.deltaY)));
  if (next !== index) {
    historyView.value = historyViews[next];
    historyView.onchange();
  }
}, {passive: false});

function thumbnailImage(viewport, canvas) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return null;
  const output = document.createElement('canvas');
  const scale = Math.min(1, 256 / Math.max(width, height));
  output.width = Math.max(1, Math.round(width * scale));
  output.height = Math.max(1, Math.round(height * scale));
  const context = output.getContext('2d', {alpha: false});
  if (!context) return null;
  const cssColor = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  context.fillStyle = cssColor('--pair-bg', '#132136');
  context.fillRect(0, 0, output.width, output.height);
  if (!viewport.captureTo(context, 0, 0, output.width, output.height)) return null;
  return encodeThumbnail(output);
}

function encodeThumbnail(output) {
  const preferred = output.toDataURL('image/webp', 0.6);
  const type = preferred.startsWith('data:image/webp;') ? 'image/webp' : 'image/jpeg';
  let data = type === 'image/webp' ? preferred : output.toDataURL(type, 0.6);
  for (const quality of [0.45, 0.3, 0.2]) {
    if (data.length <= 20 * 1024) break;
    data = output.toDataURL(type, quality);
  }
  if (data.length > 20 * 1024) {
    const smaller = document.createElement('canvas');
    const scale = Math.sqrt((20 * 1024) / data.length) * 0.85;
    smaller.width = Math.max(1, Math.floor(output.width * scale));
    smaller.height = Math.max(1, Math.floor(output.height * scale));
    smaller.getContext('2d').drawImage(output, 0, 0, smaller.width, smaller.height);
    data = smaller.toDataURL(type, 0.3);
  }
  if (!data.startsWith('data:' + type + ';base64,')) throw new Error('이 브라우저에서 썸네일을 만들 수 없습니다.');
  if (data.length > 20 * 1024) throw new Error('썸네일을 15 KB 이하로 줄일 수 없습니다.');
  return data;
}

async function storeThumbnail(run, data, overwrite, signal) {
  const saved = await request(runPath + '/' + run.id + '/thumbnail', {data_url: data, overwrite}, signal);
  run.thumbnail = saved.thumbnail;
}

async function saveThumbnail(run, viewport, canvas, status) {
  if (run?.status !== 'complete' || run.archived || !viewport) return;
  try {
    const data = thumbnailImage(viewport, canvas);
    if (!data) return;
    status.textContent = '썸네일 저장 중…';
    await storeThumbnail(run, data, true);
    status.textContent = '썸네일을 저장했습니다.';
    await refresh();
  } catch (error) {
    status.textContent = error.message;
  }
}

const historyColumns = [
  {label: '미리보기', width: '64px'},
  {label: '이름', key: 'name'},
  {label: '상태', key: 'status', width: '74px'},
  {label: '모드', key: 'mode', width: '64px'},
  {label: '셀 수', key: 'cells', width: '76px'},
  {label: 'ΔP (Pa)', key: 'pressure', width: '72px'},
  {label: '최대 속도 (m/s)', key: 'speed', width: '98px'},
  {label: '날짜', key: 'date', width: '104px'},
  {label: '동작', width: '272px'},
];
let historySort = {key: 'date', ascending: false};

function historyValue(run, key) {
  const brief = run.brief;
  return ({
    name: runTitle(run), status: states[run.status]?.[0] ?? run.status,
    mode: isMeshRun(run) ? '메쉬' : run.setup?.mode === 'transient' ? '비정상' : '정상',
    cells: brief?.cells, pressure: brief?.pressure_drop_pa, speed: brief?.max_speed_m_s,
    date: Date.parse(run.created_at),
  })[key];
}

function historyOrder(a, b) {
  const {key, ascending} = historySort;
  const left = historyValue(a, key), right = historyValue(b, key);
  const missing = value => value == null || (typeof value === 'number' && !Number.isFinite(value));
  if (missing(left) || missing(right)) return Number(missing(left)) - Number(missing(right));
  const order = typeof left === 'number' ? left - right : left.localeCompare(right, 'ko', {numeric: true});
  return (ascending ? 1 : -1) * order;
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function historyThumbnail(run) {
  const thumb = node('span', 'run-thumb-wrap');
  thumb.dataset.thumbnailRun = run.id;
  const fallback = () => {
    thumb.textContent = isMeshRun(run) ? 'MESH' : 'CFD';
    thumb.title = run.status === 'complete'
      ? '표시할 썸네일이 없습니다. 완료 기록의 미리보기는 순차 생성됩니다.'
      : '완료된 실행에서 썸네일을 만들 수 있습니다.';
  };
  const version = run.thumbnail ?? historyCaptured.get(run.id);
  if (version) {
    const image = node('img', 'run-thumb');
    image.alt = '';
    image.loading = 'lazy';
    image.onerror = fallback;
    image.src = runPath + '/' + run.id + '/thumbnail?v=' + encodeURIComponent(version);
    thumb.append(image);
  } else {
    fallback();
  }
  return thumb;
}

const historyCaptured = new Map();
const historyThumbnailFailed = new Map();
const historyThumbnailProgress = byId('history-thumbnail-progress');
const historyThumbnailRebuild = byId('history-thumbnail-rebuild');
let historyThumbnailRuns = [];
let historyRebuildIds = new Set();
let historyCapture;
let historyCaptureCount = 0;
let historyCaptureCanvas;
let historyCaptureViewport;

function canRebuildThumbnail(run) {
  return run.status === 'complete' && isMeshRun(run) === (historyTab === 'mesh');
}

historyThumbnailRebuild.onclick = () => {
  historyThumbnailFailed.clear();
  historyCaptureCount = 0;
  historyRebuildIds = new Set(historyThumbnailRuns.filter(canRebuildThumbnail).map(run => run.id));
  syncHistoryCapture();
};

function canCaptureHistory() {
  return document.body.dataset.step === 'history' && !document.hidden
    && byId('work-lamp')?.dataset.state !== 'active'
    && !historyThumbnailRuns.some(run => ACTIVE_STATES.includes(run.status));
}

function syncHistoryCapture() {
  if (!canCaptureHistory()) historyCapture?.abort();
  else pumpHistoryThumbnails();
}

document.addEventListener('visibilitychange', syncHistoryCapture);
new MutationObserver(syncHistoryCapture).observe(document.body, {attributes: true, attributeFilter: ['data-step']});
document.addEventListener('DOMContentLoaded', () => setTimeout(() => {
  const lamp = byId('work-lamp');
  if (lamp) new MutationObserver(syncHistoryCapture).observe(lamp, {attributes: true, attributeFilter: ['data-state']});
}));

const thumbnailViews = {x: 'right', y: 'front', z: 'top'};

function sectionFraction(run, axis) {
  const index = 'xyz'.indexOf(axis);
  const {inlet, outlet} = run.setup ?? {};
  const sign = inlet?.normal?.[index];
  if (Math.abs(sign) > 0.95 && Math.abs((outlet?.normal?.[index] ?? 0) - sign) < 0.05) {
    // Ports on the same side can extend below the working plane of a flat channel.
    return sign < 0 ? 0.83 : 0.17;
  }
  return 0.5;
}

async function thumbnailSection(run, signal) {
  const mesh = isMeshRun(run);
  const url = runPath + '/' + run.id + (mesh ? '/mesh-preview?' : '/contour?field=speed&');
  const read = (axis, fraction = sectionFraction(run, axis)) =>
    request(url + new URLSearchParams({axis, fraction}), undefined, signal);
  const initial = await read('z');
  const bounds = initial.bounds_mm;
  const axes = [...'zyx'].sort((a, b) => {
    const span = axis => {
      const i = 'xyz'.indexOf(axis);
      return bounds[i + 3] - bounds[i];
    };
    return span(a) - span(b);
  });
  for (const axis of axes) {
    const cut = axis === 'z' ? initial : await read(axis);
    if ((mesh ? cut.section_edges : cut.polygons).length) return {cut, axis};
  }
  const axis = axes[0];
  return {cut: await read(axis, sectionFraction(run, axis) === 0.5 ? 0.42 : 0.5), axis};
}

function meshSectionThumbnail(cut, axis) {
  if (!cut.section_edges.length) throw new Error('표시할 메쉬 단면이 없습니다.');
  // Match the contour viewport's right, front and top views.
  const [u, v] = {x: [1, 2], y: [0, 2], z: [0, 1]}[axis];
  const output = node('canvas');
  output.width = 256;
  output.height = 154;
  const context = output.getContext('2d', {alpha: false});
  const cssColor = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  context.fillStyle = cssColor('--pair-bg', '#132136');
  context.fillRect(0, 0, output.width, output.height);
  const bounds = cut.bounds_mm;
  const scale = Math.min((output.width - 18) / (bounds[u + 3] - bounds[u]), (output.height - 18) / (bounds[v + 3] - bounds[v]));
  const x = point => output.width / 2 + (point[u] - (bounds[u] + bounds[u + 3]) / 2) * scale;
  const y = point => output.height / 2 - (point[v] - (bounds[v] + bounds[v + 3]) / 2) * scale;
  context.beginPath();
  for (const [start, end] of cut.section_edges) {
    const a = cut.points_mm[start], b = cut.points_mm[end];
    context.moveTo(x(a), y(a));
    context.lineTo(x(b), y(b));
  }
  context.lineWidth = 0.7;
  context.strokeStyle = cssColor('--mesh-thumb-line', '#89c8c6');
  context.stroke();
  return encodeThumbnail(output);
}

async function makeHistoryThumbnail(run, overwrite, signal) {
  const {cut, axis} = await thumbnailSection(run, signal);
  signal.throwIfAborted();
  if (!canCaptureHistory()) throw new DOMException('Paused', 'AbortError');
  if (isMeshRun(run)) {
    await storeThumbnail(run, meshSectionThumbnail(cut, axis), overwrite, signal);
    return;
  }
  const values = cut.values.filter(Number.isFinite).sort((a, b) => a - b);
  const high = values[Math.floor((values.length - 1) * 0.98)] || values.at(-1) || cut.maximum;
  const model = contourModel(cut, axis, null, 0, high);
  if (!model.domain) throw new Error('표시할 썸네일 형상이 없습니다.');
  if (!historyCaptureViewport) {
    const canvas = node('canvas', 'history-thumbnail-canvas');
    canvas.setAttribute('aria-hidden', 'true');
    document.body.append(canvas);
    try {
      historyCaptureViewport = createViewport(canvas, {inspectMesh: true});
    } catch (error) {
      canvas.remove();
      throw error;
    }
    historyCaptureCanvas = canvas;
  }
  historyCaptureViewport.setModel(model);
  historyCaptureViewport.setFocus('domain');
  historyCaptureViewport.setView(thumbnailViews[axis]);
  historyCaptureViewport.fit();
  const image = thumbnailImage(historyCaptureViewport, historyCaptureCanvas);
  if (!image) throw new Error('썸네일 캡처를 시작할 수 없습니다.');
  await storeThumbnail(run, image, overwrite, signal);
}

async function pumpHistoryThumbnails() {
  if (historyCapture || !canCaptureHistory()) return;
  const pending = historyThumbnailRuns.filter(run => run.status === 'complete' && !historyThumbnailFailed.has(run.id)
    && (historyRebuildIds.has(run.id) || !(run.thumbnail || historyCaptured.has(run.id))));
  historyThumbnailRebuild.disabled = Boolean(historyRebuildIds.size) || !historyThumbnailRuns.some(canRebuildThumbnail);
  if (!pending.length) {
    const failed = historyThumbnailFailed.size;
    historyThumbnailProgress.hidden = !failed && !historyCaptureCount;
    historyThumbnailProgress.textContent = '썸네일 ' + historyCaptureCount + '건 저장' + (failed ? ' · 미리보기 없음 ' + failed + '건' : '');
    historyThumbnailProgress.title = [...historyThumbnailFailed].map(([id, error]) => id + ' · ' + error).join('\n');
    return;
  }
  const run = pending[0];
  const controller = new AbortController();
  historyCapture = controller;
  historyThumbnailProgress.hidden = false;
  historyThumbnailProgress.textContent = '썸네일 만드는 중 ' + (historyCaptureCount + historyThumbnailFailed.size + 1) + '/' + (historyCaptureCount + historyThumbnailFailed.size + pending.length);
  try {
    await makeHistoryThumbnail(run, historyRebuildIds.has(run.id), controller.signal);
    historyRebuildIds.delete(run.id);
    historyCaptured.set(run.id, run.thumbnail);
    const displayed = historyList.querySelector('[data-thumbnail-run="' + run.id + '"]');
    if (displayed) displayed.replaceWith(historyThumbnail(run));
    historyCaptureCount++;
  } catch (error) {
    if (error.name !== 'AbortError') {
      historyThumbnailFailed.set(run.id, error.message);
      historyRebuildIds.delete(run.id);
    }
  } finally {
    historyCaptureViewport?.setModel(null);
    historyCapture = null;
    setTimeout(syncHistoryCapture, 160);
  }
}

function historyGroups(runs) {
  const groups = new Map();
  for (const run of runs) {
    const mode=readWork('group-mode'), s=run.setup||{};
    const key=mode==='project'?s.project_name||'프로젝트 없음':mode==='batch'?
      (s.flow_sweep_group?'유량 묶음 '+s.flow_sweep_group:s.refinement_group?'3단계 메쉬 '+s.refinement_group:'개별 실행'):
      mode==='all'?'전체':new Date(run.created_at).toLocaleDateString('en-CA');
    if(!groups.has(key)) groups.set(key,{label:mode==='date'?runDay(run):key,runs:[]});
    groups.get(key).runs.push(run);
  }
  const entries = [...groups.values()];
  return entries;
}

function historyDetails(groups) {
  const table = node('table', 'history-detail');
  table.setAttribute('aria-label', '실행 기록 자세히');
  const widths = node('colgroup');
  const head = table.createTHead().insertRow();
  for (const column of historyColumns) {
    const col = node('col');
    if (column.width) col.style.width = column.width;
    widths.append(col);
    const cell = node('th');
    cell.scope = 'col';
    if (!column.key) cell.textContent = column.label;
    else {
      const sorted = historySort.key === column.key;
      if (sorted) cell.setAttribute('aria-sort', historySort.ascending ? 'ascending' : 'descending');
      const button = node('button', 'quiet', column.label + (sorted ? (historySort.ascending ? ' ↑' : ' ↓') : ''));
      button.type = 'button';
      button.onclick = () => {
        historySort = {key: column.key, ascending: sorted ? !historySort.ascending : column.key !== 'date'};
        showHistory(historyRuns);
        historyList.querySelector('th[aria-sort] button')?.focus({preventScroll: true});
      };
      cell.append(button);
    }
    head.append(cell);
  }
  table.prepend(widths);
  for (const group of groups) {
    const body = table.createTBody();
    const banner = node('th', 'history-day');
    banner.append(workButton((collapsed.has(group.label)?'▸ ':'▾ ')+group.label+' · '+group.runs.length,()=>{
      if(collapsed.has(group.label))collapsed.delete(group.label);else collapsed.add(group.label);
      historyKey='';showHistory(historyRuns);
    }));
    banner.scope = 'rowgroup';
    banner.colSpan = historyColumns.length;
    body.insertRow().append(banner);
    if(collapsed.has(group.label))continue;
    for (const run of [...group.runs].sort(historyOrder)) {
      const row = body.insertRow();
      row.insertCell().append(historyThumbnail(run));
      const title = node('span', 'run-title', runTitle(run));
      title.title = runTitle(run);
      row.insertCell().append(historyOpen(run, title));
      const statusCell=row.insertCell();
      statusCell.append(historyBadge(run));
      if(reviewState(run))statusCell.append(node('div','subtle',reviewState(run)));
      if(run.note)row.cells[1].append(node('div','work-note',run.note));
      if(run.predicted_s)row.cells[1].append(node('div','work-note',predictionText(run)));
      const values = [historyValue(run, 'mode'), formatCount(run.brief?.cells),
        format(run.brief?.pressure_drop_pa), format(run.brief?.max_speed_m_s)];
      for (const value of values) {
        const cell = row.insertCell();
        cell.textContent = value;
        cell.title = value;
      }
      row.insertCell().append(historyTime(run));
      row.insertCell().append(historyActions(run, title));
    }
  }
  return table;
}

function showHistory(runs) {
  if (renamingRun) return;
  historyRuns = runs;
  const solveRuns = runs.filter((run) => !run.mesh_only);
  const meshRuns = runs.filter((run) => run.mesh_only);
  const solveCountEl = byId('history-solve-count');
  const meshCountEl = byId('history-mesh-count');
  if (solveCountEl) solveCountEl.textContent = formatCount(solveRuns.length);
  if (meshCountEl) meshCountEl.textContent = formatCount(meshRuns.length);
  const kindEl = byId('history-kind');
  if (kindEl) kindEl.hidden = historyTab === 'mesh';
  historyThumbnailRebuild.textContent = (historyTab === 'mesh' ? '메쉬' : '속력') + ' 단면 썸네일 갱신';
  const pool = historyTab === 'mesh' ? meshRuns : solveRuns;
  fillChoices(runs);
  const filters = historyFilters();
  for(const id of marked)if(!runs.some(r=>r.id===id))marked.delete(id);
  pickCount();
  const key = JSON.stringify([historyTab, historyView.value, historySort, byId('archived-runs').checked, chosen, compareIds, filters,
    runs.map((run) => [run.id, run.status, run.stage, run.label, run.note, run.keep, run.star, run.stop_requested, Boolean(run.brief), run.thumbnail])]);
  if (key === historyKey) return;
  historyKey = key;
  const shown = pool.filter((run) => historyMatches(run, historyTab === 'mesh' ? {...filters, kind: ''} : filters));
  const filtered = shown.length !== pool.length || filters.words.length || (historyTab !== 'mesh' && filters.kind) || filters.state;
  const empty = byId('history-empty');
  empty.hidden = shown.length > 0;
  empty.textContent = pool.length ? '조건에 맞는 기록이 없습니다. 검색어나 필터를 바꿔 보세요.'
    : byId('archived-runs').checked ? '삭제된 기록이 없습니다.'
      : historyTab === 'mesh' ? '저장된 메쉬 생성 기록이 없습니다.' : '저장된 유동해석 기록이 없습니다.';
  byId('history-count').textContent = filtered ? formatCount(pool.length) + '건 중 ' + formatCount(shown.length) + '건'
    : formatCount(pool.length) + '건';
  updateHistoryBulk(shown);
  const list = byId('history-list');
  const focused = list.contains(document.activeElement) && document.activeElement.dataset.run;
  const scroll = list.scrollTop;
  const groups = historyGroups(shown.sort(historyOrder));
  list.replaceChildren(...(historyView.value === 'details' && groups.length ? [historyDetails(groups)] : groups.map(group => {
    const section = node('section', 'history-group');
    const fold=workButton((collapsed.has(group.label)?'▸ ':'▾ ')+group.label+' · '+group.runs.length,()=>{
      if(collapsed.has(group.label)) collapsed.delete(group.label);else collapsed.add(group.label);
      historyKey='';showHistory(historyRuns);
    });
    section.append(fold); if(collapsed.has(group.label)) return section;
    const rows = node('ul', historyView.value === 'list' ? 'history-rows' : 'history-grid');
    rows.append(...group.runs.map(runCard));
    section.append(rows);
    return section;
  })));
  syncHistoryCapture();
  list.scrollTop = scroll;
  if (focused) [...list.querySelectorAll('button')].find((button) => button.dataset.run === focused)?.focus({preventScroll: true});
}

for (const tab of document.querySelectorAll('[data-history-tab]')) {
  tab.onclick = () => {
    historyTab = tab.dataset.historyTab;
    for (const btn of document.querySelectorAll('[data-history-tab]')) {
      btn.setAttribute('aria-selected', String(btn === tab));
    }
    showHistory(historyRuns);
  };
}

for (const id of ['history-search', 'history-kind', 'history-state']) {
  byId(id).addEventListener(id === 'history-search' ? 'input' : 'change', () => showHistory(historyRuns));
}

function historyOpen(run, ...children) {
  const button = node('button', 'run-open');
  button.type = 'button';
  button.dataset.run = run.id;
  button.setAttribute('aria-current', String(run.id === chosen));
  button.setAttribute('aria-label', runTitle(run) + ' 열기');
  button.disabled = Boolean(run.archived);
  button.append(...children);
  button.onclick = () => {
    chooseRun(run.id, 'pushState');
    navigateStep(run.status === 'complete' ? (isMeshRun(run) ? 'mesh' : 'results') : 'run');
    refresh();
  };
  return button;
}

function historyBadge(run) {
  const status = node('span', 'badge');
  badge(status, ...(states[run.status] ?? states.queued));
  return status;
}

function historyTime(run) {
  const when = node('time', '', runWhen(run));
  when.dateTime = run.created_at ?? '';
  when.title = runWhen(run) + ' · ' + run.id;
  return when;
}

function runCard(run) {
  const item = node('li', 'run-card');
  item.dataset.status = run.status;
  const title = node('span', 'run-title', runTitle(run));
  title.title = runTitle(run);
  const [result, tone] = resultFacts(run);
  const formatted = run.brief?.pressure_drop_pa;
  const res = node('span', 'run-inline-result', Number.isFinite(formatted) ? 'ΔP ' + format(formatted, 'Pa') : result);
  if (tone) res.dataset.tone = tone;
  res.title = result;
  const list = historyView.value === 'list';
  const contents = [title, historyBadge(run), res];
  if (list) contents.push(historyTime(run));
  else contents.unshift(historyThumbnail(run));
  item.append(historyOpen(run, ...contents), historyActions(run, title));
  return item;
}

function historyActions(run, title) {
  const actions = document.createElement('div');
  actions.className = 'history-actions';
  if (!run.archived) {
    const tick=node('input');tick.type='checkbox';tick.title='보관할 실행 선택';tick.checked=marked.has(run.id);
    tick.onchange=()=>{if(tick.checked)marked.add(run.id);else marked.delete(run.id);pickCount();};
    const note=workButton(run.note?'메모 ●':'메모',()=>{
      const text=prompt('연구 메모 (최대 2,000자)',run.note||'');
      if(text!==null)manage('note',[run.id],{text});
    },run.note||'연구 메모 작성');
    const tag=node('label','compare-pick');tag.append(tick,' 보관');
    actions.append(tag,workButton(run.star?'★':'☆',()=>manage('star',[run.id],{value:!run.star}),'즐겨찾기'),note);
    if(run.keep)actions.append(node('small','','보관'));
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'quiet';
    rename.textContent = '✎ 이름';
    rename.title = '실행 이름 바꾸기';
    rename.onclick = () => startRename(run, title);
    actions.append(rename);
    if (comparableRun(run)) {
      const pick = document.createElement('label');
      pick.className = 'compare-pick';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = compareIds.includes(run.id);
      box.onchange = () => setCompared(run.id, box.checked);
      pick.append(box, ' 비교');
      pick.title = 'Design Comparison (설계 비교) 표에 추가';
      actions.append(pick);
    }
  }
  const archive = document.createElement('button');
  archive.type = 'button';
  archive.textContent = run.archived ? '복원' : '삭제';
  archive.className = 'quiet';
  archive.title = run.archived ? '실행 기록으로 되돌립니다.' : '삭제된 기록으로 옮깁니다. 파일은 영구 삭제 전까지 남습니다.';
  archive.disabled = ['queued', 'running'].includes(run.status);
  archive.onclick = () => changeHistoryRun(run.id, run.archived ? 'restore' : 'archive', {});
  actions.append(archive);
  if (run.archived) {
    const purge = document.createElement('button');
    purge.type = 'button';
    purge.textContent = '영구 삭제';
    purge.className = 'danger';
    purge.disabled = archive.disabled;
    purge.onclick = () => {
      if (!confirm((run.label || run.setup?.project_name || run.id) + ' 실행의 메쉬·결과·로그 파일을 지웁니다. 되돌릴 수 없습니다. 계속할까요?')) return;
      changeHistoryRun(run.id, 'purge', {});
    };
    actions.append(purge);
  }
  return actions;
}

// Design comparison: chosen finished runs side by side (app.design_comparison).
const compareKey = 'flowform-design-compare-v1';
const compareLimit = 20; // app.COMPARE_LIMIT
const fluidNames = {...Object.fromEntries(Object.entries(fluidModels).map(([key, fluid]) => [key, fluid.name])),
  [CUSTOM_FLUID.key]: CUSTOM_FLUID.name};
let compareIds = [];
let compareRows = [];
let compareVersion = 0;
try {
  const saved = JSON.parse(localStorage.getItem(compareKey));
  if (Array.isArray(saved)) compareIds = saved.filter(id => /^[0-9a-f]{12}$/.test(id)).slice(0, compareLimit);
} catch { /* Start with an empty comparison. */ }

function comparableRun(run) {
  return run.status === 'complete' && !run.mesh_only && !run.setup?.mesh_only && run.result_source !== 'sample';
}

function setCompared(id, on) {
  if (on && !compareIds.includes(id)) {
    if (compareIds.length >= compareLimit) {
      notice('request-error', '설계 비교에는 실행을 ' + compareLimit + '개까지 넣을 수 있습니다. 다른 실행을 빼고 다시 고르세요.');
      historyKey = '';
      refresh();
      return;
    }
    compareIds = [...compareIds, id];
  } else if (!on) {
    compareIds = compareIds.filter(other => other !== id);
  }
  try { localStorage.setItem(compareKey, JSON.stringify(compareIds)); } catch { /* Kept for this page only. */ }
  historyKey = '';
  refresh();
  showDesignComparison();
}

let openPair;
byId('pair-open').onclick=()=>{
  const rows=compareRows.filter(r=>!r.error);
  if(rows.length!==2)return;
  openPair ??= pairedContours(request);
  openPair(rows.map(r=>({...r,statusLabel:convergenceCell(r),
    initialZ:sectionFraction(historyThumbnailRuns.find(item=>item.id===r.id)||{},'z')})));
};
async function showDesignComparison() {
  byId('pair-open').disabled=true;
  byId('pair-open').textContent='컨투어 비교 '+compareIds.length+'/2';
  const version = ++compareVersion;
  const out = byId('design-compare-data');
  const notes = byId('design-compare-notes');
  byId('design-compare-clear').disabled = !compareIds.length;
  setChartPublication(out, null);
  if (!compareIds.length) {
    compareRows = [];
    byId('design-compare-csv').disabled = true;
    byId('design-compare-pq-wrap').hidden = true;
    setChartPublication(byId('design-compare-pq-chart'), null);
    out.replaceChildren();
    notes.hidden = true;
    byId('design-compare-basis').hidden = true;
    return;
  }
  out.textContent = '비교할 결과 불러오는 중';
  let rows;
  try {
    rows = (await request('/api/flow/compare?ids=' + compareIds.join(','))).rows;
  } catch (error) {
    if (version === compareVersion) out.textContent = error.message;
    return;
  }
  if (version !== compareVersion) return;
  compareRows = rows;
  byId('pair-open').disabled=rows.length!==2 || rows.some(r=>r.error);
  const valid = rows.filter(row => !row.error);
  const base = valid[0];
  const hasChannel = valid.some(row => row.channel_width_mm != null);
  const hasManifold = valid.some(row => row.manifold);
  const pqShown = renderDpQChart(byId('design-compare-pq-chart'), valid, 700, 260, {
    onChartPublication: (svg, name, xLabel, xUnit, yLabel, yUnit, series, options) =>
      chartPublication(svg, base, name, xLabel, xUnit, yLabel, yUnit, series, options),
    onClearPublication: (svg) => setChartPublication(svg, null),
  });
  byId('design-compare-pq-wrap').hidden = !pqShown;
  chartPublication(out, base, 'design-comparison', 'Case', '', 'Pressure Drop', 'Pa',
    valid.map((row, index) => ({name: row.label || row.project_name || row.id, scatter: true,
      points: [[index + 1, row.pressure_drop_pa]]})), {integerX: true});
  const table = document.createElement('table');
  const header = table.createTHead().insertRow();
  for (const title of ['실행', '형상', ...(hasChannel ? ['유로 치수 (폭 / R)'] : []), '해석', '모델', 'GDL', '유체', '입구 유량 (mL/min)', '평균 속도 (m/s)', 'Re',
    '메쉬', '목표 길이 (mm)', '셀 수', '압력차 (Pa)', '기준 대비', ...(hasManifold ? ['채널 유량 CV (%)'] : []), '최대 속력 (m/s)', '최대 Ma', '수렴', '']) {
    const th = document.createElement('th');
    th.textContent = title;
    header.append(th);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    if (row === base) tr.className = 'current-run';
    const link = document.createElement('a');
    link.href = '/flow?run=' + row.id + '#results-title';
    link.textContent = row.label || row.project_name || shortRunId(row.id);
    link.title = row.id;
    tr.insertCell().append(link);
    if (row.error) {
      const cell = tr.insertCell();
      cell.colSpan = 16 + (hasChannel ? 1 : 0) + (hasManifold ? 1 : 0);
      cell.className = 'compare-error';
      cell.textContent = row.error;
    } else {
      const shape = [row.project_name, inletSizeText({area_mm2: row.inlet_area_mm2}, row.inlet_sides_mm),
        row.volume_mm3 > 0 ? '체적 ' + formatVolume(row.volume_mm3) : ''].filter(Boolean).join(' · ');
      const channelSize = row.channel_width_mm != null
        ? format(row.channel_width_mm, 'mm') + ' / ' + (row.turn_radius_mm > 0 ? 'R ' + format(row.turn_radius_mm, 'mm') : '직각')
        : '—';
      const cells = [
        [row.manifold ? row.manifold.toUpperCase() + '형 평행 유로' : '', shape].filter(Boolean).join(' · ') || '—',
        ...(hasChannel ? [channelSize] : []),
        row.mode === 'transient' ? '비정상 · ' + format(row.result_time_s, 's') : '정상',
        flowModelNames[row.flow_model] ?? row.flow_model ?? '—',
        row.gdl_thickness_mm == null ? '없음' : format(row.gdl_thickness_mm, 'mm') + ' · 유입 ' + format(row.gdl_inflow_percent, '%'),
        fluidNames[row.fluid] ?? row.fluid ?? '—',
        format(row.flow_ml_min), format(row.mean_speed_m_s),
        Number.isFinite(row.re) ? formatCount(Math.round(row.re)) : '—',
        meshNames[row.mesh_method] ?? row.mesh_method ?? '—', format(row.mesh_mm), formatCount(row.cells),
        format(row.pressure_drop_pa), compareChange(row, base, format),
        ...(hasManifold ? [format(row.channel_flow_cv_percent)] : []), format(row.max_speed_m_s),
        Number.isFinite(row.max_mach) ? format(row.max_mach) : '—',
        [convergenceCell(row), !row.steady_early_converged && row.stop_reason].filter(Boolean).join(' · '),
      ];
      for (const value of cells) tr.insertCell().textContent = value;
      const reIndex = hasChannel ? 9 : 8;
      const gdlIndex = hasChannel ? 5 : 4;
      const maxMaIndex = (hasChannel ? 15 : 14) + (hasManifold ? 1 : 0) + 1;
      if (reynoldsWarns(row)) tr.cells[reIndex].dataset.tone = 'warning';
      if (row.compressible_warning || (Number.isFinite(row.max_mach) && row.max_mach >= MACH_INCOMPRESSIBLE_LIMIT)) {
        tr.cells[maxMaIndex].dataset.tone = 'warning';
      }
      if (row.cad_revision) tr.cells[1].title = 'CAD 버전 ' + row.cad_revision;
      if (row.gdl_thickness_mm != null) tr.cells[gdlIndex].title = '투과도 면 방향 ' + format(row.gdl_permeability_in_plane_m2, 'm²')
        + ' · 두께 방향 ' + format(row.gdl_permeability_through_m2, 'm²');
    }
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '빼기';
    remove.setAttribute('aria-label', link.textContent + ' 비교에서 빼기');
    remove.onclick = () => setCompared(row.id, false);
    tr.insertCell().append(remove);
  }
  const meshes = [...new Set(valid.map(row => (meshNames[row.mesh_method] ?? row.mesh_method) + ' ' + format(row.mesh_mm, 'mm')))];
  const basis = byId('design-compare-basis');
  basis.textContent = '메쉬 조건: ' + (meshes.join(', ') || '—') + '. 메쉬 독립성은 각 실행의 3단계 계산에서 확인하세요. '
    + '입구 유량은 결과 시점에 입구를 지난 유량이고, Re는 그 유량과 입구 수력직경 기준입니다.';
  basis.hidden = !valid.length;
  out.replaceChildren(table);
  const messages = compareNotes(valid, {reynoldsWarns});
  if (pqShown) messages.push('ΔP–Q · 빈 원은 미수렴 또는 수렴 미확인입니다. 같은 유량의 중복점과 빈 원은 선으로 연결하지 않습니다.');
  notes.replaceChildren(...messages.map(text => Object.assign(document.createElement('li'), {textContent: text})));
  notes.hidden = !messages.length;
  byId('design-compare-csv').disabled = !valid.length;
}

function saveComparisonCsv() {
  const valid = compareRows.filter(row => !row.error);
  if (!valid.length) return;
  const now = new Date();
  const two = value => String(value).padStart(2, '0');
  const stamp = now.getFullYear() + two(now.getMonth() + 1) + two(now.getDate()) + '-' + two(now.getHours()) + two(now.getMinutes());
  const url = URL.createObjectURL(new Blob([buildComparisonCsv(valid)], {type: 'text/csv;charset=utf-8'}));
  const anchor = Object.assign(document.createElement('a'), {href: url, download: 'flowform-design-comparison-' + stamp + '.csv'});
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Wall parts of a Hex Dominant mesh (mesh.json layer_regions, cfd_case.snappy_layer_regions):
// "walls" is every flat wall together, "walls_curve_N" one curved wall each.
function layerRegionName(region) {
  const curve = /^walls_curve_(\d+)$/.exec(region.name);
  return curve ? '곡면 벽 ' + curve[1] + (region.center_mm ? ' (중심 ' + region.center_mm.map(v => format(v)).join(', ') + ' mm)' : '')
    : region.name === 'walls' ? '평면 벽' : region.name;
}
function layerRegionRows(mesh) {
  const regions = (mesh.layer_regions ?? []).filter(region => region.faces);
  if (regions.length < 2) return [];
  return regions.map(region => ['경계층 · ' + layerRegionName(region) + ' (평균 / 최소)',
    format(region.average) + ' / ' + (region.minimum == null ? '—' : formatCount(region.minimum)) + '층 · 면 ' + formatCount(region.faces)]);
}

function showRunFailure(run) {
  const panel = byId('run-error');
  panel.hidden = run?.status !== 'failed';
  if (panel.hidden) return;
  const failure = run.failure ?? {title: '실행 실패', message: run.error || '실행 중 오류가 발생했습니다.',
    log: logForStage[run.stage]};
  const key = JSON.stringify([run.id, failure]);
  if (panel.dataset.failure === key) return;
  panel.dataset.failure = key;
  byId('run-error-title').textContent = failure.title;
  byId('run-error-message').textContent = failure.message;
  const facts = byId('run-error-facts');
  facts.replaceChildren(...(failure.facts || []).map(text => {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
  }));
  facts.hidden = !facts.children.length;
  notice('run-error-advice', failure.advice || '');
  notice('run-error-excerpt', failure.excerpt || '');
  const button = byId('run-error-log');
  button.hidden = !run.logs?.includes(failure.log);
  button.dataset.log = button.hidden ? '' : failure.log;
  // Mesh-stage failures: go straight back to the conditions that make the mesh.
  const tab = failureSetupTab(run.stage);
  const setup = byId('run-error-setup');
  setup.hidden = !tab;
  setup.dataset.tab = tab ?? '';
  setup.dataset.gdl = String(Boolean(run.stage?.startsWith('gdl')));
  setup.textContent = setup.dataset.gdl === 'true' ? 'GDL 설정으로' : '메쉬 설정으로';
}

function failureSetupTab(stage) {
  // GDL face, thickness and layers all sit in the Mesh tab now.
  if (['mesh', 'convert', 'checkMesh', 'background', 'features', 'snappy', 'mergeWalls'].includes(stage)) return 'mesh';
  return stage?.startsWith('gdl') ? 'mesh' : null;
}

const runTimeFormat = new Intl.DateTimeFormat('ko-KR', {dateStyle: 'medium', timeStyle: 'short'});
const steadyIterationLimit = 2000;
const timingStorageKey = 'flowform-run-timing-v1';

function loadRunTiming(id) {
  if (!id) return {samples: []};
  try {
    const saved = JSON.parse(sessionStorage.getItem(timingStorageKey) ?? 'null');
    if (saved && saved.id === id && Array.isArray(saved.samples)) {
      saved.samples = saved.samples.filter(s => Number.isFinite(s?.at) && Number.isFinite(s?.progress));
      return saved;
    }
  } catch { /* sessionStorage may be unavailable. */ }
  return {id, samples: []};
}

function saveRunTiming() {
  if (!runTiming.id || !runTiming.samples.length) return;
  try {
    sessionStorage.setItem(timingStorageKey, JSON.stringify(runTiming));
  } catch { /* Ignore quota or storage restrictions. */ }
}

let runTiming = {samples: []};
// Latest solver progress for the solver stage card ({id, pct, text}), set by loadResiduals.
let solverStage = null;

function formatDuration(seconds) {
  let time = Math.max(0, Math.floor(seconds));
  const parts = [];
  for (const [size, label] of [[86400, '일'], [3600, '시간'], [60, '분'], [1, '초']]) {
    const count = Math.floor(time / size);
    time %= size;
    if (count) parts.push(formatCount(count) + label);
  }
  return parts.slice(0, 2).join(' ') || '0초';
}

function recordTimingSample(run, update, now) {
  if (runTiming.flow !== run.applied_ml_min) {
    runTiming.flow = run.applied_ml_min;
    runTiming.samples = [];
    saveRunTiming();
  }
  if (!update || !Number.isFinite(update.time)) return;
  const transient = run.setup.mode === 'transient';
  const current = update.diagnostics?.current;
  const progress = transient && current && !current.complete
    ? update.time - (current.delta_t ?? 0)
    : transient ? update.time : update.time - 1;
  const samples = runTiming.samples;
  if (samples.length && (progress <= samples.at(-1).progress || now <= samples.at(-1).at)) return;
  samples.push({at: now, progress});
  while (samples.length > 2 && samples[1].at < now - 60_000) samples.shift();
  saveRunTiming();
}

function showRunTiming(run, update) {
  if (runTiming.id !== run?.id) runTiming = loadRunTiming(run?.id);
  const active = run?.status === 'running';
  const terminal = ['complete', 'failed', 'stopped'].includes(run?.status);
  const now = Date.now();
  if (active) runTiming.lastRunningAt = now;
  const start = Date.parse(run?.started_at ?? run?.created_at);
  const finished = Date.parse(run?.finished_at);
  const elapsedUntil = active ? now : Number.isFinite(finished) ? finished : runTiming.lastRunningAt;
  notice('initial-prediction',active?predictionText(run):'');
  const panel = byId('run-timing');
  panel.hidden = !run || run.mesh_only || run.result_source === 'sample'
    || !Number.isFinite(start) || !Number.isFinite(elapsedUntil);
  if (panel.hidden) {
    notice('run-timing-note', '');
    return;
  }
  byId('run-elapsed').textContent = formatDuration((elapsedUntil - start) / 1000);
  byId('run-remaining-card').hidden = terminal;
  byId('run-finish-card').hidden = terminal && !Number.isFinite(finished);
  if (terminal) {
    if (Number.isFinite(finished)) {
      notice('run-timing-note', predictionText(run));
      byId('run-finish-label').textContent = run.status === 'complete' ? '실제 완료 시각' : '실제 종료 시각';
      byId('run-finish').textContent = runTimeFormat.format(finished);
    } else {
      notice('run-timing-note', '경과 시간은 마지막 진행 확인 시각 기준입니다.');
    }
    return;
  }

  byId('run-finish-label').textContent = '예상 완료 시각';
  byId('run-finish').textContent = '—';
  const remaining = byId('run-remaining');
  if (run.stop_requested || run.finish_requested || run.stage !== 'foamRun') {
    remaining.textContent = run.stop_requested ? '중지 요청됨' : run.finish_requested ? '결과 저장 중'
      : stageShownAs(run.stage) === 'postprocess' ? '후처리 중' : '솔버 시작 대기';
    notice('run-timing-note', '');
    return;
  }

  recordTimingSample(run, update, now);
  const first = runTiming.samples[0], last = runTiming.samples.at(-1);
  const windowMs = last && first ? last.at - first.at : 0;
  if (runTiming.samples.length < 2 || windowMs < 8_000 || now - last.at > 300_000) {
    remaining.textContent = '진행 속도 측정 중';
    notice('run-timing-note', '');
    return;
  }
  const transient = run.setup.mode === 'transient';
  if (!transient && update?.residuals) {
    runTiming.steadyTarget = steadyConvergenceIteration(update.residuals, run.setup.flow_model === 'kOmegaSST');
  }
  const predicted = !transient && Number.isFinite(runTiming.steadyTarget);
  const target = transient ? run.setup.end_time_s : predicted ? runTiming.steadyTarget : steadyIterationLimit;
  const baseRemainingMs = (target - last.progress) * windowMs / (last.progress - first.progress);
  const estimatedFinish = last.at + baseRemainingMs;
  const remainingMs = estimatedFinish - now;
  if (!(remainingMs > 0 && estimatedFinish <= 8.64e15)) {
    remaining.textContent = '완료 시각 계산 중';
    notice('run-timing-note', '');
    return;
  }
  liveEta={id:run.id,at:estimatedFinish};
  remaining.textContent = formatDuration(Math.ceil(remainingMs / 1000));
  byId('run-finish').textContent = runTimeFormat.format(estimatedFinish);
  notice('run-timing-note', transient
    ? '최근 해석 진행 속도로 추정한 솔버 완료 시각입니다. Δt와 계산 속도에 따라 달라집니다.'
    : predicted
      ? '최근 잔차 감소 추세로 예측한 수렴 시각입니다(약 ' + formatCount(target) + '회에서 잔차 기준 도달). 감소가 느려지면 늦어집니다.'
      : '잔차가 줄지 않고 있어 최대 2,000회 반복 기준으로 계산했습니다. 수렴하면 더 일찍 끝납니다.');
}

// Steady runs stop once every initial residual is below cfd_case's residualControl (p, U 1e-7;
// k, omega 1e-6 for k-ω SST). Fit log10 of the worst residual/tolerance ratio over the recent
// iterations; a falling line gives the iteration where it reaches 1. Returns null while the
// residuals are not falling (the timing then assumes the 2,000-iteration limit).
function steadyConvergenceIteration(rows, turbulent) {
  const tolerance = (name) => /^(k|omega)$/.test(name) ? (turbulent ? 1e-6 : null) : /^(p|U[xyz]?)$/.test(name) ? 1e-7 : null;
  const points = [];
  for (const row of rows) {
    let worst = -Infinity;
    for (const [name, value] of Object.entries(row)) {
      const limit = tolerance(name);
      if (limit && value > 0) worst = Math.max(worst, Math.log10(value / limit));
    }
    if (Number.isFinite(row.time) && Number.isFinite(worst)) points.push([row.time, worst]);
  }
  const recent = points.slice(-Math.max(20, Math.round(points.length * 0.3)));
  if (recent.length < 10) return null;
  const n = recent.length;
  const mx = recent.reduce((s, [x]) => s + x, 0) / n, my = recent.reduce((s, [, y]) => s + y, 0) / n;
  const sxx = recent.reduce((s, [x]) => s + (x - mx) ** 2, 0);
  const slope = recent.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0) / sxx;
  if (!(slope < 0)) return null;
  const last = recent.at(-1)[0];
  const now = my + slope * (last - mx);
  const end = now <= 0 ? last : last + now / -slope;
  return Math.min(steadyIterationLimit, Math.ceil(end));
}

// The server judges the drag of a long steady run (cfd_case.steady_advice); the user decides.
function showSteadyAdvice(run) {
  const advice = run?.steady_advice;
  const show = Boolean(advice && run.status === 'running' && run.stage === 'foamRun' && !run.finish_requested
    && !run.stop_requested && requestingFinish !== run.id && !adviceDismissed.has(run.id));
  byId('steady-advice').hidden = !show;
  if (show) byId('steady-advice-text').textContent = formatCount(advice.iteration) + '회를 계산했지만 최근 400회 동안 Cd가 '
    + format(advice.cd_band_percent, '%') + ' 폭으로 변하고 평균이 ' + format(advice.cd_drift_percent, '%')
    + ' 움직였습니다. 비정상 해석의 평균을 쓰는 것을 권장합니다.';
}

function showProgress(run) {
  showSteadyAdvice(run);
  const output = byId('open-run-output');
  output.hidden = run?.status !== 'complete';
  output.textContent = run?.mesh_only ? '생성 메쉬 보기' : '해석 결과 보기';
  output.onclick = () => navigateStep(run.mesh_only ? 'mesh' : 'results');
  const sample = run?.result_source === 'sample';
  const status = run?.status === 'complete' && run.finished_early ? ['조기 완료', 'success']
    : (states[run?.status] ?? states.queued);
  badge(byId('run-status'), ...(sample ? ['시험용 데이터', 'warning'] : status));
  byId('flow-stages').hidden = sample;
  byId('run-description').textContent = run
    ? runTitle(run) + ' · ' + runLabel(run)
    : '입구와 출구를 지정한 뒤 메쉬를 생성하거나 유동해석을 실행하세요.';
  const manage=byId('run-management');
  manage.hidden = !run;
  byId('stop-run').hidden=!run || !['running','queued'].includes(run.status);
  byId('stop-run').disabled=Boolean(run?.stop_requested || run?.finish_requested || (run && requestingFinish === run.id));
  byId('stop-run').textContent=run?.stop_requested ? '중지 요청됨' : run?.status==='queued' ? '대기 취소' : '해석 중단';
  const finish = byId('finish-run');
  finish.hidden = sample || run?.status !== 'running' || !['transient', 'steady'].includes(run.setup?.mode)
    || (run.stage !== 'foamRun' && !run.finish_requested);
  finish.disabled = Boolean(run?.finish_requested || run?.stop_requested || (run && requestingFinish === run.id));
  finish.textContent = run?.finish_requested ? '결과 저장 중' : '여기까지 계산하고 결과 보기';
  const saved=run?.setup?.cad_revision;
  byId('run-version').textContent=saved ? (run.setup.project_name || '')+' · CAD '+saved+
    (currentRevision && currentRevision!==saved?' · 현재 형상 버전과 다름':'') : '';
  const current = stages.findIndex((step) => step.dataset.stage === stageShownAs(run?.stage));
  const gridOnly = run?.setup?.mesh_only || run?.mesh_only;
  stages.forEach((step, index) => {
    let label = '대기';
    let state = '';
    if (run?.source_mesh_id && step.dataset.stage === 'mesh') {
      label = '저장 메쉬 사용';
      if (index < current || run.status === 'complete') state = 'done';
    } else if (gridOnly && index > 1) label = '생략';
    else if (run && (run.status === 'complete' || index < current)) [label, state] = ['완료', 'done'];
    else if (run && index === current && run.status === 'running') [label, state] = ['진행 중', 'active'];
    else if (run && index === current && run.status === 'failed') [label, state] = ['실패', 'error'];
    step.dataset.state = state;
    if (state === 'active') {
      // Mesh: % from the server's log reading (app.mesh_stage_progress). Solver: % of the end time
      // (transient) or the iteration count (steady, which stops early on convergence) from
      // loadResiduals. Other stages report no %, so they show a sliding bar.
      const stage = step.dataset.stage;
      const solver = stage === 'foamRun' && solverStage?.id === run.id ? solverStage : null;
      if (stage === 'mesh' && Number.isFinite(run.mesh_progress)) {
        label = setStageBar(step, run.mesh_progress);
      } else if (solver && Number.isFinite(solver.pct)) {
        label = setStageBar(step, solver.pct);
      } else {
        setStageBar(step, null);
        if (solver?.text) label += ' · ' + solver.text;
      }
    } else setStageBar(step);
    if (state === 'active') step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
    step.querySelector('small').textContent = label;
  });
  showRunTiming(run);
  showRunFailure(run);
}

// Bottom bar of a run stage card (flow.css #flow-stages li::after). pct: 0..100 fills the bar and
// returns the card label; null shows a sliding bar for stages without a %; undefined hides it.
function setStageBar(step, pct) {
  if (pct === undefined) {
    delete step.dataset.progress;
    step.style.removeProperty('--stage-progress');
    return '';
  }
  if (pct === null) {
    step.dataset.progress = 'busy';
    step.style.removeProperty('--stage-progress');
    return '진행 중';
  }
  const value = Math.max(0, Math.min(100, pct));
  step.dataset.progress = String(Math.round(value));
  step.style.setProperty('--stage-progress', `${value}%`);
  return `진행 중 · ${value < 10 ? Number(value.toFixed(1)) : Math.round(value)}%`;
}

function updateLogs(run) {
  const panel = byId('log-panel');
  const picker = byId('log-select');
  const logs = run?.logs ?? [];
  panel.hidden = !logs.length;
  if (!logs.length) return;
  const names = [...picker.options].map((option) => option.value);
  if (JSON.stringify(names) !== JSON.stringify(logs)) {
    const previous = picker.value;
    picker.replaceChildren(...logs.map((name) => new Option(name, name)));
    picker.value = (panel.open && logs.includes(previous) ? previous : null)
      ?? (logs.includes(logForStage[run.stage]) ? logForStage[run.stage] : logs.at(-1));
  }
  if (panel.open) showLog();
}

async function showLog() {
  const name = byId('log-select').value;
  const run = shownRun;
  if (!run?.logs?.includes(name)) return;
  const key = run.id + '/' + name + '/' + run.status;
  if (key === logKey && run.status !== 'running') return;
  const version = ++logVersion;
  if (key !== logKey) byId('log-text').textContent = '로그 불러오는 중';
  logKey = key;
  try {
    const value = await request(runPath + '/' + run.id + '/logs/' + encodeURIComponent(name));
    if (version === logVersion) byId('log-text').textContent = (value.truncated ? '최근 로그만 표시함\n\n' : '') + value.text;
  } catch (error) {
    if (version === logVersion) {
      byId('log-text').textContent = error.message;
      logKey = '';
    }
  }
}

function download(id, run, key, filename) {
  const link = byId(id);
  if (!link) return;
  link.hidden = !run?.files?.[key];
  if (link.hidden) link.removeAttribute('href');
  else link.href = runPath + '/' + run.id + '/' + filename;
}

// A boundary face region (mesh_preview patch_regions): one CAD face or one smooth wall area.
const regionKey = (patch, region) => patch + '#' + region;

function surfaceEdges(data, hidden = null, only = null) {
  const edges = new Map();
  const points = data.points_mm;
  for (const [patch, polygons] of Object.entries(data.patches)) {
    if (only && patch !== only) continue;
    const regions = data.patch_regions?.[patch] ?? [];
    for (const [order, polygon] of polygons.entries()) {
      if (hidden?.has(regionKey(patch, regions[order] ?? 0))) continue;
      for (let index = 0; index < polygon.length; index++) {
        const first = polygon[index];
        const next = polygon[(index + 1) % polygon.length];
        const start = Math.min(first, next), end = Math.max(first, next);
        const key = start * points.length + end;
        if (!edges.has(key)) edges.set(key, [...points[start], ...points[end]]);
      }
    }
  }
  return [...edges.values()];
}

function meshSurface(runId) {
  if (!meshSurfaceCache.has(runId)) {
    if (meshSurfaceCache.size >= 3) meshSurfaceCache.delete(meshSurfaceCache.keys().next().value);
    const load = request(runPath + '/' + runId + '/mesh-preview').then(data => ({
      data, wireframe: {bounds: data.bounds_mm, edges: surfaceEdges(data), truncated: data.truncated},
    })).catch(error => {
      if (meshSurfaceCache.get(runId) === load) meshSurfaceCache.delete(runId);
      throw error;
    });
    meshSurfaceCache.set(runId, load);
  }
  return meshSurfaceCache.get(runId);
}

async function wireframeForRun(runId) {
  try {
    return (await meshSurface(runId)).wireframe;
  } catch {
    return null;
  }
}

// Wall faces of the GDL contact: on the contact plane and inside the slab's
// footprint, the faces the solver couples (flow_setup.gdl_block, cfd_case.write_gdl).
function gdlContact(data, gdl) {
  const face = gdl?.face;
  const bounds = face?.plane_bounds_mm ?? face?.bounds_mm;
  if (!face?.normal || bounds?.length !== 6) return [];
  const axis = [0, 1, 2].reduce((best, i) => Math.abs(face.normal[i]) > Math.abs(face.normal[best]) ? i : best, 0);
  const plane = face.center_mm[axis];
  const tolerance = 1e-6 * Math.max(1, ...bounds.map(Math.abs));
  const points = data.points_mm;
  return (data.patches?.walls ?? []).filter(polygon => polygon.every(node => Math.abs(points[node][axis] - plane) <= tolerance)
    && [0, 1, 2].every(i => i === axis || (() => {
      const middle = polygon.reduce((sum, node) => sum + points[node][i], 0) / polygon.length;
      return middle >= bounds[i] - tolerance && middle <= bounds[i + 3] + tolerance;
    })()));
}

// Inlet, outlet and GDL contact faces for the contour overlay, as triangle positions
// pushed a hair outward along each face normal (boundary faces point out of the
// fluid) so they stay visible over a surface contour drawn on the same faces.
async function portsForRun(runId, gdl) {
  try {
    const {data} = await meshSurface(runId);
    const points = data.points_mm;
    const b = data.bounds_mm;
    const lift = 2e-3 * Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]);
    const faces = [];
    const groups = {inlet: data.patches?.inlet ?? [], outlet: data.patches?.outlet ?? [], gdl: gdlContact(data, gdl)};
    for (const [role, polygons] of Object.entries(groups)) {
      const positions = [];
      for (const polygon of polygons) {
        const normal = [0, 0, 0];
        polygon.forEach((node, index) => {  // Newell normal
          const [x0, y0, z0] = points[node], [x1, y1, z1] = points[polygon[(index + 1) % polygon.length]];
          normal[0] += (y0 - y1) * (z0 + z1); normal[1] += (z0 - z1) * (x0 + x1); normal[2] += (x0 - x1) * (y0 + y1);
        });
        const size = Math.hypot(...normal) || 1;
        const shift = normal.map(value => lift * value / size);
        const at = node => points[node].map((value, axis) => value + shift[axis]);
        for (let index = 1; index + 1 < polygon.length; index++) {
          positions.push(...at(polygon[0]), ...at(polygon[index]), ...at(polygon[index + 1]));
        }
      }
      if (positions.length) faces.push({id: role, positions, color: portColors[role]});
    }
    return faces;
  } catch {
    return [];
  }
}

// Boundary regions hidden in the mesh view, and the one picked for hiding.
const meshHidden = new Set();
let meshBodyOnly = false;  // External flow: the outer box hides the body in the whole-surface view.
let meshSelected = null;

function updateMeshFaceTools() {
  byId('mesh-hide-face').disabled = !meshSelected;
  byId('mesh-show-faces').disabled = !meshHidden.size;
  byId('mesh-face-status').textContent = meshSelected
    ? '선택: ' + meshFaceLabel(meshSelected) + (meshHidden.size ? ' · 숨긴 면 ' + meshHidden.size + '개' : '')
    : meshHidden.size ? '숨긴 면 ' + meshHidden.size + '개' : '면을 클릭해 선택한 뒤 숨기면 안쪽 형상을 볼 수 있습니다.';
}

function meshFaceLabel(key) {
  const [patch, region] = key.split('#');
  return ({inlet: '입구', outlet: '출구', walls: '벽'}[patch] ?? patch) + ' 면 ' + region;
}

function selectMeshFace(face) {
  meshSelected = face?.id && face.id !== 'section' ? face.id : null;
  meshViewport?.setSelection(meshSelected);
  updateMeshFaceTools();
}

function hideMeshFace() {
  if (!meshSelected) return;
  meshHidden.add(meshSelected);
  meshSelected = null;
  updateMeshFaceTools();
  loadMeshPreview(false);
}

function setMeshBodyOnly(on) {
  meshBodyOnly = on;
  byId('mesh-body-only').setAttribute('aria-pressed', String(on));
  if (byId('mesh-section').value) {
    byId('mesh-section').value = '';
    byId('mesh-section').dispatchEvent(new Event('change'));
  } else loadMeshPreview(true);
}

function showMeshFaces() {
  meshHidden.clear();
  updateMeshFaceTools();
  loadMeshPreview(false);
}

function meshModel(data, axis, surfaceWireframe, hidden = meshHidden) {
  if (data.binary) {
    const {pointsF32, triIndices, edgeIndices} = data;
    const positions = new Float32Array(triIndices.length * 3);
    for (let i = 0; i < triIndices.length; i++) {
      const p = triIndices[i] * 3;
      const o = i * 3;
      positions[o] = pointsF32[p];
      positions[o + 1] = pointsF32[p + 1];
      positions[o + 2] = pointsF32[p + 2];
    }
    const edgePositions = new Float32Array(edgeIndices.length * 3);
    for (let i = 0; i < edgeIndices.length; i++) {
      const p = edgeIndices[i] * 3;
      const o = i * 3;
      edgePositions[o] = pointsF32[p];
      edgePositions[o + 1] = pointsF32[p + 1];
      edgePositions[o + 2] = pointsF32[p + 2];
    }
    const flatNormal = axis === 'x' ? [1, 0, 0] : axis === 'y' ? [0, 1, 0] : axis === 'z' ? [0, 0, 1] : null;
    const faces = positions.length ? [{id: 'section', positions, color: gridColors.section, flatNormal}] : [];
    const bounds = [...data.bounds_mm];
    if (axis) {
      const coordinate = sectionAxes.indexOf(axis);
      bounds[coordinate] = bounds[coordinate + 3] = data.section_position_mm;
    }
    return {domain: faces.length ? {bounds, faces, edges: [], edgePositions} : null, wireframe: axis ? surfaceWireframe : null};
  }
  const points = data.points_mm;
  const faces = [];
  const triangles = (polygons) => {
    const positions = [];
    for (const polygon of polygons) {
      for (let index = 1; index + 1 < polygon.length; index++) {
        positions.push(...points[polygon[0]], ...points[polygon[index]], ...points[polygon[index + 1]]);
      }
    }
    return positions;
  };
  // Boundary faces grouped by region so one can be picked and hidden; hidden
  // regions are left out (meshHidden). A section shows its cells, plus the
  // faces behind it when "단면 뒤쪽 표면" is on (the server sends only those).
  const only = meshBodyOnly && !axis && data.patches?.body ? 'body' : null;
  for (const [patch, polygons] of Object.entries(data.patches ?? {})) {
    if (only && patch !== only) continue;
    const regions = data.patch_regions?.[patch] ?? [];
    const byRegion = new Map();
    for (const [order, polygon] of polygons.entries()) {
      const key = regionKey(patch, regions[order] ?? 0);
      if (hidden.has(key)) continue;
      if (!byRegion.has(key)) byRegion.set(key, []);
      byRegion.get(key).push(polygon);
    }
    for (const [key, group] of byRegion) faces.push({id: key, positions: triangles(group), color: gridColors[patch]});
  }
  if (axis && data.section?.length) faces.push({id: 'section', positions: triangles(data.section), color: gridColors.section});
  const sectionEdges = axis ? data.section_edges.map(([start, end]) => [...points[start], ...points[end]]) : [];
  const edges = axis ? [...sectionEdges, ...surfaceEdges(data, hidden)]
    : hidden.size || only ? surfaceEdges(data, hidden, only) : surfaceWireframe.edges;
  let bounds = [...data.bounds_mm];
  if (only) {
    bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const index of data.patches.body.flat()) points[index].forEach((value, i) => {
      bounds[i] = Math.min(bounds[i], value);
      bounds[i + 3] = Math.max(bounds[i + 3], value);
    });
  }
  if (axis) {
    const coordinate = sectionAxes.indexOf(axis);
    bounds[coordinate] = bounds[coordinate + 3] = data.section_position_mm;
  }
  return {domain: faces.length ? {bounds, faces, edges} : null, wireframe: axis ? surfaceWireframe : null};
}

const meshEntry = sectionEntry(byId('mesh-position'), byId('mesh-position-value'), () => {
  clearTimeout(previewTimer);
  loadMeshPreview(false);
});
const sliceFraction = () => meshEntry.fraction();

function showSlicePosition() {
  const axis = byId('mesh-section').value;
  const index = sectionAxes.indexOf(axis);
  if (meshBounds) meshEntry.show(axis.toUpperCase(), meshBounds[index], meshBounds[index + 3]);
}

let meshThumbnailRun;
let meshCaptureLines = [];
let meshThumbnailReady = false;
byId('mesh-thumbnail').onclick = () => {
  if (!meshThumbnailReady || document.body.dataset.step !== 'mesh') return;
  saveThumbnail(meshThumbnailRun, meshViewport, byId('mesh-canvas'), byId('mesh-thumbnail-status'));
};

async function fetchMeshSectionBinary(runId, axis, fraction, signal, draft = false) {
  const key = runId + ':' + axis + ':' + fraction;
  if (!draft && meshSliceCache.has(key)) {
    const cached = meshSliceCache.get(key);
    meshSliceCache.delete(key);
    meshSliceCache.set(key, cached);
    return cached;
  }
  const params = new URLSearchParams({axis, fraction, format: 'bin'});
  if (draft) params.set('draft', '1');
  const response = await fetch(runPath + '/' + runId + '/mesh-preview?' + params, {signal});
  if (!response.ok) {
    let message = '저장된 메쉬 단면을 읽을 수 없습니다.';
    try {
      const body = await response.json();
      if (body?.error) message = body.error;
    } catch {}
    throw new Error(message);
  }
  const {meta, buffer, dataOffset} = parseBinaryPayload(await response.arrayBuffer());
  let off = dataOffset;
  const pointsF32 = new Float32Array(buffer, off, meta.n_points * 3);
  off += pointsF32.byteLength;
  const triIndices = new Uint32Array(buffer, off, meta.n_tri_indices);
  off += triIndices.byteLength;
  const edgeIndices = new Uint32Array(buffer, off, meta.n_edge_indices);
  const data = {...meta, binary: true, pointsF32, triIndices, edgeIndices};
  if (!draft) {
    meshSliceCache.set(key, data);
    while (meshSliceCache.size > 220) {
      meshSliceCache.delete(meshSliceCache.keys().next().value);
    }
  }
  return data;
}

function stopMeshPreload() {
  meshPreloadAbort?.abort();
  meshPreloadAbort = null;
}

async function startMeshPreload() {
  stopMeshPreload();
  const axis = byId('mesh-section')?.value;
  if (readMeshSliceMode() !== 'preload' || !meshRunId || !['x', 'y', 'z'].includes(axis) || byId('mesh-clip')?.checked) return;
  const controller = new AbortController();
  meshPreloadAbort = controller;
  const curSlot = Math.round(sliceFraction() * (MESH_PRELOAD_STEPS - 1));
  const slots = Array.from({length: MESH_PRELOAD_STEPS}, (_, i) => i)
    .sort((a, b) => Math.abs(a - curSlot) - Math.abs(b - curSlot));
  const fracs = slots
    .map(s => s / (MESH_PRELOAD_STEPS - 1))
    .filter(f => !meshSliceCache.has(meshRunId + ':' + axis + ':' + f));
  let cursor = 0;
  const worker = async () => {
    while (cursor < fracs.length && !controller.signal.aborted) {
      const f = fracs[cursor++];
      try {
        await fetchMeshSectionBinary(meshRunId, axis, f, controller.signal, false);
      } catch {
        if (controller.signal.aborted) return;
      }
    }
  };
  await Promise.all([worker(), worker()]);
}

async function loadMeshPreview(resetView, {interactive = false} = {}) {
  if (!meshRunId || !meshViewport) return;
  if (!interactive) previewAbort?.abort();
  const controller = new AbortController();
  previewAbort = controller;
  const axis = byId('mesh-section').value;
  const fraction = sliceFraction();
  const clip = axis && axis !== 'quality' && byId('mesh-clip').checked;
  if (!interactive) {
    meshThumbnailReady = false;
    byId('mesh-thumbnail').disabled = true;
    notice('mesh-preview-status', axis ? '단면 계산 중' : '메쉬 불러오는 중');
  }
  const parameters = axis ? '?' + new URLSearchParams({axis, fraction, ...(clip ? {clip: 1} : {})}) : '';
  try {
    if (axis==='quality') {
      const [q,surface]=await Promise.all([request(runPath+'/'+meshRunId+'/quality-map',undefined,controller.signal),meshSurface(meshRunId)]);
      if(controller.signal.aborted) return;
      const bounds=surface.data.bounds_mm;
      const r=Math.max(...bounds.slice(3).map((v,i)=>v-bounds[i]))/220;
      const limit=Number(byId('quality-threshold').value);
      const shown=q.points.filter((_,i)=>q.angles[i]>limit);
      const positions=[];
      for (const [x,y,z] of shown) {
        positions.push(x-r,y-r,z,x+r,y-r,z,x,y+r,z,x,y-r,z-r,x,y-r,z+r,x,y+r,z);
      }
      const domain=positions.length?{bounds,edges:[],faces:[{id:'low',positions,color:[1,0.35,0.12,1]}]}:null;
      meshViewport.setModel({domain,wireframe:surface.wireframe});
      meshViewport.setFocus('domain');
      if(resetView) meshViewport.fit();
      const over=anglesOver(q.non_orthogonality,limit);
      notice('mesh-preview-status', '비직교각 ' + format(limit, '°') + ' 초과 ' + formatCount(over) + '셀'
        + (over > shown.length ? ' (가장 나쁜 ' + formatCount(shown.length) + '개 표시)' : '') + ' · 최대 ' + format(q.max_non_orthogonality_deg, '°'));
      meshThumbnailReady = Boolean(domain || surface.wireframe);
      byId('mesh-thumbnail').disabled = !meshThumbnailReady;
      byId('mesh-canvas').setAttribute('aria-label','비직교각 ' + limit + '도 초과 셀 위치');
      meshCaptureLines = ['실행 ' + shortRunId(meshRunId), '비직교각 ' + format(limit, '°') + ' 초과 · ' + formatCount(over) + '셀'];
      return;
    }
    let data, wireframe;
    const draftMode = interactive && readMeshSliceMode() === 'fast';
    if (axis) {
      [data, wireframe] = await Promise.all([
        clip
          ? request(runPath + '/' + meshRunId + '/mesh-preview' + parameters, undefined, controller.signal)
          : fetchMeshSectionBinary(meshRunId, axis, fraction, controller.signal, draftMode),
        wireframeForRun(meshRunId),
      ]);
      lastMeshWireframe = wireframe;
    } else {
      ({data, wireframe} = await meshSurface(meshRunId));
      lastMeshWireframe = wireframe;
    }
    if (controller.signal.aborted) return;
    meshBounds = data.bounds_mm;
    if (axis) showSlicePosition();
    const model = meshModel(data, axis, wireframe);
    meshViewport.setModel(model);
    if (model.domain || model.wireframe) {
      meshViewport.setFocus('domain');
      if (resetView) {
        meshViewport.setView('iso');
        meshViewport.fit();
      }
    }
    meshThumbnailReady = Boolean(model.domain || model.wireframe);
    byId('mesh-thumbnail').disabled = !meshThumbnailReady;
    const canvas = byId('mesh-canvas');
    const counts = data.cell_counts;
    const label = counts?.hexahedra ? ((counts.tetrahedra || counts.prisms) ? '혼합 메쉬' : '육면체 메쉬') : '사면체 메쉬';
    const cellCount = Object.values(counts ?? {}).reduce((sum, count) => sum + count, 0);
    const placement = axis ? '단면 ' + axis.toUpperCase() + ' = ' + captureLength(data.section_position_mm) : '전체 표면';
    meshCaptureLines = ['실행 ' + shortRunId(meshRunId), [label, placement, cellCount ? '전체 ' + formatCount(cellCount) + '셀' : ''].filter(Boolean).join(' · ')];
    canvas.setAttribute('aria-label', axis
      ? label + ' 단면, ' + meshEntry.label() : '입구·출구·벽 ' + label + ' 표면');
    let message = '';
    if (!model.domain) message = '현재 위치를 지나는 메쉬 셀이 없습니다.';
    else if (axis) message = '단면의 메쉬 셀 ' + formatCount(data.section_cells) + '개';
    if (axis && wireframe) message += ' · 전체 외곽 와이어프레임';
    if (data.truncated || wireframe?.truncated) message += (message ? ' · ' : '') + '화면에 메쉬의 일부를 표시합니다.';
    notice('mesh-preview-status', message);
  } catch (error) {
    if (controller.signal.aborted) return;
    meshViewport.setModel(null);
    notice('mesh-preview-status', error.message);
  }
}

function showMeshPreview(run) {
  const next = run?.files?.mesh ? run.id : null;
  meshThumbnailRun = next && run.mesh_only && run.status === 'complete' ? run : null;
  byId('mesh-thumbnail').hidden = !meshThumbnailRun;
  if (next === meshRunId) return;
  meshRunId = next;
  meshThumbnailReady = false;
  byId('mesh-thumbnail').disabled = true;
  byId('mesh-thumbnail-status').textContent = '';
  meshBounds = null;
  meshHidden.clear();
  meshBodyOnly = false;
  byId('mesh-body-only').setAttribute('aria-pressed', 'false');
  meshSelected = null;
  updateMeshFaceTools();
  previewAbort?.abort();
  clearTimeout(previewTimer);
  stopMeshPreload();
  stopMeshSweep();
  meshSweepExporting?.abort();
  meshSliceBusy = false;
  meshSliceQueued = false;
  meshSliceCache.clear();
  lastMeshWireframe = null;
  meshViewport?.setModel(null);
  notice('mesh-preview-status', '');
  byId('mesh-preview').hidden = !meshRunId;
  if (!meshRunId) return;
  if (!meshViewport) {
    try {
      meshViewport = createViewport(byId('mesh-canvas'), {
        inspectMesh: true, captureFrames: true, onPick: selectMeshFace, captureName: 'Mesh',
        captureDetails: () => ({title: 'Mesh (메쉬)', lines: meshCaptureLines, id: meshRunId,
          project: shownRun?.label || shownRun?.setup?.project_name}),
      });
      const wireSlider = byId('mesh-wireframe-opacity');
      if (wireSlider) meshViewport.setWireframeOpacity(Number(wireSlider.value) / 100);
    } catch {
      byId('mesh-preview').hidden = true;
      notice('mesh-preview-status', '이 브라우저에서 3D 메쉬 보기를 열 수 없습니다.');
      return;
    }
  }
  byId('mesh-section').value = '';
  byId('mesh-position').value = 500;
  byId('mesh-slice').hidden = true;
  byId('quality-threshold-field').hidden = true;
  byId('mesh-section-view').hidden = true;
  byId('mesh-patch-key').hidden = false;
  loadMeshPreview(true);
}

function showMesh(run) {
  showMeshPreview(run);
  const mesh = run?.mesh;
  const card = byId('mesh-results');
  const wasHidden = card.hidden;
  card.hidden = !mesh && !run?.files?.case && !run?.files?.mesh;
  byId('mesh-empty-step').hidden = !card.hidden;
  // Gmsh meshes from domain.msh; Hex Dominant from its OpenFOAM polyMesh (mesh_quality.polymesh_quality).
  // Read when the Mesh step is open (navigateStep).
  qualityWanted = run?.files?.msh || (run?.mesh?.method === 'snappy-hex' && run.files?.mesh) ? run.id : '';
  meshCheckWanted = mesh?.coverage ? run.id : '';
  byId('mesh-body-only').hidden = !(mesh?.has_body && mesh.method === 'snappy-hex');
  if (!qualityWanted || document.body.dataset.step === 'mesh') loadQuality(qualityWanted);
  if (!meshCheckWanted || document.body.dataset.step === 'mesh') loadMeshCheck(meshCheckWanted);
  if (card.hidden) return;
  if (wasHidden && location.hash === '#mesh-results') card.scrollIntoView();
  download('mesh-link', run, 'msh', 'domain.msh');
  download('quality-link', run, 'quality', 'orthogonal-quality.csv');
  download('mesh-case-link', run?.mesh_only && run.status === 'complete' ? run : null, 'case', 'case.zip');
  const faces = mesh?.patch_faces;
  const quality = mesh?.orthogonal_quality;
  const isHex = mesh?.method === 'hex-sweep';
  // Gmsh meshes record orthogonality (cos of the angle); Hex Dominant the checkMesh angle.
  const maxAngle = quality ? Math.acos(Math.min(1, Math.max(0, quality.min))) * 180 / Math.PI
    : mesh?.max_non_orthogonality_deg;
  const readouts = byId('mesh-quality-summary');
  readouts.hidden = !mesh;
  byId('mesh-details').hidden = !mesh;
  if (mesh) {
    const measurements = [
      ['Total Cells (전체 셀)', formatCount(mesh.cells)],
      mesh.layers ? ['Boundary Layers (경계층 평균)', format(mesh.layers.average) + ' / ' + formatCount(mesh.boundary_layers) + '층',
        mesh.layers.minimum != null ? '최소 ' + formatCount(mesh.layers.minimum) + '층' : '']
        : ['Nodes (절점)', formatCount(mesh.nodes)],
    maxAngle != null ? ['Non-orthogonality (최대 비직교각)', format(maxAngle, '°')]
        : ['Inlet Area (입구 면적)', formatArea(mesh.inlet_area_mm2)],
    ];
    readouts.replaceChildren(...measurements.map(readoutCard));
  }
  const rows = mesh ? [
    ['Mesh Method (메쉬 방식)', meshNames[mesh.method] || mesh.method],
    [isHex ? 'Hex Cells (육면체 셀)' : 'Total Cells (전체 셀)', formatCount(mesh.cells)],
    ...(mesh.cell_types ? [[mesh.cell_types.polyhedra != null ? '육면체 / 삼각기둥 / 다면체' : '육면체 / 삼각기둥',
      [mesh.cell_types.hexahedra, mesh.cell_types.prisms, ...(mesh.cell_types.polyhedra != null ? [mesh.cell_types.polyhedra] : [])].map(formatCount).join(' / ')]] : []),
    ...(mesh.layers ? [['벽 경계층 (요청 / 평균 / 두께)', formatCount(mesh.boundary_layers) + ' / ' + format(mesh.layers.average) + '층 / '
      + format(mesh.layers.thickness_m * 1000, 'mm') + ' (목표의 ' + format(mesh.layers.thickness_percent, '%') + ')'
      + (mesh.first_layer_mm ? ' · 첫 층 ' + format(mesh.first_layer_mm, 'mm') : '')
      + (mesh.layer_thickness_mm ? ' · 지정 전체 ' + format(mesh.layer_thickness_mm, 'mm') : ' · 자동')],
      // Average layers over requested layers: wall faces snappyHexMesh left bare pull it down.
      ...(mesh.boundary_layers ? [['Layer Coverage (경계층 달성률)', format(100 * mesh.layers.average / mesh.boundary_layers, '%')
        + ' (평균 층수 / 요청 층수, 근사)']] : [])] : []),
    ...(mesh.curvature_refinement != null ? [['곡면 세분화', mesh.curvature_refinement ? formatCount(mesh.curvature_refinement) + '단계 (곡면 셀 1/' + 2 ** mesh.curvature_refinement + ')' : '끔']] : []),
    ...(shownRun?.setup?.body_edge_refinement ? [['물체 모서리 보강', '켬 (모서리 한 단계 더 세분화)']] : []),
    ...layerRegionRows(mesh),
    ['절점', formatCount(mesh.nodes)],
    ['입구 면적', formatArea(mesh.inlet_area_mm2)],
    ['출구 면적', formatArea(mesh.outlet_area_mm2)],
    ['입구 / 출구 / 벽 메쉬면', [faces?.inlet, faces?.outlet, faces?.walls].map(formatCount).join(' / ')],
    ...(maxAngle != null ? [['최대 비직교각', format(maxAngle, '°') + ' (20° 이하 보정 불필요 · 70° 초과 checkMesh 불합격)']] : []),
    ...(quality ? [['직교 품질 평균 (cos 비직교각)', formatOrthogonality(quality.average)]]
      : [['최소 메쉬 품질 (SICN)', format(mesh.quality_min_sicn)]]),
  ] : [];
  // Rows a mesh kind does not record (e.g. Gmsh-only figures for Hex Dominant) are left out.
  byId('mesh-data').replaceChildren(...rows.filter(([, value]) => !/^[—\s/]+$/.test(value))
    .map(([term, value]) => description(term, value)));
  // The overall average hides a wall part with no layers (e.g. a small cylinder): say where.
  // An external-flow mesh has its own verdict table (loadMeshCheck).
  const bare = (mesh?.coverage ? [] : mesh?.layer_regions ?? []).filter(region => region.faces && region.minimum === 0);
  // An imported body can have dozens of such faces; name a few and leave the rest to the details below.
  const bareNames = bare.slice(0, 3).map(layerRegionName).join(', ')
    + (bare.length > 3 ? ` 외 ${bare.length - 3}개 (전체는 아래 Mesh Details)` : '');
  const layerNote = byId('mesh-layer-note');
  layerNote.dataset.tone = bare.length ? 'warning' : '';
  layerNote.hidden = !mesh?.layers;
  layerNote.textContent = !mesh?.layers ? ''
    : (bare.length ? '경계층이 빠진 면이 있는 벽: ' + bareNames + '. 목표 길이를 줄이거나 곡면 세분화를 올려 보세요. ' : '')
      + '경계층은 첫 층이 ' + format(mesh.first_layer_mm, 'mm') + '로 얇아 전체 표면 보기에서는 벽 선에 묻힙니다. 메쉬 표시를 X/Y/Z 단면으로 바꾸고 단면 정면에서 확대해 보세요.';
  byId('mesh-note').textContent = run.setup?.mesh_only || run.mesh_only
    ? 'OpenFOAM 메쉬 검사는 해석 실행 시 진행됩니다.' : '';
}

function chartPublication(host, run, name, xLabel, xUnit, yLabel, yUnit, series, options = {}) {
  const project = run?.label || run?.setup?.project_name || run?.project_name;
  const {panel, ...axes} = options;
  setChartPublication(host, {name, project, id: run?.id, xLabel, xUnit,
    panels: [{yLabel, yUnit, series, ...panel}], ...axes});
}

function drawChart(profile) {
  const chart = byId('velocity-chart');
  const axis = byId('chart-axis').value;
  const xKey = axis + '_m';
  const points = (profile ?? []).filter((point) => Number.isFinite(point[xKey]) && Number.isFinite(point.speed_m_s));
  if (!points.length) {
    chart.hidden = true;
    setChartPublication(chart, null);
    byId('chart-note').textContent = '표시할 셀 표본이 없습니다.';
    return;
  }
  chart.hidden = false;
  const locations = points.map((point) => point[xKey] * 1000);
  let min = Math.min(...locations);
  let max = Math.max(...locations);
  if (min === max) {
    const pad = Math.max(Math.abs(min) * 0.05, 0.001);
    min -= pad;
    max += pad;
  }
  const xTicks = niceTicks(min, max, 8);
  const yTicks = niceTicks(0, Math.max(...points.map((point) => point.speed_m_s)) || 1, 6);
  [min, max] = [xTicks[0], xTicks.at(-1)];
  const speedMax = yTicks.at(-1);
  const top = 20, bottom = 251, left = 101, right = 647;
  const projectX = (x) => left + (x - min) / (max - min) * (right - left);
  const projectY = (y) => bottom - y / speedMax * (bottom - top);
  const line = (x1, y1, x2, y2, className) => svgNode('line', {x1, y1, x2, y2, class: className});
  const nodes = [];
  for (const xValue of xTicks) {
    const x = projectX(xValue);
    nodes.push(line(x, top, x, bottom, 'grid-line'));
    nodes.push(svgNode('text', {x, y: 276, 'text-anchor': 'middle'}, formatDisplayNumber(xValue)));
  }
  for (const yValue of yTicks) {
    const y = projectY(yValue);
    nodes.push(line(left, y, right, y, 'grid-line'));
    nodes.push(svgNode('text', {x: 90, y: y + 5, 'text-anchor': 'end'}, formatDisplayNumber(yValue)));
  }
  nodes.push(line(left, bottom, right, bottom, 'axis-line'), line(left, top, left, bottom, 'axis-line'));
  nodes.push(svgNode('text', {x: (left + right) / 2, y: 306, class: 'axis-label', 'text-anchor': 'middle'}, axis.toUpperCase() + ' 좌표 (mm)'));
  nodes.push(svgNode('text', {x: 0, y: 0, class: 'axis-label', 'text-anchor': 'middle', transform: 'translate(27 135) rotate(-90)'}, '속력 (m/s)'));
  points.forEach((point, index) => nodes.push(svgNode('circle', {
    cx: projectX(locations[index]).toFixed(2), cy: projectY(point.speed_m_s).toFixed(2), r: 2.25, class: 'velocity-point',
  })));
  chart.replaceChildren(...nodes);
  chartPublication(chart, shownRun, 'speed-profile-' + axis, axis.toUpperCase() + ' Position', 'mm', 'Speed', 'm/s',
    [{name: 'Speed', scatter: true, points: points.map((point, i) => [locations[i], point.speed_m_s])}],
    {xDomain: [min, max], panel: {yDomain: [0, speedMax]}});
  byId('chart-note').textContent = '셀 중심 표본 ' + formatCount(points.length) + '개를 표시합니다. CSV에서 전체 셀 값을 확인할 수 있습니다.';
}

function showResults(run) {
  const summary = run?.summary;
  const panel = byId('results-data');
  const empty = byId('results-empty');
  const live = Boolean(run?.frame && run.status === 'running');
  panel.hidden = !summary && !live;
  empty.hidden = Boolean(summary) || live;
  empty.textContent = run?.result_error || (run?.setup?.mesh_only || run?.mesh_only
    ? '메쉬 생성 실행에는 계산한 압력과 속도 값이 없습니다.'
    : '유동해석이 완료되면 결과를 표시합니다. 지난 결과는 실행 기록에서 여세요.');
  download('csv-link', run, 'csv', 'profile.csv');
  download('case-link', summary ? run : null, 'case', 'case.zip');
  notice('sample-result-note', summary && run.result_source === 'sample'
    ? '표시 검증용 데이터입니다. OpenFOAM 솔버에서 계산한 유동 결과가 아닙니다.' : '');
  // A steady run says it in its convergence check (resultChecks).
  notice('early-result-note', summary && run.finished_early && run.setup.mode !== 'steady'
    ? ('사용자가 종료한 시점까지의 결과 · ' + format(Number(summary.time_directory), 's')
        + ' / 설정한 종료 시각 ' + format(run.setup.end_time_s, 's')) : '');
  contourPanel.setRun(live ? {...run, contours: true} : summary ? run : null);
  timeHistory.setRun(run);
  updatePathPressure(summary && !run.mesh_only && resultType(run) !== 'external' ? run : null);
  const form = byId('live-inlet');
  form.hidden = !(run?.inlet_open && run.status === 'running' && !run.finish_requested);
  if (form.dataset.run !== (run?.id || '')) {
    form.dataset.run = run?.id || '';
    byId('live-rate').value = '';
    byId('live-message').textContent = '';
  }
  if (!form.hidden) byId('live-rate').placeholder = format(run.applied_ml_min);
  byId('result-readouts').hidden = byId('result-details').hidden = !summary;
  if (!summary) {
    byId('result-headline').replaceChildren();
    byId('result-checks').replaceChildren();
    byId('result-warnings').replaceChildren();
    byId('field-data').replaceChildren();
    byId('velocity-chart').replaceChildren();
    byId('chart-note').textContent = '';
  }
  const key = summary ? run.id : '';
  if (key === resultKey) return;
  resultKey = key;
  if (!summary) return;
  resultExtras = {aero: null, aeroError: '', drop: null, cv: null};
  renderResultSummary(run);
  // Runs saved before the averaging check (transient) or the Cd check (steady) was stored are read again.
  const stored = summary.aerodynamics;
  if (stored && externalFlow(run.setup) && !stored.avg_state && !stored.cd_state) refreshAerodynamics(run, null);
  refreshMeanDrop(run, null);
  drawChart(run.profile);
}

let aeroRequestVersion = 0;
let dropRequestVersion = 0;
// Values that arrive after the summary: recomputed forces, mean pressure drop, channel flow spread.
let resultExtras = {aero: null, aeroError: '', drop: null, cv: null};
// The user's own choice of result type per run, when the automatic one is not what they want to read.
const resultViews = new Map();

// Same rule as cfd_case.external_flow: older internal-channel runs stored body forces from rib walls.
const externalFlow = setup => ['slip_faces', 'has_slip', 'freestream_faces', 'has_freestream',
  'moving_ground_faces', 'has_moving_ground'].some(key => Array.isArray(setup?.[key]) ? setup[key].length : setup?.[key]);

const automaticType = run => run.summary.aerodynamics && externalFlow(run.setup) ? 'external' : 'channel';

// Which question the run answers: forces on a body ('external') or losses along a channel ('channel').
function resultType(run) {
  if (!run?.summary?.aerodynamics) return 'channel';
  return resultViews.get(run.id) ?? automaticType(run);
}

// [value, spread] of a force in one unit: the larger of the two decides between N and mN.
function forceText(value, std) {
  if (!Number.isFinite(value)) return ['—', ''];
  const size = Math.max(Math.abs(value), Math.abs(std) || 0);
  const [factor, unit] = size > 0 && size < 1 ? [1000, 'mN'] : [1, 'N'];
  return [format(value * factor, unit), spreadText(std * factor, unit)];
}
// Averages leave out the start-up: the second half of the run, or the window the forces were averaged over.
// The headline and the time history both start here, so their means agree.
// Whether the shown time mean holds (cfd_case.averaging_check).
function averagingCheck(name, window, digits = value => format(value)) {
  const span = `${format(window.avg_start_s ?? window.start_s)}~${format(window.avg_end_s ?? window.end_s)} s`;
  const shift = format(window.avg_shift_percent, '%');
  if (window.avg_state === 'settled') return [`${name} 평균 안정 · 앞뒤 차이 ${shift}`, ''];
  if (window.avg_state === 'drifting') return [`${name} 평균 변화 중 · 앞뒤 차이 ${shift}`,
    `더 계산 필요: ${name} 평균이 아직 변합니다. 평균 구간 ${span}의 앞 절반 ${digits(window.avg_first_mean)}, 뒤 절반 ${digits(window.avg_second_mean)}입니다(기준 1 %).`
      + (window.avg_auto ? ' 종료 시간을 늘려 다시 계산하세요.' : ' 분석 시작을 비워 자동으로 두거나, 종료 시간을 늘려 다시 계산하세요.')];
  return [`${name} 평균 판정 불가`, `더 계산 필요: 평균 구간 ${span}이 짧아 ${name} 평균이 안정됐는지 판정할 수 없습니다.`
    + (window.avg_min_window_s > 0 ? ` 물체 주위 흐름에는 평균 구간이 ${format(window.avg_min_window_s, 's')} 이상 필요합니다.` : '')
    + (window.avg_auto ? ' 종료 시간을 늘리세요.' : ' 분석 시작을 앞당기거나 종료 시간을 늘리세요.')];
}
const spreadText = (std, unit = '') => Number.isFinite(std) ? '± ' + format(std, unit) : '';
const joinText = (...parts) => parts.filter(Boolean).join(' · ');

function externalHeadline(aero) {
  const window = !aero.time_averaged ? '마지막 반복값'
    : Number.isFinite(aero.avg_start_s) && Number.isFinite(aero.avg_end_s)
      ? `${format(aero.avg_start_s)}~${format(aero.avg_end_s)} s ${aero.avg_auto ? '자동 평균' : '평균'}` : '0초부터 평균';
  const drag = Math.abs(aero.drag_pressure_n) + Math.abs(aero.drag_viscous_n ?? 0);
  const liftAxis = aero.lift_axis ? 'F' + aero.lift_axis.toLowerCase() : 'Fz';
  const [dragForce, dragSpread] = forceText(aero.drag_force_n, aero.drag_force_std_n);
  const [liftForce, liftSpread] = forceText(aero.lift_force_n, aero.lift_force_std_n);
  return [
    ['Cd (항력계수)', format(aero.cd), joinText(spreadText(aero.cd_std), window)],
    ['Drag Force (항력' + (aero.drag_axis ? ' · F' + aero.drag_axis : '') + ')', dragForce,
      joinText(dragSpread, drag > 0 && '압력 ' + format(100 * Math.abs(aero.drag_pressure_n) / drag, '%'))],
    ['Cl (양력계수)', format(aero.cl), spreadText(aero.cl_std)],
    [`Lift Force (양력 · ${liftAxis})`, liftForce, liftSpread],
  ];
}

function channelHeadline(run) {
  const {summary, setup, pemfc} = run;
  const drop = resultExtras.drop;
  const rows = [drop
    ? ['Pressure Drop (압력차)', format(drop.mean, 'Pa'),
      joinText(spreadText(drop.rms, 'Pa'), `${format(drop.start_s)}~${format(drop.end_s)} s ${drop.avg_auto ? '자동 평균' : '평균'}`)]
    : ['Pressure Drop (압력차)', format(summary.pressure_drop_pa, 'Pa'),
      summary.mode === 'transient' ? '최종 시점 ' + format(Number(summary.time_directory), 's') : '입구 − 출구 평균 압력']];
  if (setup?.gdl) {
    rows.push(['GDL Inflow (GDL 유입)', summary.gdl_inflow_m3_s == null ? '미기록' : format(summary.gdl_inflow_percent, '%'),
      summary.gdl_inflow_m3_s == null ? '' : formatFlowRate(summary.gdl_inflow_m3_s * 6e7)]);
  }
  if (Number.isFinite(summary.inlet_phi_m3_s)) {
    const area = summary.inlet_mesh_area_m2;
    rows.push(['Inlet Flow (입구 유량)', formatFlowRate(Math.abs(summary.inlet_phi_m3_s) * 6e7),
      area > 0 ? '평균 속도 ' + format(Math.abs(summary.inlet_phi_m3_s) / area, 'm/s') : '']);
  }
  if (Number.isFinite(resultExtras.cv)) rows.push(['Flow CV (유량 변동계수)', format(resultExtras.cv, '%'), '0 %에 가까울수록 균일']);
  if (pemfc?.stoichiometry != null) {
    rows.push(['Stoichiometry (당량비 · λ)', format(pemfc.stoichiometry), '소모율 ' + format(pemfc.utilization_percent, '%')]);
  }
  if (rows.length < 4) rows.push(['Max Speed (최대 속력)', format(summary.max_speed_m_s, 'm/s'), '']);
  return rows;
}

// One line of facts to judge the run by; every warning is spelled out below it with what to do.
function resultChecks(run, type, aero) {
  const {summary, setup, reynolds, mach} = run;
  const sst = setup?.flow_model === 'kOmegaSST';
  const checks = [];
  const warnings = [];
  const add = (text, warning = '') => {
    checks.push([text, Boolean(warning)]);
    if (warning) warnings.push(warning);
  };
  if (run.result_source === 'sample') add('시험용 데이터');
  else if (setup?.mode === 'steady') {
    const status = convergenceCell({...summary, converged: summary.steady_converged});
    const reason = summary.stop_reason || (run.finished_early ? '사용자 조기 종료' : '');
    const count = summary.early_stop_iteration ?? Number(summary.time_directory);
    const band = summary.pressure_drop_band_percent;
    const detail = [reason !== status && reason, Number.isFinite(count) && formatCount(count) + '회',
      Number.isFinite(band) ? '차압 변동 ' + format(band, '%') + (count < 100 ? ' (100회 미만)' : '') : '차압 변동 미기록'];
    add([status, ...detail].filter(Boolean).join(' · '), summary.steady_converged === true ? ''
      : status + ' · ' + (status === '판정 불가' ? '수렴 기록이 부족합니다. 다시 계산해 확인하세요.'
        : '참고용으로만 사용하세요.' + (aero?.cd_state === 'oscillating' ? '' : ' 반복 횟수를 늘리거나 비정상 해석으로 확인하세요.')));
    if (aero && externalFlow(setup)) {
      const range = `마지막 ${aero.cd_iterations}회 동안 ${format(aero.cd_tail_min)}~${format(aero.cd_tail_max)}(평균 ${format(aero.cd_tail_mean)})`;
      if (aero.cd_state === 'settled') add('Cd 안정 · 변동 ' + format(aero.cd_band_percent, '%'));
      else if (aero.cd_state === 'oscillating') add('Cd 진동 · 변동 ' + format(aero.cd_band_percent, '%'),
        `Cd가 한 값에 멈추지 않고 진동합니다. ${range}. 반복을 늘려도 해결되지 않을 수 있으니 비정상 해석의 평균을 쓰세요.`);
      else if (aero.cd_state === 'drifting') add('Cd 변화 중 · 변동 ' + format(aero.cd_band_percent, '%'),
        `Cd가 아직 변하고 있습니다. ${range}. 반복 횟수를 늘려 다시 계산하세요.`);
      else add('Cd 안정성 판정 불가', aero.cd_state === 'short'
        ? `반복이 ${aero.cd_iterations}회라 Cd가 안정됐는지 판정할 수 없습니다(200회 이상 필요).` : '물체 힘 기록이 없어 Cd가 안정됐는지 판정할 수 없습니다.');
    }
  } else {
    const drop = resultExtras.drop;
    if (resultExtras.aeroError) add('분석 시작 확인', resultExtras.aeroError + ' 위 값은 이전 구간의 평균입니다.');
    if (type === 'external' && aero?.avg_state) add(...averagingCheck('Cd', aero));
    else if (type !== 'external' && drop?.avg_state) add(...averagingCheck('압력차', drop, value => format(value, 'Pa')));
    else add('비정상 · 평균 안정성 미판정');
  }
  if (run.mesh_standard && summary.steady_converged === true) add('유로 표준 메쉬 · 압력차 메쉬 영향 약 ' + run.mesh_standard.mesh_percent + ' %');
  add('유량 불일치 ' + format(summary.flux_imbalance_percent, '%'));
  if (reynolds) add('Re ' + formatCount(Math.round(reynolds.re)) + ' · ' + (sst ? 'k-ω SST' : '층류'),
    reynoldsWarns(reynolds) ? reynoldsText({...reynolds, peak: false}) : '');
  if (Number.isFinite(mach?.mach)) add('Mach ' + format(mach.mach), machWarns(mach) ? machText(mach) : '');
  // They hold for the run whichever result type is on screen.
  if (aero && externalFlow(setup)) {
    // Judged from the values: runs saved before 2026-12-02 stored the old y+ 30~300 and 5 % flags.
    if (Number.isFinite(aero.yplus_max)) add('y⁺ 평균 ' + format(aero.yplus_mean) + ' / 최대 ' + format(aero.yplus_max),
      sst && aero.yplus_max > 300
        ? `물체 벽 y⁺가 벽함수 범위를 벗어났습니다(최대 ${format(aero.yplus_max)}, 한계 300). 물체 주변 메쉬나 경계층 첫 층을 줄이세요.` : '');
    if (Number.isFinite(aero.blockage_percent)) add('막힘 ' + format(aero.blockage_percent, '%'), aero.blockage_percent > BLOCKAGE_LIMIT
      ? `막힘 비율이 ${format(aero.blockage_percent, '%')}로 ${BLOCKAGE_LIMIT} %를 넘어 Cd가 실제보다 크게 나올 수 있습니다. 계산 영역의 폭·높이를 키우세요.`
        + (aero.has_freestream || setup?.freestream_faces?.length ? ' 자유류 경계라 막힘 영향이 미끄럼 외벽보다 작습니다.' : '') : '');
  } else if (sst) add('y⁺ 미측정');
  add(formatCount(summary.cells) + '셀');
  return {checks, warnings};
}

function resultDetails(run, type, aero) {
  const {summary, setup, pemfc, mach, reynolds} = run;
  const outer = [];
  if (setup?.slip_faces?.length) outer.push(`미끄럼 외벽 ${setup.slip_faces.length}면`);
  if (setup?.freestream_faces?.length) outer.push(`자유류 ${setup.freestream_faces.length}면`);
  if (setup?.moving_ground_faces?.length) {
    const speed = setup.ground_speed_m_s ?? setup.inlet_speed_m_s;
    outer.push(`움직이는 바닥 ${setup.moving_ground_faces.length}면` + (Number.isFinite(speed) ? ` (${format(speed, 'm/s')})` : ''));
  }
  const projection = {front: ' · 앞면 투영', back: ' · 뒷면 투영', average: ' · 앞·뒤 평균'}[aero?.frontal_area_method] ?? '';
  const external = type === 'external';
  return [
    external && ['Frontal Area (정면 투영 면적)', formatArea((aero.frontal_area_m2 ?? 0) * 1e6) + projection],
    external && Number.isFinite(aero.lateral_force_n) && [`Lateral Force (횡력${aero.lateral_axis ? ' · F' + aero.lateral_axis.toLowerCase() : ''})`,
      forceText(aero.lateral_force_n, aero.lateral_force_std_n).filter(Boolean).join(' ')],
    external && ['Pressure Drop (압력차)', format(summary.pressure_drop_pa, 'Pa')],
    // The outlet is normally held at 0 Pa, where the inlet pressure only repeats the pressure drop.
    summary.outlet_pressure_pa && ['Inlet / Outlet Pressure (입구 / 출구 평균 압력)',
      format(summary.inlet_pressure_pa) + ' / ' + format(summary.outlet_pressure_pa, 'Pa')],
    resultExtras.drop && !external && ['Final Pressure Drop (최종 시점 압력차)', format(summary.pressure_drop_pa, 'Pa')],
    run.mesh_standard && summary.steady_converged === true && ['Channel Mesh Standard (유로 표준 메쉬)',
      '채널당 ' + format(run.mesh_standard.cells_across) + '셀 · 메쉬 영향 약 ' + run.mesh_standard.mesh_percent
        + ' % · 2차 대류항과 약 ' + run.mesh_standard.scheme_percent + ' %'],
    ['Maximum Speed (최대 속력)', format(summary.max_speed_m_s, 'm/s')],
    ['Mean Speed (셀 평균 속력)', format(summary.mean_speed_m_s, 'm/s')],
    setup?.gdl && ['GDL (두께 · K 면/두께)', format(setup.gdl.thickness_mm, 'mm') + ' · ' + format(setup.gdl.permeability_in_plane_m2)
      + ' / ' + format(setup.gdl.permeability_through_m2, 'm²')],
    pemfc?.stoichiometry != null && ['PEMFC (전류밀도 · 활성 면적)',
      format(pemfc.current_density_a_cm2, 'A/cm²') + ' · ' + format(pemfc.active_area_cm2, 'cm²')],
    outer.length && ['Outer & Ground (외벽·바닥 경계)', outer.join(' · ')],
    reynolds && ['Hydraulic Diameter (입구 수력직경)', (reynolds.diameter_basis === 'circle' ? '약 ' : '') + format(reynolds.hydraulic_diameter_mm, 'mm')],
    Number.isFinite(mach?.speed_of_sound_m_s) && ['Speed of Sound (음속)', format(mach.speed_of_sound_m_s, 'm/s')],
    summary.mode === 'transient' ? ['Final Time (최종 해석 시간)', format(Number(summary.time_directory), 's')]
      : ['Final Iteration (최종 반복)', formatCount(Number(summary.time_directory))],
  ].filter(Boolean);
}

function renderResultSummary(run) {
  if (!run?.summary) return;
  const type = resultType(run);
  const aero = resultExtras.aero ?? run.summary.aerodynamics;
  for (const tab of resultTabs) {
    const own = tab.dataset.resultType;
    const selected = own === type;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    tab.disabled = own === 'external' && !run.summary.aerodynamics;
    const name = own === 'external' ? '풍동 · 외부 유동' : '유로 · 내부 유동';
    tab.querySelector('small').textContent = name + (own === automaticType(run) ? ' · 자동 판정' : '');
    tab.title = tab.disabled ? '이 해석에는 물체 힘(항력·양력) 결과가 없습니다. 미끄럼·자유류·움직이는 바닥 면을 지정한 해석에서 계산합니다.' : '';
  }
  const headline = type === 'external' ? externalHeadline(aero) : channelHeadline(run);
  byId('result-headline').replaceChildren(...headline.map(readoutCard));
  const {checks, warnings} = resultChecks(run, type, aero);
  const listItem = (text, warning) => {
    const item = document.createElement('li');
    item.textContent = text;
    if (warning) item.dataset.tone = 'warning';
    return item;
  };
  byId('result-checks').replaceChildren(...checks.map(([text, warning]) => listItem(text, warning)));
  byId('result-warnings').replaceChildren(...(warnings.length ? warnings.map(text => listItem(text, true))
    : run.result_source === 'sample' ? [] : [listItem('자동 확인 항목에 경고 없음 · 메쉬 독립성은 따로 확인하세요.', false)]));
  byId('continue-transient').hidden = !(run.setup?.mode === 'steady' && externalFlow(run.setup)
    && aero?.cd_state === 'oscillating' && canReuseMesh(run));
  byId('field-data').replaceChildren(...resultDetails(run, type, aero).map(([term, value]) => description(term, value)));
}

const resultTabs = [...document.querySelectorAll('[data-result-type]')];
function chooseResultType(type) {
  if (!shownRun?.summary || type === resultType(shownRun)) return;
  resultViews.set(shownRun.id, type);
  renderResultSummary(shownRun);
  updatePathPressure(type === 'external' ? null : shownRun);
  if (!resultExtras.drop) refreshMeanDrop(shownRun, null);
}
for (const tab of resultTabs) {
  tab.onclick = () => chooseResultType(tab.dataset.resultType);
  tab.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const other = resultTabs.find(item => item !== tab);
    if (other.disabled) return;
    event.preventDefault();
    chooseResultType(other.dataset.resultType);
    other.focus();
  };
}

async function refreshAerodynamics(run, startSec = null) {
  if (!run?.id || run.mesh_only) return;
  const version = ++aeroRequestVersion;
  const query = startSec === null ? '' : '?' + new URLSearchParams({start: String(startSec)});
  try {
    const result = await request(runPath + '/' + run.id + '/aero' + query);
    if (version !== aeroRequestVersion || shownRun?.id !== run.id) return;
    if (result?.available && result.aerodynamics) {
      resultExtras.aero = result.aerodynamics;
      resultExtras.aeroError = '';
      renderResultSummary(shownRun);
    }
  } catch (error) {
    // Stored values stay when recomputation is unavailable; a start the user chose must say why it was not used.
    if (startSec === null || version !== aeroRequestVersion || shownRun?.id !== run.id) return;
    resultExtras.aeroError = error.message;
    renderResultSummary(shownRun);
  }
}

// Mean pressure drop from startSec on (null: automatic). Not when the inlet flow changed inside that
// window: a mean over different flow rates answers nothing, so the final value stays.
async function refreshMeanDrop(run, startSec) {
  const version = ++dropRequestVersion;
  if (!run?.summary || run.mesh_only || run.setup?.mode !== 'transient' || resultType(run) === 'external') return;
  try {
    const result = await request(runPath + '/' + run.id + '/history?'
      + new URLSearchParams({signal: 'pressure_drop_pa', start: String(startSec ?? 'auto')}));
    if (version !== dropRequestVersion || shownRun?.id !== run.id) return;
    resultExtras.drop = result.available && result.analysis
      && (result.responses ?? []).every(change => change.time_s <= result.analysis.start_s) ? result.analysis : null;
    renderResultSummary(shownRun);
  } catch { /* Keep the final value when the step history is unavailable. */ }
}

const comparison = byId('mesh-compare');
function convergenceLines(c, rows) {
  if (!c) return [];
  const pct = (value) => '±' + format(value) + ' %';
  const lines = ['해석 수렴 ' + c.converged_count + '/3' + (c.missing_convergence
    ? ' · 기록 누락으로 신뢰성 판정 보류' : !c.all_converged ? ' · 미수렴 포함, 참고값' : '')];
  if (Number.isFinite(c.change_fine_percent)) lines.push('중간 → 미세 메쉬 차압 변화 ' + format(c.change_fine_percent, '%'));
  if (c.status === 'converged') {
    lines.push('세 메쉬의 압력차가 같습니다.');
  } else if (c.status === 'monotonic') {
    lines.push('메쉬 수렴 지수 GCI (압력차): 중간 메쉬 ' + pct(c.gci_medium) + ' · 미세 메쉬 ' + pct(c.gci_fine)
      + ' · 관측 차수 p ' + format(c.order) + ' · 메쉬 무한 세분 외삽값 ' + format(c.extrapolated) + ' Pa');
    if (c.order > c.order_used) lines.push('관측 차수가 2보다 커서 오차 범위는 차수 2로 보수적으로 계산했습니다.');
    if (c.order < 0.5) lines.push('관측 차수가 낮아 아직 점근 범위 밖일 수 있습니다. 더 촘촘한 메쉬로 다시 확인하세요.');
  } else if (c.status === 'oscillatory') {
    lines.push('메쉬를 바꿀 때 압력차가 오르내립니다(진동 수렴). 추가 세분화를 권장합니다. 세 값 범위의 절반, 중간 메쉬 기준 ' + pct(c.gci_medium) + '를 불확도로 봅니다.');
  } else {
    lines.push('메쉬를 촘촘히 해도 압력차 변화가 줄지 않아 메쉬 오차를 추정할 수 없습니다. 목표 메쉬 길이를 줄여 다시 3단계 계산하세요.');
  }

  if (!c.own_group) lines.push('이 실행이 속하지 않은 가장 최근 3단계 계산 결과로 판정했습니다.');
  return lines;
}
function showConvergence(c, rows) {
  const box = byId('grid-convergence');
  const lines = convergenceLines(c, rows);
  box.hidden = !lines.length;
  box.dataset.level = !c ? '' : !c.all_converged ? 'poor'
    : ['converged', 'monotonic'].includes(c.status) ? 'ok' : 'fair';
  box.replaceChildren(...lines.map((line) => Object.assign(document.createElement('p'), {textContent: line})));
}
// Same-condition steady runs (app.mesh_comparison), coarse to fine. The same mesh solved
// again (CPU cores, GPU) has its own row, told apart by start time and compute device.
function comparisonTable(rows, currentId) {
  const prior = new Map();
  const previous = rows.map((row) => {
    const value = row.group ? prior.get(row.group) : undefined;
    if (row.group) prior.set(row.group, row.pressure);
    return value;
  });
  const device = (row) => row.backend === 'gpu-pressure' ? 'GPU 압력'
    : row.processes > 1 ? 'CPU ' + row.processes + '코어' : 'CPU 1코어';
  const columns = [
    ['Mesh (메쉬)', (row) => {
      const link = document.createElement('a');
      link.href = '/flow?run=' + row.id + '#results-title';
      link.textContent = meshNames[row.method] || row.method;
      return link;
    }],
    ['Run (실행)', (row) => runWhen(row) + ' · ' + device(row)],
    ['목표 길이 (mm)', (row) => format(row.size)],
    ['셀 수', (row) => formatCount(row.cells)],
    ['최소 직교 품질', (row) => row.quality == null ? '미기록' : formatOrthogonality(row.quality)],
    ['최대 비직교각 (°)', (row) => row.max_angle == null ? '미기록' : format(row.max_angle)],
    ['Pressure Drop (압력차, Pa)', (row) => format(row.pressure)],
    ...(previous.some(Boolean) ? [['이전 단계 대비', (row, i) => previous[i]
      ? format(100 * (row.pressure - previous[i]) / Math.abs(previous[i])) + ' %' : '—']] : []),
    ...(rows.some((row) => row.divisions) ? [['폭 × 두께 × 길이', (row) => row.divisions
      ? [row.divisions.width, row.divisions.thickness, row.divisions.length].join(' × ') : '—']] : []),
    ['유량 불일치 (%)', (row) => format(row.imbalance)],
    ['수렴', (row) => convergenceCell({...row, mode: 'steady'})],
  ];
  const table = document.createElement('table');
  const header = table.createTHead().insertRow();
  for (const [title] of columns) header.append(Object.assign(document.createElement('th'), {textContent: title}));
  const body = table.createTBody();
  rows.forEach((row, i) => {
    const tr = body.insertRow();
    if (row.id === currentId) {
      tr.className = 'current-run';
      tr.setAttribute('aria-current', 'true');
    }
    for (const [, cell] of columns) tr.insertCell().append(cell(row, i));
  });
  return table;
}

async function compareMeshes() {
  const id = comparison.dataset.run;
  if (!comparison.open || !id) return;
  const out = byId('compare-data');
  out.textContent = '메쉬 결과 불러오는 중';
  try {
    const {rows, convergence} = await request(runPath + '/' + id + '/comparison');
    if (comparison.dataset.run !== id) return;
    showConvergence(convergence, rows);
    const chosen = convergence?.ids?.length ? rows.filter(row => convergence.ids.includes(row.id)) : rows;
    const groups = new Map();
    for (const row of chosen) {
      const key = row.group || row.method;
      if (!groups.has(key)) groups.set(key, {name: meshNames[row.method] || row.method || 'Pressure Drop', points: []});
      groups.get(key).points.push([row.size, row.pressure]);
    }
    for (const series of groups.values()) series.points.sort((a, b) => a[0] - b[0]);
    chartPublication(out, shownRun, 'mesh-convergence', 'Target Mesh Size', 'mm', 'Pressure Drop', 'Pa', [...groups.values()]);
    out.replaceChildren(comparisonTable(rows, id));
    if (byId('profiles-compare').checked) {
      const profiles=document.createElement('table'), headings=profiles.createTHead().insertRow();
      for(const title of ['메쉬 · 셀 수',...Array.from({length:8},(_,i)=>(i*12.5)+'–'+((i+1)*12.5)+'%')]){
        const cell=document.createElement('th');cell.textContent=title;headings.append(cell);
      }
      const caption=profiles.createCaption(); caption.textContent='전체 Z 높이 구간별 단면적 가중 평균 속력 (m/s)';
      for(const row of rows){
        if(comparison.dataset.run!==id || !byId('profiles-compare').checked) return;
        const speeds=await request(runPath+'/'+row.id+'/mid-profile');
        const tr=profiles.insertRow();
        tr.insertCell().textContent=formatCount(row.cells);
        for(const v of speeds) tr.insertCell().textContent=v==null?'—':format(v);
      }
      if(comparison.dataset.run===id && byId('profiles-compare').checked) out.append(profiles);
    }
    if (rows.length === 1) out.append('같은 유로와 경계조건으로 다른 메쉬를 계산하면 여기에 추가됩니다.');
  } catch (error) {
    if (comparison.dataset.run === id) {
      showConvergence(null);
      out.textContent = error.message;
    }
  }
}
comparison.ontoggle = compareMeshes;
byId('profiles-compare').onchange=compareMeshes;
byId('refine-three').onclick = async event => {
  if (!canReuseMesh(shownRun)) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await request(runPath + '/' + comparison.dataset.run + '/solve', {refine:true});
    byId('refine-status').textContent = '거친·중간·미세 메쉬 순으로 계산합니다. 실행 기록 ' + result.ids.map(shortRunId).join(' · ');
    refresh();
  } catch (error) { byId('refine-status').textContent = error.message; }
  finally { refreshButtons(); }
};

function showRun(run) {
  const comparable = run?.summary?.mode === 'steady' && run.result_source !== 'sample';
  comparison.hidden = !comparable;
  const id = comparable ? run.id : '';
  if (id !== comparison.dataset.run) {
    comparison.dataset.run = id;
    compareMeshes();
  }
  shownRun = run;
  const solverStarted = ['foamRun', 'postprocess'].includes(stageShownAs(run?.stage)) || run?.logs?.includes('log.foamRun');
  loadResiduals(solverStarted && run.result_source !== 'sample' && !run.mesh_only ? run : null);
  showProgress(run);
  updateLogs(run);
  showMesh(run);
  if (run && run.id === pendingMeshPreview && ['complete', 'failed', 'stopped'].includes(run.status)) {
    pendingMeshPreview = null;
    if (run.status === 'complete' && document.body.dataset.step === 'run') navigateStep('mesh');
  }
  showResults(run);
  const sweepBtn = byId('open-sweep-compare');
  if (sweepBtn) {
    const sweepGroup = run?.setup?.flow_sweep_group;
    sweepBtn.hidden = !sweepGroup;
    sweepBtn.dataset.group = sweepGroup || '';
  }
  if (run && run.id === pendingFinishPreview && ['complete', 'failed', 'stopped'].includes(run.status)) {
    pendingFinishPreview = null;
    if (run.status === 'complete' && document.body.dataset.step === 'run') navigateStep('results');
  }
  refreshButtons();
  if (run && pendingTransient) {
    const ended = ['complete', 'failed', 'stopped'].includes(run.status);
    const wanted = run.id === pendingTransient;
    if (!wanted || ended) pendingTransient = null;  // Another run was opened, or the wait is over.
    if (wanted && run.status === 'complete') {
      openMeshSolveDialog({continueTransient: true});
      if (!byId('mesh-solve-dialog').open) notice('request-error', '비정상 해석 창을 열지 못했습니다. 실행 환경을 확인한 뒤 Mesh 탭의 저장 메쉬 해석에서 Transient (비정상)을 선택하세요.');
    }
    else if (wanted && ended) notice('request-error', '정상 해석을 마무리하지 못해 비정상 해석 창을 열지 않았습니다. 실행 상태의 오류를 확인하세요.');
  }
}

// What the page opens on without ?run=: the run in progress, else the newest one of the open project.
// Another project's result must not look like the result of this shape; History still lists it.
function openingRun(runs) {
  const active = runs.find(run => run.status === 'running') || runs.find(run => run.status === 'queued');
  const source = documentState ?? savedProject;
  if (active || !source) return active ?? runs[0];
  // Unnamed projects all share the server's default name, so the inlet and outlet must be on this shape too.
  const name = projectName(source)?.trim() || 'CAD 프로젝트';
  return runs.find(run => run.setup?.project_name?.trim() === name
    && planarFaces.has(run.setup.inlet?.ref) && planarFaces.has(run.setup.outlet?.ref));
}

async function refresh() {
  clearTimeout(pollId);
  const version = ++refreshVersion;
  try {
    const {runs,queue} = await request(runPath);
    if (version !== refreshVersion) return;
    if (!chosen) chooseRun(openingRun(runs)?.id ?? null, 'replaceState');
    const selected = runs.find((run) => run.id === chosen);
    if (!selected && chosen) chooseRun(openingRun(runs)?.id ?? null, 'replaceState');
    const finishedKey=runs.filter(r=>r.status==='complete' && r.setup.refinement_group).map(r=>r.id).join(',');
    if(comparison.dataset.finished!==finishedKey) {comparison.dataset.finished=finishedKey;compareMeshes();}
    historyThumbnailRuns = runs;
    renderQueue(queue||{},runs);
    const knownIds = new Set(runs.map(run => run.id));
    for (const id of historyRebuildIds) {
      if (!knownIds.has(id)) historyRebuildIds.delete(id);
    }
    const historyRuns = byId('archived-runs').checked ? (await request(runPath + '?archived=1')).runs : runs;
    if (version !== refreshVersion) return;
    showHistory(historyRuns);
    syncHistoryCapture();
    timeHistory.setCandidates(runs);
    if (!chosen) showRun(null);
    if (chosen) {
      const record = runs.find((run) => run.id === chosen);
      if (!shownRun || shownRun.id !== record.id || shownRun.status !== record.status || ['queued', 'running'].includes(record.status)) {
        const run = await request(runPath + '/' + chosen);
        if (version !== refreshVersion) return;
        showRun(run);
      }
    }
    if (runs.some((run) => ['queued', 'running'].includes(run.status)) || ['queued', 'running'].includes(shownRun?.status)) {
      pollId = setTimeout(refresh, 850);
    }
  } catch (error) {
    if (version === refreshVersion) {
      notice('request-error', error.message);
      pollId = setTimeout(refresh, 2500);
    }
  }
}

async function submitRun(event) {
  event.preventDefault();
  if (submitting || !documentState) return;
  const meshOnly = event.submitter?.id === 'mesh-button' || !environment?.ready;
  const action = byId(meshOnly ? 'mesh-button' : 'solve-button');
  if (action.disabled) return;
  const body = {
    document: documentState, inlet_ref: ports.inlet.value, outlet_ref: ports.outlet.value,
    fluid: byId('fluid').value, rho: byId('rho').valueAsNumber, mu: byId('mu').valueAsNumber,
    ...boundaryInputs('', inletArea()), mesh_mm: byId('mesh-size').valueAsNumber, mesh_method: byId('mesh-method').value,
    width_cells:byId('width-cells').valueAsNumber || null,height_cells:byId('height-cells').valueAsNumber || null,
    ...(byId('mesh-method').value === 'snappy-hex' ? {boundary_layers: byId('boundary-layers').valueAsNumber,
      layer_thickness_mm: byId('layer-thickness').valueAsNumber || null,
      curvature_refinement: Number(byId('curvature-refinement').value),
      surface_refinement_target: byId('surface-refinement-target').value,
      refine_refs: [...refineRefs],
      body_edge_refinement: bodyEdges(),
      refinement_box: refinementBoxRequest()} : {}),
    slip_refs: [...slipRefs],
    freestream_refs: [...freestreamRefs],
    moving_ground_refs: [...movingGroundRefs],
    ground_speed_m_s: movingGroundRefs.size && Number.isFinite(byId('ground-speed').valueAsNumber)
      ? byId('ground-speed').valueAsNumber : null,
    compute_backend: byId('compute-backend').value,
    mode: byId('mode').value,
    live: byId('mode').value === 'transient',
    mesh_only: meshOnly,
    gdl: gdlRequest(),
  };
  submitting = true;
  refreshButtons();
  notice('request-error', '');
  try {
    Object.assign(body,timedInputs(''));
    const input=estimateInput('');
    if(input) {const estimate=estimateRun(input);body._estimate=meshOnly?estimate?.overhead?.seconds:estimate?.totalSeconds;}
    const run = await request(runPath, body);
    pendingMeshPreview = meshOnly ? run.id : null;
    chooseRun(run.id, 'pushState');
    navigateStep('run');
    showRun(run);
    refresh();
  } catch (error) {
    notice('request-error', error.message);
  } finally {
    submitting = false;
    refreshButtons();
  }
}

// Preset fluids follow the reference temperature and pressure (fluid-properties.js).
function changeFluid(prefix) {
  showHumidifiedControls(prefix);
  const properties = fluidProperties(byId(prefix + 'fluid').value,
    byId(prefix + 'temperature').valueAsNumber, byId(prefix + 'reference-pressure').valueAsNumber,
    byId(prefix + 'humidifier-temperature')?.valueAsNumber);
  if (properties && !properties.error) {
    byId(prefix + 'rho').value = Number(properties.rho.toPrecision(6));
    byId(prefix + 'mu').value = Number(properties.mu.toPrecision(5));
  }
  showFluidNote(prefix, properties);
  updateInletEquivalent(prefix);
}

function showFluidNote(prefix, properties) {
  const note = byId(prefix + 'fluid-note');
  const key = byId(prefix + 'fluid').value;
  const custom = key === 'custom';
  note.dataset.tone = properties?.warning || properties?.error ? 'warning' : '';
  if (custom) {
    note.textContent = '직접 입력한 밀도와 점도로 계산합니다. 온도·절대압은 조건에 기록만 됩니다.';
    return;
  }
  if (!properties) {
    note.textContent = '기준 온도와 절대압을 확인하세요.';
    return;
  }
  if (properties.error) {
    note.textContent = properties.error;
    return;
  }
  if (isHumidifiedFluid(key)) {
    const summary = `수증기 x = ${format(properties.vaporFraction * 100, '%')} (상대습도 ${format(properties.relativeHumidity * 100, '%')})`
      + ` · ρ = ${format(properties.rho, 'kg/m³')} · μ = ${format(properties.mu, 'Pa·s')} · ν = ${format(properties.nu, 'm²/s')}. `;
    note.textContent = summary + properties.basis + '으로 계산했습니다. ' + (properties.warning || '');
    return;
  }
  note.textContent = '밀도·점도는 기준 온도와 절대압에서 ' + properties.basis + '으로 계산했습니다. '
    + '해석은 등온 비압축이라 이 두 값으로 전체를 계산합니다. ' + properties.warning;
}

// The note for values already in the form (restored or saved), without recomputing them.
function refreshFluidNote(prefix) {
  showHumidifiedControls(prefix);
  showFluidNote(prefix, fluidProperties(byId(prefix + 'fluid').value,
    byId(prefix + 'temperature').valueAsNumber, byId(prefix + 'reference-pressure').valueAsNumber,
    byId(prefix + 'humidifier-temperature')?.valueAsNumber));
}

function populateFluids() {
  for (const prefix of ['', 'saved-']) {
    const select = byId(prefix + 'fluid');
    select.replaceChildren(...Object.entries(fluidModels).map(([key, fluid]) => new Option(fluid.name, key)),
      new Option(CUSTOM_FLUID.name, CUSTOM_FLUID.key));
  }
}
populateFluids();
for (const prefix of ['', 'saved-']) changeFluid(prefix);

function addScheduleRow(prefix, values = {}) {
  const list = byId(prefix + 'schedule');
  if (list.children.length >= 100) return;
  const row = document.createElement('div');
  row.className = 'schedule-row';
  for (const [key, title] of [['time_s', 'Time (변경 시각) · s'], ['ml_min', 'Flow Rate (입구 유량) · mL/min']]) {
    const label = document.createElement('label');
    label.className = 'field';
    label.textContent = title;
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.step = 'any';
    input.name = key;
    input.value = values[key] ?? '';
    label.append(input);
    row.append(label);
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '삭제';
  remove.setAttribute('aria-label', '이 입구 유량 변경 행 삭제');
  remove.onclick = () => row.remove();
  row.append(remove);
  list.append(row);
}

function setScheduleOpen(prefix, open) {
  const toggle = byId(prefix + 'schedule-toggle');
  const fields = byId(prefix + 'schedule-fields');
  toggle.setAttribute('aria-expanded', String(open));
  fields.hidden = !open;
  fields.disabled = !open || byId(prefix + 'mode').value !== 'transient';
}

function resetSchedule(prefix, rows = []) {
  byId(prefix + 'schedule').replaceChildren();
  if (rows.length) rows.forEach(row => addScheduleRow(prefix, row));
  else addScheduleRow(prefix);
  setScheduleOpen(prefix, rows.length > 0);
}

function timedInputs(prefix) {
  if (byId(prefix + 'mode').value !== 'transient') return {};
  const saveMode = byId(prefix + 'save-mode').value;
  const start = byId(prefix + 'save-start').valueAsNumber;
  const end = byId(prefix + 'end-time').valueAsNumber;
  if (!(start >= 0 && start < end)) throw new Error('컨투어 저장 시작 시각을 0 이상, 종료 시각 미만으로 입력하세요.');
  if (['count', 'video'].includes(saveMode) && !environment?.contour_save_count) {
    throw new Error('실행 서비스 재시작 후 컨투어 저장 개수를 사용할 수 있습니다.');
  }
  const schedule = [];
  const rows = byId(prefix + 'schedule-fields').disabled ? [] : byId(prefix + 'schedule').children;
  for (const row of rows) {
    const [time, rate] = row.querySelectorAll('input');
    if (!time.value && !rate.value) continue;
    if (!time.value || !rate.value) throw new Error('입구 유량을 바꿀 시각과 유량을 모두 입력하세요.');
    schedule.push({time_s: time.valueAsNumber, ml_min: rate.valueAsNumber});
  }
  const videoSec = saveMode === 'video' ? (byId(prefix + 'save-video-seconds').valueAsNumber || 5) : null;
  const videoFps = saveMode === 'video' ? (Number(byId(prefix + 'save-video-fps').value) || 24) : null;
  const videoCount = saveMode === 'video' ? Math.min(200, Math.max(2, Math.round(videoSec * videoFps))) : null;
  return {
    end_time_s: end,
    time_step_mode: byId(prefix + 'time-step-mode').value,
    step_count: byId(prefix + 'time-step').valueAsNumber,
    save_interval_s: saveMode === 'interval' ? byId(prefix + 'save-interval').valueAsNumber : null,
    save_count: saveMode === 'video' ? videoCount : saveMode === 'count' ? byId(prefix + 'save-count').valueAsNumber : null,
    video_seconds: videoSec,
    video_fps: videoFps,
    save_vorticity: byId(prefix + 'save-vorticity').checked,
    save_start_s: start,
    flow_schedule: schedule,
    probe_points_mm: probePoints(byId(prefix + 'probe-points').value),
  };
}

// Probe points typed one per line as "x, y, z" in mm (flow_setup.PROBE_LIMIT).
const PROBE_LIMIT = 8;
function probePoints(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length > PROBE_LIMIT) throw new Error(`관찰 점은 최대 ${PROBE_LIMIT}개까지 지정할 수 있습니다.`);
  return lines.map((line, index) => {
    const values = line.split(/[\s,;]+/).filter(Boolean).map(Number);
    if (values.length !== 3 || !values.every(Number.isFinite)) {
      throw new Error(`관찰 점 ${index + 1}번째 줄은 "x, y, z" 숫자 세 개(mm)로 입력하세요.`);
    }
    return values;
  });
}

function showTransientFields(prefix) {
  const transient = byId(prefix + 'mode').value === 'transient';
  byId(prefix + 'transient-fields').hidden = !transient;
  for (const id of ['end-time', 'time-step-mode', 'time-step', 'save-mode', 'save-start', 'save-vorticity', 'probe-points']) byId(prefix + id).disabled = !transient;
  const fields = byId(prefix + 'schedule-fields');
  fields.disabled = !transient || fields.hidden;
  showTimeStep(prefix);
}

function showContourSaveFields(prefix) {
  const active = byId(prefix + 'mode').value === 'transient';
  const mode = byId(prefix + 'save-mode').value;
  const videoVisible = active && mode === 'video';
  byId(prefix + 'save-video-fields').hidden = !videoVisible;
  byId(prefix + 'save-video-seconds').disabled = !videoVisible;
  byId(prefix + 'save-video-fps').disabled = !videoVisible;
  for (const option of ['count', 'interval']) {
    const visible = active && mode === option;
    byId(prefix + 'save-' + option + '-field').hidden = !visible;
    byId(prefix + 'save-' + option).disabled = !visible;
  }
  const end = byId(prefix + 'end-time').valueAsNumber;
  const start = byId(prefix + 'save-start').valueAsNumber;
  const fixed = byId(prefix + 'time-step-mode').value === 'fixed';
  const solverSteps = byId(prefix + 'time-step').valueAsNumber;
  const available = start > 0 && end > start ? solverSteps - Math.ceil(start / (end / solverSteps) - 1e-9) + 1 : solverSteps;
  byId(prefix + 'save-count').max = fixed && available > 0 ? Math.min(200, available) : 200;
  const count = contourSaveCount(prefix, end, solverSteps);
  let text = '';
  if (active && count > 0) {
    const span = end > start ? end - start : 0;
    const parts = [`저장 ${formatCount(count)}장`];
    if (mode === 'video') {
      const sec = byId(prefix + 'save-video-seconds').valueAsNumber || 5;
      const fps = Number(byId(prefix + 'save-video-fps').value) || 24;
      if (Math.round(sec * fps) > 200) parts.push('상한 200장 적용');
      if (span > 0) {
        const dtSave = span / (start > 0 ? Math.max(1, count - 1) : count);
        parts.push(`${format(dtSave, 's')} 간격`);
        const speed = span / sec;
        parts.push(Math.abs(speed - 1) <= 0.05 ? '1.0× 실시간' : speed < 1 ? `${format(speed)}× 슬로모션` : `${format(speed)}× 배속`);
      }
    } else if (span > 0) {
      const dtSave = span / (start > 0 ? Math.max(1, count - 1) : count);
      parts.push(`${format(dtSave, 's')} 간격`);
    }
    const cells = estimateInput(prefix)?.cells;
    if (cells > 0) {
      const bytesPerCell = byId(prefix + 'save-vorticity').checked ? 23.3 : 15.1;
      const totalMb = (cells * bytesPerCell * count) / (1024 * 1024);
      parts.push('예상 용량 ' + (totalMb >= 1024 ? `${format(totalMb / 1024)} GB` : `${format(totalMb)} MB`));
    }
    if (start > 0) parts.push(`${format(start, 's')}부터 저장`);
    if (fixed) parts.push(count > available ? '저장 구간의 솔버 스텝을 늘리거나 저장 개수를 줄이세요.' : '실제 솔버 스텝에 저장');
    text = parts.join(' · ');
  }
  notice(prefix + 'save-preview', text);
}

function inletValueToSpeed(prefix, area, value, unit = byId(prefix + 'inlet-unit').value) {
  if (unit in inletUnits.speed) return value * inletUnits.speed[unit];
  const fluidKey = byId(prefix + 'fluid')?.value;
  const basis = byId(prefix + 'inlet-flow-basis')?.value ?? 'dry';
  const tempC = byId(prefix + 'temperature')?.valueAsNumber;
  const pressKpa = byId(prefix + 'reference-pressure')?.valueAsNumber;
  const refTempC = isGasFluid(fluidKey) ? currentFlowRefC(prefix) : null;
  const xv = isHumidifiedFluid(fluidKey) ? currentVaporFraction(prefix) : 0;
  const actual = isGasFluid(fluidKey)
    ? actualFlowRate(value, xv, isHumidifiedFluid(fluidKey) ? basis : 'actual', tempC, pressKpa, refTempC)
    : value;
  return actual * inletUnits.flow[unit] / (60 * area);
}

function inletSpeed(prefix, area, unit = byId(prefix + 'inlet-unit').value) {
  return inletValueToSpeed(prefix, area, byId(prefix + 'inlet-value').valueAsNumber, unit);
}

function showInletUnits(prefix, selected) {
  const kind = byId(prefix + 'inlet-condition').value;
  const select = byId(prefix + 'inlet-unit');
  select.replaceChildren(...Object.keys(inletUnits[kind]).map(unit => new Option(inletUnitLabel(unit), unit)));
  if (selected && Object.hasOwn(inletUnits[kind], selected)) select.value = selected;
  select.dataset.previous = select.value;
  byId(prefix + 'inlet-value-label').textContent = kind === 'flow' ? 'Flow Rate (유량)' : 'Velocity (속도)';
  showHumidifiedControls(prefix);
}

function setInletValue(prefix, speed, area) {
  const unit = byId(prefix + 'inlet-unit').value;
  let converted = unit in inletUnits.speed ? speed / inletUnits.speed[unit] : speed * 60 * area / inletUnits.flow[unit];
  const fluidKey = byId(prefix + 'fluid')?.value;
  if (!(unit in inletUnits.speed) && isGasFluid(fluidKey)) {
    if (isHumidifiedFluid(fluidKey) && (byId(prefix + 'inlet-flow-basis')?.value ?? 'dry') === 'dry') {
      const x = currentVaporFraction(prefix);
      if (x > 0 && x < 1) converted *= (1 - x);
    }
    const factor = gasThermalFactor(
      byId(prefix + 'temperature')?.valueAsNumber,
      byId(prefix + 'reference-pressure')?.valueAsNumber,
      currentFlowRefC(prefix),
    );
    if (factor > 0) converted /= factor;
  }
  if (Number.isFinite(converted)) byId(prefix + 'inlet-value').value = Number(converted.toPrecision(12));
}

function changeInletUnits(prefix, area, changeKind) {
  const unit = byId(prefix + 'inlet-unit');
  const speed = inletSpeed(prefix, area, unit.dataset.previous);
  if (changeKind) showInletUnits(prefix);
  setInletValue(prefix, speed, area);
  unit.dataset.previous = unit.value;
  updateInletEquivalent(prefix);
}

function showOutletFields(prefix) {
  const target = byId(prefix + 'outlet-mode').value === 'target';
  byId(prefix + 'outlet-target').hidden = !target;
  byId(prefix + 'outlet-pressure').disabled = !target;
}

function boundaryInputs(prefix, area) {
  const value = id => byId(prefix + id).value;
  const number = id => byId(prefix + id).valueAsNumber;
  const fluidKey = value('fluid');
  const humid = isHumidifiedFluid(fluidKey);
  const gas = isGasFluid(fluidKey);
  const refTempC = gas && value('inlet-condition') === 'flow' ? currentFlowRefC(prefix) : null;
  const areaCm2 = byId(prefix + 'pemfc-area')?.valueAsNumber;
  const jACm2 = byId(prefix + 'pemfc-current')?.valueAsNumber;
  return {
    inlet_speed_m_s: inletSpeed(prefix, area),
    flow_model: value('flow-model'),
    convection_scheme: value('convection-scheme'),
    inlet_kind: value('inlet-condition'),
    inlet_unit: value('inlet-unit'),
    outlet_mode: value('outlet-mode'),
    outlet_pressure_pa: number('outlet-pressure'),
    temperature_c: number('temperature'),
    reference_pressure_kpa: number('reference-pressure'),
    ...(refTempC !== null ? {inlet_flow_ref_c: refTempC} : {}),
    ...(isPemfcFluid(fluidKey) && areaCm2 > 0 && jACm2 > 0 ? {
      pemfc_active_area_cm2: areaCm2,
      pemfc_current_density_a_cm2: jACm2,
    } : {}),
    ...(humid ? {
      humidifier_temperature_c: number('humidifier-temperature'),
      vapor_mole_fraction: currentVaporFraction(prefix),
      ...(value('inlet-condition') === 'flow' ? {inlet_flow_basis: value('inlet-flow-basis')} : {}),
    } : {}),
  };
}

function sourceInletArea(run) {
  return run?.mesh?.inlet_area_mm2 ?? run?.setup?.inlet?.area_mm2;
}

function parseFlowSweepEntries() {
  const raw = byId('saved-flow-sweep-values')?.value ?? '';
  const tokens = raw.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
  const values = [];
  for (const token of tokens) {
    const num = Number(token);
    if (!Number.isFinite(num) || num <= 0) return {error: '모든 유량·속도는 0보다 큰 숫자여야 합니다.'};
    if (values.some(v => Math.abs(v - num) <= 1e-9 * Math.max(1, v, num))) {
      return {error: '중복된 값이 있습니다. 서로 다른 값을 입력하세요.'};
    }
    values.push(num);
  }
  if (values.length < 2 || values.length > 12) return {error: '2~12개의 값을 쉼표로 구분해 입력하세요.'};
  return {values};
}

function syncSavedFlowSweep(fillDefaults = false) {
  const toggle = byId('saved-flow-sweep-enabled');
  const fields = byId('saved-flow-sweep-fields');
  const input = byId('saved-flow-sweep-values');
  const unitSpan = byId('saved-flow-sweep-unit');
  const note = byId('saved-flow-sweep-note');
  const submitBtn = byId('mesh-solve-submit');
  if (!toggle || !fields) return;
  const steady = byId('saved-mode').value === 'steady';
  const area = sourceInletArea(solveSource);
  const allowed = steady && (byId('saved-inlet-condition').value === 'speed' || area > 0);
  toggle.disabled = !allowed;
  if (!allowed) toggle.checked = false;
  fields.hidden = !toggle.checked;
  const unit = byId('saved-inlet-unit').value;
  const kind = byId('saved-inlet-condition').value;
  const humid = kind === 'flow' && isHumidifiedFluid(byId('saved-fluid').value);
  const basisText = humid && byId('saved-inlet-flow-basis')?.value === 'dry' ? ' · 건조 기준' : '';
  unitSpan.textContent = `(${inletUnitLabel(unit)}${basisText})`;
  if (toggle.checked && fillDefaults && !input.value.trim()) {
    const base = byId('saved-inlet-value').valueAsNumber;
    const seed = Number.isFinite(base) && base > 0 ? base : 100;
    input.value = [0.5, 0.75, 1, 1.25, 1.5].map(m => Number((seed * m).toPrecision(3))).join(', ');
  }
  if (!toggle.checked) {
    submitBtn.textContent = '해석 실행';
    note.textContent = '';
    delete note.dataset.tone;
    return;
  }
  const parsed = parseFlowSweepEntries();
  if (parsed.error) {
    submitBtn.textContent = '유량 묶음 실행';
    note.textContent = parsed.error;
    note.dataset.tone = 'warning';
    return;
  }
  submitBtn.textContent = `유량 묶음 실행 (${parsed.values.length}건)`;
  const rho = byId('saved-rho').valueAsNumber;
  const mu = byId('saved-mu').valueAsNumber;
  const dh = hydraulicDiameter(solveSource?.setup?.inlet);
  const speeds = parsed.values.map(v => inletValueToSpeed('saved-', area, v, unit));
  if (Number.isFinite(rho) && Number.isFinite(mu) && rho > 0 && mu > 0 && dh > 0) {
    const res = speeds.map(s => rho * s * (dh * 1e-3) / mu);
    const minRe = Math.min(...res), maxRe = Math.max(...res);
    const chosenModel = byId('saved-flow-model').value;
    const warns = res.some(re => re >= 2000 && re < 4000) || res.some(re => recommendedModel(re) !== chosenModel);
    note.textContent = `예상 Re ${formatCount(Math.round(minRe))} ~ ${formatCount(Math.round(maxRe))}`
      + (warns ? ' · 천이/모델 경계 구간이 포함되어 있습니다.' : ' · 정상 해석을 순차 실행합니다.');
    if (warns) note.dataset.tone = 'warning'; else delete note.dataset.tone;
  } else {
    note.textContent = `${parsed.values.length}건을 순차 실행하고 완료 후 ΔP–Q 곡선으로 비교합니다.`;
    delete note.dataset.tone;
  }
}

// Seconds for the inlet flow to pass 40 body lengths (length = sqrt of the frontal area): 10 to forget the
// initial field, as cfd_case.AVERAGING_BODY_LENGTHS, and 30 to average. Two digits; null without a body.
function suggestedTransientEnd(run) {
  const seconds = 40 * Math.sqrt(run.summary?.aerodynamics?.frontal_area_m2) / Math.abs(run.setup.inlet_speed_m_s);
  return seconds > 0 && Number.isFinite(seconds) ? Number(seconds.toPrecision(2)) : null;
}

function openMeshSolveDialog({continueTransient = false} = {}) {
  if (submitting || !canReuseMesh(shownRun) || !canRunSolver()) return;
  solveSource = shownRun;
  const setup = solveSource.setup;
  const values = {
    fluid: setup.fluid, rho: setup.rho, mu: setup.mu,
    'inlet-condition': setup.inlet_kind ?? 'speed',
    'outlet-mode': setup.outlet_mode ?? 'target', 'outlet-pressure': setup.outlet_pressure_pa,
    temperature: setup.temperature_c ?? 20, 'reference-pressure': setup.reference_pressure_kpa ?? 101.325,
    'humidifier-temperature': setup.humidifier_temperature_c ?? 86,
    'inlet-flow-basis': setup.inlet_flow_basis ?? 'dry',
    'inlet-flow-ref': setup.inlet_flow_ref_c != null ? String(setup.inlet_flow_ref_c) : '',
    'pemfc-area': setup.pemfc?.active_area_cm2 ?? 1,
    'pemfc-current': setup.pemfc?.current_density_a_cm2 ?? 1,
    'compute-backend': defaultComputeBackend(),
    mode: continueTransient ? 'transient' : setup.mode,
    'end-time': setup.end_time_s ?? (continueTransient && suggestedTransientEnd(solveSource)) ?? 0.1,
    'time-step-mode': setup.time_step_mode ?? (setup.step_count ? 'fixed' : 'adaptive'),
    'time-step': setup.step_count ?? setup.requested_step_count
      ?? Math.max(1, Math.min(100000, Math.round((setup.end_time_s ?? 0.1) / (setup.time_step_s ?? 0.001)))),
    'save-mode': (setup.video_seconds || setup.video_fps || setup.save_count === 120) ? 'video' : setup.save_count ? 'count' : setup.save_interval_s ? 'interval' : 'auto',
    'save-video-seconds': setup.video_seconds ?? 5,
    'save-video-fps': String(setup.video_fps ?? 24),
    'save-start': setup.save_start_s ?? 0,
    'save-count': setup.save_count ?? 20,
    'save-interval': setup.save_interval_s ?? '',
  };
  for (const [field, value] of Object.entries(values)) byId('saved-' + field).value = value;
  byId('saved-save-vorticity').checked = Boolean(setup.save_vorticity);
  refreshFluidNote('saved-');
  // Start from the saved model; the Reynolds number re-checks it as conditions change.
  byId('saved-flow-model').value = setup.flow_model ?? 'laminar';
  byId('saved-convection-scheme').value = setup.convection_scheme ?? 'upwind';
  byId('saved-max-courant').value = String(setup.max_courant ?? 0.5);
  byId('saved-init-steady').checked = false;
  modelChosen['saved-'] = false;
  const inletArea = sourceInletArea(solveSource);
  if (!(inletArea > 0)) byId('saved-inlet-condition').value = 'speed';
  showInletUnits('saved-', setup.inlet_unit);
  setInletValue('saved-', setup.inlet_speed_m_s, inletArea);
  showOutletFields('saved-');
  resetSchedule('saved-', setup.flow_schedule);
  byId('saved-probe-points').value = (setup.probe_points_mm ?? []).map(point => point.join(', ')).join('\n');
  const bounds = solveSource.mesh?.bounds_mm;
  byId('saved-probe-bounds').textContent = '입출구 압력차와 입구 유량은 매 스텝 기록합니다. 관찰 점을 적으면 그 위치의 속도·압력도 매 스텝 기록합니다.'
    + (bounds ? ' 메쉬 범위: ' + 'xyz'.split('').map((axis, i) => axis + ' ' + formatDisplayNumber(bounds[i])
      + '~' + formatDisplayNumber(bounds[i + 3])).join(', ') + ' mm' : '');
  byId('saved-inlet-condition').options[1].disabled = !(inletArea > 0);
  const solveSourceEl = byId('mesh-solve-source');
  solveSourceEl.textContent = shortRunId(solveSource.id) + ' · 목표 메쉬 길이 '
    + format(setup.mesh_mm, 'mm') + ' · 입구 면적 ' + formatArea(inletArea);
  solveSourceEl.title = solveSource.id;
  showTransientFields('saved-');
  if (continueTransient) byId('saved-init-steady').checked = !byId('saved-init-steady').disabled;
  const sweepToggle = byId('saved-flow-sweep-enabled');
  if (sweepToggle) sweepToggle.checked = false;
  if (byId('saved-flow-sweep-values')) byId('saved-flow-sweep-values').value = '';
  syncSavedFlowSweep(false);
  updateConditionNotes('saved-');
  notice('mesh-solve-error', '');
  byId('mesh-solve-dialog').showModal();
}

async function submitSavedMesh(event) {
  event.preventDefault();
  if (submitting || !solveSource || !canRunSolver()) return;
  const source = solveSource;
  const sweepOn = Boolean(byId('saved-flow-sweep-enabled')?.checked);
  const area = sourceInletArea(source);
  const body = {
    fluid: byId('saved-fluid').value, rho: byId('saved-rho').valueAsNumber, mu: byId('saved-mu').valueAsNumber,
    compute_backend: byId('saved-compute-backend').value,
    ...boundaryInputs('saved-', area), mode: byId('saved-mode').value,
    live: byId('saved-mode').value === 'transient',
  };
  if (sweepOn) {
    const parsed = parseFlowSweepEntries();
    if (parsed.error) {
      notice('mesh-solve-error', parsed.error);
      return;
    }
    const unit = byId('saved-inlet-unit').value;
    body.flow_sweep_speeds_m_s = parsed.values.map(v => inletValueToSpeed('saved-', area, v, unit));
    body.flow_sweep_labels = parsed.values.map(v => `${formatDisplayNumber(v)} ${inletUnitLabel(unit)}`);
  }
  submitting = true;
  refreshButtons();
  notice('mesh-solve-error', '');
  notice('request-error', '');
  if (byId('saved-mode').value === 'transient') {
    if (byId('saved-time-step-mode').value === 'adaptive') {
      body.max_courant = Number(byId('saved-max-courant').value) || 0.5;
    }
    if (byId('saved-init-steady').checked && !byId('saved-init-steady').disabled) {
      body.init_from_steady = true;
    }
  }
  try {
    Object.assign(body,timedInputs('saved-'));
    const input=estimateInput('saved-');
    if(input) body._estimate=estimateRun(input)?.totalSeconds;
    const res = await request(runPath + '/' + source.id + '/solve', body);
    const run = res.run ?? res;
    if (Array.isArray(res.ids)) {
      for (const id of res.ids) {
        if (!compareIds.includes(id) && compareIds.length < compareLimit) compareIds.push(id);
      }
      saveCompared();
    }
    byId('mesh-solve-dialog').close();
    chooseRun(run.id, 'pushState');
    navigateStep('run');
    showRun(run);
    byId('run-progress').scrollIntoView({block: 'nearest'});
    refresh();
  } catch (error) {
    notice('mesh-solve-error', error.message);
  } finally {
    submitting = false;
    refreshButtons();
  }
}

for (const [role, select] of Object.entries(ports)) {
  select.onfocus = () => setActivePort(role);
  select.onchange = () => setPort(role, select.value);
}
document.querySelectorAll('input[name="pick-role"]').forEach((button) => {
  button.onchange = () => setActivePort(button.value);
});
document.querySelectorAll('[data-view]').forEach((button) => {
  button.onclick = () => viewport?.setView(button.dataset.view);
});
byId('port-view').onclick = () => viewport?.viewSketchPlane(planarFaces.get(pickSelect(activePort).value)?.plane);
byId('gdl-face').addEventListener('focus', () => setActivePort('gdl'));
byId('gdl-face').addEventListener('change', () => {
  setActivePort('gdl');
  syncPorts();
});
byId('slip-auto').onclick = autoSelectOuterSlip;
byId('slip-clear').onclick = () => {
  slipRefs.clear();
  freestreamRefs.clear();
  movingGroundRefs.clear();
  byId('pick-status').textContent = '외벽·바닥 경계 지정을 모두 해제해 일반 벽으로 되돌렸습니다.';
  syncPorts();
  rememberConditions();
};
byId('refinement-box-enabled').addEventListener('change', () => {
  if (byId('refinement-box-enabled').checked && !refinementBoxRequest()) autoFitRefinementBox(true);
  updateRefinementBoxUi();
  rememberConditions();
});
byId('refinement-box-auto').onclick = () => {
  autoFitRefinementBox(false);
  rememberConditions();
};
for (const id of ['refinement-box-level', ...boxCoordIds]) {
  byId(id).addEventListener('input', updateRefinementBoxUi);
  byId(id).addEventListener('change', updateRefinementBoxUi);
}
byId('fit-view').onclick = () => viewport?.fit();
document.querySelectorAll('[data-mesh-view]').forEach((button) => {
  button.onclick = () => {
    meshViewport?.setView(button.dataset.meshView);
    meshViewport?.fit();
  };
});
byId('mesh-fit').onclick = () => meshViewport?.fit();
byId('mesh-hide-face').onclick = hideMeshFace;
byId('mesh-show-faces').onclick = showMeshFaces;
byId('mesh-body-only').onclick = () => setMeshBodyOnly(!meshBodyOnly || Boolean(byId('mesh-section').value));
byId('mesh-clip').onchange = () => { stopMeshSweep(); stopMeshPreload(); loadMeshPreview(false).then(() => startMeshPreload()); };
const meshSliceModeSelect = byId('mesh-slice-mode');
if (meshSliceModeSelect) {
  meshSliceModeSelect.value = readMeshSliceMode();
  meshSliceModeSelect.onchange = () => {
    writeMeshSliceMode(meshSliceModeSelect.value);
  };
}
window.addEventListener('flowform:slice-mode', (event) => {
  const mode = event.detail;
  if (meshSliceModeSelect && meshSliceModeSelect.value !== mode) meshSliceModeSelect.value = mode;
  if (mode === 'preload') startMeshPreload();
  else stopMeshPreload();
});
const meshWireframeSlider = byId('mesh-wireframe-opacity');
if (meshWireframeSlider) {
  meshWireframeSlider.oninput = () => {
    const out = byId('mesh-wireframe-opacity-value');
    if (out) out.textContent = meshWireframeSlider.value + ' %';
    meshViewport?.setWireframeOpacity(Number(meshWireframeSlider.value) / 100);
  };
}
byId('quality-threshold').onchange = () => loadMeshPreview(false);
// H hides the picked mesh face while the mesh step is shown (as in CAD).
window.addEventListener('keydown', (event) => {
  if (event.key.toLowerCase() !== 'h' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  if (event.target instanceof HTMLElement && event.target.closest('input, select, textarea, [contenteditable]')) return;
  if (document.body.dataset.step !== 'mesh' || !meshSelected) return;
  event.preventDefault();
  hideMeshFace();
});
byId('mesh-section-view').onclick = () => {
  meshViewport?.setView(sectionViews[byId('mesh-section').value]);
  meshViewport?.fit();
};
byId('mesh-section').onchange = (event) => {
  clearTimeout(previewTimer);
  const section = ['x','y','z'].includes(event.target.value);
  byId('mesh-slice').hidden = !section;
  byId('quality-threshold-field').hidden = event.target.value !== 'quality';
  byId('mesh-section-view').hidden = !section;
  byId('mesh-patch-key').hidden = section;
  if (section) showSlicePosition();
  stopMeshSweep();
  stopMeshPreload();
  loadMeshPreview(true).then(() => startMeshPreload());
};
async function triggerMeshSlice() {
  if (meshSliceBusy) {
    meshSliceQueued = true;
    return;
  }
  meshSliceBusy = true;
  try {
    await loadMeshPreview(false, {interactive: true});
  } finally {
    meshSliceBusy = false;
  }
  if (meshSliceQueued) {
    meshSliceQueued = false;
    triggerMeshSlice();
  }
}

const meshSweepPlayBtn = byId('mesh-sweep-play');
const meshSweepSecondsInput = byId('mesh-sweep-seconds');
const meshSweepLoopCheck = byId('mesh-sweep-loop');
const meshSweepExportBtn = byId('mesh-sweep-export');
const meshSweepStatusEl = byId('mesh-sweep-status');
let meshSweepRaf = 0;
let meshSweepExporting = null;

if (meshSweepExportBtn && !webmAvailable()) {
  meshSweepExportBtn.disabled = true;
  meshSweepExportBtn.title = '영상 저장은 최신 Chrome 또는 Edge에서 사용할 수 있습니다.';
}

function stopMeshSweep() {
  if (meshSweepRaf) {
    cancelAnimationFrame(meshSweepRaf);
    meshSweepRaf = 0;
  }
  if (meshSweepPlayBtn) meshSweepPlayBtn.textContent = '스윕 재생';
}

function applyMeshSweepFraction(frac) {
  const slider = byId('mesh-position');
  slider.value = String(Math.round(Math.max(0, Math.min(1, frac)) * 1000));
  showSlicePosition();
  const axis = byId('mesh-section').value;
  if (readMeshSliceMode() === 'preload' && ['x', 'y', 'z'].includes(axis) && !byId('mesh-clip').checked && lastMeshWireframe) {
    const snapFrac = Math.round(sliceFraction() * (MESH_PRELOAD_STEPS - 1)) / (MESH_PRELOAD_STEPS - 1);
    const cached = meshSliceCache.get(meshRunId + ':' + axis + ':' + snapFrac);
    if (cached) {
      meshViewport.setModel(meshModel(cached, axis, lastMeshWireframe));
      return;
    }
  }
  triggerMeshSlice();
}

function startMeshSweep() {
  if (meshSweepRaf) { stopMeshSweep(); return; }
  const axis = byId('mesh-section').value;
  if (!meshRunId || !['x', 'y', 'z'].includes(axis) || meshSweepExporting) return;
  const durationMs = Math.min(30, Math.max(1, Number(meshSweepSecondsInput?.value) || 6)) * 1000;
  const bounce = Boolean(meshSweepLoopCheck?.checked);
  let startFrac = sliceFraction();
  if (startFrac >= 0.999) startFrac = 0;
  const startedAt = performance.now() - startFrac * durationMs;
  if (meshSweepPlayBtn) meshSweepPlayBtn.textContent = '스윕 정지';
  if (meshSweepStatusEl) meshSweepStatusEl.textContent = '';
  const tick = (now) => {
    if (!meshSweepRaf) return;
    const elapsed = now - startedAt;
    let frac;
    if (bounce) {
      const cycle = (elapsed % (durationMs * 2)) / durationMs;
      frac = cycle <= 1 ? cycle : 2 - cycle;
    } else {
      frac = elapsed / durationMs;
      if (frac >= 1) {
        applyMeshSweepFraction(1);
        stopMeshSweep();
        if (readMeshSliceMode() !== 'standard') loadMeshPreview(false, {interactive: false});
        return;
      }
    }
    applyMeshSweepFraction(frac);
    meshSweepRaf = requestAnimationFrame(tick);
  };
  meshSweepRaf = requestAnimationFrame(tick);
}

if (meshSweepPlayBtn) meshSweepPlayBtn.onclick = startMeshSweep;
if (meshSweepExportBtn) {
  meshSweepExportBtn.onclick = async () => {
    if (meshSweepExporting) { meshSweepExporting.abort(); return; }
    const axis = byId('mesh-section').value;
    const canvas = byId('mesh-canvas');
    if (!meshRunId || !['x', 'y', 'z'].includes(axis) || !meshViewport || !canvas.clientWidth || !canvas.clientHeight) return;
    stopMeshSweep();
    stopMeshPreload();
    const plan = sweepPlan(meshSweepSecondsInput?.value, 24, Boolean(meshSweepLoopCheck?.checked));
    const controller = new AbortController();
    meshSweepExporting = controller;
    meshSweepExportBtn.textContent = '저장 취소';
    if (meshSweepPlayBtn) meshSweepPlayBtn.disabled = true;
    const slider = byId('mesh-position');
    const savedPos = slider.value;
    const id = meshRunId;
    const clip = byId('mesh-clip').checked;
    const savedName = shownRun?.label || shownRun?.setup?.project_name;
    const output = document.createElement('canvas');
    const scale = Math.min(1, 960 / canvas.clientWidth, 640 / canvas.clientHeight);
    output.width = Math.max(2, 2 * Math.round(canvas.clientWidth * scale / 2));
    output.height = 2 * Math.round(canvas.clientHeight * scale / 2) + 46;
    const ctx = output.getContext('2d');
    try {
      const wireframe = await wireframeForRun(id);
      controller.signal.throwIfAborted();
      const blob = await encodeWebm(output, plan, async (_index, slot) => {
        const frac = plan.fractions[slot];
        const data = clip
          ? await request(runPath + '/' + id + '/mesh-preview?' + new URLSearchParams({axis, fraction: frac, clip: 1}), undefined, controller.signal)
          : await fetchMeshSectionBinary(id, axis, frac, controller.signal, false);
        controller.signal.throwIfAborted();
        slider.value = String(Math.round(frac * 1000));
        showSlicePosition();
        const model = meshModel(data, axis, wireframe);
        meshViewport.setModel(model);
        if (model.domain || model.wireframe) meshViewport.setFocus('domain');
        ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--scene-bg').trim() || '#101923';
        ctx.fillRect(0, 0, output.width, output.height);
        if (!meshViewport.captureTo(ctx, 0, 46, output.width, output.height - 46)) {
          throw new Error('메쉬 단면을 화면에 표시한 상태에서 다시 영상으로 저장해 주세요.');
        }
        ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim() || '#eef5fc';
        ctx.font = '600 15px system-ui, sans-serif';
        ctx.fillText('Mesh (메쉬) · ' + axis.toUpperCase() + ' = ' + captureLength(data.section_position_mm), 14, 20, output.width - 28);
        ctx.font = '13px system-ui, sans-serif';
        ctx.fillText('단면의 메쉬 셀 ' + formatCount(data.section_cells) + '개', 14, 39, output.width - 28);
        if (meshSweepStatusEl && (slot % 5 === 0 || slot + 1 === plan.samples.length)) {
          meshSweepStatusEl.textContent = '스윕 저장 중 · ' + (slot + 1) + ' / ' + plan.samples.length + '장';
        }
      }, controller.signal);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = publicationName(savedName, ['메쉬', axis.toUpperCase() + '스윕'], id, 'webm');
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (meshSweepStatusEl) meshSweepStatusEl.textContent = 'WebM 저장 완료';
    } catch (error) {
      if (!controller.signal.aborted && error.name !== 'AbortError' && meshSweepStatusEl) {
        meshSweepStatusEl.textContent = error.message;
      } else if (meshSweepStatusEl) {
        meshSweepStatusEl.textContent = '저장이 취소되었습니다.';
      }
    } finally {
      if (meshSweepExporting === controller) meshSweepExporting = null;
      meshSweepExportBtn.textContent = 'WebM 저장';
      if (meshSweepPlayBtn) meshSweepPlayBtn.disabled = false;
      slider.value = savedPos;
      showSlicePosition();
      loadMeshPreview(false);
    }
  };
}

byId('mesh-position').oninput = () => {
  stopMeshSweep();
  showSlicePosition();
  clearTimeout(previewTimer);
  const axis = byId('mesh-section').value;
  if (readMeshSliceMode() === 'preload' && ['x', 'y', 'z'].includes(axis) && !byId('mesh-clip').checked && lastMeshWireframe) {
    const snapFrac = Math.round(sliceFraction() * (MESH_PRELOAD_STEPS - 1)) / (MESH_PRELOAD_STEPS - 1);
    const cached = meshSliceCache.get(meshRunId + ':' + axis + ':' + snapFrac);
    if (cached) {
      meshViewport.setModel(meshModel(cached, axis, lastMeshWireframe));
      return;
    }
  }
  triggerMeshSlice();
};
byId('mesh-position').onchange = () => {
  if (readMeshSliceMode() !== 'standard') {
    loadMeshPreview(false, {interactive: false});
  }
};
byId('solve-mesh-button').onclick = () => openMeshSolveDialog();
byId('continue-transient').onclick = () => openMeshSolveDialog({continueTransient: true});
byId('mesh-solve-form').onsubmit = submitSavedMesh;
// The close event waits for the next painted frame; a dialog reopened before it keeps its new source.
byId('mesh-solve-dialog').onclose = event => { if (!event.currentTarget.open) solveSource = null; };
byId('mesh-solve-dialog').oncancel = (event) => { if (submitting) event.preventDefault(); };
byId('mesh-solve-cancel').onclick = () => byId('mesh-solve-dialog').close();
byId('flow-form').onsubmit = submitRun;
async function controlRun(action,body) {
  if(!shownRun) return;
  try {
    await request(runPath+'/'+shownRun.id+'/'+action,body);
    shownRun=null;
    await refresh();
  } catch(error){ notice('request-error',error.message); }
}
byId('stop-run').onclick = async () => {
  const button = byId('stop-run');
  button.disabled = true;
  await controlRun('stop', {});
  if (!shownRun?.stop_requested) button.disabled = false;
};
async function finishShownRun() {
  const run = shownRun;
  if (!run || requestingFinish || run.finish_requested || run.stop_requested) return;
  requestingFinish = run.id;
  showProgress(run);
  notice('request-error', '');
  try {
    await request(runPath + '/' + run.id + '/finish', {});
    pendingFinishPreview = run.id;
    if (shownRun?.id === run.id) shownRun = null;
    await refresh();
  } catch (error) {
    pendingTransient = null;
    notice('request-error', error.message);
  } finally {
    requestingFinish = null;
    showProgress(shownRun);
  }
}
byId('finish-run').onclick = finishShownRun;
byId('advice-finish').onclick = finishShownRun;
byId('advice-transient').onclick = () => {
  pendingTransient = shownRun?.id;
  finishShownRun();
};
byId('advice-continue').onclick = () => {
  adviceDismissed.add(shownRun?.id);
  showSteadyAdvice(shownRun);
};
byId('live-inlet').onsubmit = async event => {
  event.preventDefault();
  const id = shownRun.id;
  const ml_min = byId('live-rate').valueAsNumber;
  try {
    await request(runPath + '/' + id + '/inlet', {ml_min});
    if (shownRun?.id === id) byId('live-message').textContent = format(ml_min) + ' mL/min 변경 접수';
  } catch (error) {
    if (shownRun?.id === id) byId('live-message').textContent = error.message;
  }
};
byId('open-model').onclick = () => byId('load-model').click();
byId('load-model').onchange = async (event) => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  notice('request-error', '');
  try {
    if (file.size > 6 * 1024 * 1024) throw new Error('CAD 프로젝트는 6 MiB까지 열 수 있습니다.');
    const source = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
    await loadDomain(source);
  } catch (error) {
    notice('request-error', 'CAD 프로젝트를 읽을 수 없습니다. ' + error.message);
  }
};
for (const prefix of ['', 'saved-']) {
  // Runs before the form's listener, so the notes see the user's choice.
  byId(prefix + 'flow-model').onchange = () => { modelChosen[prefix] = true; };
  byId(prefix + 'fluid').onchange = () => changeFluid(prefix);
  for (const id of ['temperature', 'reference-pressure', 'humidifier-temperature']) {
    byId(prefix + id).addEventListener('input', () => {
      if (byId(prefix + 'fluid').value !== 'custom') changeFluid(prefix);
    });
  }
  for (const id of ['rho', 'mu']) byId(prefix + id).oninput = () => {
    byId(prefix + 'fluid').value = 'custom';
    showHumidifiedControls(prefix);
    showFluidNote(prefix, null);
    updateInletEquivalent(prefix);
  };
  for (const id of ['end-time', 'time-step']) byId(prefix + id).oninput = () => showTimeStep(prefix);
  byId(prefix + 'time-step-mode').onchange = () => showTimeStep(prefix);
  byId(prefix + 'save-mode').onchange = () => showContourSaveFields(prefix);
  byId(prefix + 'save-video-fps').onchange = () => showContourSaveFields(prefix);
  byId(prefix + 'save-vorticity').onchange = () => showContourSaveFields(prefix);
  for (const id of ['save-count', 'save-interval', 'save-start', 'save-video-seconds']) byId(prefix + id).oninput = () => showContourSaveFields(prefix);
  byId(prefix + 'mode').onchange = () => showTransientFields(prefix);
}
for (const prefix of ['', 'saved-']) {
  const area = prefix ? () => sourceInletArea(solveSource) : inletArea;
  byId(prefix + 'inlet-condition').onchange = () => changeInletUnits(prefix, area(), true);
  byId(prefix + 'inlet-unit').onchange = () => changeInletUnits(prefix, area(), false);
  byId(prefix + 'inlet-flow-basis').onchange = () => updateInletEquivalent(prefix);
  byId(prefix + 'inlet-flow-ref').onchange = () => updateInletEquivalent(prefix);
  for (const id of ['pemfc-area', 'pemfc-current']) {
    byId(prefix + id)?.addEventListener('input', () => updateInletEquivalent(prefix));
  }
  byId(prefix + 'pemfc-apply-lambda')?.addEventListener('click', () => {
    const fluidKey = byId(prefix + 'fluid')?.value;
    const targetLambda = byId(prefix + 'pemfc-target-lambda')?.valueAsNumber;
    const info = pemfcStoichiometry({
      fluidKey,
      actualMlMin: 0,
      temperatureC: byId(prefix + 'temperature')?.valueAsNumber,
      pressureKpa: byId(prefix + 'reference-pressure')?.valueAsNumber,
      vaporFraction: isHumidifiedFluid(fluidKey) ? currentVaporFraction(prefix) : 0,
      refTempC: currentFlowRefC(prefix),
      basis: byId(prefix + 'inlet-flow-basis')?.value ?? 'dry',
      activeAreaCm2: byId(prefix + 'pemfc-area')?.valueAsNumber,
      currentDensityACm2: byId(prefix + 'pemfc-current')?.valueAsNumber,
    });
    const req = info?.requiredInputMlMin(targetLambda);
    if (!Number.isFinite(req) || req <= 0) return;
    const cond = byId(prefix + 'inlet-condition');
    if (cond.value !== 'flow') {
      cond.value = 'flow';
      showInletUnits(prefix, 'mL/min');
    } else {
      byId(prefix + 'inlet-unit').value = 'mL/min';
      byId(prefix + 'inlet-unit').dataset.previous = 'mL/min';
    }
    byId(prefix + 'inlet-value').value = Number(req.toPrecision(6));
    updateInletEquivalent(prefix);
    updateConditionNotes(prefix);
  });
  byId(prefix + 'inlet-value').oninput = () => updateInletEquivalent(prefix);
  byId(prefix + 'outlet-mode').onchange = () => showOutletFields(prefix);
  byId(prefix + 'schedule-toggle').onclick = () => setScheduleOpen(prefix, byId(prefix + 'schedule-fields').hidden);
  byId(prefix + 'schedule-add').onclick = () => addScheduleRow(prefix);
  showInletUnits(prefix);
  showOutletFields(prefix);
  resetSchedule(prefix);
}
for (const [form, prefix] of [['flow-form', ''], ['mesh-solve-form', 'saved-']]) {
  // Fluid, inlet, mode, mesh and schedule edits all change the Reynolds
  // number and the run estimate.
  for (const type of ['input', 'change', 'click']) {
    byId(form).addEventListener(type, () => {
      updateConditionNotes(prefix);
      if (prefix === 'saved-') syncSavedFlowSweep(false);
    });
  }
}
byId('saved-flow-sweep-enabled')?.addEventListener('change', () => syncSavedFlowSweep(true));
byId('saved-flow-sweep-values')?.addEventListener('input', () => syncSavedFlowSweep(false));
byId('open-sweep-compare')?.addEventListener('click', () => {
  const group = byId('open-sweep-compare')?.dataset.group;
  if (!group) return;
  const ids = historyThumbnailRuns
    .filter(r => r.status === 'complete' && !r.mesh_only && r.setup?.flow_sweep_group === group)
    .map(r => r.id)
    .slice(0, compareLimit);
  if (!ids.length) return;
  compareIds = ids;
  saveCompared();
  historyKey = '';
  navigateStep('history');
  showDesignComparison();
  byId('design-compare')?.scrollIntoView({behavior: 'smooth', block: 'start'});
});
for (const type of ['input', 'change', 'click']) byId('flow-form').addEventListener(type, rememberConditions);
byId('run-error-setup').onclick = event => {
  const tab = event.currentTarget.dataset.tab;
  if (!tab) return;
  navigateStep('setup');
  showSetupTab(tab, true);
  byId(event.currentTarget.dataset.gdl === 'true' ? 'gdl-fields' : 'setup-mesh').scrollIntoView({block: 'center'});
};
byId('run-error-log').onclick = event => {
  const log = event.currentTarget.dataset.log;
  if (!shownRun?.logs?.includes(log)) return;
  byId('log-select').value = log;
  const panel = byId('log-panel');
  panel.open = true;
  showLog();
  panel.scrollIntoView({block: 'nearest'});
};
byId('log-panel').ontoggle = () => { if (byId('log-panel').open) showLog(); };
byId('log-select').onchange = showLog;
byId('chart-axis').onchange = () => drawChart(shownRun?.profile);
const meshNames = {'gmsh-tetra': 'Tetrahedral Delaunay (사면체)', 'tetra-hxt': 'Tetrahedral HXT (사면체)',
  'hex-sweep': 'Hex Sweep (육면체 스윕)', 'hex-dominant': 'Hex Sweep + 프리즘 (이전 방식)',
  'snappy-hex': 'Hex Dominant (헥스 도미넌트 · snappyHexMesh)'};
const stepLinks = [...document.querySelectorAll('[data-step]')];
let qualityRun = '';
let residualKey = '';
let residualRequest;
let qualityWanted = '';
let meshCheckWanted = '';
let meshCheckRun = '';
let meshCheckRegions = [];
let storageRead = false;
function navigateStep(step, updateURL = true) {
  const active = stepLinks.find(link => link.dataset.step === step) || stepLinks[0];
  document.body.dataset.step = active.dataset.step;
  const host = byId(active.dataset.step === 'results' ? 'result-residuals' : 'run-residuals');
  const monitor = byId('solver-monitor');
  if (monitor.parentElement !== host) host.append(monitor);
  for (const link of stepLinks) {
    if (link === active) link.setAttribute('aria-current', 'step');
    else link.removeAttribute('aria-current');
  }
  if (updateURL && location.hash !== active.hash) history.pushState(null, '', active.hash);
  if (active.dataset.step === 'mesh' && qualityWanted) loadQuality(qualityWanted);
  if (active.dataset.step === 'mesh' && meshCheckWanted) loadMeshCheck(meshCheckWanted);
  if (active.dataset.step === 'history' && !storageRead) refreshStorage();
  reportUiState();
}
for (const link of stepLinks) link.onclick = event => {
  event.preventDefault();
  navigateStep(link.dataset.step);
};
function currentStep() {
  return stepLinks.find(link => link.hash === location.hash)?.dataset.step ||
    (location.hash === '#results-contour' ? 'results' : 'setup');
}
navigateStep(currentStep(), false);

function showTimeStep(prefix) {
  const end = byId(prefix + 'end-time').valueAsNumber;
  const count = byId(prefix + 'time-step').valueAsNumber;
  const fixed = byId(prefix + 'time-step-mode').value === 'fixed';
  const transient = byId(prefix + 'mode').value === 'transient';
  const maxCoEl = byId(prefix + 'max-courant');
  if (maxCoEl) {
    const showCo = transient && !fixed;
    byId(prefix + 'max-courant-field').hidden = !showCo;
    maxCoEl.disabled = !showCo;
  }
  const initField = byId(prefix + 'init-steady-field');
  if (initField) {
    const canInit = transient && solveSource?.status === 'complete' && !solveSource?.mesh_only
      && solveSource?.setup?.mode === 'steady';
    initField.hidden = !canInit;
    byId(prefix + 'init-steady-note').hidden = !canInit;
    byId(prefix + 'init-steady').disabled = !canInit;
    if (!canInit) byId(prefix + 'init-steady').checked = false;
  }
  byId(prefix + 'time-step-label').textContent = fixed ? 'Solver Steps (솔버 스텝 수)' : 'Base Solver Steps (기준 솔버 스텝 수)';
  byId(prefix + 'time-step-preview').textContent = end > 0 && count > 0
    ? (fixed ? '고정 Δt = ' : '최대 Δt = ') + format(end / count, 's')
      + (fixed ? '' : ' · 실제 Δt와 스텝 수는 Courant 수로 정해집니다. 실행 예상을 확인하세요.') : '';
  showContourSaveFields(prefix);
}

async function changeHistoryRun(id, action, body) {
  notice('request-error', '');
  try {
    await request(runPath + '/' + id + '/' + action, body);
    if (id === chosen) {
      if (action === 'archive') chooseRun(null, 'replaceState');
      else shownRun = null;
    }
    await refresh();
    if (['archive', 'restore', 'purge'].includes(action)) refreshStorage();
  } catch (error) {
    notice('request-error', error.message);
  }
}
byId('archived-runs').onchange = () => { refresh(); refreshStorage(); };

// Folder sizes are summed on request, so this runs on demand, not with each poll.
function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return Number(value.toPrecision(3)).toLocaleString('ko-KR') + ' ' + units[unit];
}

function showStorage(storage, freed) {
  const parts = ['Storage (저장 용량) ' + formatBytes(storage.total_bytes) + ' · 실행 ' + formatCount(storage.runs) + '건'];
  if (storage.archived_bytes > 0) parts.push('삭제된 기록 ' + formatBytes(storage.archived_bytes) + ' (영구 삭제 전까지 남음)');
  if (storage.reclaimable_bytes > 0) parts.push('정리 가능 ' + formatBytes(storage.reclaimable_bytes));
  if (freed !== undefined) parts.push(freed > 0 ? formatBytes(freed) + ' 정리함' : '정리할 파일 없음');
  byId('storage-summary').textContent = parts.join(' · ');
  byId('storage-compact').hidden = !(storage.reclaimable_bytes > 0);
}

async function refreshStorage() {
  storageRead = true;
  try {
    showStorage(await request('/api/flow/storage'));
  } catch {
    byId('storage-summary').textContent = '';
  }
}

byId('storage-compact').onclick = async () => {
  const button = byId('storage-compact');
  button.disabled = true;
  notice('request-error', '');
  try {
    const result = await request('/api/flow/storage/compact', {});
    showStorage(result, result.freed_bytes);
  } catch (error) {
    notice('request-error', error.message);
  } finally {
    button.disabled = false;
  }
};

// Cells above an angle from the non-orthogonality bands (mesh_quality.ANGLE_BANDS);
// the map thresholds (20, 45, 65°) are band edges.
function anglesOver(stats, limit) {
  const first = stats.bands.indexOf(limit);
  return first < 0 ? 0 : stats.counts.slice(first).reduce((sum, count) => sum + count, 0);
}

// Server grades (stats.grades) name each band in order; otherwise five generic
// grades, best last (reverse: lower values are better).
function renderSpectrum(title, stats, reverse, formatValue = format, unit = '') {
  const section = document.createElement('section');
  const heading = document.createElement('h4');
  heading.textContent = title;
  const summary = document.createElement('dl');
  summary.className = 'quality-readouts';
  summary.append(...[['최소', stats.min], ['평균', stats.mean], ['최대', stats.max]]
    .map(([name, value]) => description(name, formatValue(value))));
  const distribution = document.createElement('div');
  distribution.className = 'quality-distribution';
  distribution.setAttribute('aria-hidden', 'true');
  const bands = document.createElement('ul');
  bands.className = 'quality-bands';
  const grades = ['매우 낮음', '낮음', '보통', '양호', '우수'];
  stats.counts.forEach((count, index) => {
    const item = document.createElement('li');
    const grade = reverse ? 4 - index : index;
    const label = document.createElement('strong');
    label.textContent = stats.grades?.[index] ?? grades[grade];
    item.dataset.grade = grade;
    const range = document.createElement('span');
    // The last band also counts values above it (mesh_quality.spectrum).
    const open = index === stats.counts.length - 1 && stats.max > stats.bands[index + 1];
    range.textContent = open ? format(stats.bands[index], unit) + ' 이상'
      : format(stats.bands[index]) + '–' + format(stats.bands[index + 1], unit);
    const value = document.createElement('span');
    value.className = 'quality-count';
    value.textContent = formatCount(count) + '셀';
    item.append(label, range, value);
    if (reverse) bands.prepend(item);
    else bands.append(item);
    if (count > 0) {
      const segment = document.createElement('span');
      segment.dataset.grade = grade;
      segment.style.flexGrow = count;
      if (reverse) distribution.prepend(segment);
      else distribution.append(segment);
    }
  });
  section.append(heading, summary, distribution, bands);
  return section;
}
// Verdict on an external-flow mesh (app.mesh_check, cfd_case.mesh_verdict).
async function loadMeshCheck(id) {
  if (meshCheckRun === id) return;
  meshCheckRun = id;
  byId('mesh-check').hidden = true;
  meshCheckRegions = [];
  showMeshCheckMarkers();
  if (!id) return;
  try {
    const check = await request(runPath + '/' + id + '/mesh-check');
    if (meshCheckRun !== id || !check.rows.length) return;
    const failed = check.rows.filter(row => !row.passed).length;
    byId('mesh-check').hidden = false;
    byId('mesh-check-summary').dataset.passed = String(!failed);
    byId('mesh-check-summary').textContent = failed ? '기준에 못 미친 항목이 ' + failed + '개 있습니다. 해석 전에 확인하세요.'
      : '모든 항목이 기준을 만족합니다.';
    byId('mesh-check-rows').replaceChildren(...check.rows.map(row => {
      const line = document.createElement('tr');
      line.dataset.passed = String(row.passed);
      line.append(...[row.label, row.limit, row.value, row.passed ? '통과' : '미달']
        .map(text => Object.assign(document.createElement('td'), {textContent: text})));
      return line;
    }));
    meshCheckRegions = check.regions;
    byId('mesh-check-weak').hidden = !check.regions.length;
    byId('mesh-check-regions').replaceChildren(...check.regions.map(region => Object.assign(document.createElement('li'), {
      textContent: (region.name === 'walls_body' ? '평면 벽' : layerRegionName({name: region.name}))
        + ' (' + region.point_mm.map(v => format(v)).join(', ') + ' mm) · 부족한 면적은 차체의 ' + format(region.lost_percent, '%')
        + ' · 평균 ' + format(region.average) + '층',
    })));
    showMeshCheckMarkers();
  } catch (error) {
    if (meshCheckRun !== id) return;
    meshCheckRun = '';
    notice('mesh-preview-status', error.message);
  }
}

function showMeshCheckMarkers() {
  const shown = byId('mesh-check-markers').checked ? meshCheckRegions : [];
  meshViewport?.setPathOverlay({lines: [], markers: shown.map(region => ({point: region.point_mm, color: '#f3a354'}))});
}
byId('mesh-check-markers').addEventListener('change', showMeshCheckMarkers);

async function loadQuality(id) {
  if (qualityRun === id) return;
  qualityRun = id;
  byId('quality-spectrum').replaceChildren();
  notice('quality-status', id ? '메쉬 전체 셀의 품질을 계산하는 중…' : '');
  if (!id) return;
  try {
    const q = await request(runPath + '/' + id + '/quality-map');
    if (qualityRun !== id) return;
    const foam = q.skewness.kind === 'openfoam';
    const angle = q.non_orthogonality;
    byId('quality-spectrum').replaceChildren(
      renderSpectrum('Non-orthogonality (비직교각)', angle, true, (value) => format(value, '°'), '°'),
      renderSpectrum(foam ? 'Skewness (OpenFOAM 왜곡도 · checkMesh 한계 4)' : 'Skewness (각도 왜곡도)', q.skewness, true),
      renderSpectrum('Size Ratio (이웃 셀 크기 비)', q.size_ratio, true));
    notice('quality-status', '최대 비직교각 ' + format(q.max_non_orthogonality_deg, '°')
      + ' · 65° 초과 ' + formatCount(anglesOver(angle, 65)) + '셀 · 70° 초과 ' + formatCount(anglesOver(angle, 70)) + '셀'
      + ' · 최대 크기 비 ' + format(q.size_ratio.max)
      + (foam ? ' (비직교각은 checkMesh와 같은 계산)' : ''));
  } catch (error) {
    if (qualityRun === id) notice('quality-status', error.message);
  }
}

function showStepDiagnostics(diagnostics, status) {
  const current = diagnostics?.current;
  const readings = [];
  if (current?.delta_t != null) readings.push('Δt ' + format(current.delta_t, 's'));
  if (current?.max_courant != null) readings.push('스텝 직전 최대 Co ' + format(current.max_courant));
  if (Object.keys(current?.final ?? {}).length) {
    const residuals = Object.entries(current.final).map(([field, value]) => field + ' ' + formatDisplayNumber(value));
    readings.push((current.complete ? '최종 잔차' : '최근 보정 잔차') + ' · ' + residuals.join(' / '));
  }
  notice('solver-diagnostics', readings.join(' · '));

  const first = diagnostics?.first_nonfinite ?? diagnostics?.first_repeated ?? diagnostics?.first_above;
  const location = first ? '처음 ' + formatCount(first.step) + '스텝 / ' + format(first.time, 's') : '';
  const prefix = status === 'complete' ? '완료 · ' : '';
  let message = '';
  if (diagnostics?.first_nonfinite) {
    message = prefix + '수치 이상 · 유효하지 않은 잔차 또는 Co · ' + location;
  } else if (diagnostics?.above_target) {
    message = prefix + (diagnostics.first_repeated ? '수렴 경고' : '잔차 목표 초과');
    message += ' · 최종 잔차 목표 ' + format(diagnostics.tolerance) + ' 초과 '
      + formatCount(diagnostics.above_target) + '/' + formatCount(diagnostics.checked_steps) + '개 스텝 · ' + location;
  } else if (status === 'complete') {
    message = diagnostics?.checked_steps
      ? '검사 가능했던 ' + formatCount(diagnostics.checked_steps) + '개 스텝의 최종 잔차가 목표 이내입니다.'
      : '스텝별 최종 잔차를 판단할 로그가 없습니다.';
  }
  notice('solver-diagnostic-warning', message);
}

async function loadResiduals(run) {
  const id = run?.id ?? '';
  const key = run ? id + ':' + run.status + ':' + run.stage : '';
  const live = run?.status === 'running' && run.stage === 'foamRun';
  const chart = byId('residual-chart');
  const changed = residualKey !== key;
  const newRun = residualKey.split(':')[0] !== id;
  if (!changed && (!live || residualRequest)) return;
  residualKey = key;
  residualRequest?.abort();
  residualRequest = null;
  byId('solver-monitor').hidden = !id;
  const transient = run?.setup?.mode === 'transient';
  const total = run?.setup?.step_count;
  const endTime = Number(run?.setup?.end_time_s);
  if (newRun) {
    chart.replaceChildren();
    setChartPublication(chart, null);
    notice('solver-diagnostics', '');
    notice('solver-diagnostic-warning', '');
    notice('solver-step', transient
      ? '첫 솔버 스텝 대기 중' + (endTime > 0 ? ' · 목표 물리 시간 ' + format(endTime, 's') : (total ? ' · 전체 ' + formatCount(total) + '스텝' : ''))
      : (id ? '첫 반복 단계 대기 중 · 최대 ' + formatCount(steadyIterationLimit) + '회' : ''));
    notice('residual-status', id ? '솔버 로그에서 잔차를 읽는 중…' : '');
  }
  if (!id) return;
  const controller = new AbortController();
  residualRequest = controller;
  try {
    const update = await request(runPath + '/' + id + '/residuals?progress=1', undefined, controller.signal);
    if (controller.signal.aborted) return;
    if (live) showRunTiming(run, update);
    if (transient && update.step) {
      const step = '솔버 스텝 ' + formatCount(update.step) + (total ? ' / ' + formatCount(total) : '');
      const hasEnd = endTime > 0 && Number.isFinite(update.time);
      const timeText = hasEnd ? format(update.time) + ' / ' + format(endTime, 's') : format(update.time, 's');
      const pctText = hasEnd ? ' (' + format(Math.max(0, Math.min(100, (update.time / endTime) * 100)), '%') + ')' : '';
      notice('solver-step', step + ' · 물리 시간 ' + timeText + pctText);
    } else if (!transient && (update.step || Number.isFinite(update.time))) {
      const iter = Number.isFinite(update.time) ? Math.round(update.time) : update.step;
      const pct = Math.max(0, Math.min(100, (iter / steadyIterationLimit) * 100));
      notice('solver-step', '반복 단계 ' + formatCount(iter) + ' / ' + formatCount(steadyIterationLimit) + ' (' + format(pct, '%') + ')');
    }
    // Solver stage card (showProgress): % of the end time for transient runs; steady runs usually
    // converge long before the iteration limit, so they show the iteration count instead of a %.
    const iterations = Number.isFinite(update.time) ? Math.round(update.time) : update.step;
    solverStage = transient
      ? {id: run.id, pct: endTime > 0 && Number.isFinite(update.time) ? (update.time / endTime) * 100 : null}
      : {id: run.id, pct: null, text: iterations ? '반복 ' + formatCount(iterations) + '회' : ''};
    const solverCard = document.querySelector('#flow-stages li[data-stage="foamRun"][data-state="active"]');
    if (live && solverCard) {
      solverCard.querySelector('small').textContent = Number.isFinite(solverStage.pct)
        ? setStageBar(solverCard, solverStage.pct)
        : setStageBar(solverCard, null) + (solverStage.text ? ' · ' + solverStage.text : '');
    }
    if (transient) showStepDiagnostics(update.diagnostics, run.status);
    const rows = update.residuals;
    if (!rows.length) {
      notice('residual-status', live ? '첫 잔차가 기록되면 그래프가 표시됩니다.' : '솔버 잔차 기록이 없습니다.');
      return;
    }
    notice('residual-status', (live ? '계산 중 갱신 · ' : '') + '각 시점의 최대 초기 잔차 · 세로축 로그 눈금');
    // k and omega appear only for k-ω SST runs (cfd_case.residual_progress).
    const fields = [['p','#f6ba5c'],['Ux','#53cafa'],['Uy','#7ddba9'],['Uz','#f393cd'],['k','#b89cff'],['omega','#ff8a65']];
    const width = 700, height = 430, x0 = 65, x1 = 675, y0 = 18, y1 = 376;
    const x = t => x0 + (x1-x0) * (t-rows[0].time) / ((rows.at(-1).time-rows[0].time) || 1);
    const exponent = v => Math.log10(Math.max(v, 1e-16));
    let low = -1, high = 0;
    for (const row of rows) for (const [field] of fields) if (row[field] != null) {
      low = Math.min(low, Math.floor(exponent(row[field])));
      high = Math.max(high, Math.ceil(exponent(row[field])));
    }
    const y = e => y1 - (y1-y0) * (e-low)/(high-low);
    const svg = svgNode('svg', {viewBox:'0 0 '+width+' '+height, role:'img', 'aria-label':'OpenFOAM 압력 및 속도 성분 초기 잔차'});
    for (let e = high; e >= low; e -= Math.ceil((high-low)/6)) {
      svg.append(svgNode('line',{x1:x0,y1:y(e),x2:x1,y2:y(e),stroke:'currentColor',opacity:0.3}),
        svgNode('text',{x:x0-8,y:y(e)+4,fill:'currentColor','text-anchor':'end'},format(10 ** e)));
    }
    const steady = run.setup.mode === 'steady';
    const formatAxis = steady ? formatCount : formatDisplayNumber;
    const [first, last] = [rows[0].time, rows.at(-1).time];
    const ticks = last > first ? niceTicks(first, last, 6).filter(t => t >= first - 1e-12 && t <= last + 1e-12
      && (!steady || Number.isInteger(t))) : [first];
    svg.append(svgNode('line',{x1:x0,y1:y1,x2:x1,y2:y1,stroke:'currentColor',opacity:0.6}));
    for (const t of ticks) {
      svg.append(svgNode('line',{x1:x(t),y1:y1,x2:x(t),y2:y1+5,stroke:'currentColor',opacity:0.6}),
        svgNode('text',{x:x(t),y:y1+20,fill:'currentColor','text-anchor':'middle'},formatAxis(t)));
    }
    svg.append(svgNode('text',{x:x0,y:height - 10,fill:'currentColor'},steady ? 'Iteration (반복 단계)' : 'Physical Time (물리 시간, s)'));
    const shown = fields.filter(([field]) => rows.some(row => row[field] != null));
    shown.forEach(([field,color], i) => svg.append(svgNode('text',
      {x:x1 - (shown.length-1-i)*55,y:height - 10,fill:color,'text-anchor':'end'},field === 'omega' ? 'ω' : field)));
    const exportSeries = [];
    for (const [field,color] of shown) {
      const points = rows.filter(row => row[field] != null);
      const windowSize = Math.max(1, Math.ceil(points.length / 1200));
      const plotted = [];
      for (let i = 0; i < points.length; i += windowSize) {
        plotted.push(points.slice(i, i+windowSize).reduce((peak, row) => row[field] > peak[field] ? row : peak));
      }
      exportSeries.push({name: field === 'omega' ? 'ω' : field, points: plotted.map(row => [row.time, row[field]])});
      svg.append(svgNode('polyline',{points:plotted.map(row=>x(row.time)+','+y(exponent(row[field]))).join(' '),
        fill:'none',stroke:color,'stroke-width':2}));
      if (plotted.length === 1) svg.append(svgNode('circle',{cx:x(plotted[0].time),cy:y(exponent(plotted[0][field])),r:3,fill:color}));
    }
    chart.replaceChildren(svg);
    chartPublication(chart, run, 'residuals', steady ? 'Iteration' : 'Physical Time', steady ? '' : 's',
      'Initial Residual', '', exportSeries, {integerX: steady, xDomain: [first, last], panel: {log: true, yDomain: [low, high]}});
  } catch (error) {
    if (!controller.signal.aborted) notice('residual-status', error.message);
  } finally {
    if (residualRequest === controller) residualRequest = null;
  }
}
const contourPanel = createContourPanel(request, wireframeForRun, portsForRun, saveThumbnail);
const timeHistory = createTimeHistory(request, {
  onStartChange: (run, startSec) => {
    refreshAerodynamics(run, startSec);
    refreshMeanDrop(run, startSec);
  },
  opensOnDrag: run => resultType(run) === 'external',
});

let pathPressureData = null;
// Lanes the user switched off (parallel channels only); shared header/hole lines always show.
const pathLaneHidden = new Set();

function pathLaneVisible(lane) {
  return lane == null || !pathLaneHidden.has(lane);
}

// 3D point at path distance s on one lane: the same length scaling as path_pressure.py
// _flatten_subsegments (each segment's polyline is stretched to its s range).
function pathPointAt(path, s, lane) {
  const near = path.filter((seg) => s >= seg.s_start_mm - 1e-6 && s <= seg.s_end_mm + 1e-6
    && (lane == null ? seg.lane == null : seg.lane === lane || seg.lane == null));
  const seg = near.find((item) => item.lane === lane) || near[0];
  if (!seg) return null;
  const pts = seg.points_mm;
  const lens = pts.slice(1).map((point, i) => Math.hypot(...point.map((v, k) => v - pts[i][k])));
  const total = lens.reduce((a, b) => a + b, 0);
  const span = seg.s_end_mm - seg.s_start_mm;
  let target = span > 1e-12 ? (s - seg.s_start_mm) / span * total : 0;
  for (let i = 0; i < lens.length; i++) {
    if (target <= lens[i] || i === lens.length - 1) {
      const u = lens[i] > 1e-12 ? Math.max(0, Math.min(1, target / lens[i])) : 0;
      return pts[i].map((v, k) => v + u * (pts[i + 1][k] - v));
    }
    target -= lens[i];
  }
  return pts[0];
}

function cssRgba(hex, alpha = 1) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255, alpha];
}

// Draws the centerline of the visible lanes on the contour, plus a dot per hovered line.
function syncPathOverlay(hits = []) {
  const data = pathPressureData;
  if (!data?.supported || !data.path?.length || !byId('path-show-contour').checked) {
    contourPanel.setPathOverlay(null);
    return;
  }
  const single = data.geometry.lanes <= 1;
  const lines = data.path.filter((seg) => pathLaneVisible(seg.lane)).map((seg) => ({
    coords: seg.points_mm.flat(),
    color: single ? [1, 1, 1, 0.95] : cssRgba(pathLineColor(seg.lane), 0.95),
  }));
  const markers = hits.map(({ser, color, point}) => {
    const at = pathPointAt(data.path, point.s_mm, ser.lane);
    return at ? {point: at, color} : null;
  }).filter(Boolean);
  contourPanel.setPathOverlay({lines, markers});
}

function renderPathLaneToggles(data) {
  for (const id of ['path-lane-toggles', 'path-lane-toggles-dialog']) {
    const box = byId(id);
    const lanes = data?.supported ? data.geometry.lanes : 0;
    box.hidden = lanes <= 1;
    if (lanes <= 1) {
      box.replaceChildren();
      continue;
    }
    const title = document.createElement('span');
    title.className = 'subtle';
    title.textContent = 'Lanes (갈래 표시)';
    const items = data.series.filter((ser) => ser.lane != null).map((ser) => {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !pathLaneHidden.has(ser.lane);
      input.onchange = () => {
        if (input.checked) pathLaneHidden.delete(ser.lane);
        else pathLaneHidden.add(ser.lane);
        refreshPathPressureViews();
      };
      const swatch = document.createElement('i');
      swatch.style.background = pathLineColor(ser.lane);
      label.append(input, swatch, ser.label);
      return label;
    });
    box.replaceChildren(title, ...items);
  }
}

function pathChartHooks() {
  return {
    pathLaneVisible,
    onChartPublication: (svg, name, xLabel, xUnit, yLabel, yUnit, series, options) =>
      chartPublication(svg, shownRun, name, xLabel, xUnit, yLabel, yUnit, series, options),
    onClearPublication: (svg) => setChartPublication(svg, null),
    onHover: (shown) => syncPathOverlay(shown),
  };
}

function refreshPathPressureViews() {
  if (!pathPressureData?.supported) return;
  renderPathLaneToggles(pathPressureData);
  renderPathPressureChart(byId('path-pressure-chart'), pathPressureData, 700, 260, pathChartHooks());
  if (byId('path-pressure-dialog').open) openPathPressureDialog();
  syncPathOverlay();
}

function openPathPressureDialog() {
  const dialog = byId('path-pressure-dialog');
  if (!pathPressureData?.supported) return;
  byId('path-pressure-dialog-meta').textContent = byId('path-pressure-meta').textContent;
  if (!dialog.open) dialog.showModal();
  const svg = byId('path-pressure-chart-large');
  const box = svg.parentElement.getBoundingClientRect();
  renderPathPressureChart(svg, pathPressureData, Math.max(480, Math.round(box.width)), Math.max(300, Math.round(box.height)), pathChartHooks());
}

let pathPressureKey = '';
let pathPressureAbort = null;

function showChannelDistribution(data) {
  const panel = byId('parallel-channel-results');
  const values = data?.channel_distribution;
  const cv = values?.cv_percent ?? null;
  if (data && resultExtras.cv !== cv) {
    resultExtras.cv = cv;
    renderResultSummary(shownRun);
  }
  const error = data?.channel_distribution_error;
  panel.hidden = !values && !error;
  const rows = byId('parallel-flow-rows');
  rows.replaceChildren();
  byId('parallel-flow-table').hidden = !values;
  const note = byId('parallel-flow-note');
  if (!values) {
    note.textContent = error || '';
    return;
  }
  let label = values.layout.toUpperCase() + '형 · 단면 X = ' + format(values.section_x_mm, 'mm')
    + ' · 중앙 단면 유량 합 ' + format(values.total_ml_min, 'mL/min')
    + ' · 유량 변동계수(CV) ' + format(values.cv_percent, '%');
  if (Number.isFinite(values.inlet_error_percent)) {
    label += ' · 입구 대비 적분 오차 ' + format(values.inlet_error_percent, '%');
    if (values.inlet_error_percent > 5) label += ' · 메쉬와 단면 적분 오차를 확인하세요.';
  }
  note.textContent = label;
  for (const channel of values.channels) {
    const row = rows.insertRow();
    for (const value of [channel.lane, format(channel.y_mm), format(channel.flow_ml_min), format(channel.share_percent)]) {
      row.insertCell().textContent = value;
    }
  }
}

function drawPathPressure(data) {
  showChannelDistribution(data);
  const svg = byId('path-pressure-chart');
  const body = byId('path-pressure-body');
  const meta = byId('path-pressure-meta');
  const noteEl = byId('path-pressure-note');
  if (!data?.supported) {
    pathPressureData = null;
    renderPathLaneToggles(null);
    syncPathOverlay();
    body.hidden = true;
    meta.textContent = '';
    noteEl.textContent = data?.reason || '사행 유로 생성기로 만든 형상만 경로 압력 분포를 표시합니다.';
    svg.replaceChildren();
    return;
  }
  body.hidden = false;
  const g = data.geometry;
  const b = data.breakdown;
  const avgLabel = data.averaging === 'volume' ? '체적 가중 평균' : '단순 셀 평균';
  meta.textContent = `${g.lanes > 1 ? g.lanes + '갈래 · ' : ''}총 경로 ${formatDisplayNumber(g.total_length_mm)} mm · ${avgLabel} (구간 ${formatDisplayNumber(data.bin_width_mm)} mm)`;
  const diffNote = b.gradient_diff_pct != null && Math.abs(b.gradient_diff_pct) > 5
    ? ` 직선 기울기가 완전 발달 이론보다 ${b.gradient_diff_pct > 0 ? '+' : ''}${formatDisplayNumber(b.gradient_diff_pct)} % 다릅니다(짧은 직선 구간의 발달 유동·턴 이후 이차 유동 영향).`
    : '';
  noteEl.textContent = `입구(s = 0)에서 출구까지의 중심선 거리별 평균 압력입니다.${diffNote}`;

  if (pathPressureData !== data) pathLaneHidden.clear();
  pathPressureData = data;
  renderPathLaneToggles(data);
  renderPathPressureChart(svg, data, 700, 260);
  if (byId('path-pressure-dialog').open) openPathPressureDialog();
  syncPathOverlay();

  const pctText = (v) => formatDisplayNumber(v) + ' %';
  const rows = [
    ['Straight Friction (직선 마찰)', formatDisplayNumber(b.straight_friction_pa), pctText(b.straight_friction_pct),
      `평균 G ${formatDisplayNumber(b.mean_gradient_pa_mm)} Pa/mm (이론 ${formatDisplayNumber(b.theory_gradient_pa_mm)} Pa/mm)`],
    ['Turn Loss (턴 손실)', formatDisplayNumber(b.turn_loss_pa), pctText(b.turn_loss_pct),
      `턴 ${formatCount(b.turn_count_per_lane)}개 · 평균 K = ${formatDisplayNumber(b.mean_turn_k)}`],
    ['Inlet / Outlet (입·출구 구멍·헤더)', formatDisplayNumber(b.ports_loss_pa), pctText(b.ports_loss_pct),
      `입구 ${formatDisplayNumber(b.inlet_loss_pa)} Pa · 출구 ${formatDisplayNumber(b.outlet_loss_pa)} Pa`],
    ['Remainder (나머지)', formatDisplayNumber(b.remainder_pa), pctText(b.remainder_pct),
      `턴 중심선 마찰 ${formatDisplayNumber(b.turn_friction_pa)} Pa 포함`],
    ['Total ΔP (전체 압력강하)', formatDisplayNumber(b.total_pa), '100 %',
      `입구 ${formatDisplayNumber(b.p_inlet_pa)} → 출구 ${formatDisplayNumber(b.p_outlet_pa)} Pa`],
  ];
  const tbody = byId('loss-breakdown-rows');
  tbody.replaceChildren(...rows.map((cells, idx) => {
    const tr = document.createElement('tr');
    if (idx === rows.length - 1) tr.className = 'loss-total';
    for (const text of cells) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    return tr;
  }));

  const facts = [
    ['직선 기울기 G (실측 / 이론)', `${formatDisplayNumber(b.mean_gradient_pa_mm)} / ${formatDisplayNumber(b.theory_gradient_pa_mm)} Pa/mm (${b.gradient_diff_pct >= 0 ? '+' : ''}${formatDisplayNumber(b.gradient_diff_pct)} %)`],
    ['턴 평균 손실계수 K', formatDisplayNumber(b.mean_turn_k)],
    ['채널 평균 속도 V', `${formatDisplayNumber(b.channel_velocity_m_s)} m/s (동압 ${formatDisplayNumber(b.dynamic_pressure_pa)} Pa)`],
    ['정사각·직사각 f·Re (Darcy)', formatDisplayNumber(b.f_re_darcy)],
  ];
  byId('path-pressure-facts').replaceChildren(...facts.map(([term, val]) => description(term, val)));
}

byId('path-pressure-chart').onclick = openPathPressureDialog;
byId('path-pressure-expand').onclick = openPathPressureDialog;
byId('path-show-contour').onchange = () => syncPathOverlay();
byId('path-pressure-dialog-close').onclick = () => byId('path-pressure-dialog').close();
// A click on the dimmed backdrop (outside the dialog box) closes it too.
byId('path-pressure-dialog').onclick = (event) => {
  if (event.target === byId('path-pressure-dialog')) byId('path-pressure-dialog').close();
};
window.addEventListener('resize', () => {
  if (byId('path-pressure-dialog').open) openPathPressureDialog();
});

async function updatePathPressure(run) {
  const section = byId('results-path-pressure');
  if (!run || run.status !== 'complete' || run.mesh_only) {
    pathPressureKey = '';
    pathPressureAbort?.abort();
    pathPressureData = null;
    syncPathOverlay();
    if (byId('path-pressure-dialog').open) byId('path-pressure-dialog').close();
    section.hidden = true;
    return;
  }
  const key = run.id + ':' + Boolean(run.setup?.serpentine);
  if (key === pathPressureKey) return;
  pathPressureKey = key;
  pathPressureAbort?.abort();
  section.hidden = false;
  byId('path-pressure-body').hidden = true;
  byId('path-pressure-meta').textContent = '';
  byId('path-pressure-note').textContent = '경로 압력 분포 계산 중…';
  showChannelDistribution(null);
  pathPressureData = null;
  syncPathOverlay();
  const controller = new AbortController();
  pathPressureAbort = controller;
  try {
    const data = await request(runPath + '/' + run.id + '/path-pressure', undefined, controller.signal);
    if (controller.signal.aborted) return;
    drawPathPressure(data);
  } catch (error) {
    if (!controller.signal.aborted) {
      byId('path-pressure-body').hidden = true;
      byId('path-pressure-note').textContent = error.message;
    }
  }
}
window.addEventListener('popstate', () => {
  navigateStep(currentStep(), false);
  chooseRun(new URL(location.href).searchParams.get('run'));
  refresh();
});

try {
  viewport = createViewport(byId('domain-canvas'), {
    allowSectionPick: true,
    captureName: 'Fluid-Domain',
    onChange:()=>requestAnimationFrame(drawPortArrows),
    captureDetails: () => ({
      title: 'Fluid Domain (유체 체적)',
      project: projectName(documentState),
      lines: [projectName(documentState) || 'CAD 프로젝트', formatVolume(cadVolume)],
    }),
    onPick: (face) => { if (face) setPort(activePort, face.ref); },
  });
  new ResizeObserver(drawPortArrows).observe(byId('domain-canvas'));
  for(const evt of ['input','change'])byId('flow-form').addEventListener(evt,()=>requestAnimationFrame(reviewSetup));
  byId('domain-section').onclick = (event) => {
    const button = event.currentTarget;
    button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
    updateDomainSection();
  };
  byId('domain-cut-axis').onchange = updateDomainSection;
  byId('domain-cut-fraction').oninput = updateDomainSection;
} catch {
  notice('view-error', '3D 보기를 열 수 없습니다. 경계 조건에서 면을 목록으로 선택하세요.');
}
let savedProject;
try {
  savedProject = JSON.parse(localStorage.getItem(projectKey));
} catch { /* The CAD file picker is still available. */ }
loadDomain(savedProject);
byId('design-compare-csv').onclick = saveComparisonCsv;
byId('design-compare-clear').onclick = () => {
  compareIds = [];
  try { localStorage.removeItem(compareKey); } catch { /* Nothing stored. */ }
  historyKey = '';
  refresh();
  showDesignComparison();
};
showDesignComparison();
// Fold-style draggable vertical splitter shared across Setup, Mesh, Run, and Results.
(() => {
  const splitKey = 'flowform.cfdSplit';
  const applySplit = (pct) => {
    const clamped = Math.min(76, Math.max(26, Number(pct) || 54));
    document.documentElement.style.setProperty('--cfd-split', clamped.toFixed(2) + '%');
    return clamped;
  };
  try {
    const stored = localStorage.getItem(splitKey);
    if (stored) applySplit(stored);
  } catch { /* Ignore storage errors. */ }
  for (const handle of document.querySelectorAll('.split-handle')) {
    let dragging = null;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const parent = handle.parentElement;
      if (!parent) return;
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      handle.dataset.dragging = 'true';
      dragging = {id: event.pointerId, rect: parent.getBoundingClientRect(), last: 54};
    });
    handle.addEventListener('pointermove', (event) => {
      if (!dragging || dragging.id !== event.pointerId) return;
      const {left, width} = dragging.rect;
      if (width <= 0) return;
      dragging.last = applySplit(((event.clientX - left) / width) * 100);
    });
    const finish = (event) => {
      if (!dragging || dragging.id !== event.pointerId) return;
      delete handle.dataset.dragging;
      try { localStorage.setItem(splitKey, dragging.last.toFixed(2)); } catch { /* Ignore. */ }
      dragging = null;
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    handle.addEventListener('dblclick', () => {
      const value = applySplit(54);
      try { localStorage.setItem(splitKey, value.toFixed(2)); } catch { /* Ignore. */ }
    });
  }
})();
for (const id of ['contour-field', 'contour-axis', 'contour-position', 'contour-vectors', 'contour-smooth', 'mesh-section']) {
  byId(id)?.addEventListener('change', reportUiState);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) reportUiState(); });

function applyUiCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') return;
  const fire = (el, type) => el?.dispatchEvent(new Event(type, {bubbles: true}));
  if (cmd.run_id) {
    chooseRun(cmd.run_id, 'replaceState');
    refresh();
  }
  if (cmd.step) navigateStep(cmd.step, true);
  if (cmd.contour_field != null) {
    const el = byId('contour-field');
    if (el) { el.value = cmd.contour_field; fire(el, 'change'); }
  }
  if (cmd.contour_axis != null) {
    const el = byId('contour-axis');
    if (el) { el.value = cmd.contour_axis; fire(el, 'change'); }
  }
  if (cmd.contour_fraction != null) {
    const el = byId('contour-position');
    if (el) {
      el.value = String(Math.round(cmd.contour_fraction * Number(el.max || 1000)));
      fire(el, 'input');
      fire(el, 'change');
    }
  }
  if (cmd.contour_vectors != null) {
    const el = byId('contour-vectors');
    if (el) { el.checked = Boolean(cmd.contour_vectors); fire(el, 'change'); }
  }
  if (cmd.contour_vector_mode != null) {
    const el = byId('vector-mode');
    if (el) { el.value = cmd.contour_vector_mode; fire(el, 'change'); }
  }
  if (cmd.contour_smooth != null) {
    const el = byId('contour-smooth');
    if (el) { el.checked = Boolean(cmd.contour_smooth); fire(el, 'change'); }
  }
  if (cmd.contour_opacity != null) {
    const el = byId('contour-opacity');
    if (el) { el.value = String(cmd.contour_opacity); fire(el, 'input'); }
  }
  if (cmd.color_range_mode != null) {
    const el = byId('color-range-mode');
    if (el) { el.value = cmd.color_range_mode; fire(el, 'change'); }
  }
  if (cmd.color_range_min != null || cmd.color_range_max != null) {
    const expEl = byId('color-range-exp');
    if (expEl) expEl.value = cmd.color_range_exp != null ? String(cmd.color_range_exp) : '0';
  }
  if (cmd.color_range_min != null) {
    const el = byId('color-range-min');
    if (el) { el.value = String(cmd.color_range_min); fire(el, 'change'); }
  }
  if (cmd.color_range_max != null) {
    const el = byId('color-range-max');
    if (el) { el.value = String(cmd.color_range_max); fire(el, 'change'); }
  }
  if (cmd.contour_view === 'iso') byId('contour-iso')?.click();
  else if (cmd.contour_view === 'section') byId('contour-section-view')?.click();
  else if (cmd.contour_view === 'fit') byId('contour-fit')?.click();
  if (cmd.mesh_section != null) {
    const el = byId('mesh-section');
    if (el) { el.value = cmd.mesh_section; fire(el, 'change'); }
  }
  if (cmd.mesh_fraction != null) {
    const el = byId('mesh-position');
    if (el) {
      el.value = String(Math.round(cmd.mesh_fraction * Number(el.max || 1000)));
      fire(el, 'input');
    }
  }
  if (cmd.scroll_to) byId(cmd.scroll_to)?.scrollIntoView({behavior: 'smooth', block: 'start'});
  // CAD commands: the 3D CAD page opens a pending document as an undoable edit (cad.js remoteCadDocument).
  if (cmd.cad_document) {
    try { localStorage.setItem('flowform-remote-cad-document', JSON.stringify(cmd.cad_document)); } catch { /* Ignore. */ }
  }
  if (cmd.cad_document || cmd.page === 'cad') {
    location.href = '/cad';
    return;
  }
  reportUiState();
}

let lastUiCmdSeq = null;
async function pollUiCommands() {
  // Take the starting seq at load even while minimized; otherwise a command sent before the window
  // is first shown becomes the baseline and is skipped.
  if (!document.hidden || lastUiCmdSeq === null) {
    try {
      const after = lastUiCmdSeq === null ? 0 : lastUiCmdSeq;
      const data = await request('/api/flow/ui-command?after=' + after);
      if (lastUiCmdSeq === null) {
        lastUiCmdSeq = data.seq ?? 0;
      } else {
        if (typeof data.seq === 'number') lastUiCmdSeq = data.seq;
        for (const item of data.commands ?? []) applyUiCommand(item.command);
      }
    } catch { /* Ignore transient polling errors. */ }
  }
  setTimeout(pollUiCommands, 700);
}

byId('environment-refresh').addEventListener('click', () => refreshEnvironment(true));
byId('environment-setup').addEventListener('click', openSolverSetup);
refreshEnvironment();
refresh();
reportUiState();
pollUiCommands();
