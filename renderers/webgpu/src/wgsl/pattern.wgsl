// Deterministic test-card shader for the neoxml WebGPU renderer tests.
// mode 0 ("from"): TL red, TR green, BL blue, BR yellow.
// mode 1 ("to"):   TL cyan, TR magenta, BL orange, BR lavender.
// Both modes paint an 8x8 px white marker in the top-left corner so vertical
// orientation (top-origin UVs) is always visible in pixel assertions.
struct PatternParams {
  mode: f32,
  size: vec2f,
}

@group(0) @binding(0) var<uniform> params: PatternParams;

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let top = uv.y < 0.5;
  let left = uv.x < 0.5;
  var c: vec3f;
  // select(false_value, true_value, condition)
  if (params.mode < 0.5) {
    if (top) {
      c = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), left); // TL red, TR green
    } else {
      c = select(vec3f(1.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0), left); // BL blue, BR yellow
    }
  } else {
    if (top) {
      c = select(vec3f(1.0, 0.0, 1.0), vec3f(0.0, 1.0, 1.0), left); // TL cyan, TR magenta
    } else {
      c = select(vec3f(0.75, 0.75, 1.0), vec3f(1.0, 0.75, 0.0), left); // BL orange, BR lavender
    }
  }
  let px = uv * params.size;
  if (px.x < 8.0 && px.y < 8.0) {
    c = vec3f(1.0, 1.0, 1.0);
  }
  return vec4f(c, 1.0);
}
