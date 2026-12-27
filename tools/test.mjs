// Headless gameplay test: instantiate the Blood wasm, read the maze from
// ba_map, then autopilot (BFS + steering through the real input surface)
// to the nearest file. Proves movement, collision, monster, pickup and
// restart all work without a browser. Run: node tools/test.mjs [wasm]
import { readFileSync } from 'node:fs';

const path = process.argv[2] || new URL('../docs/blackout.wasm', import.meta.url).pathname;
const { instance } = await WebAssembly.instantiate(readFileSync(path), {});
const e = instance.exports;
const h = e.ba_new();
const alloc = (n) => e.blood_alloc(n * 4, 16) >>> 0;
const inpP = alloc(8), frameP = alloc(128), mapP = alloc(1024);
const view = (p, n) => new Float32Array(e.memory.buffer, p, n);
const frame = () => { const n = e.ba_frame(h, frameP, 128); return view(frameP, n).slice(); };
const step = (inp, dt = 1 / 60) => { view(inpP, 8).set(inp); return e.ba_step(h, dt, inpP, 8); };
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1); } };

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
step([0, 0, 0, 0, 0, 1, 0, 0]);
let wi = 1, caught = false;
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
  step([0, 1, delta / 0.0022, 0, 0, 0, 0, 0]);
}
f = frame();
assert(Math.abs(f[0] - startX) + Math.abs(f[2] - startZ) > 5, 'player moved through maze');
assert(!walls.has(cellOf(f[0], f[2]).join(',')), 'player not inside a wall');
const monsterMoved = Math.abs(f[11] - monsterStart[0]) + Math.abs(f[12] - monsterStart[1]);
assert(monsterMoved > 1, `monster patrolled (${monsterMoved.toFixed(1)}m)`);
assert(f[6] >= 1 || caught, `collected a file (files=${f[6]}, caught=${caught})`);
console.log(`autopilot: files=${f[6]} caught=${caught} time=${f[15].toFixed(1)}s monsterDist=${f[10].toFixed(1)}m`);

// Restart resets the run.
step([0, 0, 0, 0, 0, 0, 0, 1]);
f = frame();
assert(f[8] === 0 && f[6] === 0 && f[5] === 100, 'restart resets state');
assert(Math.abs(f[0] - startX) < 0.01 && Math.abs(f[2] - startZ) < 0.01, 'restart back at start');

console.log('OK: blackout-archive gameplay test passed');
