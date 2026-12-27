// Thin browser shell for Blackout Archive, modeled after hell-house's host.js.
// All simulation, 3D modeling, articulated animation, lighting selection,
// emergency flash, HUD strings, and stereo PCM audio synthesis live in Blood
// (src/*.blood -> blackout.wasm). This file only hands input to wasm and
// sends the finished buffers to WebGPU / WebAudio / DOM.

const overlay = document.getElementById('overlay');
const go = document.getElementById('go');
const hud = document.getElementById('hud');
const filesEl = document.getElementById('files');
const batteryFill = document.getElementById('batteryFill');
const msgEl = document.getElementById('msg');
const canvas = document.getElementById('game');
const camParam = new URLSearchParams(location.search).get('cam');
const camOv = camParam ? camParam.split(',').map(Number) : null;

if (!navigator.gpu) {
  go.textContent = '此浏览器不支持 WebGPU，请用最新版 Chrome / Edge 打开';
  throw new Error('no webgpu');
}

const wasm = await WebAssembly.instantiateStreaming(fetch('blackout.wasm'), {})
  .catch(async () => WebAssembly.instantiate(await (await fetch('blackout.wasm')).arrayBuffer(), {}));
const e = wasm.instance.exports;
e.__wasm_call_ctors?.();
const app = e.ba_new();
const fbox = (n) => {
  const p = e.blood_alloc(n * 4, 16) >>> 0;
  let v = null;
  return { p, n, get v() { if (!v || v.buffer !== e.memory.buffer) v = new Float32Array(e.memory.buffer, p, n); return v; } };
};
const bbox = (n) => {
  const p = e.blood_alloc(n, 4) >>> 0;
  return { p, n, get v() { return new Uint8Array(e.memory.buffer, p, n); } };
};

// Upload the single Blood-generated vertex buffer once at startup.
const meshLen = e.ba_mesh_len(app);
const meshTmp = fbox(meshLen);
e.ba_mesh(app, meshTmp.p, meshLen);
const meshData = meshTmp.v.slice();
e.blood_free?.(meshTmp.p, meshLen * 4, 16);

const B = {
  inp: fbox(8),
  uni: fbox(128),
  mats: fbox(16 * 128),
  draws: fbox(8 * 128),
  text: bbox(256),
  audL: fbox(2048),
  audR: fbox(2048),
};

// ---- WebGPU setup -----------------------------------------------------------
const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
const device = await adapter.requestDevice();
const ctx = canvas.getContext('webgpu');
const format = navigator.gpu.getPreferredCanvasFormat();
ctx.configure({ device, format, alphaMode: 'opaque' });

const shaderCode = await (await fetch('shaders/archive.wgsl')).text();
const shader = device.createShaderModule({ code: shaderCode });

