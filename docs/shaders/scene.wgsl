// Scene pass: HDR (rgba16float) lighting. Hemisphere ambient, wrap
// diffuse, torch cone + hotspot + spill (direct beam shadowed via the
// shadow pass), 12 point lights selected by Blood, procedural materials,
// fog, alert red creep and end-state tint. Exposure / gamma / vignette /
// grain / bloom live in post.wgsl. Uniform layout must match
// shadow.wgsl and host.js: globals(64 floats) + lights(96 floats).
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
@group(0) @binding(1) var shadow_tex: texture_depth_2d;
@group(0) @binding(2) var shadow_samp: sampler_comparison;
@group(0) @binding(3) var tex_arr: texture_2d_array<f32>;
@group(0) @binding(4) var tex_samp: sampler;

// Per-draw model matrix, bound with a dynamic offset (256-byte stride).
struct Model {
  model: mat4x4<f32>,
  glow: f32,
  pad: array<f32, 3>,
};
@group(1) @binding(0) var<uniform> m: Model;

struct VSOut {
  @builtin(position) clip: vec4<f32>,
  @location(0) world: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) color: vec3<f32>,
  @location(3) emissive: f32,
  @location(4) ndc: vec2<f32>,
  @location(5) mat: f32,
  @location(6) shadow_pos: vec4<f32>,
  @location(7) glow: f32,
  @location(8) uv: vec2<f32>,
};

@vertex
fn vs(@location(0) pos: vec3<f32>, @location(1) normal: vec3<f32>,
      @location(2) color: vec3<f32>, @location(3) emissive: f32,
      @location(4) mat: f32, @location(5) uv: vec2<f32>) -> VSOut {
  var out: VSOut;
  let world = (m.model * vec4<f32>(pos, 1.0)).xyz;
  out.world = world;
  out.normal = (m.model * vec4<f32>(normal, 0.0)).xyz;
  out.color = color;
  out.emissive = emissive;
  out.mat = mat;
  out.glow = m.glow;
  out.uv = uv;
  out.clip = u.view_proj * vec4<f32>(world, 1.0);
  out.ndc = out.clip.xy / out.clip.w;
  out.shadow_pos = u.shadow_vp * vec4<f32>(world, 1.0);
  return out;
}

fn hash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}

// Wrap diffuse: light bends around edges so furniture sides, chair legs and
// shelf uprights are shaded, not clipped to black.
fn wrap_diff(n: vec3<f32>, l: vec3<f32>) -> f32 {
  let w = clamp((dot(n, l) + 0.55) / 1.55, 0.0, 1.0);
  return w * w * (3.0 - 2.0 * w);
}

