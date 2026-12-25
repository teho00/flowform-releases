// Pre-run estimate of solver cost and flow time scales for the setup screens.
// Calibration (FlowForm runs on this project's U-channel meshes, 2026-11):
// the largest local speed seen by the Courant limit was 2.2–2.7 times the
// mean inlet speed on meshes from 15,000 to 119,000 cells.
export const COURANT_TARGET = 0.5;
export const PEAK_SPEED_FACTOR = 2.4;
// Flow around a body: the refined cells on its surface set the step, not the mean cell. Measured on two
// car runs (320 mm Co 0.5: 35,000 steps in 5 s; 200 mm Co 1: 10,602 in 2 s, 3 levels): 5.0 and 4.8.
const SURFACE_SPEED_FACTOR = 4.9;
const STEADY_MAX_ITERATIONS = 2000;
const STEADY_TYPICAL_ITERATIONS = 100;
// Seconds per step before this PC has runs with the current solver settings
// (cfd_case.SOLVER_PROFILE). Measured 2026-11-28 on an RTX 4060 and one core
// of an i5-12400F with PISO / SIMPLEC on 2,784-119,040 cells.
const DEFAULT_SPEED = {
  'gpu-pressure': {transient: {intercept_s: 0.006, per_cell_s: 1.85e-6}, steady: {intercept_s: 0.003, per_cell_s: 1.1e-6}},
  cpu: {transient: {intercept_s: 0.003, per_cell_s: 1.77e-6}, steady: {intercept_s: 0.003, per_cell_s: 1.1e-6}},
};
// Waiting outside the solver (meshing, gmshToFoam, checkMesh, GDL merge,
// post-processing and contour fields) before this PC has finished runs of the
// kind. Median-based fits of this PC's runs on 2026-11-29 (app.fit_overhead):
// Gmsh 15 runs 2,900-93,626 cells, saved mesh 14 runs, snappyHexMesh 4 runs.
const DEFAULT_OVERHEAD = {
  gmsh: {intercept_s: 8.6, per_cell_s: 1.0e-4},
  reuse: {intercept_s: 11, per_cell_s: 1.15e-4},
  snappy: {intercept_s: 27, per_cell_s: 1.7e-4},
};
// k-ω SST solves two more transport equations per step. Until this PC has SST
// runs, steps are taken as this much slower than laminar ones.
const TURBULENT_STEP_FACTOR = 1.4;
const STEADY_TYPICAL_TURBULENT_ITERATIONS = 300;
const TRANSIENT_RESTART_OVERHEAD_S = 2;
const LONG_RUN_S = 3600;
// Fewest cells across the inlet's short side before the laminar pressure drop
// is flagged. Measured 2026-11-28 on a 2 × 1 mm × 30 mm air duct (Hex Dominant,
// Re 88, OpenFOAM 14): against the GCI extrapolation 10.60 Pa the error was
// 16.5 / 11 / 5.1 / 2.5 % with 4 / 5 / 8 / 12 cells (observed order 1.8), so
// 10 cells keeps it near 3 %. Other shapes and tetrahedra differ: the
// three-level refinement (GCI) on the results screen checks each design.
export const MIN_ACROSS_CELLS = 10;

/** Solver speed key, the same as app.speed_mode. */
export function speedMode(mode, model) {
  return !model || model === 'laminar' ? mode : mode + ':' + model;
}

/**
 * First-cell y+ for a turbulent duct flow: friction velocity from the Blasius
 * friction factor f = 0.316 Re^-0.25 (laminar 64/Re where larger), wall
 * distance half the cell length. Rough by design: it sets the wall treatment band.
 */
export function firstCellYPlus({speed, rho, mu, hydraulicDiameterMm, cellMm}) {
  if (!(speed > 0 && rho > 0 && mu > 0 && hydraulicDiameterMm > 0 && cellMm > 0)) return null;
  const nu = mu / rho;
  const re = speed * hydraulicDiameterMm / 1000 / nu;
  const friction = Math.max(0.316 * re ** -0.25, 64 / re);
  const frictionVelocity = speed * Math.sqrt(friction / 8);
  return frictionVelocity * (cellMm / 2000) / nu;
}
const VERY_LONG_RUN_S = 24 * 3600;

