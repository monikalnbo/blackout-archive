// Blackout Archive host: WebGPU renderer + input + synthesized audio.
// Environment/props/monster are modeled in models.js (procedural mesh).
// The game itself (maze, player, monster, battery, win/lose) lives in the
// Blood wasm module; this file only feeds it input and draws its frame.
//
// Lighting (reworked after "too dark" playtest feedback):
//   - hemisphere ambient so silhouettes always read;
//   - torch = wide cone + hotspot + omni spill, wrap diffuse so the sides
//     of desks/chairs/shelves catch light instead of going pure black;
//   - real point lights for lit ceiling/desk lamps (positions from
//     models.js), glowing pickups, the exit and the monster's eyes;
//   - emergency-light flash bursts (fluorescent buzz) every few seconds;
//   - exposure + gamma output, fog that fades to dark blue, not to zero.
// Audio is all synthesized: drone, air, fluorescent hum, drips, distant
// clangs, footsteps, torch clicks, paper rustle, monster breath, heartbeat.
//
// Input  inp[8]:  [strafe, forward, look_dx, look_dy, run, torch_edge,
//                  use_edge, restart_edge]
// Frame  out[20+]: header [px, py, pz, yaw, pitch, battery, files, total,
//                  state(0 play/1 caught/2 won), flicker, monster_dist,
//                  mx, mz, mvx, mvz, time, torch, alert, bob, moving]
//                  then per pickup [x, z, kind(0 file/1 battery), active],
//                  then exit [x, z].
// Map: [width, height, wall_cx, wall_cz, ...], one cell = 2 metres.

import { buildStatic, buildDynamic } from './models.js';

const overlay = document.getElementById('overlay');
const go = document.getElementById('go');
const hud = document.getElementById('hud');
const filesEl = document.getElementById('files');
const batteryFill = document.getElementById('batteryFill');
const msgEl = document.getElementById('msg');
const canvas = document.getElementById('game');
// ?cam=x,z,yaw,pitch pins the camera for screenshot framing checks.
const camParam = new URLSearchParams(location.search).get('cam');
const camOverride = camParam ? camParam.split(',').map(Number) : null;

if (!navigator.gpu) {
  go.textContent = '此浏览器不支持 WebGPU，请用最新版 Chrome / Edge 打开';
  throw new Error('no webgpu');
}

const wasm = await WebAssembly.instantiateStreaming(fetch('blackout.wasm'), {})
  .catch(async () => WebAssembly.instantiate(await (await fetch('blackout.wasm')).arrayBuffer(), {}));
const e = wasm.instance.exports;
const world = e.ba_new();
const alloc = (n) => e.blood_alloc(n * 4, 16) >>> 0;
const inpP = alloc(8), frameP = alloc(128), mapP = alloc(1024);
const view = (p, n) => new Float32Array(e.memory.buffer, p, n);

const mapN = e.ba_map(world, mapP, 1024);
const map = view(mapP, mapN).slice();
const MAP_W = map[0], MAP_H = map[1];

// ---- modeled static scene (shelves, furniture, architecture, lit lamps) -----
const staticScene = buildStatic(map, mapN);
const DYN_CAP = 600000; // floats; dynamic pieces rebuilt per frame
const MAX_LIGHTS = 12;

// ---- WebGPU setup -----------------------------------------------------------
const adapter = await navigator.gpu.requestAdapter();
const device = await adapter.requestDevice();
const ctx = canvas.getContext('webgpu');
const format = navigator.gpu.getPreferredCanvasFormat();
ctx.configure({ device, format, alphaMode: 'opaque' });

