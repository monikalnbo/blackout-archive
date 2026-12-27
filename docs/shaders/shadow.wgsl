// Shadow pass: render scene depth from the torch viewpoint.
// Matrices, light selection and flicker all come from Blood (globals);
// this shader only transforms vertices. Uniform layout must match
// scene.wgsl and host.js: globals(64 floats) + lights(96 floats).
struct Uni {
  view_proj: mat4x4<f32>,   // globals[0..15]
  cam: vec4<f32>,           // [16..19] eye xyz, torch on
  torch_dir: vec4<f32>,     // [20..23] forward xyz, flicker
  misc: vec4<f32>,          // [24..27] time, alert, state, aspect
  fx: vec4<f32>,            // [28..31] flash, monster dist, battery01, exposure
  hud: vec4<f32>,           // [32..35] files, total, battery, msg code
  player: vec4<f32>,        // [36..39] px, py, pz, yaw
  player2: vec4<f32>,       // [40..43] pitch, mx, mz, dread
  gains: vec4<f32>,         // [44..47] hum, breath, drone, air
  shadow_vp: mat4x4<f32>,   // [48..63]
  light_pos: array<vec4<f32>, 12>, // lights[0..47]  xyz, radius
  light_col: array<vec4<f32>, 12>, // lights[48..95] rgb, intensity
};
@group(0) @binding(0) var<uniform> u: Uni;

// Per-draw model matrix, bound with a dynamic offset (256-byte stride).
struct Model {
  model: mat4x4<f32>,
  glow: f32,
  pad: array<f32, 3>,
};
@group(1) @binding(0) var<uniform> m: Model;

@vertex
fn vs(@location(0) pos: vec3<f32>) -> @builtin(position) vec4<f32> {
  return u.shadow_vp * m.model * vec4<f32>(pos, 1.0);
}
