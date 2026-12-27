// Procedural 3D modeling for Blackout Archive.
//
// Approach (learned from studying how other Blood/WebGPU games structure
// their scenes, all geometry and placement here is original):
//   - a small mesh builder with real primitives beyond the cube:
//     box, cylinder, lathe (turned profiles), rod between two points,
//     ellipsoid, disc and torus;
//   - every piece of furniture / prop is its own modeling function,
//     assembled part by part (frame, boards, drawers, handles, labels);
//   - placement ("furnishing") is separate from modeling: the archive
//     layout decides what stands where, deterministically;
//   - materials are ids the fragment shader shades procedurally
//     (wood grain, floor tile, paper, cloth, plaster), no textures.
//
// Vertex format: [x,y,z, nx,ny,nz, r,g,b, emissive, material] (11 floats).

export const MAT = { plain: 0, wood: 1, metal: 2, paper: 3, tile: 4, cloth: 5, plaster: 6, stone: 7 };

const hash = (x, z, s = 0) => {
  const v = Math.sin(x * 127.1 + z * 311.7 + s * 74.7) * 43758.5453;
  return v - Math.floor(v);
};

// Rotate a point by roll (Z), then pitch (X), then yaw (Y).
function rot([x, y, z], yaw = 0, pitch = 0, roll = 0) {
  let c = Math.cos(roll), s = Math.sin(roll);
  [x, y] = [x * c - y * s, x * s + y * c];
  c = Math.cos(pitch); s = Math.sin(pitch);
  [y, z] = [y * c - z * s, y * s + z * c];
  c = Math.cos(yaw); s = Math.sin(yaw);
  [x, z] = [x * c + z * s, -x * s + z * c];
  return [x, y, z];
}
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a) || 1; return a.map((v) => v / l); };

export class Mesh {
  constructor() { this.v = []; }
  get count() { return this.v.length / 11; }
  tri(a, b, c, color, em = 0, mat = 0, n = null) {
    const nn = n || norm(cross(sub(b, a), sub(c, a)));
    for (const p of [a, b, c]) this.v.push(p[0], p[1], p[2], nn[0], nn[1], nn[2], color[0], color[1], color[2], em, mat);
  }
  quad(a, b, c, d, color, em = 0, mat = 0, n = null) {
    this.tri(a, b, c, color, em, mat, n);
    this.tri(a, c, d, color, em, mat, n);
  }
  // Axis box with optional Euler rotation. o: {yaw,pitch,roll,em,mat}
  box(cx, cy, cz, sx, sy, sz, color, o = {}) {
    const h = [sx / 2, sy / 2, sz / 2];
    const corner = (i, j, k) => add([cx, cy, cz], rot([i * h[0], j * h[1], k * h[2]], o.yaw, o.pitch, o.roll));
    const F = [
      [[0, 0, 1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]],
      [[0, 0, -1], [1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]],
      [[1, 0, 0], [1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]],
      [[-1, 0, 0], [-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]],
      [[0, 1, 0], [-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]],
      [[0, -1, 0], [-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]],
    ];
    for (const [n, a, b, c, d] of F) {
      if (o.openBack && (n[2] === -1 || n[1] === -1)) continue;
      const nn = rot(n, o.yaw, o.pitch, o.roll);
      this.quad(corner(...a), corner(...b), corner(...c), corner(...d), color, o.em || 0, o.mat || 0, nn);
    }
  }
  // Vertical cylinder (optionally tapered), rotatable.
  cyl(cx, cy, cz, r, h, color, o = {}) {
    const seg = o.seg || 12, rt = o.rTop ?? r;
    const pt = (ang, rr, yy) => add([cx, cy, cz],
      rot([Math.cos(ang) * rr, yy, Math.sin(ang) * rr], o.yaw, o.pitch, o.roll));
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      const am = (a0 + a1) / 2;
      const n = rot([Math.cos(am), 0, Math.sin(am)], o.yaw, o.pitch, o.roll);
      this.quad(pt(a0, r, -h / 2), pt(a1, r, -h / 2), pt(a1, rt, h / 2), pt(a0, rt, h / 2), color, o.em || 0, o.mat || 0, n);
      if (!o.open) {
        this.tri([cx, cy + h / 2, cz], pt(a0, rt, h / 2), pt(a1, rt, h / 2), color, o.em || 0, o.mat || 0,
          rot([0, 1, 0], o.yaw, o.pitch, o.roll));
        this.tri([cx, cy - h / 2, cz], pt(a1, r, -h / 2), pt(a0, r, -h / 2), color, o.em || 0, o.mat || 0,
          rot([0, -1, 0], o.yaw, o.pitch, o.roll));
      }
    }
  }
  // Lathe: profile is [[radius, y], ...] bottom to top. Turned-wood / lamp /
  // bottle silhouettes.
  lathe(cx, cy, cz, profile, color, o = {}) {
    const seg = o.seg || 14;
    const pt = (ang, r, yy) => add([cx, cy, cz],
      rot([Math.cos(ang) * r * (o.sx || 1), yy, Math.sin(ang) * r * (o.sz || 1)], o.yaw, o.pitch, o.roll));
    for (let j = 0; j + 1 < profile.length; j++) {
      const [r0, y0] = profile[j], [r1, y1] = profile[j + 1];
      for (let i = 0; i < seg; i++) {
        const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
        this.quad(pt(a0, r0, y0), pt(a1, r0, y0), pt(a1, r1, y1), pt(a0, r1, y1), color, o.em || 0, o.mat || 0);
      }
    }
  }
  ellipsoid(cx, cy, cz, rx, ry, rz, color, o = {}) {
    const seg = o.seg || 10, rings = o.rings || 7;
    const pt = (th, ph) => add([cx, cy, cz], rot([
      Math.cos(ph) * Math.sin(th) * rx, Math.cos(th) * ry, Math.sin(ph) * Math.sin(th) * rz,
    ], o.yaw, o.pitch, o.roll));
    for (let j = 0; j < rings; j++) {
      const t0 = (j / rings) * Math.PI, t1 = ((j + 1) / rings) * Math.PI;
      for (let i = 0; i < seg; i++) {
        const p0 = (i / seg) * Math.PI * 2, p1 = ((i + 1) / seg) * Math.PI * 2;
        this.quad(pt(t0, p0), pt(t0, p1), pt(t1, p1), pt(t1, p0), color, o.em || 0, o.mat || 0);
      }
    }
  }
  // Rod / limb / pipe between two points, tapered.
  rod(a, b, r0, r1, color, o = {}) {
    const seg = o.seg || 10;
    const axis = norm(sub(b, a));
    const helper = Math.abs(axis[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
    const u = norm(cross(axis, helper)), w = cross(axis, u);
    const pt = (c, ang, r) => add(c, add(u.map((v) => v * Math.cos(ang) * r), w.map((v) => v * Math.sin(ang) * r)));
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      this.quad(pt(a, a0, r0), pt(a, a1, r0), pt(b, a1, r1), pt(b, a0, r1), color, o.em || 0, o.mat || 0);
    }
    if (r1 > 0.001) for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      this.tri(b, pt(b, a0, r1), pt(b, a1, r1), color, o.em || 0, o.mat || 0, axis);
    }
  }
  disc(cx, cy, cz, r, color, o = {}) {
    const seg = o.seg || 20;
    const pt = (ang) => add([cx, cy, cz], rot([Math.cos(ang) * r, Math.sin(ang) * r, 0], o.yaw, o.pitch, o.roll));
    const n = rot([0, 0, 1], o.yaw, o.pitch, o.roll);
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      this.tri([cx, cy, cz], pt(a0), pt(a1), color, o.em || 0, o.mat || 0, n);
    }
  }
  torus(cx, cy, cz, R, r, color, o = {}) {
    const seg = o.seg || 14, tube = o.tube || 6;
    const pt = (a, b) => add([cx, cy, cz], rot([
      (R + r * Math.cos(b)) * Math.cos(a), (R + r * Math.cos(b)) * Math.sin(a), r * Math.sin(b),
    ], o.yaw, o.pitch, o.roll));
    for (let i = 0; i < seg; i++) for (let j = 0; j < tube; j++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      const b0 = (j / tube) * Math.PI * 2, b1 = ((j + 1) / tube) * Math.PI * 2;
      this.quad(pt(a0, b0), pt(a1, b0), pt(a1, b1), pt(a0, b1), color, o.em || 0, o.mat || 0);
    }
  }
  data() { return new Float32Array(this.v); }
}