const staticBuf = device.createBuffer({ size: staticScene.data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
device.queue.writeBuffer(staticBuf, 0, staticScene.data);
const dynBuf = device.createBuffer({ size: DYN_CAP * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
// view_proj + cam + torch_dir + misc + fx + 12*(pos+radius) + 12*(color+intensity)
const UNI_FLOATS = 16 + 4 * 4 + MAX_LIGHTS * 8;
const uniBuf = device.createBuffer({ size: UNI_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
let depthTex = null;

const shader = device.createShaderModule({ code: /* wgsl */ `
struct Uni {
  view_proj: mat4x4<f32>,
  cam: vec4<f32>,       // xyz eye, w torch on
  torch_dir: vec4<f32>, // xyz forward, w flicker (smoothed, floored)
  misc: vec4<f32>,      // time, alert, state, aspect
  fx: vec4<f32>,        // emergency flash, monster dist, battery 0..1, exposure
  light_pos: array<vec4<f32>, ${MAX_LIGHTS}>, // xyz, w radius
  light_col: array<vec4<f32>, ${MAX_LIGHTS}>, // rgb, w intensity
};
@group(0) @binding(0) var<uniform> u: Uni;

struct VSOut {
  @builtin(position) clip: vec4<f32>,
  @location(0) world: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) color: vec3<f32>,
  @location(3) emissive: f32,
  @location(4) ndc: vec2<f32>,
  @location(5) mat: f32,
};

@vertex
fn vs(@location(0) pos: vec3<f32>, @location(1) normal: vec3<f32>,
      @location(2) color: vec3<f32>, @location(3) emissive: f32,
      @location(4) mat: f32) -> VSOut {
  var out: VSOut;
  out.world = pos;
  out.normal = normal;
  out.color = color;
  out.emissive = emissive;
  out.mat = mat;
  out.clip = u.view_proj * vec4<f32>(pos, 1.0);
  out.ndc = out.clip.xy / out.clip.w;
  return out;
}

fn hash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}

// Wrap diffuse: light bends around edges so furniture sides, chair legs and
// shelf uprights are shaded, not clipped to black.
fn wrap_diff(n: vec3<f32>, l: vec3<f32>) -> f32 {
  let w = clamp((dot(n, l) + 0.55) / 1.55, 0.0, 1.0);
  return w * w * (3.0 - 2.0 * w);
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let to_frag = in.world - u.cam.xyz;
  let dist = length(to_frag);
  let dir = to_frag / max(dist, 0.001);
  let n = normalize(in.normal);

  // Procedural materials (ids from models.js): grain / tile / paper / cloth.
  var base = in.color;
  let grain = hash(floor(in.world.xz * 24.0) + floor(in.world.yy * 24.0));
  if (in.mat > 0.5 && in.mat < 1.5) {          // wood grain
    base *= 0.84 + 0.28 * fract(sin((in.world.x + in.world.z) * 22.0 + in.world.y * 3.0) * 0.5 + 0.5);
    base *= 0.93 + grain * 0.14;
  } else if (in.mat > 1.5 && in.mat < 2.5) {   // brushed metal
    base *= 0.92 + grain * 0.16;
  } else if (in.mat > 2.5 && in.mat < 3.5) {   // paper fibre
    base *= 0.92 + grain * 0.14;
  } else if (in.mat > 3.5 && in.mat < 4.5) {   // floor tile wear
    base *= 0.82 + hash(floor(in.world.xz * 6.0)) * 0.34;
  } else if (in.mat > 4.5 && in.mat < 5.5) {   // book cloth weave
    base *= 0.90 + 0.10 * sin(in.world.y * 160.0) * sin((in.world.x + in.world.z) * 160.0);
  } else if (in.mat > 5.5) {                   // plaster / stone
    base *= 0.86 + hash(floor(in.world.xz * 9.0) + floor(in.world.yy * 9.0)) * 0.28;
  }

  // Hemisphere ambient: cool from above, warm bounce from the floor.
  let hemi = mix(vec3<f32>(0.020, 0.017, 0.014), vec3<f32>(0.048, 0.054, 0.072),
                 n.y * 0.5 + 0.5);
  var light = hemi;

  // Emergency flash: a dying fluorescent circuit somewhere overhead.
  light += vec3<f32>(0.55, 0.68, 0.85) * u.fx.x * (0.35 + 0.65 * max(n.y, 0.0));

  // Torch: wide cone + hotspot + omni spill around the player.
  if (u.cam.w > 0.5) {
    let cosang = dot(dir, normalize(u.torch_dir.xyz));
    let cone = smoothstep(0.52, 0.92, cosang);
    let hotspot = smoothstep(0.90, 0.995, cosang);
    let atten = 1.0 / (1.0 + 0.16 * dist + 0.012 * dist * dist);
    let beam = (cone * 0.85 + hotspot * 0.75) * atten * wrap_diff(n, -dir);
    let spill = 0.24 / (1.0 + 0.30 * dist + 0.09 * dist * dist)
              * (0.45 + 0.55 * wrap_diff(n, -dir));
    light += vec3<f32>(1.0, 0.85, 0.60) * (beam * 3.9 + spill) * u.torch_dir.w;
  }

  // Point lights: ceiling/desk lamps, glowing pickups, exit, monster eyes.
  for (var i = 0; i < ${MAX_LIGHTS}; i++) {
    let lp = u.light_pos[i];
    let lc = u.light_col[i];
    if (lc.w <= 0.001) { continue; }
    let lv = lp.xyz - in.world;
    let ld = length(lv);
    let fall = clamp(1.0 - ld / lp.w, 0.0, 1.0);
    let att = fall * fall / (1.0 + 0.22 * ld);
    light += lc.rgb * lc.w * att * wrap_diff(n, lv / max(ld, 0.001));
  }

  var col = base * light + base * in.emissive * 1.35;

  // Fog fades to dark blue-grey, never to a black hole.
  let fog = exp(-dist * 0.038);
  col = mix(vec3<f32>(0.010, 0.012, 0.018), col, fog);

  // Red creep at the edges when it has your scent.
  if (u.misc.y > 0.5) {
    col += vec3<f32>(0.10, 0.0, 0.0) * dot(in.ndc, in.ndc) * (0.6 + 0.4 * sin(u.misc.x * 6.0));
  }
  if (u.misc.z > 0.5 && u.misc.z < 1.5) { col = mix(col, vec3<f32>(0.25, 0.01, 0.01), 0.55); }
  if (u.misc.z > 1.5) { col = mix(col, vec3<f32>(0.30, 0.24, 0.12), 0.35); }

  // Exposure, soft highlight rolloff, gamma to the (non-sRGB) canvas.
  col *= u.fx.w;
  col = col / (1.0 + col * 0.32);
  col = pow(col, vec3<f32>(0.4545));

  let vig = 1.0 - 0.42 * dot(in.ndc, in.ndc);
  col *= vig;
  col += (hash(in.ndc * 913.7 + u.misc.x) - 0.5) * 0.012;
  return vec4<f32>(col, 1.0);
}` });

const pipeline = device.createRenderPipeline({
  layout: 'auto',
  vertex: {
    module: shader, entryPoint: 'vs',
    buffers: [
      { arrayStride: 44, attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x3' },
        { shaderLocation: 3, offset: 36, format: 'float32' },
        { shaderLocation: 4, offset: 40, format: 'float32' }] },
    ],
  },
  fragment: { module: shader, entryPoint: 'fs', targets: [{ format }] },
  primitive: { topology: 'triangle-list', cullMode: 'back' },
  depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
});
const bind = device.createBindGroup({
  layout: pipeline.getBindGroupLayout(0),
  entries: [{ binding: 0, resource: { buffer: uniBuf } }],
});

// ---- math -------------------------------------------------------------------
function viewProj(eye, yaw, pitch, aspect) {
  const f = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
  const r = [Math.cos(yaw), 0, -Math.sin(yaw)];
  const u = [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]];
  const near = 0.08, far = 80, t = 1 / Math.tan(1.15 / 2);
  const m = new Float32Array(16);
  const rows = [r, u, [-f[0], -f[1], -f[2]]];
  const scales = [t / aspect, t, far / (near - far)];
  for (let c = 0; c < 3; c++) for (let row = 0; row < 3; row++) m[c * 4 + row] = rows[row][c] * scales[row];
  for (let row = 0; row < 3; row++) {
    const d = -(rows[row][0] * eye[0] + rows[row][1] * eye[1] + rows[row][2] * eye[2]);
    m[12 + row] = d * scales[row];
  }
  m[14] += (far * near) / (near - far);
  m[3] = f[0]; m[7] = f[1]; m[11] = f[2];
  m[15] = -(f[0] * eye[0] + f[1] * eye[1] + f[2] * eye[2]);
  return { m, f };
}

// Emergency-light flash pattern: most segments dark, some buzz and die.
const segHash = (s) => { const v = Math.sin(s * 127.1) * 43758.5453; return v - Math.floor(v); };
function flashAt(t) {
  const seg = Math.floor(t / 6.3), local = t - seg * 6.3;
  if (segHash(seg) < 0.42 || local > 1.5) return 0;
  const buzz = segHash(Math.floor(local * 26) + seg * 97) > 0.38 ? 1 : 0.12;
  return buzz * Math.sin(Math.min(local / 1.5, 1) * Math.PI) * 0.55;
}

// ---- audio (all synthesized, no assets) -------------------------------------
let AC = null, master = null, noiseBuf = null;
let droneGain = null, humGain = null, breathGain = null;
function initAudio() {
  if (AC) { AC.resume(); return; }
  AC = new (window.AudioContext || window.webkitAudioContext)();
  const comp = AC.createDynamicsCompressor();
  comp.threshold.value = -18; comp.ratio.value = 6;
  master = AC.createGain(); master.gain.value = 0.9;
  master.connect(comp).connect(AC.destination);

  const len = AC.sampleRate * 2;
  noiseBuf = AC.createBuffer(1, len, AC.sampleRate);
  const d = noiseBuf.getChannelData(0);
  let brown = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    brown = (brown + 0.02 * white) / 1.02;
    d[i] = white * 0.55 + brown * 2.4; // white + brown mix, loopable enough
  }

  // Low drone: two detuned sines + sub, slow swell.
  droneGain = AC.createGain(); droneGain.gain.value = 0.045; droneGain.connect(master);
  for (const [fq, g] of [[54, 1], [54.6, 0.8], [108.3, 0.22], [27, 0.6]]) {
    const o = AC.createOscillator(); o.type = 'sine'; o.frequency.value = fq;
    const og = AC.createGain(); og.gain.value = g;
    o.connect(og).connect(droneGain); o.start();
  }
  const swell = AC.createOscillator(); swell.frequency.value = 0.07;
  const swellG = AC.createGain(); swellG.gain.value = 0.014;
  swell.connect(swellG).connect(droneGain.gain); swell.start();

  // Room air: filtered noise breathing slowly.
  const air = AC.createBufferSource(); air.buffer = noiseBuf; air.loop = true;
  const airF = AC.createBiquadFilter(); airF.type = 'bandpass'; airF.frequency.value = 420; airF.Q.value = 0.4;
  const airG = AC.createGain(); airG.gain.value = 0.016;
  air.connect(airF).connect(airG).connect(master); air.start();
  const airLfo = AC.createOscillator(); airLfo.frequency.value = 0.11;
  const airLfoG = AC.createGain(); airLfoG.gain.value = 160;
  airLfo.connect(airLfoG).connect(airF.frequency); airLfo.start();

  // Fluorescent hum, gain follows the emergency flash.
  humGain = AC.createGain(); humGain.gain.value = 0; humGain.connect(master);
  for (const [fq, g] of [[100, 1], [200, 0.45], [300, 0.16]]) {
    const o = AC.createOscillator(); o.type = 'sawtooth'; o.frequency.value = fq;
    const og = AC.createGain(); og.gain.value = g * 0.012;
    const lp = AC.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 900;
    o.connect(og).connect(lp).connect(humGain); o.start();
  }

  // Monster breath: bandpassed noise with a slow in/out LFO, gain by range.
  const br = AC.createBufferSource(); br.buffer = noiseBuf; br.loop = true; br.playbackRate.value = 0.7;
  const brF = AC.createBiquadFilter(); brF.type = 'bandpass'; brF.frequency.value = 520; brF.Q.value = 1.1;
  breathGain = AC.createGain(); breathGain.gain.value = 0;
  br.connect(brF).connect(breathGain).connect(master); br.start();
  const brLfo = AC.createOscillator(); brLfo.frequency.value = 0.42;
  const brLfoG = AC.createGain(); brLfoG.gain.value = 190;
  brLfo.connect(brLfoG).connect(brF.frequency); brLfo.start();
}
function pan(node, p) {
  if (!p || !AC.createStereoPanner) return node.connect(master);
  const pn = AC.createStereoPanner(); pn.pan.value = p;
  node.connect(pn).connect(master);
  return node;
}
function tone(freq, { dur = 0.2, vol = 0.08, type = 'sine', slide = 0, pan: p = 0, delay = 0 } = {}) {
  if (!AC) return;
  const t0 = AC.currentTime + delay;
  const o = AC.createOscillator(), g = AC.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, t0);
  if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(20, freq + slide), t0 + dur);
  g.gain.setValueAtTime(vol, t0);
  g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
  o.connect(g); pan(g, p);
  o.start(t0); o.stop(t0 + dur + 0.02);
}
function burst({ dur = 0.15, vol = 0.1, type = 'lowpass', freq = 800, q = 0.8,
                 sweep = 0, pan: p = 0, delay = 0 } = {}) {
  if (!AC) return;
  const t0 = AC.currentTime + delay;
  const src = AC.createBufferSource(); src.buffer = noiseBuf;
  src.playbackRate.value = 0.8 + Math.random() * 0.5;
  const f = AC.createBiquadFilter(); f.type = type; f.Q.value = q;
  f.frequency.setValueAtTime(freq, t0);
  if (sweep) f.frequency.exponentialRampToValueAtTime(Math.max(40, freq + sweep), t0 + dur);
  const g = AC.createGain();
  g.gain.setValueAtTime(vol, t0);
  g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
  src.connect(f).connect(g); pan(g, p);
  src.start(t0, Math.random() * 1.5); src.stop(t0 + dur + 0.02);
}
const thump = (vol, freq = 58, delay = 0) =>
  tone(freq, { dur: 0.16, vol, slide: 38 - freq, delay });
const blip = (freq, dur = 0.18, vol = 0.08, delay = 0) =>
  tone(freq, { dur, vol, type: 'triangle', delay });

// ---- input ------------------------------------------------------------------
const keys = {};
let lookDX = 0, lookDY = 0, torchEdge = 0, restartEdge = 0, playing = false;
addEventListener('keydown', (ev) => {
  keys[ev.code] = true;
  if (ev.code === 'KeyF') torchEdge = 1;
  if (ev.code === 'KeyR') restartEdge = 1;
});
addEventListener('keyup', (ev) => { keys[ev.code] = false; });
addEventListener('mousemove', (ev) => {
  if (document.pointerLockElement === canvas) { lookDX += ev.movementX; lookDY += ev.movementY; }
});
overlay.addEventListener('click', () => {
  initAudio();
  overlay.classList.add('hidden');
  hud.classList.remove('hidden');
  playing = true;
  canvas.requestPointerLock();
});
canvas.addEventListener('click', () => {
  if (playing && document.pointerLockElement !== canvas) canvas.requestPointerLock();
});

// ---- main loop ----------------------------------------------------------------
let last = performance.now(), lastFiles = 0, lastBattery = 100, heartAt = 0;
let stepPhase = 0, ended = 0, flickerSm = 1, lastTorch = 1, lastAlert = 0;
let dripAt = 6000, clangAt = 16000, lowBattAt = 0, stepSide = 1;
function resize() {
  const dpr = Math.min(devicePixelRatio || 1, 1.75);
  canvas.width = Math.floor(innerWidth * dpr);
  canvas.height = Math.floor(innerHeight * dpr);
  depthTex?.destroy();
  depthTex = device.createTexture({
    size: [canvas.width, canvas.height], format: 'depth24plus',
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
}
addEventListener('resize', resize);
resize();

function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min((now - last) / 1000, 0.05);
  last = now;
  const fwd = (keys.KeyW || keys.ArrowUp ? 1 : 0) - (keys.KeyS || keys.ArrowDown ? 1 : 0);
  const strafe = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
  const run = keys.ShiftLeft || keys.ShiftRight ? 1 : 0;
  view(inpP, 8).set([strafe, fwd, lookDX, lookDY, run, torchEdge, 0, restartEdge]);
  lookDX = lookDY = torchEdge = restartEdge = 0;
  e.ba_step(world, playing ? dt : 0, inpP, 8);
  const n = e.ba_frame(world, frameP, 128);
  const f = view(frameP, n).slice();
  const [px, py, pz, yaw, pitch, battery, files, total, state, flickerRaw,
         mdist, mx, mz, mvx, mvz, time, torch, alert, bob, moving] = f;

  // Smooth + floor the torch flicker: it should stutter, not black out.
  const flickerTgt = Math.max(flickerRaw, 0.30);
  flickerSm += (flickerTgt - flickerSm) * Math.min(1, dt * 26);
  const flash = playing ? flashAt(time) : 0;

  // Gather point lights: fixtures, pickups, exit, monster eyes. Nearest win.
  const cands = [];
  for (const L of staticScene.lamps || []) {
    const ceil = L.kind === 'ceiling';
    const wob = 0.9 + 0.1 * Math.sin(time * 13 + L.x * 7 + L.z * 3);
    cands.push({ x: L.x, y: L.y, z: L.z, r: ceil ? 10 : 6,
      col: [1, 0.80, 0.52], i: (ceil ? 1.55 : 0.95) * wob * (1 + flash * 1.6) });
  }
  const nPick = Math.max(0, (n - 22) / 4);
  for (let i = 0; i < nPick; i++) {
    const [x, z, kind, active] = f.slice(20 + i * 4, 24 + i * 4);
    if (active < 0.5) continue;
    const pulse = 0.85 + 0.3 * Math.sin(time * 3 + x);
    cands.push(kind < 0.5
      ? { x, y: 1.05, z, r: 5, col: [1, 0.62, 0.18], i: 0.95 * pulse }
      : { x, y: 0.55, z, r: 4.5, col: [0.25, 1, 0.45], i: 0.8 * pulse });
  }
  const [exitX, exitZ] = f.slice(n - 2, n);
  cands.push({ x: exitX, y: 1.7, z: exitZ, r: 8, col: [0.25, 1, 0.45],
               i: files >= total ? 1.9 : 1.15 });
  if (mdist < 11 && state === 0)
    cands.push({ x: mx, y: 1.95, z: mz, r: 4, col: [1, 0.16, 0.10], i: 0.55 });
  cands.sort((a, b) =>
    ((a.x - px) ** 2 + (a.z - pz) ** 2) - ((b.x - px) ** 2 + (b.z - pz) ** 2));

  const dyn = buildDynamic(f, n);
  const done = files >= total;

  const aspect = canvas.width / canvas.height;
  const eye = camOverride ? [camOverride[0], 1.62, camOverride[1]] : [px, py, pz];
  const { m, f: fwd3 } = viewProj(eye,
    camOverride ? camOverride[2] : yaw, camOverride ? camOverride[3] : pitch, aspect);
  const uni = new Float32Array(UNI_FLOATS);
  uni.set(m, 0);
  uni.set([eye[0], eye[1], eye[2], torch], 16);
  uni.set([fwd3[0], fwd3[1], fwd3[2], flickerSm], 20);
  uni.set([time, alert, state, aspect], 24);
  uni.set([flash, mdist, battery / 100, 0.88], 28);
  for (let i = 0; i < MAX_LIGHTS; i++) {
    const L = cands[i];
    if (L) {
      uni.set([L.x, L.y, L.z, L.r], 32 + i * 4);
      uni.set([L.col[0], L.col[1], L.col[2], L.i], 32 + MAX_LIGHTS * 4 + i * 4);
    }
  }
  device.queue.writeBuffer(uniBuf, 0, uni);
  device.queue.writeBuffer(dynBuf, 0, dyn.data);

  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [{ view: ctx.getCurrentTexture().createView(),
      clearValue: { r: 0.004, g: 0.005, b: 0.008, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
    depthStencilAttachment: { view: depthTex.createView(),
      depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bind);
  pass.setVertexBuffer(0, staticBuf);
  pass.draw(staticScene.count);
  pass.setVertexBuffer(0, dynBuf);
  pass.draw(dyn.count);
  pass.end();
  device.queue.submit([enc.finish()]);

  // HUD
  filesEl.textContent = `档案 ${files} / ${total}`;
  batteryFill.style.width = battery.toFixed(0) + '%';
  batteryFill.style.background = battery < 25 ? '#b03a2e' : '#c9a44c';
  msgEl.textContent =
    state === 1 ? '它找到你了 —— 按 R 重新开始' :
    state === 2 ? '你带着五份档案走出了档案馆 —— 按 R 再来一局' :
    done ? '档案齐了，回出口（绿光处）' :
    battery <= 0 ? '手电没电了……找绿色电池' : '';

  // Audio cues
  if (files > lastFiles) { // paper rustle + soft chime
    burst({ dur: 0.35, vol: 0.10, type: 'bandpass', freq: 2600, q: 0.7, sweep: -1400 });
    burst({ dur: 0.22, vol: 0.06, type: 'bandpass', freq: 3800, q: 0.7, delay: 0.09 });
    blip(880, 0.18, 0.05, 0.05); blip(1320, 0.28, 0.035, 0.14);
  }
  if (battery > lastBattery + 1) { // battery: click + rising blip
    burst({ dur: 0.04, vol: 0.12, type: 'highpass', freq: 2400 });
    tone(520, { dur: 0.22, vol: 0.07, type: 'triangle', slide: 420, delay: 0.05 });
  }
  lastFiles = files; lastBattery = battery;

  if (torch !== lastTorch && playing) { // torch switch click
    burst({ dur: 0.035, vol: 0.14, type: 'highpass', freq: 3000 });
    tone(torch ? 1900 : 1300, { dur: 0.05, vol: 0.03, type: 'square' });
  }
  lastTorch = torch;

  if (alert > 0.5 && lastAlert <= 0.5 && state === 0) { // it has your scent
    tone(98, { dur: 0.9, vol: 0.16, type: 'sawtooth', slide: 55 });
    tone(104, { dur: 0.9, vol: 0.13, type: 'sawtooth', slide: 58 });
    burst({ dur: 0.7, vol: 0.07, type: 'bandpass', freq: 700, q: 2, sweep: 900 });
  }
  lastAlert = alert;

  if (state !== 0 && ended !== state) {
    ended = state;
    if (state === 1) {
      burst({ dur: 0.5, vol: 0.30, type: 'lowpass', freq: 900, sweep: -600 });
      tone(220, { dur: 0.8, vol: 0.18, type: 'sawtooth', slide: -160 });
      thump(0.5, 90); thump(0.4, 64, 0.16);
    }
    if (state === 2) {
      for (const [fq, dl] of [[523, 0], [659, 0.16], [784, 0.32], [1046, 0.5]])
        blip(fq, 0.55, 0.06, dl);
    }
  }
  if (state === 0) ended = 0;

  if (AC && playing) {
    const dread = Math.max(0, 1 - mdist / 14);
    humGain.gain.setTargetAtTime(flash * 0.9, AC.currentTime, 0.03);
    breathGain.gain.setTargetAtTime(
      state === 0 ? Math.pow(dread, 1.6) * 0.14 : 0, AC.currentTime, 0.25);
    droneGain.gain.setTargetAtTime(0.04 + dread * 0.07, AC.currentTime, 0.4);
    if (state === 0) {
      if (now > heartAt) {
        heartAt = now + 1150 - dread * 720;
        if (mdist < 14) { thump(0.06 + dread * 0.30); thump(0.04 + dread * 0.2, 50, 0.17); }
      }
      if (moving > 0.5 && Math.floor(bob / Math.PI) !== stepPhase) {
        stepPhase = Math.floor(bob / Math.PI);
        stepSide = -stepSide;
        burst({ dur: run ? 0.10 : 0.13, vol: run ? 0.16 : 0.09,
                type: 'lowpass', freq: run ? 700 : 520, pan: stepSide * 0.18 });
        thump(run ? 0.09 : 0.045, 68);
      }
      if (battery < 20 && battery > 0 && torch > 0.5 && now > lowBattAt) {
        lowBattAt = now + 4200;
        blip(1560, 0.09, 0.035); blip(1560, 0.09, 0.035, 0.14);
      }
      // Ambient events: dripping water, something metal far away.
      if (now > dripAt) {
        dripAt = now + 5000 + Math.random() * 9000;
        const p = Math.random() * 1.4 - 0.7;
        tone(1150 + Math.random() * 500, { dur: 0.16, vol: 0.045, slide: -650, pan: p });
        tone(880, { dur: 0.22, vol: 0.018, slide: -420, pan: p, delay: 0.28 });
      }
      if (now > clangAt) {
        clangAt = now + 17000 + Math.random() * 24000;
        const p = Math.random() * 1.6 - 0.8;
        for (const fq of [317, 523, 891, 1244])
          tone(fq, { dur: 1.4, vol: 0.016, type: 'triangle', pan: p });
        burst({ dur: 0.08, vol: 0.03, type: 'bandpass', freq: 2400, q: 3, pan: p });
      }
    }
  }
}
requestAnimationFrame(frame);

// ?shot: skip the overlay (headless screenshot / smoke check)
if (new URLSearchParams(location.search).has('shot')) {
  overlay.classList.add('hidden');
  hud.classList.remove('hidden');
  playing = true;
}
