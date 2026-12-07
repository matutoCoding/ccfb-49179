import { describe, expect, it } from 'vitest';
import { CpuFluidSolver } from '../src/gpu/cpuSolver';
import { buildTestScenario } from '../src/core/testRoom';
import { analyzeScenario } from '../src/core/analysis';
import { airflowFromPower } from '../src/core/constants';

/** 小网格机房用于 CPU 求解器冒烟测试（8 柜、0.5m 胞元） */
function smallScenario() {
  return buildTestScenario({ cols: 4, rows: 2, cellSize: 0.5 });
}

describe('CPU 求解器物理冒烟', () => {
  it('连续步进不发散，温度保持在物理合理区间', () => {
    const scn = smallScenario();
    const solver = new CpuFluidSolver(scn);
    for (let i = 0; i < 20; i++) solver.step();
    const snap = solver.snapshot(true);
    for (const t of snap.temps) {
      expect(t).toBeGreaterThan(10);
      expect(t).toBeLessThan(80);
      expect(Number.isFinite(t)).toBe(true);
    }
    solver.destroy();
  });

  it('机柜出风温度 ≈ 进风温度 + 能量守恒温升（边界强制）', () => {
    const scn = smallScenario();
    const solver = new CpuFluidSolver(scn);
    for (let i = 0; i < 10; i++) solver.step();
    const { inlet, exhaust } = solver.getRackAverages();
    for (let r = 0; r < scn.racks.length; r++) {
      const rack = scn.racks[r];
      const q = (rack.airflowM3h ?? 0) / 3600;
      const expectD = (rack.powerKw * 1000) / (1210 * q);
      // 出风均值由边界条件逐帧写入，允许 1.5℃ 混合容差
      expect(exhaust[r]).toBeGreaterThan(inlet[r] + expectD - 1.5);
    }
    solver.destroy();
  });

  it('热分析输出每柜 42 个 U 位温度且超温判定一致', () => {
    const scn = smallScenario();
    const solver = new CpuFluidSolver(scn);
    for (let i = 0; i < 8; i++) solver.step();
    const result = analyzeScenario(scn, solver.snapshot(true));
    expect(result.rackThermals).toHaveLength(scn.racks.length);
    for (const rt of result.rackThermals) {
      expect(rt.uThermals).toHaveLength(42);
      const alarmByU = rt.uThermals.filter((u) => u.alarm).length;
      expect(rt.alarmCount).toBe(alarmByU);
    }
    solver.destroy();
  });

  it('功率加倍后平均进风温度显著上升（核心物理响应）', () => {
    const base = smallScenario();
    const doubled = structuredClone(base);
    for (const r of doubled.racks) {
      r.powerKw = r.powerKw * 2;
      r.airflowM3h = Math.round(airflowFromPower(r.powerKw, r.targetDeltaT));
    }
    const s1 = new CpuFluidSolver(base);
    const s2 = new CpuFluidSolver(doubled);
    for (let i = 0; i < 15; i++) {
      s1.step();
      s2.step();
    }
    const r1 = analyzeScenario(base, s1.snapshot(true));
    const r2 = analyzeScenario(doubled, s2.snapshot(true));
    const mean1 = avg(r1.rackThermals.map((r) => r.avgInletTemp));
    const mean2 = avg(r2.rackThermals.map((r) => r.avgInletTemp));
    expect(mean2).toBeGreaterThan(mean1);
    s1.destroy();
    s2.destroy();
  });
});

function avg(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}
