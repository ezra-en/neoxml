/**
 * Canvas2D Tier-0 slide transition compositor (see docs/transitions.md).
 *
 * Pure rendering: only talks to a 2D drawing context. No wall clock, no pixel
 * sampling and no offscreen buffers are required, so the same code runs in a
 * DOM canvas, an OffscreenCanvas worker or a recording mock context.
 *
 * Coordinate model:
 * - The caller owns the context transform (e.g. DPR scaling). The compositor
 *   never resets it and draws inside the logical rect `(0, 0, width, height)`.
 * - Every state change (alpha, fillStyle, globalCompositeOperation, clip,
 *   translate/scale) is wrapped in save/restore and restored on exit; clips
 *   are always balanced.
 * - Frames are supplied as `TransitionFrameSource`; `image` is preferred
 *   (drawImage), otherwise `draw(ctx)` is invoked scaled to the target size.
 *
 * Direction convention (unified for push / wipe / cover / uncover):
 * - `l` / `left`: content moves or reveals toward the left
 *   (incoming slide comes from the right edge).
 * - `r` / `right`: toward the right (incoming comes from the left).
 * - `u` / `up` / `top`: upward (incoming comes from the bottom).
 * - `d` / `down` / `bottom`: downward (incoming comes from the top).
 * Unknown or missing directions fall back to `l` (OOXML default).
 *
 * Calibration notes (COM pass 1, benchmarks/com-fidelity/REPORT.md):
 * - `fade` and `push` drive their progress through the calibrated smoothstep
 *   easing (`transitionEasedProgress`); `wipe`/other kinds stay linear.
 * - `wipe` is a soft translating linear-gradient band (full ramp width
 *   ≈59% of the travel axis) composited with `destination-in` /
 *   `destination-over` inside a clip; endpoints remain exact frame swaps.
 * - Fade blends per pixel through the calibrated ≈1.6 gamma transfer
 *   (`FADE_BLEND_GAMMA` / `fadeGammaBlendChannel`) whenever the context can
 *   provide offscreen 2D surfaces (DOM canvas or OffscreenCanvas). Software /
 *   mock contexts without offscreen support fall back to the linear sRGB
 *   crossfade. Endpoints stay exact frame draws.
 * - `randombar` and `dissolve` use deterministic pseudo-random thresholds
 *   (fixed seeds) rather than PowerPoint's proprietary ordering.
 * - `blinds` opens every slat simultaneously; `wheel` grows all spokes at
 *   the same angular speed.
 * - `checker` is classified Tier 2 (PowerPoint renders a 3D tile flip, not
 *   a flat mask), so Canvas2D falls back to fade with `exact: false`.
 * - Effects above Tier 0 (`morph`, `cube`, `ripple`, `checker`, ...) and
 *   unimplemented kinds fall back to a crossfade and return
 *   `{ exact: false, usedKind: "fade", warning }` — never a blank frame.
 */

import {
  FADE_BLEND_GAMMA,
  WIPE_FEATHER_FULL_WIDTH_RATIO,
  classifyTransition,
  fadeGammaBlendChannel,
  normalizeTransitionKind,
  rawAttribute,
  transitionEasedProgress,
} from "../transition/describe.ts";
import type {
  TransitionCapabilities,
  TransitionDescriptor,
  TransitionFrameSource,
  TransitionRenderOptions,
  TransitionRenderResult,
  TransitionRequest,
} from "../transition/types.ts";

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Capabilities advertised by the Canvas2D compositor: exact Tier-0 effects
 * only, with fade fallback for everything else.
 */
export const CANVAS2D_TRANSITION_CAPABILITIES: TransitionCapabilities = {
  maxTier: 0,
  fallback: true,
};

/** Canonical Tier-0 kinds this compositor renders without falling back. */
export const CANVAS2D_SUPPORTED_KINDS: readonly string[] = Object.freeze([
  "fade",
  "cut",
  "push",
  "wipe",
  "split",
  "cover",
  "uncover",
  "blinds",
  "randombar",
  "dissolve",
  "shape",
  "circle",
  "diamond",
  "plus",
  "wheel",
  "wedge",
]);

const SUPPORTED_KINDS: ReadonlySet<string> = new Set(
  CANVAS2D_SUPPORTED_KINDS,
);

// Deterministic layout constants (fixed so repeated renders are identical).
const BLINDS_SLATS = 6;
const RANDOM_BAR_COUNT = 12;
const DISSOLVE_COLS = 32;
const DISSOLVE_ROWS = 18;
const DEFAULT_WHEEL_SPOKES = 4;
const MAX_WHEEL_SPOKES = 16;

const RANDOM_BAR_SEED = 0x51ed270b;
const DISSOLVE_SEED = 0x9e3779b9;
// Fraction of the timeline over which staggered elements start appearing.
const RANDOM_BAR_MAX_START = 0.6;
const DISSOLVE_MAX_THRESHOLD = 0.95;

type AxisOrientation = "horz" | "vert";
type Direction4 = "l" | "r" | "u" | "d";
type ShapeGeometry = "circle" | "diamond" | "plus";
type InOutDirection = "in" | "out";

// ---------------------------------------------------------------------------
// Small numeric / parsing helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function clampProgress(progress: unknown): number {
  if (typeof progress !== "number" || !Number.isFinite(progress)) return 0;
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  return progress;
}

