import {captureLength, createViewport, formatArea, formatCount, formatDisplayNumber, formatFlowRate, formatVolume, niceStep, sectionEntry} from '/cad-view.js';
import {contourModel, createContourPanel} from '/contour-view.js';
import {createTimeHistory} from '/time-history.js';
import {setChartPublication} from '/publication-export.js';
import {estimateCells, estimateRun, formatClock, overheadKey, formatDuration as formatPhysicalTime, PEAK_SPEED_FACTOR, rectangleSides, solverProcesses} from '/run-estimate.js';
import {CUSTOM_FLUID, FLUIDS as fluidModels, actualFlowRate, fluidProperties, isHumidifiedFluid} from '/fluid-properties.js';

const byId = (id) => document.getElementById(id);
const stages = [...document.querySelectorAll('#flow-stages li')];
const ports = {inlet: byId('inlet-face'), outlet: byId('outlet-face')};
const portColors = {inlet: [.44, .73, 1, 1], outlet: [1, .71, .42, 1], gdl: [.77, .61, 1, 1], slip: [.37, .92, .83, 1], freestream: [.29, .87, .50, 1], movingGround: [.98, .80, .08, 1]};  // flow.css .port-color
const gridColors = {inlet: portColors.inlet, outlet: portColors.outlet, walls: [.63, .72, .81, 1], body: [.82, .86, .92, 1], slip: portColors.slip, freestream: portColors.freestream, movingGround: portColors.movingGround, section: [.34, .8, .69, 1]};
let slipRefs = new Set();
let freestreamRefs = new Set();
let movingGroundRefs = new Set();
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

function description(term, value) {
  const wrapper = document.createElement('div');
  const name = document.createElement('dt');
  const data = document.createElement('dd');
  name.textContent = term;
  data.textContent = value;
  wrapper.append(name, data);
  return wrapper;
}

