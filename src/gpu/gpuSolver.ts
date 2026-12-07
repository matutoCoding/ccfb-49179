/**
 * WebGPU fluid/thermal solver: buffer lifecycle, compute pipeline orchestration,
 * stepping and readback. Falls back to CpuSolver when WebGPU is unavailable
 * (see solverFactory.ts); the FluidSolver interface stays identical.
 *
 * Velocity+temperature are packed into vec4 field buffers (u,v,w,t) to keep the
 * storage-buffer count within maxStorageBuffersPerShaderStage.
 */
import type { Scenario } from '../types';
import {
  AIR_BETA,
  CONVERGE_DRIFT,
  GRAVITY,
  EDDY_DIFFUSIVITY,
  EDDY_VISCOSITY,
  PRESSURE_ITERATIONS,
  SIM_DT,
} from '../core/constants';
import { buildGrid, flattenBcIndices, rackFacing, type SimGrid } from '../core/grid';
import {
  distributeVentFlow,
  effectiveFaceArea,
  rackDeltaT,
  rackFaceSpeed,
} from '../core/thermalBalance';
import { SIM_WGSL } from './shaders';

export interface SolverSnapshot {
  temps: Float32Array;
  u: Float32Array;
  v: Float32Array;
  w: Float32Array;
  flags: Uint8Array;
  grid: SimGrid;
  rackInletAvg: Float32Array;
  rackExhaustAvg: Float32Array;
  simTime: number;
  frame: number;
  tempDrift: number;
}

export interface FluidSolver {
  readonly isGpu: boolean;
  readonly grid: SimGrid;
  step(): void;
  snapshot(force?: boolean): SolverSnapshot;
  snapshotAsync?(force?: boolean): Promise<SolverSnapshot>;
  getRackAverages(): { inlet: Float32Array; exhaust: Float32Array };
  getParticleBuffers(): { prev: Float32Array; cur: Float32Array } | null;
  getGpuParticleBuffers(): { prev: GPUBuffer; cur: GPUBuffer } | null;
  destroy(): void;
  simTime: number;
  frame: number;
  tempDrift: number;
}

interface RackBcGpu {
  inletStart: number; inletCount: number; outletStart: number; outletCount: number;
  powerW: number; airflow: number; faceSpeed: number; deltaT: number;
  rackIndex: number; faceDir: number; pad0: number; pad1: number;
}
interface VentBcGpu { cellIndex: number; openRatio: number; velocity: number; pad: number; }
interface CracBcGpu {
  returnStart: number; returnCount: number; enabled: number; pad0: number;
  airflow: number; supplyTemp: number; capacityW: number; faceSpeed: number;
}

export class GpuFluidSolver implements FluidSolver {
  readonly isGpu = true;
  readonly grid: SimGrid;
  simTime = 0;
  frame = 0;
  tempDrift = Infinity;

  private device: GPUDevice;
  private ownedBuffers: GPUBuffer[] = [];
  private uniformBuffer!: GPUBuffer;
  private fieldA!: GPUBuffer;
  private fieldB!: GPUBuffer;
  private divBuf!: GPUBuffer;
  private pABuf!: GPUBuffer;
  private pBBuf!: GPUBuffer;
  private flagsBuf!: GPUBuffer;
  private rackBcBuf!: GPUBuffer;
  private rackCellBuf!: GPUBuffer;
  private ventBcBuf!: GPUBuffer;
  private cracBcBuf!: GPUBuffer;
  private cracCellBuf!: GPUBuffer;
  private inletAvgBuf!: GPUBuffer;
  private exhaustAvgBuf!: GPUBuffer;
  private particlePrev!: GPUBuffer;
  private particleCur!: GPUBuffer;
  private stagingBuffer!: GPUBuffer;
  private avgStaging!: GPUBuffer;
  private pipelines: Record<string, GPUComputePipeline> = {};
  private g0!: GPUBindGroup;
  private g1!: GPUBindGroup;
  private g2!: GPUBindGroup;
  private g3!: GPUBindGroup;
  private g1Swap!: GPUBindGroup;
  private cellCount: number;
  private particleCount: number;
  private lastSnapshot: SolverSnapshot | null = null;
  private snapshotAge = 0;
  private prevMeanTemp: number | null = null;
  private disposed = false;
  private scenario: Scenario;

