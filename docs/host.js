// Blackout Archive host: the thinnest possible shell around the Blood
// wasm module. Modeling, furnishing, animation, matrices, light
// selection, torch flicker and audio synthesis all live in src/*.blood;
// this file only does WebGPU setup, one mesh upload, per-frame small
// buffer reads, multi-pass rendering (shadow -> scene -> post),
// keyboard/mouse + pointer lock, DOM HUD, and PCM playback.
//
// Blood API used here:
//   ba_new() -> handle
//   ba_mesh_len(h) -> floats; ba_mesh(h, ptr, len) copies all vertices
//     once (11 floats/vertex [x,y,z,nx,ny,nz,r,g,b,em,mat], static and
//     dynamic parts in one buffer)
//   ba_step(h, dt, inpPtr, 9) -> draw count
//     inp = [strafe, forward, look_dx, look_dy, run, torch_edge,
//            use_edge, restart_edge, aspect]
//   ba_read(h, which, ptr, cap) -> floats written
//     0 globals(64) 1 mats(16/matrix) 2 draws(4: [first,count,mat,glow])
//     3 lights(96)  4 events(4: [code,pan,vol,delay], drained on read)
//   ba_pcm_len(kind) / ba_pcm(kind, ptr, cap): mono f32 PCM at 44100 Hz,
//     synthesized in Blood; event codes are PCM kinds. Loops: 0 drone,
//     1 air, 2 hum, 3 breath.
// globals[44..47] are the loop gains [hum, breath, drone, air];
// globals[35] is the HUD message code. Layout details: shaders/*.wgsl.
// ?shot skips the overlay (headless screenshot / smoke check).

const overlay = document.getElementById('overlay');
const go = document.getElementById('go');
const hud = document.getElementById('hud');
const filesEl = document.getElementById('files');
const goalEl = document.getElementById('goal');
const mapWrap = document.getElementById('mapWrap');
const minimap = document.getElementById('minimap');
const mctx = minimap.getContext('2d');
const batteryFill = document.getElementById('batteryFill');
const msgEl = document.getElementById('msg');
const canvas = document.getElementById('game');
const shot = new URLSearchParams(location.search).has('shot');
if (shot) {
  overlay.classList.add('hidden');
  hud.classList.remove('hidden');
}

if (!navigator.gpu) {
  go.textContent = '此浏览器不支持 WebGPU，请用最新版 Chrome / Edge 打开';
  throw new Error('no webgpu');
}

// ---- Blood module + one-time mesh -------------------------------------------
const [wasm, shadowCode, sceneCode, postCode] = await Promise.all([
  WebAssembly.instantiateStreaming(fetch('blackout.wasm'), {})
    .catch(async () => WebAssembly.instantiate(
      await (await fetch('blackout.wasm')).arrayBuffer(), {})),
  fetch('shaders/shadow.wgsl').then((r) => r.text()),
  fetch('shaders/scene.wgsl').then((r) => r.text()),
  fetch('shaders/post.wgsl').then((r) => r.text()),
]);
const e = wasm.instance.exports;
const randSeed = () => ((Date.now() ^ (Math.random() * 0xffffffff)) >>> 0) || 1;
const world = e.ba_new_seed ? e.ba_new_seed(randSeed()) : e.ba_new();
const alloc = (floats) => e.blood_alloc(floats * 4, 16) >>> 0;
const view = (p, n) => new Float32Array(e.memory.buffer, p, n);
// Growable wasm scratch (pointers stay valid if memory grows; views don't).
const scratch = (floats) => ({ ptr: alloc(floats), cap: floats });
const ensure = (s, floats) => { if (floats > s.cap) { s.ptr = alloc(floats); s.cap = floats; } };
const inpS = scratch(9), globalsS = scratch(64), lightsS = scratch(96);
const matsS = scratch(16 * 1024), drawsS = scratch(4 * 1024), eventsS = scratch(4 * 256);

const mapS = scratch(1024), frameS = scratch(128);
const mapN = e.ba_map(world, mapS.ptr, 1024);
const mapRaw = view(mapS.ptr, mapN).slice();
const MAP_W = mapRaw[0] | 0, MAP_H = mapRaw[1] | 0;
const mapWalls = new Uint8Array(MAP_W * MAP_H);
for (let i = 2; i + 1 < mapN; i += 2) {
  const cx = mapRaw[i] | 0, cz = mapRaw[i + 1] | 0;
  if (cx >= 0 && cz >= 0 && cx < MAP_W && cz < MAP_H) mapWalls[cz * MAP_W + cx] = 1;
}
e.blood_free?.(mapS.ptr, 1024 * 4, 16);