// Local-space placer: model a piece facing +Z at origin, then stand it
// somewhere with a yaw. This is the "stand" transform furniture uses.
class Placer {
  constructor(mesh, x, z, yaw = 0, y = 0) { this.m = mesh; this.x = x; this.z = z; this.yaw = yaw; this.y = y; }
  pt(lx, ly, lz) {
    const [wx, wy, wz] = rot([lx, ly, lz], this.yaw);
    return [this.x + wx, this.y + wy, this.z + wz];
  }
  box(lx, ly, lz, sx, sy, sz, color, o = {}) {
    const [x, y, z] = this.pt(lx, ly, lz);
    this.m.box(x, y, z, sx, sy, sz, color, { ...o, yaw: this.yaw + (o.yaw || 0) });
  }
  cyl(lx, ly, lz, r, h, color, o = {}) {
    const [x, y, z] = this.pt(lx, ly, lz);
    this.m.cyl(x, y, z, r, h, color, { ...o, yaw: this.yaw + (o.yaw || 0) });
  }
  lathe(lx, ly, lz, profile, color, o = {}) {
    const [x, y, z] = this.pt(lx, ly, lz);
    this.m.lathe(x, y, z, profile, color, { ...o, yaw: this.yaw + (o.yaw || 0) });
  }
  ellipsoid(lx, ly, lz, rx, ry, rz, color, o = {}) {
    const [x, y, z] = this.pt(lx, ly, lz);
    this.m.ellipsoid(x, y, z, rx, ry, rz, color, { ...o, yaw: this.yaw + (o.yaw || 0) });
  }
  disc(lx, ly, lz, r, color, o = {}) {
    const [x, y, z] = this.pt(lx, ly, lz);
    this.m.disc(x, y, z, r, color, { ...o, yaw: this.yaw + (o.yaw || 0) });
  }
  torus(lx, ly, lz, R, r, color, o = {}) {
    const [x, y, z] = this.pt(lx, ly, lz);
    this.m.torus(x, y, z, R, r, color, { ...o, yaw: this.yaw + (o.yaw || 0) });
  }
  rod(a, b, r0, r1, color, o = {}) {
    this.m.rod(this.pt(...a), this.pt(...b), r0, r1, color, o);
  }
}

// ---- palette -----------------------------------------------------------------
// Albedo palette. Lifted from near-black values: with a single torch these
// surfaces (desk tops, chair backs, shelf wood, floor tile) read as silhouettes
// only; the shader's exposure does the mood, the albedo just has to exist.
const C = {
  shelfWood: [0.40, 0.28, 0.17], shelfDark: [0.27, 0.19, 0.12],
  steel: [0.34, 0.37, 0.40], steelDark: [0.21, 0.23, 0.26],
  brass: [0.62, 0.46, 0.20], iron: [0.15, 0.15, 0.17],
  paper: [0.78, 0.74, 0.64], label: [0.68, 0.64, 0.54],
  floorA: [0.30, 0.28, 0.26], floorB: [0.20, 0.20, 0.19],
  ceiling: [0.24, 0.24, 0.22], beam: [0.18, 0.16, 0.14],
  crate: [0.46, 0.35, 0.22], red: [0.55, 0.11, 0.08],
  green: [0.14, 0.42, 0.20], amber: [1.0, 0.62, 0.18],
};
const BOOK_COLORS = [
  [0.38, 0.16, 0.12], [0.14, 0.24, 0.20], [0.16, 0.20, 0.34], [0.42, 0.33, 0.18],
  [0.30, 0.24, 0.30], [0.24, 0.30, 0.14], [0.48, 0.40, 0.28], [0.20, 0.16, 0.14],
];
const BOX_COLORS = [[0.45, 0.38, 0.26], [0.38, 0.36, 0.30], [0.30, 0.34, 0.28], [0.40, 0.30, 0.22]];

// ---- furniture pieces (each modeled part by part, facing +Z) -----------------