  private constructor(device: GPUDevice, scenario: Scenario, grid: SimGrid) {
    this.device = device;
    this.scenario = scenario;
    this.grid = grid;
    this.cellCount = grid.dims.nx * grid.dims.ny * grid.dims.nz;
    this.particleCount = Math.min(6000, Math.max(2000, Math.floor(this.cellCount / 6)));
  }

  static async create(scenario: Scenario): Promise<GpuFluidSolver> {
    if (!navigator.gpu) throw new Error('WebGPU 不可用');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('未找到 WebGPU 适配器');
    // 需要 15 个 storage buffer，高于规范默认下限 8，申请设备支持的实际上限
    const supported = adapter.limits.maxStorageBuffersPerShaderStage;
    let device: GPUDevice;
    try {
      device = await adapter.requestDevice({
        requiredLimits: { maxStorageBuffersPerShaderStage: Math.max(15, supported) },
      });
    } catch {
      device = await adapter.requestDevice();
    }
    device.lost.then((info: GPUDeviceLostInfo) => {
      console.error('WebGPU device lost:', info.message);
    });
    const grid = buildGrid(scenario);
    const solver = new GpuFluidSolver(device, scenario, grid);
    solver.init();
    return solver;
  }

  private makeBuffer(size: number, usage: GPUBufferUsageFlags, label: string): GPUBuffer {
    const buf = this.device.createBuffer({ size, usage, label });
    this.ownedBuffers.push(buf);
    return buf;
  }

  private init(): void {
    const { flags, rackBcs } = this.grid;
    const n = this.cellCount;
    const device = this.device;
    const { rackCells, cracCells } = flattenBcIndices(this.grid);
    const rwStorage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const roStorage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;

    // vec4 场：每胞元 (u,v,w,t)，共 n*4 个 f32
    this.fieldA = this.makeBuffer(n * 16, rwStorage, 'fieldA');
    this.fieldB = this.makeBuffer(n * 16, rwStorage, 'fieldB');
    const initField = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) initField[i * 4 + 3] = this.scenario.room.supplyTemp;
    device.queue.writeBuffer(this.fieldA, 0, initField);
    device.queue.writeBuffer(this.fieldB, 0, initField);

    this.divBuf = this.makeBuffer(n * 4, GPUBufferUsage.STORAGE, 'div');
    this.pABuf = this.makeBuffer(n * 4, rwStorage, 'pressureA');
    this.pBBuf = this.makeBuffer(n * 4, rwStorage, 'pressureB');
    this.flagsBuf = this.makeBuffer(Math.ceil(n * 4 / 16) * 16, roStorage, 'flags');
    device.queue.writeBuffer(this.flagsBuf, 0, new Uint32Array(flags));

    const rackGpu = this.buildRackBcTable();
    this.rackBcBuf = this.makeBuffer(Math.max(16, rackGpu.byteLength), roStorage, 'rackBcs');
    device.queue.writeBuffer(this.rackBcBuf, 0, rackGpu);
    this.rackCellBuf = this.makeBuffer(Math.max(16, rackCells.byteLength), roStorage, 'rackCells');
    device.queue.writeBuffer(this.rackCellBuf, 0, rackCells);

    const ventGpu = this.buildVentBcTable();
    this.ventBcBuf = this.makeBuffer(Math.max(16, ventGpu.byteLength), roStorage, 'ventBcs');
    device.queue.writeBuffer(this.ventBcBuf, 0, ventGpu);

    const cracGpu = this.buildCracBcTable();
    this.cracBcBuf = this.makeBuffer(Math.max(16, cracGpu.byteLength), roStorage, 'cracBcs');
    device.queue.writeBuffer(this.cracBcBuf, 0, cracGpu);
    this.cracCellBuf = this.makeBuffer(Math.max(16, cracCells.byteLength), roStorage, 'cracCells');
    device.queue.writeBuffer(this.cracCellBuf, 0, cracCells);

