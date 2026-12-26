// Optional WebGL2 GPU transition compositor (shader pack) for neoxml.
//
// Zero runtime dependencies: standard WebGL2 / GLSL ES 3.00 only. The module
// never touches DOM or WebGL APIs at import time, so it can be imported in
// Bun/Node for tests and capability negotiation; only
// createWebGL2TransitionRenderer() requires a canvas with a WebGL2 context.
//
// Implements Tier 0 (fade/push/wipe), Tier 2 3D textured geometry
// (cube/flip/doors/window/gallery/rotate/orbit/checker) and Tier 3
// fragment-shader distortions (ripple/vortex). Any other requested effect
// (including "morph", which is vector-level) falls back to a crossfade with
// exact: false + warning.

import type {
  TransitionCapabilities,
  TransitionFrameSource,
  TransitionRenderResult,
  TransitionRequest,
  TransitionTier,
} from "./types.ts";
import {
  FLAT_FRAGMENT_SHADER,
  FLAT_VERTEX_SHADER,
  MESH_FRAGMENT_SHADER,
  MESH_VERTEX_SHADER,
} from "./webgl2-shaders.ts";

export type WebGL2TransitionKind =
  | "fade"
  | "push"
  | "wipe"
  | "cube"
  | "flip"
  | "doors"
  | "window"
  | "gallery"
  | "rotate"
  | "orbit"
  | "checker"
  | "ripple"
  | "vortex";

export type TransitionDirection = "l" | "r" | "u" | "d";

export interface WebGL2TransitionRendererOptions {
  /**
   * Capability declaration used for negotiation/fallback.
   * Defaults to WEBGL2_TRANSITION_CAPABILITIES ({ maxTier: 3, fallback: true }).
   */
  capabilities?: TransitionCapabilities;
  /** Extra/override WebGL2 context attributes (sensible defaults applied). */
  contextAttributes?: WebGLContextAttributes;
  /** Canvas alpha channel; defaults to false (opaque compositing over black). */
  alpha?: boolean;
}

export interface WebGL2TransitionRenderer {
  readonly capabilities: TransitionCapabilities;
  render(request: TransitionRequest): TransitionRenderResult;
  dispose(): void;
}

export interface WebGL2EffectResolution {
  /** Effect that will actually be rendered. */
  kind: WebGL2TransitionKind;
  /** True when the requested effect is rendered as requested. */
  exact: boolean;
  warning?: string;
}

/** Logical renderer kinds implemented by this shader pack. */
export const WEBGL2_TRANSITION_KINDS: readonly WebGL2TransitionKind[] =
  Object.freeze([
    "fade",
    "push",
    "wipe",
    "cube",
    "flip",
    "doors",
    "window",
    "gallery",
    "rotate",
    "orbit",
    "checker",
    "ripple",
    "vortex",
  ]);

/** Tier required by each implemented kind. */
export const WEBGL2_EFFECT_TIERS: Readonly<
  Record<WebGL2TransitionKind, TransitionTier>
> = Object.freeze({
  fade: 0,
  push: 0,
  wipe: 0,
  cube: 2,
  flip: 2,
  doors: 2,
  window: 2,
  gallery: 2,
  rotate: 2,
  orbit: 2,
  checker: 2,
  ripple: 3,
  vortex: 3,
});

/** Default capability declaration for the WebGL2 shader pack. */
export const WEBGL2_TRANSITION_CAPABILITIES: TransitionCapabilities =
  Object.freeze({
    maxTier: 3 as TransitionTier,
    kinds: Object.freeze([...WEBGL2_TRANSITION_KINDS]) as readonly string[],
    fallback: true,
  });

const SUPPORTED_KIND_SET: ReadonlySet<string> = new Set<string>(
  WEBGL2_TRANSITION_KINDS,
);

const DIRECTION_VECTORS: Readonly<
  Record<TransitionDirection, readonly [number, number]>
> = {
  l: [-1, 0],
  r: [1, 0],
  u: [0, 1],
  d: [0, -1],
};

// ---------------------------------------------------------------------------
// Pure helpers (safe to import and unit test without DOM / WebGL)
// ---------------------------------------------------------------------------

/**
 * Clamp transition progress to 0..1. Non-finite values (NaN, ±Infinity,
 * non-numbers) collapse to 0 so a broken clock renders the outgoing frame.
 */
export function clampProgress(progress: number): number {
  if (typeof progress !== "number" || !Number.isFinite(progress)) return 0;
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  return progress;
}

/** Deterministic smoothstep ease-in-out on an already clamped 0..1 value. */
export function easeInOut(t: number): number {
  const x = clampProgress(t);
  return x * x * (3 - 2 * x);
}

/**
 * Normalize an OOXML transition direction attribute to l/r/u/d.
 * Accepts single letters (l/r/u/d), words (left/right/up/down and compass
 * names) and diagonal tokens (lu/rd/... -> dominant horizontal, else vertical).
 * Unknown/missing values default to "l" (PowerPoint's default direction).
 */
export function normalizeDirection(
  direction: string | undefined | null,
): TransitionDirection {
  if (typeof direction !== "string") return "l";
  const d = direction.trim().toLowerCase();
  switch (d) {
    case "l":
    case "left":
    case "w":
    case "west":
    case "lu":
    case "ul":
    case "ld":
    case "dl":
      return "l";
    case "r":
    case "right":
    case "e":
    case "east":
    case "ru":
    case "ur":
    case "rd":
    case "dr":
      return "r";
    case "u":
    case "up":
    case "n":
    case "north":
    case "top":
      return "u";
    case "d":
    case "down":
    case "s":
    case "south":
    case "bottom":
      return "d";
    default:
      return "l";
  }
}

/** Screen-space motion vector for a normalized direction (UV space, y up). */
export function directionVector(
  direction: string | undefined | null,
): [number, number] {
  const [x, y] = DIRECTION_VECTORS[normalizeDirection(direction)];
  return [x, y];
}

/** Tier required for a kind, or undefined when the kind is not implemented. */
export function getWebGL2EffectTier(kind: string): TransitionTier | undefined {
  const normalized = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if (!SUPPORTED_KIND_SET.has(normalized)) return undefined;
  return WEBGL2_EFFECT_TIERS[normalized as WebGL2TransitionKind];
}

function normalizeMaxTier(value: unknown): TransitionTier {
  if (typeof value !== "number" || !Number.isFinite(value)) return 3;
  const n = Math.floor(value);
  if (n <= 0) return 0;
  if (n >= 3) return 3;
  return n as TransitionTier;
}