// One archive shelving face: uprights, shelf boards, cornice moulding,
// plinth, and rows of books / archive boxes with labels.
function shelfFace(m, cx, cz, yaw, seed) {
  const p = new Placer(m, cx, cz, yaw);
  const ob = { openBack: true };
  for (const s of [-1, 1]) p.box(s * 0.94, 1.55, 0.86, 0.10, 3.1, 0.26, C.shelfWood, { mat: MAT.wood, ...ob });
  p.box(0, 3.08, 0.86, 2.0, 0.12, 0.30, C.shelfWood, { mat: MAT.wood, ...ob });
  p.box(0, 3.18, 0.88, 2.08, 0.08, 0.36, C.shelfDark, { mat: MAT.wood, ...ob });
  p.box(0, 3.25, 0.86, 2.0, 0.07, 0.30, C.shelfWood, { mat: MAT.wood, ...ob });
  p.box(0, 0.09, 0.88, 2.0, 0.18, 0.32, C.shelfDark, { mat: MAT.wood, ...ob });
  p.box(0, 1.55, 0.74, 1.84, 3.0, 0.04, C.shelfDark, { mat: MAT.wood, ...ob });
  const levels = [0.20, 0.90, 1.60, 2.30];
  levels.forEach((baseY, li) => {
    p.box(0, baseY, 0.87, 1.84, 0.05, 0.26, C.shelfWood, { mat: MAT.wood, ...ob });
    if (hash(seed, li, 1) < 0.42) {
      // archive boxes: body + label (lid line via a darker top strip)
      let x = -0.86, bi = 0;
      while (x < 0.66) {
        const w = 0.42 + hash(seed + bi, li, 2) * 0.16;
        const col = BOX_COLORS[Math.floor(hash(seed + bi, li, 3) * BOX_COLORS.length)];
        const h = 0.48 + hash(seed + bi, li, 4) * 0.12;
        p.box(x + w / 2, baseY + 0.03 + h / 2, 0.87, w - 0.02, h, 0.22, col, { mat: MAT.paper, ...ob });
        p.box(x + w / 2, baseY + 0.03 + h - 0.025, 0.90, w, 0.05, 0.24, C.shelfDark, { mat: MAT.paper, ...ob });
        p.box(x + w / 2, baseY + 0.34, 0.99, w * 0.55, 0.15, 0.012, C.label, { mat: MAT.paper, ...ob });
        x += w + 0.015; bi++;
      }
    } else {
      // book clusters (cloth shader stripes read as individual spines),
      // plus a leaning volume and a horizontal stack for silhouette
      let x = -0.86, bi = 0;
      while (x < 0.62) {
        const r = hash(seed + bi * 3, li, 5);
        if (r > 0.90) {
          for (let sIdx = 0; sIdx < 3; sIdx++) {
            const col = BOOK_COLORS[Math.floor(hash(seed + bi + sIdx, li, 6) * BOOK_COLORS.length)];
            p.box(x + 0.17, baseY + 0.07 + sIdx * 0.085, 0.87, 0.34, 0.08, 0.24, col, { mat: MAT.cloth, ...ob });
          }
          x += 0.38; bi++; continue;
        }
        const w = 0.26 + hash(seed + bi, li, 7) * 0.18;
        const h = 0.46 + hash(seed + bi, li, 8) * 0.16;
        const col = BOOK_COLORS[Math.floor(hash(seed + bi, li, 9) * BOOK_COLORS.length)];
        p.box(x + w / 2, baseY + 0.03 + h / 2, 0.87, w, h, 0.20, col, { mat: MAT.cloth, ...ob });
        if (hash(seed + bi, li, 11) < 0.55)
          p.box(x + w / 2, baseY + 0.03 + h * 0.80, 0.975, w * 0.92, 0.02, 0.012, C.brass, { mat: MAT.metal, ...ob });
        x += w + 0.012; bi++;
      }
      const leanCol = BOOK_COLORS[Math.floor(hash(seed, li, 10) * BOOK_COLORS.length)];
      p.box(0.78, baseY + 0.27, 0.87, 0.09, 0.54, 0.20, leanCol, { mat: MAT.cloth, roll: 0.18, ...ob });
    }
  });
}

function crate(m, x, z, yaw, seed, stacked) {
  const p = new Placer(m, x, z, yaw);
  const one = (oy, dyaw) => {
    const q = new Placer(m, ...(() => { const t = p.pt(0, 0, 0); return [t[0], t[2]]; })(), yaw + dyaw, oy);
    q.box(0, 0.26, 0, 0.62, 0.52, 0.62, C.crate, { mat: MAT.wood });
    for (const yy of [0.06, 0.26, 0.46]) {
      q.box(0, yy, 0.315, 0.66, 0.09, 0.03, C.shelfWood, { mat: MAT.wood });
      q.box(0, yy, -0.315, 0.66, 0.09, 0.03, C.shelfWood, { mat: MAT.wood });
      q.box(0.315, yy, 0, 0.03, 0.09, 0.66, C.shelfWood, { mat: MAT.wood });
      q.box(-0.315, yy, 0, 0.03, 0.09, 0.66, C.shelfWood, { mat: MAT.wood });
    }
    q.box(0, 0.26, 0.32, 0.30, 0.16, 0.012, C.label, { mat: MAT.paper, roll: (hash(seed, oy) - 0.5) * 0.2 });
  };
  one(0, 0);
  if (stacked) one(0.54, 0.35);
}

