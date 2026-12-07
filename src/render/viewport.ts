/**
 * 3D 视口组件：按求解器模式选择 WebGPU / Canvas2D 渲染器，
 * 独立 requestAnimationFrame 渲染循环（与物理步进解耦，保证交互流畅）。
 */
import { appStore } from '../app/appStore';
import { GpuFluidSolver } from '../gpu/gpuSolver';
import { WebGpuRenderer } from './webgpuRenderer';
import { Canvas2dRenderer } from './canvas2dRenderer';
import { h } from '../ui/dom';
import { ALARM_THRESHOLD_C } from '../core/constants';

export interface ViewportOptions {
  showParticles?: boolean;
  showVents?: boolean;
  showCracs?: boolean;
  /** 选中机柜回调（点击拾取，暂以列表选择为主，预留） */
  onPickRack?: (rackId: string) => void;
}

export function createViewport(opts: ViewportOptions = {}): HTMLElement {
  const canvas = h('canvas') as HTMLCanvasElement;
  let renderer: WebGpuRenderer | Canvas2dRenderer | null = null;
  let renderRaf = 0;
  const options = {
    showParticles: opts.showParticles ?? true,
    showVents: opts.showVents ?? true,
    showCracs: opts.showCracs ?? true,
  };

  const hud = h('div', { class: 'hud' },
    h('span', { class: 'chip mode', text: '初始化中…' }),
    h('span', { class: 'chip', text: 'FPS ' }, h('b', { text: '0' })),
    h('span', { class: 'chip', text: '物理帧 ' }, h('b', { class: 'frame', text: '0' })),
    h('span', { class: 'chip', text: '仿真时间 ' }, h('b', { class: 'simtime', text: '0s' })),
  );

  const legend = h('div', { class: 'legend' },
    h('div', { text: '机柜进风温度' }),
    h('div', { class: 'bar' }),
    h('div', { class: 'ends' },
      h('span', { text: `${appStore.scenario.room.supplyTemp}℃` }),
      h('span', { text: `≥${ALARM_THRESHOLD_C}℃ 报警` })),
  );

  const controls = h('div', { class: 'controls' },
    h('button', {
      text: '粒子 ' + (options.showParticles ? '开' : '关'),
      onclick: (e: Event) => {
        options.showParticles = !options.showParticles;
        (e.target as HTMLButtonElement).textContent = '粒子 ' + (options.showParticles ? '开' : '关');
      },
    }),
    h('button', {
      text: '风口 ' + (options.showVents ? '开' : '关'),
      onclick: (e: Event) => {
        options.showVents = !options.showVents;
        (e.target as HTMLButtonElement).textContent = '风口 ' + (options.showVents ? '开' : '关');
      },
    }),
    h('button', {
      text: '空调 ' + (options.showCracs ? '开' : '关'),
      onclick: (e: Event) => {
        options.showCracs = !options.showCracs;
        (e.target as HTMLButtonElement).textContent = '空调 ' + (options.showCracs ? '开' : '关');
      },
    }),
  );

  const viewport = h('div', { class: 'viewport' }, canvas, hud, legend, controls);

  async function ensureRenderer(): Promise<void> {
    const solver = appStore.controller?.getSolver();
    if (!solver) return;
    if (solver.isGpu && solver instanceof GpuFluidSolver) {
      if (renderer instanceof WebGpuRenderer) return;
      renderer?.destroy();
      // 复用求解器的 GPU 设备
      const device = (solver as unknown as { device: GPUDevice }).device;
      const r = WebGpuRenderer.create(device, canvas, appStore.scenario);
      const gpuBufs = solver.getGpuParticleBuffers();
      if (gpuBufs) {
        const count = (solver as unknown as { particleCount: number }).particleCount;
        r.setParticleBuffers(gpuBufs.prev, gpuBufs.cur, count);
      }
      renderer = r;
    } else if (!renderer) {
      renderer = new Canvas2dRenderer(canvas, appStore.scenario);
    }
  }

  function renderLoop(): void {
    renderRaf = requestAnimationFrame(renderLoop);
    const sim = appStore.simState;
    const solver = appStore.controller?.getSolver();
    if (!sim || !solver) return;
    if (!renderer) {
      void ensureRenderer();
      return;
    }
    const modeChip = hud.querySelector('.mode') as HTMLElement;
    modeChip.className = `chip mode ${sim.mode}`;
    modeChip.textContent = sim.mode === 'webgpu'
      ? 'WebGPU 加速'
      : `CPU 降级${sim.modeReason ? `（${sim.modeReason}）` : ''}`;
    (hud.querySelector('.chip b') as HTMLElement).textContent = String(sim.fps);
    (hud.querySelector('.frame') as HTMLElement).textContent = String(sim.frame);
    (hud.querySelector('.simtime') as HTMLElement).textContent = `${sim.simTime.toFixed(1)}s`;

    const colors = {
      rackTemps: sim.rackTemps,
      selectedRackId: appStore.selectedRackId,
      showParticles: options.showParticles,
      showVents: options.showVents,
      showCracs: options.showCracs,
    };
    try {
      renderer.render(colors);
    } catch (err) {
      console.error('渲染失败', err);
    }
  }

  // 场景切换时重建渲染器
  const unsub = appStore.subscribe(() => {
    const solver = appStore.controller?.getSolver();
    if (!solver) return;
    if (renderer instanceof WebGpuRenderer && !solver.isGpu) {
      renderer.destroy();
      renderer = new Canvas2dRenderer(canvas, appStore.scenario);
    } else if (renderer instanceof Canvas2dRenderer && solver.isGpu) {
      void ensureRenderer();
    }
  });

  void ensureRenderer();
  renderLoop();

  (viewport as unknown as { destroy: () => void }).destroy = () => {
    cancelAnimationFrame(renderRaf);
    unsub();
    renderer?.destroy();
  };
  void opts;
  return viewport;
}