/**
 * Decide which effect the renderer will actually draw, given the requested
 * descriptor kind and the renderer's capabilities.
 *
 * - Supported + enabled + within maxTier -> { kind, exact: true }
 * - Unknown kind / morph / excluded by capabilities.kinds / tier too high ->
 *   { kind: "fade", exact: false, warning }
 *
 * Never throws; an unsupported request always resolves to the crossfade.
 */
export function resolveWebGL2Effect(
  kind: string | undefined | null,
  capabilities?: TransitionCapabilities,
): WebGL2EffectResolution {
  const raw = typeof kind === "string" ? kind.trim() : "";
  const normalized = raw.toLowerCase().replace(/^p\d+:/, "");
  if (!normalized) {
    return {
      kind: "fade",
      exact: false,
      warning: 'Transition effect kind is missing; using "fade" fallback.',
    };
  }
  if (normalized === "morph") {
    return {
      kind: "fade",
      exact: false,
      warning:
        '"morph" is vector-level and cannot be rendered by the WebGL2 texture compositor; using "fade" fallback.',
    };
  }
  if (!SUPPORTED_KIND_SET.has(normalized)) {
    return {
      kind: "fade",
      exact: false,
      warning: `Unsupported WebGL2 transition effect "${raw}"; using "fade" fallback.`,
    };
  }
  const supportedKind = normalized as WebGL2TransitionKind;
  const requiredTier = WEBGL2_EFFECT_TIERS[supportedKind];
  const maxTier = normalizeMaxTier(capabilities?.maxTier);

  if (capabilities?.kinds) {
    const allowed = capabilities.kinds.some(
      (k) => typeof k === "string" && k.trim().toLowerCase() === normalized,
    );
    if (!allowed) {
      return {
        kind: "fade",
        exact: false,
        warning: `Transition effect "${normalized}" is excluded by renderer capabilities.kinds; using "fade" fallback.`,
      };
    }
  }
  if (requiredTier > maxTier) {
    return {
      kind: "fade",
      exact: false,
      warning: `Transition effect "${normalized}" requires tier ${requiredTier} but renderer maxTier is ${maxTier}; using "fade" fallback.`,
    };
  }
  return { kind: supportedKind, exact: true };
}

function isFlatWebGL2Effect(kind: WebGL2TransitionKind): boolean {
  return (
    kind === "fade" ||
    kind === "push" ||
    kind === "wipe" ||
    kind === "ripple" ||
    kind === "vortex"
  );
}

const FLAT_EFFECT_CODES: Readonly<Record<string, number>> = {
  fade: 0,
  push: 1,
  wipe: 2,
  ripple: 3,
  vortex: 4,
};

// ---------------------------------------------------------------------------
// 3D projection constants / geometry builders (pure math, no GL calls)
// ---------------------------------------------------------------------------

const FOV_Y_RADIANS = (40 * Math.PI) / 180;
const CAMERA_DISTANCE = 1 / Math.tan(FOV_Y_RADIANS / 2);
const DEG_TO_RAD = Math.PI / 180;
const MESH_FLOATS_PER_VERTEX = 9; // position(3) + uv(2) + face(1) + normal(3)

// Camera at (0, 0, CAMERA_DISTANCE) looking down -Z; at z=0 the visible world
// rectangle is exactly x in [-aspect, aspect], y in [-1, 1] with this setup.
const VIEW_MATRIX = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, -CAMERA_DISTANCE, 1,
]);

