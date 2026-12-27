// Headless modeling, rendering & audio test: instantiates the Blood wasm,
// asserts the single Blood-generated vertex buffer is substantial and finite,
// uses the full material range, emits valid draw/matrix/uniform records, and
// synthesizes non-silent stereo PCM audio without JS.
import { readFileSync } from 'node:fs';

const path = process.argv[2] || new URL('../docs/blackout.wasm', import.meta.url).pathname;
const { instance } = await WebAssembly.instantiate(readFileSync(path), {});
const e = instance.exports;
e.__wasm_call_ctors?.();
const app = e.ba_new();
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1); } };

const fbox = (n) => {
  const p = e.blood_alloc(n * 4, 16) >>> 0;
  return { p, n, get v() { return new Float32Array(e.memory.buffer, p, n); } };
};
const bbox = (n) => {
  const p = e.blood_alloc(n, 4) >>> 0;
  return { p, n, get v() { return new Uint8Array(e.memory.buffer, p, n); } };
};

// 1. Single Blood-generated mesh buffer
const stats = fbox(4);
assert(e.ba_stats(app, stats.p, 4) === 4, 'ba_stats returns 4');
const [staticVerts, totalVerts, propCount, lampCount] = stats.v;
assert(staticVerts >= 100000, `static verts ${staticVerts}`);
assert(totalVerts > staticVerts + 5000, `dynamic part verts ${totalVerts - staticVerts}`);
assert(propCount >= 10, `props furnished ${propCount}`);
assert(lampCount >= 1, `lit lamps ${lampCount}`);

const meshLen = e.ba_mesh_len(app);
assert(meshLen === totalVerts * 11, `stride mismatch ${meshLen} vs ${totalVerts * 11}`);
const mesh = fbox(meshLen);
assert(e.ba_mesh(app, mesh.p, meshLen) === meshLen, 'ba_mesh copies full buffer');
const mats = new Set();
const mv = mesh.v;
for (let i = 0; i < meshLen; i++) {
  assert(Number.isFinite(mv[i]), `non-finite mesh float at ${i}`);
  if (i % 11 === 10) mats.add(mv[i]);
}
for (const need of [1, 2, 3, 4, 5, 6, 7]) assert(mats.has(need), `missing material ${need}`);
console.log(`mesh: ${staticVerts} static / ${totalVerts} total verts, ${propCount} props, ${lampCount} lamps, mats [${[...mats].sort().join(',')}]`);

// 2. Per-frame render lists (uni, mats, draws)
const inp = fbox(8);
inp.v.set([0, 1, 0, 0, 0, 0, 0, 0]);
e.ba_step(app, 1 / 60, inp.p, 8);
const drawCount = e.ba_render(app, 16 / 9, 0, 0, 0, 0, 0, 1);
assert(drawCount >= 10, `expected >=10 draws, got ${drawCount}`);
const uni = fbox(128), matB = fbox(16 * 128), drawB = fbox(8 * 128);
assert(e.ba_read(app, 0, uni.p, 128) === 128, 'ba_read uni');
const matN = e.ba_read(app, 1, matB.p, matB.n);
const drawN = e.ba_read(app, 2, drawB.p, drawB.n);
assert(drawN === drawCount * 8 && matN === drawCount * 16, 'draw/mat counts match');
for (let i = 0; i < 128; i++) assert(Number.isFinite(uni.v[i]), `non-finite uni[${i}]`);
for (let i = 0; i < drawCount; i++) {
  const first = drawB.v[i * 8], count = drawB.v[i * 8 + 1], midx = drawB.v[i * 8 + 2];
  assert(count > 0 && first + count <= totalVerts, `draw ${i} range invalid`);
  assert(midx === i, `draw ${i} matrix index ${midx}`);
}
console.log(`frame: ${drawCount} draws, ${matN / 16} matrices, exposure=${uni.v[31].toFixed(2)}`);

// 3. HUD text from Blood
const tb = bbox(256);
const dec = new TextDecoder();
const fn = e.ba_text(app, 0, tb.p, 256);
const filesTxt = dec.decode(tb.v.subarray(0, fn));
assert(filesTxt.includes('0 / 5'), `unexpected files HUD: ${filesTxt}`);

// 4. Stereo PCM audio synthesis in Blood
const audL = fbox(1024), audR = fbox(1024);
assert(e.ba_audio(app, audL.p, 1024, audR.p, 1024, 48000, 1) === 1024, 'ba_audio frames');
let peak = 0;
for (let i = 0; i < 1024; i++) {
  assert(Number.isFinite(audL.v[i]) && Number.isFinite(audR.v[i]), `non-finite audio at ${i}`);
  peak = Math.max(peak, Math.abs(audL.v[i]), Math.abs(audR.v[i]));
  assert(Math.abs(audL.v[i]) <= 1.0 && Math.abs(audR.v[i]) <= 1.0, `audio out of range at ${i}`);
}
assert(peak > 0.0001, `audio silent (peak=${peak})`);
console.log(`audio: 1024 stereo frames synthesized in Blood, peak=${peak.toFixed(4)}`);
console.log('OK: blood-archive model/frame/audio test passed');
