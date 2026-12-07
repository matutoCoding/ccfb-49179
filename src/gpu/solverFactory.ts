/** 求解器工厂：优先 WebGPU，不可用时降级 CPU */
import type { Scenario } from '../types';
import { CpuFluidSolver } from './cpuSolver';
import type { FluidSolver } from './gpuSolver';
import { GpuFluidSolver } from './gpuSolver';

export async function createSolver(scenario: Scenario, preferGpu = true): Promise<{
  solver: FluidSolver;
  mode: 'webgpu' | 'cpu';
  reason?: string;
}> {
  if (preferGpu && typeof navigator !== 'undefined' && navigator.gpu) {
    try {
      const solver = await GpuFluidSolver.create(scenario);
      return { solver, mode: 'webgpu' };
    } catch (err) {
      console.warn('WebGPU 初始化失败，降级 CPU 求解：', err);
      return {
        solver: new CpuFluidSolver(scenario),
        mode: 'cpu',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return {
    solver: new CpuFluidSolver(scenario),
    mode: 'cpu',
    reason: typeof navigator === 'undefined' || !navigator.gpu ? '浏览器不支持 WebGPU' : undefined,
  };
}

export function webgpuAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.gpu;
}