function deskAndChair(m, x, z, yaw, seed, lamps) {
  const p = new Placer(m, x, z, yaw);
  p.box(0, 0.76, 0, 1.5, 0.06, 0.75, C.shelfWood, { mat: MAT.wood });          // top
  p.box(0, 0.72, 0, 1.42, 0.04, 0.68, C.shelfDark, { mat: MAT.wood });         // apron
  for (const sx of [-1, 1]) for (const sz of [-1, 1])
    p.lathe(sx * 0.68, 0, sz * 0.30, [[0.045, 0], [0.03, 0.18], [0.05, 0.38], [0.032, 0.58], [0.045, 0.73]], C.shelfDark, { mat: MAT.wood });
  // drawer pedestal
  p.box(-0.48, 0.40, 0, 0.44, 0.62, 0.64, C.steel, { mat: MAT.metal });
  for (let i = 0; i < 3; i++) {
    p.box(-0.48, 0.20 + i * 0.20, 0.335, 0.38, 0.16, 0.02, C.steelDark, { mat: MAT.metal });
    p.rod([-0.56, 0.20 + i * 0.20, 0.36], [-0.40, 0.20 + i * 0.20, 0.36], 0.012, 0.012, C.brass, { mat: MAT.metal });
  }
  // papers, ledger, ink bottle, desk lamp (some still on emergency power)
  p.box(0.18, 0.80, 0.05, 0.42, 0.015, 0.30, C.paper, { mat: MAT.paper, yaw: 0.18 });
  p.box(0.20, 0.815, 0.04, 0.40, 0.012, 0.28, C.paper, { mat: MAT.paper, yaw: -0.07 });
  p.box(-0.05, 0.82, -0.18, 0.34, 0.07, 0.26, BOOK_COLORS[0], { mat: MAT.cloth, yaw: 0.3 });
  p.cyl(0.48, 0.83, -0.16, 0.035, 0.09, C.iron, { mat: MAT.metal });
  p.cyl(0.62, 0.81, 0.18, 0.11, 0.04, C.iron, { mat: MAT.metal });
  p.rod([0.62, 0.83, 0.18], [0.55, 1.18, 0.10], 0.016, 0.016, C.iron, { mat: MAT.metal });
  p.lathe(0.50, 1.16, 0.07, [[0.02, 0.10], [0.05, 0.06], [0.13, -0.02], [0.15, -0.06]], C.green, { mat: MAT.metal, pitch: 0.5 });
  const deskLit = hash(seed, 31) < 0.45;
  p.ellipsoid(0.47, 1.10, 0.08, 0.035, 0.045, 0.035, [1, 0.82, 0.55], { em: deskLit ? 1.1 : 0.02 });
  if (deskLit && lamps) {
    const [lx, ly, lz] = p.pt(0.47, 1.08, 0.08);
    lamps.push({ x: lx, y: ly, z: lz, kind: 'desk' });
  }
  // chair, pushed back and turned
  const q = new Placer(m, ...(() => { const t = p.pt(0.15, 0, 0.78); return [t[0], t[2]]; })(), yaw + Math.PI + 0.4);
  q.box(0, 0.47, 0, 0.46, 0.05, 0.44, C.shelfWood, { mat: MAT.wood });
  for (const sx of [-1, 1]) for (const sz of [-1, 1])
    q.cyl(sx * 0.19, 0.23, sz * 0.18, 0.024, 0.46, C.shelfDark, { mat: MAT.wood });
  for (const sx of [-1, 1]) q.box(sx * 0.19, 0.78, -0.20, 0.045, 0.66, 0.045, C.shelfDark, { mat: MAT.wood });
  q.box(0, 1.06, -0.20, 0.42, 0.11, 0.035, C.shelfWood, { mat: MAT.wood });
  q.box(0, 0.84, -0.20, 0.38, 0.07, 0.03, C.shelfWood, { mat: MAT.wood });
}

function cardCatalog(m, x, z, yaw) {
  const p = new Placer(m, x, z, yaw);
  p.box(0, 0.72, 0, 1.30, 1.34, 0.48, C.shelfWood, { mat: MAT.wood });
  p.box(0, 1.42, 0, 1.38, 0.06, 0.54, C.shelfDark, { mat: MAT.wood });
  p.box(0, 0.04, 0, 1.34, 0.08, 0.52, C.shelfDark, { mat: MAT.wood });
  for (let r = 0; r < 6; r++) for (let cIdx = 0; cIdx < 5; cIdx++) {
    const lx = -0.50 + cIdx * 0.25, ly = 0.20 + r * 0.205;
    p.box(lx, ly, 0.245, 0.225, 0.18, 0.02, C.shelfDark, { mat: MAT.wood });
    p.box(lx, ly + 0.035, 0.26, 0.13, 0.055, 0.012, C.brass, { mat: MAT.metal });   // label holder
    p.box(lx, ly + 0.035, 0.268, 0.11, 0.04, 0.006, C.label, { mat: MAT.paper });
    p.torus(lx, ly - 0.045, 0.265, 0.028, 0.007, C.brass, { mat: MAT.metal, pitch: 0.4, seg: 10, tube: 5 }); // pull ring
  }
}

function ladder(m, x, z, yaw) {
  const p = new Placer(m, x, z, yaw);
  // leaning against the shelves: rails + rungs, top hooks
  for (const s of [-1, 1]) p.rod([s * 0.24, 0, 0.55], [s * 0.24, 2.9, 0.02], 0.032, 0.032, C.shelfWood, { mat: MAT.wood });
  for (let i = 0; i < 9; i++) {
    const t = i / 8, y = 0.28 + t * 2.45, zz = 0.55 - t * 0.48;
    p.rod([-0.24, y, zz], [0.24, y, zz], 0.022, 0.022, C.shelfDark, { mat: MAT.wood });
  }
  for (const s of [-1, 1]) p.torus(s * 0.24, 2.94, 0.0, 0.06, 0.014, C.iron, { mat: MAT.metal, yaw: Math.PI / 2 });
}

function cart(m, x, z, yaw, seed) {
  const p = new Placer(m, x, z, yaw);
  for (const ly of [0.28, 0.82]) {
    p.box(0, ly, 0, 0.95, 0.04, 0.55, C.steel, { mat: MAT.metal });
    p.box(0, ly + 0.07, 0.27, 0.95, 0.10, 0.025, C.steelDark, { mat: MAT.metal });
    p.box(0, ly + 0.07, -0.27, 0.95, 0.10, 0.025, C.steelDark, { mat: MAT.metal });
  }
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    p.cyl(sx * 0.43, 0.55, sz * 0.23, 0.02, 0.85, C.steelDark, { mat: MAT.metal });
    p.torus(sx * 0.43, 0.09, sz * 0.23, 0.085, 0.028, C.iron, { mat: MAT.metal, yaw: Math.PI / 2 });
  }
  p.rod([-0.55, 0.95, -0.23], [-0.55, 0.95, 0.23], 0.018, 0.018, C.steelDark, { mat: MAT.metal });
  // books riding on the cart
  let bx = -0.38;
  for (let i = 0; i < 6; i++) {
    const w = 0.06 + hash(seed + i, 1) * 0.05;
    p.box(bx + w / 2, 1.02, 0, w, 0.36, 0.26, BOOK_COLORS[i % BOOK_COLORS.length], { mat: MAT.cloth });
    bx += w + 0.01;
  }
  p.box(0.15, 0.42, 0, 0.5, 0.24, 0.38, BOX_COLORS[0], { mat: MAT.paper });
}