// PCF 3x3 torch shadow. Outside the shadow frustum the beam stays lit;
// the factor fades to lit at the frustum edge to avoid a hard border.
fn torch_shadow(sp: vec4<f32>) -> f32 {
  if (sp.w <= 0.0) { return 1.0; }
  let ndc = sp.xyz / sp.w;
  let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  if (ndc.z < 0.0 || ndc.z > 1.0) { return 1.0; }
  let edge = smoothstep(0.0, 0.08, uv.x) * smoothstep(1.0, 0.92, uv.x)
           * smoothstep(0.0, 0.08, uv.y) * smoothstep(1.0, 0.92, uv.y);
  if (edge <= 0.0) { return 1.0; }
  let texel = 1.0 / 1024.0;
  let depth = ndc.z - 0.005; // bias against acne
  var sum = textureSampleCompareLevel(shadow_tex, shadow_samp, uv, depth);
  sum += textureSampleCompareLevel(shadow_tex, shadow_samp, uv + vec2<f32>(-texel, -texel), depth);
  sum += textureSampleCompareLevel(shadow_tex, shadow_samp, uv + vec2<f32>( texel, -texel), depth);
  sum += textureSampleCompareLevel(shadow_tex, shadow_samp, uv + vec2<f32>(-texel,  texel), depth);
  sum += textureSampleCompareLevel(shadow_tex, shadow_samp, uv + vec2<f32>( texel,  texel), depth);
  return mix(1.0, sum * 0.2, edge);
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let to_frag = in.world - u.cam.xyz;
  let dist = length(to_frag);
  let dir = to_frag / max(dist, 0.001);
  let n_len2 = dot(in.normal, in.normal);
  let n = select(vec3<f32>(0.0, 1.0, 0.0), in.normal * inverseSqrt(n_len2), n_len2 > 1e-8);

  // Sample Blood-synthesized 2D texture array by material id.
  // Layers: 0 wood, 1 books, 2 tile, 3 plaster, 4 metal, 5 paper, 6 skin, 7 wall.
  var base = in.color;
  var layer: i32 = -1;
  var spec_pow: f32 = 0.0;
  if (in.mat > 0.5 && in.mat < 1.5) { layer = 0; }
  else if (in.mat > 1.5 && in.mat < 2.5) { layer = 4; spec_pow = 0.28; }
  else if (in.mat > 2.5 && in.mat < 3.5) { layer = 5; }
  else if (in.mat > 3.5 && in.mat < 4.5) { layer = 2; spec_pow = 0.16; }
  else if (in.mat > 4.5 && in.mat < 5.5) { layer = 0; }
  else if (in.mat > 5.5 && in.mat < 6.5) { layer = 3; }
  else if (in.mat > 6.5 && in.mat < 7.5) { layer = 7; }
  else if (in.mat > 7.5 && in.mat < 8.5) { layer = 1; }
  else if (in.mat > 8.5) { layer = 6; spec_pow = 0.22; }
  if (layer >= 0) {
    let texel = textureSampleLevel(tex_arr, tex_samp, in.uv, u32(layer), 0.0).rgb;
    base *= texel;
  }

  // Oppressive basement ambient: near-pitch darkness away from light.
  let hemi = mix(vec3<f32>(0.004, 0.004, 0.005), vec3<f32>(0.011, 0.013, 0.018),
                 n.y * 0.5 + 0.5);
  var light = hemi;

  // Emergency flash: dying cold fluorescent flicker overhead.
  light += vec3<f32>(0.42, 0.56, 0.78) * u.fx.x * (0.35 + 0.65 * max(n.y, 0.0));

  // Torch: focused cone + wet specular glint + subtle close spill.
  var spec = vec3<f32>(0.0);
  if (u.cam.w > 0.5) {
    let cosang = dot(dir, normalize(u.torch_dir.xyz));
    let cone = smoothstep(0.62, 0.94, cosang);
    let hotspot = smoothstep(0.92, 0.995, cosang);
    let atten = 1.0 / (1.0 + 0.22 * dist + 0.025 * dist * dist);
    let sh = 0.18 + 0.82 * torch_shadow(in.shadow_pos);
    let beam = (cone * 0.80 + hotspot * 0.95) * atten * wrap_diff(n, -dir) * sh;
    let spill = 0.10 / (1.0 + 0.45 * dist + 0.18 * dist * dist)
              * (0.45 + 0.55 * wrap_diff(n, -dir));
    light += vec3<f32>(0.95, 0.84, 0.64) * (beam * 4.6 + spill) * u.torch_dir.w;
    if (spec_pow > 0.0) {
      let s = pow(max(dot(n, -dir), 0.0), 28.0) * cone * atten * sh * spec_pow;
      spec += vec3<f32>(0.95, 0.88, 0.76) * s * 2.2 * u.torch_dir.w;
    }
  }

  // Point lights: dim dying lamps, glowing pickups, exit, monster eyes.
  for (var i = 0; i < 12; i++) {
    let lp = u.light_pos[i];
    let lc = u.light_col[i];
    if (lc.w <= 0.001) { continue; }
    let lv = lp.xyz - in.world;
    let ld = length(lv);
    let fall = clamp(1.0 - ld / lp.w, 0.0, 1.0);
    let att = fall * fall / (1.0 + 0.28 * ld);
    light += lc.rgb * lc.w * att * wrap_diff(n, lv / max(ld, 0.001));
  }

  var col = base * light + spec + base * in.emissive * 1.45 * in.glow;

  // Dense horror fog: corridors beyond ~12 m vanish into cold blackness.
  let fog = exp(-dist * 0.090);
  col = mix(vec3<f32>(0.003, 0.004, 0.007), col, fog);

  // Subtle dark-crimson vignette when it is hunting you (gentle on the eyes).
  if (u.misc.y > 0.5) {
    col += vec3<f32>(0.025, 0.002, 0.002) * dot(in.ndc, in.ndc);
  }
  if (u.misc.z > 0.5 && u.misc.z < 1.5) { col = mix(col, vec3<f32>(0.12, 0.01, 0.01), 0.40); }
  if (u.misc.z > 1.5) { col = mix(col, vec3<f32>(0.30, 0.24, 0.12), 0.35); }

  return vec4<f32>(col, 1.0);
}