/** Cross-section sides (mm) of a rectangular inlet, or null. */
export function rectangleSides(face) {
  if (Array.isArray(face?.rectangle_mm)) return face.rectangle_mm;
  const area = face?.area_mm2;
  if (!(area > 0)) return null;
  if (face.perimeter_mm > 0) {
    const half = face.perimeter_mm / 2;
    const discriminant = half * half - 4 * area;
    // A rectangle with this area and perimeter exists only for a non-negative discriminant.
    if (discriminant >= -1e-9 * half * half) {
      const root = Math.sqrt(Math.max(0, discriminant));
      return [(half + root) / 2, (half - root) / 2];
    }
    return null;
  }
  const bounds = face.bounds_mm;
  if (Array.isArray(bounds) && bounds.length === 6) {
    const sides = [0, 1, 2].map(i => Math.abs(bounds[i + 3] - bounds[i])).sort((a, b) => b - a);
    if (sides[1] > 0 && Math.abs(sides[0] * sides[1] - area) <= 1e-3 * area) return sides.slice(0, 2);
  }
  return null;
}

/** Estimated cell count for a mesh that has not been generated yet. */
export function estimateCells({method, sizeMm, volumeMm3, sweepCells}) {
  if (sweepCells > 0) return sweepCells;
  if (!(sizeMm > 0 && volumeMm3 > 0)) return null;
  const hexCells = volumeMm3 / sizeMm ** 3;
  // Gmsh tetrahedra at a target length h fill about six cells per h³;
  // snappyHexMesh about one hexahedron per h³ (its wall layers add a few percent).
  return Math.max(1, Math.round(method?.startsWith('hex-') || method === 'snappy-hex' ? hexCells : 6 * hexCells));
}

/** Waiting-time fit key, the same as app.overhead_key. */
export function overheadKey(reuseMesh, meshMethod) {
  if (reuseMesh) return 'reuse';
  return meshMethod === 'snappy-hex' ? 'snappy' : 'gmsh';
}

function overheadSeconds(speed, key, cells) {
  const learned = speed?.overhead?.[key] ?? null;
  const fit = learned ?? DEFAULT_OVERHEAD[key] ?? DEFAULT_OVERHEAD.gmsh;
  return {seconds: fit.intercept_s + fit.per_cell_s * cells, learned};
}

// One process to six on an i5-12400F, per solver step (flow_setup.PARALLEL_MIN_CELLS):
// 1.5–2.2 times faster from 15k to 313k cells, 2026-11-30. Used until this PC has
// finished parallel runs with the current solver settings.
const DEFAULT_PARALLEL_SPEEDUP = 1.8;

/** MPI processes for a run, the same rule as flow_setup.solver_processes
 * (perProcess = flow_setup.MIN_CELLS_PER_PROCESS). */
export function solverProcesses({backend, cells, cores, minCells, perProcess}) {
  if (backend !== 'cpu' || !(cores > 1) || !(minCells > 0)) return 1;
  if (!(cells >= minCells)) return 1;
  return perProcess > 0 ? Math.max(1, Math.min(cores, Math.floor(cells / perProcess))) : cores;
}

/** Solver speed device key, the same as app.speed_backend. */
export function speedBackend(backend, processes) {
  return processes > 1 ? backend + '-mpi' + processes : backend;
}

function stepSeconds(speed, backend, mode, flowModel, cells, processes = 1) {
  const learned = speed?.backends?.[speedBackend(backend, processes)]?.[speedMode(mode, flowModel)];
  const turbulent = learned || !flowModel || flowModel === 'laminar' ? 1 : TURBULENT_STEP_FACTOR;
  const factor = turbulent / (learned || processes <= 1 ? 1 : DEFAULT_PARALLEL_SPEEDUP);
  const fit = learned ?? DEFAULT_SPEED[backend]?.[mode] ?? DEFAULT_SPEED.cpu[mode];
  const perCell = fit.per_cell_s * factor;
  return {seconds: (fit.intercept_s + fit.per_cell_s * cells) * factor, learned: learned ?? null, perCell};
}

