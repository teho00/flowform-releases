// Fluid presets: density and dynamic viscosity at a reference temperature and
// absolute pressure. The solver is incompressible and isothermal, so these two
// numbers are what a run uses. Keys match flow_setup.FLUIDS on the server.
//
// Gases: ideal-gas density ρ = pM / (RT) and Sutherland viscosity
// μ = μ0 (T/T0)^1.5 (T0 + S) / (T + S) (White, Viscous Fluid Flow, Table 1-2;
// helium and CO₂ fits from the same form). At 20 °C, 101.325 kPa they give
// air 1.204 kg/m³ · 1.81e-5 Pa·s, H₂ 0.0838 · 8.8e-6, O₂ 1.33 · 2.04e-5,
// N₂ 1.16 · 1.76e-5, He 0.166 · 1.96e-5, CO₂ 1.83 · 1.47e-5.
// Water: density from Tanaka et al. (2001, Metrologia 38, 301), viscosity from
// Vogel's equation μ = 2.414e-5 · 10^(247.8 / (T − 140)); 998.2 kg/m³ ·
// 1.00e-3 Pa·s at 20 °C and 971.8 · 3.5e-4 at 80 °C. Pressure is ignored.
// Humidified H₂ / O₂ (PEMFC):
// - Saturation vapor pressure p_sat(T): IAPWS-95 (Wagner & Pruss, 2002,
//   J. Phys. Chem. Ref. Data 31, 387), 0.01~374 °C.
// - Dilute water vapor viscosity μ_H2O(T): IAPWS-2008 (Huber et al., 2009,
//   J. Phys. Chem. Ref. Data 38, 101), 0~900 °C.
// - Mixture density: ideal-gas mixture; mixture viscosity: Wilke (1950,
//   J. Chem. Phys. 18, 517).
const R = 8.314462618;  // J/(mol·K)
const FARADAY = 96485.33212;  // C/mol
const STD_PRESSURE_KPA = 101.325;
const H2O_MOLAR_G = 18.01528;
const H2O_GAMMA = 1.33;
const H2O_TC_K = 647.096;
const H2O_PC_KPA = 22064.0;
export const MACH_INCOMPRESSIBLE_LIMIT = 0.3;

const PEMFC_REACTANTS = {
  humidified_oxygen: {n: 4, yReact: 1.0, label: 'O₂'},
  oxygen: {n: 4, yReact: 1.0, label: 'O₂'},
  humidified_hydrogen: {n: 2, yReact: 1.0, label: 'H₂'},
  hydrogen: {n: 2, yReact: 1.0, label: 'H₂'},
  air: {n: 4, yReact: 0.21, label: 'Air (O₂ 21%)'},
};

export const FLUIDS = {
  air: {name: 'Air (공기)', gas: {molar_g: 28.966, gamma: 1.4, mu0: 1.716e-5, t0: 273.15, sutherland: 110.4}, range: [-50, 500]},
  water: {name: 'Water (물)', liquid: 'water', range: [0, 100]},
  hydrogen: {name: 'Hydrogen (수소)', gas: {molar_g: 2.016, gamma: 1.405, mu0: 8.411e-6, t0: 273.15, sutherland: 97}, range: [-50, 500]},
  oxygen: {name: 'Oxygen (산소)', gas: {molar_g: 31.999, gamma: 1.395, mu0: 1.919e-5, t0: 273.15, sutherland: 139}, range: [-50, 500]},
  humidified_hydrogen: {name: 'Humidified H₂ (가습 수소)', humidified: 'hydrogen', range: [0.01, 200]},
  humidified_oxygen: {name: 'Humidified O₂ (가습 산소)', humidified: 'oxygen', range: [0.01, 200]},
  nitrogen: {name: 'Nitrogen (질소)', gas: {molar_g: 28.013, gamma: 1.4, mu0: 1.663e-5, t0: 273.15, sutherland: 107}, range: [-50, 500]},
  helium: {name: 'Helium (헬륨)', gas: {molar_g: 4.0026, gamma: 1.667, mu0: 1.87e-5, t0: 273.15, sutherland: 79.4}, range: [-50, 500]},
  carbon_dioxide: {name: 'Carbon Dioxide (이산화탄소)', gas: {molar_g: 44.01, gamma: 1.29, mu0: 1.37e-5, t0: 273.15, sutherland: 222}, range: [-50, 500]},
};
export const CUSTOM_FLUID = {key: 'custom', name: '직접 입력'};
export const CONDENSATION_WARNING = '가습기 이슬점이 셀 온도보다 높아 일부 수증기가 응축됩니다. 단상 해석이라 액체 물은 계산하지 않고 셀 온도 포화(상대습도 100 %)로 봅니다.';