function perspectiveMatrix(
  fovYRadians: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1 / Math.tan(fovYRadians / 2);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

type Vec2 = [number, number];
type Vec3 = [number, number, number];

interface Transform3 {
  rotY?: number;
  rotX?: number;
  scale?: number;
  translate?: Vec3;
}

function transformPoint(p: Vec3, t?: Transform3): Vec3 {
  let x = p[0];
  let y = p[1];
  let z = p[2];
  if (t?.scale !== undefined) {
    x *= t.scale;
    y *= t.scale;
    z *= t.scale;
  }
  if (t?.rotY) {
    const c = Math.cos(t.rotY);
    const s = Math.sin(t.rotY);
    const nx = x * c + z * s;
    const nz = -x * s + z * c;
    x = nx;
    z = nz;
  }
  if (t?.rotX) {
    const c = Math.cos(t.rotX);
    const s = Math.sin(t.rotX);
    const ny = y * c - z * s;
    const nz = y * s + z * c;
    y = ny;
    z = nz;
  }
  if (t?.translate) {
    x += t.translate[0];
    y += t.translate[1];
    z += t.translate[2];
  }
  return [x, y, z];
}

function transformNormal(n: Vec3, t?: Transform3): Vec3 {
  let x = n[0];
  let y = n[1];
  let z = n[2];
  if (t?.rotY) {
    const c = Math.cos(t.rotY);
    const s = Math.sin(t.rotY);
    const nx = x * c + z * s;
    const nz = -x * s + z * c;
    x = nx;
    z = nz;
  }
  if (t?.rotX) {
    const c = Math.cos(t.rotX);
    const s = Math.sin(t.rotX);
    const ny = y * c - z * s;
    const nz = y * s + z * c;
    y = ny;
    z = nz;
  }
  return [x, y, z];
}

/** Push a textured quad (corners ordered BL, BR, TR, TL) as two triangles. */
function addQuad(
  out: number[],
  corners: readonly [Vec3, Vec3, Vec3, Vec3],
  uvs: readonly [Vec2, Vec2, Vec2, Vec2],
  normal: Vec3,
  face: number,
  transform?: Transform3,
): void {
  const pts: [Vec3, Vec3, Vec3, Vec3] = [
    transformPoint(corners[0], transform),
    transformPoint(corners[1], transform),
    transformPoint(corners[2], transform),
    transformPoint(corners[3], transform),
  ];
  const n = transformNormal(normal, transform);
  const emit = (i: 0 | 1 | 2 | 3): void => {
    const p = pts[i];
    const uv = uvs[i];
    out.push(
      p[0],
      p[1],
      p[2],
      uv[0],
      uv[1],
      face,
      n[0],
      n[1],
      n[2],
    );
  };
  emit(0);
  emit(1);
  emit(2);
  emit(0);
  emit(2);
  emit(3);
}

interface SlideOptions {
  /** 0 = outgoing texture, 1 = incoming texture, 2 = dark side material. */
  face: number;
  halfW?: number;
  halfH?: number;
  u0?: number;
  u1?: number;
  v0?: number;
  v1?: number;
  z?: number;
  transform?: Transform3;
}

/**
 * Add a slide (or sub-rectangle) in the XY plane facing +Z. Default size fills
 * the viewport exactly at z=0 for the perspective camera described above.
 */
function addSlide(out: number[], aspect: number, opts: SlideOptions): void {
  const hw = opts.halfW ?? aspect;
  const hh = opts.halfH ?? 1;
  const u0 = opts.u0 ?? 0;
  const u1 = opts.u1 ?? 1;
  const v0 = opts.v0 ?? 0;
  const v1 = opts.v1 ?? 1;
  const z = opts.z ?? 0;
  addQuad(
    out,
    [
      [-hw, -hh, z],
      [hw, -hh, z],
      [hw, hh, z],
      [-hw, hh, z],
    ],
    [
      [u0, v0],
      [u1, v0],
      [u1, v1],
      [u0, v1],
    ],
    [0, 0, 1],
    opts.face,
    opts.transform,
  );
}

function buildCubeGeometry(
  out: number[],
  p: number,
  aspect: number,
  dir: readonly [number, number],
): void {
  const e = easeInOut(p);
  const horizontal = dir[0] !== 0;
  const hx = aspect;
  const hy = 1;
  // The box is deeper along its rotation axis so the incoming face lands back
  // in the z=0 presentation plane at the end of the 90 degree turn.
  const hz = horizontal ? aspect : 1;
  const center: Vec3 = [0, 0, -hz];
  const quarterTurn = Math.PI / 2;
  const t: Transform3 = horizontal
    ? {
        rotY: (dir[0] < 0 ? -1 : 1) * quarterTurn * e,
        translate: center,
      }
    : {
        // "u" brings the bottom face up into view (-90 deg around X);
        // "d" brings the top face down into view (+90 deg around X).
        rotX: (dir[1] > 0 ? -1 : 1) * quarterTurn * e,
        translate: center,
      };

  // Front face: outgoing slide (always at z=0 at rest).
  addQuad(
    out,
    [
      [-hx, -hy, hz],
      [hx, -hy, hz],
      [hx, hy, hz],
      [-hx, hy, hz],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [0, 0, 1],
    0,
    t,
  );

  // Right face (+X): incoming slide for direction "l".
  addQuad(
    out,
    [
      [hx, -hy, hz],
      [hx, -hy, -hz],
      [hx, hy, -hz],
      [hx, hy, hz],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [1, 0, 0],
    horizontal && dir[0] < 0 ? 1 : 2,
    t,
  );

  // Left face (-X): incoming slide for direction "r".
  addQuad(
    out,
    [
      [-hx, -hy, -hz],
      [-hx, -hy, hz],
      [-hx, hy, hz],
      [-hx, hy, -hz],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [-1, 0, 0],
    horizontal && dir[0] > 0 ? 1 : 2,
    t,
  );

  // Top face (+Y): incoming slide for direction "d".
  addQuad(
    out,
    [
      [-hx, hy, hz],
      [hx, hy, hz],
      [hx, hy, -hz],
      [-hx, hy, -hz],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [0, 1, 0],
    !horizontal && dir[1] < 0 ? 1 : 2,
    t,
  );

  // Bottom face (-Y): incoming slide for direction "u".
  addQuad(
    out,
    [
      [-hx, -hy, -hz],
      [hx, -hy, -hz],
      [hx, -hy, hz],
      [-hx, -hy, hz],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [0, -1, 0],
    !horizontal && dir[1] > 0 ? 1 : 2,
    t,
  );

  // Back face (-Z): dark tape material.
  addQuad(
    out,
    [
      [hx, -hy, -hz],
      [-hx, -hy, -hz],
      [-hx, hy, -hz],
      [hx, hy, -hz],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [0, 0, -1],
    2,
    t,
  );
}

function buildFlipGeometry(
  out: number[],
  p: number,
  aspect: number,
  dir: readonly [number, number],
): void {
  const e = easeInOut(p);
  const halfTurn = Math.PI / 2;
  if (dir[0] !== 0) {
    const sign = dir[0] < 0 ? -1 : 1;
    addSlide(out, aspect, {
      face: 0,
      transform: { rotY: sign * halfTurn * e },
    });
    addSlide(out, aspect, {
      face: 1,
      transform: { rotY: sign * halfTurn * (e - 1) },
    });
    return;
  }
  // "u" flips up around the horizontal axis, "d" flips down.
  const sign = dir[1] > 0 ? 1 : -1;
  addSlide(out, aspect, {
    face: 0,
    transform: { rotX: sign * halfTurn * e },
  });
  addSlide(out, aspect, {
    face: 1,
    transform: { rotX: sign * halfTurn * (e - 1) },
  });
}

function buildDoorsGeometry(
  out: number[],
  p: number,
  aspect: number,
  dir: readonly [number, number],
): void {
  const e = easeInOut(p);
  // Incoming slide sits full-screen behind the opening doors.
  addSlide(out, aspect, { face: 1 });
  if (dir[0] !== 0) {
    // Two vertical door panels sliding apart horizontally.
    addSlide(out, aspect, {
      face: 0,
      halfW: aspect / 2,
      u0: 0,
      u1: 0.5,
      z: 0.02,
      transform: { translate: [-aspect * (0.5 + e), 0, 0] },
    });
    addSlide(out, aspect, {
      face: 0,
      halfW: aspect / 2,
      u0: 0.5,
      u1: 1,
      z: 0.02,
      transform: { translate: [aspect * (0.5 + e), 0, 0] },
    });
    return;
  }
  // Two horizontal panels sliding apart vertically.
  addSlide(out, aspect, {
    face: 0,
    halfH: 0.5,
    v0: 0.5,
    v1: 1,
    z: 0.02,
    transform: { translate: [0, 0.5 + e, 0] },
  });
  addSlide(out, aspect, {
    face: 0,
    halfH: 0.5,
    v0: 0,
    v1: 0.5,
    z: 0.02,
    transform: { translate: [0, -(0.5 + e), 0] },
  });
}

function buildWindowGeometry(
  out: number[],
  p: number,
  aspect: number,
  _dir: readonly [number, number],
): void {
  const e = easeInOut(p);
  addSlide(out, aspect, { face: 1 });
  const s = 1 - e;
  if (s <= 0.001) return;
  const hw = aspect / 2;
  const hh = 0.5;
  const spread = 0.25 * e;
  const quadrants: ReadonlyArray<{
    u0: number;
    u1: number;
    v0: number;
    v1: number;
    cx: number;
    cy: number;
    dx: number;
    dy: number;
  }> = [
    { u0: 0, u1: 0.5, v0: 0, v1: 0.5, cx: -hw, cy: -hh, dx: -1, dy: -1 },
    { u0: 0.5, u1: 1, v0: 0, v1: 0.5, cx: hw, cy: -hh, dx: 1, dy: -1 },
    { u0: 0.5, u1: 1, v0: 0.5, v1: 1, cx: hw, cy: hh, dx: 1, dy: 1 },
    { u0: 0, u1: 0.5, v0: 0.5, v1: 1, cx: -hw, cy: hh, dx: -1, dy: 1 },
  ];
  for (const q of quadrants) {
    addSlide(out, aspect, {
      face: 0,
      halfW: hw,
      halfH: hh,
      u0: q.u0,
      u1: q.u1,
      v0: q.v0,
      v1: q.v1,
      z: 0.02,
      transform: {
        scale: s,
        translate: [q.cx + q.dx * spread, q.cy + q.dy * spread, 0],
      },
    });
  }
}

function buildGalleryGeometry(
  out: number[],
  p: number,
  aspect: number,
  dir: readonly [number, number],
): void {
  // Slightly back-loaded motion: slides linger near center in the first half
  // and accelerate out of frame, so the midpoint still shows slide content.
  const m = Math.pow(easeInOut(p), 1.6);
  const travel = 2.5;
  const depth = 0.3;
  const tilt = 20 * DEG_TO_RAD;
  if (dir[0] !== 0) {
    // "l": outgoing slides out to the left, incoming enters from the right.
    const sign = dir[0] < 0 ? -1 : 1;
    addSlide(out, aspect, {
      face: 0,
      transform: {
        rotY: -sign * tilt * m,
        translate: [sign * travel * aspect * m, 0, -depth * m],
      },
    });
    addSlide(out, aspect, {
      face: 1,
      transform: {
        rotY: sign * tilt * (1 - m),
        translate: [
          -sign * travel * aspect * (1 - m),
          0,
          -depth * (1 - m),
        ],
      },
    });
    return;
  }
  const sign = dir[1] > 0 ? 1 : -1;
  addSlide(out, aspect, {
    face: 0,
    transform: {
      rotX: sign * tilt * m,
      translate: [0, sign * travel * m, -depth * m],
    },
  });
  addSlide(out, aspect, {
    face: 1,
    transform: {
      rotX: -sign * tilt * (1 - m),
      translate: [0, -sign * travel * (1 - m), -depth * (1 - m)],
    },
  });
}

function buildRotateGeometry(
  out: number[],
  p: number,
  aspect: number,
  dir: readonly [number, number],
): void {
  const e = easeInOut(p);
  const halfTurn = Math.PI / 2;
  // Outgoing slide recedes behind; the incoming slide rotates in around the
  // vertical (l/r) or horizontal (u/d) axis.
  addSlide(out, aspect, { face: 0, transform: { translate: [0, 0, -2.5] } });
  if (dir[0] !== 0) {
    const sign = dir[0] < 0 ? -1 : 1;
    addSlide(out, aspect, {
      face: 1,
      transform: { rotY: sign * halfTurn * (1 - e) },
    });
    return;
  }
  const sign = dir[1] > 0 ? 1 : -1;
  addSlide(out, aspect, {
    face: 1,
    transform: { rotX: sign * halfTurn * (1 - e) },
  });
}

function addSlideOnOrbit(
  out: number[],
  aspect: number,
  face: number,
  phi: number,
  radius: number,
  horizontal: boolean,
): void {
  const lateral = radius * Math.sin(phi);
  const z = -radius + radius * Math.cos(phi);
  if (horizontal) {
    addSlide(out, aspect, {
      face,
      transform: { rotY: phi, translate: [lateral, 0, z] },
    });
  } else {
    addSlide(out, aspect, {
      face,
      transform: { rotX: -phi, translate: [0, lateral, z] },
    });
  }
}

function buildOrbitGeometry(
  out: number[],
  p: number,
  aspect: number,
  dir: readonly [number, number],
): void {
  const e = easeInOut(p);
  const halfTurn = Math.PI / 2;
  if (dir[0] !== 0) {
    // Both slides ride the same carousel around a vertical axis behind z=0:
    // outgoing swings out one way, incoming swings in from the other side.
    const s = dir[0];
    const radius = 1.2;
    addSlideOnOrbit(out, aspect, 0, s * halfTurn * e, radius, true);
    addSlideOnOrbit(out, aspect, 1, -s * halfTurn * (1 - e), radius, true);
    return;
  }
  // Vertical orbit uses a tighter radius (slide height is the short dimension)
  // so the two slides overlap at the midpoint instead of leaving a gap.
  const s = dir[1];
  const radius = 0.75;
  addSlideOnOrbit(out, aspect, 0, s * halfTurn * e, radius, false);
  addSlideOnOrbit(out, aspect, 1, -s * halfTurn * (1 - e), radius, false);
}

// ---------------------------------------------------------------------------
// Checker: 3D board of flipping tiles over black gaps
// ---------------------------------------------------------------------------

/** Grid rows of the checkerboard tile board. */
export const CHECKER_ROWS = 4;
/** Fraction of each grid cell left empty as a black gap around its tile. */
export const CHECKER_GAP = 0.06;
/**
 * Latest tile start delay as a fraction of the overall transition. Every
 * tile then flips over the remaining (1 - CHECKER_MAX_DELAY) of progress, so
 * tiles overlap and at p=0.5 roughly half face each slide.
 */
export const CHECKER_MAX_DELAY = 0.5;
/** Tile slab half-thickness as a fraction of the shorter cell dimension. */
export const CHECKER_DEPTH_FACTOR = 0.04;

/**
 * Deterministic checkerboard grid for a slide aspect ratio. Rows are fixed;
 * columns grow with aspect so tiles stay roughly square (4:3 -> 6x4,
 * 16:9 -> 8x4).
 */
export function checkerGrid(aspect: number): { cols: number; rows: number } {
  const a =
    typeof aspect === "number" && Number.isFinite(aspect) && aspect > 0
      ? aspect
      : 1;
  const rows = CHECKER_ROWS;
  const cols = Math.max(2, Math.ceil(rows * a));
  return { cols, rows };
}

/**
 * Start delay (0..CHECKER_MAX_DELAY) for the tile at (col, row).
 *
 * The wave sweeps along dir: l = left->right, r = right->left,
 * u = bottom->top, d = top->bottom, with a checkerboard secondary offset on
 * the perpendicular axis (alternating rows/columns run reversed). Missing or
 * unknown directions normalize to "l" (left->right).
 */
export function checkerTileDelay(
  col: number,
  row: number,
  cols: number,
  rows: number,
  dir: readonly [number, number],
): number {
  const xN = cols > 1 ? col / (cols - 1) : 0;
  const yN = rows > 1 ? row / (rows - 1) : 0;
  const horizontal = dir[0] !== 0;
  let primary: number;
  if (horizontal) {
    primary = dir[0] < 0 ? xN : 1 - xN;
  } else {
    primary = dir[1] > 0 ? yN : 1 - yN;
  }
  const secondary = horizontal
    ? (row & 1) === 0
      ? yN
      : 1 - yN
    : (col & 1) === 0
      ? xN
      : 1 - xN;
  const startNorm = 0.72 * primary + 0.28 * secondary;
  return startNorm * CHECKER_MAX_DELAY;
}

/**
 * Local flip phase of a tile: 0 = still showing "from", 1 = fully showing
 * "to". Deterministic, monotonic in progress and pinned at both endpoints.
 */
export function checkerTilePhase(progress: number, delay: number): number {
  const p = clampProgress(progress);
  const span = 1 - CHECKER_MAX_DELAY;
  const local = (p - delay) / span;
  if (local <= 0) return 0;
  if (local >= 1) return 1;
  return local;
}

/**
 * Flip axis for a tile: even checkerboard parity turns around the vertical
 * (Y) axis, odd parity around the horizontal (X) axis.
 */
export function checkerTileAxis(col: number, row: number): "y" | "x" {
  return ((col + row) & 1) === 0 ? "y" : "x";
}

function addTileSlab(
  out: number[],
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  ht: number,
  u0: number,
  u1: number,
  v0: number,
  v1: number,
  axis: "y" | "x",
  angle: number,
): void {
  const transform: Transform3 =
    axis === "y"
      ? { rotY: angle, translate: [cx, cy, 0] }
      : { rotX: angle, translate: [cx, cy, 0] };

  // Front (+Z): outgoing slide, upright while the tile faces the camera.
  addQuad(
    out,
    [
      [-hw, -hh, ht],
      [hw, -hh, ht],
      [hw, hh, ht],
      [-hw, hh, ht],
    ],
    [
      [u0, v0],
      [u1, v0],
      [u1, v1],
      [u0, v1],
    ],
    [0, 0, 1],
    0,
    transform,
  );

  // Back (-Z): incoming slide. UVs are mirrored on the flip axis so the
  // incoming texture reads upright after the tile has turned 180 degrees.
  if (axis === "y") {
    addQuad(
      out,
      [
        [-hw, -hh, -ht],
        [hw, -hh, -ht],
        [hw, hh, -ht],
        [-hw, hh, -ht],
      ],
      [
        [u1, v0],
        [u0, v0],
        [u0, v1],
        [u1, v1],
      ],
      [0, 0, -1],
      1,
      transform,
    );
  } else {
    addQuad(
      out,
      [
        [-hw, -hh, -ht],
        [hw, -hh, -ht],
        [hw, hh, -ht],
        [-hw, hh, -ht],
      ],
      [
        [u0, v1],
        [u1, v1],
        [u1, v0],
        [u0, v0],
      ],
      [0, 0, -1],
      1,
      transform,
    );
  }

  // Dark slab edges, visible when a tile turns edge-on.
  addQuad(
    out,
    [
      [hw, -hh, -ht],
      [hw, -hh, ht],
      [hw, hh, ht],
      [hw, hh, -ht],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [1, 0, 0],
    2,
    transform,
  );
  addQuad(
    out,
    [
      [-hw, -hh, -ht],
      [-hw, -hh, ht],
      [-hw, hh, ht],
      [-hw, hh, -ht],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [-1, 0, 0],
    2,
    transform,
  );
  addQuad(
    out,
    [
      [-hw, hh, -ht],
      [hw, hh, -ht],
      [hw, hh, ht],
      [-hw, hh, ht],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [0, 1, 0],
    2,
    transform,
  );
  addQuad(
    out,
    [
      [-hw, -hh, -ht],
      [hw, -hh, -ht],
      [hw, -hh, ht],
      [-hw, -hh, ht],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    [0, -1, 0],
    2,
    transform,
  );
}

/**
 * Checker tile-flip: a grid of thin slabs over the black cleared background.
 * Each tile flips 180 degrees from the outgoing texture (front) to the
 * incoming texture (back), staggered in a checkerboard wave. Endpoints are
 * handled by the renderer as an exact full-screen slide, so p=0/1 have no
 * gaps or lighting attenuation.
 */
function buildCheckerGeometry(
  out: number[],
  p: number,
  aspect: number,
  dir: readonly [number, number],
): void {
  const { cols, rows } = checkerGrid(aspect);
  const cellW = (2 * aspect) / cols;
  const cellH = 2 / rows;
  const hw = (cellW * (1 - CHECKER_GAP)) / 2;
  const hh = (cellH * (1 - CHECKER_GAP)) / 2;
  const ht = Math.min(cellW, cellH) * CHECKER_DEPTH_FACTOR;

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const delay = checkerTileDelay(col, row, cols, rows, dir);
      const phase = checkerTilePhase(p, delay);
      const angle = Math.PI * easeInOut(phase);
      const axis = checkerTileAxis(col, row);
      const cx = -aspect + (col + 0.5) * cellW;
      const cy = -1 + (row + 0.5) * cellH;
      addTileSlab(
        out,
        cx,
        cy,
        hw,
        hh,
        ht,
        col / cols,
        (col + 1) / cols,
        row / rows,
        (row + 1) / rows,
        axis,
        angle,
      );
    }
  }
}

function buildEffectGeometry(
  out: number[],
  kind: WebGL2TransitionKind,
  p: number,
  aspect: number,
  dir: readonly [number, number],
): void {
  switch (kind) {
    case "cube":
      buildCubeGeometry(out, p, aspect, dir);
      break;
    case "flip":
      buildFlipGeometry(out, p, aspect, dir);
      break;
    case "doors":
      buildDoorsGeometry(out, p, aspect, dir);
      break;
    case "window":
      buildWindowGeometry(out, p, aspect, dir);
      break;
    case "gallery":
      buildGalleryGeometry(out, p, aspect, dir);
      break;
    case "rotate":
      buildRotateGeometry(out, p, aspect, dir);
      break;
    case "orbit":
      buildOrbitGeometry(out, p, aspect, dir);
      break;
    case "checker":
      buildCheckerGeometry(out, p, aspect, dir);
      break;
    default:
      // Flat effects are drawn by the 2D program; nothing to build here.
      break;
  }
}

// ---------------------------------------------------------------------------
// WebGL2 plumbing
// ---------------------------------------------------------------------------

type CanvasLike = {
  width: number;
  height: number;
  getContext(contextId: string, options?: unknown): unknown;
};

type RasterSlot = {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
};

interface FlatProgram {
  program: WebGLProgram;
  uFrom: WebGLUniformLocation | null;
  uTo: WebGLUniformLocation | null;
  uProgress: WebGLUniformLocation | null;
  uEffect: WebGLUniformLocation | null;
  uDir: WebGLUniformLocation | null;
  uAspect: WebGLUniformLocation | null;
}

interface MeshProgram {
  program: WebGLProgram;
  uFrom: WebGLUniformLocation | null;
  uTo: WebGLUniformLocation | null;
  uProj: WebGLUniformLocation | null;
  uView: WebGLUniformLocation | null;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function toPositiveInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    const n = Math.floor(value);
    if (n >= 1) return n;
  }
  const fb =
    typeof fallback === "number" && Number.isFinite(fallback)
      ? Math.floor(fallback)
      : 1;
  return fb >= 1 ? fb : 1;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
  label: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error(
      `WebGL2 transition renderer: could not create ${label} shader object`,
    );
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "(no shader info log)";
    gl.deleteShader(shader);
    throw new Error(
      `WebGL2 transition renderer: failed to compile ${label} shader: ${log}`,
    );
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
  label: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSource, `${label} vertex`);
  let fs: WebGLShader | null = null;
  try {
    fs = compileShader(
      gl,
      gl.FRAGMENT_SHADER,
      fragmentSource,
      `${label} fragment`,
    );
    const program = gl.createProgram();
    if (!program) {
      throw new Error(
        `WebGL2 transition renderer: could not create ${label} program object`,
      );
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) ?? "(no program info log)";
      gl.deleteProgram(program);
      throw new Error(
        `WebGL2 transition renderer: failed to link ${label} program: ${log}`,
      );
    }
    return program;
  } finally {
    gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
  }
}

function createTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const texture = gl.createTexture();
  if (!texture) {
    throw new Error("WebGL2 transition renderer: could not create texture");
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([0, 0, 0, 255]),
  );
  return texture;
}

function createRasterCanvas(
  width: number,
  height: number,
): RasterSlot | null {
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d");
      if (ctx) return { canvas, ctx };
    }
  } catch {
    // fall through to DOM canvas
  }
  try {
    if (
      typeof document !== "undefined" &&
      typeof document.createElement === "function"
    ) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (ctx) return { canvas, ctx };
    }
  } catch {
    // ignore
  }
  return null;
}

function ensureRasterSlot(
  slots: Array<RasterSlot | null>,
  index: number,
  width: number,
  height: number,
): RasterSlot | null {
  const existing = slots[index];
  if (
    existing &&
    existing.canvas.width === width &&
    existing.canvas.height === height
  ) {
    return existing;
  }
  const created = createRasterCanvas(width, height);
  slots[index] = created;
  return created;
}

function uploadSourceTexture(
  gl: WebGL2RenderingContext,
  texture: WebGLTexture,
  rasterSlots: Array<RasterSlot | null>,
  slotIndex: number,
  source: TransitionFrameSource | undefined,
  requestWidth: number,
  requestHeight: number,
  label: string,
  warnings: string[],
): void {
  gl.activeTexture(slotIndex === 0 ? gl.TEXTURE0 : gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

  const uploadSolid = (rgba: readonly [number, number, number, number]): void => {
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array(rgba),
    );
  };

  if (!source) {
    warnings.push(`${label} frame source is missing; rendering transparent black.`);
    uploadSolid([0, 0, 0, 0]);
    return;
  }

  try {
    if (source.image) {
      // CanvasImageSource / OffscreenCanvas upload; UNPACK_FLIP_Y_WEBGL makes
      // uv (0,0) the bottom-left of the image so vUv maps upright.
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        source.image as unknown as TexImageSource,
      );
      return;
    }
    if (typeof source.draw === "function") {
      const width = toPositiveInt(source.width, requestWidth);
      const height = toPositiveInt(source.height, requestHeight);
      const raster = ensureRasterSlot(rasterSlots, slotIndex, width, height);
      if (!raster) {
        warnings.push(
          `${label} frame has draw() but no 2D canvas is available; rendering transparent black.`,
        );
        uploadSolid([0, 0, 0, 0]);
        return;
      }
      const ctx = raster.ctx;
      ctx.save();
      try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, width, height);
        source.draw(ctx);
      } catch (err) {
        warnings.push(
          `${label} frame draw() threw (${errorMessage(err)}); rendering transparent black.`,
        );
        ctx.restore();
        uploadSolid([0, 0, 0, 0]);
        return;
      }
      ctx.restore();
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        raster.canvas as unknown as TexImageSource,
      );
      return;
    }
    warnings.push(
      `${label} frame has neither image nor draw(); rendering transparent black.`,
    );
    uploadSolid([0, 0, 0, 0]);
  } catch (err) {
    warnings.push(
      `${label} frame upload failed (${errorMessage(err)}); rendering transparent black.`,
    );
    try {
      uploadSolid([0, 0, 0, 0]);
    } catch {
      // ignore: nothing more we can do without a working texture
    }
  }
}

