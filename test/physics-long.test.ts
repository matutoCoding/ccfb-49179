import { describe, expect, it } from 'vitest';
import { CpuFluidSolver } from '../src/gpu/cpuSolver';
import { buildTestScenario } from '../src/core/testRoom';
import { analyzeScenario } from '../src/core/analysis';

describe('物理长时演化（能量平衡与温升）', () => {
  it('60 步后温度场升温、空调制冷量非零且数量级合理', () => {
    const scn = buildTestScenario({ cellSize: 0.6 });
    const solver = new CpuFluidSolver(scn);
    for (let i = 0; i < 60; i++) solver.step();
    const snap = solver.snapshot(true);
    const result = analyzeScenario(scn, snap);

    let mx = -999;
    let sum = 0;
    for (const v of snap.temps) {
      mx = Math.max(mx, v);
      sum += v;
    }
    const mean = sum / snap.temps.length;
    // 全场应明显高于初始送风温度 18℃（IT 持续发热）
    expect(mx).toBeGreaterThan(20);
    expect(mean).toBeGreaterThan(18.2);

    const e = result.energy;
    // 回风温度应高于送风，从而产生正制冷量
    expect(e.cracRows[0].returnTemp).toBeGreaterThan(scn.room.supplyTemp);
    expect(e.totalCoolingKw).toBeGreaterThan(100);
    // 制冷量与 IT 发热量同数量级（供配平衡的机房不会差一个数量级）
    expect(e.totalCoolingKw).toBeLessThan(e.totalItLoadKw * 3);
    solver.destroy();
  });

  it('机柜排风温度稳定满足能量守恒 ΔT = P/(ρcp·Q)', () => {
    const scn = buildTestScenario({ cols: 4, rows: 2, cellSize: 0.5 });
    const solver = new CpuFluidSolver(scn);
    for (let i = 0; i < 40; i++) solver.step();
    const { inlet, exhaust } = solver.getRackAverages();
    for (let r = 0; r < scn.racks.length; r++) {
      const rack = scn.racks[r];
      const q = (rack.airflowM3h ?? 0) / 3600;
      const expectD = (rack.powerKw * 1000) / (1210 * q);
      // 排风 = 进风 + 强制温升（容差 2℃，含混合）
      expect(exhaust[r] - inlet[r]).toBeGreaterThan(expectD - 2);
      expect(exhaust[r]).toBeGreaterThan(inlet[r]);
    }
    solver.destroy();
  });
});
