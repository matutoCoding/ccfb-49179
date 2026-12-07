/**
 * 仿真控制器：求解器生命周期、固定步长动画循环、FPS 统计、快照节流与热分析更新。
 * 页面只消费状态，不直接碰求解器。
 */
import type { Scenario, SimResult } from '../types';
import { analyzeScenario } from '../core/analysis';
import { CONVERGE_DRIFT } from '../core/constants';
import type { FluidSolver, SolverSnapshot } from '../gpu/gpuSolver';
import { createSolver } from '../gpu/solverFactory';

export interface SimControllerState {
  running: boolean;
  fps: number;
  frame: number;
  simTime: number;
  mode: 'webgpu' | 'cpu' | 'starting';
  modeReason?: string;
  tempDrift: number;
  converged: boolean;
  result: SimResult | null;
  snapshot: SolverSnapshot | null;
  /** 每柜温度（与 racks 同序），供渲染器使用 */
  rackTemps: number[];
}

export type StateListener = (state: SimControllerState) => void;

export class SimController {
  private scenario: Scenario;
  private solver: FluidSolver | null = null;
  private rafId = 0;
  private running = false;
  private lastFrameMs = 0;
  private fpsAccum = 0;
  private fpsFrames = 0;
  private fps = 0;
  private snapshot: SolverSnapshot | null = null;
  private result: SimResult | null = null;
  private listeners = new Set<StateListener>();
  private mode: SimControllerState['mode'] = 'starting';
  private modeReason: string | undefined;
  /** CPU 模式每帧求解开销大，限制物理步刷新率（渲染仍 60fps） */
  private cpuStepIntervalMs = 100;
  private lastCpuStepMs = 0;
  private readbackInFlight = false;

  constructor(scenario: Scenario) {
    this.scenario = scenario;
  }

  subscribe(fn: StateListener): () => void {
    this.listeners.add(fn);
    fn(this.getState());
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    const s = this.getState();
    for (const fn of this.listeners) fn(s);
  }

  getState(): SimControllerState {
    return {
      running: this.running,
      fps: this.fps,
      frame: this.solver?.frame ?? 0,
      simTime: this.solver?.simTime ?? 0,
      mode: this.mode,
      modeReason: this.modeReason,
      tempDrift: this.solver?.tempDrift ?? Infinity,
      converged: (this.solver?.tempDrift ?? Infinity) < CONVERGE_DRIFT * 5 && (this.solver?.frame ?? 0) > 40,
      result: this.result,
      snapshot: this.snapshot,
      rackTemps: this.rackTemps(),
    };
  }

  private rackTemps(): number[] {
    if (!this.result) return this.scenario.racks.map(() => this.scenario.room.supplyTemp);
    const map = new Map(this.result.rackThermals.map((r) => [r.rackId, r.maxInletTemp]));
    return this.scenario.racks.map((r) => map.get(r.id) ?? this.scenario.room.supplyTemp);
  }

  async init(): Promise<void> {
    const created = await createSolver(this.scenario);
    this.solver = created.solver;
    this.mode = created.mode;
    this.modeReason = created.reason;
    // 初始分析
    this.snapshot = this.solver.snapshot(true);
    this.result = analyzeScenario(this.scenario, this.snapshot);
    this.emit();
  }

  getSolver(): FluidSolver | null {
    return this.solver;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastFrameMs = performance.now();
    const loop = (now: number) => {
      if (!this.running) return;
      this.rafId = requestAnimationFrame(loop);
      this.tick(now);
    };
    this.rafId = requestAnimationFrame(loop);
    this.emit();
  }

  pause(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
    this.emit();
  }

  toggle(): void {
    if (this.running) this.pause();
    else this.start();
  }

  /** 单步推进（暂停状态下调试用） */
  async stepOnce(steps = 1): Promise<void> {
    if (!this.solver) return;
    for (let i = 0; i < steps; i++) this.solver.step();
    await this.refreshSnapshot(true);
  }

  private tick(now: number): void {
    if (!this.solver) return;
    const delta = now - this.lastFrameMs;
    this.lastFrameMs = now;
    this.fpsAccum += delta;
    this.fpsFrames++;
    if (this.fpsAccum >= 500) {
      this.fps = Math.round((this.fpsFrames * 1000) / this.fpsAccum);
      this.fpsAccum = 0;
      this.fpsFrames = 0;
    }

    if (this.solver.isGpu) {
      // GPU：每渲染帧推进一步物理（dt=0.1s，60fps 下 6 倍速）
      this.solver.step();
      void this.refreshSnapshot(false);
    } else {
      // CPU：物理步限流，避免主线程卡死
      if (now - this.lastCpuStepMs >= this.cpuStepIntervalMs) {
        this.lastCpuStepMs = now;
        this.solver.step();
        this.snapshot = this.solver.snapshot();
        this.result = analyzeScenario(this.scenario, this.snapshot);
      }
    }
    this.emit();
  }

  private async refreshSnapshot(force: boolean): Promise<void> {
    if (!this.solver) return;
    if (this.solver.isGpu) {
      if (this.readbackInFlight) return;
      const age = (this.solver as { snapshotAge?: number }).snapshotAge ?? 99;
      if (!force && age < 10) return;
      this.readbackInFlight = true;
      try {
        const snap = await this.solver.snapshotAsync?.(force);
        if (snap) {
          this.snapshot = snap;
          this.result = analyzeScenario(this.scenario, snap);
        }
      } catch {
        // 场景切换销毁求解器时回读可能被中止，忽略即可
      } finally {
        this.readbackInFlight = false;
      }
    } else {
      this.snapshot = this.solver.snapshot(force);
      this.result = analyzeScenario(this.scenario, this.snapshot);
    }
  }

  /** 替换方案（重建求解器） */
  async replaceScenario(scenario: Scenario, autoplay = true): Promise<void> {
    this.pause();
    this.solver?.destroy();
    this.solver = null;
    this.snapshot = null;
    this.result = null;
    this.scenario = scenario;
    await this.init();
    if (autoplay) this.start();
  }

  getScenario(): Scenario {
    return this.scenario;
  }

  dispose(): void {
    this.pause();
    this.solver?.destroy();
    this.listeners.clear();
  }
}