/** Saturation vapor pressure of water in kPa (IAPWS-95, Wagner & Pruss 2002). */
export function saturationVaporPressureKpa(temperatureC) {
  if (!Number.isFinite(temperatureC)) return null;
  const kelvin = temperatureC + 273.15;
  if (kelvin < 273.16 || kelvin > H2O_TC_K) return null;
  const tau = 1 - kelvin / H2O_TC_K;
  const poly = -7.85951783 * tau
    + 1.84408259 * tau ** 1.5
    - 11.7866497 * tau ** 3
    + 22.6807411 * tau ** 3.5
    - 15.9618719 * tau ** 4
    + 1.80122502 * tau ** 7.5;
  return H2O_PC_KPA * Math.exp((H2O_TC_K / kelvin) * poly);
}

/** Dilute water vapor dynamic viscosity in Pa·s (IAPWS-2008, Huber et al. 2009). */
export function waterVaporViscosity(temperatureC) {
  if (!Number.isFinite(temperatureC) || temperatureC < 0 || temperatureC > 900) return null;
  const tStar = (temperatureC + 273.15) / H2O_TC_K;
  const denom = 1.67752 + 2.20462 / tStar + 0.6366564 / (tStar ** 2) - 0.241605 / (tStar ** 3);
  return (100 * Math.sqrt(tStar) / denom) * 1e-6;
}

/** Wilke (1950) binary gas mixture dynamic viscosity. */
function wilkeViscosity(x1, mu1, m1, x2, mu2, m2) {
  const phi12 = ((1 + Math.sqrt(mu1 / mu2) * (m2 / m1) ** 0.25) ** 2) / Math.sqrt(8 * (1 + m1 / m2));
  const phi21 = ((1 + Math.sqrt(mu2 / mu1) * (m1 / m2) ** 0.25) ** 2) / Math.sqrt(8 * (1 + m2 / m1));
  return (x1 * mu1) / (x1 + x2 * phi12) + (x2 * mu2) / (x2 + x1 * phi21);
}

export function gasThermalFactor(temperatureC = 20, pressureKpa = STD_PRESSURE_KPA, refTempC = null) {
  if (refTempC !== 0 && refTempC !== 20 && refTempC !== 25) return 1;
  if (!Number.isFinite(temperatureC) || temperatureC <= -273.15 || !(pressureKpa > 0)) return 1;
  return ((temperatureC + 273.15) / (refTempC + 273.15)) * (STD_PRESSURE_KPA / pressureKpa);
}

/** Convert dry-gas / standard-state flow input to actual cell-condition volumetric flow rate. */
export function actualFlowRate(flowValue, vaporFraction, basis = 'dry', temperatureC = 20, pressureKpa = STD_PRESSURE_KPA, refTempC = null) {
  if (!Number.isFinite(flowValue) || flowValue < 0) return NaN;
  const dryCell = flowValue * gasThermalFactor(temperatureC, pressureKpa, refTempC);
  if (basis !== 'dry' || !(vaporFraction > 0)) return dryCell;
  if (vaporFraction >= 1) return NaN;
  return dryCell / (1 - vaporFraction);
}

export function isHumidifiedFluid(key) {
  return Boolean(FLUIDS[key]?.humidified);
}

