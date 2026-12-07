/** 最小矩阵/向量数学（列主序 mat4，与 WGSL 对齐） */
export type Mat4 = Float32Array;
export type Vec3 = [number, number, number];

export function mat4Perspective(fovy: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

export function mat4LookAt(eye: Vec3, target: Vec3, up: Vec3): Mat4 {
  const z = norm3(sub3(eye, target));
  const x = norm3(cross3(up, z));
  const y = cross3(z, x);
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -dot3(x, eye), -dot3(y, eye), -dot3(z, eye), 1,
  ]);
}

export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0]
        + a[1 * 4 + r] * b[c * 4 + 1]
        + a[2 * 4 + r] * b[c * 4 + 2]
        + a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function norm3(a: Vec3): Vec3 {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}

/** 轨道相机：方位角/俯仰角/距离 → 视图投影矩阵 */
export class OrbitCamera {
  azimuth = -Math.PI * 0.75;
  polar = Math.PI * 0.32;
  distance = 30;
  target: Vec3 = [10, 6, 1];
  fov = Math.PI / 4;

  eye(): Vec3 {
    const cp = Math.sin(this.polar);
    return [
      this.target[0] + this.distance * cp * Math.cos(this.azimuth),
      this.target[1] + this.distance * cp * Math.sin(this.azimuth),
      this.target[2] + this.distance * Math.cos(this.polar),
    ];
  }

  viewProj(aspect: number): Mat4 {
    const view = mat4LookAt(this.eye(), this.target, [0, 0, 1]);
    const proj = mat4Perspective(this.fov, aspect, 0.1, 500);
    return mat4Multiply(proj, view);
  }

  /** 屏幕像素拖拽 → 相机旋转 */
  rotate(dxPix: number, dyPix: number): void {
    this.azimuth -= dxPix * 0.006;
    this.polar = Math.min(Math.PI * 0.48, Math.max(Math.PI * 0.08, this.polar - dyPix * 0.006));
  }

  zoom(delta: number): void {
    this.distance = Math.min(120, Math.max(4, this.distance * (1 + delta * 0.001)));
  }

  pan(dxPix: number, dyPix: number): void {
    const eye = this.eye();
    const forward = norm3(sub3(this.target, eye));
    const right = norm3(cross3(forward, [0, 0, 1]));
    const up = cross3(right, forward);
    const scale = this.distance * 0.0015;
    this.target = [
      this.target[0] + (right[0] * -dxPix + up[0] * dyPix) * scale,
      this.target[1] + (right[1] * -dxPix + up[1] * dyPix) * scale,
      this.target[2] + (right[2] * -dxPix + up[2] * dyPix) * scale,
    ];
  }
}