// Dynamic parts only at startup (~8.5k verts); static chunks stream incrementally.
const dynFloats = e.ba_dyn_len(world);
const dynS = scratch(dynFloats);
e.ba_dyn_mesh(world, dynS.ptr, dynFloats);
const dynData = view(dynS.ptr, dynFloats).slice();
const dynVerts = Math.floor(dynFloats / 13);
e.blood_free?.(dynS.ptr, dynFloats * 4, 16);
e.ba_mesh_drop(world);

// ---- WebGPU setup -------------------------------------------------------------
const adapter = await navigator.gpu.requestAdapter();
const device = await adapter.requestDevice();
device.addEventListener('uncapturederror', (ev) => {
  if (!document.body.dataset.gpuerr) {
    document.body.dataset.gpuerr = ev.error.message;
    console.error(ev.error.message);
  }
});
const ctx = canvas.getContext('webgpu');
const format = navigator.gpu.getPreferredCanvasFormat();
ctx.configure({ device, format, alphaMode: 'opaque' });

const meshBuf = device.createBuffer({
  size: dynData.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
device.queue.writeBuffer(meshBuf, 0, dynData);

// Streamed static chunks: 1 chunk uploaded per frame, CPU memory reclaimed immediately.
const TOTAL_CHUNKS = e.ba_chunk_count();
const chunks = []; // { buf, verts, z0, z1 }
const boundsS = scratch(2);
function streamNextChunk() {
  if (chunks.length >= TOTAL_CHUNKS) return;
  const idx = chunks.length;
  const floats = e.ba_chunk_build(world, idx, boundsS.ptr, 2);
  const b = view(boundsS.ptr, 2);
  const z0 = b[0], z1 = b[1];
  const tmpPtr = alloc(floats);
  e.ba_chunk_copy(world, tmpPtr, floats);
  const data = view(tmpPtr, floats).slice();
  e.blood_free?.(tmpPtr, floats * 4, 16);
  e.ba_chunk_drop(world);
  const buf = device.createBuffer({
    size: data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(buf, 0, data);
  chunks.push({ buf, verts: Math.floor(floats / 13), z0, z1 });
}
streamNextChunk(); // Chunk 0 (spawn area) ready on frame 1.

// globals(64) + lights(96) in one uniform buffer, forwarded verbatim.
const uniBuf = device.createBuffer({
  size: 160 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
const postUniBuf = device.createBuffer({
  size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

// Per-draw model uniforms via dynamic offsets: 80-byte struct, 256 stride.
const MODEL_STRIDE = 256;
let modelCap = 1024, modelBuf = null, shadowModelBind = null, sceneModelBind = null;
const modelStaging = () => new Float32Array(modelCap * (MODEL_STRIDE / 4));
let modelData = modelStaging();

const vertexLayout = [{ arrayStride: 52, attributes: [
  { shaderLocation: 0, offset: 0, format: 'float32x3' },
  { shaderLocation: 1, offset: 12, format: 'float32x3' },
  { shaderLocation: 2, offset: 24, format: 'float32x3' },
  { shaderLocation: 3, offset: 36, format: 'float32' },
  { shaderLocation: 4, offset: 40, format: 'float32' },
  { shaderLocation: 5, offset: 44, format: 'float32x2' }] }];

// Dynamic offsets need an explicit layout; 'auto' layouts never have them.
const uniLayout = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
    buffer: { type: 'uniform' } }] });
const sceneUniLayout = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
    buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPUShaderStage.FRAGMENT,
    texture: { sampleType: 'depth' } },
  { binding: 2, visibility: GPUShaderStage.FRAGMENT,
    sampler: { type: 'comparison' } },
  { binding: 3, visibility: GPUShaderStage.FRAGMENT,
    texture: { viewDimension: '2d-array' } },
  { binding: 4, visibility: GPUShaderStage.FRAGMENT,
    sampler: {} }] });
const modelLayout = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
    buffer: { type: 'uniform', hasDynamicOffset: true } }] });