function radiator(m, x, z, yaw) {
  const p = new Placer(m, x, z, yaw);
  for (let i = 0; i < 9; i++) {
    const lx = -0.56 + i * 0.14;
    p.cyl(lx, 0.45, 0, 0.055, 0.72, C.steelDark, { mat: MAT.metal, seg: 10 });
    p.cyl(lx, 0.83, 0, 0.055, 0.06, C.steelDark, { mat: MAT.metal, seg: 10 });
    p.cyl(lx, 0.07, 0, 0.055, 0.06, C.steelDark, { mat: MAT.metal, seg: 10 });
  }
  p.rod([-0.68, 0.78, 0], [0.68, 0.78, 0], 0.035, 0.035, C.steelDark, { mat: MAT.metal });
  p.rod([-0.68, 0.12, 0], [0.68, 0.12, 0], 0.035, 0.035, C.steelDark, { mat: MAT.metal });
  p.cyl(0.78, 0.30, 0, 0.03, 0.6, C.steel, { mat: MAT.metal });
  p.torus(0.78, 0.66, 0, 0.09, 0.016, C.red, { mat: MAT.metal, pitch: Math.PI / 2 }); // valve wheel
}

function wallClock(m, x, z, yaw) {
  const p = new Placer(m, x, z, yaw, 2.35);
  p.cyl(0, 0, 0, 0.34, 0.07, C.shelfDark, { mat: MAT.wood, pitch: Math.PI / 2, seg: 24 });
  p.disc(0, 0, 0.04, 0.30, C.paper, { mat: MAT.paper });
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    p.box(Math.sin(a) * 0.25, Math.cos(a) * 0.25, 0.045, 0.018, i % 3 === 0 ? 0.055 : 0.03, 0.008, C.iron, { roll: -a });
  }
  p.box(0.045, 0.07, 0.05, 0.02, 0.17, 0.008, C.iron, { roll: -0.9 });   // hour hand, stopped
  p.box(-0.07, 0.03, 0.05, 0.014, 0.24, 0.008, C.iron, { roll: 1.25 });  // minute hand
  p.cyl(0, 0, 0.055, 0.02, 0.02, C.brass, { mat: MAT.metal, pitch: Math.PI / 2 });
}

function noticeBoard(m, x, z, yaw, seed) {
  const p = new Placer(m, x, z, yaw, 1.75);
  p.box(0, 0, 0, 1.15, 0.85, 0.05, C.shelfDark, { mat: MAT.wood });
  p.box(0, 0, 0.03, 1.03, 0.73, 0.02, [0.30, 0.24, 0.16], { mat: MAT.cloth });
  for (let i = 0; i < 7; i++) {
    const lx = -0.38 + (i % 3) * 0.36 + (hash(seed + i, 2) - 0.5) * 0.06;
    const ly = 0.18 - Math.floor(i / 3) * 0.34;
    p.box(lx, ly, 0.05, 0.24, 0.30, 0.008, C.paper, { mat: MAT.paper, roll: (hash(seed + i, 3) - 0.5) * 0.16 });
    p.ellipsoid(lx, ly + 0.13, 0.06, 0.014, 0.014, 0.014, C.red, {});
  }
}

function extinguisher(m, x, z, yaw) {
  const p = new Placer(m, x, z, yaw);
  p.lathe(0, 0, 0, [[0.001, 0], [0.085, 0.01], [0.095, 0.10], [0.095, 0.42], [0.07, 0.52], [0.03, 0.56]], C.red, { mat: MAT.metal });
  p.box(0, 0.26, 0.096, 0.11, 0.18, 0.008, C.label, { mat: MAT.paper });
  p.cyl(0, 0.60, 0, 0.025, 0.09, C.brass, { mat: MAT.metal });
  p.box(0, 0.66, 0, 0.20, 0.025, 0.04, C.iron, { mat: MAT.metal, roll: 0.12 });
  p.rod([0.03, 0.62, 0], [0.16, 0.48, 0.05], 0.016, 0.016, C.iron, { mat: MAT.metal });
  p.rod([0.16, 0.48, 0.05], [0.15, 0.30, 0.07], 0.016, 0.022, C.iron, { mat: MAT.metal });
}

function paperPile(m, x, z, yaw, seed) {
  const p = new Placer(m, x, z, yaw);
  for (let i = 0; i < 5; i++)
    p.box((hash(seed + i, 4) - 0.5) * 0.08, 0.012 + i * 0.014, (hash(seed + i, 5) - 0.5) * 0.08,
      0.44, 0.012, 0.32, C.paper, { mat: MAT.paper, yaw: (hash(seed + i, 6) - 0.5) * 0.7 });
  p.box(0.05, 0.10, 0, 0.36, 0.06, 0.28, BOOK_COLORS[2], { mat: MAT.cloth, yaw: 0.4 });
}

function hangingLamp(m, x, z, lit, lamps) {
  m.cyl(x, 3.05, z, 0.014, 0.5, C.iron, { mat: MAT.metal });
  m.lathe(x, 2.62, z, [[0.03, 0.20], [0.06, 0.14], [0.20, 0.02], [0.26, -0.04], [0.27, -0.07]],
    [0.16, 0.27, 0.21], { mat: MAT.metal, seg: 18 });
  m.ellipsoid(x, 2.56, z, 0.055, 0.07, 0.055, [1, 0.85, 0.6], { em: lit ? 1.3 : 0.02 });
  if (lit && lamps) lamps.push({ x, y: 2.52, z, kind: 'ceiling' });
}

