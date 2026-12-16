// Keep the stability limit aligned with cfd_case.EARLY_STOP_DP_BAND_PERCENT.
export function convergenceCell(row) {
  if (row.mode === 'transient') return '—';
  const band = row.pressure_drop_band_percent;
  if (row.converged === true) return row.steady_early_converged ? '자동 조기 수렴' : '수렴';
  if (row.converged !== false || !Number.isFinite(band)) return '판정 불가';
  return band <= 0.01 ? '차압 안정 · 잔차 미수렴' : '미수렴';
}

export function compareChange(row, base, format) {
  if (row === base || !Number.isFinite(row.pressure_drop_pa) || !base || !Number.isFinite(base.pressure_drop_pa)
      || base.pressure_drop_pa === 0) return row === base ? '기준' : '—';
  const change = 100 * (row.pressure_drop_pa - base.pressure_drop_pa) / Math.abs(base.pressure_drop_pa);
  return (change > 0 ? '+' : '') + format(change) + ' %';
}

export function compareNotes(rows, {reynoldsWarns}) {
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
  const uncertain = rows.filter(row => convergenceCell(row) === '판정 불가');
  const unsettled = rows.filter(row => row.mode === 'steady' && row.converged === false);
  if (uncertain.length) notes.push('판정 불가 ' + uncertain.length + '건 · 잔차 또는 차압 변동 기록이 부족합니다. 다시 검증하세요.');
  if (unsettled.length) notes.push('잔차 미수렴 ' + unsettled.length + '건 · 차압이 안정돼도 참고용으로만 사용하세요.');
  if (rows.some(row => row.current_solver === false)) notes.push('이전 솔버 설정(2026-11-28 이전 PIMPLE·SIMPLE, 또는 비직교 보정이 부족했던 사면체 메쉬)로 계산한 실행이 있습니다. 같은 조건으로 다시 계산하면 압력차가 조금 다를 수 있습니다.');
  const compressible = rows.filter(row => row.compressible_warning || (Number.isFinite(row.max_mach) && row.max_mach >= 0.3));
  if (compressible.length) notes.push('최대 마하수가 0.3 이상인 실행이 ' + compressible.length
    + '건 있습니다. 비압축 가정 오차가 크므로 이 실행의 압력차로 결론을 내지 마세요.');
  return notes;
}

export function csvCell(value) {
  if (value == null) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function buildComparisonCsv(valid) {
  const base = valid[0];
  const columns = ['id', 'label', 'project_name', 'cad_revision', 'created_at', 'mode', 'flow_model', 'result_time_s', 'fluid',
    'rho', 'mu', 'inlet_area_mm2', 'inlet_long_mm', 'inlet_short_mm', 'volume_mm3', 'hydraulic_diameter_mm', 'flow_ml_min', 'mean_speed_m_s', 're', 'regime',
    'mesh_method', 'mesh_mm', 'cells', 'pressure_drop_pa', 'max_speed_m_s', 'max_mach', 'flux_imbalance_percent', 'converged',
    'convergence_status', 'steady_early_converged', 'stop_reason', 'iterations', 'pressure_drop_band_percent', 'solver_profile', 'current_solver', 'gdl_thickness_mm', 'gdl_permeability_in_plane_m2', 'gdl_permeability_through_m2', 'gdl_inflow_percent'];
  if (valid.some(row => row.channel_width_mm != null)) columns.push('channel_width_mm', 'turn_radius_mm');
  if (valid.some(row => row.flow_sweep_group)) columns.push('flow_sweep_group');
  if (valid.some(row => row.manifold)) columns.push('manifold', 'channel_flow_cv_percent');
  const headers = columns.map(column => ({rho: 'rho_kg_m3', mu: 'mu_pa_s'})[column] ?? column);
  const after = columns.indexOf('pressure_drop_pa') + 1;
  headers.splice(after, 0, 'pressure_drop_vs_baseline_percent');
  const lines = [headers.join(',')];
  for (const row of valid) {
    const derived = {convergence_status: convergenceCell(row), inlet_long_mm: row.inlet_sides_mm?.[0], inlet_short_mm: row.inlet_sides_mm?.[1]};
    const values = columns.map(column => column in derived ? derived[column] : row[column]);
    const change = base.pressure_drop_pa ? 100 * (row.pressure_drop_pa - base.pressure_drop_pa) / Math.abs(base.pressure_drop_pa) : null;
    values.splice(after, 0, change);
    lines.push(values.map(csvCell).join(','));
  }
  return '\ufeff' + lines.join('\r\n') + '\r\n';
}