function drawFlatEffect(
  gl: WebGL2RenderingContext,
  flat: FlatProgram,
  vao: WebGLVertexArrayObject,
  kind: WebGL2TransitionKind,
  progress: number,
  dirVec: readonly [number, number],
  aspect: number,
): void {
  gl.disable(gl.DEPTH_TEST);
  gl.depthMask(false);
  gl.useProgram(flat.program);
  gl.bindVertexArray(vao);
  gl.uniform1f(flat.uProgress, progress);
  gl.uniform1i(flat.uEffect, FLAT_EFFECT_CODES[kind] ?? 0);
  gl.uniform2f(flat.uDir, dirVec[0], dirVec[1]);
  gl.uniform1f(flat.uAspect, aspect);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.bindVertexArray(null);
  gl.depthMask(true);
}

function drawMeshEffect(
  gl: WebGL2RenderingContext,
  mesh: MeshProgram,
  vao: WebGLVertexArrayObject,
  buffer: WebGLBuffer,
  kind: WebGL2TransitionKind,
  progress: number,
  dirVec: readonly [number, number],
  aspect: number,
): void {
  const verts: number[] = [];
  if (progress <= 0) {
    // Exact outgoing frame at rest (identity quad at z=0).
    addSlide(verts, aspect, { face: 0 });
  } else if (progress >= 1) {
    // Exact incoming frame at rest.
    addSlide(verts, aspect, { face: 1 });
  } else {
    buildEffectGeometry(verts, kind, progress, aspect, dirVec);
  }
  if (verts.length === 0) return;

  const proj = perspectiveMatrix(FOV_Y_RADIANS, aspect, 0.1, 100);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.depthMask(true);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.BLEND);
  gl.useProgram(mesh.program);
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.DYNAMIC_DRAW);
  gl.uniformMatrix4fv(mesh.uProj, false, proj);
  gl.uniformMatrix4fv(mesh.uView, false, VIEW_MATRIX);
  gl.drawArrays(gl.TRIANGLES, 0, Math.floor(verts.length / MESH_FLOATS_PER_VERTEX));
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