const shadowPipe = device.createRenderPipeline({
  label: 'shadow',
  layout: device.createPipelineLayout({ bindGroupLayouts: [uniLayout, modelLayout] }),
  vertex: { module: device.createShaderModule({ code: shadowCode }),
            entryPoint: 'vs', buffers: vertexLayout },
  primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'cw' },
  depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' },
});
const sceneModule = device.createShaderModule({ code: sceneCode });
const scenePipe = device.createRenderPipeline({
  label: 'scene',
  layout: device.createPipelineLayout({ bindGroupLayouts: [sceneUniLayout, modelLayout] }),
  vertex: { module: sceneModule, entryPoint: 'vs', buffers: vertexLayout },
  fragment: { module: sceneModule,
              entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
  primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'cw' },
  depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
});
const postModule = device.createShaderModule({ code: postCode });
const postPipe = device.createRenderPipeline({
  label: 'post',
  layout: 'auto',
  vertex: { module: postModule, entryPoint: 'vs' },
  fragment: { module: postModule,
              entryPoint: 'fs', targets: [{ format }] },
  primitive: { topology: 'triangle-list' },
});

// ---- Blood-generated 2D texture array (256x256 RGBA8 x 8 layers) ----------
let texArr = null, texSampler = null;
try {
  const texSize = e.ba_tex_size(), texLayers = e.ba_tex_layers(), texLen = e.ba_tex_len();
  const texScratch = e.blood_alloc(texLen, 4) >>> 0;
  texArr = device.createTexture({
    size: [texSize, texSize, texLayers], format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  for (let layer = 0; layer < texLayers; layer++) {
    e.ba_tex(layer, texScratch, texLen);
    const px = new Uint8Array(e.memory.buffer, texScratch, texLen);
    device.queue.writeTexture(
      { texture: texArr, origin: [0, 0, layer] }, px,
      { bytesPerRow: texSize * 4 }, [texSize, texSize, 1]);
  }
  texSampler = device.createSampler({
    magFilter: 'linear', minFilter: 'linear',
    addressModeU: 'repeat', addressModeV: 'repeat' });
  e.blood_free?.(texScratch, texLen, 4);
} catch (err) {
  msgEl.textContent = 'TEX ERR: ' + err;
  throw err;
}

// Torch shadow map: fixed 1024, independent of canvas size.
const shadowTex = device.createTexture({
  size: [1024, 1024], format: 'depth32float',
  usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
const shadowBind = device.createBindGroup({
  layout: uniLayout,
  entries: [{ binding: 0, resource: { buffer: uniBuf } }] });
const sceneBind = device.createBindGroup({
  layout: sceneUniLayout,
  entries: [
    { binding: 0, resource: { buffer: uniBuf } },
    { binding: 1, resource: shadowTex.createView() },
    { binding: 2, resource: device.createSampler({ compare: 'less' }) },
    { binding: 3, resource: texArr.createView({ dimension: '2d-array' }) },
    { binding: 4, resource: texSampler }] });

function ensureModelCapacity(draws) {
  if (modelBuf && draws <= modelCap) return;
  while (modelCap < draws) modelCap *= 2;
  modelBuf?.destroy();
  modelBuf = device.createBuffer({
    size: modelCap * MODEL_STRIDE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  modelData = modelStaging();
  const entry = [{ binding: 0, resource: { buffer: modelBuf, size: MODEL_STRIDE } }];
  shadowModelBind = device.createBindGroup(
    { layout: modelLayout, entries: entry });
  sceneModelBind = device.createBindGroup(
    { layout: modelLayout, entries: entry });
}
ensureModelCapacity(1);

// Offscreen HDR scene target + depth, rebuilt on resize / pace tier change.
const DPR_LADDER = [1.25, 1.0, 0.85, 0.70, 0.55];
let dprIdx = 0;
let sceneTex = null, sceneDepth = null, postBind = null;
const postSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
function resize() {
  const dpr = Math.min(devicePixelRatio || 1, DPR_LADDER[dprIdx]);
  canvas.width = Math.max(1, Math.floor(innerWidth * dpr));
  canvas.height = Math.max(1, Math.floor(innerHeight * dpr));
  sceneTex?.destroy(); sceneDepth?.destroy();
  sceneTex = device.createTexture({
    size: [canvas.width, canvas.height], format: 'rgba16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  sceneDepth = device.createTexture({
    size: [canvas.width, canvas.height], format: 'depth24plus',
    usage: GPUTextureUsage.RENDER_ATTACHMENT });
  postBind = device.createBindGroup({
    layout: postPipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: sceneTex.createView() },
      { binding: 1, resource: postSampler },
      { binding: 2, resource: { buffer: postUniBuf } }] });
}
addEventListener('resize', resize);
resize();

// ---- audio: play Blood-synthesized PCM, nothing synthesized here ------------
let AC = null, master = null;
const pcmCache = new Map(); // kind -> AudioBuffer, filled lazily
const loopGains = {};       // kind -> GainNode for the 4 loops
// Loop kind -> globals gain index: hum[44] breath[45] drone[46] air[47].
const LOOP_GAIN_AT = { 0: 46, 1: 47, 2: 44, 3: 45 };
function pcmBuffer(kind) {
  let buf = pcmCache.get(kind);
  if (buf) return buf;
  const len = e.ba_pcm_len(kind);
  if (!len) return null;
  const s = scratch(len);
  const n = e.ba_pcm(kind, s.ptr, len);
  buf = AC.createBuffer(1, n, 44100);
  buf.copyToChannel(view(s.ptr, n).slice(), 0);
  pcmCache.set(kind, buf);
  return buf;
}
function initAudio() {
  if (AC) { AC.resume(); return; }
  AC = new (window.AudioContext || window.webkitAudioContext)();
  const comp = AC.createDynamicsCompressor();
  comp.threshold.value = -18; comp.ratio.value = 6;
  master = AC.createGain(); master.gain.value = 0.9;
  master.connect(comp).connect(AC.destination);
  for (const kind of [0, 1, 2, 3]) {
    const buf = pcmBuffer(kind);
    if (!buf) continue;
    const src = AC.createBufferSource(); src.buffer = buf; src.loop = true;
    const g = AC.createGain(); g.gain.value = 0;
    src.connect(g).connect(master); src.start();
    loopGains[kind] = g;
  }
}
function playEvent(code, pan, vol, delay) {
  const buf = pcmBuffer(code | 0);
  if (!buf) return;
  const src = AC.createBufferSource(); src.buffer = buf;
  const g = AC.createGain(); g.gain.value = vol;
  src.connect(g);
  if (pan && AC.createStereoPanner) {
    const pn = AC.createStereoPanner();
    pn.pan.value = Math.max(-1, Math.min(1, pan));
    g.connect(pn).connect(master);
  } else g.connect(master);
  src.start(AC.currentTime + Math.max(0, delay));
}

// ---- input --------------------------------------------------------------------
const keys = {};
const GAME_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyE', 'KeyM', 'KeyR',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Space', 'ShiftLeft', 'ShiftRight',
]);
let lookDX = 0, lookDY = 0, torchEdge = 0, useEdge = 0, restartEdge = 0, playing = false;
addEventListener('keydown', (ev) => {
  if (playing && !ev.metaKey && !ev.ctrlKey && !ev.altKey && GAME_KEYS.has(ev.code)) {
    ev.preventDefault();
  }
  keys[ev.code] = true;
  if (ev.repeat) return;
  if (ev.code === 'KeyF') torchEdge = 1;
  if (ev.code === 'KeyE' || ev.code === 'Space') useEdge = 1;
  if (ev.code === 'KeyM') mapWrap.classList.toggle('hidden');
  if (ev.code === 'KeyR') location.reload();
});
addEventListener('keyup', (ev) => { keys[ev.code] = false; });
addEventListener('blur', () => { for (const k in keys) keys[k] = false; });
addEventListener('mousemove', (ev) => {
  if (document.pointerLockElement === canvas) { lookDX += ev.movementX; lookDY += ev.movementY; }
});
function lockPointer() {
  try {
    const p = canvas.requestPointerLock({ unadjustedMovement: true });
    if (p && p.catch) p.catch(() => canvas.requestPointerLock());
  } catch {
    canvas.requestPointerLock();
  }
}
overlay.addEventListener('click', () => {
  initAudio();
  overlay.classList.add('hidden');
  hud.classList.remove('hidden');
  playing = true;
  canvas.focus();
  lockPointer();
});
canvas.addEventListener('click', () => {
  if (playing && document.pointerLockElement !== canvas) {
    canvas.focus();
    lockPointer();
  }
});

// ---- HUD ----------------------------------------------------------------------
const MSG = ['', '它找到你了 —— 按 R 重新开始',
  '你带着五份档案走出了档案馆 —— 按 R 再来一局',
  '档案齐了，回出口（绿光处）', '手电没电了……找绿色电池'];
let hudFiles = '', hudGoal = '', hudBattery = -1, hudMsg = null;
function updateHud(g) {
  const f = g[32] | 0, tot = g[33] | 0;
  const files = `${f} / ${tot}`;
  if (files !== hudFiles) { hudFiles = files; filesEl.textContent = `档案 ${files}`; }
  const goal = f >= tot
    ? '档案已集齐！前往绿色出口逃离'
    : '寻找琥珀色发光档案柜 · 绿色电池充能';
  if (goal !== hudGoal) { hudGoal = goal; goalEl.textContent = goal; }
  const battery = Math.round(Math.max(0, Math.min(100, g[34])));
  if (battery !== hudBattery) {
    hudBattery = battery;
    batteryFill.style.width = battery + '%';
    batteryFill.style.background = battery < 25 ? '#b03a2e' : '#c9a44c';
  }
  const msg = document.body.dataset.gpuerr || document.body.dataset.shadererr || MSG[g[35] | 0] || '';
  if (msg !== hudMsg) { hudMsg = msg; msgEl.textContent = msg; }
}

let mapBase = null;
function drawMinimap(g) {
  if (mapWrap.classList.contains('hidden')) return;
  const cw = minimap.width / MAP_W, ch = minimap.height / MAP_H;
  if (!mapBase) {
    mapBase = document.createElement('canvas');
    mapBase.width = minimap.width;
    mapBase.height = minimap.height;
    const bctx = mapBase.getContext('2d');
    bctx.fillStyle = '#07090d';
    bctx.fillRect(0, 0, minimap.width, minimap.height);
    for (let cz = 0; cz < MAP_H; cz++) {
      const py = (MAP_H - 1 - cz) * ch;
      for (let cx = 0; cx < MAP_W; cx++) {
        bctx.fillStyle = mapWalls[cz * MAP_W + cx] ? '#1b202a' : '#0e1218';
        bctx.fillRect(cx * cw, py, cw - 0.5, ch - 0.5);
      }
    }
  }
  mctx.drawImage(mapBase, 0, 0);
  const fn = e.ba_frame(world, frameS.ptr, 128);
  const f = view(frameS.ptr, fn);
  const sx = minimap.width / (MAP_W * 2), sz = minimap.height / (MAP_H * 2);
  const mapY = (z) => minimap.height - z * sz;
  const pulse = 0.65 + 0.35 * Math.sin(g[24] * 4);
  for (let i = 20; i + 3 < fn - 2; i += 4) {
    if (f[i + 3] < 0.5) continue;
    const x = f[i] * sx, z = mapY(f[i + 1]);
    if (f[i + 2] < 0.5) {
      mctx.fillStyle = `rgba(255, 168, 48, ${pulse.toFixed(2)})`;
      mctx.beginPath(); mctx.arc(x, z, 3.2, 0, Math.PI * 2); mctx.fill();
    } else {
      mctx.fillStyle = '#38d96c';
      mctx.fillRect(x - 2, z - 2, 4, 4);
    }
  }
  const ex = f[fn - 2] * sx, ez = mapY(f[fn - 1]);
  mctx.strokeStyle = g[32] >= g[33] ? '#4eff88' : '#2c8c4c';
  mctx.lineWidth = 1.6;
  mctx.strokeRect(ex - 4, ez - 4, 8, 8);
  if (g[25] > 0.5 || g[43] > 0.45) {
    mctx.fillStyle = `rgba(230, 45, 35, ${(0.5 + 0.5 * Math.sin(g[24] * 9)).toFixed(2)})`;
    mctx.beginPath(); mctx.arc(g[41] * sx, mapY(g[42]), 3.2, 0, Math.PI * 2); mctx.fill();
  }
  const px = g[36] * sx, pz = mapY(g[38]), yaw = g[39];
  mctx.save();
  mctx.translate(px, pz);
  mctx.rotate(yaw);
  mctx.fillStyle = '#f2ece0';
  mctx.beginPath();
  mctx.moveTo(0, -4.5);
  mctx.lineTo(3.2, 3.5);
  mctx.lineTo(-3.2, 3.5);
  mctx.closePath();
  mctx.fill();
  mctx.restore();
}

// Frustum AABB test (from hell-house): skips chunks behind camera or outside shadow cone.
function seen(m, lo, hi) {
  let out = 63;
  for (let i = 0; i < 8 && out; i++) {
    const x = i & 1 ? hi[0] : lo[0], y = i & 2 ? hi[1] : lo[1], z = i & 4 ? hi[2] : lo[2];
    const X = m[0] * x + m[4] * y + m[8] * z + m[12];
    const Y = m[1] * x + m[5] * y + m[9] * z + m[13];
    const Z = m[2] * x + m[6] * y + m[10] * z + m[14];
    const W = m[3] * x + m[7] * y + m[11] * z + m[15];
    out &= (X < -W) | (X > W) << 1 | (Y < -W) << 2 | (Y > W) << 3 | (Z < 0) << 4 | (Z > W) << 5;
  }
  return !out;
}

// GPU frame pacing: automatically scales DPR down if GPU work > 14.5 ms.
const paceBusy = [];
let paceFrames = 0, paceLate = 0, paceCalm = 0, paceWait = 20, paceIdleFrom = 0, gpuInFlight = false;
function paceTick(gap, gpuStart) {
  if (!gpuInFlight) {
    gpuInFlight = true;
    device.queue.onSubmittedWorkDone().then(() => {
      gpuInFlight = false;
      const n = performance.now(), ms = n - Math.max(gpuStart, paceIdleFrom);
      paceIdleFrom = n;
      if (paceBusy.length < 90) paceBusy.push(ms);
    }, () => { gpuInFlight = false; });
  }
  if (gap > 250) { paceWait = 20; return; }
  if (paceWait > 0) { paceWait--; paceBusy.length = 0; return; }
  paceFrames++;
  if (gap > 22) paceLate++;
  if (paceFrames < 45) return;
  const ms = paceBusy.length > 10 ? paceBusy.slice().sort((a, b) => a - b)[Math.floor(paceBusy.length * 0.7)] : NaN;
  const behind = paceLate / paceFrames;
  paceBusy.length = 0; paceFrames = paceLate = 0;
  if ((ms > 14.5 || behind > 0.5) && dprIdx < DPR_LADDER.length - 1) {
    dprIdx++; paceCalm = 0; paceWait = 20; resize();
  } else if (ms < 10.0 && behind < 0.1 && dprIdx > 0) {
    if (++paceCalm >= 5) { dprIdx--; paceCalm = 0; paceWait = 20; resize(); }
  } else {
    paceCalm = 0;
  }
}

// ---- main loop ------------------------------------------------------------------
const uniData = new Float32Array(160);
const postData = new Float32Array(4);
let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  try { frameInner(now); } catch (err) { document.body.dataset.frameerr = String(err && err.stack || err); }
}
function frameInner(now) {
  const gap = now - last;
  const dt = Math.min(gap / 1000, 0.05);
  last = now;
  const aspect = canvas.width / canvas.height;
  const fwd = (keys.KeyW || keys.ArrowUp ? 1 : 0) - (keys.KeyS || keys.ArrowDown ? 1 : 0);
  const strafe = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
  const run = keys.ShiftLeft || keys.ShiftRight ? 1 : 0;
  view(inpS.ptr, 9).set([strafe, fwd, lookDX, lookDY, run,
                          torchEdge, useEdge, restartEdge, aspect]);
  lookDX = lookDY = torchEdge = useEdge = restartEdge = 0;

  const draws = e.ba_step(world, playing ? dt : 0, inpS.ptr, 9);
  ensure(matsS, draws * 16); ensure(drawsS, draws * 4);
  e.ba_read(world, 0, globalsS.ptr, 64);
  e.ba_read(world, 3, lightsS.ptr, 96);
  const matFloats = e.ba_read(world, 1, matsS.ptr, matsS.cap);
  e.ba_read(world, 2, drawsS.ptr, drawsS.cap);
  const eventFloats = e.ba_read(world, 4, eventsS.ptr, eventsS.cap);
  const g = view(globalsS.ptr, 64);
  const mats = view(matsS.ptr, matFloats);
  const drawList = view(drawsS.ptr, draws * 4);

  // Forward globals + lights to the shader verbatim.
  uniData.set(g, 0);
  uniData.set(view(lightsS.ptr, 96), 64);
  device.queue.writeBuffer(uniBuf, 0, uniData);
  postData[0] = g[24]; postData[1] = g[31]; postData[2] = canvas.width; postData[3] = canvas.height;
  device.queue.writeBuffer(postUniBuf, 0, postData);

  // Stage per-draw model matrices + glow at 256-byte strides.
  ensureModelCapacity(draws);
  for (let i = 0; i < draws; i++) {
    const matIndex = drawList[i * 4 + 2] | 0;
    modelData.set(mats.subarray(matIndex * 16, matIndex * 16 + 16), i * 64);
    modelData[i * 64 + 16] = drawList[i * 4 + 3];
  }
  device.queue.writeBuffer(modelBuf, 0, modelData.subarray(0, draws * 64));

  streamNextChunk(); // Incrementally stream 1 static chunk per frame.
  const pz = g[38];
  const viewProj = g.subarray(0, 16);
  const shadowVP = g.subarray(48, 64);
  const enc = device.createCommandEncoder();
  const drawAll = (pass, modelBind, cullZ, frustum) => {
    // Draw visible static chunks within fog/shadow range AND inside frustum.
    pass.setBindGroup(1, modelBind, [0]);
    for (const ch of chunks) {
      if (pz + cullZ < ch.z0 || pz - cullZ > ch.z1) continue;
      if (!seen(frustum, [-1, -0.5, ch.z0], [47, 3.6, ch.z1])) continue;
      pass.setVertexBuffer(0, ch.buf);
      pass.draw(ch.verts, 1, 0, 0);
    }
    // Draw dynamic parts (cabinets, batteries, exit door, articulated monster).
    pass.setVertexBuffer(0, meshBuf);
    for (let i = 1; i < draws; i++) {
      const first = drawList[i * 4] | 0, count = drawList[i * 4 + 1] | 0;
      if (count <= 0 || first + count > dynVerts) continue;
      pass.setBindGroup(1, modelBind, [i * MODEL_STRIDE]);
      pass.draw(count, 1, first, 0);
    }
  };
  // 1. Torch shadow depth.
  const shadowPass = enc.beginRenderPass({
    colorAttachments: [],
    depthStencilAttachment: { view: shadowTex.createView(),
      depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
  shadowPass.setPipeline(shadowPipe);
  shadowPass.setBindGroup(0, shadowBind);
  drawAll(shadowPass, shadowModelBind, 13, shadowVP);
  shadowPass.end();
  // 2. HDR scene.
  const scenePass = enc.beginRenderPass({
    colorAttachments: [{ view: sceneTex.createView(),
      clearValue: { r: 0.004, g: 0.005, b: 0.008, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
    depthStencilAttachment: { view: sceneDepth.createView(),
      depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
  scenePass.setPipeline(scenePipe);
  scenePass.setBindGroup(0, sceneBind);
  drawAll(scenePass, sceneModelBind, 15, viewProj);
  scenePass.end();
  // 3. Post to canvas.
  const postPass = enc.beginRenderPass({
    colorAttachments: [{ view: ctx.getCurrentTexture().createView(),
      loadOp: 'clear', storeOp: 'store' }] });
  postPass.setPipeline(postPipe);
  postPass.setBindGroup(0, postBind);
  postPass.draw(3);
  postPass.end();
  const gpuStart = performance.now();
  device.queue.submit([enc.finish()]);
  paceTick(gap, gpuStart);

  updateHud(g);
  drawMinimap(g);

  // Audio: loop gains follow Blood; events play their PCM kind.
  if (AC) {
    for (const kind in loopGains)
      loopGains[kind].gain.setTargetAtTime(g[LOOP_GAIN_AT[kind]], AC.currentTime, 0.1);
    // Copy out: lazy PCM loads allocate in wasm and may detach views.
    const ev = view(eventsS.ptr, eventFloats).slice();
    for (let i = 0; i + 3 < eventFloats; i += 4)
      playEvent(ev[i], ev[i + 1], ev[i + 2], ev[i + 3]);
  }
}
for (const [nm, mod] of [['scene', sceneModule], ['post', postModule]]) {
  mod.getCompilationInfo().then((info) => {
    const errs = info.messages.filter((m) => m.type === 'error');
    if (errs.length) {
      const s = nm + ': ' + errs.map((m) => m.message + ' @' + m.lineNum).join(' | ');
      document.body.dataset.shadererr = s;
      console.error('SHADER:', s);
    }
  });
}
requestAnimationFrame(frame);

if (shot) playing = true;
