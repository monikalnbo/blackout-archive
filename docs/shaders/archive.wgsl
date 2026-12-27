// Blackout Archive WGSL shader (standalone file, modeled after hell-house).
// All transforms, lights, flicker, and flash values are computed in Blood.

const MAX_LIGHTS: u32 = 12u;

struct Uni {
  view_proj: mat4x4<f32>,
  cam: vec4<f32>,       // xyz eye, w torch on
  torch_dir: vec4<f32>, // xyz forward, w flicker (smoothed, floored)
  misc: vec4<f32>,      // time, alert, state, aspect
  fx: vec4<f32>,        // emergency flash, monster dist, battery 0..1, exposure
  light_pos: array<vec4<f32>, MAX_LIGHTS>, // xyz, w radius
  light_col: array<vec4<f32>, MAX_LIGHTS>, // rgb, w intensity
};

struct Draw {
  meta: vec4<f32>, // first, count, mat_idx, em_mul
  tint: vec4<f32>, // r, g, b, flags
};

@group(0) @binding(0) var<uniform> u: Uni;
@group(0) @binding(1) var<storage, read> mats: array<mat4x4<f32>>;
@group(0) @binding(2) var<storage, read> draws: array<Draw>;

struct VSOut {
  @builtin(position) clip: vec4<f32>,
  @location(0) world: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) color: vec3<f32>,
  @location(3) emissive: f32,
  @location(4) ndc: vec2<f32>,
  @location(5) mat: f32,
};

@vertex
fn vs(
  @builtin(instance_index) draw_idx: u32,
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) color: vec3<f32>,
  @location(3) emissive: f32,
  @location(4) mat: f32
) -> VSOut {
  let d = draws[draw_idx];
  let m = mats[u32(d.meta.z)];
  let wp = m * vec4<f32>(pos, 1.0);
  let wn = (m * vec4<f32>(normal, 0.0)).xyz;
  var out: VSOut;
  out.world = wp.xyz;
  out.normal = wn;
  out.color = color * d.tint.rgb;
  out.emissive = emissive * d.meta.w;
  out.mat = mat;
  out.clip = u.view_proj * wp;
  out.ndc = out.clip.xy / out.clip.w;
  return out;
}

fn hash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}

// Wrap diffuse so furniture sides, chair legs, and shelf uprights catch light.
fn wrap_diff(n: vec3<f32>, l: vec3<f32>) -> f32 {
  let w = clamp((dot(n, l) + 0.55) / 1.55, 0.0, 1.0);
  return w * w * (3.0 - 2.0 * w);
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let to_frag = in.world - u.cam.xyz;
  let dist = length(to_frag);
  let dir = to_frag / max(dist, 0.001);
  let n = normalize(in.normal);

  // Procedural materials: wood / metal / paper / tile / cloth / plaster
  var base = in.color;
  let grain = hash(floor(in.world.xz * 24.0) + floor(in.world.yy * 24.0));
  if (in.mat > 0.5 && in.mat < 1.5) {
    base *= 0.84 + 0.28 * fract(sin((in.world.x + in.world.z) * 22.0 + in.world.y * 3.0) * 0.5 + 0.5);
    base *= 0.93 + grain * 0.14;
  } else if (in.mat > 1.5 && in.mat < 2.5) {
    base *= 0.92 + grain * 0.16;
  } else if (in.mat > 2.5 && in.mat < 3.5) {
    base *= 0.92 + grain * 0.14;
  } else if (in.mat > 3.5 && in.mat < 4.5) {
    base *= 0.82 + hash(floor(in.world.xz * 6.0)) * 0.34;
  } else if (in.mat > 4.5 && in.mat < 5.5) {
    base *= 0.90 + 0.10 * sin(in.world.y * 160.0) * sin((in.world.x + in.world.z) * 160.0);
  } else if (in.mat > 5.5) {
    base *= 0.86 + hash(floor(in.world.xz * 9.0) + floor(in.world.yy * 9.0)) * 0.28;
  }

  let hemi = mix(vec3<f32>(0.020, 0.017, 0.014), vec3<f32>(0.048, 0.054, 0.072), n.y * 0.5 + 0.5);
  var light = hemi;
  light += vec3<f32>(0.55, 0.68, 0.85) * u.fx.x * (0.35 + 0.65 * max(n.y, 0.0));

  if (u.cam.w > 0.5) {
    let cosang = dot(dir, normalize(u.torch_dir.xyz));
    let cone = smoothstep(0.52, 0.92, cosang);
    let hotspot = smoothstep(0.90, 0.995, cosang);
    let atten = 1.0 / (1.0 + 0.16 * dist + 0.012 * dist * dist);
    let beam = (cone * 0.85 + hotspot * 0.75) * atten * wrap_diff(n, -dir);
    let spill = 0.24 / (1.0 + 0.30 * dist + 0.09 * dist * dist) * (0.45 + 0.55 * wrap_diff(n, -dir));
    light += vec3<f32>(1.0, 0.85, 0.60) * (beam * 3.9 + spill) * u.torch_dir.w;
  }

  for (var i = 0u; i < MAX_LIGHTS; i++) {
    let lp = u.light_pos[i];
    let lc = u.light_col[i];
    if (lc.w <= 0.001) { continue; }
    let lv = lp.xyz - in.world;
    let ld = length(lv);
    let fall = clamp(1.0 - ld / lp.w, 0.0, 1.0);
    let att = fall * fall / (1.0 + 0.22 * ld);
    light += lc.rgb * lc.w * att * wrap_diff(n, lv / max(ld, 0.001));
  }

  var col = base * light + base * in.emissive * 1.35;
  let fog = exp(-dist * 0.038);
  col = mix(vec3<f32>(0.010, 0.012, 0.018), col, fog);

  if (u.misc.y > 0.5) {
    col += vec3<f32>(0.10, 0.0, 0.0) * dot(in.ndc, in.ndc) * (0.6 + 0.4 * sin(u.misc.x * 6.0));
  }
  if (u.misc.z > 0.5 && u.misc.z < 1.5) { col = mix(col, vec3<f32>(0.25, 0.01, 0.01), 0.55); }
  if (u.misc.z > 1.5) { col = mix(col, vec3<f32>(0.30, 0.24, 0.12), 0.35); }

  col *= u.fx.w;
  col = col / (1.0 + col * 0.32);
  col = pow(col, vec3<f32>(0.4545));

  let vig = 1.0 - 0.42 * dot(in.ndc, in.ndc);
  col *= vig;
  col += (hash(in.ndc * 913.7 + u.misc.x) - 0.5) * 0.012;
  return vec4<f32>(col, 1.0);
}