// ---- static scene: architecture + furnishing ---------------------------------
export function buildStatic(map, mapN) {
  const m = new Mesh();
  const W = map[0], H = map[1];
  const walls = new Set();
  const wallCells = [];
  for (let i = 2; i < mapN; i += 2) {
    walls.add(`${map[i]},${map[i + 1]}`);
    wallCells.push([map[i], map[i + 1]]);
  }
  const isWall = (x, z) => x < 0 || z < 0 || x >= W || z >= H || walls.has(`${x},${z}`);

  // floor: worn checker tiles with grout base; ceiling panels + beams
  m.box(W, -0.06, H, W * 2, 0.12, H * 2, [0.05, 0.05, 0.05], { mat: MAT.stone });
  for (let cz = 0; cz < H; cz++) for (let cx = 0; cx < W; cx++) {
    const v = 0.85 + hash(cx, cz, 7) * 0.3;
    const base = (cx + cz) % 2 === 0 ? C.floorA : C.floorB;
    m.box(cx * 2 + 1, 0.012, cz * 2 + 1, 1.94, 0.024, 1.94,
      base.map((c) => c * v), { mat: MAT.tile });
  }
  m.box(W, 3.42, H, W * 2, 0.24, H * 2, C.ceiling, { mat: MAT.plaster });
  for (let cz = 0; cz <= H; cz += 2)
    m.box(W, 3.24, cz * 2, W * 2, 0.14, 0.24, C.beam, { mat: MAT.wood });
  for (let cx = 0; cx <= W; cx += 4)
    m.box(cx * 2, 3.26, H, 0.20, 0.10, H * 2, C.beam, { mat: MAT.wood });
  // ceiling pipes with elbows and a valve
  for (const off of [0.55, 0.78]) {
    m.rod([0.4, 3.12, off], [W * 2 - 0.4, 3.12, off], 0.055, 0.055, C.steelDark, { mat: MAT.metal });
    m.rod([off, 3.12, 0.4], [off, 3.12, H * 2 - 0.4], 0.045, 0.045, C.steelDark, { mat: MAT.metal });
  }
  for (let cx = 2; cx < W; cx += 5)
    m.torus(cx * 2 + 1, 3.12, 0.55, 0.085, 0.018, C.steel, { mat: MAT.metal, yaw: Math.PI / 2 });

  // shelving blocks: core + modeled face on every exposed side
  for (const [cx, cz] of wallCells) {
    const wx = cx * 2 + 1, wz = cz * 2 + 1;
    const v = 0.85 + hash(cx, cz) * 0.3;
    m.box(wx, 1.55, wz, 1.72, 3.1, 1.72, C.shelfDark.map((c) => c * v), { mat: MAT.wood });
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    dirs.forEach(([dx, dz], di) => {
      if (!isWall(cx + dx, cz + dz)) shelfFace(m, wx, wz, Math.atan2(dx, dz), cx * 31 + cz * 17 + di * 101);
    });
  }

  // furnishing: props against walls in open cells, deterministic
  let propCount = 0;
  const lamps = []; // lit fixtures, handed to the host as point lights
  for (let cz = 1; cz < H - 1; cz++) for (let cx = 1; cx < W - 1; cx++) {
    if (isWall(cx, cz)) continue;
    const wx = cx * 2 + 1, wz = cz * 2 + 1;
    if ((cx + cz) % 3 === 0 && hash(cx, cz, 11) < 0.5) hangingLamp(m, wx, wz, hash(cx, cz, 12) < 0.34, lamps);
    const wallDir = [[0, -1], [0, 1], [-1, 0], [1, 0]].find(([dx, dz]) => isWall(cx + dx, cz + dz));
    if (!wallDir) continue;
    const [dx, dz] = wallDir;
    const yaw = Math.atan2(-dx, -dz); // face into the room
    const px = wx + dx * 0.62, pz = wz + dz * 0.62;
    const r = hash(cx, cz, 13);
    const seed = cx * 13 + cz * 7;
    if (r < 0.10) { crate(m, px, pz, yaw + (hash(cx, cz, 14) - 0.5) * 0.4, seed, hash(cx, cz, 15) < 0.5); propCount++; }
    else if (r < 0.16) { cardCatalog(m, px, pz, yaw); propCount++; }
    else if (r < 0.21) { ladder(m, wx + dx * 0.35, wz + dz * 0.35, yaw); propCount++; }
    else if (r < 0.26) { radiator(m, px, pz, yaw); propCount++; }
    else if (r < 0.30) { cart(m, wx, wz, yaw + 0.3, seed); propCount++; }
    else if (r < 0.34) { paperPile(m, wx + (hash(cx, cz, 16) - 0.5), wz + (hash(cx, cz, 17) - 0.5), yaw, seed); propCount++; }
    else if (r < 0.37) { extinguisher(m, wx + dx * 0.78, wz + dz * 0.78, yaw); propCount++; }
    else if (r < 0.42) { deskAndChair(m, wx + dx * 0.30, wz + dz * 0.30, yaw, seed, lamps); propCount++; }
    // wall-mounted pieces on the shelf face itself
    const r2 = hash(cx, cz, 18);
    if (r2 < 0.05) wallClock(m, wx + dx * 0.96, wz + dz * 0.96, yaw);
    else if (r2 < 0.11) noticeBoard(m, wx + dx * 0.96, wz + dz * 0.96, yaw, seed);
    // scattered loose pages on the floor
    if (hash(cx, cz, 19) < 0.22) {
      m.box(wx + (hash(cx, cz, 20) - 0.5) * 1.2, 0.03, wz + (hash(cx, cz, 21) - 0.5) * 1.2,
        0.30, 0.006, 0.42, C.paper, { mat: MAT.paper, yaw: hash(cx, cz, 22) * Math.PI });
    }
  }
  return { data: m.data(), count: m.count, props: propCount, lamps };
}

// ---- dynamic pieces: pickups, exit door, the thing ---------------------------