/**
 * Everything is SI except where a name says mm.
 * input: {mode, backend, cells, cellsExact, volumeMm3, sizeMm, inletAreaMm2, inletFace,
 *         hydraulicDiameterMm, rho, mu, speed, peakSpeed, endTime, fixed, stepCount,
 *         saves, lastChange, speedStats,
 *         maxCourant: target of an adaptive run, surfaceMm: refined surface cell of an external flow}
 */
export function estimateRun(input) {
  const {mode, backend, cells, volumeMm3, inletAreaMm2, rho, mu, speed} = input;
  if (!(cells > 0) || !(speed > 0) || !(rho > 0) || !(mu > 0)) return null;
  const peak = Math.max(speed, input.peakSpeed || 0);
  const nu = mu / rho;
  // Characteristic cell length: the cube root of the mean cell volume.
  const cellMm = volumeMm3 > 0 ? Math.cbrt(volumeMm3 / cells) : input.sizeMm;
  const pathMm = volumeMm3 > 0 && inletAreaMm2 > 0 ? volumeMm3 / inletAreaMm2 : null;
  const throughTime = pathMm ? pathMm / 1000 / speed : null;
  // Slowest viscous mode of a duct started from rest decays to 1 %:
  // t = ln(100) / (π² ν (1/a² + 1/b²)).
  const sides = rectangleSides(input.inletFace)
    ?? (input.hydraulicDiameterMm > 0 ? [input.hydraulicDiameterMm, input.hydraulicDiameterMm] : null);
  const viscousTime = sides
    ? Math.log(100) / (Math.PI ** 2 * nu * (1 / (sides[0] / 1000) ** 2 + 1 / (sides[1] / 1000) ** 2)) : null;
  const settleTime = Math.max(3 * (throughTime ?? 0), viscousTime ?? 0) || null;
  const turbulent = input.model === 'kOmegaSST';
  const step = stepSeconds(input.speedStats, backend, mode, input.model, cells, input.processes);
  const overhead = overheadSeconds(input.speedStats, input.overheadKey ?? 'gmsh', cells);
  const result = {cells, cellsExact: Boolean(input.cellsExact), throughTime, settleTime, step, overhead, warnings: []};
  if (turbulent) {
    // With wall layers the wall cell is the first layer (flow_setup.first_layer_mm).
    result.yPlus = firstCellYPlus({speed, rho, mu, hydraulicDiameterMm: input.hydraulicDiameterMm,
      cellMm: input.wallLayerMm > 0 ? input.wallLayerMm : cellMm});
    result.yPlusFromLayer = input.wallLayerMm > 0;
    if (result.yPlus > 300) {
      result.warnings.push('벽 첫 셀의 y⁺가 약 ' + roundCourant(result.yPlus) + '로 벽함수 범위(30~300)를 넘습니다. '
        + (result.yPlusFromLayer ? '경계층 전체 두께를 줄이거나 층 수를 늘리지' : '목표 메쉬 길이를 줄이지')
        + ' 않으면 벽 마찰과 압력강하가 부정확합니다.');
    }
  }

  const across = acrossShortSide(input, sides);
  result.acrossCells = across;
  if (!turbulent && across !== null && across < MIN_ACROSS_CELLS) {
    const short = Math.min(...sides);
    const target = floorSignificant(short / MIN_ACROSS_CELLS, 2);
    result.warnings.push('입구 짧은 변 ' + Number(short.toPrecision(3)).toLocaleString('ko-KR') + ' mm에 셀이 약 '
      + Math.max(1, Math.round(across)) + '개입니다. 층류 압력강하는 짧은 변에 셀 ' + MIN_ACROSS_CELLS
      + '개 미만이면 메쉬 오차가 수 % 이상입니다(2 × 1 mm 덕트 실측: 5개 11 %, 8개 5 %, 12개 2.5 %). 목표 메쉬 길이를 ' + target.toLocaleString('ko-KR')
      + ' mm 이하로 줄이거나, 결과 화면의 3단계 계산으로 메쉬 오차(GCI)를 확인하세요.');
  }

  meshSizeWarnings(input, cells, result.warnings);

  if (mode === 'steady') {
    const gdlIterations = input.gdl && !turbulent ? input.speedStats?.steady_iterations_by_mode?.['steady:gdl'] : null;
    const learnedIterations = gdlIterations
      ?? input.speedStats?.steady_iterations_by_mode?.[speedMode(mode, input.model)]
      ?? (turbulent ? null : input.speedStats?.steady_iterations);
    const typical = learnedIterations ?? (turbulent ? STEADY_TYPICAL_TURBULENT_ITERATIONS : STEADY_TYPICAL_ITERATIONS);
    Object.assign(result, {
      iterations: typical, iterationsLearned: Boolean(learnedIterations), maxIterations: STEADY_MAX_ITERATIONS,
      seconds: typical * step.seconds, maxSeconds: STEADY_MAX_ITERATIONS * step.seconds,
    });
    result.totalSeconds = result.seconds + overhead.seconds;
    result.maxTotalSeconds = result.maxSeconds + overhead.seconds;
    return result;
  }

  const end = input.endTime;
  const count = input.stepCount;
  if (!(end > 0 && count > 0)) return null;
  // A fixed step is judged against COURANT_TARGET below, whatever the adaptive target says.
  const target = !input.fixed && input.maxCourant > 0 ? input.maxCourant : COURANT_TARGET;
  const courantStep = target * (input.surfaceMm > 0 ? input.surfaceMm / SURFACE_SPEED_FACTOR : cellMm / PEAK_SPEED_FACTOR)
    / 1000 / peak;
  const baseStep = end / count;
  let deltaT, steps, limitedBy, courant = null;
  if (input.fixed) {
    deltaT = baseStep;
    steps = count;
    limitedBy = 'fixed';
    courant = COURANT_TARGET * deltaT / courantStep;
  } else {
    deltaT = Math.min(baseStep, courantStep);
    steps = Math.ceil(end / deltaT);
    limitedBy = courantStep < baseStep ? 'courant' : 'maximum';
  }
  Object.assign(result, {deltaT, baseStep, courantStep, steps, limitedBy, courant,
    saves: input.saves, seconds: steps * step.seconds});
  const restartSeconds = (input.restarts > 0 ? input.restarts * TRANSIENT_RESTART_OVERHEAD_S : 0);
  result.totalSeconds = result.seconds + overhead.seconds + restartSeconds;

  if (courant !== null && courant > 1) {
    result.diverges = true;
    // Steps for Courant ≤ 1, rounded up to two significant digits.
    const minimum = ceilSignificant(end / (2 * courantStep), 2);
    result.warnings.push('고정 Δt에서 Courant 수가 약 ' + roundCourant(courant) + '로 발산 위험이 큽니다. '
      + 'Adaptive (자동)로 바꾸거나 솔버 스텝 수를 약 ' + minimum.toLocaleString('ko-KR') + ' 이상으로 늘리세요.');
  }
  const quietFrom = input.lastChange > 0 ? input.lastChange : 0;
  if (settleTime && end - quietFrom > 5 * settleTime) {
    result.warnings.push((quietFrom > 0 ? '마지막 유량 변경 뒤 ' : '입구 유량이 일정하면 ') + '약 '
      + formatDuration(settleTime) + ' 후에는 유동이 거의 변하지 않습니다. '
      + (quietFrom > 0 ? '종료 시간을 줄여도 됩니다.'
        : '정상 상태만 필요하면 Steady (정상) 해석이 훨씬 빠르고, 시간 변화가 필요하면 종료 시간을 약 '
          + formatDuration(2 * settleTime) + '로 줄여도 됩니다.'));
  }
  if (result.seconds >= LONG_RUN_S) {
    result.warnings.unshift('예상 계산 시간이 ' + formatClock(result.seconds) + '입니다. '
      + (result.seconds >= VERY_LONG_RUN_S ? '실행 대기열이 하나라 그동안 다른 해석을 할 수 없습니다. ' : '')
      + '종료 시간, 메쉬 길이, 입구 유량을 확인하세요.');
  }
  return result;
}

