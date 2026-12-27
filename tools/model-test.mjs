// Headless modeling test: build the static archive scene and one dynamic
// frame from a synthetic map/frame, assert the meshes are substantial,
// finite, and use the full primitive/material range.
import { buildStatic, buildDynamic, Mesh, MAT } from '../docs/models.js';

const MAP_TEXT = [
  '#######################',
  '#P....#.......#......F#',
  '#.##..#..###..#..##...#',
  '#..#.....#....#.B#..#.#',
  '#..####..#..###..#....#',
  '#......#.#.....#..###.#',
  '#.####.#.#####.#....#.#',
  '#.#..#...#.F.#...##.#.#',
  '#.#..#####.#.#####..#.#',
  '#.#......#.#.....#..#.#',
  '#.######.#.#####.#.##.#',
  '#B.....#...#...#.#..F.#',
  '#.####.#####.#.#.####.#',
  '#..F.#.....#.#.#....#.#',
  '#.##.#####.#...####.#.#',
  '#F...#...B...M....#..E#',
  '#######################',
];
const W = MAP_TEXT[0].length, H = MAP_TEXT.length;
const map = [W, H];
MAP_TEXT.forEach((row, cz) => [...row].forEach((ch, cx) => {
  if (ch === '#') map.push(cx, cz);
}));

function check(name, scene, minVerts) {
  if (!(scene.count >= minVerts)) throw new Error(`${name}: only ${scene.count} verts`);
  if (scene.data.length !== scene.count * 11) throw new Error(`${name}: stride mismatch`);
  const mats = new Set();
  for (let i = 0; i < scene.data.length; i++) {
    if (!Number.isFinite(scene.data[i])) throw new Error(`${name}: non-finite at ${i}`);
    if (i % 11 === 10) mats.add(scene.data[i]);
  }
  console.log(`${name}: ${scene.count} verts, materials [${[...mats].sort().join(',')}]`);
  return mats;
}

const statics = buildStatic(new Float32Array(map), map.length);
const mats = check('static archive', statics, 100000);
for (const need of [MAT.wood, MAT.metal, MAT.paper, MAT.tile, MAT.cloth, MAT.plaster]) {
  if (!mats.has(need)) throw new Error(`static scene missing material ${need}`);
}
if (!(statics.props >= 10)) throw new Error(`too few props furnished: ${statics.props}`);
console.log(`props furnished: ${statics.props}`);

// Dynamic frame: player, 2 files + 1 battery active, exit, monster.
const frame = new Float32Array(128);
frame.set([3, 1.7, 3, 0, 0, 100, 0, 5, 0, 1, 9, 25, 25, 0.6, 0.8, 12.5, 1, 1, 0, 1]);
frame.set([9, 3, 0, 1, 13, 9, 0, 1, 5, 23, 1, 1], 20);
frame.set([43, 31], 32);
const dyn = check('dynamic pieces', buildDynamic(frame, 34), 5000);
if (dyn.size < 3) throw new Error('dynamic pieces too plain');

// Every primitive produces geometry.
const m = new Mesh();
m.box(0, 0, 0, 1, 1, 1, [1, 1, 1]);
m.cyl(0, 0, 0, 0.5, 1, [1, 1, 1]);
m.lathe(0, 0, 0, [[0.4, 0], [0.2, 0.5], [0.4, 1]], [1, 1, 1]);
m.ellipsoid(0, 0, 0, 0.5, 0.4, 0.3, [1, 1, 1]);
m.rod([0, 0, 0], [1, 1, 0], 0.1, 0.02, [1, 1, 1]);
m.disc(0, 0, 0, 0.5, [1, 1, 1]);
m.torus(0, 0, 0, 0.5, 0.1, [1, 1, 1]);
if (m.count < 1000) throw new Error(`primitives too small: ${m.count}`);
console.log(`primitives: ${m.count} verts`);
console.log('model test OK');