function fileCabinet(m, x, z, yaw, time) {
  const p = new Placer(m, x, z, yaw);
  p.box(0, 0.75, 0, 1.05, 1.5, 0.58, C.steel, { mat: MAT.metal });
  p.box(0, 1.53, 0, 1.12, 0.06, 0.64, C.steelDark, { mat: MAT.metal });
  p.box(0, 0.05, 0, 1.10, 0.10, 0.62, C.steelDark, { mat: MAT.metal });
  for (let i = 0; i < 4; i++) {
    const ly = 0.28 + i * 0.34;
    if (i === 2) {
      // the glowing drawer, pulled open, folder inside
      const pulse = 0.55 + 0.3 * Math.sin(time * 3 + x);
      p.box(0, ly, 0.42, 0.92, 0.28, 0.30, C.steelDark, { mat: MAT.metal });
      p.box(0, ly + 0.02, 0.58, 0.98, 0.30, 0.04, C.amber, { em: pulse, mat: MAT.metal });
      p.box(0, ly + 0.16, 0.40, 0.70, 0.05, 0.34, C.amber, { em: pulse * 0.8, mat: MAT.paper });
      p.box(-0.12, ly + 0.24, 0.38, 0.34, 0.16, 0.03, C.paper, { mat: MAT.paper, pitch: -0.35 });
      p.box(0.14, ly + 0.22, 0.42, 0.30, 0.13, 0.03, [0.55, 0.42, 0.24], { mat: MAT.paper, pitch: -0.2, yaw: 0.15 });
      p.rod([-0.18, ly, 0.63], [0.18, ly, 0.63], 0.016, 0.016, C.iron, { mat: MAT.metal });
    } else {
      p.box(0, ly, 0.30, 0.94, 0.29, 0.03, C.steelDark, { mat: MAT.metal });
      p.box(0, ly + 0.07, 0.325, 0.30, 0.09, 0.012, C.brass, { mat: MAT.metal });
      p.box(0, ly + 0.07, 0.333, 0.26, 0.065, 0.006, C.label, { mat: MAT.paper });
      p.rod([-0.18, ly - 0.06, 0.34], [0.18, ly - 0.06, 0.34], 0.014, 0.014, C.steel, { mat: MAT.metal });
    }
  }
  // archive box left on top
  p.box(-0.18, 1.72, 0, 0.62, 0.32, 0.44, BOX_COLORS[1], { mat: MAT.paper, yaw: 0.12 });
  p.box(-0.18, 1.90, 0, 0.66, 0.05, 0.48, C.shelfDark, { mat: MAT.paper, yaw: 0.12 });
}

function batteryProp(m, x, z, time) {
  const bobY = 0.10 + Math.sin(time * 2.2 + x) * 0.03;
  const p = new Placer(m, x, z, time * 0.9, bobY);
  p.cyl(0, 0.03, 0, 0.30, 0.05, C.steelDark, { mat: MAT.metal, seg: 18 });      // plinth
  p.torus(0, 0.07, 0, 0.26, 0.018, [0.2, 0.9, 0.35], { em: 0.8, pitch: Math.PI / 2 });
  p.lathe(0, 0.06, 0, [[0.001, 0], [0.13, 0.01], [0.145, 0.08], [0.145, 0.44], [0.12, 0.52], [0.06, 0.56]],
    [0.16, 0.42, 0.20], { mat: MAT.metal, seg: 18 });
  p.cyl(0, 0.34, 0, 0.15, 0.20, [0.2, 0.9, 0.35], { em: 0.55, mat: MAT.metal, seg: 18 }); // charge band
  p.box(0, 0.20, 0.148, 0.14, 0.16, 0.008, C.label, { mat: MAT.paper });
  p.cyl(0, 0.66, 0, 0.055, 0.07, C.brass, { mat: MAT.metal });                  // terminal
  p.cyl(0, 0.72, 0, 0.03, 0.05, C.steel, { mat: MAT.metal });
}

function exitDoor(m, x, z, yaw, done, time) {
  const p = new Placer(m, x, z, yaw);
  // frame with stepped architrave
  for (const s of [-1, 1]) {
    p.box(s * 0.92, 1.35, 0, 0.18, 2.7, 0.30, C.steelDark, { mat: MAT.metal });
    p.box(s * 1.04, 1.35, 0.02, 0.10, 2.82, 0.34, C.shelfDark, { mat: MAT.wood });
  }
  p.box(0, 2.78, 0, 2.02, 0.20, 0.30, C.steelDark, { mat: MAT.metal });
  p.box(0, 2.94, 0.02, 2.18, 0.12, 0.34, C.shelfDark, { mat: MAT.wood });
  // double doors with recessed panels
  for (const s of [-1, 1]) {
    p.box(s * 0.42, 1.32, 0, 0.80, 2.58, 0.10, [0.14, 0.20, 0.16], { mat: MAT.metal });
    for (const py of [0.62, 1.42, 2.12]) {
      p.box(s * 0.42, py, 0.055, 0.58, py === 1.42 ? 0.62 : 0.52, 0.02, [0.10, 0.15, 0.12], { mat: MAT.metal });
      p.box(s * 0.42, py, 0.07, 0.46, (py === 1.42 ? 0.62 : 0.52) - 0.14, 0.015, [0.16, 0.23, 0.18], { mat: MAT.metal });
    }
    // push bar + mounts
    p.rod([s * 0.10, 1.08, 0.14], [s * 0.74, 1.08, 0.14], 0.024, 0.024, C.steel, { mat: MAT.metal });
    p.rod([s * 0.12, 1.08, 0.06], [s * 0.12, 1.08, 0.14], 0.018, 0.018, C.steelDark, { mat: MAT.metal });
    p.rod([s * 0.72, 1.08, 0.06], [s * 0.72, 1.08, 0.14], 0.018, 0.018, C.steelDark, { mat: MAT.metal });
    // small wired-glass window, faint light behind it when done
    p.box(s * 0.42, 2.12, 0.085, 0.34, 0.38, 0.012, [0.35, 0.5, 0.4], { em: done ? 0.7 : 0.08, mat: MAT.metal });
  }
  p.box(0, 0.04, 0.10, 1.9, 0.08, 0.42, C.steelDark, { mat: MAT.metal }); // threshold
  // EXIT sign: housing, glowing face, arrow bars
  const glow = done ? 1.5 : 0.5 + 0.08 * Math.sin(time * 7);
  p.box(0, 3.12, 0.10, 1.15, 0.34, 0.14, C.iron, { mat: MAT.metal });
  p.box(0, 3.12, 0.18, 1.05, 0.26, 0.02, [0.2, 1.0, 0.45], { em: glow });
  for (let i = 0; i < 4; i++)
    p.box(-0.36 + i * 0.17, 3.12, 0.195, 0.09, 0.16, 0.008, [0.02, 0.10, 0.04], {});
  p.box(0.38, 3.12, 0.195, 0.22, 0.05, 0.008, [0.02, 0.10, 0.04], {});
  p.box(0.44, 3.17, 0.195, 0.14, 0.05, 0.008, [0.02, 0.10, 0.04], { roll: -0.7 });
  p.box(0.44, 3.07, 0.195, 0.14, 0.05, 0.008, [0.02, 0.10, 0.04], { roll: 0.7 });
}

