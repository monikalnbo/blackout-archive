// Headless mesh test: modeling now lives in Blood, so validate the
// mesh/draws/mats data the wasm hands the host — vertex count, material
// id coverage, finite coordinates, draw ranges inside the mesh, finite
// model matrices — at spawn and after a few animated steps.
// Run: node tools/model-test.mjs [wasm]
import { readFileSync } from 'node:fs';

const path = process.argv[2] || new URL('../docs/blackout.wasm', import.meta.url).pathname;
const { instance } = await WebAssembly.instantiate(readFileSync(path), {});
const e = instance.exports;
const h = e.ba_new();
const alloc = (n) => e.blood_alloc(n * 4, 16) >>> 0;
const inpP = alloc(9);
const matsP = alloc(16 * 4096), drawsP = alloc(4 * 4096);
const view = (p, n) => new Float32Array(e.memory.buffer, p, n);
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1); } };

// ---- mesh ----------------------------------------------------------------------
const meshFloats = e.ba_mesh_len(h);
assert(meshFloats > 300000, `mesh floats ${meshFloats} (>300k expected)`);
assert(meshFloats % 13 === 0, `mesh floats ${meshFloats} not a multiple of 13`);
const verts = meshFloats / 13;
const meshP = alloc(meshFloats);
e.ba_mesh(h, meshP, meshFloats);
const mesh = view(meshP, meshFloats).slice();

const matsUsed = new Set();
let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
let minZ = Infinity, maxZ = -Infinity;
for (let v = 0; v < verts; v++) {
  const o = v * 13;
  for (let k = 0; k < 13; k++)
    assert(Number.isFinite(mesh[o + k]), `vertex ${v} field ${k} non-finite`);
  minX = Math.min(minX, mesh[o]); maxX = Math.max(maxX, mesh[o]);
  minY = Math.min(minY, mesh[o + 1]); maxY = Math.max(maxY, mesh[o + 1]);
  minZ = Math.min(minZ, mesh[o + 2]); maxZ = Math.max(maxZ, mesh[o + 2]);
  const nLen = Math.hypot(mesh[o + 3], mesh[o + 4], mesh[o + 5]);
  assert(nLen > 0.01 && nLen < 100, `vertex ${v} normal length ${nLen}`);
  matsUsed.add(mesh[o + 10] | 0);
}
for (const need of [1, 2, 3, 4, 5, 6])
  assert(matsUsed.has(need), `mesh missing material id ${need} (has [${[...matsUsed].sort()}])`);
assert(maxX - minX > 20 && maxZ - minZ > 20 && maxY - minY > 2,
  `mesh bounds too small: x[${minX},${maxX}] y[${minY},${maxY}] z[${minZ},${maxZ}]`);
console.log(`mesh: ${verts} verts, materials [${[...matsUsed].sort((a, b) => a - b)}], ` +
  `bounds x ${minX.toFixed(1)}..${maxX.toFixed(1)} y ${minY.toFixed(1)}..${maxY.toFixed(1)} ` +
  `z ${minZ.toFixed(1)}..${maxZ.toFixed(1)}`);

// ---- draws + mats, spawn and after animated steps --------------------------------
function checkDraws(label, draws) {
  assert(draws > 10, `${label}: draws ${draws} (>10 expected)`);
  const matFloats = e.ba_read(h, 1, matsP, 16 * 4096);
  const drawFloats = e.ba_read(h, 2, drawsP, 4 * 4096);
  assert(drawFloats >= draws * 4, `${label}: draw floats ${drawFloats} for ${draws} draws`);
  const mats = view(matsP, matFloats);
  for (let i = 0; i < matFloats; i++)
    assert(Number.isFinite(mats[i]), `${label}: mats[${i}] non-finite`);
  const list = view(drawsP, draws * 4);
  let drawnVerts = 0;
  for (let i = 0; i < draws; i++) {
    const first = list[i * 4] | 0, count = list[i * 4 + 1] | 0;
    const matIndex = list[i * 4 + 2] | 0, glow = list[i * 4 + 3];
    assert(count > 0 && count % 3 === 0, `${label}: draw ${i} count ${count}`);
    assert(first >= 0 && first + count <= verts,
      `${label}: draw ${i} range [${first}, ${first + count}) outside ${verts} verts`);
    assert(matIndex >= 0 && (matIndex + 1) * 16 <= matFloats,
      `${label}: draw ${i} mat_index ${matIndex} outside ${matFloats / 16} mats`);
    assert(Number.isFinite(glow), `${label}: draw ${i} glow non-finite`);
    drawnVerts += count;
  }
  console.log(`${label}: ${draws} draws, ${drawnVerts} verts drawn, ${matFloats / 16} mats`);
  return drawnVerts;
}

view(inpP, 9).set([0, 0, 0, 0, 0, 0, 0, 0, 1.6]);
checkDraws('spawn', e.ba_step(h, 0, inpP, 9));
// Walk forward turning for ~2s so dynamic parts animate/move.
let draws = 0;
for (let t = 0; t < 120; t++) {
  view(inpP, 9).set([0, 1, 3, 0, 0, 0, 0, 0, 1.6]);
  draws = e.ba_step(h, 1 / 60, inpP, 9);
}
checkDraws('after 2s walk', draws);

// ---- Blood-generated textures --------------------------------------------------
const texSize = e.ba_tex_size(), texLayers = e.ba_tex_layers(), texLen = e.ba_tex_len();
assert(texSize === 256 && texLayers === 8 && texLen === 256 * 256 * 4, 'tex dimensions');
const texP = e.blood_alloc(texLen, 4) >>> 0;
for (let l = 0; l < texLayers; l++) {
  assert(e.ba_tex(l, texP, texLen) === texLen, `tex layer ${l}`);
}
console.log(`textures: ${texLayers}x${texSize}x${texSize} RGBA8 synthesized in Blood`);
console.log('model test OK');
