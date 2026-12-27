// Headless gameplay test: instantiate the Blood wasm, check the new
// mesh/step/read/PCM API surface, read the maze from ba_map, then
// autopilot (BFS + steering through the real input surface) to the
// nearest file. Proves movement, collision, monster, pickup, events
// and restart all work without a browser.
// Run: node tools/test.mjs [wasm]
import { readFileSync } from 'node:fs';

const path = process.argv[2] || new URL('../docs/blackout.wasm', import.meta.url).pathname;
const { instance } = await WebAssembly.instantiate(readFileSync(path), {});
const e = instance.exports;
const h = e.ba_new();
const alloc = (n) => e.blood_alloc(n * 4, 16) >>> 0;
const inpP = alloc(9), frameP = alloc(128), mapP = alloc(1024);
const globalsP = alloc(64), lightsP = alloc(96);
const drawsP = alloc(4 * 4096), eventsP = alloc(4 * 256);
const view = (p, n) => new Float32Array(e.memory.buffer, p, n);
const frame = () => { const n = e.ba_frame(h, frameP, 128); return view(frameP, n).slice(); };
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1); } };

// Events drain on read; collect codes across the whole run.
const eventCodes = [];
function drainEvents() {
  const n = e.ba_read(h, 4, eventsP, 4 * 256);
  const ev = view(eventsP, n);
  const codes = [];
  for (let i = 0; i + 3 < n; i += 4) {
    codes.push(ev[i] | 0);
    assert(Number.isFinite(ev[i + 1]) && Number.isFinite(ev[i + 2])
        && Number.isFinite(ev[i + 3]), `event ${i / 4} fields finite`);
  }
  eventCodes.push(...codes);
  return codes;
}
const step = (inp, dt = 1 / 60) => {
  view(inpP, 9).set([...inp, 1.6]); // + aspect
  const draws = e.ba_step(h, dt, inpP, 9);
  drainEvents();
  return draws;
};

// ---- mesh: one static+dynamic buffer, 13 floats/vertex ----------------------
const meshFloats = e.ba_mesh_len(h);
assert(meshFloats > 500000, `mesh floats ${meshFloats} (>500k expected)`);
assert(meshFloats % 13 === 0, `mesh floats ${meshFloats} not a multiple of 13`);
const meshP = alloc(meshFloats);
e.ba_mesh(h, meshP, meshFloats);
const mesh = view(meshP, meshFloats);
for (let i = 0; i < meshFloats; i++)
  assert(Number.isFinite(mesh[i]), `mesh non-finite at ${i}`);
console.log(`mesh: ${meshFloats / 13} verts (${meshFloats} floats)`);

// ---- step/read: draws, globals, lights ---------------------------------------
const draws0 = step([0, 0, 0, 0, 0, 0, 0, 0], 0);
assert(draws0 > 10, `draws ${draws0} (>10 expected)`);
const drawFloats = e.ba_read(h, 2, drawsP, 4 * 4096);
assert(drawFloats >= draws0 * 4, `draw floats ${drawFloats} for ${draws0} draws`);
e.ba_read(h, 0, globalsP, 64);
const g = view(globalsP, 64);
for (let i = 0; i < 64; i++) assert(Number.isFinite(g[i]), `globals[${i}] finite`);
assert(g[33] === 5, `globals total files ${g[33]}`);
e.ba_read(h, 3, lightsP, 96);
const lights = view(lightsP, 96);
let litLights = 0;
for (let i = 0; i < 12; i++) if (lights[48 + i * 4 + 3] > 0) litLights++;
assert(litLights > 0, 'at least one point light lit');
for (let i = 0; i < 96; i++) assert(Number.isFinite(lights[i]), `lights[${i}] finite`);
console.log(`step: ${draws0} draws, ${litLights} lit point lights`);

// ---- PCM: every kind synthesized, finite, not clipping ------------------------
const PCM_KINDS = [0, 1, 2, 3, 10, 23, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21];
let pcmCap = 0;
for (const kind of PCM_KINDS) {
  const len = e.ba_pcm_len(kind);
  assert(len > 0, `pcm kind ${kind} length ${len}`);
  pcmCap = Math.max(pcmCap, len);
}
const pcmP = alloc(pcmCap);
for (const kind of PCM_KINDS) {
  const len = e.ba_pcm_len(kind);
  const n = e.ba_pcm(kind, pcmP, len);
  assert(n > 0, `pcm kind ${kind} wrote ${n}`);
  const pcm = view(pcmP, n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    assert(Number.isFinite(pcm[i]), `pcm kind ${kind} non-finite at ${i}`);
    assert(Math.abs(pcm[i]) <= 1, `pcm kind ${kind} clips at ${i}: ${pcm[i]}`);
    peak = Math.max(peak, Math.abs(pcm[i]));
  }
  assert(peak > 0.001, `pcm kind ${kind} silent (peak ${peak})`);
}
console.log(`pcm: ${PCM_KINDS.length} kinds OK, longest ${(pcmCap / 44100).toFixed(2)}s`);

// ---- map + autopilot (original logic) ------------------------------------------
const mapN = e.ba_map(h, mapP, 1024);
const map = view(mapP, mapN).slice();
const W = map[0], H = map[1];
const walls = new Set();
for (let i = 2; i < mapN; i += 2) walls.add(map[i] + ',' + map[i + 1]);
assert(W === 23 && H === 17, `map dims ${W}x${H}`);
assert(walls.size > 150, `wall count ${walls.size}`);

