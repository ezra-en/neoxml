// Ripple: expanding circular reveal centered on the frame with a concentric
// wave displacement. Port of the WebGL2 `ripple` branch, unchanged math but
// evaluated in top-origin UVs. Deterministic: depends only on progress.
//   p = 0 -> radius = -band so the mask is fully `from`;
//   p = 1 -> radius = maxR + band so the mask is fully `to`.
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

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let p = clamp(params.progress, 0.0, 1.0);
  let aspect = max(params.aspect, 0.0001);
  let c = (uv - vec2f(0.5)) * vec2f(aspect, 1.0);
  let r = length(c);
  let maxR = length(vec2f(0.5 * aspect, 0.5));
  let band = 0.045;
  let radius = p * (maxR + band * 2.0) - band;
  let envelope = sin(3.141592653589793 * p);
  let wave = sin(r * 34.0 - p * 22.0) * 0.035 * envelope;
  let radial = select(vec2f(0.0), c / max(r, 1e-5), r > 1e-5);
  let offset = radial * wave / vec2f(aspect, 1.0);
  let cf = fromAt(uv - offset * 0.8);
  let ct = toAt(uv - offset * 1.25);
  let mask = 1.0 - smoothstep(radius - band, radius + band, r);
  return vec4f(mix(cf, ct, mask), 1.0);
}
