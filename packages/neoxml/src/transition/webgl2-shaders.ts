// GLSL ES 3.00 shader sources for the optional WebGL2 transition compositor.
// Pure string constants: importing this module never touches DOM or WebGL APIs,
// so it is safe to import in Bun/Node tests and inspect the sources directly.

/** Fullscreen quad vertex shader shared by the 2D / fragment-shader effects. */
export const FLAT_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPosition;
out vec2 vUv;

void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

/**
 * Fragment shader for 2D compositing and distortion effects.
 * uEffect: 0 = fade, 1 = push, 2 = wipe, 3 = ripple, 4 = vortex.
 * uDir is the screen-space motion vector of the transition:
 *   l -> (-1, 0), r -> (1, 0), u -> (0, 1), d -> (0, -1).
 */
export const FLAT_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D uFrom;
uniform sampler2D uTo;
uniform float uProgress;
uniform int uEffect;
uniform vec2 uDir;
uniform float uAspect;

in vec2 vUv;
out vec4 outColor;

const float PI = 3.141592653589793;

vec3 sampleOverBlack(sampler2D tex, vec2 uv) {
  vec4 c = texture(tex, uv);
  return c.rgb * c.a;
}

vec3 sampleInside(sampler2D tex, vec2 uv) {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec3(0.0);
  return sampleOverBlack(tex, uv);
}

vec2 rotateVec(vec2 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(c * v.x - s * v.y, s * v.x + c * v.y);
}

void main() {
  float p = clamp(uProgress, 0.0, 1.0);
  vec3 color = vec3(0.0);

  if (uEffect == 0) {
    // Crossfade (also used as the evergreen fallback effect).
    color = mix(sampleOverBlack(uFrom, vUv), sampleOverBlack(uTo, vUv), p);
  } else if (uEffect == 1) {
    // Push: both slides translate together by one full slide along uDir.
    vec2 fromUv = vUv - uDir * p;
    vec2 toUv = fromUv + uDir;
    vec3 cf = sampleInside(uFrom, fromUv);
    vec3 ct = sampleInside(uTo, toUv);
    float inTo = step(0.0, toUv.x) * step(toUv.x, 1.0)
               * step(0.0, toUv.y) * step(toUv.y, 1.0);
    color = mix(cf, ct, inTo);
  } else if (uEffect == 2) {
    // Wipe: hard clip edge sweeping along uDir.
    float reveal;
    if (uDir.x < -0.5) {
      reveal = vUv.x > 1.0 - p ? 1.0 : 0.0;
    } else if (uDir.x > 0.5) {
      reveal = vUv.x < p ? 1.0 : 0.0;
    } else if (uDir.y > 0.5) {
      reveal = vUv.y < p ? 1.0 : 0.0;
    } else {
      reveal = vUv.y > 1.0 - p ? 1.0 : 0.0;
    }
    color = mix(sampleOverBlack(uFrom, vUv), sampleOverBlack(uTo, vUv), reveal);
  } else if (uEffect == 3) {
    // Ripple: expanding circular reveal with concentric wave displacement.
    float aspect = max(uAspect, 0.0001);
    vec2 c = (vUv - 0.5) * vec2(aspect, 1.0);
    float r = length(c);
    float maxR = length(vec2(0.5 * aspect, 0.5));
    float band = 0.045;
    float radius = p * (maxR + band * 2.0) - band;
    float envelope = sin(PI * p);
    float wave = sin(r * 34.0 - p * 22.0) * 0.035 * envelope;
    vec2 radial = r > 1e-5 ? c / r : vec2(0.0);
    vec2 offset = radial * wave / vec2(aspect, 1.0);
    vec3 cf = sampleInside(uFrom, vUv - offset * 0.8);
    vec3 ct = sampleInside(uTo, vUv - offset * 1.25);
    float mask = 1.0 - smoothstep(radius - band, radius + band, r);
    color = mix(cf, ct, mask);
  } else if (uEffect == 4) {
    // Vortex: radial swirl around the center, crossfading between slides.
    float aspect = max(uAspect, 0.0001);
    vec2 c = (vUv - 0.5) * vec2(aspect, 1.0);
    float r = length(c);
    float maxR = length(vec2(0.5 * aspect, 0.5));
    float falloff = 1.0 - smoothstep(0.0, maxR, r);
    float envelope = sin(PI * p);
    float angle = 3.0 * falloff * envelope;
    float zoom = 1.0 + 0.10 * falloff * envelope;
    vec2 cFrom = rotateVec(c * zoom, angle * (1.0 - 0.35 * p));
    vec2 cTo = rotateVec(c * zoom, -angle * 0.65 * (0.35 + 0.65 * p));
    vec3 cf = sampleInside(uFrom, 0.5 + cFrom / vec2(aspect, 1.0));
    vec3 ct = sampleInside(uTo, 0.5 + cTo / vec2(aspect, 1.0));
    float blend = smoothstep(0.15, 0.85, p);
    color = mix(cf, ct, blend);
  } else {
    color = mix(sampleOverBlack(uFrom, vUv), sampleOverBlack(uTo, vUv), p);
  }

  outColor = vec4(color, 1.0);
}
`;

/**
 * Textured 3D mesh vertex shader. Geometry is supplied in world space:
 * aPosition (vec3), aUv (vec2), aFace (0 = from, 1 = to, 2 = dark), aNormal (vec3).
 * Vertex lighting uses a fixed light from the camera direction (+Z).
 */
export const MESH_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec2 aUv;
layout(location = 2) in float aFace;
layout(location = 3) in vec3 aNormal;

uniform mat4 uProj;
uniform mat4 uView;

out vec2 vUv;
out float vFace;
out float vShade;

void main() {
  vec3 n = normalize(aNormal);
  float diffuse = max(dot(n, vec3(0.0, 0.0, 1.0)), 0.0);
  vShade = 0.62 + 0.38 * diffuse;
  vUv = aUv;
  vFace = aFace;
  gl_Position = uProj * uView * vec4(aPosition, 1.0);
}
`;

/** Fragment shader for textured 3D faces with a dark "side tape" material. */
export const MESH_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D uFrom;
uniform sampler2D uTo;

in vec2 vUv;
in float vFace;
in float vShade;
out vec4 outColor;

void main() {
  if (vFace < 0.5) {
    vec4 c = texture(uFrom, vUv);
    outColor = vec4(c.rgb * c.a * vShade, 1.0);
  } else if (vFace < 1.5) {
    vec4 c = texture(uTo, vUv);
    outColor = vec4(c.rgb * c.a * vShade, 1.0);
  } else {
    outColor = vec4(vec3(0.10, 0.11, 0.14) * vShade, 1.0);
  }
}
`;

/** Bundle of all shader sources, handy for tests and diagnostics. */
export const WEBGL2_TRANSITION_SHADERS = {
  flatVertex: FLAT_VERTEX_SHADER,
  flatFragment: FLAT_FRAGMENT_SHADER,
  meshVertex: MESH_VERTEX_SHADER,
  meshFragment: MESH_FRAGMENT_SHADER,
} as const;
