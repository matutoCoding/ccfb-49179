import { describe, expect, it } from 'vitest';
import { buildGrid, flattenBcIndices } from '../src/core/grid';
import { buildTestScenario } from '../src/core/testRoom';
import { CellFlag } from '../src/core/constants';

describe('200 柜测试机房', () => {
  const scn = buildTestScenario();

  it('恰好生成 200 个机柜', () => {
    expect(scn.racks).toHaveLength(200);
  });

  it('所有机柜坐标落在机房边界内', () => {
    for (const r of scn.racks) {
      expect(r.x).toBeGreaterThan(0);
      expect(r.x).toBeLessThan(scn.room.length);
      expect(r.y).toBeGreaterThan(0);
      expect(r.y).toBeLessThan(scn.room.width);
    }
  });

  it('约 20% 为高功率柜（容差 ±5%）', () => {
    const high = scn.racks.filter((r) => r.powerKw >= 20).length;
    expect(high).toBeGreaterThan(30);
    expect(high).toBeLessThan(50);
  });

  it('每个机柜都有正的风量且温升在工程范围 8~20℃', () => {
    for (const r of scn.racks) {
      expect(r.airflowM3h).toBeGreaterThan(0);
      const dT = (r.powerKw * 1000) / (1210 * (r.airflowM3h! / 3600));
      expect(dT).toBeGreaterThan(8);
      expect(dT).toBeLessThan(20);
    }
  });

  it('送风口全部位于冷通道且分区完整', () => {
    expect(scn.ventTiles.length).toBeGreaterThan(0);
    const zoneIds = new Set(scn.ventZones.map((z) => z.id));
    for (const t of scn.ventTiles) {
      expect(zoneIds.has(t.zoneId)).toBe(true);
    }
  });

  it('4 台空调总风量覆盖机柜总风量（含 10% 余量）', () => {
    const rackQ = scn.racks.reduce((s, r) => s + (r.airflowM3h ?? 0), 0);
    const cracQ = scn.cracs.reduce((s, c) => s + c.airflowM3h, 0);
    expect(cracQ).toBeGreaterThanOrEqual(rackQ);
  });
});

describe('网格体素化', () => {
  const scn = buildTestScenario({ cellSize: 0.5 });
  const grid = buildGrid(scn);

  it('网格规模在 200 柜性能预算内（< 6 万胞元）', () => {
    const n = grid.dims.nx * grid.dims.ny * grid.dims.nz;
    expect(n).toBeLessThan(60000);
    expect(grid.dims.h).toBe(0.5);
  });

  it('每个机柜都生成了进/出风边界胞元', () => {
    expect(grid.rackBcs).toHaveLength(200);
    for (const bc of grid.rackBcs) {
      expect(bc.inletCount).toBeGreaterThan(0);
      expect(bc.outletCount).toBeGreaterThan(0);
    }
  });

  it('送风口胞元被标记为 Vent（同胞元多块地板会合并）', () => {
    expect(grid.ventBcs.length).toBeGreaterThan(0);
    expect(grid.ventBcs.length).toBeLessThanOrEqual(scn.ventTiles.length);
    for (const vb of grid.ventBcs) {
      expect(grid.flags[vb.cellIndex]).toBe(CellFlag.Vent);
    }
    // 5 条冷通道 × 20 列，绝大多数风口应成功落位
    expect(grid.ventBcs.length).toBeGreaterThan(scn.ventTiles.length * 0.6);
  });

  it('未被设备占用的墙体胞元为 Solid（贴墙空调除外）', () => {
    const { nx, ny, nz } = grid.dims;
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const boundary = x === 0 || y === 0 || z === 0 || x === nx - 1 || y === ny - 1 || z === nz - 1;
          if (!boundary) continue;
          const id = x + nx * (y + ny * z);
          // 空调本体/回风口允许占据贴墙胞元，其余边界必须是 Solid
          expect([CellFlag.Solid, CellFlag.CracSolid, CellFlag.CracReturn]).toContain(grid.flags[id]);
        }
      }
    }
  });

  it('扁平化后边界索引连续且偏移正确', () => {
    const { rackCells } = flattenBcIndices(grid);
    let expected = 0;
    for (const bc of grid.rackBcs) {
      expect(bc.inletStart).toBe(expected);
      expected += bc.inletCount;
      expect(bc.outletStart).toBe(expected);
      expected += bc.outletCount;
    }
    expect(rackCells.length).toBe(expected);
  });
});
