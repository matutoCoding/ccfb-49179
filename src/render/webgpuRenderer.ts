/**
 * WebGPU 渲染器：与求解器共享设备。
 * 机柜/风口/空调走实例化立方体，粒子走 line-list，深度缓冲 + 半透明混合。
 */
import type { CracSpec, RackSpec, Scenario, VentTile } from '../types';
import { ALARM_THRESHOLD_C, WARNING_THRESHOLD_C } from '../core/constants';
import { OrbitCamera, type Mat4 } from './camera';
import { RENDER_WGSL } from '../gpu/renderShaders';

export interface RenderColors {
  /** 每柜当前最高进风温度（℃），与 scenario.racks 同序 */
  rackTemps: number[];
  selectedRackId: string | null;
  showParticles: boolean;
  showVents: boolean;
  showCracs: boolean;
}

interface InstanceData {
  cx: number; cy: number; cz: number; _p0: number;
  sx: number; sy: number; sz: number; _p1: number;
  r: number; g: number; b: number; a: number;
}

const INSTANCE_STRIDE = 48; // 12 个 f32

export class WebGpuRenderer {
  readonly camera = new OrbitCamera();
  private device: GPUDevice;
  private context: GPUCanvasContext;
  private format: GPUTextureFormat;
  private cubePipeline!: GPURenderPipeline;
  private linePipeline!: GPURenderPipeline;
  private cubeBindGroup!: GPUBindGroup;
  private lineBindGroup!: GPUBindGroup;
  private cameraBuffer!: GPUBuffer;
  private cameraBuffer2!: GPUBuffer;
  private instanceBuffer!: GPUBuffer;
  private tempRangeBuffer!: GPUBuffer;
  private depthView!: GPUTextureView;
  private scenario: Scenario;
  private particleCount = 0;
  private maxInstances = 0;
  private canvas: HTMLCanvasElement;

  private constructor(device: GPUDevice, canvas: HTMLCanvasElement, scenario: Scenario) {
    this.device = device;
    this.canvas = canvas;
    this.scenario = scenario;
    const context = canvas.getContext('webgpu');
    if (!context) throw new Error('Canvas WebGPU 上下文获取失败');
    this.context = context;
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.camera.target = [scenario.room.length / 2, scenario.room.width / 2, 1.2];
    this.camera.distance = Math.max(scenario.room.length, scenario.room.width) * 1.15;
  }

  static create(device: GPUDevice, canvas: HTMLCanvasElement, scenario: Scenario): WebGpuRenderer {
    const r = new WebGpuRenderer(device, canvas, scenario);
    r.init();
    r.bindControls(canvas);
    return r;
  }

