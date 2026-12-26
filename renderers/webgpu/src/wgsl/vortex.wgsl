// Vortex: radial swirl around the center, crossfading between slides.
// Port of the WebGL2 `vortex` branch, unchanged math but evaluated in
// top-origin UVs. Deterministic: depends only on progress.
//   p = 0 -> envelope = 0, blend = 0 -> `from`;
//   p = 1 -> envelope = 0, blend = 1 -> `to`.
// Shared binding layout for the neoxml WebGPU transition effects.
// params.dir is the screen-space motion vector in vgpu's top-origin UV space
// (y grows downward): l = (-1, 0), r = (1, 0), u = (0, -1), d = (0, 1).
struct Params {
  progress: f32,
  dir: vec2f,
  aspect: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var fromTex: texture_2d<f32>;
@group(0) @binding(2) var toTex: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;

fn inside(uv: vec2f) -> bool {
  return uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0;
}

// Source slides composite over black: rgb is premultiplied by alpha and the
// final frame is opaque, matching the WebGL2 transition pack's semantics.
fn fromAt(uv: vec2f) -> vec3f {
  if (!inside(uv)) {
    return vec3f(0.0);
  }
  let c = textureSampleLevel(fromTex, samp, uv, 0.0);
  return c.rgb * c.a;
}

fn toAt(uv: vec2f) -> vec3f {
  if (!inside(uv)) {
    return vec3f(0.0);
  }
  let c = textureSampleLevel(toTex, samp, uv, 0.0);
  return c.rgb * c.a;
}

fn rotateVec(v: vec2f, a: f32) -> vec2f {
  let c = cos(a);
  let s = sin(a);
  return vec2f(c * v.x - s * v.y, s * v.x + c * v.y);
}

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let p = clamp(params.progress, 0.0, 1.0);
  let aspect = max(params.aspect, 0.0001);
  let c = (uv - vec2f(0.5)) * vec2f(aspect, 1.0);
  let r = length(c);
  let maxR = length(vec2f(0.5 * aspect, 0.5));
  let falloff = 1.0 - smoothstep(0.0, maxR, r);
  let envelope = sin(3.141592653589793 * p);
  let angle = 3.0 * falloff * envelope;
  let zoom = 1.0 + 0.10 * falloff * envelope;
  let cFrom = rotateVec(c * zoom, angle * (1.0 - 0.35 * p));
  let cTo = rotateVec(c * zoom, -angle * 0.65 * (0.35 + 0.65 * p));
  let cf = fromAt(0.5 + cFrom / vec2f(aspect, 1.0));
  let ct = toAt(0.5 + cTo / vec2f(aspect, 1.0));
  let blend = smoothstep(0.15, 0.85, p);
  return vec4f(mix(cf, ct, blend), 1.0);
}
