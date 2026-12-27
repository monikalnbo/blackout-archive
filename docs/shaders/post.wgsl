// Post pass: fullscreen triangle over the HDR scene texture.
// Cheap bloom (bright-pass multi-tap blur), exposure, soft highlight
// rolloff, gamma to the (non-sRGB) canvas, vignette, film grain.
struct Post {
  time: f32,
  exposure: f32,
  res: vec2<f32>,
};
@group(0) @binding(0) var scene_tex: texture_2d<f32>;
@group(0) @binding(1) var scene_samp: sampler;
@group(0) @binding(2) var<uniform> p: Post;

struct VSOut {
  @builtin(position) clip: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) ndc: vec2<f32>,
};

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VSOut {
  var out: VSOut;
  let xy = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  out.uv = xy;
  out.ndc = xy * 2.0 - 1.0;
  out.clip = vec4<f32>(out.ndc, 0.0, 1.0);
  return out;
}

fn hash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}

fn bright(uv: vec2<f32>) -> vec3<f32> {
  let c = textureSampleLevel(scene_tex, scene_samp, uv, 0.0).rgb;
  return max(c - vec3<f32>(0.78), vec3<f32>(0.0));
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  // Note: uv.y grows upward here (clip space), so flip for texture space.
  let uv = vec2<f32>(in.uv.x, 1.0 - in.uv.y);
  let texel = 1.0 / p.res;
  var col = textureSampleLevel(scene_tex, scene_samp, uv, 0.0).rgb;

  // Bloom: bright pass blurred at three radii (13 taps), added back soft.
  var bloom = bright(uv) * 0.30;
  let r1 = texel * 2.0;
  let r2 = texel * 5.0;
  let r3 = texel * 11.0;
  bloom += (bright(uv + vec2<f32>( r1.x, 0.0)) + bright(uv + vec2<f32>(-r1.x, 0.0))
          + bright(uv + vec2<f32>(0.0,  r1.y)) + bright(uv + vec2<f32>(0.0, -r1.y))) * 0.11;
  bloom += (bright(uv + vec2<f32>( r2.x,  r2.y)) + bright(uv + vec2<f32>(-r2.x,  r2.y))
          + bright(uv + vec2<f32>( r2.x, -r2.y)) + bright(uv + vec2<f32>(-r2.x, -r2.y))) * 0.075;
  bloom += (bright(uv + vec2<f32>( r3.x, 0.0)) + bright(uv + vec2<f32>(-r3.x, 0.0))
          + bright(uv + vec2<f32>(0.0,  r3.y)) + bright(uv + vec2<f32>(0.0, -r3.y))) * 0.045;
  col += bloom * 0.45;

  // Exposure, soft highlight rolloff, gamma to the (non-sRGB) canvas.
  col *= p.exposure;
  col = col / (1.0 + col * 0.35);
  col = pow(max(col, vec3<f32>(0.0)), vec3<f32>(0.4545));

  let vig = 1.0 - 0.62 * dot(in.ndc, in.ndc);
  col *= max(vig, 0.0);
  col += (hash(in.ndc * 913.7 + p.time) - 0.5) * 0.016;
  return vec4<f32>(col, 1.0);
}