/**
 * Create a WebGL2 transition renderer bound to a canvas.
 *
 * Throws a descriptive Error when the canvas has no getContext(), when a
 * WebGL2 context cannot be obtained, or when shader compilation/linking fails,
 * so callers can cleanly fall back to a Canvas2D compositor.
 */
export function createWebGL2TransitionRenderer(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  options: WebGL2TransitionRendererOptions = {},
): WebGL2TransitionRenderer {
  if (
    !canvas ||
    typeof (canvas as unknown as CanvasLike).getContext !== "function"
  ) {
    throw new Error(
      "createWebGL2TransitionRenderer: canvas must provide getContext() (HTMLCanvasElement or OffscreenCanvas)",
    );
  }
  const target = canvas as unknown as CanvasLike;
  const attributes: WebGLContextAttributes = {
    alpha: options.alpha ?? false,
    depth: true,
    stencil: false,
    antialias: true,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
    powerPreference: "high-performance",
    ...options.contextAttributes,
  };

  let rawContext: unknown;
  try {
    rawContext = target.getContext("webgl2", attributes);
  } catch (err) {
    throw new Error(
      `createWebGL2TransitionRenderer: getContext("webgl2") threw: ${errorMessage(err)}`,
    );
  }
  if (!rawContext) {
    throw new Error(
      'createWebGL2TransitionRenderer: WebGL2 is not available on this canvas (getContext("webgl2") returned null); fall back to a Canvas2D compositor',
    );
  }
  const gl = rawContext as WebGL2RenderingContext;
  if (
    typeof gl.createShader !== "function" ||
    typeof gl.createProgram !== "function" ||
    typeof gl.createTexture !== "function" ||
    typeof gl.getParameter !== "function"
  ) {
    throw new Error(
      "createWebGL2TransitionRenderer: the returned context is not a usable WebGL2RenderingContext",
    );
  }

  const capabilities: TransitionCapabilities = options.capabilities
    ? {
        ...options.capabilities,
        fallback: options.capabilities.fallback ?? true,
        kinds: options.capabilities.kinds
          ? [...options.capabilities.kinds]
          : undefined,
      }
    : WEBGL2_TRANSITION_CAPABILITIES;

  let disposed = false;
  let flat: FlatProgram | null = null;
  let mesh: MeshProgram | null = null;
  let flatVao: WebGLVertexArrayObject | null = null;
  let flatBuffer: WebGLBuffer | null = null;
  let meshVao: WebGLVertexArrayObject | null = null;
  let meshBuffer: WebGLBuffer | null = null;
  let texFrom: WebGLTexture | null = null;
  let texTo: WebGLTexture | null = null;
  const rasterSlots: Array<RasterSlot | null> = [null, null];

  let maxTextureSize = 4096;
  let maxViewportWidth = 4096;
  let maxViewportHeight = 4096;

  const releaseResources = (): void => {
    const safeDelete = (fn: () => void): void => {
      try {
        fn();
      } catch {
        // Context may already be lost; nothing useful to do.
      }
    };
    if (texFrom) {
      const t = texFrom;
      safeDelete(() => gl.deleteTexture(t));
      texFrom = null;
    }
    if (texTo) {
      const t = texTo;
      safeDelete(() => gl.deleteTexture(t));
      texTo = null;
    }
    if (flatBuffer) {
      const b = flatBuffer;
      safeDelete(() => gl.deleteBuffer(b));
      flatBuffer = null;
    }
    if (flatVao) {
      const v = flatVao;
      safeDelete(() => gl.deleteVertexArray(v));
      flatVao = null;
    }
    if (meshBuffer) {
      const b = meshBuffer;
      safeDelete(() => gl.deleteBuffer(b));
      meshBuffer = null;
    }
    if (meshVao) {
      const v = meshVao;
      safeDelete(() => gl.deleteVertexArray(v));
      meshVao = null;
    }
    if (flat) {
      const p = flat.program;
      safeDelete(() => gl.deleteProgram(p));
      flat = null;
    }
    if (mesh) {
      const p = mesh.program;
      safeDelete(() => gl.deleteProgram(p));
      mesh = null;
    }
    rasterSlots[0] = null;
    rasterSlots[1] = null;
  };

  try {
    // Compile/link shader programs.
    const flatProgram = linkProgram(
      gl,
      FLAT_VERTEX_SHADER,
      FLAT_FRAGMENT_SHADER,
      "flat",
    );
    flat = {
      program: flatProgram,
      uFrom: gl.getUniformLocation(flatProgram, "uFrom"),
      uTo: gl.getUniformLocation(flatProgram, "uTo"),
      uProgress: gl.getUniformLocation(flatProgram, "uProgress"),
      uEffect: gl.getUniformLocation(flatProgram, "uEffect"),
      uDir: gl.getUniformLocation(flatProgram, "uDir"),
      uAspect: gl.getUniformLocation(flatProgram, "uAspect"),
    };
    const meshProgram = linkProgram(
      gl,
      MESH_VERTEX_SHADER,
      MESH_FRAGMENT_SHADER,
      "mesh",
    );
    mesh = {
      program: meshProgram,
      uFrom: gl.getUniformLocation(meshProgram, "uFrom"),
      uTo: gl.getUniformLocation(meshProgram, "uTo"),
      uProj: gl.getUniformLocation(meshProgram, "uProj"),
      uView: gl.getUniformLocation(meshProgram, "uView"),
    };

    // Static fullscreen quad for the 2D program.
    const fVao = gl.createVertexArray();
    const fBuf = gl.createBuffer();
    if (!fVao || !fBuf) {
      if (fVao) gl.deleteVertexArray(fVao);
      if (fBuf) gl.deleteBuffer(fBuf);
      throw new Error("WebGL2 transition renderer: could not create quad buffers");
    }
    flatVao = fVao;
    flatBuffer = fBuf;
    gl.bindVertexArray(flatVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, flatBuffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    // Dynamic interleaved buffer for 3D meshes (attr locations 0..3).
    const mVao = gl.createVertexArray();
    const mBuf = gl.createBuffer();
    if (!mVao || !mBuf) {
      if (mVao) gl.deleteVertexArray(mVao);
      if (mBuf) gl.deleteBuffer(mBuf);
      throw new Error("WebGL2 transition renderer: could not create mesh buffers");
    }
    meshVao = mVao;
    meshBuffer = mBuf;
    const stride = MESH_FLOATS_PER_VERTEX * 4; // 36 bytes
    gl.bindVertexArray(meshVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 20);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, stride, 24);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    // Sampler units 0 = outgoing, 1 = incoming.
    gl.useProgram(flat.program);
    gl.uniform1i(flat.uFrom, 0);
    gl.uniform1i(flat.uTo, 1);
    gl.useProgram(mesh.program);
    gl.uniform1i(mesh.uFrom, 0);
    gl.uniform1i(mesh.uTo, 1);
    gl.useProgram(null);

    texFrom = createTexture(gl);
    texTo = createTexture(gl);

    const maxTex = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
    if (Number.isFinite(maxTex) && maxTex >= 1) maxTextureSize = Math.floor(maxTex);
    const dims = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as
      | ArrayLike<number>
      | null;
    if (dims && dims.length >= 2) {
      const dw = Number(dims[0]);
      const dh = Number(dims[1]);
      if (Number.isFinite(dw) && dw >= 1) maxViewportWidth = Math.floor(dw);
      if (Number.isFinite(dh) && dh >= 1) maxViewportHeight = Math.floor(dh);
    }

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
  } catch (err) {
    releaseResources();
    throw err instanceof Error
      ? err
      : new Error(`WebGL2 transition renderer initialization failed: ${errorMessage(err)}`);
  }

  const render = (request: TransitionRequest): TransitionRenderResult => {
    if (disposed) {
      throw new Error("WebGL2TransitionRenderer: render() called after dispose()");
    }
    if (typeof gl.isContextLost === "function" && gl.isContextLost()) {
      return {
        exact: false,
        usedKind: "fade",
        warning:
          "WebGL2 context lost; transition frame was not rendered. Recreate the renderer or fall back to Canvas2D.",
      };
    }

    const warnings: string[] = [];
    const resolution = resolveWebGL2Effect(request?.effect?.kind, capabilities);
    if (resolution.warning) warnings.push(resolution.warning);
    const progress = clampProgress(request?.progress);

    const requestedW = toPositiveInt(request?.width, target.width || 1);
    const requestedH = toPositiveInt(request?.height, target.height || 1);
    const width = Math.min(requestedW, maxTextureSize, maxViewportWidth);
    const height = Math.min(requestedH, maxTextureSize, maxViewportHeight);
    if (width !== requestedW || height !== requestedH) {
      warnings.push(
        `Requested ${requestedW}x${requestedH} exceeds WebGL2 limits; clamped to ${width}x${height}.`,
      );
    }

    if (target.width !== width) target.width = width;
    if (target.height !== height) target.height = height;

    const processWarning = (): string | undefined =>
      warnings.length > 0 ? warnings.join("; ") : undefined;

    try {
      if (!flat || !mesh || !flatVao || !meshVao || !meshBuffer || !texFrom || !texTo) {
        throw new Error("renderer resources are not initialized");
      }
      gl.viewport(0, 0, width, height);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      gl.clearColor(0, 0, 0, 1);
      gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      uploadSourceTexture(
        gl,
        texFrom,
        rasterSlots,
        0,
        request?.from,
        width,
        height,
        "outgoing (from)",
        warnings,
      );
      uploadSourceTexture(
        gl,
        texTo,
        rasterSlots,
        1,
        request?.to,
        width,
        height,
        "incoming (to)",
        warnings,
      );

      // Bind both textures to sampler units 0 and 1 for either program.
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texFrom);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, texTo);

      const kind = resolution.kind;
      const dirVec = directionVector(request?.effect?.direction);
      const aspect = width / height;
      if (isFlatWebGL2Effect(kind)) {
        drawFlatEffect(gl, flat, flatVao, kind, progress, dirVec, aspect);
      } else {
        drawMeshEffect(
          gl,
          mesh,
          meshVao,
          meshBuffer,
          kind,
          progress,
          dirVec,
          aspect,
        );
      }
    } catch (err) {
      warnings.push(
        `WebGL2 render failed (${errorMessage(err)}); attempted fade fallback.`,
      );
      try {
        if (flat && flatVao && texFrom && texTo) {
          gl.viewport(0, 0, width, height);
          gl.disable(gl.DEPTH_TEST);
          gl.disable(gl.BLEND);
          gl.clearColor(0, 0, 0, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, texFrom);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, texTo);
          drawFlatEffect(gl, flat, flatVao, "fade", progress, [0, 0], width / height);
        }
      } catch {
        // Best effort only; caller still receives exact: false + warning.
      }
      return {
        exact: false,
        usedKind: "fade",
        warning: processWarning() ?? "WebGL2 render failed; using fade fallback.",
      };
    }

    const warning = processWarning();
    return warning
      ? { exact: resolution.exact, usedKind: resolution.kind, warning }
      : { exact: resolution.exact, usedKind: resolution.kind };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    releaseResources();
  };

  return {
    capabilities,
    render,
    dispose,
  };
}