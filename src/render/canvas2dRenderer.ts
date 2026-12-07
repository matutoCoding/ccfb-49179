/**
 * Canvas 2D 等轴测渲染器（CPU 求解降级模式）。
 * 与 WebGpuRenderer 接口对齐：render(colors) 每帧调用。
 */
import type { Scenario } from '../types';
import { ALARM_THRESHOLD_C, WARNING_THRESHOLD_C } from '../core/constants';
import { OrbitCamera } from './camera';
import type { RenderColors } from './webgpuRenderer';

export class Canvas2dRenderer {
  readonly camera = new OrbitCamera();
  private ctx: CanvasRenderingContext2D;
  private scenario: Scenario;
  private canvas: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement, scenario: Scenario) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D 上下文获取失败');
    this.ctx = ctx;
    this.scenario = scenario;
    this.camera.target = [scenario.room.length / 2, scenario.room.width / 2, 1.2];
    this.camera.distance = Math.max(scenario.room.length, scenario.room.width) * 1.05;
    this.bindControls(canvas);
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
      if (e.shiftKey || e.button === 2) this.camera.pan(dx, dy);
      else this.camera.rotate(dx, dy);
    });
    canvas.addEventListener('pointerup', () => { dragging = false; });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.camera.zoom(e.deltaY);
    }, { passive: false });
  }

  private project(x: number, y: number, z: number): [number, number] {
    // 简化等轴测：用相机方位角做平面投影，Z 轴竖直
    const az = this.camera.azimuth;
    const scale = this.canvas.clientHeight / (this.camera.distance * 1.6);
    const ca = Math.cos(az);
    const sa = Math.sin(az);
    const dx = x - this.camera.target[0];
    const dy = y - this.camera.target[1];
    const sx = (dx * ca - dy * sa) * scale + this.canvas.clientWidth / 2;
    const sy =
      (dx * sa + dy * ca) * scale * 0.55
      - (z - this.camera.target[2]) * scale * Math.cos(this.camera.polar)
      + this.canvas.clientHeight / 2;
    return [sx, sy];
  }

  render(colors: RenderColors): void {
    const dpr = devicePixelRatio;
    const w = this.canvas.clientWidth * dpr;
    const h = this.canvas.clientHeight * dpr;
    if (this.canvas.width !== Math.floor(w)) this.canvas.width = Math.floor(w);
    if (this.canvas.height !== Math.floor(h)) this.canvas.height = Math.floor(h);
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#12161d';
    ctx.fillRect(0, 0, this.canvas.clientWidth, this.canvas.clientHeight);

    const { room } = this.scenario;
    // 地面
    this.fillQuad(
      [0, 0, 0], [room.length, 0, 0], [room.length, room.width, 0], [0, room.width, 0],
      '#262b34',
    );

    type Drawable = { depth: number; fn: () => void };
    const drawables: Drawable[] = [];

    if (colors.showVents) {
      for (const tile of this.scenario.ventTiles) {
        const zone = this.scenario.ventZones.find((z) => z.id === tile.zoneId);
        const ratio = zone?.openRatio ?? 0.25;
        const s = tile.size / 2;
        drawables.push({
          depth: tile.y,
          fn: () => this.fillQuad(
            [tile.x - s, tile.y - s, 0.02],
            [tile.x + s, tile.y - s, 0.02],
            [tile.x + s, tile.y + s, 0.02],
            [tile.x - s, tile.y + s, 0.02],
            `rgba(40,${120 + ratio * 110},230,0.8)`,
          ),
        });
      }
    }

    this.scenario.racks.forEach((rack, i) => {
      const temp = colors.rackTemps[i] ?? room.supplyTemp;
      let color = '#349eda';
      if (rack.id === colors.selectedRackId) color = '#f2c01a';
      else if (temp >= ALARM_THRESHOLD_C) color = '#e6291f';
      else if (temp >= WARNING_THRESHOLD_C) color = '#f29e1f';
      drawables.push({
        depth: rack.y + rack.x * 0.01,
        fn: () => this.drawBox(rack.x, rack.y, rack.width, rack.depth, rack.height, color),
      });
    });

    if (colors.showCracs) {
      for (const crac of this.scenario.cracs) {
        drawables.push({
          depth: crac.y,
          fn: () => this.drawBox(
            crac.x, crac.y, crac.width, crac.depth, crac.height,
            crac.enabled ? '#8dd8f2' : '#666a72',
          ),
        });
      }
    }

    drawables.sort((a, b) => a.depth - b.depth);
    for (const d of drawables) d.fn();
  }

  private fillQuad(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    fill: string,
  ): void {
    const ctx = this.ctx;
    const pa = this.project(...a);
    const pb = this.project(...b);
    const pc = this.project(...c);
    const pd = this.project(...d);
    ctx.beginPath();
    ctx.moveTo(...pa);
    ctx.lineTo(...pb);
    ctx.lineTo(...pc);
    ctx.lineTo(...pd);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 0.5;
    ctx.stroke();
  }

  private drawBox(cx: number, cy: number, sx: number, sy: number, sz: number, color: string): void {
    const x0 = cx - sx / 2;
    const x1 = cx + sx / 2;
    const y0 = cy - sy / 2;
    const y1 = cy + sy / 2;
    // 顶面
    this.fillQuad([x0, y0, sz], [x1, y0, sz], [x1, y1, sz], [x0, y1, sz], shade(color, 1.15));
    // 两个可见侧面（按方位角选择）
    const showY0 = Math.sin(this.camera.azimuth) < 0;
    const showX0 = Math.cos(this.camera.azimuth) < 0;
    if (showY0) {
      this.fillQuad([x0, y0, 0], [x1, y0, 0], [x1, y0, sz], [x0, y0, sz], shade(color, 0.8));
    } else {
      this.fillQuad([x0, y1, 0], [x1, y1, 0], [x1, y1, sz], [x0, y1, sz], shade(color, 0.8));
    }
    if (showX0) {
      this.fillQuad([x0, y0, 0], [x0, y1, 0], [x0, y1, sz], [x0, y0, sz], shade(color, 0.65));
    } else {
      this.fillQuad([x1, y0, 0], [x1, y1, 0], [x1, y1, sz], [x1, y0, sz], shade(color, 0.65));
    }
  }

  destroy(): void {
    /* Canvas 2D 无 GPU 资源，保留方法以与 WebGpuRenderer 接口对齐 */
  }
}

function shade(hex: string, factor: number): string {
  const m = hex.match(/^#([0-9a-f]{6})$/i);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const r = Math.min(255, Math.round(((n >> 16) & 255) * factor));
  const g = Math.min(255, Math.round(((n >> 8) & 255) * factor));
  const b = Math.min(255, Math.round((n & 255) * factor));
  return `rgb(${r},${g},${b})`;
}
