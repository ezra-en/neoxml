// Wipe: hard clip edge sweeping along params.dir, no translation.
// Port of the WebGL2 `wipe` branch converted to top-origin UVs (y down):
//   l: reveal where uv.x > 1 - p (sweeps right -> left)
//   r: reveal where uv.x < p     (sweeps left -> right)
//   u: reveal where uv.y > 1 - p (sweeps bottom -> top)
//   d: reveal where uv.y < p     (sweeps top -> bottom)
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
  let dir = params.dir;
  var reveal: f32;
  if (dir.x < -0.5) {
    reveal = select(0.0, 1.0, uv.x > 1.0 - p);
  } else if (dir.x > 0.5) {
    reveal = select(0.0, 1.0, uv.x < p);
  } else if (dir.y < -0.5) {
    reveal = select(0.0, 1.0, uv.y > 1.0 - p);
  } else {
    reveal = select(0.0, 1.0, uv.y < p);
  }
  return vec4f(mix(fromAt(uv), toAt(uv), reveal), 1.0);
}
