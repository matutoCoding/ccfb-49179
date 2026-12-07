/**
 * 空气物性与仿真常量（标准机房工况，工程级取值）
 * 参考：ASHRAE TC9.9 / 常用 CFD 工程近似
 */

export { ALARM_THRESHOLD_C, WARNING_THRESHOLD_C } from '../types';

/** 空气密度 kg/m³（20℃, 1atm） */
export const AIR_DENSITY = 1.204;
/** 空气定压比热 J/(kg·K) */
export const AIR_CP = 1005;
/** 体积热容 J/(m³·K) = ρ·cp ≈ 1210 */
export const AIR_VOLUMETRIC_CP = AIR_DENSITY * AIR_CP;
/** 空气运动粘度 m²/s（20℃） */
export const AIR_NU = 1.51e-5;
/** 空气热膨胀系数 1/K（理想气体 ≈ 1/T） */
export const AIR_BETA = 1 / 293.15;
/** 重力加速度 m/s² */
export const GRAVITY = 9.81;
/** 湍流工程涡粘度 m²/s（机柜级网格无法解析湍流，按工程经验给常数涡粘） */
export const EDDY_VISCOSITY = 0.005;
/** 湍流热扩散率 m²/s（湍流 Pr≈0.9） */
export const EDDY_DIFFUSIVITY = 0.0055;

/** 仿真固定时间步长（秒） */
export const SIM_DT = 0.1;
/** 压力投影 Jacobi 迭代次数 */
export const PRESSURE_ITERATIONS = 24;
/** 收敛判定：全场平均温度漂移阈值 ℃/s */
export const CONVERGE_DRIFT = 0.002;

/** 网格胞元标志位 */
export const CellFlag = {
  Fluid: 0,
  Solid: 1,
  /** 地板送风口胞元（冷气流入口，定温定速） */
  Vent: 2,
  /** 机柜进风面 */
  RackInlet: 3,
  /** 机柜出风面 */
  RackOutlet: 4,
  /** 空调回风口（吸风汇） */
  CracReturn: 5,
  /** 空调本体 */
  CracSolid: 6,
} as const;

export const U_SIZE_M = 0.04445;

/**
 * 机柜风量（m³/h）。
 * 能量守恒：P = ρ·cp·Q·ΔT  =>  Q = P / (ρ·cp·ΔT)
 * @param powerKw IT 负载 kW
 * @param deltaT 设计温升 ℃（常见 10~15℃）
 */
export function airflowFromPower(powerKw: number, deltaT: number): number {
  const qM3s = (powerKw * 1000) / (AIR_VOLUMETRIC_CP * Math.max(deltaT, 1));
  return qM3s * 3600;
}

/** 由风量与功率反推排风温升 ℃（能量守恒强制项） */
export function deltaTFromAirflow(powerKw: number, airflowM3h: number): number {
  const qM3s = airflowM3h / 3600;
  if (qM3s <= 0) return 0;
  return (powerKw * 1000) / (AIR_VOLUMETRIC_CP * qM3s);
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function uid(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-4)}`;
}