  private init(): void {
    const device = this.device;
    this.context.configure({
      device,
      format: this.format,
      alphaMode: 'opaque',
    });

    this.cameraBuffer = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.cameraBuffer2 = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.tempRangeBuffer = device.createBuffer({ size: 8, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    // 实例缓冲上限：200 柜 + 风口 + 空调 + 房间边框
    this.maxInstances =
      this.scenario.racks.length + this.scenario.ventTiles.length + this.scenario.cracs.length + 32;
    this.instanceBuffer = device.createBuffer({
      size: this.maxInstances * INSTANCE_STRIDE,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    const module = device.createShaderModule({ code: RENDER_WGSL });
    const cubeLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      ],
    });
    this.cubeBindGroup = device.createBindGroup({
      layout: cubeLayout,
      entries: [
        { binding: 0, resource: { buffer: this.cameraBuffer } },
        { binding: 1, resource: { buffer: this.instanceBuffer } },
      ],
    });
    this.cubePipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [cubeLayout] }),
      vertex: { module, entryPoint: 'vsMain' },
      fragment: {
        module,
        entryPoint: 'fsMain',
        targets: [{
          format: this.format,
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          },
        }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: {
        format: 'depth24plus',
        depthWriteEnabled: true,
        depthCompare: 'less',
      },
    });

    const lineLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.linePipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [lineLayout] }),
      vertex: { module, entryPoint: 'lineVs' },
      fragment: { module, entryPoint: 'lineFs', targets: [{ format: this.format }] },
      primitive: { topology: 'line-list' },
      depthStencil: {
        format: 'depth24plus',
        depthWriteEnabled: false,
        depthCompare: 'less',
      },
    });
  }

  setParticleBuffers(prev: GPUBuffer, cur: GPUBuffer, count: number): void {
    this.particleCount = count;
    const device = this.device;
    this.lineBindGroup = device.createBindGroup({
      layout: this.linePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.cameraBuffer2 } },
        { binding: 1, resource: { buffer: prev } },
        { binding: 2, resource: { buffer: cur } },
        { binding: 3, resource: { buffer: this.tempRangeBuffer } },
      ],
    });
  }

  private bindControls(canvas: HTMLCanvasElement): void {
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    canvas.addEventListener('pointerdown', (e) => {
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      if (e.shiftKey || e.button === 2) {
        this.camera.pan(dx, dy);
      } else {
        this.camera.rotate(dx, dy);
      }
    });
    canvas.addEventListener('pointerup', () => { dragging = false; });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.camera.zoom(e.deltaY);
    }, { passive: false });
  }

  /** 重建深度缓冲（画布尺寸变化时） */
  private ensureDepth(): void {
    const size = [this.canvas.width, this.canvas.height];
    const depth = this.device.createTexture({
      size,
      format: 'depth24plus',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.depthView = depth.createView();
  }

  private tempColor(temp: number, selected: boolean): [number, number, number, number] {
    if (selected) return [0.95, 0.75, 0.1, 0.95];
    if (temp >= ALARM_THRESHOLD_C) return [0.9, 0.16, 0.12, 0.92];
    if (temp >= WARNING_THRESHOLD_C) return [0.95, 0.62, 0.12, 0.9];
    return [0.2, 0.62, 0.85, 0.85];
  }

  /** 每帧更新实例缓冲并渲染 */
  render(colors: RenderColors): void {
    const canvas = this.canvas;
    const w = Math.floor(canvas.clientWidth * devicePixelRatio);
    const h = Math.floor(canvas.clientHeight * devicePixelRatio);
    // 布局未完成时画布可能为 0×0，跳过本帧避免创建空纹理
    if (w <= 0 || h <= 0) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      this.ensureDepth();
    }
    const aspect = canvas.width / canvas.height;
    const vp = this.camera.viewProj(aspect);
    const eye = this.camera.eye();
    const camData = new Float32Array(20);
    camData.set(vp, 0);
    camData.set(eye, 16);
    this.device.queue.writeBuffer(this.cameraBuffer, 0, camData);
    this.device.queue.writeBuffer(this.cameraBuffer2, 0, camData);
    this.device.queue.writeBuffer(
      this.tempRangeBuffer,
      0,
      new Float32Array([this.scenario.room.supplyTemp, ALARM_THRESHOLD_C + 8]),
    );

    const instanceData = this.buildInstances(colors);
    this.device.queue.writeBuffer(this.instanceBuffer, 0, instanceData);

    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        clearValue: { r: 0.07, g: 0.09, b: 0.12, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
      depthStencilAttachment: {
        view: this.depthView,
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });

    pass.setPipeline(this.cubePipeline);
    pass.setBindGroup(0, this.cubeBindGroup);
    const instanceCount = Math.min(instanceData.byteLength / INSTANCE_STRIDE, this.maxInstances);
    pass.draw(24, instanceCount);

    if (colors.showParticles && this.lineBindGroup && this.particleCount > 0) {
      pass.setPipeline(this.linePipeline);
      pass.setBindGroup(0, this.lineBindGroup);
      pass.draw(2, this.particleCount);
    }
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  private buildInstances(colors: RenderColors): ArrayBuffer {
    const list: InstanceData[] = [];
    const push = (
      cx: number, cy: number, cz: number,
      sx: number, sy: number, sz: number,
      rgba: [number, number, number, number],
    ) => {
      list.push({
        cx, cy, cz, _p0: 0,
        sx, sy, sz, _p1: 0,
        r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3],
      });
    };

    // 机房地面与墙面轮廓
    const { room } = this.scenario;
    push(room.length / 2, room.width / 2, -0.03, room.length, room.width, 0.06, [0.16, 0.18, 0.22, 1]);

    // 机柜
    this.scenario.racks.forEach((rack: RackSpec, i) => {
      const temp = colors.rackTemps[i] ?? room.supplyTemp;
      const col = this.tempColor(temp, rack.id === colors.selectedRackId);
      push(rack.x, rack.y, rack.height / 2, rack.width, rack.depth, rack.height, col);
    });

    // 地板送风口
    if (colors.showVents) {
      for (const tile of this.scenario.ventTiles as VentTile[]) {
        const zone = this.scenario.ventZones.find((z) => z.id === tile.zoneId);
        const ratio = zone?.openRatio ?? 0.25;
        // 开孔率越高越亮的青色
        push(tile.x, tile.y, 0.02, tile.size, tile.size, 0.04, [0.1, 0.4 + ratio * 0.5, 0.9, 0.75]);
      }
    }

    // 空调
    if (colors.showCracs) {
      for (const crac of this.scenario.cracs as CracSpec[]) {
        const col: [number, number, number, number] = crac.enabled
          ? [0.55, 0.85, 0.95, 0.9]
          : [0.4, 0.4, 0.45, 0.7];
        push(crac.x, crac.y, crac.height / 2, crac.width, crac.depth, crac.height, col);
      }
    }

    const buf = new ArrayBuffer(list.length * INSTANCE_STRIDE);
    const f32 = new Float32Array(buf);
    list.forEach((d, i) => {
      f32.set(
        [d.cx, d.cy, d.cz, d._p0, d.sx, d.sy, d.sz, d._p1, d.r, d.g, d.b, d.a],
        i * 12,
      );
    });
    return buf;
  }

  get viewMatrix(): Mat4 {
    return this.camera.viewProj(this.canvas.width / Math.max(1, this.canvas.height));
  }

  destroy(): void {
    this.context.unconfigure();
  }
}
