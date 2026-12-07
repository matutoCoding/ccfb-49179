/**
 * WebGPU 渲染着色器：实例化机柜立方体、地板风口、粒子流线（线带）、室温热力切片。
 * 相机：正交风格透视，方位角/俯仰角/距离由 uniform 驱动。
 */

export const RENDER_WGSL = /* wgsl */ `
struct Camera {
  viewProj: mat4x4<f32>,
  eye: vec3<f32>,
  _pad: f32,
};

struct Instance {
  center: vec3<f32>,
  scale: vec3<f32>,
  color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> cam: Camera;
@group(0) @binding(1) var<storage, read> instances: array<Instance>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) world: vec3<f32>,
};

// (comment)
@vertex
fn vsMain(
  @builtin(vertex_index) vi: u32,
  @builtin(instance_index) ii: u32,
) -> VSOut {
  let corners = array<vec3<f32>, 8>(
    vec3<f32>(-0.5, -0.5, -0.5), vec3<f32>(0.5, -0.5, -0.5),
    vec3<f32>(0.5, 0.5, -0.5), vec3<f32>(-0.5, 0.5, -0.5),
    vec3<f32>(-0.5, -0.5, 0.5), vec3<f32>(0.5, -0.5, 0.5),
    vec3<f32>(0.5, 0.5, 0.5), vec3<f32>(-0.5, 0.5, 0.5));
  let faceIdx = array<u32, 24>(
    0u,1u,2u,3u, 4u,5u,6u,7u, 0u,1u,5u,4u,
    2u,3u,7u,6u, 0u,3u,7u,4u, 1u,2u,6u,5u);
  let normals = array<vec3<f32>, 6>(
    vec3<f32>(0.0,0.0,-1.0), vec3<f32>(0.0,0.0,1.0),
    vec3<f32>(0.0,-1.0,0.0), vec3<f32>(0.0,1.0,0.0),
    vec3<f32>(-1.0,0.0,0.0), vec3<f32>(1.0,0.0,0.0));
  let face = vi / 4u;
  let corner = corners[faceIdx[vi]];
  let inst = instances[ii];
  let world = corner * inst.scale + inst.center;
  var out: VSOut;
  out.pos = cam.viewProj * vec4<f32>(world, 1.0);
  out.color = inst.color;
  out.normal = normals[face];
  out.world = world;
  return out;
}

@fragment
fn fsMain(in: VSOut) -> @location(0) vec4<f32> {
  let lightDir = normalize(vec3<f32>(0.4, 0.6, 0.8));
  let diff = clamp(dot(normalize(in.normal), lightDir) * 0.5 + 0.6, 0.25, 1.0);
  let rim = pow(1.0 - clamp(dot(normalize(in.normal), normalize(cam.eye - in.world)), 0.0, 1.0), 2.0) * 0.15;
  return vec4<f32>(in.color.rgb * (diff + rim), in.color.a);
}

// (comment)
struct Particle {
  pos: vec4<f32>,
};
@group(0) @binding(0) var<uniform> cam2: Camera;
@group(0) @binding(1) var<storage, read> pPrev: array<Particle>;
@group(0) @binding(2) var<storage, read> pCur: array<Particle>;
@group(0) @binding(3) var<uniform> tempRange: vec2<f32>;

fn tempColor(t: f32) -> vec3<f32> {
  let x = clamp((t - tempRange.x) / max(0.001, tempRange.y - tempRange.x), 0.0, 1.0);
  // (comment)
  let stops = array<vec3<f32>, 5>(
    vec3<f32>(0.12, 0.35, 0.95),
    vec3<f32>(0.10, 0.80, 0.85),
    vec3<f32>(0.25, 0.80, 0.30),
    vec3<f32>(0.95, 0.80, 0.15),
    vec3<f32>(0.95, 0.20, 0.12));
  let f = x * 4.0;
  let i = clamp(i32(f), 0, 3);
  return mix(stops[i], stops[i + 1], f - f32(i));
}

struct LineOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec3<f32>,
};

@vertex
fn lineVs(
  @builtin(vertex_index) vi: u32,
  @builtin(instance_index) ii: u32,
) -> LineOut {
  let p = select(pPrev[ii].pos.xyz, pCur[ii].pos.xyz, vi == 1u);
  var out: LineOut;
  out.pos = cam2.viewProj * vec4<f32>(p, 1.0);
  // (comment)
  out.color = tempColor(pCur[ii].pos.w);
  return out;
}

@fragment
fn lineFs(in: LineOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.color, 0.55);
}
`;
