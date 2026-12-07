/**
 * 网格构建：把机房几何（机柜/空调/风口/墙体）体素化为均匀笛卡尔网格，
 * 输出供 WebGPU 求解器使用的胞元标志场与边界条件表。
 */
import type { RackSpec, RoomSpec, Scenario, VentTile } from '../types';
import { CellFlag, clamp } from './constants';

export interface GridDims {
  nx: number;
  ny: number;
  nz: number;
  /** 胞元边长（米） */
  h: number;
}

/** 机柜边界条件（GPU 缓冲条目，对齐 std430） */
export interface RackBc {
  /** 进风面胞元索引起始/数量 */
  inletStart: number;
  inletCount: number;
  /** 出风面胞元索引起始/数量 */
  outletStart: number;
  outletCount: number;
  /** 功率 W */
  powerW: number;
  /** 风量 m³/s */
  airflowM3s: number;
  rackIndex: number;
}

export interface VentBc {
  cellIndex: number;
  /** 开孔率 0~1 */
  openRatio: number;
  tileIndex: number;
}

export interface CracBc {
  returnStart: number;
  returnCount: number;
  airflowM3s: number;
  supplyTemp: number;
  capacityW: number;
  enabled: number;
  cracIndex: number;
}

export interface SimGrid {
  dims: GridDims;
  /** 长度 nx*ny*nz */
  flags: Uint8Array;
  /** 每个胞元对应的机柜序号（-1=无），用于 U 位温度回读 */
  cellRack: Int16Array;
  /** 胞元所在 U 位（-1=无），按机柜局部高度计算 */
  cellU: Int16Array;
  rackBcs: RackBc[];
  ventBcs: VentBc[];
  cracBcs: CracBc[];
  /** 机柜进风面胞元索引（用于回读温度） */
  rackInletCells: number[][];
  /** 按 U 位分层的进风胞元索引 */
  rackUCells: number[][][];
  room: RoomSpec;
}

const idx = (d: GridDims, x: number, y: number, z: number) =>
  x + d.nx * (y + d.ny * z);

export function worldToCell(d: GridDims, wx: number, wy: number, wz: number) {
  return {
    x: clamp(Math.floor(wx / d.h), 0, d.nx - 1),
    y: clamp(Math.floor(wy / d.h), 0, d.ny - 1),
    z: clamp(Math.floor(wz / d.h), 0, d.nz - 1),
  };
}

/** 机柜局部坐标：进风面法线方向（机柜朝该方向吸气） */
export function rackFacing(rack: RackSpec): { dx: number; dy: number } {
  switch (rack.orientation) {
    case 0: return { dx: 0, dy: -1 };
    case 1: return { dx: 1, dy: 0 };
    case 2: return { dx: 0, dy: 1 };
    case 3: return { dx: -1, dy: 0 };
  }
}