function positiveDimension(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function baseAlpha(ctx: Ctx2D): number {
  const alpha = ctx.globalAlpha;
  return typeof alpha === "number" && Number.isFinite(alpha)
    ? clamp(alpha, 0, 1)
    : 1;
}

function parseDirection4(
  value: string | undefined,
  fallback: Direction4 = "l",
): Direction4 {
  if (typeof value !== "string") return fallback;
  const token = value
    .trim()
    .toLowerCase()
    .replace(/^from[\s_-]+/, "")
    .replace(/[\s_-]+/g, "");
  switch (token) {
    case "l":
    case "left":
    case "w":
    case "west":
    case "ld":
    case "lu":
    case "dl":
    case "ul":
      return "l";
    case "r":
    case "right":
    case "e":
    case "east":
    case "rd":
    case "ru":
    case "dr":
    case "ur":
      return "r";
    case "u":
    case "up":
    case "top":
    case "n":
    case "north":
      return "u";
    case "d":
    case "down":
    case "bottom":
    case "s":
    case "south":
      return "d";
    default:
      return fallback;
  }
}

function parseAxisOrientation(
  value: string | undefined,
  fallback: AxisOrientation = "horz",
): AxisOrientation {
  if (typeof value !== "string") return fallback;
  const token = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  switch (token) {
    case "horz":
    case "horizontal":
    case "h":
    case "x":
    case "l":
    case "r":
    case "left":
    case "right":
      return "horz";
    case "vert":
    case "vertical":
    case "v":
    case "y":
    case "u":
    case "d":
    case "up":
    case "down":
    case "top":
    case "bottom":
      return "vert";
    default:
      return fallback;
  }
}

function parseAxisOrientationStrict(
  value: string | undefined,
): AxisOrientation | undefined {
  if (typeof value !== "string") return undefined;
  const token = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (
    token === "horz" ||
    token === "horizontal" ||
    token === "h" ||
    token === "x"
  ) {
    return "horz";
  }
  if (
    token === "vert" ||
    token === "vertical" ||
    token === "v" ||
    token === "y"
  ) {
    return "vert";
  }
  return undefined;
}

function parseInOutStrict(value: string | undefined): InOutDirection | undefined {
  if (typeof value !== "string") return undefined;
  const token = value.trim().toLowerCase();
  if (token === "in" || token === "into") return "in";
  if (token === "out" || token === "outward") return "out";
  return undefined;
}

/**
 * Deterministic 32-bit hash mapped to [0, 1). Uses only integer ops
 * (Math.imul) so results are identical on every JS engine.
 */
function hashUnit(a: number, b: number, seed: number): number {
  let h = (seed ^ Math.imul(a + 1, 0x9e3779b1) ^ Math.imul(b + 1, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

// ---------------------------------------------------------------------------
// Frame drawing
// ---------------------------------------------------------------------------

/**
 * Draws one transition frame source into `(0, 0, targetW, targetH)`.
 *
 * - `source.image` is drawn with `drawImage` scaled to the target rect.
 * - Otherwise `source.draw(ctx)` runs at `(0, 0)`, scaled from
 *   `source.width x source.height` to `targetW x targetH` when they differ.
 * - Always wraps the draw in save/restore so callback changes to alpha,
 *   transform, clip or composite state cannot leak.
 */
export function drawFrame(
  ctx: Ctx2D,
  source: TransitionFrameSource | undefined,
  targetW: number,
  targetH: number,
): void {
  const w = positiveDimension(targetW);
  const h = positiveDimension(targetH);
  if (!ctx || !source || w <= 0 || h <= 0) return;
  const image = source.image;
  const draw = source.draw;
  if (image == null && typeof draw !== "function") return;

  ctx.save();
  try {
    if (image != null) {
      ctx.drawImage(image as CanvasImageSource, 0, 0, w, h);
      return;
    }
    if (typeof draw === "function") {
      const sw = positiveDimension(source.width);
      const sh = positiveDimension(source.height);
      if (sw > 0 && sh > 0 && (sw !== w || sh !== h)) {
        ctx.scale(w / sw, h / sh);
      }
      draw(ctx);
    }
  } finally {
    ctx.restore();
  }
}

// ---------------------------------------------------------------------------
// Shared compositing helpers
// ---------------------------------------------------------------------------

/** Draws `under` opaquely, then `over` through the clip path built by `buildClip`. */
function drawClippedLayer(
  ctx: Ctx2D,
  under: TransitionFrameSource | undefined,
  over: TransitionFrameSource | undefined,
  width: number,
  height: number,
  buildClip: (ctx: Ctx2D) => void,
): void {
  drawFrame(ctx, under, width, height);
  ctx.save();
  try {
    ctx.beginPath();
    buildClip(ctx);
    ctx.clip();
    drawFrame(ctx, over, width, height);
  } finally {
    ctx.restore();
  }
}

/** Clips to the logical slide rect and draws a frame translated by (dx, dy). */
function drawTranslatedFrame(
  ctx: Ctx2D,
  source: TransitionFrameSource | undefined,
  width: number,
  height: number,
  dx: number,
  dy: number,
): void {
  ctx.save();
  try {
    ctx.translate(dx, dy);
    drawFrame(ctx, source, width, height);
  } finally {
    ctx.restore();
  }
}

function addRect(
  ctx: Ctx2D,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  if (!(w > 0) || !(h > 0)) return;
  ctx.rect(x, y, w, h);
}

// ---------------------------------------------------------------------------
// Fade / cut
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Gamma-aware fade pixel blending (COM pass 3)
// ---------------------------------------------------------------------------

interface PixelSurface {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
}

interface PixelSurfacePair {
  width: number;
  height: number;
  from: PixelSurface;
  to: PixelSurface;
}

// One reused pair of scratch canvases per size. Keeping the pair across frames
// avoids allocating ~2 x 4 MB canvases at 1280x720 on every mid-fade frame; the
// contexts are created with `willReadFrequently` for cheaper readback.
let pixelSurfacePair: PixelSurfacePair | undefined;
let pixelSurfaceInUse = false;

// 256x256 lookup table for one (progress, gamma) pair: index = (from << 8) | to.
// Building the table costs ~65k pow calls once per frame; the pixel loop then
// uses table lookups instead of per-channel Math.pow for opaque pixels.
let gammaBlendTable = new Uint8Array(65536);
let gammaTableProgress = Number.NaN;
let gammaTableGamma = Number.NaN;

function clampUnit(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function buildGammaBlendTable(progress: number, gamma: number): Uint8Array {
  if (progress === gammaTableProgress && gamma === gammaTableGamma) {
    return gammaBlendTable;
  }
  if (gammaBlendTable.length !== 65536) gammaBlendTable = new Uint8Array(65536);
  const table = gammaBlendTable;
  const p = clampUnit(progress);
  if (gamma === 1) {
    for (let f = 0; f < 256; f++) {
      const base = (1 - p) * (f / 255);
      const row = f << 8;
      for (let t = 0; t < 256; t++) {
        // Same normalized arithmetic as fadeGammaBlendChannel(gamma=1) so
        // half-way rounding matches the reference helper exactly.
        table[row | t] = Math.round((base + p * (t / 255)) * 255);
      }
    }
  } else {
    const encoded = new Float64Array(256);
    for (let i = 0; i < 256; i++) {
      encoded[i] = Math.pow(i / 255, gamma);
    }
    const invGamma = 1 / gamma;
    for (let f = 0; f < 256; f++) {
      const base = (1 - p) * (encoded[f] ?? 0);
      const row = f << 8;
      for (let t = 0; t < 256; t++) {
        const mixed = base + p * (encoded[t] ?? 0);
        table[row | t] = Math.round(Math.pow(mixed, invGamma) * 255);
      }
    }
  }
  gammaTableProgress = p;
  gammaTableGamma = gamma;
  return table;
}

/**
 * Gamma-aware straight-alpha fade blend of RGBA byte buffers. `from`, `to`
 * and `out` must have the same length; `out` may alias `from`.
 *
 * Alpha is composited linearly (source-over: incoming scaled by `progress`
 * over outgoing), and each RGB channel is mixed with
 * `fadeGammaBlendChannel(from, to, weight, gamma)` using the opacity share of
 * the incoming layer (`weight = srcA / outA`; equals `progress` for opaque
 * frames and reduces to standard source-over at `gamma = 1`). Inputs and
 * outputs are 0..255; output channel values are rounded to integers, matching
 * `Math.round(fadeGammaBlendChannel(...) * 255)`.
 */
export function blendFadeRgba(
  from: Uint8ClampedArray,
  to: Uint8ClampedArray,
  out: Uint8ClampedArray,
  progress: number,
  gamma: number = FADE_BLEND_GAMMA,
): void {
  const p =
    typeof progress === "number" && Number.isFinite(progress)
      ? clampUnit(progress)
      : 0;
  const g =
    typeof gamma === "number" && Number.isFinite(gamma) && gamma > 0
      ? gamma
      : 1;
  const table = buildGammaBlendTable(p, g);
  const length = Math.min(from.length, to.length, out.length);
  for (let i = 0; i + 3 < length; i += 4) {
    const fr = from[i] ?? 0;
    const fg = from[i + 1] ?? 0;
    const fb = from[i + 2] ?? 0;
    const fa = from[i + 3] ?? 0;
    const tr = to[i] ?? 0;
    const tg = to[i + 1] ?? 0;
    const tb = to[i + 2] ?? 0;
    const ta = to[i + 3] ?? 0;
    if (fa === 255 && ta === 255) {
      out[i] = table[(fr << 8) | tr] ?? 0;
      out[i + 1] = table[(fg << 8) | tg] ?? 0;
      out[i + 2] = table[(fb << 8) | tb] ?? 0;
      out[i + 3] = 255;
      continue;
    }
    const aFrom = fa / 255;
    const aTo = ta / 255;
    const srcA = p * aTo;
    const outA = srcA + aFrom * (1 - srcA);
    if (outA <= 0) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }
    const weight = srcA / outA;
    out[i] = Math.round(
      fadeGammaBlendChannel(fr / 255, tr / 255, weight, g) * 255,
    );
    out[i + 1] = Math.round(
      fadeGammaBlendChannel(fg / 255, tg / 255, weight, g) * 255,
    );
    out[i + 2] = Math.round(
      fadeGammaBlendChannel(fb / 255, tb / 255, weight, g) * 255,
    );
    out[i + 3] = Math.round(outA * 255);
  }
}

function createPixelSurface(
  width: number,
  height: number,
): PixelSurface | undefined {
  const scope = globalThis as unknown as {
    OffscreenCanvas?: new (w: number, h: number) => OffscreenCanvas;
    document?: Document;
  };
  try {
    if (typeof scope.OffscreenCanvas === "function") {
      const canvas = new scope.OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (
        ctx &&
        typeof ctx.getImageData === "function" &&
        typeof ctx.putImageData === "function" &&
        typeof ctx.drawImage === "function"
      ) {
        return { canvas, ctx };
      }
    }
  } catch {
    // fall through to DOM canvas / linear fallback
  }
  try {
    const doc = scope.document;
    if (doc && typeof doc.createElement === "function") {
      const canvas = doc.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (
        ctx &&
        typeof ctx.getImageData === "function" &&
        typeof ctx.putImageData === "function" &&
        typeof ctx.drawImage === "function"
      ) {
        return { canvas, ctx };
      }
    }
  } catch {
    // no 2D canvas support (minimal/mock context)
  }
  return undefined;
}

function canPixelBlendFade(ctx: Ctx2D): boolean {
  if (
    !ctx ||
    typeof ctx.drawImage !== "function" ||
    typeof ctx.save !== "function" ||
    typeof ctx.restore !== "function"
  ) {
    return false;
  }
  const composite = ctx.globalCompositeOperation;
  if (composite !== undefined && composite !== "source-over") return false;
  const scope = globalThis as unknown as {
    OffscreenCanvas?: unknown;
    document?: { createElement?: unknown } | null;
  };
  const hasOffscreen = typeof scope.OffscreenCanvas === "function";
  const hasDocument =
    !!scope.document && typeof scope.document.createElement === "function";
  return hasOffscreen || hasDocument;
}

function isRenderableFrame(source: TransitionFrameSource | undefined): boolean {
  return (
    source !== undefined &&
    source !== null &&
    (source.image != null || typeof source.draw === "function")
  );
}

function acquirePixelSurfaces(
  width: number,
  height: number,
): PixelSurfacePair | undefined {
  if (pixelSurfaceInUse) return undefined;
  let pair = pixelSurfacePair;
  if (!pair || pair.width !== width || pair.height !== height) {
    const from = createPixelSurface(width, height);
    if (!from) return undefined;
    const to = createPixelSurface(width, height);
    if (!to) return undefined;
    pair = { width, height, from, to };
    pixelSurfacePair = pair;
  }
  pixelSurfaceInUse = true;
  return pair;
}

function drawFrameToSurface(
  surface: PixelSurface,
  source: TransitionFrameSource,
  width: number,
  height: number,
): void {
  const sctx = surface.ctx;
  sctx.save();
  try {
    if (typeof sctx.setTransform === "function") {
      sctx.setTransform(1, 0, 0, 1, 0, 0);
    }
    sctx.globalAlpha = 1;
    sctx.globalCompositeOperation = "source-over";
    sctx.clearRect(0, 0, width, height);
    drawFrame(sctx, source, width, height);
  } finally {
    sctx.restore();
  }
}

/**
 * Renders both frames into scratch canvases, blends them per pixel with the
 * calibrated gamma transfer, and draws the blended image into the caller's
 * context in logical coordinates (respecting its current transform, clip and
 * globalAlpha). Returns false when the environment cannot do offscreen pixel
 * blending or readback fails (e.g. tainted canvas), so the caller can use the
 * linear crossfade fallback.
 */
function drawGammaFade(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
): boolean {
  if (!canPixelBlendFade(ctx)) return false;
  if (!isRenderableFrame(request.from) || !isRenderableFrame(request.to)) {
    return false;
  }
  const pair = acquirePixelSurfaces(width, height);
  if (!pair) return false;
  try {
    drawFrameToSurface(pair.from, request.from, width, height);
    drawFrameToSurface(pair.to, request.to, width, height);
    try {
      const fromImage = pair.from.ctx.getImageData(0, 0, width, height);
      const toImage = pair.to.ctx.getImageData(0, 0, width, height);
      blendFadeRgba(
        fromImage.data,
        toImage.data,
        fromImage.data,
        progress,
        FADE_BLEND_GAMMA,
      );
      pair.from.ctx.putImageData(fromImage, 0, 0);
    } catch {
      // Tainted canvas / readback failure: let the caller render linearly.
      return false;
    }
    const alpha = baseAlpha(ctx);
    ctx.save();
    try {
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.drawImage(pair.from.canvas as CanvasImageSource, 0, 0, width, height);
    } finally {
      ctx.restore();
    }
    return true;
  } finally {
    pixelSurfaceInUse = false;
  }
}

/**
 * Crossfade with blend weight `progress` (already eased by the caller). At
 * p = 0/1 only the corresponding frame is drawn (callers also fast-path
 * endpoints).
 *
 * When offscreen 2D surfaces are available (browser DOM canvas or
 * OffscreenCanvas), both frames are rasterized at logical size, blended per
 * pixel through `FADE_BLEND_GAMMA` (~1.6, calibrated in COM passes 1-2), and
 * composited once over the caller's transform/clip with caller globalAlpha. On
 * minimal/mock contexts, readback failures (tainted cross-origin frames) or
 * other composite modes, this falls back to the linear sRGB opaque crossfade:
 * outgoing at full opacity, incoming overlaid at alpha = progress.
 */
function drawFade(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
): void {
  if (progress <= 0) {
    drawFrame(ctx, request.from, width, height);
    return;
  }
  if (progress >= 1) {
    drawFrame(ctx, request.to, width, height);
    return;
  }
  if (drawGammaFade(ctx, request, width, height, progress)) return;
  const alpha = baseAlpha(ctx);
  ctx.save();
  try {
    // Opaque-source crossfade: paint the outgoing frame at full opacity, then
    // overlay the incoming frame with alpha = progress. For opaque frames this
    // yields an opaque mix with weight (1 - progress) / progress at every step
    // (drawing both frames at partial alpha over transparent would leave the
    // output translucent mid-fade).
    ctx.globalAlpha = clamp(alpha, 0, 1);
    drawFrame(ctx, request.from, width, height);
    ctx.globalAlpha = clamp(alpha * progress, 0, 1);
    drawFrame(ctx, request.to, width, height);
  } finally {
    ctx.restore();
  }
}

/** Hard cut: outgoing below 0.5, incoming at progress >= 0.5. */
function drawCut(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
): void {
  if (progress < 0.5) {
    drawFrame(ctx, request.from, width, height);
  } else {
    drawFrame(ctx, request.to, width, height);
  }
}

// ---------------------------------------------------------------------------
// Translations: push / cover / uncover
// ---------------------------------------------------------------------------

function offsetForDirection(
  dir: Direction4,
  amount: number,
  width: number,
  height: number,
): { dx: number; dy: number } {
  switch (dir) {
    case "l":
      return { dx: -amount * width, dy: 0 };
    case "r":
      return { dx: amount * width, dy: 0 };
    case "u":
      return { dx: 0, dy: -amount * height };
    case "d":
      return { dx: 0, dy: amount * height };
  }
}

function drawPush(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  dir: Direction4,
): void {
  const from = offsetForDirection(dir, progress, width, height);
  const to = offsetForDirection(dir, progress - 1, width, height);
  ctx.save();
  try {
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    drawTranslatedFrame(ctx, request.from, width, height, from.dx, from.dy);
    drawTranslatedFrame(ctx, request.to, width, height, to.dx, to.dy);
  } finally {
    ctx.restore();
  }
}

/** New slide slides in over the stationary old slide. */
function drawCover(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  dir: Direction4,
): void {
  const to = offsetForDirection(dir, progress - 1, width, height);
  ctx.save();
  try {
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    drawFrame(ctx, request.from, width, height);
    drawTranslatedFrame(ctx, request.to, width, height, to.dx, to.dy);
  } finally {
    ctx.restore();
  }
}

/** Old slide slides away, revealing the stationary new slide underneath. */
function drawUncover(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  dir: Direction4,
): void {
  const from = offsetForDirection(dir, progress, width, height);
  ctx.save();
  try {
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    drawFrame(ctx, request.to, width, height);
    drawTranslatedFrame(ctx, request.from, width, height, from.dx, from.dy);
  } finally {
    ctx.restore();
  }
}

// ---------------------------------------------------------------------------
// Wipe / split
// ---------------------------------------------------------------------------

/** Rectangular reveal region for `dir` (direction the wipe edge travels). */
function wipeRect(
  dir: Direction4,
  progress: number,
  width: number,
  height: number,
): { x: number; y: number; w: number; h: number } {
  switch (dir) {
    case "l":
      return { x: width * (1 - progress), y: 0, w: width * progress, h: height };
    case "r":
      return { x: 0, y: 0, w: width * progress, h: height };
    case "u":
      return { x: 0, y: height * (1 - progress), w: width, h: height * progress };
    case "d":
      return { x: 0, y: 0, w: width, h: height * progress };
  }
}

/**
 * Linear-gradient ramp endpoints for the soft wipe edge. `alpha = 0` at the
 * returned start point and `alpha = 1` at the returned end point, with the
 * ramp length `F = ratio * axisLength`:
 *
 *   alpha(x) = clamp((x - (W - p * (W + F))) / F)   for dir "l" (`x` along
 *   the travel axis; mirrored for r/u/d). At p = 0 the whole slide is 0; at
 *   p = 1 the whole slide is 1, matching PowerPoint's translating soft band.
 */
function wipeGradientGeometry(
  dir: Direction4,
  progress: number,
  width: number,
  height: number,
): { x0: number; y0: number; x1: number; y1: number } {
  const axisLength = dir === "l" || dir === "r" ? width : height;
  const feather = axisLength * WIPE_FEATHER_FULL_WIDTH_RATIO;
  const start = axisLength - progress * (axisLength + feather);
  switch (dir) {
    case "l":
      return { x0: start, y0: 0, x1: start + feather, y1: 0 };
    case "r":
      return {
        x0: width - start,
        y0: 0,
        x1: width - start - feather,
        y1: 0,
      };
    case "u":
      return { x0: 0, y0: start, x1: 0, y1: start + feather };
    case "d":
      return {
        x0: 0,
        y0: height - start,
        x1: 0,
        y1: height - start - feather,
      };
  }
}

function drawWipeHard(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  dir: Direction4,
): void {
  const rect = wipeRect(dir, progress, width, height);
  drawClippedLayer(ctx, request.from, request.to, width, height, (c) => {
    addRect(c, rect.x, rect.y, rect.w, rect.h);
  });
}

/**
 * Soft wipe: outgoing frame opaque, incoming frame masked by a translating
 * linear alpha ramp, composited inside a clip to the logical slide rect.
 *
 * The mask is applied with `destination-in` to the incoming layer and the
 * outgoing layer is put back underneath with `destination-over` (opaque
 * frames assumed, like the fade compositor). Caller `globalAlpha` is applied
 * once at the end so the composed frame keeps the same overall opacity.
 * Minimal contexts without gradients/fillRect fall back to the hard clip.
 */
function drawWipe(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  dir: Direction4,
): void {
  const ctxLike = ctx as unknown as {
    createLinearGradient?: unknown;
    fillRect?: unknown;
  };
  if (
    typeof ctxLike.createLinearGradient !== "function" ||
    typeof ctxLike.fillRect !== "function"
  ) {
    drawWipeHard(ctx, request, width, height, progress, dir);
    return;
  }
  const alpha = baseAlpha(ctx);
  const geometry = wipeGradientGeometry(dir, progress, width, height);
  ctx.save();
  try {
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    ctx.globalAlpha = 1;
    drawFrame(ctx, request.to, width, height);

    ctx.globalCompositeOperation = "destination-in";
    const gradient = ctx.createLinearGradient(
      geometry.x0,
      geometry.y0,
      geometry.x1,
      geometry.y1,
    );
    gradient.addColorStop(0, "rgba(0,0,0,0)");
    gradient.addColorStop(1, "rgba(0,0,0,1)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);

    ctx.globalCompositeOperation = "destination-over";
    drawFrame(ctx, request.from, width, height);

    if (alpha < 1) {
      // Apply caller opacity to the composed layer as a group.
      ctx.globalCompositeOperation = "destination-in";
      ctx.fillStyle = `rgba(0,0,0,${alpha})`;
      ctx.fillRect(0, 0, width, height);
    }
  } finally {
    ctx.restore();
  }
}

/**
 * Split reveal in two halves.
 * - `out`: incoming slide opens outward from the center line.
 * - `in`: incoming slide enters from the outer edges toward the center.
 * - `horz`: vertical center line, halves move horizontally (left/right).
 * - `vert`: horizontal center line, halves move vertically (top/bottom).
 */
function drawSplit(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  orient: AxisOrientation,
  dir: InOutDirection,
): void {
  drawClippedLayer(ctx, request.from, request.to, width, height, (c) => {
    if (orient === "horz") {
      const half = width / 2;
      const reach = half * progress;
      if (dir === "out") {
        addRect(c, half - reach, 0, reach, height);
        addRect(c, half, 0, reach, height);
      } else {
        addRect(c, 0, 0, reach, height);
        addRect(c, width - reach, 0, reach, height);
      }
    } else {
      const half = height / 2;
      const reach = half * progress;
      if (dir === "out") {
        addRect(c, 0, half - reach, width, reach);
        addRect(c, 0, half, width, reach);
      } else {
        addRect(c, 0, 0, width, reach);
        addRect(c, 0, height - reach, width, reach);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Blinds / checker / random bars / dissolve
// ---------------------------------------------------------------------------

/** Venetian blinds: every slat opens from its center as progress grows. */
function drawBlinds(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  orient: AxisOrientation,
): void {
  drawClippedLayer(ctx, request.from, request.to, width, height, (c) => {
    if (orient === "horz") {
      // Horizontal slats stacked vertically, each revealing vertically.
      const band = height / BLINDS_SLATS;
      const open = band * progress;
      for (let i = 0; i < BLINDS_SLATS; i++) {
        addRect(c, 0, i * band + (band - open) / 2, width, open);
      }
    } else {
      // Vertical slats side by side, each revealing horizontally.
      const band = width / BLINDS_SLATS;
      const open = band * progress;
      for (let i = 0; i < BLINDS_SLATS; i++) {
        addRect(c, i * band + (band - open) / 2, 0, open, height);
      }
    }
  });
}

/** Deterministic Fisher-Yates permutation seeded by `seed`. */
function deterministicOrder(count: number, seed: number): number[] {
  const order: number[] = [];
  for (let i = 0; i < count; i++) order.push(i);
  for (let i = count - 1; i > 0; i--) {
    const j = Math.floor(hashUnit(i, 0x5bd1e995, seed) * (i + 1));
    const ai = order[i] ?? i;
    const aj = order[j] ?? j;
    order[i] = aj;
    order[j] = ai;
  }
  return order;
}

/**
 * Random bars: a fixed number of bars reveal in a deterministic pseudo-random
 * order. `horz` = horizontal bars stacked vertically (each reveals in x);
 * `vert` = vertical bars side by side (each reveals in y).
 */
function drawRandomBar(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  orient: AxisOrientation,
): void {
  const order = deterministicOrder(RANDOM_BAR_COUNT, RANDOM_BAR_SEED);
  const startByBar = new Array<number>(RANDOM_BAR_COUNT).fill(0);
  for (let rank = 0; rank < order.length; rank++) {
    const bar = order[rank] ?? rank;
    startByBar[bar] = (rank / RANDOM_BAR_COUNT) * RANDOM_BAR_MAX_START;
  }
  drawClippedLayer(ctx, request.from, request.to, width, height, (c) => {
    if (orient === "horz") {
      const band = height / RANDOM_BAR_COUNT;
      for (let i = 0; i < RANDOM_BAR_COUNT; i++) {
        const start = startByBar[i] ?? 0;
        const local = clamp((progress - start) / (1 - start), 0, 1);
        if (local <= 0) continue;
        addRect(c, 0, i * band, width * local, band);
      }
    } else {
      const band = width / RANDOM_BAR_COUNT;
      for (let i = 0; i < RANDOM_BAR_COUNT; i++) {
        const start = startByBar[i] ?? 0;
        const local = clamp((progress - start) / (1 - start), 0, 1);
        if (local <= 0) continue;
        addRect(c, i * band, 0, band, height * local);
      }
    }
  });
}

/**
 * Pixel-block dissolve: a deterministic grid of blocks appears according to
 * fixed hash thresholds (each block switches on once progress passes it).
 */
function drawDissolve(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
): void {
  const cellW = width / DISSOLVE_COLS;
  const cellH = height / DISSOLVE_ROWS;
  drawClippedLayer(ctx, request.from, request.to, width, height, (c) => {
    for (let row = 0; row < DISSOLVE_ROWS; row++) {
      for (let col = 0; col < DISSOLVE_COLS; col++) {
        const threshold =
          hashUnit(col, row, DISSOLVE_SEED) * DISSOLVE_MAX_THRESHOLD;
        if (progress < threshold) continue;
        addRect(c, col * cellW, row * cellH, cellW, cellH);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Shape / wheel
// ---------------------------------------------------------------------------

function resolveShapeGeometry(
  effect: TransitionDescriptor | undefined,
  kind: string,
): ShapeGeometry {
  if (kind === "circle") return "circle";
  if (kind === "diamond") return "diamond";
  if (kind === "plus") return "plus";
  const rawShape =
    rawAttribute(
      effect?.raw,
      "shape",
      "shapeType",
      "prst",
      "preset",
      "presetShape",
      "geometry",
    ) ??
    rawAttribute(effect?.raw, "dir") ??
    effect?.direction;
  if (typeof rawShape === "string") {
    const token = rawShape.trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (token === "diamond" || token === "rhombus" || token === "rhomb") {
      return "diamond";
    }
    if (token === "plus" || token === "cross") return "plus";
    if (token === "circle" || token === "ellipse" || token === "oval") {
      return "circle";
    }
  }
  return "circle";
}

/**
 * Expanding mask centered on the slide. Shapes grow to fully cover the slide
 * at progress 1 (endpoints are fast-pathed, so the small coverage margin only
 * matters near 1).
 */
function drawShape(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  geometry: ShapeGeometry,
): void {
  const cx = width / 2;
  const cy = height / 2;
  drawClippedLayer(ctx, request.from, request.to, width, height, (c) => {
    if (geometry === "circle") {
      const radius =
        Math.hypot(width / 2, height / 2) * 1.05 * progress;
      c.arc(cx, cy, radius, 0, Math.PI * 2);
    } else if (geometry === "diamond") {
      const rx = width * 1.1 * progress;
      const ry = height * 1.1 * progress;
      c.moveTo(cx, cy - ry);
      c.lineTo(cx + rx, cy);
      c.lineTo(cx, cy + ry);
      c.lineTo(cx - rx, cy);
      c.closePath();
    } else {
      // Plus: two bars growing in length (faster) and thickness.
      const lengthX = Math.min(1, progress * 2) * width;
      const thicknessY = progress * height;
      addRect(
        c,
        cx - lengthX / 2,
        cy - thicknessY / 2,
        lengthX,
        thicknessY,
      );
      const lengthY = Math.min(1, progress * 2) * height;
      const thicknessX = progress * width;
      addRect(
        c,
        cx - thicknessX / 2,
        cy - lengthY / 2,
        thicknessX,
        lengthY,
      );
    }
  });
}

function resolveWheelSpokes(
  effect: TransitionDescriptor | undefined,
  kind: string,
): number {
  if (kind === "wedge") return 1;
  const raw = rawAttribute(effect?.raw, "spokes");
  if (raw === undefined) return DEFAULT_WHEEL_SPOKES;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_WHEEL_SPOKES;
  return clamp(Math.trunc(parsed), 1, MAX_WHEEL_SPOKES);
}

/**
 * Wheel wipe: `spokes` pie wedges (starting at 12 o'clock, clockwise) each
 * sweep open to `2*PI/spokes * progress` simultaneously.
 */
function drawWheel(
  ctx: Ctx2D,
  request: TransitionRequest,
  width: number,
  height: number,
  progress: number,
  spokes: number,
): void {
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.hypot(width / 2, height / 2);
  const step = (Math.PI * 2) / spokes;
  const sweep = step * progress;
  drawClippedLayer(ctx, request.from, request.to, width, height, (c) => {
    for (let i = 0; i < spokes; i++) {
      const start = -Math.PI / 2 + i * step;
      c.moveTo(cx, cy);
      c.arc(cx, cy, radius, start, start + sweep);
      c.closePath();
    }
  });
}

// ---------------------------------------------------------------------------
// Fallback / capability checks
// ---------------------------------------------------------------------------

function supportFailureReason(
  kind: string,
  tier: number,
  capabilities: TransitionCapabilities,
): string | undefined {
  const maxTier = Number.isFinite(capabilities.maxTier)
    ? capabilities.maxTier
    : 0;
  if (tier > maxTier) {
    return `tier ${tier} exceeds renderer maxTier ${maxTier}`;
  }
  if (tier > 0) {
    return `tier ${tier} is not implemented by the Canvas2D compositor`;
  }
  const kinds = capabilities.kinds;
  if (Array.isArray(kinds)) {
    const allowed = new Set(kinds.map((k) => normalizeTransitionKind(k)));
    if (!allowed.has(kind)) {
      return `"${kind || "(empty)"}" is not in the renderer's supported kinds allow-list`;
    }
  }
  if (!SUPPORTED_KINDS.has(kind)) {
    return `Canvas2D compositor does not implement "${kind || "(empty)"}"`;
  }
  return undefined;
}

function fallbackResult(
  requested: string,
  reason: string,
  fallbackEnabled: boolean,
): TransitionRenderResult {
  const display = requested === "" ? "(empty)" : requested;
  const suffix = fallbackEnabled
    ? "falling back to fade"
    : "fallback is disabled, rendering fade to avoid a blank frame";
  return {
    exact: false,
    usedKind: "fade",
    warning: `Transition "${display}" cannot be rendered exactly (${reason}); ${suffix}.`,
  };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Renders `request.effect` at `request.progress` into `ctx`.
 *
 * - Progress is clamped to 0..1; non-finite values are treated as 0.
 * - progress <= 0 draws only `from`; progress >= 1 draws only `to`.
 * - `cut` switches from `from` to `to` at progress >= 0.5.
 * - Unsupported / Tier 1+ effects, unknown names, or effects excluded by
 *   `options.capabilities.kinds` render a fade fallback with `exact: false`
 *   and a `warning` (never throws, never leaves a blank frame). If
 *   `capabilities.fallback === false` the fade is still rendered to avoid a
 *   blank frame; the warning notes that fallback was disabled.
 * - Context state (alpha, clip, transform, composite) is restored on exit.
 */
export function renderTransition2D(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  request: TransitionRequest,
  options?: TransitionRenderOptions,
): TransitionRenderResult {
  const req = request as TransitionRequest | undefined;
  const effect = req?.effect as TransitionDescriptor | undefined;
  const rawKind = typeof effect?.kind === "string" ? effect.kind : "";
  const kind = normalizeTransitionKind(rawKind);
  const tier = classifyTransition(kind);
  const capabilities =
    options?.capabilities ?? CANVAS2D_TRANSITION_CAPABILITIES;
  const progress = clampProgress(req?.progress);
  const width = positiveDimension(req?.width);
  const height = positiveDimension(req?.height);

  const failure = supportFailureReason(kind, tier, capabilities);
  if (failure !== undefined) {
    if (ctx && width > 0 && height > 0) {
      drawFade(
        ctx,
        req as TransitionRequest,
        width,
        height,
        transitionEasedProgress("fade", progress),
      );
    }
    const display = rawKind.trim() !== "" ? rawKind : kind;
    return fallbackResult(display, failure, capabilities.fallback !== false);
  }

  if (!ctx || width <= 0 || height <= 0) {
    return { exact: true, usedKind: kind };
  }
  const valid = req as TransitionRequest;

  // Endpoint fast paths: every supported effect equals from at 0 and to at 1.
  if (progress <= 0) {
    drawFrame(ctx, valid.from, width, height);
    return { exact: true, usedKind: kind };
  }
  if (progress >= 1) {
    drawFrame(ctx, valid.to, width, height);
    return { exact: true, usedKind: kind };
  }

  // Calibrated easing: smoothstep for fade/push, linear for the rest.
  const eased = transitionEasedProgress(kind, progress);
  switch (kind) {
    case "fade":
      drawFade(ctx, valid, width, height, eased);
      break;
    case "cut":
      drawCut(ctx, valid, width, height, eased);
      break;
    case "push":
      drawPush(
        ctx,
        valid,
        width,
        height,
        eased,
        parseDirection4(
          rawAttribute(effect?.raw, "dir") ?? effect?.direction,
        ),
      );
      break;
    case "wipe":
      drawWipe(
        ctx,
        valid,
        width,
        height,
        eased,
        parseDirection4(
          rawAttribute(effect?.raw, "dir") ?? effect?.direction,
        ),
      );
      break;
    case "split": {
      const rawOrient = rawAttribute(effect?.raw, "orient");
      const rawInOut = rawAttribute(effect?.raw, "dir");
      const orient =
        parseAxisOrientationStrict(rawOrient) ??
        parseAxisOrientationStrict(effect?.direction) ??
        "horz";
      const inOut =
        parseInOutStrict(rawInOut) ??
        parseInOutStrict(effect?.direction) ??
        "out";
      drawSplit(ctx, valid, width, height, eased, orient, inOut);
      break;
    }
    case "cover":
      drawCover(
        ctx,
        valid,
        width,
        height,
        eased,
        parseDirection4(
          rawAttribute(effect?.raw, "dir") ?? effect?.direction,
        ),
      );
      break;
    case "uncover":
      drawUncover(
        ctx,
        valid,
        width,
        height,
        eased,
        parseDirection4(
          rawAttribute(effect?.raw, "dir") ?? effect?.direction,
        ),
      );
      break;
    case "blinds":
      drawBlinds(
        ctx,
        valid,
        width,
        height,
        eased,
        parseAxisOrientation(
          rawAttribute(effect?.raw, "dir") ?? effect?.direction,
        ),
      );
      break;
    case "randombar":
      drawRandomBar(
        ctx,
        valid,
        width,
        height,
        eased,
        parseAxisOrientation(
          rawAttribute(effect?.raw, "dir") ?? effect?.direction,
        ),
      );
      break;
    case "dissolve":
      drawDissolve(ctx, valid, width, height, eased);
      break;
    case "shape":
    case "circle":
    case "diamond":
    case "plus":
      drawShape(
        ctx,
        valid,
        width,
        height,
        eased,
        resolveShapeGeometry(effect, kind),
      );
      break;
    case "wheel":
    case "wedge":
      drawWheel(
        ctx,
        valid,
        width,
        height,
        eased,
        resolveWheelSpokes(effect, kind),
      );
      break;
    default:
      // Unreachable while SUPPORTED_KINDS matches the switch above; keep a
      // safe fade fallback in case the two ever drift apart.
      drawFade(ctx, valid, width, height, eased);
      return {
        exact: false,
        usedKind: "fade",
        warning: `Transition "${kind || rawKind}" is not implemented by the Canvas2D compositor; falling back to fade.`,
      };
  }
  return { exact: true, usedKind: kind };
}