let f = frame();
assert(f[7] === 5, `total files ${f[7]}`);
assert(f[8] === 0, 'starts playing');
const startX = f[0], startZ = f[2], monsterStart = [f[11], f[12]];
const pickups = [];
for (let i = 20; i + 3 < f.length - 2; i += 4) pickups.push({ x: f[i], z: f[i + 1], kind: f[i + 2] });
assert(pickups.filter(p => p.kind === 0).length === 5, '5 files on map');
assert(pickups.filter(p => p.kind === 1).length === 3, '3 batteries on map');

// BFS over cells from player to nearest file.
const cellOf = (x, z) => [Math.floor(x / 2), Math.floor(z / 2)];
function bfsPath(sx, sz, tx, tz) {
  const prev = new Map([[sx + ',' + sz, null]]);
  const q = [[sx, sz]];
  while (q.length) {
    const [x, z] = q.shift();
    if (x === tx && z === tz) break;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, nz = z + dz, k = nx + ',' + nz;
      if (!walls.has(k) && !prev.has(k)) { prev.set(k, x + ',' + z); q.push([nx, nz]); }
    }
  }
  const path = [];
  let cur = tx + ',' + tz;
  while (cur) { const [x, z] = cur.split(',').map(Number); path.unshift([x * 2 + 1, z * 2 + 1]); cur = prev.get(cur); }
  return path;
}
const [pcx, pcz] = cellOf(f[0], f[2]);
let best = null;
for (const p of pickups.filter(p => p.kind === 0)) {
  const [tx, tz] = cellOf(p.x, p.z);
  const path = bfsPath(pcx, pcz, tx, tz);
  if (!best || path.length < best.length) best = path;
}
assert(best && best.length > 3, 'path to a file exists');

// Torch off (quieter), walk the path steering via look input.
eventCodes.length = 0;
step([0, 0, 0, 0, 0, 1, 0, 0]);
assert(eventCodes.includes(10) || eventCodes.includes(23),
  `torch toggle event (saw [${eventCodes}])`);
let wi = 1, caught = false;
// Furniture now has collision; if steering wedges on a prop, strafe around it.
let stuckRef = null, stuckAt = 0, strafeUntil = -1, strafeSide = 1;
for (let t = 0; t < 60 * 90 && wi < best.length; t++) {
  f = frame();
  if (f[8] === 1) { caught = true; break; }
  if (f[6] >= 1) break;
  const [tx, tz] = best[wi];
  const dx = tx - f[0], dz = tz - f[2];
  if (dx * dx + dz * dz < 0.36) { wi++; continue; }
  const want = Math.atan2(dx, dz);
  let delta = want - f[3];
  while (delta > Math.PI) delta -= 2 * Math.PI;
  while (delta < -Math.PI) delta += 2 * Math.PI;
  if (t - stuckAt >= 50) {
    if (stuckRef && Math.hypot(f[0] - stuckRef[0], f[2] - stuckRef[1]) < 0.12) {
      strafeUntil = t + 55; strafeSide = -strafeSide;
    }
    stuckRef = [f[0], f[2]]; stuckAt = t;
  }
  if (t > 0 && t % 600 === 0) {
    const [ccx, ccz] = cellOf(f[0], f[2]);
    let nb = null;
    for (const p of pickups.filter(p => p.kind === 0)) {
      const [tx2, tz2] = cellOf(p.x, p.z);
      const path = bfsPath(ccx, ccz, tx2, tz2);
      if (!nb || path.length < nb.length) nb = path;
    }
    if (nb && nb.length > 1) { best = nb; wi = 1; }
  }
  const strafe = t < strafeUntil ? strafeSide : 0;
  const jump = t < strafeUntil ? 1 : 0;
  step([strafe, 1, delta / 0.0034, 0, 0, 0, jump, 0]);
}
f = frame();
assert(Math.abs(f[0] - startX) + Math.abs(f[2] - startZ) > 5, 'player moved through maze');
assert(!walls.has(cellOf(f[0], f[2]).join(',')), 'player not inside a wall');
const monsterMoved = Math.abs(f[11] - monsterStart[0]) + Math.abs(f[12] - monsterStart[1]);
assert(monsterMoved > 1, `monster patrolled (${monsterMoved.toFixed(1)}m)`);
assert(f[6] >= 1 || caught, `collected a file (files=${f[6]}, caught=${caught})`);
if (f[6] >= 1)
  assert(eventCodes.includes(11) || eventCodes.includes(12),
    `pickup event (saw [${[...new Set(eventCodes)]}])`);
if (caught)
  assert(eventCodes.includes(20), `caught event (saw [${[...new Set(eventCodes)]}])`);
console.log(`autopilot: files=${f[6]} caught=${caught} time=${f[15].toFixed(1)}s monsterDist=${f[10].toFixed(1)}m events=[${[...new Set(eventCodes)].sort((a, b) => a - b)}]`);

// Restart resets the run and emits an event.
eventCodes.length = 0;
const drawsAfterRestart = step([0, 0, 0, 0, 0, 0, 0, 1]);
assert(eventCodes.length > 0, 'restart emits an event');
assert(drawsAfterRestart > 10, `draws after restart ${drawsAfterRestart}`);
f = frame();
assert(f[8] === 0 && f[6] === 0 && f[5] === 100, 'restart resets state');
assert(Math.abs(f[0] - startX) < 0.01 && Math.abs(f[2] - startZ) < 0.01, 'restart back at start');

console.log('OK: blackout-archive gameplay test passed');