    const rackN = Math.max(1, rackBcs.length);
    this.inletAvgBuf = this.makeBuffer(rackN * 4, rwStorage, 'rackInletAvg');
    this.exhaustAvgBuf = this.makeBuffer(rackN * 4, rwStorage, 'rackExhaustAvg');
    device.queue.writeBuffer(this.inletAvgBuf, 0, new Float32Array(rackN).fill(this.scenario.room.supplyTemp));
    device.queue.writeBuffer(this.exhaustAvgBuf, 0, new Float32Array(rackN).fill(this.scenario.room.supplyTemp));

    this.particlePrev = this.makeBuffer(this.particleCount * 16, rwStorage, 'particlePrev');
    this.particleCur = this.makeBuffer(this.particleCount * 16, rwStorage, 'particleCur');
    this.seedParticles();

    this.uniformBuffer = this.makeBuffer(80, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, 'uniforms');
    this.writeUniforms();

    // 回读暂存
    this.stagingBuffer = device.createBuffer({
      size: n * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST, label: 'staging',
    });
    this.avgStaging = device.createBuffer({
      size: rackN * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST, label: 'avgStaging',
    });

    const module = device.createShaderModule({ code: SIM_WGSL });
    const CS = GPUShaderStage.COMPUTE;
    // group0: uniform（binding 0）
    const l0 = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: CS, buffer: { type: 'uniform' } }],
    });
    // group1: 场/压力（binding 1..5，5 个 storage）
    const l1 = device.createBindGroupLayout({
      entries: [
        { binding: 1, visibility: CS, buffer: { type: 'storage' } },
        { binding: 2, visibility: CS, buffer: { type: 'storage' } },
        { binding: 3, visibility: CS, buffer: { type: 'storage' } },
        { binding: 4, visibility: CS, buffer: { type: 'storage' } },
        { binding: 5, visibility: CS, buffer: { type: 'storage' } },
      ],
    });
    // group2: flags/BC/均值（binding 6..13，8 个 storage）
    const l2 = device.createBindGroupLayout({
      entries: [
        { binding: 6, visibility: CS, buffer: { type: 'read-only-storage' } },
        { binding: 7, visibility: CS, buffer: { type: 'read-only-storage' } },
        { binding: 8, visibility: CS, buffer: { type: 'read-only-storage' } },
        { binding: 9, visibility: CS, buffer: { type: 'read-only-storage' } },
        { binding: 10, visibility: CS, buffer: { type: 'read-only-storage' } },
        { binding: 11, visibility: CS, buffer: { type: 'read-only-storage' } },
        { binding: 12, visibility: CS, buffer: { type: 'storage' } },
        { binding: 13, visibility: CS, buffer: { type: 'storage' } },
      ],
    });
    // group3: 粒子（binding 14/15，2 个 storage）
    const l3 = device.createBindGroupLayout({
      entries: [
        { binding: 14, visibility: CS, buffer: { type: 'storage' } },
        { binding: 15, visibility: CS, buffer: { type: 'storage' } },
      ],
    });

    const g0 = device.createBindGroup({ layout: l0, entries: [{ binding: 0, resource: { buffer: this.uniformBuffer } }] });
    const g1 = device.createBindGroup({
      layout: l1,
      entries: [
        { binding: 1, resource: { buffer: this.fieldA } },
        { binding: 2, resource: { buffer: this.fieldB } },
        { binding: 3, resource: { buffer: this.divBuf } },
        { binding: 4, resource: { buffer: this.pABuf } },
        { binding: 5, resource: { buffer: this.pBBuf } },
      ],
    });
    const g2 = device.createBindGroup({
      layout: l2,
      entries: [
        { binding: 6, resource: { buffer: this.flagsBuf } },
        { binding: 7, resource: { buffer: this.rackBcBuf } },
        { binding: 8, resource: { buffer: this.rackCellBuf } },
        { binding: 9, resource: { buffer: this.ventBcBuf } },
        { binding: 10, resource: { buffer: this.cracBcBuf } },
        { binding: 11, resource: { buffer: this.cracCellBuf } },
        { binding: 12, resource: { buffer: this.inletAvgBuf } },
        { binding: 13, resource: { buffer: this.exhaustAvgBuf } },
      ],
    });
    const g3 = device.createBindGroup({
      layout: l3,
      entries: [
        { binding: 14, resource: { buffer: this.particlePrev } },
        { binding: 15, resource: { buffer: this.particleCur } },
      ],
    });
    // 压力乒乓：group1 里交换 binding 4(pA)/5(pB)
    const g1Swap = device.createBindGroup({
      layout: l1,
      entries: [
        { binding: 1, resource: { buffer: this.fieldA } },
        { binding: 2, resource: { buffer: this.fieldB } },
        { binding: 3, resource: { buffer: this.divBuf } },
        { binding: 4, resource: { buffer: this.pBBuf } },
        { binding: 5, resource: { buffer: this.pABuf } },
      ],
    });
    this.g0 = g0;
    this.g1 = g1;
    this.g2 = g2;
    this.g3 = g3;
    this.g1Swap = g1Swap;
    const layout = device.createPipelineLayout({ bindGroupLayouts: [l0, l1, l2, l3] });
    const mk = (name: string) => device.createComputePipeline({
      label: name, layout, compute: { module, entryPoint: name },
    });
    this.pipelines = {
      advect: mk('advect'), buoyancy: mk('buoyancy'),
      bcVents: mk('bcVents'), bcRacks: mk('bcRacks'), bcCracs: mk('bcCracs'),
      divergence: mk('divergence'), pressureJacobi: mk('pressureJacobi'),
      gradientSubtract: mk('gradientSubtract'), rackReduce: mk('rackReduce'),
      particlesStep: mk('particlesStep'),
    };
    this.g1Swap = g1Swap;
  }

  private buildRackBcTable(): Float32Array {
    const out = new Float32Array(this.grid.rackBcs.length * 12);
    this.grid.rackBcs.forEach((bc, i) => {
      const rack = this.scenario.racks[i];
      const g: RackBcGpu = {
        inletStart: bc.inletStart, inletCount: bc.inletCount,
        outletStart: bc.outletStart, outletCount: bc.outletCount,
        powerW: bc.powerW, airflow: bc.airflowM3s,
        faceSpeed: rackFaceSpeed(rack), deltaT: rackDeltaT(rack),
        rackIndex: bc.rackIndex, faceDir: rack.orientation, pad0: 0, pad1: 0,
      };
      out.set([
        g.inletStart, g.inletCount, g.outletStart, g.outletCount,
        g.powerW, g.airflow, g.faceSpeed, g.deltaT,
        g.rackIndex, g.faceDir, g.pad0, g.pad1,
      ], i * 12);
    });
    return out;
  }

  private buildVentBcTable(): Float32Array {
    const totalCracQ = this.scenario.cracs
      .filter((c) => c.enabled).reduce((s, c) => s + c.airflowM3h, 0);
    const flows = distributeVentFlow(
      this.scenario.ventTiles,
      (zoneId) => this.scenario.ventZones.find((z) => z.id === zoneId)?.openRatio ?? 0.25,
      totalCracQ,
    );
    const velocityOf = new Map(flows.map((f) => [f.tile.id, f.velocity]));
    const out = new Float32Array(this.grid.ventBcs.length * 4);
    this.grid.ventBcs.forEach((vb, i) => {
      const tile = this.scenario.ventTiles[vb.tileIndex];
      const g: VentBcGpu = {
        cellIndex: vb.cellIndex, openRatio: vb.openRatio,
        velocity: velocityOf.get(tile.id) ?? 0, pad: 0,
      };
      out.set([g.cellIndex, g.openRatio, g.velocity, g.pad], i * 4);
    });
    return out;
  }

  private buildCracBcTable(): Float32Array {
    const out = new Float32Array(this.grid.cracBcs.length * 8);
    this.grid.cracBcs.forEach((bc, i) => {
      const crac = this.scenario.cracs[i];
      const area = crac.width * crac.depth;
      const g: CracBcGpu = {
        returnStart: bc.returnStart, returnCount: bc.returnCount,
        enabled: crac.enabled ? 1 : 0, pad0: 0,
        airflow: bc.airflowM3s, supplyTemp: crac.supplyTemp, capacityW: bc.capacityW,
        faceSpeed: crac.enabled ? bc.airflowM3s / Math.max(area, 0.01) : 0,
      };
      out.set(
        [g.returnStart, g.returnCount, g.enabled, g.pad0, g.airflow, g.supplyTemp, g.capacityW, g.faceSpeed],
        i * 8,
      );
    });
    return out;
  }

  private seedParticles(): void {
    const { dims } = this.grid;
    const prev = new Float32Array(this.particleCount * 4);
    const cur = new Float32Array(this.particleCount * 4);
    const vents = this.grid.ventBcs;
    for (let i = 0; i < this.particleCount; i++) {
      const vb = vents.length > 0 ? vents[i % vents.length] : null;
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
      prev.set([x, y, z, 0], i * 4);
      cur.set([x, y, z + dims.h * 0.2, this.scenario.room.supplyTemp], i * 4);
    }
    this.device.queue.writeBuffer(this.particlePrev, 0, prev);
    this.device.queue.writeBuffer(this.particleCur, 0, cur);
  }

  private writeUniforms(): void {
    const { dims } = this.grid;
    const data = new Float32Array(20);
    data.set([
      dims.nx, dims.ny, dims.nz, dims.h,
      SIM_DT, 1 / dims.h, this.simTime, this.scenario.room.supplyTemp,
      GRAVITY, AIR_BETA, EDDY_VISCOSITY, EDDY_DIFFUSIVITY,
      this.grid.rackBcs.length, this.grid.ventBcs.length, this.grid.cracBcs.length, this.frame,
      this.scenario.room.supplyTemp, this.particleCount, 0, 0,
    ]);
    this.device.queue.writeBuffer(this.uniformBuffer, 0, data);
  }

  step(): void {
    const device = this.device;
    const n = this.cellCount;
    const totalCells = Math.ceil(n / 256);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    const run = (name: keyof typeof this.pipelines, x: number, group1: GPUBindGroup = this.g1) => {
      pass.setPipeline(this.pipelines[name]);
      pass.setBindGroup(0, this.g0);
      pass.setBindGroup(1, group1);
      pass.setBindGroup(2, this.g2);
      pass.setBindGroup(3, this.g3);
      pass.dispatchWorkgroups(x);
    };

    run('advect', totalCells);
    run('buoyancy', totalCells);
    run('bcVents', Math.max(1, Math.ceil(this.grid.ventBcs.length / 256)));
    const rackCellTotal = this.grid.rackBcs.reduce((s, bc) => s + bc.inletCount + bc.outletCount, 0);
    run('bcRacks', Math.max(1, Math.ceil(rackCellTotal / 256)));
    run('bcCracs', Math.max(1, Math.ceil(
      this.grid.cracBcs.reduce((s, bc) => s + bc.returnCount, 0) / 256,
    )));
    run('divergence', totalCells);
    // Jacobi 乒乓：偶数轮 A→B，奇数轮 B→A
    for (let it = 0; it < PRESSURE_ITERATIONS; it++) {
      run('pressureJacobi', totalCells, it % 2 === 0 ? this.g1 : this.g1Swap);
    }
    run('gradientSubtract', totalCells);
    if (this.grid.rackBcs.length > 0) run('rackReduce', this.grid.rackBcs.length);
    run('particlesStep', Math.ceil(this.particleCount / 256));
    pass.end();

    // fieldB → fieldA，作为下一步输入（vec4，n*16 字节）
    encoder.copyBufferToBuffer(this.fieldB, 0, this.fieldA, 0, n * 16);
    // 偶数次 Jacobi 后压力在 pBBuf，拷回 pABuf
    if (PRESSURE_ITERATIONS % 2 === 0) {
      encoder.copyBufferToBuffer(this.pBBuf, 0, this.pABuf, 0, n * 4);
    }
    device.queue.submit([encoder.finish()]);
    this.frame++;
    this.simTime += SIM_DT;
    this.writeUniforms();
    this.snapshotAge++;
  }

  snapshot(force = false): SolverSnapshot {
    void force;
    if (this.lastSnapshot) return this.lastSnapshot;
    const n = this.cellCount;
    const sup = this.scenario.room.supplyTemp;
    return {
      temps: new Float32Array(n).fill(sup),
      u: new Float32Array(n), v: new Float32Array(n), w: new Float32Array(n),
      flags: this.grid.flags, grid: this.grid,
      rackInletAvg: new Float32Array(this.grid.rackBcs.length).fill(sup),
      rackExhaustAvg: new Float32Array(this.grid.rackBcs.length).fill(sup),
      simTime: this.simTime, frame: this.frame, tempDrift: this.tempDrift,
    };
  }

  async snapshotAsync(force = false): Promise<SolverSnapshot> {
    if (this.disposed) return this.snapshot();
    if (this.lastSnapshot && !force && this.snapshotAge < 10) {
      return this.lastSnapshot;
    }
    const n = this.cellCount;
    const device = this.device;
    try {
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(this.fieldA, 0, this.stagingBuffer, 0, n * 16);
      device.queue.submit([enc.finish()]);
      await this.stagingBuffer.mapAsync(GPUMapMode.READ);
      if (this.disposed) return this.snapshot();
    } catch {
      // 求解器在回读期间被销毁（场景切换），返回最近快照
      return this.snapshot();
    }
    const packed = new Float32Array(this.stagingBuffer.getMappedRange().slice(0));
    this.stagingBuffer.unmap();
    // vec4 (u,v,w,t) 拆成 4 个分量数组
    const u = new Float32Array(n);
    const v = new Float32Array(n);
    const w = new Float32Array(n);
    const temps = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      u[i] = packed[i * 4];
      v[i] = packed[i * 4 + 1];
      w[i] = packed[i * 4 + 2];
      temps[i] = packed[i * 4 + 3];
    }

    const rackN = Math.max(1, this.grid.rackBcs.length);
    try {
      const enc2 = device.createCommandEncoder();
      enc2.copyBufferToBuffer(this.inletAvgBuf, 0, this.avgStaging, 0, rackN * 4);
      enc2.copyBufferToBuffer(this.exhaustAvgBuf, 0, this.avgStaging, rackN * 4, rackN * 4);
      device.queue.submit([enc2.finish()]);
      await this.avgStaging.mapAsync(GPUMapMode.READ);
      if (this.disposed) return this.snapshot();
    } catch {
      return this.snapshot();
    }
    const avgAll = new Float32Array(this.avgStaging.getMappedRange().slice(0));
    this.avgStaging.unmap();
    const inlet = avgAll.slice(0, rackN);
    const exhaust = avgAll.slice(rackN, rackN * 2);

    const meanTemp = temps.reduce((a, b) => a + b, 0) / n;
    if (this.prevMeanTemp !== null) {
      this.tempDrift = Math.abs(meanTemp - this.prevMeanTemp) / (SIM_DT * Math.max(1, this.snapshotAge));
    }
    this.prevMeanTemp = meanTemp;
    this.snapshotAge = 0;

    this.lastSnapshot = {
      temps, u, v, w, flags: this.grid.flags, grid: this.grid,
      rackInletAvg: inlet, rackExhaustAvg: exhaust,
      simTime: this.simTime, frame: this.frame, tempDrift: this.tempDrift,
    };
    return this.lastSnapshot;
  }

  getRackAverages(): { inlet: Float32Array; exhaust: Float32Array } {
    return {
      inlet: this.lastSnapshot?.rackInletAvg ?? new Float32Array(this.grid.rackBcs.length),
      exhaust: this.lastSnapshot?.rackExhaustAvg ?? new Float32Array(this.grid.rackBcs.length),
    };
  }

  getParticleBuffers(): { prev: Float32Array; cur: Float32Array } | null {
    return null;
  }

  getGpuParticleBuffers(): { prev: GPUBuffer; cur: GPUBuffer } | null {
    return { prev: this.particlePrev, cur: this.particleCur };
  }

  destroy(): void {
    this.disposed = true;
    this.stagingBuffer.destroy();
    this.avgStaging.destroy();
    for (const b of this.ownedBuffers) b.destroy();
    this.device.destroy();
  }
}

export { CONVERGE_DRIFT, effectiveFaceArea, rackFacing };