export function buildGrid(scenario: Scenario): SimGrid {
  const { room, racks, cracs, ventTiles, ventZones } = scenario;
  const h = room.cellSize;
  const dims: GridDims = {
    nx: Math.max(8, Math.round(room.length / h)),
    ny: Math.max(8, Math.round(room.width / h)),
    nz: Math.max(6, Math.round(room.height / h)),
    h,
  };
  const n = dims.nx * dims.ny * dims.nz;
  const flags = new Uint8Array(n).fill(CellFlag.Fluid);
  const cellRack = new Int16Array(n).fill(-1);
  const cellU = new Int16Array(n).fill(-1);

  // 墙体：六个边界面的胞元标 Solid（无滑移壁面）
  for (let z = 0; z < dims.nz; z++) {
    for (let y = 0; y < dims.ny; y++) {
      for (let x = 0; x < dims.nx; x++) {
        if (x === 0 || y === 0 || z === 0 || x === dims.nx - 1 || y === dims.ny - 1 || z === dims.nz - 1) {
          flags[idx(dims, x, y, z)] = CellFlag.Solid;
        }
      }
    }
  }

  const rackBcs: RackBc[] = [];
  const rackInletCells: number[][] = [];
  const rackUCells: number[][][] = [];

  racks.forEach((rack, ri) => {
    const x0 = Math.max(1, Math.floor((rack.x - rack.width / 2) / h));
    const x1 = Math.min(dims.nx - 2, Math.ceil((rack.x + rack.width / 2) / h) - 1);
    const y0 = Math.max(1, Math.floor((rack.y - rack.depth / 2) / h));
    const y1 = Math.min(dims.ny - 2, Math.ceil((rack.y + rack.depth / 2) / h) - 1);
    const z0 = Math.max(1, Math.floor(0 / h));
    const z1 = Math.min(dims.nz - 2, Math.ceil(rack.height / h) - 1);

    // 机柜本体 → Solid
    for (let z = z0; z <= z1; z++) {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          flags[idx(dims, x, y, z)] = CellFlag.Solid;
          cellRack[idx(dims, x, y, z)] = ri;
        }
      }
    }

    const face = rackFacing(rack);
    const inlets: number[] = [];
    const outlets: number[] = [];
    const uCells: number[][] = Array.from({ length: rack.uHeight }, () => []);

    // 只遍历 footprint 的两个表面层（沿朝向/背朝向各一层），
    // 不能遍历整个本体深度，否则会把对侧通道的胞元误标为边界。
    // 进风面表层 = 朝向侧的第一个本体胞元（face=-Y 取 y0，face=+Y 取 y1）；
    // 出风面表层 = 背朝向侧的最后一个本体胞元。
    const inletFaceX = face.dx !== 0
      ? clamp(face.dx > 0 ? x1 : x0, 1, dims.nx - 2)
      : x0;
    const inletFaceY = face.dy !== 0
      ? clamp(face.dy > 0 ? y1 : y0, 1, dims.ny - 2)
      : y0;
    const outletFaceX = face.dx !== 0
      ? clamp(face.dx > 0 ? x0 : x1, 1, dims.nx - 2)
      : x0;
    const outletFaceY = face.dy !== 0
      ? clamp(face.dy > 0 ? y0 : y1, 1, dims.ny - 2)
      : y0;

    for (let z = z0; z <= z1; z++) {
      // U 位编号从底部 1 开始
      const wz = (z + 0.5) * h;
      const u = clamp(Math.ceil(wz / (rack.height / rack.uHeight)), 1, rack.uHeight);
      for (let y = inletFaceY; y <= (face.dy !== 0 ? inletFaceY : y1); y++) {
        for (let x = inletFaceX; x <= (face.dx !== 0 ? inletFaceX : x1); x++) {
          // 进风面：朝向侧表层的外侧胞元
          const ix = clamp(x + face.dx, 1, dims.nx - 2);
          const iy = clamp(y + face.dy, 1, dims.ny - 2);
          const inletCi = idx(dims, ix, iy, z);
          if (flags[inletCi] === CellFlag.Fluid) {
            flags[inletCi] = CellFlag.RackInlet;
            cellRack[inletCi] = ri;
            cellU[inletCi] = u - 1;
            inlets.push(inletCi);
            uCells[u - 1].push(inletCi);
          }
          // 出风面：背朝向侧表层的外侧胞元
          const ox = clamp(outletFaceX - face.dx, 1, dims.nx - 2);
          const oy = clamp(outletFaceY - face.dy, 1, dims.ny - 2);
          const outletCi = idx(dims, ox, oy, z);
          if (flags[outletCi] === CellFlag.Fluid) {
            flags[outletCi] = CellFlag.RackOutlet;
            cellRack[outletCi] = ri;
            cellU[outletCi] = u - 1;
            outlets.push(outletCi);
          }
        }
      }
    }

    rackInletCells.push(inlets);
    rackUCells.push(uCells);
    rackBcs.push({
      inletStart: 0, // 上传 GPU 前再打包填充
      inletCount: inlets.length,
      outletStart: 0,
      outletCount: outlets.length,
      powerW: rack.powerKw * 1000,
      airflowM3s: (rack.airflowM3h ?? 0) / 3600,
      rackIndex: ri,
    });
    // 暂存进出风口索引到 bc 上（构建完扁平化后清掉）
    (rackBcs[ri] as RackBc & { _inlets?: number[]; _outlets?: number[] })._inlets = inlets;
    (rackBcs[ri] as RackBc & { _inlets?: number[]; _outlets?: number[] })._outlets = outlets;
  });

  // 地板送风口（架空地板顶面，z=1 层）
  const zoneMap = new Map(ventZones.map((z) => [z.id, z.openRatio]));
  const ventBcs: VentBc[] = [];
  ventTiles.forEach((tile: VentTile, ti) => {
    const c = worldToCell(dims, tile.x, tile.y, h * 1.5);
    const ci = idx(dims, c.x, c.y, 1);
    if (flags[ci] === CellFlag.Fluid || flags[ci] === CellFlag.RackInlet) {
      flags[ci] = CellFlag.Vent;
      ventBcs.push({
        cellIndex: ci,
        openRatio: zoneMap.get(tile.zoneId) ?? 0.25,
        tileIndex: ti,
      });
    }
  });

  // 空调：本体 Solid，顶部/正面回风标 CracReturn
  const cracBcs: CracBc[] = [];
  cracs.forEach((crac, ci2) => {
    const x0 = Math.max(1, Math.floor((crac.x - crac.width / 2) / h));
    const x1 = Math.min(dims.nx - 2, Math.ceil((crac.x + crac.width / 2) / h) - 1);
    const y0 = Math.max(1, Math.floor((crac.y - crac.depth / 2) / h));
    const y1 = Math.min(dims.ny - 2, Math.ceil((crac.y + crac.depth / 2) / h) - 1);
    const z1 = Math.min(dims.nz - 2, Math.ceil(crac.height / h) - 1);
    const returns: number[] = [];
    for (let z = 0; z <= z1; z++) {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          flags[idx(dims, x, y, z)] = CellFlag.CracSolid;
        }
      }
    }
    // 回风口：空调顶部一层
    const zr = Math.min(z1 + 1, dims.nz - 2);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const rci = idx(dims, x, y, zr);
        if (flags[rci] === CellFlag.Fluid) {
          flags[rci] = CellFlag.CracReturn;
          returns.push(rci);
        }
      }
    }
    cracBcs.push({
      returnStart: 0,
      returnCount: returns.length,
      airflowM3s: crac.airflowM3h / 3600,
      supplyTemp: crac.supplyTemp,
      capacityW: crac.coolingCapacityKw * 1000,
      enabled: crac.enabled ? 1 : 0,
      cracIndex: ci2,
    });
    (cracBcs[ci2] as CracBc & { _returns?: number[] })._returns = returns;
  });

  return {
    dims,
    flags,
    cellRack,
    cellU,
    rackBcs,
    ventBcs,
    cracBcs,
    rackInletCells,
    rackUCells,
    room,
  };
}

/** 把分散的边界胞元索引扁平化为连续 GPU 数组，回填 start 偏移 */
export function flattenBcIndices(grid: SimGrid): {
  rackCells: Int32Array;
  cracCells: Int32Array;
} {
  const rackList: number[] = [];
  for (const bc of grid.rackBcs) {
    const ext = bc as RackBc & { _inlets?: number[]; _outlets?: number[] };
    bc.inletStart = rackList.length;
    rackList.push(...(ext._inlets ?? []));
    bc.outletStart = rackList.length;
    rackList.push(...(ext._outlets ?? []));
    delete ext._inlets;
    delete ext._outlets;
  }
  const cracList: number[] = [];
  for (const bc of grid.cracBcs) {
    const ext = bc as CracBc & { _returns?: number[] };
    bc.returnStart = cracList.length;
    cracList.push(...(ext._returns ?? []));
    delete ext._returns;
  }
  return {
    rackCells: Int32Array.from(rackList),
    cracCells: Int32Array.from(cracList),
  };
}