export function isGasFluid(key) {
  return Boolean(FLUIDS[key]?.gas || FLUIDS[key]?.humidified);
}

export function isPemfcFluid(key) {
  return Boolean(PEMFC_REACTANTS[key]);
}

// Same rule as flow_setup.pemfc_stoichiometry on the server.
export function pemfcStoichiometry({
  fluidKey, actualMlMin, temperatureC = 20, pressureKpa = STD_PRESSURE_KPA,
  vaporFraction = 0, refTempC = null, basis = 'dry', activeAreaCm2 = 1, currentDensityACm2 = 1,
}) {
  const react = PEMFC_REACTANTS[fluidKey];
  if (!react || !(activeAreaCm2 > 0) || !(currentDensityACm2 > 0) || !(pressureKpa > 0) || !(temperatureC > -273.15)) {
    return null;
  }
  const xv = Math.max(0, Math.min(0.999999, Number.isFinite(vaporFraction) ? vaporFraction : 0));
  const currentA = activeAreaCm2 * currentDensityACm2;
  const nStoichMolS = currentA / (react.n * FARADAY * react.yReact);
  const hasRef = refTempC === 0 || refTempC === 20 || refTempC === 25;
  const refK = hasRef ? (refTempC + 273.15) : (temperatureC + 273.15);
  const refPa = hasRef ? (STD_PRESSURE_KPA * 1000) : (pressureKpa * 1000);
  const stoichMlMin = nStoichMolS * (R * refK / refPa) * 60e6;
  const nDryActualMolS = Number.isFinite(actualMlMin) && actualMlMin >= 0
    ? ((actualMlMin * 1e-6 / 60) * (pressureKpa * 1000) / (R * (temperatureC + 273.15))) * (1 - xv)
    : NaN;
  const lambda = Number.isFinite(nDryActualMolS) && nStoichMolS > 0 ? nDryActualMolS / nStoichMolS : null;
  const utilizationPercent = lambda > 0 ? 100 / lambda : null;
  const requiredInputMlMin = (targetLambda) => {
    if (!(targetLambda > 0)) return NaN;
    const div = basis === 'actual' && xv > 0 ? (1 - xv) : 1;
    return (targetLambda * stoichMlMin) / div;
  };
  return {
    lambda,
    utilizationPercent,
    stoichMlMin,
    currentA,
    reactantLabel: react.label,
    dryFraction: 1 - xv,
    requiredInputMlMin,
  };
}

/** Speed of sound in m/s (flow_setup.speed_of_sound uses the same rule). */
export function speedOfSound(key, temperatureC = 20, vaporFraction = 0) {
  const fluid = FLUIDS[key];
  const t = temperatureC ?? 20;
  if (!fluid || !Number.isFinite(t) || t <= -273.15) return null;
  const kelvin = t + 273.15;
  if (fluid.liquid === 'water') {
    if (t < -5 || t > 105) return null;
    return 1402.4 + 5.037 * t - 0.05809 * t ** 2 + 3.342e-4 * t ** 3;
  }
  if (fluid.gas) {
    return Math.sqrt((fluid.gas.gamma * R * kelvin) / (fluid.gas.molar_g / 1000));
  }
  if (fluid.humidified) {
    const base = FLUIDS[fluid.humidified].gas;
    const xv = Math.max(0, Math.min(0.999999, Number.isFinite(vaporFraction) ? vaporFraction : 0));
    const x1 = 1 - xv;
    const molarMix = x1 * base.molar_g + xv * H2O_MOLAR_G;
    const gammaMix = (x1 * base.gamma / (base.gamma - 1) + xv * H2O_GAMMA / (H2O_GAMMA - 1))
      / (x1 / (base.gamma - 1) + xv / (H2O_GAMMA - 1));
    return Math.sqrt((gammaMix * R * kelvin) / (molarMix / 1000));
  }
  return null;
}

