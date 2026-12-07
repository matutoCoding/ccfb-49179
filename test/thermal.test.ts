import { describe, expect, it } from 'vitest';
import {
  AIR_VOLUMETRIC_CP,
  airflowFromPower,
  deltaTFromAirflow,
} from '../src/core/constants';
import {
  cracActualSupply,
  distributeVentFlow,
  effectiveFaceArea,
  rackDeltaT,
  rackFaceSpeed,
  steadyReturnTemp,
} from '../src/core/thermalBalance';
import type { CracSpec, RackSpec, VentTile } from '../src/types';

function rack(over: Partial<RackSpec> = {}): RackSpec {
  return {
    id: 'r1', name: 'R1', x: 1, y: 1, width: 0.6, depth: 1.2, height: 2.2,
    uHeight: 42, powerKw: 10, airflowM3h: 2000, targetDeltaT: 12,
    orientation: 0, blankingFraction: 0.5, fillFraction: 0.8,
    ...over,
  };
}

function crac(over: Partial<CracSpec> = {}): CracSpec {
  return {
    id: 'c1', name: 'CRAC1', x: 1, y: 1, width: 1.2, depth: 1.8, height: 2.4,
    enabled: true, coolingCapacityKw: 100, airflowM3h: 20000, supplyTemp: 18,
    ...over,
  };
}

describe('能量守恒：机柜温升', () => {
  it('10kW 机柜 2000m³/h 风量的温升约 14.9℃', () => {
    const r = rack({ powerKw: 10, airflowM3h: 2000 });
    const dT = rackDeltaT(r);
    // 手算：Q=2000/3600=0.556 m³/s；ΔT=10000/(1210*0.556)=14.88
    expect(dT).toBeCloseTo(14.88, 1);
  });

  it('功率加倍、风量不变则温升加倍', () => {
    const base = rackDeltaT(rack({ powerKw: 10 }));
    const dbl = rackDeltaT(rack({ powerKw: 20 }));
    expect(dbl).toBeCloseTo(base * 2, 5);
  });

  it('风量与功率互为反推，误差 < 1%', () => {
    for (const p of [5, 10, 25, 40]) {
      for (const target of [10, 12, 15]) {
        const q = airflowFromPower(p, target);
        const back = deltaTFromAirflow(p, q);
        expect(back).toBeCloseTo(target, 6);
      }
    }
  });

  it('物理量纲检查：P = ρcp·Q·ΔT 闭环', () => {
    const r = rack({ powerKw: 25, airflowM3h: 5000 });
    const q = 5000 / 3600;
    const pBack = AIR_VOLUMETRIC_CP * q * rackDeltaT(r);
    expect(pBack).toBeCloseTo(25000, 4);
  });
});

describe('盲板与迎面风速', () => {
  it('盲板覆盖率越高，有效通风面积越小、迎面风速越高', () => {
    const loose = rack({ blankingFraction: 0.2 });
    const tight = rack({ blankingFraction: 0.95 });
    expect(effectiveFaceArea(tight)).toBeLessThan(effectiveFaceArea(loose));
    expect(rackFaceSpeed(tight)).toBeGreaterThan(rackFaceSpeed(loose));
  });

  it('满配且全盲板时有效面积等于上架设备投影面积', () => {
    const r = rack({ fillFraction: 1, blankingFraction: 1 });
    expect(effectiveFaceArea(r)).toBeCloseTo(0.6 * 2.2, 6);
  });
});

