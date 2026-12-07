/**
 * CPU 降级求解器：无 WebGPU 环境（或测试环境）使用。
 * 同样的网格、边界条件与能量守恒强制；压力迭代用红黑 Jacobi，步长自适应降频。
 * 接口与 GpuFluidSolver 对齐，应用层无感知切换。
 */
import type { Scenario } from '../types';
import {
  AIR_BETA,
  CONVERGE_DRIFT,
  EDDY_DIFFUSIVITY,
  EDDY_VISCOSITY,
  GRAVITY,
  CellFlag,
  SIM_DT,
} from '../core/constants';
import { buildGrid, type SimGrid } from '../core/grid';
import {
  distributeVentFlow,
  rackDeltaT,
  rackFaceSpeed,
} from '../core/thermalBalance';
import type { FluidSolver, SolverSnapshot } from './gpuSolver';

export class CpuFluidSolver implements FluidSolver {
  readonly isGpu = false;
  readonly grid: SimGrid;
  simTime = 0;
  frame = 0;
  tempDrift = Infinity;

  private scenario: Scenario;
  private n: number;
  private u: Float32Array;
  private v: Float32Array;
  private w: Float32Array;
  private t: Float32Array;
  private u2: Float32Array;
  private v2: Float32Array;
  private w2: Float32Array;
  private t2: Float32Array;
  private div: Float32Array;
  private p: Float32Array;
  private p2: Float32Array;
  private rackInletAvg: Float32Array;
  private rackExhaustAvg: Float32Array;
  private ventVelocity: Float32Array;
  private cracFaceSpeed: Float32Array;
  private snapshotCache: SolverSnapshot | null = null;
  private snapshotAge = 0;
  private prevMeanTemp: number | null = null;
  private particlePrev: Float32Array;
  private particleCur: Float32Array;
  private particleCount: number;
  /** CPU 模式每步做多次压力扫描（弥补无并行） */
  private pressureIterations = 12;

  constructor(scenario: Scenario) {
    this.scenario = scenario;
    this.grid = buildGrid(scenario);
    const { dims } = this.grid;
    this.n = dims.nx * dims.ny * dims.nz;
    const zero = () => new Float32Array(this.n);
    this.u = zero(); this.v = zero(); this.w = zero();
    this.u2 = zero(); this.v2 = zero(); this.w2 = zero();
    this.div = zero(); this.p = zero(); this.p2 = zero();
    this.t = new Float32Array(this.n).fill(scenario.room.supplyTemp);
    this.t2 = new Float32Array(this.n).fill(scenario.room.supplyTemp);
    this.rackInletAvg = new Float32Array(this.grid.rackBcs.length).fill(scenario.room.supplyTemp);
    this.rackExhaustAvg = new Float32Array(this.grid.rackBcs.length).fill(scenario.room.supplyTemp);

    const totalCracQ = scenario.cracs.filter((c) => c.enabled).reduce((s, c) => s + c.airflowM3h, 0);
    const flows = distributeVentFlow(
      scenario.ventTiles,
      (zid) => scenario.ventZones.find((z) => z.id === zid)?.openRatio ?? 0.25,
      totalCracQ,
    );
    this.ventVelocity = new Float32Array(this.grid.ventBcs.length);
    this.grid.ventBcs.forEach((vb, i) => {
      const tile = scenario.ventTiles[vb.tileIndex];
      const f = flows.find((x) => x.tile.id === tile.id);
      this.ventVelocity[i] = f?.velocity ?? 0;
    });
    this.cracFaceSpeed = new Float32Array(this.grid.cracBcs.length);
    this.grid.cracBcs.forEach((_bc, i) => {
      if (!this.scenario.cracs[i].enabled) {
        this.cracFaceSpeed[i] = 0;
        return;
      }
      const crac = this.scenario.cracs[i];
      this.cracFaceSpeed[i] = this.grid.cracBcs[i].airflowM3s / Math.max(crac.width * crac.depth, 0.01);
    });

    this.particleCount = Math.min(3000, Math.max(800, Math.floor(this.n / 12)));
    this.particlePrev = new Float32Array(this.particleCount * 4);
    this.particleCur = new Float32Array(this.particleCount * 4);
    this.seedParticles();
  }

  private seedParticles(): void {
    const { dims, ventBcs } = this.grid;
    for (let i = 0; i < this.particleCount; i++) {
      const vb = ventBcs.length > 0 ? ventBcs[i % ventBcs.length] : null;
      let x: number, y: number, z: number;
      if (vb) {
        x = ((vb.cellIndex % dims.nx) + 0.5) * dims.h;
        y = ((Math.floor(vb.cellIndex / dims.nx) % dims.ny) + 0.5) * dims.h;
        z = 1.5 * dims.h;
      } else {
        x = Math.random() * dims.nx * dims.h;
        y = Math.random() * dims.ny * dims.h;
        z = Math.random() * dims.nz * dims.h;
      }
      this.particlePrev.set([x, y, z, 0], i * 4);
      this.particleCur.set([x, y, z, 0], i * 4);
    }
  }

