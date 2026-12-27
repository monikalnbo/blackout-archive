// Blackout Archive host: WebGPU renderer + input + synthesized audio.
// The game itself (maze, player, monster, battery, win/lose) lives in the
// Blood wasm module; this file only feeds it input and draws its frame.
//
// Input  inp[8]:  [strafe, forward, look_dx, look_dy, run, torch_edge,
//                  use_edge, restart_edge]
// Frame  out[20+]: header [px, py, pz, yaw, pitch, battery, files, total,
//                  state(0 play/1 caught/2 won), flicker, monster_dist,
//                  mx, mz, mvx, mvz, time, torch, alert, bob, moving]
//                  then per pickup [x, z, kind(0 file/1 battery), active],
//                  then exit [x, z].
// Map: [width, height, wall_cx, wall_cz, ...], one cell = 2 metres.

const overlay = document.getElementById('overlay');
const go = document.getElementById('go');
const hud = document.getElementById('hud');
const filesEl = document.getElementById('files');
const batteryFill = document.getElementById('batteryFill');
const msgEl = document.getElementById('msg');
const canvas = document.getElementById('game');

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

// ---- static instances: walls, floor, ceiling -------------------------------
// Instance: [x, y, z, sx, sy, sz, r, g, b, emissive]
const statics = [];
const hash = (x, z) => { const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453; return s - Math.floor(s); };
for (let i = 2; i < mapN; i += 2) {
  const cx = map[i], cz = map[i + 1];
  const v = 0.82 + hash(cx, cz) * 0.36;
  // Shelf block: dark wood-steel, slight per-cell variation.
  statics.push([cx * 2 + 1, 1.6, cz * 2 + 1, 2, 3.2, 2, 0.16 * v, 0.13 * v, 0.10 * v, 0]);
}
statics.push([MAP_W, -0.1, MAP_H, MAP_W * 2, 0.2, MAP_H * 2, 0.10, 0.09, 0.08, 0]); // floor
statics.push([MAP_W, 3.3, MAP_H, MAP_W * 2, 0.2, MAP_H * 2, 0.07, 0.07, 0.07, 0]); // ceiling

const MAX_INST = statics.length + 64;
const instData = new Float32Array(MAX_INST * 10);

// ---- WebGPU setup -----------------------------------------------------------
const adapter = await navigator.gpu.requestAdapter();
const device = await adapter.requestDevice();
const ctx = canvas.getContext('webgpu');
const format = navigator.gpu.getPreferredCanvasFormat();
ctx.configure({ device, format, alphaMode: 'opaque' });

// Unit cube, 36 verts: position + normal.
const FACES = [
  [[0, 0, 1], [-.5, -.5, .5], [.5, -.5, .5], [.5, .5, .5], [-.5, .5, .5]],
  [[0, 0, -1], [.5, -.5, -.5], [-.5, -.5, -.5], [-.5, .5, -.5], [.5, .5, -.5]],
  [[1, 0, 0], [.5, -.5, .5], [.5, -.5, -.5], [.5, .5, -.5], [.5, .5, .5]],
  [[-1, 0, 0], [-.5, -.5, -.5], [-.5, -.5, .5], [-.5, .5, .5], [-.5, .5, -.5]],
  [[0, 1, 0], [-.5, .5, .5], [.5, .5, .5], [.5, .5, -.5], [-.5, .5, -.5]],
  [[0, -1, 0], [-.5, -.5, -.5], [.5, -.5, -.5], [.5, -.5, .5], [-.5, -.5, .5]],
];
const cube = [];
for (const [n, a, b, c, d] of FACES) for (const v of [a, b, c, a, c, d]) cube.push(...v, ...n);
const cubeBuf = device.createBuffer({ size: cube.length * 4, usage: GPUBufferUsage.VERTEX, mappedAtCreation: true });
new Float32Array(cubeBuf.getMappedRange()).set(cube);
cubeBuf.unmap();

