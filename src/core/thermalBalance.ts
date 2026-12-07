/**
 * 热平衡纯函数模块：能量守恒强制项与风量分配。
 * GPU 求解器的边界条件和 Node 单元测试共用同一套数学，保证物理一致性。
 */
import type { CracSpec, RackSpec, VentTile } from '../types';
import { AIR_VOLUMETRIC_CP } from './constants';

/** 机柜有效通风面积（m²）：盲板封闭的空置 U 位不参与通风 */
export function effectiveFaceArea(rack: RackSpec): number {
  const gross = rack.width * rack.height;
  const openFraction = rack.fillFraction + (1 - rack.fillFraction) * (1 - rack.blankingFraction);
  return gross * openFraction;
}

/**
 * 机柜排风温升（℃）——能量守恒强制：
 * P(W) = ρ·cp·Q·ΔT  =>  ΔT = P / (ρ·cp·Q)
 * 10kW 机柜、2000m³/h 风量 => ΔT ≈ 14.9℃
 */
export function rackDeltaT(rack: RackSpec): number {
  const q = (rack.airflowM3h ?? 0) / 3600;
  if (q <= 0) return 0;
  return (rack.powerKw * 1000) / (AIR_VOLUMETRIC_CP * q);
}

/** 机柜进风面风速（m/s） */
export function rackFaceSpeed(rack: RackSpec): number {
  const q = (rack.airflowM3h ?? 0) / 3600;
  const area = effectiveFaceArea(rack);
  return area > 0 ? q / area : 0;
}

export interface CracBalance {
  cracId: string;
  /** 实际送风温度（容量饱和时高于设定值） */
  actualSupplyTemp: number;
  /** 实际制冷量 kW */
  coolingKw: number;
  saturated: boolean;
}

/**
 * 单台空调实际送风温度。
 * 需移除的热量 Qcool = ρcp·Q·(Treturn − Tsupply)，受额定制冷量约束：
 * 容量不足时送风温度被迫抬升，机房蓄热升温（在全场求解中表现为温度漂移不收敛）。
 */
export function cracActualSupply(crac: CracSpec, returnTemp: number): CracBalance {
  if (!crac.enabled || crac.airflowM3h <= 0) {
    return {
      cracId: crac.id,
      actualSupplyTemp: crac.supplyTemp,
      coolingKw: 0,
      saturated: false,
    };
  }
  const q = crac.airflowM3h / 3600;
  const maxRemovableKw = (AIR_VOLUMETRIC_CP * q * (returnTemp - crac.supplyTemp)) / 1000;
  if (maxRemovableKw <= crac.coolingCapacityKw) {
    return {
      cracId: crac.id,
      actualSupplyTemp: crac.supplyTemp,
      coolingKw: Math.max(0, maxRemovableKw),
      saturated: false,
    };
  }
  // 饱和：按满容量反推实际送风温度
  const actual = returnTemp - (crac.coolingCapacityKw * 1000) / (AIR_VOLUMETRIC_CP * q);
  return {
    cracId: crac.id,
    actualSupplyTemp: actual,
    coolingKw: crac.coolingCapacityKw,
    saturated: true,
  };
}

/** 多台空调按风量加权的等效送风温度 */
export function blendedSupplyTemp(rows: CracBalance[], cracs: CracSpec[]): number {
  let wSum = 0;
  let tSum = 0;
  for (const row of rows) {
    const crac = cracs.find((c) => c.id === row.cracId);
    if (!crac || !crac.enabled) continue;
    wSum += crac.airflowM3h;
    tSum += row.actualSupplyTemp * crac.airflowM3h;
  }
  return wSum > 0 ? tSum / wSum : (cracs[0]?.supplyTemp ?? 20);
}

export interface VentFlow {
  tile: VentTile;
  /** 该地板分得的风量 m³/s */
  flowM3s: number;
  /** 出风速度 m/s */
  velocity: number;
  share: number;
}

/**
 * 架空地板静压箱送风分配：按开孔面积（开孔率×单板面积）加权分配总空调风量。
 * 开孔率越低的分区，出风速度越低、冷量越少。
 */
export function distributeVentFlow(
  tiles: VentTile[],
  openRatioOf: (zoneId: string) => number,
  totalCracAirflowM3h: number,
): VentFlow[] {
  const totalQ = totalCracAirflowM3h / 3600;
  const weights = tiles.map((t) => openRatioOf(t.zoneId) * t.size * t.size);
  const wSum = weights.reduce((a, b) => a + b, 0);
  if (wSum <= 0) {
    return tiles.map((tile) => ({ tile, flowM3s: 0, velocity: 0, share: 0 }));
  }
  return tiles.map((tile, i) => {
    const share = weights[i] / wSum;
    const flow = totalQ * share;
    const area = tile.size * tile.size * openRatioOf(tile.zoneId);
    return {
      tile,
      flowM3s: flow,
      velocity: area > 0 ? flow / area : 0,
      share,
    };
  });
}

/**
 * 零维整机房热平衡（测试与稳态预估用）：
 * 给定总发热与总送风，求稳态回风温度。
 * T_return = T_supply + P_total / (ρcp·Q_total)
 */
export function steadyReturnTemp(
  totalItKw: number,
  totalAirflowM3h: number,
  supplyTemp: number,
): number {
  const q = totalAirflowM3h / 3600;
  if (q <= 0) return supplyTemp;
  return supplyTemp + (totalItKw * 1000) / (AIR_VOLUMETRIC_CP * q);
}