// Cells a method may be estimated at before meshing: cfd_mesh.SNAPPY_ESTIMATED_CELL_LIMIT
// for Hex Dominant (snappy-hex), cfd_mesh.ESTIMATED_CELL_LIMIT for the others.
export const ESTIMATED_CELL_LIMITS = {'snappy-hex': 3_000_000, other: 300_000};
// From here the app's own steps take tens of seconds each (cfd_mesh.py comment:
// 1.6M cells took 26 s to analyse, 19 s to load contours, 15 s per mesh preview).
const LARGE_MESH_CELLS = 500_000;

function meshSizeWarnings(input, cells, warnings) {
  if (!input.cellsExact && input.meshMethod) {
    const limit = ESTIMATED_CELL_LIMITS[input.meshMethod] ?? ESTIMATED_CELL_LIMITS.other;
    if (cells > limit) {
      warnings.unshift('예상 셀 수 약 ' + Number(cells.toPrecision(3)).toLocaleString('ko-KR') + '개가 이 메쉬 방식의 상한('
        + limit.toLocaleString('ko-KR') + '셀)을 넘어 메쉬 생성이 거부됩니다. 목표 메쉬 길이를 키우세요'
        + (input.meshMethod === 'snappy-hex' ? '.' : '. 더 큰 메쉬는 Hex Dominant로 만들 수 있습니다.'));
      return;
    }
  }
  if (cells >= LARGE_MESH_CELLS) {
    warnings.push('셀이 ' + Number(cells.toPrecision(3)).toLocaleString('ko-KR') + '개 수준인 큰 메쉬입니다. '
      + '메쉬 생성은 수 분, 해석 뒤 결과 분석·컨투어·메쉬 미리보기는 각각 수십 초가 걸리고 메모리를 수 GB 씁니다.');
  }
}