describe('空调容量饱和', () => {
  it('热负荷低于容量时按设定温度送风', () => {
    const bal = cracActualSupply(crac(), 28);
    expect(bal.saturated).toBe(false);
    expect(bal.actualSupplyTemp).toBeCloseTo(18, 6);
  });

  it('容量不足时送风温度被迫抬升且制冷量封顶', () => {
    const small = crac({ coolingCapacityKw: 20, airflowM3h: 10000, supplyTemp: 18 });
    const bal = cracActualSupply(small, 35);
    expect(bal.saturated).toBe(true);
    expect(bal.coolingKw).toBeCloseTo(20, 4);
    expect(bal.actualSupplyTemp).toBeGreaterThan(18);
    // 能量守恒复核：ρcp·Q·(Tr−Ts) = 容量
    const q = 10000 / 3600;
    expect(AIR_VOLUMETRIC_CP * q * (35 - bal.actualSupplyTemp)).toBeCloseTo(20000, 3);
  });

  it('停用空调不提供制冷', () => {
    const bal = cracActualSupply(crac({ enabled: false }), 30);
    expect(bal.coolingKw).toBe(0);
    expect(bal.saturated).toBe(false);
  });
});

describe('地板风口风量分配', () => {
  const tiles: VentTile[] = [
    { id: 't1', x: 0, y: 0, size: 0.6, zoneId: 'z1' },
    { id: 't2', x: 1, y: 0, size: 0.6, zoneId: 'z1' },
    { id: 't3', x: 2, y: 0, size: 0.6, zoneId: 'z2' },
  ];
  const ratios: Record<string, number> = { z1: 0.5, z2: 0.25 };

  it('按开孔面积加权，各风口风量之和等于总风量', () => {
    const flows = distributeVentFlow(tiles, (z) => ratios[z], 3600);
    const total = flows.reduce((s, f) => s + f.flowM3s, 0);
    expect(total).toBeCloseTo(1, 5);
    // z1 单块权重是 z2 的 2 倍
    expect(flows[0].flowM3s).toBeCloseTo(flows[2].flowM3s * 2, 5);
  });

  it('开孔率低的风口分得的风量少（按开孔面积加权）', () => {
    const flows = distributeVentFlow(tiles, (z) => ratios[z], 3600);
    // 同尺寸地板：流量与开孔率成正比；速度 v=Q/(S·r) 在纯静压箱模型下各板相同，
    // 真正的差异体现在流量分配上
    expect(flows[2].flowM3s).toBeLessThan(flows[0].flowM3s);
    expect(flows[0].flowM3s).toBeCloseTo(flows[2].flowM3s * 2, 5);
  });

  it('封闭某分区（开孔率趋近 0）时分得风量趋近 0', () => {
    const closed: Record<string, number> = { z1: 0.5, z2: 0.01 };
    const flows = distributeVentFlow(tiles, (z) => closed[z], 3600);
    expect(flows[2].flowM3s).toBeLessThan(flows[0].flowM3s * 0.05);
  });
});

describe('整机房零维热平衡', () => {
  it('200 柜 × 12kW、按 12℃ 温升配风的回风温升约 12℃', () => {
    const totalKw = 200 * 12;
    // 每柜风量由 ΔT=12℃ 反算：Q = P/(ρcp·ΔT)
    const perRackQ = (12 * 1000) / (AIR_VOLUMETRIC_CP * 12) * 3600;
    const totalQ = 200 * perRackQ;
    const tr = steadyReturnTemp(totalKw, totalQ, 18);
    expect(tr - 18).toBeCloseTo(12, 4);
    expect(tr).toBeGreaterThan(29);
    expect(tr).toBeLessThan(31);
  });

  it('风量减半则回风温升翻倍（空调开最低也救不了风量不足）', () => {
    const base = steadyReturnTemp(2400, 144000, 18) - 18;
    const half = steadyReturnTemp(2400, 72000, 18) - 18;
    expect(half).toBeCloseTo(base * 2, 5);
  });

  it('功率加倍后回风温升加倍（用户核心关注点）', () => {
    const base = steadyReturnTemp(2400, 144000, 18) - 18;
    const dbl = steadyReturnTemp(4800, 144000, 18) - 18;
    expect(dbl).toBeCloseTo(base * 2, 5);
  });
});