const vbuf = device.createBuffer({ size: meshData.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
device.queue.writeBuffer(vbuf, 0, meshData);
const uniBuf = device.createBuffer({ size: 128 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
const matBuf = device.createBuffer({ size: 16 * 128 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
const drawBuf = device.createBuffer({ size: 8 * 128 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

const pipeline = device.createRenderPipeline({
  layout: 'auto',
  vertex: {
    module: shader, entryPoint: 'vs',
    buffers: [{
      arrayStride: 44,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x3' },
        { shaderLocation: 3, offset: 36, format: 'float32' },
        { shaderLocation: 4, offset: 40, format: 'float32' },
      ],
    }],
  },
  fragment: { module: shader, entryPoint: 'fs', targets: [{ format }] },
  primitive: { topology: 'triangle-list', cullMode: 'back' },
  depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
});
const bind = device.createBindGroup({
  layout: pipeline.getBindGroupLayout(0),
  entries: [
    { binding: 0, resource: { buffer: uniBuf } },
    { binding: 1, resource: { buffer: matBuf } },
    { binding: 2, resource: { buffer: drawBuf } },
  ],
});

let depthTex = null;
function resize() {
  const dpr = Math.min(devicePixelRatio || 1, 1.75);
  canvas.width = Math.max(2, Math.floor(innerWidth * dpr));
  canvas.height = Math.max(2, Math.floor(innerHeight * dpr));
  depthTex?.destroy();
  depthTex = device.createTexture({
    size: [canvas.width, canvas.height], format: 'depth24plus',
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
}
addEventListener('resize', resize);
resize();

// ---- WebAudio output shell (samples synthesized 100% in Blood) --------------
let AC = null, playing = false;
function initAudio() {
  if (AC) { AC.resume(); return; }
  AC = new (window.AudioContext || window.webkitAudioContext)();
  const node = AC.createScriptProcessor(1024, 0, 2);
  node.onaudioprocess = (ev) => {
    const outL = ev.outputBuffer.getChannelData(0);
    const outR = ev.outputBuffer.getChannelData(1);
    const n = Math.min(outL.length, B.audL.n);
    e.ba_audio(app, B.audL.p, n, B.audR.p, n, AC.sampleRate, playing ? 1 : 0);
    outL.set(B.audL.v.subarray(0, n));
    outR.set(B.audR.v.subarray(0, n));
  };
  node.connect(AC.destination);
}

// ---- input forwarding -------------------------------------------------------
const keys = {};
let lookDX = 0, lookDY = 0, torchEdge = 0, restartEdge = 0;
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

// ---- main loop --------------------------------------------------------------
const dec = new TextDecoder();
let last = performance.now(), lastFilesTxt = '', lastMsgTxt = '';
function readText(which) {
  const n = e.ba_text(app, which, B.text.p, B.text.n);
  return dec.decode(B.text.v.subarray(0, n));
}

function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min((now - last) / 1000, 0.05);
  last = now;
  const fwd = (keys.KeyW || keys.ArrowUp ? 1 : 0) - (keys.KeyS || keys.ArrowDown ? 1 : 0);
  const strafe = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
  const run = keys.ShiftLeft || keys.ShiftRight ? 1 : 0;
  B.inp.v.set([strafe, fwd, lookDX, lookDY, run, torchEdge, 0, restartEdge]);
  lookDX = lookDY = torchEdge = restartEdge = 0;

  e.ba_step(app, playing ? dt : 0, B.inp.p, 8);
  const drawCount = e.ba_render(
    app, canvas.width / canvas.height,
    camOv ? 1 : 0, camOv?.[0] ?? 0, camOv?.[1] ?? 0, camOv?.[2] ?? 0, camOv?.[3] ?? 0,
    playing ? 1 : 0
  );
  const uniN = e.ba_read(app, 0, B.uni.p, B.uni.n);
  const matN = e.ba_read(app, 1, B.mats.p, B.mats.n);
  const drawN = e.ba_read(app, 2, B.draws.p, B.draws.n);
  device.queue.writeBuffer(uniBuf, 0, B.uni.v.subarray(0, uniN));
  device.queue.writeBuffer(matBuf, 0, B.mats.v.subarray(0, matN));
  device.queue.writeBuffer(drawBuf, 0, B.draws.v.subarray(0, drawN));

  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [{ view: ctx.getCurrentTexture().createView(),
      clearValue: { r: 0.004, g: 0.005, b: 0.008, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
    depthStencilAttachment: { view: depthTex.createView(),
      depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bind);
  pass.setVertexBuffer(0, vbuf);
  const draws = B.draws.v;
  for (let i = 0; i < drawCount; i++) {
    pass.draw(draws[i * 8 + 1], 1, draws[i * 8], i);
  }
  pass.end();
  device.queue.submit([enc.finish()]);

  // HUD text from Blood; battery ratio from uni.fx.z
  const ft = readText(0); if (ft !== lastFilesTxt) { filesEl.textContent = lastFilesTxt = ft; }
  const mt = readText(1); if (mt !== lastMsgTxt) { msgEl.textContent = lastMsgTxt = mt; }
  const batt = B.uni.v[30] * 100;
  batteryFill.style.width = batt.toFixed(0) + '%';
  batteryFill.style.background = batt < 25 ? '#b03a2e' : '#c9a44c';
}
requestAnimationFrame(frame);

if (new URLSearchParams(location.search).has('shot')) {
  overlay.classList.add('hidden');
  hud.classList.remove('hidden');
  playing = true;
}