/**
 * Cells across the inlet's short side: the hex sweep divisions when known,
 * otherwise the side over the target cell length (both mesh kinds keep edges
 * near that length). Null for an unknown cross-section.
 */
function acrossShortSide(input, sides) {
  if (input.acrossCells > 0) return input.acrossCells;
  if (!sides || !(input.sizeMm > 0)) return null;
  return Math.min(...sides) / input.sizeMm;
}

function floorSignificant(value, digits) {
  const scale = 10 ** (Math.floor(Math.log10(value)) - digits + 1);
  return Number((Math.floor(value / scale + 1e-9) * scale).toPrecision(digits));
}

function roundCourant(value) {
  return Number(value.toPrecision(2)).toLocaleString('ko-KR');
}

function ceilSignificant(value, digits) {
  const scale = 10 ** Math.max(0, Math.floor(Math.log10(value)) - digits + 1);
  return Math.ceil(value / scale) * scale;
}

/** Physical time with a unit that keeps three significant digits readable. */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const [scale, unit] = seconds >= 1 ? [1, 's'] : seconds >= 1e-3 ? [1e3, 'ms'] : [1e6, 'µs'];
  return Number((seconds * scale).toPrecision(3)).toLocaleString('ko-KR') + ' ' + unit;
}

/** Wall-clock time in words. */
export function formatClock(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  if (seconds < 60) return '약 ' + Math.max(1, Math.round(seconds)) + '초';
  if (seconds < 3600) return '약 ' + Math.round(seconds / 60) + '분';
  if (seconds < 48 * 3600) return '약 ' + Number((seconds / 3600).toPrecision(2)) + '시간';
  return '약 ' + Number((seconds / 86400).toPrecision(2)) + '일';
}