/** {rho, mu, nu, basis, warning, vaporFraction, relativeHumidity, condensed} at T (°C), P (kPa), optional T_hum (°C). */
export function fluidProperties(key, temperatureC, pressureKpa, humidifierTempC = temperatureC) {
  const fluid = FLUIDS[key];
  if (!fluid || !Number.isFinite(temperatureC) || temperatureC <= -273.15) return null;
  const kelvin = temperatureC + 273.15;
  const [low, high] = fluid.range;
  const rangeWarning = temperatureC < low || temperatureC > high
    ? `${fluid.name}의 물성식은 ${low}~${high} °C에서 확인된 값입니다. 범위 밖에서는 직접 입력을 권장합니다.` : '';
  if (fluid.humidified) {
    if (!(pressureKpa > 0) || !Number.isFinite(humidifierTempC)) return null;
    const baseGas = FLUIDS[fluid.humidified].gas;
    const pSatCell = saturationVaporPressureKpa(temperatureC);
    const pSatHum = saturationVaporPressureKpa(humidifierTempC);
    const muWater = waterVaporViscosity(temperatureC);
    if (pSatCell === null || pSatHum === null || muWater === null) return null;
    const condensed = humidifierTempC > temperatureC;
    const pVapor = Math.min(pSatHum, pSatCell);
    const vaporFraction = pVapor / pressureKpa;
    if (!(vaporFraction < 1)) {
      return {
        error: '수증기 포화압력이 기준 절대압 이상입니다. 셀 온도나 기준 절대압을 확인하세요.',
        warning: '수증기 포화압력이 기준 절대압 이상입니다. 셀 온도나 기준 절대압을 확인하세요.',
      };
    }
    const dryFraction = 1 - vaporFraction;
    const molarMix = dryFraction * baseGas.molar_g + vaporFraction * H2O_MOLAR_G;
    const rho = pressureKpa * 1000 * (molarMix / 1000) / (R * kelvin);
    const muGas = baseGas.mu0 * (kelvin / baseGas.t0) ** 1.5 * (baseGas.t0 + baseGas.sutherland) / (kelvin + baseGas.sutherland);
    const mu = wilkeViscosity(dryFraction, muGas, baseGas.molar_g, vaporFraction, muWater, H2O_MOLAR_G);
    const relativeHumidity = Math.min(1, pVapor / pSatCell);
    const warnings = [condensed ? CONDENSATION_WARNING : '', rangeWarning].filter(Boolean);
    return {
      rho,
      mu,
      nu: mu / rho,
      speedOfSound: speedOfSound(key, temperatureC, vaporFraction),
      vaporFraction,
      relativeHumidity,
      condensed,
      basis: '이상기체 혼합 밀도 · Wilke 혼합 점도식(IAPWS-95 포화증기압 · IAPWS-2008 수증기 점도)',
      warning: warnings.join(' '),
    };
  }
  if (fluid.gas) {
    if (!(pressureKpa > 0)) return null;
    const {molar_g: molar, mu0, t0, sutherland} = fluid.gas;
    const rho = pressureKpa * 1000 * molar / 1000 / (R * kelvin);
    const mu = mu0 * (kelvin / t0) ** 1.5 * (t0 + sutherland) / (kelvin + sutherland);
    return {
      rho, mu, nu: mu / rho,
      speedOfSound: speedOfSound(key, temperatureC),
      basis: '이상기체 밀도(pM/RT)와 Sutherland 점도식', warning: rangeWarning,
    };
  }
  const t = temperatureC;
  const rho = 999.97495 * (1 - (t - 3.983035) ** 2 * (t + 301.797) / (522528.9 * (t + 69.34881)));
  const mu = 2.414e-5 * 10 ** (247.8 / (kelvin - 140));
  return {
    rho, mu, nu: mu / rho,
    speedOfSound: speedOfSound(key, temperatureC),
    basis: '물 밀도(Tanaka 2001)와 Vogel 점도식 · 압력 영향 무시', warning: rangeWarning,
  };
}