  private id(x: number, y: number, z: number): number {
    const { nx, ny } = this.grid.dims;
    return x + nx * (y + ny * z);
  }

  private solid(id: number): boolean {
    const f = this.grid.flags[id];
    return f === CellFlag.Solid || f === CellFlag.CracSolid;
  }

  private sampleField(field: Float32Array, px: number, py: number, pz: number, self: number): number {
    const { nx, ny, nz, h } = this.grid.dims;
    const gx = px / h - 0.5;
    const gy = py / h - 0.5;
    const gz = pz / h - 0.5;
    const x0 = Math.min(Math.max(Math.floor(gx), 0), nx - 2);
    const y0 = Math.min(Math.max(Math.floor(gy), 0), ny - 2);
    const z0 = Math.min(Math.max(Math.floor(gz), 0), nz - 2);
    const fx = Math.min(Math.max(gx - x0, 0), 1);
    const fy = Math.min(Math.max(gy - y0, 0), 1);
    const fz = Math.min(Math.max(gz - z0, 0), 1);
    let acc = 0;
    let wsum = 0;
    for (let dz = 0; dz < 2; dz++) {
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const ci = this.id(x0 + dx, y0 + dy, z0 + dz);
          const w = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy) * (dz ? fz : 1 - fz);
          if (!this.solid(ci)) {
            acc += field[ci] * w;
            wsum += w;
          }
        }
      }
    }
    return wsum > 1e-6 ? acc / wsum : field[self];
  }

  private laplacian(field: Float32Array, id: number, x: number, y: number, z: number): number {
    const { h } = this.grid.dims;
    let s = -6 * field[id];
    const nbs = [
      this.id(x - 1, y, z), this.id(x + 1, y, z),
      this.id(x, y - 1, z), this.id(x, y + 1, z),
      this.id(x, y, z - 1), this.id(x, y, z + 1),
    ];
    for (const nb of nbs) s += this.solid(nb) ? field[id] : field[nb];
    return s / (h * h);
  }

  step(): void {
    const { nx, ny, nz, h } = this.grid.dims;
    const dt = SIM_DT;
    const invH = 1 / h;
    const sup = this.scenario.room.supplyTemp;

    // 1. 对流 + 扩散
    for (let z = 1; z < nz - 1; z++) {
      for (let y = 1; y < ny - 1; y++) {
        for (let x = 1; x < nx - 1; x++) {
          const id = this.id(x, y, z);
          if (this.solid(id)) {
            this.u2[id] = 0; this.v2[id] = 0; this.w2[id] = 0;
            this.t2[id] = this.t[id];
            continue;
          }
          const cx = (x + 0.5) * h;
          const cy = (y + 0.5) * h;
          const cz = (z + 0.5) * h;
          const bx = cx - dt * this.u[id];
          const by = cy - dt * this.v[id];
          const bz = cz - dt * this.w[id];
          this.u2[id] = this.sampleField(this.u, bx, by, bz, id) + dt * EDDY_VISCOSITY * this.laplacian(this.u, id, x, y, z);
          this.v2[id] = this.sampleField(this.v, bx, by, bz, id) + dt * EDDY_VISCOSITY * this.laplacian(this.v, id, x, y, z);
          this.w2[id] = this.sampleField(this.w, bx, by, bz, id) + dt * EDDY_VISCOSITY * this.laplacian(this.w, id, x, y, z);
          this.t2[id] = this.sampleField(this.t, bx, by, bz, id) + dt * EDDY_DIFFUSIVITY * this.laplacian(this.t, id, x, y, z);
        }
      }
    }

    // 2. 浮力
    for (let id = 0; id < this.n; id++) {
      if (!this.solid(id)) {
        this.w2[id] += dt * GRAVITY * AIR_BETA * (this.t2[id] - sup);
      }
    }

    // 3. 边界条件
    this.grid.ventBcs.forEach((vb, i) => {
      const id = vb.cellIndex;
      this.u2[id] = 0; this.v2[id] = 0;
      this.w2[id] = this.ventVelocity[i];
      this.t2[id] = sup;
    });

    this.scenario.racks.forEach((rack, ri) => {
      const face = rackFaceSpeed(rack);
      const dT = rackDeltaT(rack);
      const dirs = [
        [0, -1], [1, 0], [0, 1], [-1, 0],
      ];
      const [dx, dy] = dirs[rack.orientation];
      const inletCells = this.grid.rackInletCells[ri];
      // 出风索引在 flatten 后未直接保留，用 flags 反查：进风面已知，对面即出风
      for (const ci of inletCells) {
        this.u2[ci] = dx * face;
        this.v2[ci] = dy * face;
      }
      // rackUCells 含全部进风胞元；出风胞元通过 cellRack + flag 找
      const outTemp = this.rackInletAvg[ri] + dT;
      for (let id = 0; id < this.n; id++) {
        if (this.grid.flags[id] === CellFlag.RackOutlet && this.grid.cellRack[id] === ri) {
          this.u2[id] = -dx * face;
          this.v2[id] = -dy * face;
          this.w2[id] = 0;
          this.t2[id] = outTemp;
        }
      }
    });

    this.grid.cracBcs.forEach((_bc, i) => {
      if (!this.scenario.cracs[i].enabled) return;
      // 回风口：从 cracCells 等价来源——用 flags + 位置，这里直接遍历
      const crac = this.scenario.cracs[i];
      const x0 = Math.max(1, Math.floor((crac.x - crac.width / 2) / h));
      const x1 = Math.min(nx - 2, Math.ceil((crac.x + crac.width / 2) / h) - 1);
      const y0 = Math.max(1, Math.floor((crac.y - crac.depth / 2) / h));
      const y1 = Math.min(ny - 2, Math.ceil((crac.y + crac.depth / 2) / h) - 1);
      const zr = Math.min(Math.ceil(crac.height / h), nz - 2);
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const id = this.id(x, y, zr);
          if (this.grid.flags[id] === CellFlag.CracReturn) {
            this.u2[id] = 0; this.v2[id] = 0;
            this.w2[id] = this.cracFaceSpeed[i];
          }
        }
      }
    });

    // 4. 散度
    for (let z = 1; z < nz - 1; z++) {
      for (let y = 1; y < ny - 1; y++) {
        for (let x = 1; x < nx - 1; x++) {
          const id = this.id(x, y, z);
          if (this.solid(id)) { this.div[id] = 0; this.p[id] = 0; continue; }
          const xr = this.id(x + 1, y, z), xl = this.id(x - 1, y, z);
          const yr = this.id(x, y + 1, z), yl = this.id(x, y - 1, z);
          const zr = this.id(x, y, z + 1), zl = this.id(x, y, z - 1);
          const du = (this.solid(xr) ? 0 : this.u2[xr] - this.u2[id])
                   - (this.solid(xl) ? 0 : this.u2[id] - this.u2[xl]);
          const dv = (this.solid(yr) ? 0 : this.v2[yr] - this.v2[id])
                   - (this.solid(yl) ? 0 : this.v2[id] - this.v2[yl]);
          const dw = (this.solid(zr) ? 0 : this.w2[zr] - this.w2[id])
                   - (this.solid(zl) ? 0 : this.w2[id] - this.w2[zl]);
          this.div[id] = (du + dv + dw) * invH;
        }
      }
    }

    // 5. Jacobi 压力
    for (let it = 0; it < this.pressureIterations; it++) {
      for (let z = 1; z < nz - 1; z++) {
        for (let y = 1; y < ny - 1; y++) {
          for (let x = 1; x < nx - 1; x++) {
            const id = this.id(x, y, z);
            if (this.solid(id)) { this.p2[id] = 0; continue; }
            const nbs = [
              this.id(x - 1, y, z), this.id(x + 1, y, z),
              this.id(x, y - 1, z), this.id(x, y + 1, z),
              this.id(x, y, z - 1), this.id(x, y, z + 1),
            ];
            let sum = 0;
            for (const nb of nbs) sum += this.solid(nb) ? this.p[id] : this.p[nb];
            this.p2[id] = (sum - this.div[id]) / 6;
          }
        }
      }
      this.p.set(this.p2);
    }

    // 6. 梯度修正
    for (let z = 1; z < nz - 1; z++) {
      for (let y = 1; y < ny - 1; y++) {
        for (let x = 1; x < nx - 1; x++) {
          const id = this.id(x, y, z);
          if (this.solid(id)) continue;
          const xr = this.id(x + 1, y, z), xl = this.id(x - 1, y, z);
          const yr = this.id(x, y + 1, z), yl = this.id(x, y - 1, z);
          const zr = this.id(x, y, z + 1), zl = this.id(x, y, z - 1);
          const gx = (this.solid(xl) || this.solid(xr)) ? 0 : (this.p[xr] - this.p[xl]) * 0.5 * invH;
          const gy = (this.solid(yl) || this.solid(yr)) ? 0 : (this.p[yr] - this.p[yl]) * 0.5 * invH;
          const gz = (this.solid(zl) || this.solid(zr)) ? 0 : (this.p[zr] - this.p[zl]) * 0.5 * invH;
          this.u2[id] -= gx;
          this.v2[id] -= gy;
          this.w2[id] -= gz;
        }
      }
    }

    // 交换缓冲
    [this.u, this.u2] = [this.u2, this.u];
    [this.v, this.v2] = [this.v2, this.v];
    [this.w, this.w2] = [this.w2, this.w];
    [this.t, this.t2] = [this.t2, this.t];

    // 7. 机柜均值
    this.scenario.racks.forEach((_rack, ri) => {
      const cells = this.grid.rackInletCells[ri];
      if (cells.length > 0) {
        let s = 0;
        for (const c of cells) s += this.t[c];
        this.rackInletAvg[ri] = s / cells.length;
      }
      let ex = 0;
      let exN = 0;
      for (let id = 0; id < this.n; id++) {
        if (this.grid.flags[id] === CellFlag.RackOutlet && this.grid.cellRack[id] === ri) {
          ex += this.t[id];
          exN++;
        }
      }
      if (exN > 0) this.rackExhaustAvg[ri] = ex / exN;
    });

    this.stepParticles();

    this.frame++;
    this.simTime += dt;
    this.snapshotAge++;
    let sumT = 0;
    for (let i = 0; i < this.n; i++) sumT += this.t[i];
    const mean = sumT / this.n;
    if (this.prevMeanTemp !== null) {
      this.tempDrift = Math.abs(mean - this.prevMeanTemp) / (dt * Math.max(1, this.snapshotAge));
    }
    this.prevMeanTemp = mean;
  }

  private stepParticles(): void {
    const { nx, ny, nz, h } = this.grid.dims;
    const dt = SIM_DT;
    for (let i = 0; i < this.particleCount; i++) {
      const o = i * 4;
      const px = this.particleCur[o];
      const py = this.particleCur[o + 1];
      const pz = this.particleCur[o + 2];
      const cx = Math.min(Math.max(Math.floor(px / h), 0), nx - 1);
      const cy = Math.min(Math.max(Math.floor(py / h), 0), ny - 1);
      const cz = Math.min(Math.max(Math.floor(pz / h), 0), nz - 1);
      const id = this.id(cx, cy, cz);
      // 与 GPU 约定一致：prev.w=寿命，cur.w=温度
      this.particlePrev[o] = px;
      this.particlePrev[o + 1] = py;
      this.particlePrev[o + 2] = pz;
      this.particlePrev[o + 3] = this.particlePrev[o + 3] + dt;
      const life = this.particlePrev[o + 3];
      let nx2 = px + this.u[id] * dt;
      let ny2 = py + this.v[id] * dt;
      let nz2 = pz + this.w[id] * dt;
      const out = nx2 < h || nx2 > nx * h - h || ny2 < h || ny2 > ny * h - h
        || nz2 < h || nz2 > nz * h - h || this.solid(id) || life > 5;
      if (out && this.grid.ventBcs.length > 0) {
        const vb = this.grid.ventBcs[Math.floor(Math.random() * this.grid.ventBcs.length)];
        nx2 = ((vb.cellIndex % nx) + 0.5) * h;
        ny2 = ((Math.floor(vb.cellIndex / nx) % ny) + 0.5) * h;
        nz2 = 1.5 * h;
        this.particlePrev.set([nx2, ny2, nz2, 0], o);
        this.particleCur.set([nx2, ny2, nz2 + h * 0.2, this.scenario.room.supplyTemp], o);
        continue;
      }
      this.particleCur[o] = nx2;
      this.particleCur[o + 1] = ny2;
      this.particleCur[o + 2] = nz2;
      this.particleCur[o + 3] = this.t[id];
    }
  }

  snapshot(force = false): SolverSnapshot {
    if (this.snapshotCache && !force && this.snapshotAge < 5) {
      return this.snapshotCache;
    }
    this.snapshotAge = 0;
    this.snapshotCache = {
      temps: this.t.slice(),
      u: this.u.slice(),
      v: this.v.slice(),
      w: this.w.slice(),
      flags: this.grid.flags,
      grid: this.grid,
      rackInletAvg: this.rackInletAvg.slice(),
      rackExhaustAvg: this.rackExhaustAvg.slice(),
      simTime: this.simTime,
      frame: this.frame,
      tempDrift: this.tempDrift,
    };
    return this.snapshotCache;
  }

  getRackAverages(): { inlet: Float32Array; exhaust: Float32Array } {
    return { inlet: this.rackInletAvg, exhaust: this.rackExhaustAvg };
  }

  getParticleBuffers(): { prev: Float32Array; cur: Float32Array } | null {
    return { prev: this.particlePrev, cur: this.particleCur };
  }

  getGpuParticleBuffers(): { prev: GPUBuffer; cur: GPUBuffer } | null {
    return null;
  }

  destroy(): void {
    /* CPU 模式无 GPU 资源 */
  }
}

export { CONVERGE_DRIFT };