// The thing: assembled from ellipsoids, lathe torso, rod limbs with
// joints and claw cones, rib arcs, elongated head with jaw and teeth.
function monster(m, mx, mz, mvx, mvz, time, alert) {
  const yaw = Math.atan2(mvx, mvz);
  const sway = Math.sin(time * 1.7) * 0.07;
  const breathe = 1 + Math.sin(time * 2.3) * 0.03;
  const p = new Placer(m, mx, mz, yaw);
  const skin = [0.030, 0.028, 0.034], skin2 = [0.045, 0.040, 0.048];
  const step = Math.sin(time * 3.4) * (alert > 0.5 ? 0.30 : 0.16);
  // legs: thigh + shin + foot, alternating stride
  for (const s of [-1, 1]) {
    const fwd = s * step;
    p.rod([s * 0.17, 1.30, 0], [s * 0.22, 0.72, fwd * 0.5], 0.105, 0.07, skin, { seg: 10 });
    p.rod([s * 0.22, 0.72, fwd * 0.5], [s * 0.20, 0.10, fwd], 0.065, 0.045, skin, { seg: 10 });
    p.ellipsoid(s * 0.20, 0.06, fwd + 0.10, 0.075, 0.05, 0.17, skin2, {});
    for (let t = -1; t <= 1; t++)
      p.rod([s * 0.20 + t * 0.05, 0.045, fwd + 0.24], [s * 0.20 + t * 0.07, 0.02, fwd + 0.38], 0.018, 0.002, skin2, { seg: 6 });
  }
  // pelvis + lathe torso (waist narrow, chest broad), leaning forward
  p.ellipsoid(sway * 0.4, 1.38, 0, 0.30, 0.22, 0.21, skin, {});
  p.lathe(sway * 0.6, 1.42, 0.02,
    [[0.20, 0], [0.24, 0.22], [0.20, 0.48], [0.30, 0.78], [0.36, 1.02], [0.28, 1.22], [0.13, 1.34]],
    skin, { seg: 16, sx: 1.25 * breathe, sz: 0.78, pitch: 0.10 });
  // rib arcs wrapping the chest
  for (let i = 0; i < 4; i++) {
    const ry = 2.02 + i * 0.16, rr = 0.40 - i * 0.035;
    p.torus(sway * 0.6, ry, 0.05, rr, 0.020, skin2, { pitch: Math.PI / 2 + 0.10, seg: 20, tube: 6 });
  }
  // shoulders + long arms: upper, forearm, hand, claw fingers
  for (const s of [-1, 1]) {
    const swing = -s * step * 0.7;
    const sh = [s * 0.44 + sway * 0.6, 2.52, 0.06];
    const el = [s * 0.58 + sway, 1.78, swing * 0.5];
    const wr = [s * 0.52 + sway * 1.2, 1.02, swing + 0.12];
    p.ellipsoid(sh[0], sh[1], sh[2], 0.15, 0.17, 0.15, skin, {});
    p.rod(sh, el, 0.085, 0.06, skin, { seg: 10 });
    p.ellipsoid(el[0], el[1], el[2], 0.075, 0.085, 0.075, skin2, {});
    p.rod(el, wr, 0.055, 0.038, skin, { seg: 10 });
    p.ellipsoid(wr[0], wr[1] - 0.06, wr[2], 0.07, 0.11, 0.06, skin2, {});
    for (let fIdx = -1; fIdx <= 1; fIdx++) {
      const base = [wr[0] + fIdx * 0.055, wr[1] - 0.15, wr[2] + 0.02];
      const mid = [base[0] + fIdx * 0.03, base[1] - 0.16, base[2] + 0.07];
      const tip = [mid[0] + fIdx * 0.02, mid[1] - 0.15, mid[2] + 0.03];
      p.rod(base, mid, 0.020, 0.014, skin2, { seg: 6 });
      p.rod(mid, tip, 0.013, 0.001, [0.35, 0.32, 0.28], { seg: 6 });
    }
  }
  // neck + elongated head, jaw, teeth, eyes
  p.rod([sway * 0.6, 2.68, 0.08], [sway, 2.92, 0.16], 0.09, 0.075, skin, { seg: 10 });
  const hx = sway, hy = 3.08, hz = 0.20;
  p.ellipsoid(hx, hy, hz, 0.20, 0.27, 0.24, skin2, { pitch: 0.18 });
  p.ellipsoid(hx, hy - 0.10, hz + 0.16, 0.15, 0.16, 0.16, skin, { pitch: 0.18 }); // muzzle
  const jawOpen = alert > 0.5 ? 0.16 : 0.05;
  p.box(hx, hy - 0.30 - jawOpen * 0.4, hz + 0.14, 0.22, 0.07, 0.34, skin, { pitch: 0.18 + jawOpen });
  for (let t = -2; t <= 2; t++) {
    p.rod([hx + t * 0.055, hy - 0.20, hz + 0.30], [hx + t * 0.055, hy - 0.30, hz + 0.31], 0.014, 0.001, [0.55, 0.52, 0.45], { seg: 5 });
    p.rod([hx + t * 0.05, hy - 0.27 - jawOpen * 0.4, hz + 0.28], [hx + t * 0.05, hy - 0.20 - jawOpen * 0.4, hz + 0.29], 0.011, 0.001, [0.55, 0.52, 0.45], { seg: 5 });
  }
  for (const s of [-1, 1]) {
    p.ellipsoid(hx + s * 0.095, hy + 0.06, hz + 0.20, 0.032, 0.032, 0.032, [1.0, 0.05, 0.03], { em: 2.4 });
    p.rod([hx + s * 0.16, hy + 0.14, hz - 0.05], [hx + s * 0.30, hy + 0.34, hz - 0.22], 0.028, 0.002, skin, { seg: 6 }); // horn
  }
}

export function buildDynamic(f, n) {
  const m = new Mesh();
  const px = f[0], pz = f[2], files = f[6], total = f[7];
  const mx = f[11], mz = f[12], mvx = f[13], mvz = f[14], time = f[15], alert = f[17];
  for (let i = 20; i + 3 < n - 2; i += 4) {
    const x = f[i], z = f[i + 1], kind = f[i + 2], active = f[i + 3];
    if (!active) continue;
    if (kind === 0) fileCabinet(m, x, z, Math.atan2(px - x, pz - z), time);
    else batteryProp(m, x, z, time);
  }
  exitDoor(m, f[n - 2], f[n - 1], Math.atan2(px - f[n - 2], pz - f[n - 1]), files >= total, time);
  monster(m, mx, mz, mvx, mvz, time, alert);
  return { data: m.data(), count: m.count };
}
