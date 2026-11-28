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
const R = 8.314462618;  // J/(mol·K)

export const FLUIDS = {
  air: {name: 'Air (공기)', gas: {molar_g: 28.966, mu0: 1.716e-5, t0: 273.15, sutherland: 110.4}, range: [-50, 500]},
  water: {name: 'Water (물)', liquid: 'water', range: [0, 100]},
  hydrogen: {name: 'Hydrogen (수소)', gas: {molar_g: 2.016, mu0: 8.411e-6, t0: 273.15, sutherland: 97}, range: [-50, 500]},
  oxygen: {name: 'Oxygen (산소)', gas: {molar_g: 31.999, mu0: 1.919e-5, t0: 273.15, sutherland: 139}, range: [-50, 500]},
  nitrogen: {name: 'Nitrogen (질소)', gas: {molar_g: 28.013, mu0: 1.663e-5, t0: 273.15, sutherland: 107}, range: [-50, 500]},
  helium: {name: 'Helium (헬륨)', gas: {molar_g: 4.0026, mu0: 1.87e-5, t0: 273.15, sutherland: 79.4}, range: [-50, 500]},
  carbon_dioxide: {name: 'Carbon Dioxide (이산화탄소)', gas: {molar_g: 44.01, mu0: 1.37e-5, t0: 273.15, sutherland: 222}, range: [-50, 500]},
};
export const CUSTOM_FLUID = {key: 'custom', name: '직접 입력'};

/** {rho, mu, basis, warning} at temperature (°C) and absolute pressure (kPa), or null. */
export function fluidProperties(key, temperatureC, pressureKpa) {
  const fluid = FLUIDS[key];
  if (!fluid || !Number.isFinite(temperatureC) || temperatureC <= -273.15) return null;
  const kelvin = temperatureC + 273.15;
  const [low, high] = fluid.range;
  const warning = temperatureC < low || temperatureC > high
    ? `${fluid.name}의 물성식은 ${low}~${high} °C에서 확인된 값입니다. 범위 밖에서는 직접 입력을 권장합니다.` : '';
  if (fluid.gas) {
    if (!(pressureKpa > 0)) return null;
    const {molar_g: molar, mu0, t0, sutherland} = fluid.gas;
    return {
      rho: pressureKpa * 1000 * molar / 1000 / (R * kelvin),
      mu: mu0 * (kelvin / t0) ** 1.5 * (t0 + sutherland) / (kelvin + sutherland),
      basis: '이상기체 밀도(pM/RT)와 Sutherland 점도식', warning,
    };
  }
  const t = temperatureC;
  return {
    rho: 999.97495 * (1 - (t - 3.983035) ** 2 * (t + 301.797) / (522528.9 * (t + 69.34881))),
    mu: 2.414e-5 * 10 ** (247.8 / (kelvin - 140)),
    basis: '물 밀도(Tanaka 2001)와 Vogel 점도식 · 압력 영향 무시', warning,
  };
}