async function request(path, body, signal) {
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

function updateRefinementNote() {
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
  byId('layers-field').hidden = !snappy;
  byId('layer-note').hidden = !snappy;
  byId('boundary-layers').disabled = !snappy;
  byId('layer-thickness').disabled = !snappy;
  byId('curvature-field').hidden = !snappy;
  byId('curvature-refinement').disabled = !snappy;
  byId('surface-refinement-target').disabled = !snappy;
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
byId('mesh-method').addEventListener('change', sweepEstimate);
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
  const point = face.center_mm.map((value) => format(Math.abs(value) < 1e-9 ? 0 : value)).join(', ');
  return '면 ' + (face.id + 1) + ' · ' + formatArea(face.area_mm2) + ' · (' + point + ') mm';
}

function renderFaceOptions() {
  for (const select of [...Object.values(ports), byId('gdl-face')]) {
    const first = new Option('면 선택', '');
    first.disabled = true;
    select.replaceChildren(first, ...[...planarFaces.values()].map((face) => new Option(faceLabel(face), face.ref)));
    select.value = '';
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

function setActivePort(role) {
  activePort = role;
  const radio = document.querySelector('input[name="pick-role"][value="' + role + '"]');
  if (radio) radio.checked = true;
  const nonSelectRole = role === 'wall' || role === 'slip' || role === 'freestream' || role === 'movingGround';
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

function showHumidifiedControls(prefix) {
  const humid = isHumidifiedFluid(byId(prefix + 'fluid')?.value);
  const humField = byId(prefix + 'humidifier-field');
  const humInput = byId(prefix + 'humidifier-temperature');
  if (humField) humField.hidden = !humid;
  if (humInput) humInput.disabled = !humid;
  const basisField = byId(prefix + 'inlet-flow-basis-field');
  if (basisField) basisField.hidden = !humid || byId(prefix + 'inlet-condition')?.value !== 'flow';
}

function updateInletEquivalent(prefix = '') {
  const area = prefix ? sourceInletArea(solveSource) : inletArea();
  const speed = inletSpeed(prefix, area);
  const help = byId(prefix + 'inlet-equivalent');
  if (!help) return;
  help.hidden = !(area > 0 && speed >= 0);
  if (help.hidden) {
    help.textContent = '';
    return;
  }
  if (byId(prefix + 'inlet-condition').value === 'flow') {
    const humid = isHumidifiedFluid(byId(prefix + 'fluid')?.value);
    const basis = byId(prefix + 'inlet-flow-basis')?.value ?? 'dry';
    const x = currentVaporFraction(prefix);
    const actualMlMin = speed * 60 * area;
    const flowPrefix = humid && basis === 'dry' && x > 0
      ? `실제 유량 ${formatFlowRate(actualMlMin)} (건조 ÷ (1 − ${format(x * 100, '%')})) · `
      : humid ? `실제 유량 ${formatFlowRate(actualMlMin)} (입력 그대로) · ` : '';
    help.textContent = flowPrefix + '입구 평균속도 ' + format(speed, 'm/s') + ' · ' + format(speed * 3.6, 'km/h');
    return;
  }
  const altSpeed = byId(prefix + 'inlet-unit').value === 'km/h' ? format(speed, 'm/s') : format(speed * 3.6, 'km/h');
  help.textContent = '입구 체적 유량 ' + formatFlowRate(speed * 60 * area) + ' · ' + altSpeed;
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
  if (mode === 'video') return 120;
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
  return {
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
      ['Iterations (반복 수)', '약 ' + formatCount(estimate.iterations) + '회', estimate.iterationsLearned
        ? '이 PC 정상 해석의 중앙값' : '일반적인 수렴 반복 수'],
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
    boundary: byId('reynolds-note').dataset.tone === 'warning',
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
  if (!domainBounds || !Array.isArray(interiorBounds) || interiorBounds.length !== 6) {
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
  const gdlFace = gdlEnabled() && planarFaces.get(byId('gdl-face').value);
  const roleHighlights = (set, color) => [...set].flatMap((ref) => {
    const face = planarFaces.get(ref);
    return face ? [{id: face.id, color}] : [];
  });
  viewport?.setFaceHighlights([...Object.entries(ports).flatMap(([role, select]) => {
    const face = planarFaces.get(select.value);
    return face ? [{id: face.id, color: portColors[role]}] : [];
  }), ...(gdlFace ? [{id: gdlFace.id, color: portColors.gdl}] : []),
  ...roleHighlights(slipRefs, portColors.slip),
  ...roleHighlights(freestreamRefs, portColors.freestream),
  ...roleHighlights(movingGroundRefs, portColors.movingGround)]);
  updateSlipUi();
  updateBlockagePreview();
  setActivePort(activePort);
  updateInletEquivalent();
  updateConditionNotes('');
  refreshButtons();
}

function setPort(role, ref) {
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
  'inlet-condition', 'inlet-unit', 'inlet-flow-basis',
  'inlet-value', 'outlet-mode', 'outlet-pressure', 'mode', 'flow-model', 'compute-backend', 'end-time',
  'time-step-mode', 'time-step', 'save-mode', 'save-start', 'save-count', 'save-interval', 'mesh-size', 'mesh-method',
  'width-cells', 'height-cells', 'boundary-layers', 'layer-thickness', 'curvature-refinement', 'surface-refinement-target',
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
  values['gdl-enabled'] = gdlEnabled();
  values['gdl-face'] = byId('gdl-face').value;
  values['slip-refs'] = [...slipRefs];
  values['freestream-refs'] = [...freestreamRefs];
  values['moving-ground-refs'] = [...movingGroundRefs];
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
  for (const id of ['fluid', 'rho', 'mu', 'temperature', 'reference-pressure', 'humidifier-temperature', 'inlet-condition', 'inlet-flow-basis']) set(id);
  showInletUnits('', values['inlet-unit']);
  for (const id of ['inlet-value', 'outlet-mode', 'outlet-pressure', 'mode', 'flow-model', 'end-time', 'time-step-mode',
    'time-step', 'save-mode', 'save-start', 'save-count', 'save-interval', 'mesh-size', 'mesh-method', 'width-cells', 'height-cells', 'boundary-layers', 'layer-thickness',
    'curvature-refinement', 'surface-refinement-target', 'refinement-box-level', ...boxCoordIds, 'outer-auto-role', 'ground-speed', 'gdl-thickness', 'gdl-layers', 'gdl-k-in', 'gdl-k-through', 'gdl-face']) set(id);
  byId('gdl-enabled').checked = values['gdl-enabled'] === true;
  byId('refinement-box-enabled').checked = values['refinement-box-enabled'] === true;
  slipRefs = new Set((Array.isArray(values['slip-refs']) ? values['slip-refs'] : []).filter(ref => planarFaces.has(ref)));
  freestreamRefs = new Set((Array.isArray(values['freestream-refs']) ? values['freestream-refs'] : []).filter(ref => planarFaces.has(ref)));
  movingGroundRefs = new Set((Array.isArray(values['moving-ground-refs']) ? values['moving-ground-refs'] : []).filter(ref => planarFaces.has(ref)));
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
  domainBounds = null;
  interiorBounds = null;
  byId('project-name-note').hidden = true;
  planarFaces = new Map();
  slipRefs = new Set();
  freestreamRefs = new Set();
  movingGroundRefs = new Set();
  viewport?.setRefinementBox(null);
  byId('domain-preview').hidden = true;
  byId('domain-volume').hidden = true;
  byId('domain-status').hidden = false;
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
    const {domain, revision, ports: found, preferredPorts} = await request('/api/flow/domain', previous ? {...source, previousPorts: previous} : source);
    if (version === domainVersion) {
      currentRevision = revision;
      showDomain(domain, source);
      byId('project-name-note').hidden = !documentState || Boolean(projectName(source)?.trim());
      if (documentState) {
        const restored = restoreConditions(source);
        restorePorts(preferredPorts ?? found);
        if (restored) byId('pick-status').textContent += ' 지난 해석 조건(유체·입구·솔버·메쉬)를 불러왔습니다.';
      }
      showProgress(shownRun);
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
  const gdl = run.setup?.gdl ? ' · GDL ' + format(run.setup.gdl.thickness_mm, 'mm') : '';
  const inlet = inletSizeText(run.setup?.inlet);
  return (inlet ? inlet + ' · ' : '') + type + sst + gdl + gpu + ' · ' + format(run.setup?.mesh_mm, 'mm') + (run.source_mesh_id ? ' · 저장 메쉬 사용' : '');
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
  if (brief.converged === false) { parts.push('수렴 안 됨'); tone = 'warning'; }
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

function historyFilters() {
  return {
    words: byId('history-search').value.toLowerCase().split(/\s+/).filter(Boolean),
    kind: byId('history-kind').value,
    state: byId('history-state').value,
  };
}

function historyMatches(run, {words, kind, state}) {
  if (kind === 'mesh' ? !isMeshRun(run) : kind && (isMeshRun(run) || run.setup?.mode !== kind)) return false;
  if (state === 'complete' && run.status !== 'complete') return false;
  if (state === 'problem' && !PROBLEM_STATES.includes(run.status)) return false;
  if (state === 'active' && !ACTIVE_STATES.includes(run.status)) return false;
  if (!words.length) return true;
  const text = [runTitle(run), run.label, run.setup?.project_name, run.id, shapeFacts(run), conditionFacts(run),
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
  context.fillStyle = '#132136';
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
  {label: '미리보기', width: '56px'},
  {label: '이름', key: 'name'},
  {label: '상태', key: 'status', width: '9%'},
  {label: '모드', key: 'mode', width: '9%'},
  {label: '셀 수', key: 'cells', width: '10%'},
  {label: 'ΔP (Pa)', key: 'pressure', width: '9%'},
  {label: '최대 속도 (m/s)', key: 'speed', width: '12%'},
  {label: '날짜', key: 'date', width: '11%'},
  {label: '동작', width: '130px'},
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
  context.fillStyle = '#132136';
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
  context.strokeStyle = '#89c8c6';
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
    const key = Number.isNaN(Date.parse(run.created_at)) ? '' : new Date(run.created_at).toLocaleDateString('en-CA');
    if (!groups.has(key)) groups.set(key, {label: runDay(run), runs: []});
    groups.get(key).runs.push(run);
  }
  const entries = [...groups.values()];
  return historyView.value === 'details' && historySort.key === 'date' && historySort.ascending ? entries.reverse() : entries;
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
    const banner = node('th', 'history-day', group.label);
    banner.scope = 'rowgroup';
    banner.colSpan = historyColumns.length;
    body.insertRow().append(banner);
    for (const run of [...group.runs].sort(historyOrder)) {
      const row = body.insertRow();
      row.insertCell().append(historyThumbnail(run));
      const title = node('span', 'run-title', runTitle(run));
      title.title = runTitle(run);
      row.insertCell().append(historyOpen(run, title));
      row.insertCell().append(historyBadge(run));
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
  const filters = historyFilters();
  const key = JSON.stringify([historyTab, historyView.value, historySort, byId('archived-runs').checked, chosen, compareIds, filters,
    runs.map((run) => [run.id, run.status, run.stage, run.label, run.stop_requested, Boolean(run.brief), run.thumbnail])]);
  if (key === historyKey) return;
  historyKey = key;
  const shown = pool.filter((run) => historyMatches(run, historyTab === 'mesh' ? {...filters, kind: ''} : filters));
  const filtered = filters.words.length || (historyTab !== 'mesh' && filters.kind) || filters.state;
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
  const groups = historyGroups(shown);
  list.replaceChildren(...(historyView.value === 'details' && groups.length ? [historyDetails(groups)] : groups.map(group => {
    const section = node('section', 'history-group');
    section.append(node('h3', 'history-day', group.label));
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

function compareChange(row, base) {
  if (row === base || !Number.isFinite(row.pressure_drop_pa) || !base || !Number.isFinite(base.pressure_drop_pa)
      || base.pressure_drop_pa === 0) return row === base ? '기준' : '—';
  const change = 100 * (row.pressure_drop_pa - base.pressure_drop_pa) / Math.abs(base.pressure_drop_pa);
  return (change > 0 ? '+' : '') + format(change) + ' %';
}

function compareNotes(rows) {
  const notes = [];
  const distinct = key => new Set(rows.map(row => row[key])).size > 1;
  const mismatched = rows.filter(reynoldsWarns);
  if (mismatched.length) notes.push('Re 영역과 유동 모델이 맞지 않거나 천이 영역(Re 2,000~4,000)인 실행이 ' + mismatched.length
    + '건 있습니다. 이 실행의 압력차로 결론을 내지 마세요.');
  if (distinct('flow_model')) notes.push('층류와 k-ω SST 결과가 섞여 있어 압력차 차이에 유동 모델 차이가 함께 들어 있습니다.');
  if (distinct('mesh_method') || distinct('mesh_mm')) {
    notes.push('메쉬 방식이나 목표 메쉬 길이가 다른 실행이 섞여 있어 압력차 차이에 메쉬 영향이 함께 들어 있습니다.');
  }
  if (distinct('fluid') || distinct('rho') || distinct('mu')) notes.push('유체 물성이 다른 실행이 섞여 있습니다.');
  if (distinct('gdl_thickness_mm') || distinct('gdl_permeability_in_plane_m2') || distinct('gdl_permeability_through_m2')) {
    notes.push('GDL이 있는 실행과 없는 실행, 또는 GDL 두께·투과도가 다른 실행이 섞여 있습니다. 압력차 차이에 GDL 우회 흐름이 함께 들어 있습니다.');
  }
  if (rows.some(row => row.mode === 'transient')) notes.push('비정상 해석은 마지막 저장 시점의 압력차와 그때 입구를 지난 유량입니다.');
  const unsettled = rows.filter(row => row.mode === 'steady' && row.converged === false
    && !(row.pressure_drop_band_percent <= SETTLED_BAND_PERCENT));
  if (unsettled.length) notes.push('압력차가 고정되지 않은 정상 해석이 ' + unsettled.length + '건 있습니다. 수렴 칸의 흔들림 폭보다 작은 차이로 결론을 내지 마세요.');
  if (rows.some(row => row.current_solver === false)) notes.push('이전 솔버 설정(2026-11-28 이전 PIMPLE·SIMPLE, 또는 비직교 보정이 부족했던 사면체 메쉬)로 계산한 실행이 있습니다. 같은 조건으로 다시 계산하면 압력차가 조금 다를 수 있습니다.');
  return notes;
}

async function showDesignComparison() {
  const version = ++compareVersion;
  const out = byId('design-compare-data');
  const notes = byId('design-compare-notes');
  byId('design-compare-clear').disabled = !compareIds.length;
  setChartPublication(out, null);
  if (!compareIds.length) {
    compareRows = [];
    byId('design-compare-csv').disabled = true;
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
  const valid = rows.filter(row => !row.error);
  const base = valid[0];
  const hasManifold = valid.some(row => row.manifold);
  chartPublication(out, base, 'design-comparison', 'Case', '', 'Pressure Drop', 'Pa',
    valid.map((row, index) => ({name: row.label || row.project_name || row.id, scatter: true,
      points: [[index + 1, row.pressure_drop_pa]]})), {integerX: true});
  const table = document.createElement('table');
  const header = table.createTHead().insertRow();
  for (const title of ['실행', '형상', '해석', '모델', 'GDL', '유체', '입구 유량 (mL/min)', '평균 속도 (m/s)', 'Re',
    '메쉬', '목표 길이 (mm)', '셀 수', '압력차 (Pa)', '기준 대비', ...(hasManifold ? ['채널 유량 CV (%)'] : []), '최대 속력 (m/s)', '수렴', '']) {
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
    link.textContent = row.label || row.project_name || row.id;
    link.title = row.id;
    tr.insertCell().append(link);
    if (row.error) {
      const cell = tr.insertCell();
      cell.colSpan = hasManifold ? 16 : 15;
      cell.className = 'compare-error';
      cell.textContent = row.error;
    } else {
      const shape = [row.project_name, inletSizeText({area_mm2: row.inlet_area_mm2}, row.inlet_sides_mm),
        row.volume_mm3 > 0 ? '체적 ' + formatVolume(row.volume_mm3) : ''].filter(Boolean).join(' · ');
      const cells = [
        [row.manifold ? row.manifold.toUpperCase() + '형 평행 유로' : '', shape].filter(Boolean).join(' · ') || '—',
        row.mode === 'transient' ? '비정상 · ' + format(row.result_time_s, 's') : '정상',
        flowModelNames[row.flow_model] ?? row.flow_model ?? '—',
        row.gdl_thickness_mm == null ? '없음' : format(row.gdl_thickness_mm, 'mm') + ' · 유입 ' + format(row.gdl_inflow_percent, '%'),
        fluidNames[row.fluid] ?? row.fluid ?? '—',
        format(row.flow_ml_min), format(row.mean_speed_m_s),
        Number.isFinite(row.re) ? formatCount(Math.round(row.re)) : '—',
        meshNames[row.mesh_method] ?? row.mesh_method ?? '—', format(row.mesh_mm), formatCount(row.cells),
        format(row.pressure_drop_pa), compareChange(row, base),
        ...(hasManifold ? [format(row.channel_flow_cv_percent)] : []), format(row.max_speed_m_s),
        convergenceCell(row),
      ];
      for (const value of cells) tr.insertCell().textContent = value;
      if (reynoldsWarns(row)) tr.cells[8].dataset.tone = 'warning';
      if (row.cad_revision) tr.cells[1].title = 'CAD 버전 ' + row.cad_revision;
      if (row.gdl_thickness_mm != null) tr.cells[4].title = '투과도 면 방향 ' + format(row.gdl_permeability_in_plane_m2, 'm²')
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
  basis.textContent = '메쉬 조건: ' + (meshes.join(', ') || '—') + '. 메쉬 독립성은 아직 확인되지 않았습니다. '
    + '입구 유량은 결과 시점에 입구를 지난 유량이고, Re는 그 유량과 입구 수력직경 기준입니다.';
  basis.hidden = !valid.length;
  out.replaceChildren(table);
  const messages = compareNotes(valid);
  notes.replaceChildren(...messages.map(text => Object.assign(document.createElement('li'), {textContent: text})));
  notes.hidden = !messages.length;
  byId('design-compare-csv').disabled = !valid.length;
}

function csvCell(value) {
  if (value == null) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function saveComparisonCsv() {
  const valid = compareRows.filter(row => !row.error);
  if (!valid.length) return;
  const base = valid[0];
  const columns = ['id', 'label', 'project_name', 'cad_revision', 'created_at', 'mode', 'flow_model', 'result_time_s', 'fluid',
    'rho', 'mu', 'inlet_area_mm2', 'inlet_long_mm', 'inlet_short_mm', 'volume_mm3', 'hydraulic_diameter_mm', 'flow_ml_min', 'mean_speed_m_s', 're', 'regime',
    'mesh_method', 'mesh_mm', 'cells', 'pressure_drop_pa', 'max_speed_m_s', 'flux_imbalance_percent', 'converged',
    'pressure_drop_band_percent', 'solver_profile', 'current_solver', 'gdl_thickness_mm', 'gdl_permeability_in_plane_m2', 'gdl_permeability_through_m2', 'gdl_inflow_percent'];
  if (valid.some(row => row.manifold)) columns.push('manifold', 'channel_flow_cv_percent');
  const headers = columns.map(column => ({rho: 'rho_kg_m3', mu: 'mu_pa_s'})[column] ?? column);
  const after = columns.indexOf('pressure_drop_pa') + 1;
  headers.splice(after, 0, 'pressure_drop_vs_baseline_percent');
  const lines = [headers.join(',')];
  for (const row of valid) {
    const derived = {inlet_long_mm: row.inlet_sides_mm?.[0], inlet_short_mm: row.inlet_sides_mm?.[1]};
    const values = columns.map(column => column in derived ? derived[column] : row[column]);
    const change = base.pressure_drop_pa ? 100 * (row.pressure_drop_pa - base.pressure_drop_pa) / Math.abs(base.pressure_drop_pa) : null;
    values.splice(after, 0, change);
    lines.push(values.map(csvCell).join(','));
  }
  const now = new Date();
  const two = value => String(value).padStart(2, '0');
  const stamp = now.getFullYear() + two(now.getMonth() + 1) + two(now.getDate()) + '-' + two(now.getHours()) + two(now.getMinutes());
  const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n') + '\r\n'], {type: 'text/csv;charset=utf-8'}));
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
      notice('run-timing-note', '');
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

function showProgress(run) {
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
  finish.hidden = sample || run?.status !== 'running' || run.setup?.mode !== 'transient'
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

function surfaceEdges(data, hidden = null) {
  const edges = new Map();
  const points = data.points_mm;
  for (const [patch, polygons] of Object.entries(data.patches)) {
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

function showMeshFaces() {
  meshHidden.clear();
  updateMeshFaceTools();
  loadMeshPreview(false);
}

function meshModel(data, axis, surfaceWireframe, hidden = meshHidden) {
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
  for (const [patch, polygons] of Object.entries(data.patches ?? {})) {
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
    : hidden.size ? surfaceEdges(data, hidden) : surfaceWireframe.edges;
  const bounds = [...data.bounds_mm];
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

async function loadMeshPreview(resetView) {
  if (!meshRunId || !meshViewport) return;
  previewAbort?.abort();
  const controller = new AbortController();
  previewAbort = controller;
  const axis = byId('mesh-section').value;
  const fraction = sliceFraction();
  const clip = axis && axis !== 'quality' && byId('mesh-clip').checked;
  meshThumbnailReady = false;
  byId('mesh-thumbnail').disabled = true;
  const parameters = axis ? '?' + new URLSearchParams({axis, fraction, ...(clip ? {clip: 1} : {})}) : '';
  notice('mesh-preview-status', axis ? '단면 계산 중' : '메쉬 불러오는 중');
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
      meshCaptureLines = ['실행 ' + meshRunId, '비직교각 ' + format(limit, '°') + ' 초과 · ' + formatCount(over) + '셀'];
      return;
    }
    let data, wireframe;
    if (axis) {
      [data, wireframe] = await Promise.all([
        request(runPath + '/' + meshRunId + '/mesh-preview' + parameters, undefined, controller.signal),
        wireframeForRun(meshRunId),
      ]);
    } else {
      ({data, wireframe} = await meshSurface(meshRunId));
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
    meshCaptureLines = ['실행 ' + meshRunId, [label, placement, cellCount ? '전체 ' + formatCount(cellCount) + '셀' : ''].filter(Boolean).join(' · ')];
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
  meshSelected = null;
  updateMeshFaceTools();
  previewAbort?.abort();
  clearTimeout(previewTimer);
  meshViewport?.setModel(null);
  notice('mesh-preview-status', '');
  byId('mesh-preview').hidden = !meshRunId;
  if (!meshRunId) return;
  if (!meshViewport) {
    try {
      meshViewport = createViewport(byId('mesh-canvas'), {
        inspectMesh: true, onPick: selectMeshFace, captureName: 'Mesh',
        captureDetails: () => ({title: 'Mesh (메쉬)', lines: meshCaptureLines, id: meshRunId,
          project: shownRun?.setup?.project_name || shownRun?.label}),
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
  loadQuality(run?.files?.msh || (run?.mesh?.method === 'snappy-hex' && run.files?.mesh) ? run.id : '');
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
      mesh.layers ? ['Boundary Layers (경계층 평균)', format(mesh.layers.average) + ' / ' + formatCount(mesh.boundary_layers) + '층'
        + (mesh.layers.minimum != null ? ' · 최소 ' + formatCount(mesh.layers.minimum) : '')]
        : ['Nodes (절점)', formatCount(mesh.nodes)],
    maxAngle != null ? ['Max Non-orthogonality (최대 비직교각)', format(maxAngle, '°')]
        : ['Inlet Area (입구 면적)', formatArea(mesh.inlet_area_mm2)],
    ];
    readouts.replaceChildren(...measurements.map(([term, value]) => description(term, value)));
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
  const bare = (mesh?.layer_regions ?? []).filter(region => region.faces && region.minimum === 0);
  const layerNote = byId('mesh-layer-note');
  layerNote.dataset.tone = bare.length ? 'warning' : '';
  layerNote.hidden = !mesh?.layers;
  layerNote.textContent = !mesh?.layers ? ''
    : (bare.length ? '경계층이 빠진 면이 있는 벽: ' + bare.map(layerRegionName).join(', ') + '. 목표 길이를 줄이거나 곡면 세분화를 올려 보세요. ' : '')
      + '경계층은 첫 층이 ' + format(mesh.first_layer_mm, 'mm') + '로 얇아 전체 표면 보기에서는 벽 선에 묻힙니다. 메쉬 표시를 X/Y/Z 단면으로 바꾸고 단면 정면에서 확대해 보세요.';
  byId('mesh-note').textContent = run.setup?.mesh_only || run.mesh_only
    ? 'OpenFOAM 메쉬 검사는 해석 실행 시 진행됩니다.' : '';
}

function svgNode(name, attributes, value) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, attribute] of Object.entries(attributes)) node.setAttribute(key, attribute);
  if (value !== undefined) node.textContent = value;
  return node;
}

// Round axis ticks (1-2-5 steps) covering [min, max]: about `count` intervals.
function niceTicks(min, max, count = 5) {
  const step = niceStep((max - min) / count);
  const first = Math.floor(min / step + 1e-9), last = Math.ceil(max / step - 1e-9);
  // toPrecision drops floating-point noise such as 0.30000000000000004.
  return Array.from({length: last - first + 1}, (_, i) => Number(((first + i) * step).toPrecision(12)));
}

function chartPublication(host, run, name, xLabel, xUnit, yLabel, yUnit, series, options = {}) {
  const project = run?.setup?.project_name || run?.project_name || run?.label;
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
    : '유동해석이 완료되면 입구와 출구의 평균 압력 및 셀별 속도를 표시합니다.');
  download('csv-link', run, 'csv', 'profile.csv');
  download('case-link', summary ? run : null, 'case', 'case.zip');
  notice('sample-result-note', summary && run.result_source === 'sample'
    ? '표시 검증용 데이터입니다. OpenFOAM 솔버에서 계산한 유동 결과가 아닙니다.' : '');
  notice('early-result-note', summary && run.finished_early
    ? '사용자가 종료한 시점까지의 결과 · ' + format(Number(summary.time_directory), 's')
      + ' / 설정한 종료 시각 ' + format(run.setup.end_time_s, 's') : '');
  const reynolds = summary && run.reynolds;
  showReynolds('reynolds-result-note', reynolds && {...reynolds, peak: false});
  contourPanel.setRun(live ? {...run, contours: true} : summary ? run : null);
  timeHistory.setRun(run);
  updatePathPressure(summary && !run.mesh_only ? run : null);
  const form = byId('live-inlet');
  form.hidden = !(run?.inlet_open && run.status === 'running' && !run.finish_requested);
  if (form.dataset.run !== (run?.id || '')) {
    form.dataset.run = run?.id || '';
    byId('live-rate').value = '';
    byId('live-message').textContent = '';
  }
  if (!form.hidden) byId('live-rate').placeholder = format(run.applied_ml_min);
  byId('result-readouts').hidden = !summary;
  if (!summary) {
    byId('pressure-data').replaceChildren();
    byId('field-data').replaceChildren();
    byId('velocity-chart').replaceChildren();
    byId('chart-note').textContent = '';
    notice('convergence-note', '');
  }
  const key = summary ? run.id : '';
  if (key === resultKey) return;
  resultKey = key;
  if (!summary) return;
  const pressure = [
    ['Pressure Drop (압력차)', format(summary.pressure_drop_pa, 'Pa')],
    ['Inlet Pressure (입구 평균 압력)', format(summary.inlet_pressure_pa, 'Pa')],
    ['Outlet Pressure (출구 평균 압력)', format(summary.outlet_pressure_pa, 'Pa')],
  ];
  byId('pressure-data').replaceChildren(...pressure.map(([term, value]) => description(term, value)));
  notice('convergence-note', summary.steady_converged === false ? unconvergedText(summary) : '');
  renderResultFacts(run);
  if (run.setup?.mode === 'transient' && summary.aerodynamics && externalFlow(run.setup)) refreshAerodynamics(run, null);
  drawChart(run.profile);
}

let aeroRequestVersion = 0;

// Same rule as cfd_case.external_flow: older internal-channel runs stored body forces from rib walls.
const externalFlow = setup => ['slip_faces', 'has_slip', 'freestream_faces', 'has_freestream',
  'moving_ground_faces', 'has_moving_ground'].some(key => Array.isArray(setup?.[key]) ? setup[key].length : setup?.[key]);

function renderResultFacts(run, aeroOverride = null) {
  const summary = run?.summary;
  if (!summary) return;
  const aero = externalFlow(run.setup) ? aeroOverride ?? summary.aerodynamics : null;
  const imbalance = summary.flux_imbalance_percent;
  const facts = [
    ['Cells (셀 수)', formatCount(summary.cells)],
    ['Maximum Speed (최대 속력)', format(summary.max_speed_m_s, 'm/s')],
    ['Mean Speed (셀 평균 속력)', format(summary.mean_speed_m_s, 'm/s')],
    ['Flux Imbalance (경계 유량 불일치율)', format(imbalance, '%')],
    ...(run.setup?.gdl ? [
      ['GDL Inflow (GDL 유입 유량)', summary.gdl_inflow_m3_s == null ? '미기록'
        : format(summary.gdl_inflow_percent, '%') + ' · ' + formatFlowRate(summary.gdl_inflow_m3_s * 6e7)],
      ['GDL (두께 · K 면/두께)', format(run.setup.gdl.thickness_mm, 'mm') + ' · ' + format(run.setup.gdl.permeability_in_plane_m2)
        + ' / ' + format(run.setup.gdl.permeability_through_m2, 'm²')],
    ] : []),
    ...(() => {
      const roles = [];
      const slipN = run.setup?.slip_faces?.length ?? 0;
      const freeN = run.setup?.freestream_faces?.length ?? 0;
      const moveN = run.setup?.moving_ground_faces?.length ?? 0;
      if (slipN) roles.push(`미끄럼 외벽 ${slipN}면`);
      if (freeN) roles.push(`자유류 ${freeN}면`);
      if (moveN) {
        const speed = run.setup?.ground_speed_m_s ?? run.setup?.inlet_speed_m_s;
        roles.push(`움직이는 바닥 ${moveN}면` + (Number.isFinite(speed) ? ` (${format(speed, 'm/s')})` : ''));
      }
      return roles.length ? [['Outer & Ground (외벽·바닥 경계)', roles.join(' · ')]] : [];
    })(),
    ...(aero ? (() => {
      const fmtForce = value => !Number.isFinite(value) ? '—'
        : (Math.abs(value) > 0 && Math.abs(value) < 1 ? format(value * 1000, 'mN') : format(value, 'N'));
      const fmtWithStd = (val, std, formatter) => formatter(val) + (Number.isFinite(std) ? ' ± ' + formatter(std) : '');
      const absDrag = Math.abs(aero.drag_force_n ?? 0);
      const pShare = absDrag > 0 && Number.isFinite(aero.drag_pressure_n)
        ? ' · 압력 ' + format(100 * Math.abs(aero.drag_pressure_n) / (Math.abs(aero.drag_pressure_n) + Math.abs(aero.drag_viscous_n ?? 0)), '%')
        : '';
      const liftAxis = aero.lift_axis ? 'F' + aero.lift_axis.toLowerCase() : 'Fz';
      const latAxis = aero.lateral_axis ? 'F' + aero.lateral_axis.toLowerCase() : null;
      const areaMethod = aero.frontal_area_method === 'front' ? ' · 앞면 투영'
        : aero.frontal_area_method === 'back' ? ' · 뒷면 투영'
          : aero.frontal_area_method === 'average' ? ' · 앞·뒤 평균' : '';
      const avgWindow = aero.time_averaged
        ? (Number.isFinite(aero.avg_start_s) && Number.isFinite(aero.avg_end_s)
          ? ` · 평균 구간 ${format(aero.avg_start_s)}~${format(aero.avg_end_s)} s`
          : ' · 0초부터 평균')
        : '';
      const rows = [
        ['Cd (항력계수' + (aero.time_averaged ? ' · 평균' : '') + ')', fmtWithStd(aero.cd, aero.cd_std, v => format(v)) + avgWindow + pShare],
        ['Drag Force (항력' + (aero.drag_axis ? ' · F' + aero.drag_axis : '') + ')', fmtWithStd(aero.drag_force_n, aero.drag_force_std_n, fmtForce)],
        ['Cl (양력계수 · ' + liftAxis + ')', fmtWithStd(aero.cl, aero.cl_std, v => format(v))],
        [latAxis ? `Transverse Forces (수직 힘 · ${latAxis} / ${liftAxis})` : `Lift Force (양력 · ${liftAxis})`,
          latAxis && Number.isFinite(aero.lateral_force_n)
            ? `${latAxis} ${fmtWithStd(aero.lateral_force_n, aero.lateral_force_std_n, fmtForce)} / ${liftAxis} ${fmtWithStd(aero.lift_force_n, aero.lift_force_std_n, fmtForce)}`
            : fmtWithStd(aero.lift_force_n, aero.lift_force_std_n, fmtForce)],
        ['Frontal Area (정면 투영 면적)', formatArea((aero.frontal_area_m2 ?? 0) * 1e6) + areaMethod],
      ];
      if (Number.isFinite(aero.blockage_percent)) {
        rows.push(['Blockage Ratio (막힘 비율)', format(aero.blockage_percent, '%') + (aero.blockage_percent > BLOCKAGE_LIMIT ? ` · ${BLOCKAGE_LIMIT} % 초과` : '')]);
      }
      if (Number.isFinite(aero.yplus_mean)) {
        rows.push(['Body y⁺ (물체 벽 y⁺)', '평균 ' + format(aero.yplus_mean) + ' · 최대 ' + format(aero.yplus_max)
          + (run.setup?.flow_model === 'kOmegaSST' ? ' · ' + yPlusBand(aero.yplus_mean) : '')]);
      }
      return rows;
    })() : []),
    [summary.mode === 'transient' ? 'Final Time (최종 해석 시간)' : 'Final Iteration (최종 반복)', summary.mode === 'transient' ? format(Number(summary.time_directory), 's') : formatCount(Number(summary.time_directory))],
  ];
  byId('field-data').replaceChildren(...facts.map(([term, value]) => description(term, value)));
  // Judged from the values: runs saved before 2026-12-02 stored the old y+ 30~300 and 5 % flags.
  const yPlusHigh = run.setup?.flow_model === 'kOmegaSST' && aero?.yplus_max > 300;
  const blockageHigh = aero?.blockage_percent > BLOCKAGE_LIMIT;
  const aeroNotes = [];
  if (aero?.time_averaged && Number.isFinite(aero.avg_start_s)) {
    aeroNotes.push(`비정상 항력·양력은 ${format(aero.avg_start_s)}~${format(aero.avg_end_s)} s (${formatCount(aero.avg_samples)}스텝) 평균 ± 표준편차입니다.`);
  }
  if (blockageHigh) {
    const hasFreestream = Boolean(aero?.has_freestream || run.setup?.freestream_faces?.length);
    aeroNotes.push(`막힘 비율이 ${format(aero.blockage_percent, '%')}로 ${BLOCKAGE_LIMIT} %를 넘어 Cd가 실제보다 크게 나올 수 있습니다. 계산 영역의 폭·높이를 키우세요.`
      + (hasFreestream ? ' 자유류 경계라 막힘 영향이 미끄럼 외벽보다 작음.' : ''));
  }
  if (yPlusHigh) {
    aeroNotes.push(`k-ω SST의 body y⁺ 최대 ${format(aero.yplus_max)}가 300을 넘어 벽함수 범위를 벗어났습니다. 물체 주변 메쉬나 경계층 첫 층을 줄이세요.`);
  }
  notice('aero-note', aeroNotes.join(' '));
  byId('aero-note').dataset.tone = (blockageHigh || yPlusHigh) ? 'warning' : '';
}

async function refreshAerodynamics(run, startSec = null) {
  if (!run?.id || run.mesh_only || run.setup?.mode !== 'transient') return;
  const version = ++aeroRequestVersion;
  const query = startSec === null ? '' : '?' + new URLSearchParams({start: String(startSec)});
  try {
    const result = await request(runPath + '/' + run.id + '/aero' + query);
    if (version !== aeroRequestVersion || shownRun?.id !== run.id) return;
    if (result?.available && result.aerodynamics) renderResultFacts(run, result.aerodynamics);
  } catch { /* Keep stored summary.aerodynamics when recomputation is unavailable. */ }
}

// A steady run that hit the iteration limit: its pressure drop may still have
// settled (cfd_case.pressure_drop_stability). Below this spread it is reported as fixed.
const SETTLED_BAND_PERCENT = 0.01;
function unconvergedText(summary) {
  const band = summary.pressure_drop_band_percent;
  if (band == null) return '잔차 수렴 기준을 충족하기 전에 최대 반복수에 도달했습니다.';
  if (band <= SETTLED_BAND_PERCENT) {
    return '잔차는 수렴 기준에 닿지 않았지만 압력차는 ' + formatCount(summary.pressure_drop_settled_iteration)
      + '번째 반복부터 변하지 않았습니다(마지막 반복 구간 변동 ' + format(band, '%') + '). 압력차는 사용해도 됩니다.';
  }
  return '압력차가 마지막 반복 구간에서 ' + format(band, '%') + ' 흔들립니다. 정상 상태가 없는 흐름일 수 있습니다(Re, 형상 확인). '
    + '비정상 해석으로 시간 평균을 보거나, 결과를 비교할 때 이 폭을 오차로 보세요.';
}
function convergenceCell(row) {
  if (row.mode === 'transient') return '—';
  if (row.converged == null) return '미기록';
  if (row.converged) return '수렴';
  const band = row.pressure_drop_band_percent;
  return band == null ? '미수렴' : band <= SETTLED_BAND_PERCENT ? '압력차 고정' : '흔들림 ±' + format(band / 2, '%');
}

const comparison = byId('mesh-compare');
// Grid convergence of the pressure drop from the server (flow_setup.grid_convergence).
function convergenceLines(c, rows) {
  if (!c) return [];
  const fineSize = rows?.find((row) => row.id === c.ids?.[0])?.size;
  const fineText = fineSize > 0 ? '미세 메쉬 길이(' + format(fineSize) + ' mm)' : '미세 메쉬 길이';
  const pct = (value) => '±' + format(value) + ' %';
  const lines = [];
  if (c.status === 'converged') {
    lines.push('세 메쉬의 압력차가 같습니다. 메쉬 오차는 무시할 수 있습니다.');
  } else if (c.status === 'monotonic') {
    lines.push('메쉬 수렴 지수 GCI (압력차): 중간 메쉬 ' + pct(c.gci_medium) + ' · 미세 메쉬 ' + pct(c.gci_fine)
      + ' · 관측 차수 p ' + format(c.order) + ' · 메쉬 무한 세분 외삽값 ' + format(c.extrapolated) + ' Pa');
    lines.push(c.gci_medium <= 2 ? '중간 메쉬(3단계 계산의 기준 크기)로도 형상 비교에 충분합니다.'
      : c.gci_medium <= 5 ? '형상끼리 압력차가 중간 메쉬 GCI의 2배(약 ' + format(2 * c.gci_medium) + ' %) 넘게 달라야 의미 있는 차이입니다.'
        : c.gci_fine <= 5 ? '중간 메쉬의 메쉬 오차가 큽니다. 목표 메쉬 길이를 ' + fineText + ' 이하로 두고 형상을 비교하세요.'
          : '미세 메쉬도 메쉬 오차가 큽니다. 목표 메쉬 길이를 ' + fineText + '보다 작게 하고 3단계 계산을 다시 하세요.');
    if (c.order > c.order_used) lines.push('관측 차수가 2보다 커서 오차 범위는 차수 2로 보수적으로 계산했습니다.');
    if (c.order < 0.5) lines.push('관측 차수가 낮아 아직 점근 범위 밖일 수 있습니다. 더 촘촘한 메쉬로 다시 확인하세요.');
  } else if (c.status === 'oscillatory') {
    lines.push('메쉬를 바꿀 때 압력차가 오르내립니다(진동 수렴). 세 값 범위의 절반, 중간 메쉬 기준 ' + pct(c.gci_medium) + '를 불확도로 봅니다.');
  } else {
    lines.push('메쉬를 촘촘히 해도 압력차 변화가 줄지 않아 메쉬 오차를 추정할 수 없습니다. 목표 메쉬 길이를 줄여 다시 3단계 계산하세요.');
  }
  if (!c.all_converged) lines.push('일부 실행이 잔차 수렴 기준에 도달하지 못해 이 판정은 신뢰하기 어렵습니다.');
  if (!c.own_group) lines.push('이 실행이 속하지 않은 가장 최근 3단계 계산 결과로 판정했습니다.');
  return lines;
}
function showConvergence(c, rows) {
  const box = byId('grid-convergence');
  const lines = convergenceLines(c, rows);
  box.hidden = !lines.length;
  box.dataset.level = !c ? '' : c.status === 'converged' || (c.status === 'monotonic' && c.gci_medium <= 2) ? 'ok'
    : c.status === 'monotonic' && c.gci_medium <= 5 ? 'fair' : 'poor';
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
    byId('refine-status').textContent = '거친·중간·미세 메쉬 순으로 계산합니다. 실행 기록 ' + result.ids.join(' · ');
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
  if (run && run.id === pendingFinishPreview && ['complete', 'failed', 'stopped'].includes(run.status)) {
    pendingFinishPreview = null;
    if (run.status === 'complete' && document.body.dataset.step === 'run') navigateStep('results');
  }
  refreshButtons();
}

async function refresh() {
  clearTimeout(pollId);
  const version = ++refreshVersion;
  try {
    const {runs} = await request(runPath);
    if (version !== refreshVersion) return;
    if (!chosen && runs.length) chooseRun(runs[0].id, 'replaceState');
    const selected = runs.find((run) => run.id === chosen);
    if (!selected && chosen) chooseRun(runs[0]?.id ?? null, 'replaceState');
    const finishedKey=runs.filter(r=>r.status==='complete' && r.setup.refinement_group).map(r=>r.id).join(',');
    if(comparison.dataset.finished!==finishedKey) {comparison.dataset.finished=finishedKey;compareMeshes();}
    historyThumbnailRuns = runs;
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
  return {
    end_time_s: end,
    time_step_mode: byId(prefix + 'time-step-mode').value,
    step_count: byId(prefix + 'time-step').valueAsNumber,
    save_interval_s: saveMode === 'interval' ? byId(prefix + 'save-interval').valueAsNumber : null,
    save_count: saveMode === 'video' ? 120 : saveMode === 'count' ? byId(prefix + 'save-count').valueAsNumber : null,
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
  for (const id of ['end-time', 'time-step-mode', 'time-step', 'save-mode', 'save-start', 'probe-points']) byId(prefix + id).disabled = !transient;
  const fields = byId(prefix + 'schedule-fields');
  fields.disabled = !transient || fields.hidden;
  showTimeStep(prefix);
}

function showContourSaveFields(prefix) {
  const active = byId(prefix + 'mode').value === 'transient';
  const mode = byId(prefix + 'save-mode').value;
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
    text = `${formatCount(count)}장 · 종료 시각 포함`;
    if (start > 0) text += ` · ${format(start, 's')}부터 저장`;
    if (fixed) text += count > available ? ' · 저장 구간의 솔버 스텝을 늘리거나 저장 개수를 줄이세요.' : ' · 실제 솔버 스텝에 저장';
  }
  notice(prefix + 'save-preview', text);
}

function inletSpeed(prefix, area, unit = byId(prefix + 'inlet-unit').value) {
  const value = byId(prefix + 'inlet-value').valueAsNumber;
  if (unit in inletUnits.speed) return value * inletUnits.speed[unit];
  const basis = byId(prefix + 'inlet-flow-basis')?.value ?? 'dry';
  const actual = isHumidifiedFluid(byId(prefix + 'fluid')?.value)
    ? actualFlowRate(value, currentVaporFraction(prefix), basis)
    : value;
  return actual * inletUnits.flow[unit] / (60 * area);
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
  if (!(unit in inletUnits.speed) && isHumidifiedFluid(byId(prefix + 'fluid')?.value)
      && (byId(prefix + 'inlet-flow-basis')?.value ?? 'dry') === 'dry') {
    const x = currentVaporFraction(prefix);
    if (x > 0 && x < 1) converted *= (1 - x);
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
  const humid = isHumidifiedFluid(value('fluid'));
  return {
    inlet_speed_m_s: inletSpeed(prefix, area),
    flow_model: value('flow-model'),
    inlet_kind: value('inlet-condition'),
    inlet_unit: value('inlet-unit'),
    outlet_mode: value('outlet-mode'),
    outlet_pressure_pa: number('outlet-pressure'),
    temperature_c: number('temperature'),
    reference_pressure_kpa: number('reference-pressure'),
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

function openMeshSolveDialog() {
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
    'compute-backend': defaultComputeBackend(),
    mode: setup.mode, 'end-time': setup.end_time_s ?? 0.1,
    'time-step-mode': setup.time_step_mode ?? (setup.step_count ? 'fixed' : 'adaptive'),
    'time-step': setup.step_count ?? setup.requested_step_count
      ?? Math.max(1, Math.min(100000, Math.round((setup.end_time_s ?? 0.1) / (setup.time_step_s ?? 0.001)))),
    'save-mode': setup.save_count === 120 ? 'video' : setup.save_count ? 'count' : setup.save_interval_s ? 'interval' : 'auto',
    'save-start': setup.save_start_s ?? 0,
    'save-count': setup.save_count ?? 20,
    'save-interval': setup.save_interval_s ?? '',
  };
  for (const [field, value] of Object.entries(values)) byId('saved-' + field).value = value;
  refreshFluidNote('saved-');
  // Start from the saved model; the Reynolds number re-checks it as conditions change.
  byId('saved-flow-model').value = setup.flow_model ?? 'laminar';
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
  byId('mesh-solve-source').textContent = solveSource.id + ' · 목표 메쉬 길이 '
    + format(setup.mesh_mm, 'mm') + ' · 입구 면적 ' + formatArea(inletArea);
  showTransientFields('saved-');
  updateConditionNotes('saved-');
  notice('mesh-solve-error', '');
  byId('mesh-solve-dialog').showModal();
}

async function submitSavedMesh(event) {
  event.preventDefault();
  if (submitting || !solveSource || !canRunSolver()) return;
  const source = solveSource;
  const body = {
    fluid: byId('saved-fluid').value, rho: byId('saved-rho').valueAsNumber, mu: byId('saved-mu').valueAsNumber,
    compute_backend: byId('saved-compute-backend').value,
    ...boundaryInputs('saved-', sourceInletArea(source)), mode: byId('saved-mode').value,
    live: byId('saved-mode').value === 'transient',
  };
  submitting = true;
  refreshButtons();
  notice('mesh-solve-error', '');
  notice('request-error', '');
  try {
    Object.assign(body,timedInputs('saved-'));
    const run = await request(runPath + '/' + source.id + '/solve', body);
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
byId('mesh-clip').onchange = () => loadMeshPreview(false);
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
  loadMeshPreview(true);
};
byId('mesh-position').oninput = () => {
  showSlicePosition();
  clearTimeout(previewTimer);
  previewAbort?.abort();
  previewTimer = setTimeout(() => loadMeshPreview(false), 40);
};
byId('solve-mesh-button').onclick = openMeshSolveDialog;
byId('mesh-solve-form').onsubmit = submitSavedMesh;
byId('mesh-solve-dialog').onclose = () => { solveSource = null; };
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
byId('finish-run').onclick = async () => {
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
    notice('request-error', error.message);
  } finally {
    requestingFinish = null;
    showProgress(shownRun);
  }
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
  for (const id of ['save-count', 'save-interval', 'save-start']) byId(prefix + id).oninput = () => showContourSaveFields(prefix);
  byId(prefix + 'mode').onchange = () => showTransientFields(prefix);
}
for (const prefix of ['', 'saved-']) {
  const area = prefix ? () => sourceInletArea(solveSource) : inletArea;
  byId(prefix + 'inlet-condition').onchange = () => changeInletUnits(prefix, area(), true);
  byId(prefix + 'inlet-unit').onchange = () => changeInletUnits(prefix, area(), false);
  byId(prefix + 'inlet-flow-basis').onchange = () => updateInletEquivalent(prefix);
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
    byId(form).addEventListener(type, () => updateConditionNotes(prefix));
  }
}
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
refreshStorage();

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
  onStartChange: (run, startSec) => refreshAerodynamics(run, startSec),
});

let pathPressureData = null;
const PATH_BAND_NAMES = {straight: '직선', turn: '턴', hole: '관통 구멍', header: '헤더'};
const PATH_BAND_STYLES = {
  straight: {color: '#53cafa', opacity: 0.07, hsl: [197, 94, 65]},
  turn: {color: '#f6ba5c', opacity: 0.18, hsl: [37, 90, 66]},
  hole: {color: '#b89cff', opacity: 0.18},
  header: {color: '#5eead4', opacity: 0.14},
};
const PATH_LANE_COLORS = ['#53cafa', '#7ddba9', '#f6ba5c', '#f393cd', '#b89cff'];
const PATH_SHARED_COLOR = '#c8d6e5';
// Lanes the user switched off (parallel channels only); shared header/hole lines always show.
const pathLaneHidden = new Set();

function pathLaneVisible(lane) {
  return lane == null || !pathLaneHidden.has(lane);
}

function pathLineColor(lane) {
  return lane == null ? PATH_SHARED_COLOR : PATH_LANE_COLORS[lane % PATH_LANE_COLORS.length];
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

function refreshPathPressureViews() {
  if (!pathPressureData?.supported) return;
  renderPathLaneToggles(pathPressureData);
  renderPathPressureChart(byId('path-pressure-chart'), pathPressureData, 700, 260);
  if (byId('path-pressure-dialog').open) openPathPressureDialog();
  syncPathOverlay();
}

// Draws the path-pressure chart into `svg` with a width x height viewBox. The results panel
// uses 700 x 260 (scaled with the panel); the enlarged dialog passes its pixel size so the
// text stays at page size. Hovering shows s, the band and each line's pressure at that s.
function renderPathPressureChart(svg, data, width, height) {
  const tip = svg.parentElement?.querySelector('.chart-tip');
  if (tip) tip.hidden = true;
  const g = data.geometry;
  const series = data.series.filter((ser) => pathLaneVisible(ser.lane));
  const allPts = series.flatMap((s) => s.points);
  if (!allPts.length) {
    svg.replaceChildren();
    setChartPublication(svg, null);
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
  chartPublication(svg, shownRun, 'path-pressure', 'Path Distance', 'mm', 'Pressure', 'Pa',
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
  const dots = drawn.map(({color}) => svgNode('circle', {r: 3.5, fill: color, stroke: '#0b121e', 'stroke-width': 1}));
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
    syncPathOverlay();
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
    syncPathOverlay(shown);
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

function openPathPressureDialog() {
  const dialog = byId('path-pressure-dialog');
  if (!pathPressureData?.supported) return;
  byId('path-pressure-dialog-meta').textContent = byId('path-pressure-meta').textContent;
  if (!dialog.open) dialog.showModal();
  const svg = byId('path-pressure-chart-large');
  const box = svg.parentElement.getBoundingClientRect();
  renderPathPressureChart(svg, pathPressureData, Math.max(480, Math.round(box.width)), Math.max(300, Math.round(box.height)));
}

let pathPressureKey = '';
let pathPressureAbort = null;

function showChannelDistribution(data) {
  const panel = byId('parallel-channel-results');
  const values = data?.channel_distribution;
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
    captureDetails: () => ({
      title: 'Fluid Domain (유체 체적)',
      project: projectName(documentState),
      lines: [projectName(documentState) || 'CAD 프로젝트', formatVolume(cadVolume)],
    }),
    onPick: (face) => { if (face) setPort(activePort, face.ref); },
  });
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
