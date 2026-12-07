/**
 * WebGPU compute shaders (WGSL):
 * Incompressible Navier-Stokes (semi-Lagrangian + Jacobi pressure projection)
 * with Boussinesq buoyancy and energy-conserving thermal boundary conditions.
 *
 * Binding strategy: velocity+temperature packed into vec4 field buffers to keep
 * the total storage-buffer count within maxStorageBuffersPerShaderStage.
 *   fieldA/fieldB: vec4 = (u, v, w, temperature)
 */

export const SIM_WGSL = /* wgsl */ `
struct SimParams {
  nx: f32, ny: f32, nz: f32, h: f32,
  dt: f32, invH: f32, time: f32, supplyTemp: f32,
  gravity: f32, beta: f32, eddyVisc: f32, eddyDiff: f32,
  numRacks: f32, numVents: f32, numCracs: f32, frame: f32,
  refTemp: f32, particleCount: f32, _pad0: f32, _pad1: f32,
};

struct RackBc {
  inletStart: u32, inletCount: u32, outletStart: u32, outletCount: u32,
  powerW: f32, airflow: f32, faceSpeed: f32, deltaT: f32,
  rackIndex: u32, faceDir: f32, _p0: f32, _p1: f32,
};

struct VentBc {
  cellIndex: u32,
  openRatio: f32,
  velocity: f32,
  _pad: f32,
};

struct CracBc {
  returnStart: u32, returnCount: u32, enabled: u32, _p0: u32,
  airflow: f32, supplyTemp: f32, capacityW: f32, faceSpeed: f32,
};

// group 0: uniforms
@group(0) @binding(0) var<uniform> P: SimParams;
// group 1: packed field buffers (vec4 = u,v,w,t) and pressure/div
@group(1) @binding(1) var<storage, read_write> fieldA: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read_write> fieldB: array<vec4<f32>>;
@group(1) @binding(3) var<storage, read_write> div: array<f32>;
@group(1) @binding(4) var<storage, read_write> pA: array<f32>;
@group(1) @binding(5) var<storage, read_write> pB: array<f32>;
// group 2: static geometry and boundary tables (read-only) + averages
@group(2) @binding(6) var<storage, read> flags: array<u32>;
@group(2) @binding(7) var<storage, read> rackBcs: array<RackBc>;
@group(2) @binding(8) var<storage, read> rackCells: array<u32>;
@group(2) @binding(9) var<storage, read> ventBcs: array<VentBc>;
@group(2) @binding(10) var<storage, read> cracBcs: array<CracBc>;
@group(2) @binding(11) var<storage, read> cracCells: array<u32>;
@group(2) @binding(12) var<storage, read_write> rackInletAvg: array<f32>;
@group(2) @binding(13) var<storage, read_write> rackExhaustAvg: array<f32>;
// group 3: particles
@group(3) @binding(14) var<storage, read_write> pPrev: array<vec4<f32>>;
@group(3) @binding(15) var<storage, read_write> pCur: array<vec4<f32>>;

const FLAG_FLUID = 0u;
const FLAG_SOLID = 1u;
const FLAG_VENT = 2u;
const FLAG_INLET = 3u;
const FLAG_OUTLET = 4u;
const FLAG_RETURN = 5u;
const FLAG_CRACSOLID = 6u;
const WG = 256u;

fn cellId(ix: i32, iy: i32, iz: i32) -> u32 {
  let nx = i32(P.nx); let ny = i32(P.ny); let nz = i32(P.nz);
  let x = clamp(ix, 0, nx - 1);
  let y = clamp(iy, 0, ny - 1);
  let z = clamp(iz, 0, nz - 1);
  return u32(x + nx * (y + ny * z));
}

fn isSolid(id: u32) -> bool {
  let f = flags[id];
  return f == FLAG_SOLID || f == FLAG_CRACSOLID;
}

fn decode(id: u32) -> vec3<i32> {
  let nx = i32(P.nx); let ny = i32(P.ny);
  let z = i32(id) / (nx * ny);
  let rem = i32(id) % (nx * ny);
  return vec3<i32>(rem % nx, rem / ny, z);
}

// Scalar component selector: 0=u 1=v 2=w 3=temperature
fn comp(v: vec4<f32>, c: u32) -> f32 {
  if (c == 0u) { return v.x; }
  if (c == 1u) { return v.y; }
  if (c == 2u) { return v.z; }
  return v.w;
}

// Trilinear sample of one component of fieldA; solid neighbors fall back to center.
fn sampleField(compId: u32, pos: vec3<f32>, selfId: u32) -> f32 {
  let nx = i32(P.nx); let ny = i32(P.ny); let nz = i32(P.nz);
  let g = pos * vec3<f32>(P.invH, P.invH, P.invH) - vec3<f32>(0.5);
  let x0 = clamp(i32(floor(g.x)), 0, nx - 2);
  let y0 = clamp(i32(floor(g.y)), 0, ny - 2);
  let z0 = clamp(i32(floor(g.z)), 0, nz - 2);
  let fx = clamp(g.x - f32(x0), 0.0, 1.0);
  let fy = clamp(g.y - f32(y0), 0.0, 1.0);
  let fz = clamp(g.z - f32(z0), 0.0, 1.0);
  let selfV = comp(fieldA[selfId], compId);
  var acc = 0.0;
  var wsum = 0.0;
  for (var dz = 0; dz < 2; dz++) {
    for (var dy = 0; dy < 2; dy++) {
      for (var dx = 0; dx < 2; dx++) {
        let id = cellId(x0 + dx, y0 + dy, z0 + dz);
        var w = (select(1.0 - fx, fx, dx == 1))
              * (select(1.0 - fy, fy, dy == 1))
              * (select(1.0 - fz, fz, dz == 1));
        if (isSolid(id)) { w = 0.0; }
        acc += select(selfV, comp(fieldA[id], compId), !isSolid(id)) * w;
        wsum += w;
      }
    }
  }
  if (wsum < 1e-6) { return selfV; }
  return acc / wsum;
}

fn sampleVel(pos: vec3<f32>, selfId: u32) -> vec3<f32> {
  return vec3<f32>(
    sampleField(0u, pos, selfId),
    sampleField(1u, pos, selfId),
    sampleField(2u, pos, selfId));
}

fn laplacian(compId: u32, id: u32) -> f32 {
  let c = decode(id);
  let ctr = comp(fieldA[id], compId);
  var s = -6.0 * ctr;
  let nb = array<u32, 6>(
    cellId(c.x - 1, c.y, c.z), cellId(c.x + 1, c.y, c.z),
    cellId(c.x, c.y - 1, c.z), cellId(c.x, c.y + 1, c.z),
    cellId(c.x, c.y, c.z - 1), cellId(c.x, c.y, c.z + 1));
  for (var i = 0; i < 6; i++) {
    s += select(comp(fieldA[nb[i]], compId), ctr, isSolid(nb[i]));
  }
  return s * P.invH * P.invH;
}

// Pass 1: semi-Lagrangian advection + turbulent diffusion
@compute @workgroup_size(WG)
fn advect(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  let total = u32(P.nx) * u32(P.ny) * u32(P.nz);
  if (id >= total) { return; }
  if (isSolid(id)) {
    fieldB[id] = vec4<f32>(0.0, 0.0, 0.0, fieldA[id].w);
    return;
  }
  let c = decode(id);
  let center = (vec3<f32>(f32(c.x), f32(c.y), f32(c.z)) + vec3<f32>(0.5)) * P.h;
  let vel = fieldA[id].xyz;
  let back = center - P.dt * vel;

  let nu = P.eddyVisc;
  let kd = P.eddyDiff;
  let newU = sampleField(0u, back, id) + P.dt * nu * laplacian(0u, id);
  let newV = sampleField(1u, back, id) + P.dt * nu * laplacian(1u, id);
  let newW = sampleField(2u, back, id) + P.dt * nu * laplacian(2u, id);
  let newT = sampleField(3u, back, id) + P.dt * kd * laplacian(3u, id);
  fieldB[id] = vec4<f32>(newU, newV, newW, newT);
}

// Pass 2: Boussinesq buoyancy (warm air rises)
@compute @workgroup_size(WG)
fn buoyancy(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  let total = u32(P.nx) * u32(P.ny) * u32(P.nz);
  if (id >= total || isSolid(id)) { return; }
  let dT = fieldB[id].w - P.refTemp;
  fieldB[id].z = fieldB[id].z + P.dt * P.gravity * P.beta * dT;
}

// Pass 3a: raised-floor vent boundary (fixed upward velocity, supply temperature)
@compute @workgroup_size(WG)
fn bcVents(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= u32(P.numVents)) { return; }
  let vb = ventBcs[i];
  let id = vb.cellIndex;
  fieldB[id].x = 0.0;
  fieldB[id].y = 0.0;
  fieldB[id].z = vb.velocity;
  fieldB[id].w = P.supplyTemp;
}

// Pass 3b: rack inlet/outlet boundary (energy-conserving exhaust temperature)
@compute @workgroup_size(WG)
fn bcRacks(@builtin(global_invocation_id) gid: vec3<u32>) {
  let totalRackCells = arrayLength(&rackCells);
  let i = gid.x;
  if (i >= totalRackCells) { return; }
  let id = rackCells[i];
  let f = flags[id];
  var rackId = 0u;
  var offset = 0u;
  var found = false;
  for (var r = 0u; r < u32(P.numRacks); r++) {
    let bc = rackBcs[r];
    let span = bc.inletCount + bc.outletCount;
    if (i >= offset && i < offset + span) { rackId = r; found = true; break; }
    offset += span;
  }
  if (!found) { return; }
  let bc = rackBcs[rackId];
  var dir = vec3<f32>(0.0, 0.0, 0.0);
  let d = i32(bc.faceDir);
  if (d == 0) { dir = vec3<f32>(0.0, -1.0, 0.0); }
  else if (d == 1) { dir = vec3<f32>(1.0, 0.0, 0.0); }
  else if (d == 2) { dir = vec3<f32>(0.0, 1.0, 0.0); }
  else { dir = vec3<f32>(-1.0, 0.0, 0.0); }

  if (f == FLAG_INLET) {
    fieldB[id].x = dir.x * bc.faceSpeed;
    fieldB[id].y = dir.y * bc.faceSpeed;
    fieldB[id].z = 0.0;
  } else if (f == FLAG_OUTLET) {
    fieldB[id].x = -dir.x * bc.faceSpeed;
    fieldB[id].y = -dir.y * bc.faceSpeed;
    fieldB[id].z = 0.0;
    fieldB[id].w = rackInletAvg[rackId] + bc.deltaT;
  }
}

// Pass 3c: CRAC return sink (upward suction)
@compute @workgroup_size(WG)
fn bcCracs(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&cracCells)) { return; }
  let id = cracCells[i];
  var cracId = 0u;
  var offset = 0u;
  for (var r = 0u; r < u32(P.numCracs); r++) {
    let bc = cracBcs[r];
    if (i >= offset && i < offset + bc.returnCount) { cracId = r; break; }
    offset += bc.returnCount;
  }
  let bc = cracBcs[cracId];
  if (bc.enabled == 0u) { return; }
  fieldB[id].x = 0.0;
  fieldB[id].y = 0.0;
  fieldB[id].z = bc.faceSpeed;
}

// Pass 4: divergence
@compute @workgroup_size(WG)
fn divergence(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  let total = u32(P.nx) * u32(P.ny) * u32(P.nz);
  if (id >= total) { return; }
  if (isSolid(id)) { div[id] = 0.0; pA[id] = 0.0; pB[id] = 0.0; return; }
  let c = decode(id);
  let xl = cellId(c.x - 1, c.y, c.z); let xr = cellId(c.x + 1, c.y, c.z);
  let yl = cellId(c.x, c.y - 1, c.z); let yr = cellId(c.x, c.y + 1, c.z);
  let zl = cellId(c.x, c.y, c.z - 1); let zr = cellId(c.x, c.y, c.z + 1);
  let du = select(fieldB[xr].x - fieldB[id].x, 0.0, isSolid(xr))
         - select(fieldB[id].x - fieldB[xl].x, 0.0, isSolid(xl));
  let dv = select(fieldB[yr].y - fieldB[id].y, 0.0, isSolid(yr))
         - select(fieldB[id].y - fieldB[yl].y, 0.0, isSolid(yl));
  let dw = select(fieldB[zr].z - fieldB[id].z, 0.0, isSolid(zr))
         - select(fieldB[id].z - fieldB[zl].z, 0.0, isSolid(zl));
  div[id] = (du + dv + dw) * P.invH;
}

// Pass 5: Jacobi pressure iteration
@compute @workgroup_size(WG)
fn pressureJacobi(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  let total = u32(P.nx) * u32(P.ny) * u32(P.nz);
  if (id >= total) { return; }
  if (isSolid(id)) { pB[id] = 0.0; return; }
  let c = decode(id);
  let nb = array<u32, 6>(
    cellId(c.x - 1, c.y, c.z), cellId(c.x + 1, c.y, c.z),
    cellId(c.x, c.y - 1, c.z), cellId(c.x, c.y + 1, c.z),
    cellId(c.x, c.y, c.z - 1), cellId(c.x, c.y, c.z + 1));
  var sum = 0.0;
  for (var i = 0; i < 6; i++) {
    sum += select(pA[nb[i]], pA[id], isSolid(nb[i]));
  }
  pB[id] = (sum - div[id]) / 6.0;
}

// Pass 6: subtract pressure gradient to enforce divergence-free field
@compute @workgroup_size(WG)
fn gradientSubtract(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  let total = u32(P.nx) * u32(P.ny) * u32(P.nz);
  if (id >= total || isSolid(id)) { return; }
  let c = decode(id);
  let xl = cellId(c.x - 1, c.y, c.z); let xr = cellId(c.x + 1, c.y, c.z);
  let yl = cellId(c.x, c.y - 1, c.z); let yr = cellId(c.x, c.y + 1, c.z);
  let zl = cellId(c.x, c.y, c.z - 1); let zr = cellId(c.x, c.y, c.z + 1);
  let gx = select(pA[xr] - pA[xl], 0.0, isSolid(xl) || isSolid(xr)) * 0.5 * P.invH;
  let gy = select(pA[yr] - pA[yl], 0.0, isSolid(yl) || isSolid(yr)) * 0.5 * P.invH;
  let gz = select(pA[zr] - pA[zl], 0.0, isSolid(zl) || isSolid(zr)) * 0.5 * P.invH;
  fieldB[id].x = fieldB[id].x - gx;
  fieldB[id].y = fieldB[id].y - gy;
  fieldB[id].z = fieldB[id].z - gz;
}

// Pass 7: per-rack inlet/exhaust average temperature (one workgroup per rack)
@compute @workgroup_size(WG)
fn rackReduce(@builtin(global_invocation_id) gid: vec3<u32>) {
  let rackId = gid.x / WG;
  let lane = gid.x % WG;
  let bc = rackBcs[rackId];
  var tmp = array<f32, WG>();

  var laneSum = 0.0;
  for (var k = lane; k < bc.inletCount; k += WG) {
    laneSum += fieldB[rackCells[bc.inletStart + k]].w;
  }
  tmp[lane] = laneSum;
  workgroupBarrier();
  for (var s = WG / 2u; s > 0u; s = s / 2u) {
    if (lane < s) { tmp[lane] = tmp[lane] + tmp[lane + s]; }
    workgroupBarrier();
  }
  let inletTotal = tmp[0];
  workgroupBarrier();

  laneSum = 0.0;
  for (var k2 = lane; k2 < bc.outletCount; k2 += WG) {
    laneSum += fieldB[rackCells[bc.outletStart + k2]].w;
  }
  tmp[lane] = laneSum;
  workgroupBarrier();
  for (var s2 = WG / 2u; s2 > 0u; s2 = s2 / 2u) {
    if (lane < s2) { tmp[lane] = tmp[lane] + tmp[lane + s2]; }
    workgroupBarrier();
  }
  let exhaustTotal = tmp[0];

  if (lane == 0u) {
    if (bc.inletCount > 0u) {
      rackInletAvg[rackId] = inletTotal / f32(bc.inletCount);
    } else {
      rackInletAvg[rackId] = P.supplyTemp;
    }
    if (bc.outletCount > 0u) {
      rackExhaustAvg[rackId] = exhaustTotal / f32(bc.outletCount);
    } else {
      rackExhaustAvg[rackId] = P.supplyTemp;
    }
  }
}

fn hash1(n: u32) -> f32 {
  var x = n;
  x = (x ^ 61u) ^ (x >> 16u);
  x = x + (x << 3u);
  x = x ^ (x >> 4u);
  x = x * 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return f32(x) / 4294967295.0;
}

fn trilinearTemp(pos: vec3<f32>) -> f32 {
  let nx = i32(P.nx); let ny = i32(P.ny); let nz = i32(P.nz);
  let g = pos * vec3<f32>(P.invH, P.invH, P.invH) - vec3<f32>(0.5);
  let x0 = clamp(i32(floor(g.x)), 0, nx - 2);
  let y0 = clamp(i32(floor(g.y)), 0, ny - 2);
  let z0 = clamp(i32(floor(g.z)), 0, nz - 2);
  let fx = clamp(g.x - f32(x0), 0.0, 1.0);
  let fy = clamp(g.y - f32(y0), 0.0, 1.0);
  let fz = clamp(g.z - f32(z0), 0.0, 1.0);
  var acc = 0.0;
  for (var dz = 0; dz < 2; dz++) {
    for (var dy = 0; dy < 2; dy++) {
      for (var dx = 0; dx < 2; dx++) {
        let id = cellId(x0 + dx, y0 + dy, z0 + dz);
        let w = (select(1.0 - fx, fx, dx == 1))
              * (select(1.0 - fy, fy, dy == 1))
              * (select(1.0 - fz, fz, dz == 1));
        acc += fieldB[id].w * w;
      }
    }
  }
  return acc;
}

// Pass 8: GPU streamline particles. pPrev.w = lifetime, pCur.w = temperature.
@compute @workgroup_size(WG)
fn particlesStep(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= u32(P.particleCount)) { return; }
  var prev = pPrev[i];
  var cur = pCur[i];
  let id3 = cellId(
    clamp(i32(cur.x * P.invH), 0, i32(P.nx) - 1),
    clamp(i32(cur.y * P.invH), 0, i32(P.ny) - 1),
    clamp(i32(cur.z * P.invH), 0, i32(P.nz) - 1));
  let vel = sampleVel(cur.xyz, id3);
  prev = cur;
  prev.w = pPrev[i].w + P.dt;
  cur.x = cur.x + vel.x * P.dt;
  cur.y = cur.y + vel.y * P.dt;
  cur.z = cur.z + vel.z * P.dt;
  cur.w = trilinearTemp(cur.xyz);

  let nx = P.nx * P.h; let ny = P.ny * P.h; let nz = P.nz * P.h;
  let out = cur.x < P.h || cur.x > nx - P.h
         || cur.y < P.h || cur.y > ny - P.h
         || cur.z < P.h || cur.z > nz - P.h
         || isSolid(id3);
  let life = 2.5 + hash1(i * 7u + 3u) * 3.0;
  if (out || prev.w > life) {
    let nv = max(1u, u32(P.numVents));
    let vi = u32(hash1(i * 13u + u32(P.frame) * 17u + 1u) * f32(nv)) % nv;
    let vb = ventBcs[vi];
    let cc = decode(vb.cellIndex);
    let jitter = vec3<f32>(
      (hash1(i + 101u) - 0.5) * P.h * 0.6,
      (hash1(i + 202u) - 0.5) * P.h * 0.6,
      0.0);
    let spawn = (vec3<f32>(f32(cc.x), f32(cc.y), f32(cc.z)) + vec3<f32>(0.5)) * P.h + jitter;
    prev = vec4<f32>(spawn, 0.0);
    cur = vec4<f32>(spawn + vec3<f32>(0.0, 0.0, P.h * 0.2), P.supplyTemp);
  }
  pPrev[i] = prev;
  pCur[i] = cur;
}
`;