const instBuf = device.createBuffer({ size: instData.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
const uniBuf = device.createBuffer({ size: 112, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
let depthTex = null;

const shader = device.createShaderModule({ code: /* wgsl */ `
struct Uni {
  view_proj: mat4x4<f32>,
  cam: vec4<f32>,       // xyz eye, w torch on
  torch_dir: vec4<f32>, // xyz forward, w flicker
  misc: vec4<f32>,      // time, alert, state, aspect
};
@group(0) @binding(0) var<uniform> u: Uni;

struct VSOut {
  @builtin(position) clip: vec4<f32>,
  @location(0) world: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) color: vec3<f32>,
  @location(3) emissive: f32,
  @location(4) ndc: vec2<f32>,
};

@vertex
fn vs(@location(0) pos: vec3<f32>, @location(1) normal: vec3<f32>,
      @location(2) ipos: vec3<f32>, @location(3) iscale: vec3<f32>,
      @location(4) icolor: vec4<f32>) -> VSOut {
  var out: VSOut;
  let world = ipos + pos * iscale;
  out.world = world;
  out.normal = normal;
  out.color = icolor.rgb;
  out.emissive = icolor.a;
  out.clip = u.view_proj * vec4<f32>(world, 1.0);
  out.ndc = out.clip.xy / out.clip.w;
  return out;
}

fn hash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let to_frag = in.world - u.cam.xyz;
  let dist = length(to_frag);
  let dir = to_frag / max(dist, 0.001);
  let n = normalize(in.normal);

  var light = vec3<f32>(0.012, 0.013, 0.018); // near-black ambient
  if (u.cam.w > 0.5) {
    let cone = smoothstep(0.72, 0.94, dot(dir, normalize(u.torch_dir.xyz)));
    let atten = 1.0 / (1.0 + 0.055 * dist + 0.030 * dist * dist);
    let diffuse = max(dot(n, -dir), 0.0) * 0.85 + 0.15;
    light += vec3<f32>(1.0, 0.86, 0.62) * cone * atten * diffuse * 2.6 * u.torch_dir.w;
  }
  var col = in.color * light + in.color * in.emissive;
  col *= exp(-dist * 0.045); // darkness eats distance

  // Vignette + film grain; red creep when it has your scent.
  let vig = 1.0 - 0.55 * dot(in.ndc, in.ndc);
  col *= vig;
  col += (hash(in.ndc * 913.7 + u.misc.x) - 0.5) * 0.018;
  if (u.misc.y > 0.5) {
    col += vec3<f32>(0.10, 0.0, 0.0) * dot(in.ndc, in.ndc) * (0.6 + 0.4 * sin(u.misc.x * 6.0));
  }
  if (u.misc.z > 0.5 && u.misc.z < 1.5) { col = mix(col, vec3<f32>(0.25, 0.01, 0.01), 0.55); }
  if (u.misc.z > 1.5) { col = mix(col, vec3<f32>(0.30, 0.24, 0.12), 0.35); }
  return vec4<f32>(col, 1.0);
}` });

const pipeline = device.createRenderPipeline({
  layout: 'auto',
  vertex: {
    module: shader, entryPoint: 'vs',
    buffers: [
      { arrayStride: 24, attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' }] },
      { arrayStride: 40, stepMode: 'instance', attributes: [
        { shaderLocation: 2, offset: 0, format: 'float32x3' },
        { shaderLocation: 3, offset: 12, format: 'float32x3' },
        { shaderLocation: 4, offset: 24, format: 'float32x4' }] },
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
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  const near = 0.08, far = 80, t = 1 / Math.tan(1.15 / 2);
  const m = new Float32Array(16);
  // view rows dotted into projection (column-major out)
  const rows = [r, u, [-f[0], -f[1], -f[2]]];
  const scales = [t / aspect, t, far / (near - far)];
  for (let c = 0; c < 3; c++) for (let row = 0; row < 3; row++) m[c * 4 + row] = rows[row][c] * scales[row];
  for (let row = 0; row < 3; row++) {
    const d = -(rows[row][0] * eye[0] + rows[row][1] * eye[1] + rows[row][2] * eye[2]);
    m[12 + row] = d * scales[row];
  }
  m[14] += (far * near) / (near - far);
  m[11] = -1;
  return { m, f };
}

// ---- audio (all synthesized, no assets) -------------------------------------
let AC = null, droneGain = null;
function initAudio() {
  if (AC) return;
  AC = new (window.AudioContext || window.webkitAudioContext)();
  droneGain = AC.createGain(); droneGain.gain.value = 0.05; droneGain.connect(AC.destination);
  for (const fq of [54, 54.6, 108.3]) {
    const o = AC.createOscillator(); o.type = 'sine'; o.frequency.value = fq;
    const g = AC.createGain(); g.gain.value = fq > 100 ? 0.25 : 1;
    o.connect(g).connect(droneGain); o.start();
  }
  const len = AC.sampleRate * 2, buf = AC.createBuffer(1, len, AC.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  const noise = AC.createBufferSource(); noise.buffer = buf; noise.loop = true;
  const lp = AC.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 220;
  const ng = AC.createGain(); ng.gain.value = 0.35;
  noise.connect(lp).connect(ng).connect(droneGain); noise.start();
}
function thump(vol, freq = 58) {
  if (!AC) return;
  const o = AC.createOscillator(), g = AC.createGain();
  o.type = 'sine'; o.frequency.setValueAtTime(freq, AC.currentTime);
  o.frequency.exponentialRampToValueAtTime(38, AC.currentTime + 0.14);
  g.gain.setValueAtTime(vol, AC.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, AC.currentTime + 0.16);
  o.connect(g).connect(AC.destination); o.start(); o.stop(AC.currentTime + 0.18);
}
function blip(freq, dur = 0.18, vol = 0.08) {
  if (!AC) return;
  const o = AC.createOscillator(), g = AC.createGain();
  o.type = 'triangle'; o.frequency.value = freq;
  g.gain.setValueAtTime(vol, AC.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, AC.currentTime + dur);
  o.connect(g).connect(AC.destination); o.start(); o.stop(AC.currentTime + dur);
}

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
let last = performance.now(), lastFiles = 0, lastBattery = 100, heartAt = 0, stepPhase = 0, ended = 0;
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
  const [px, py, pz, yaw, pitch, battery, files, total, state, flicker,
         mdist, mx, mz, mvx, mvz, time, torch, alert, bob, moving] = f;

  // instances
  let count = 0;
  const push = (x, y, z, sx, sy, sz, r, g, b, em) => {
    instData.set([x, y, z, sx, sy, sz, r, g, b, em], count * 10); count++;
  };
  for (const s of statics) push(...s);
  for (let i = 20; i + 3 < n - 2; i += 4) {
    const [x, z, kind, active] = [f[i], f[i + 1], f[i + 2], f[i + 3]];
    if (!active) continue;
    if (kind === 0) {
      push(x, 0.75, z, 1.25, 1.5, 0.62, 0.13, 0.14, 0.15, 0);
      push(x, 1.12, z, 0.95, 0.16, 0.68, 1.0, 0.62, 0.18, 0.55 + 0.3 * Math.sin(time * 3 + x));
    } else {
      push(x, 0.32, z, 0.26, 0.64, 0.26, 0.2, 0.9, 0.35, 0.5);
    }
  }
  const exitX = f[n - 2], exitZ = f[n - 1];
  const done = files >= total;
  push(exitX, 1.3, exitZ, 1.7, 2.6, 0.24, 0.10, 0.16, 0.12, done ? 0.25 : 0.03);
  push(exitX, 2.78, exitZ, 1.1, 0.3, 0.28, 0.2, 1.0, 0.45, done ? 1.4 : 0.45);
  // the thing: tall, near-black, red eyes, swaying
  const sway = Math.sin(time * 1.7) * 0.06;
  const pxn = -mvz, pzn = mvx;
  push(mx + sway * pxn, 1.35, mz + sway * pzn, 0.82, 2.7, 0.82, 0.015, 0.015, 0.02, 0);
  push(mx + sway * pxn, 2.92, mz + sway * pzn, 0.46, 0.5, 0.46, 0.02, 0.02, 0.025, 0);
  for (const s of [-1, 1]) {
    push(mx + mvx * 0.26 + pxn * 0.11 * s + sway * pxn, 2.98,
         mz + mvz * 0.26 + pzn * 0.11 * s + sway * pzn,
         0.07, 0.07, 0.07, 1.0, 0.05, 0.03, 2.2);
    push(mx + pxn * 0.55 * s, 1.15, mz + pzn * 0.55 * s, 0.16, 2.3, 0.16, 0.015, 0.015, 0.02, 0);
  }

  const aspect = canvas.width / canvas.height;
  const { m, f: fwd3 } = viewProj([px, py, pz], yaw, pitch, aspect);
  const uni = new Float32Array(28);
  uni.set(m, 0);
  uni.set([px, py, pz, torch], 16);
  uni.set([fwd3[0], fwd3[1], fwd3[2], flicker], 20);
  uni.set([time, alert, state, aspect], 24);
  device.queue.writeBuffer(uniBuf, 0, uni);
  device.queue.writeBuffer(instBuf, 0, instData, 0, count * 10);

  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [{ view: ctx.getCurrentTexture().createView(),
      clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
    depthStencilAttachment: { view: depthTex.createView(),
      depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bind);
  pass.setVertexBuffer(0, cubeBuf);
  pass.setVertexBuffer(1, instBuf);
  pass.draw(36, count);
  pass.end();
  device.queue.submit([enc.finish()]);

  // HUD + audio cues
  filesEl.textContent = `档案 ${files} / ${total}`;
  batteryFill.style.width = battery.toFixed(0) + '%';
  batteryFill.style.background = battery < 25 ? '#b03a2e' : '#c9a44c';
  if (files > lastFiles) { blip(880); blip(1320, 0.25, 0.05); }
  if (battery > lastBattery + 1) blip(520);
  lastFiles = files; lastBattery = battery;
  msgEl.textContent =
    state === 1 ? '它找到你了 —— 按 R 重新开始' :
    state === 2 ? '你带着五份档案走出了档案馆 —— 按 R 再来一局' :
    done ? '档案齐了，回出口（绿光处）' :
    battery <= 0 ? '手电没电了……找绿色电池' : '';
  if (state !== 0 && ended !== state) {
    ended = state;
    if (state === 1) { thump(0.5, 90); blip(140, 0.7, 0.16); }
    if (state === 2) { blip(660, 0.4); blip(990, 0.6, 0.06); }
  }
  if (state === 0) ended = 0;
  if (AC && playing && state === 0) {
    const dread = Math.max(0, 1 - mdist / 14);
    if (now > heartAt) {
      heartAt = now + 1150 - dread * 720;
      if (mdist < 14) { thump(0.06 + dread * 0.30); setTimeout(() => thump(0.04 + dread * 0.2, 50), 170); }
    }
    if (moving > 0.5 && Math.floor(bob / Math.PI) !== stepPhase) {
      stepPhase = Math.floor(bob / Math.PI);
      thump(run ? 0.10 : 0.05, 70);
    }
    droneGain.gain.value = 0.04 + dread * 0.07;
  }
}
requestAnimationFrame(frame);
