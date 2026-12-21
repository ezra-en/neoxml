/**
 * Canvas2D renderer for a SlideScene (28-neoxml spike).
 *
 * Pure rendering: this module only talks to a 2D drawing context and
 * `performance.now()` (no DOM, works in a worker/OffscreenCanvas).
 *
 * Coordinate model:
 * - `renderSlide` assumes the incoming context is in its identity state and
 *   wraps everything in save/restore.
 * - Each node saves state, multiplies `globalAlpha`, then translates to the
 *   node center, rotates, scales for flipH/flipV and translates by
 *   `(-width/2, -height/2)`, so node content is drawn in local `(0..w, 0..h)`.
 * - Group children are rendered with the group transform active; their
 *   transforms are therefore relative to the group's local box.
 *
 * `clipToBox` semantics (documented decision): clips *text/content* to the
 * node's own box `(0, 0, width, height)`: shape text, table content, and group
 * children. Shape fills/strokes are NOT clipped (a stroke centered on the box
 * edge would otherwise lose half its width). Pictures are clipped to their
 * geometry path and crop themselves.
 */

import type {
  FontSpec,
  GradientStop,
  LaidOutLine,
  Paint,
  RGBA,
  SceneConnectorNode,
  SceneNode,
  ScenePictureNode,
  SceneShapeNode,
  SceneTableNode,
  SceneText,
  SlideScene,
  StrokeStyle,
} from "../scene/types.ts";

export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface ImageResource {
  source: CanvasImageSource;
  /** Intrinsic width in px. */
  width: number;
  /** Intrinsic height in px. */
  height: number;
}

export interface ImageProvider {
  get(part: string): ImageResource | undefined;
}

export interface RenderSlideOptions {
  /** Clear the canvas first; default true. */
  clear?: boolean;
  images?: ImageProvider;
}

export interface RenderStats {
  /** Every visited node, including group containers and their descendants. */
  nodes: number;
  textLines: number;
  /** Images actually drawn (background image + picture nodes). */
  images: number;
  /** Unique part names that could not be resolved while drawing. */
  missingImages: string[];
  /** Copy of `scene.warnings`. */
  warnings: string[];
  durationMs: number;
}

const EMPTY_DASH: number[] = [];

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function now(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

// ---------------------------------------------------------------------------
// Color / font helpers
// ---------------------------------------------------------------------------

/** Formats an RGBA color as `rgba(r, g, b, a)` with clamped components. */
export function colorToCss(color: RGBA): string {
  const r = Math.round(clamp(finiteOr(color.r, 0), 0, 255));
  const g = Math.round(clamp(finiteOr(color.g, 0), 0, 255));
  const b = Math.round(clamp(finiteOr(color.b, 0), 0, 255));
  const a = clamp(finiteOr(color.a, 0), 0, 1);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

const GENERIC_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "math",
  "emoji",
  "fangsong",
]);

function hasWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 32 || (code >= 9 && code <= 13)) return true;
  }
  return false;
}

function formatFontFamily(family: string): string {
  const trimmed = family.trim();
  if (trimmed === "") return "sans-serif";
  // Fallback lists are assumed to be already formatted CSS.
  if (trimmed.includes(",")) return trimmed;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return trimmed;
  if (GENERIC_FAMILIES.has(trimmed.toLowerCase())) return trimmed;
  if (!hasWhitespace(trimmed)) return trimmed;
  const escaped = trimmed.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `"${escaped}"`;
}

/** Builds a CSS font shorthand: `[italic ][bold ]<size>px <family>`. */
export function buildCanvasFont(font: FontSpec): string {
  const italic = font.italic ? "italic " : "";
  const bold = font.bold ? "bold " : "";
  return `${italic}${bold}${font.fontSize}px ${formatFontFamily(font.fontFamily)}`;
}

// ---------------------------------------------------------------------------
// Paint helpers
// ---------------------------------------------------------------------------

function sortedStops(
  rawStops: readonly GradientStop[],
): Array<{ position: number; color: string }> | null {
  if (rawStops.length === 0) return null;
  const stops: Array<{ position: number; color: string }> = [];
  for (const stop of rawStops) {
    stops.push({
      position: clamp(finiteOr(stop.position, 0), 0, 1),
      color: colorToCss(stop.color),
    });
  }
  stops.sort((a, b) => a.position - b.position);
  return stops;
}

function buildLinearGradient(
  ctx: Ctx2D,
  angleDeg: number,
  rawStops: readonly GradientStop[],
  x: number,
  y: number,
  w: number,
  h: number,
): CanvasGradient | null {
  // Copy + clamp + sort so the input scene stays untouched and stops are
  // guaranteed to be in ascending order for every canvas implementation.
  const stops = sortedStops(rawStops);
  if (!stops) return null;

  const rad = (finiteOr(angleDeg, 0) * Math.PI) / 180;
  // Snap axis-aligned directions so 90deg yields exact coordinates (cos(pi/2)
  // is ~6e-17 in floating point).
  const rawCos = Math.cos(rad);
  const rawSin = Math.sin(rad);
  const cos = Math.abs(rawCos) < 1e-12 ? 0 : rawCos;
  const sin = Math.abs(rawSin) < 1e-12 ? 0 : rawSin;
  const cx = x + w / 2;
  const cy = y + h / 2;
  // Half the projection of the box onto the gradient direction. Angle 0 =>
  // left-to-right, 90 => top-to-bottom (CSS-like).
  let half = (Math.abs(cos) * Math.abs(w) + Math.abs(sin) * Math.abs(h)) / 2;
  if (!(half > 1e-6)) half = 1;
  const x0 = cx - cos * half;
  const y0 = cy - sin * half;
  const x1 = cx + cos * half;
  const y1 = cy + sin * half;
  const gradient = ctx.createLinearGradient(x0, y0, x1, y1);
  for (const stop of stops) gradient.addColorStop(stop.position, stop.color);
  return gradient;
}

function buildRadialGradient(
  ctx: Ctx2D,
  paint: Extract<Paint, { type: "radialGradient" }>,
  x: number,
  y: number,
  w: number,
  h: number,
): CanvasGradient | null {
  const stops = sortedStops(paint.stops);
  if (!stops) return null;
  const cx = x + clamp(finiteOr(paint.cx, 0.5), 0, 1) * w;
  const cy = y + clamp(finiteOr(paint.cy, 0.5), 0, 1) * h;
  const halfDiagonal = Math.hypot(w, h) / 2;
  const radius = Math.max(
    0.0001,
    finiteOr(paint.radius, 1) * (halfDiagonal > 1e-6 ? halfDiagonal : 1),
  );
  const gradient = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
  for (const stop of stops) gradient.addColorStop(stop.position, stop.color);
  return gradient;
}

function resolvePaint(
  ctx: Ctx2D,
  paint: Paint,
  x: number,
  y: number,
  w: number,
  h: number,
): string | CanvasGradient | null {
  if (paint.type === "none") return null;
  if (paint.type === "solid") return colorToCss(paint.color);
  if (paint.type === "radialGradient") {
    return buildRadialGradient(ctx, paint, x, y, w, h);
  }
  return buildLinearGradient(ctx, paint.angle, paint.stops, x, y, w, h);
}

/** Sets `fillStyle` for a paint over the box `(x, y, w, h)`. */
function applyFill(
  ctx: Ctx2D,
  paint: Paint,
  x: number,
  y: number,
  w: number,
  h: number,
): boolean {
  const style = resolvePaint(ctx, paint, x, y, w, h);
  if (style === null) return false;
  ctx.fillStyle = style;
  return true;
}

/** Sets all stroke state for a stroke style whose gradient box is `(x,y,w,h)`. */
function applyStroke(
  ctx: Ctx2D,
  stroke: StrokeStyle,
  x: number,
  y: number,
  w: number,
  h: number,
): boolean {
  if (!(stroke.width > 0) || !Number.isFinite(stroke.width)) return false;
  const style = resolvePaint(ctx, stroke.paint, x, y, w, h);
  if (style === null) return false;
  ctx.strokeStyle = style;
  ctx.lineWidth = stroke.width;
  ctx.setLineDash(stroke.dash ? stroke.dash.slice() : EMPTY_DASH);
  ctx.lineCap = stroke.cap ?? "butt";
  ctx.lineJoin = stroke.join ?? "miter";
  return true;
}

// ---------------------------------------------------------------------------
// Geometry paths
// ---------------------------------------------------------------------------

type GeometryKind =
  | "rect"
  | "roundRect"
  | "terminator"
  | "ellipse"
  | "diamond"
  | "triangle"
  | "rtTriangle"
  | "parallelogram"
  | "trapezoid"
  | "pentagon"
  | "hexagon"
  | "heptagon"
  | "octagon"
  | "plus"
  | "rightArrow"
  | "leftArrow"
  | "upArrow"
  | "downArrow"
  | "star4"
  | "star5"
  | "star6"
  | "heart"
  | "line"
  | "bent2"
  | "bent3"
  | "bent4"
  | "curved2"
  | "curved3";

const GEOMETRY_KINDS = new Map<string, GeometryKind>();
function registerGeometry(names: readonly string[], kind: GeometryKind): void {
  for (const name of names) GEOMETRY_KINDS.set(name, kind);
}
registerGeometry(["rect", "rectangle", "flowchartprocess"], "rect");
registerGeometry(
  ["roundrect", "round2samerect", "flowchartalternateprocess"],
  "roundRect",
);
registerGeometry(["flowchartterminator"], "terminator");
registerGeometry(["ellipse", "oval", "circle", "flowchartconnector"], "ellipse");
registerGeometry(["diamond", "flowchartdecision"], "diamond");
registerGeometry(["triangle", "isoscelestriangle"], "triangle");
registerGeometry(["rttriangle"], "rtTriangle");
registerGeometry(["parallelogram", "flowchartinputoutput"], "parallelogram");
registerGeometry(["trapezoid"], "trapezoid");
registerGeometry(["pentagon"], "pentagon");
registerGeometry(["hexagon", "flowchartpreparation"], "hexagon");
registerGeometry(["heptagon"], "heptagon");
registerGeometry(["octagon"], "octagon");
registerGeometry(["plus", "mathplus"], "plus");
registerGeometry(["rightarrow", "arrow"], "rightArrow");
registerGeometry(["leftarrow"], "leftArrow");
registerGeometry(["uparrow"], "upArrow");
registerGeometry(["downarrow"], "downArrow");
registerGeometry(["star4"], "star4");
registerGeometry(["star5"], "star5");
registerGeometry(["star6"], "star6");
registerGeometry(["heart"], "heart");
registerGeometry(["line", "straightconnector1"], "line");
registerGeometry(["bentconnector2"], "bent2");
registerGeometry(["bentconnector3"], "bent3");
registerGeometry(["bentconnector4", "bentconnector5"], "bent4");
registerGeometry(["curvedconnector2"], "curved2");
registerGeometry(["curvedconnector3", "curvedconnector4", "curvedconnector5"], "curved3");

function traceRegularPolygon(
  ctx: Ctx2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  sides: number,
  startAngle: number,
): void {
  for (let i = 0; i < sides; i++) {
    const angle = startAngle + (i * 2 * Math.PI) / sides;
    const x = cx + Math.cos(angle) * rx;
    const y = cy + Math.sin(angle) * ry;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function traceStar(
  ctx: Ctx2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  points: number,
  innerRatio: number,
  startAngle: number,
): void {
  const total = points * 2;
  for (let i = 0; i < total; i++) {
    const angle = startAngle + (i * Math.PI) / points;
    const r = i % 2 === 0 ? 1 : innerRatio;
    const x = cx + Math.cos(angle) * rx * r;
    const y = cy + Math.sin(angle) * ry * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function traceRoundedRect(ctx: Ctx2D, w: number, h: number, radius: number): void {
  if (!(radius > 0) || !Number.isFinite(radius)) {
    ctx.rect(0, 0, w, h);
    ctx.closePath();
    return;
  }
  const r = Math.min(radius, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.moveTo(r, 0);
  ctx.lineTo(w - r, 0);
  ctx.arcTo(w, 0, w, r, r);
  ctx.lineTo(w, h - r);
  ctx.arcTo(w, h, w - r, h, r);
  ctx.lineTo(r, h);
  ctx.arcTo(0, h, 0, h - r, r);
  ctx.lineTo(0, r);
  ctx.arcTo(0, 0, r, 0, r);
  ctx.closePath();
}

function traceEllipse(ctx: Ctx2D, w: number, h: number): void {
  const rx = Math.abs(w) / 2;
  const ry = Math.abs(h) / 2;
  const cx = w / 2;
  const cy = h / 2;
  if (typeof ctx.ellipse === "function") {
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.closePath();
    return;
  }
  // Bezier fallback for contexts without ellipse().
  const k = 0.5522847498307936;
  const ox = rx * k;
  const oy = ry * k;
  ctx.moveTo(cx + rx, cy);
  ctx.bezierCurveTo(cx + rx, cy + oy, cx + ox, cy + ry, cx, cy + ry);
  ctx.bezierCurveTo(cx - ox, cy + ry, cx - rx, cy + oy, cx - rx, cy);
  ctx.bezierCurveTo(cx - rx, cy - oy, cx - ox, cy - ry, cx, cy - ry);
  ctx.bezierCurveTo(cx + ox, cy - ry, cx + rx, cy - oy, cx + rx, cy);
  ctx.closePath();
}

type ArrowDirection = 0 | 1 | 2 | 3; // right, left, up, down

function traceArrow(
  ctx: Ctx2D,
  w: number,
  h: number,
  direction: ArrowDirection,
  adj0: number | undefined,
  adj1: number | undefined,
): void {
  const shaft = adj0 !== undefined && Number.isFinite(adj0) ? clamp(adj0, 0.05, 1) : 0.5;
  const head = adj1 !== undefined && Number.isFinite(adj1) ? clamp(adj1, 0.05, 0.95) : 0.5;
  if (direction === 0 || direction === 1) {
    const halfShaft = (h * shaft) / 2;
    const sy0 = h / 2 - halfShaft;
    const sy1 = h / 2 + halfShaft;
    const headLen = w * head;
    if (direction === 0) {
      ctx.moveTo(0, sy0);
      ctx.lineTo(w - headLen, sy0);
      ctx.lineTo(w - headLen, 0);
      ctx.lineTo(w, h / 2);
      ctx.lineTo(w - headLen, h);
      ctx.lineTo(w - headLen, sy1);
      ctx.lineTo(0, sy1);
    } else {
      ctx.moveTo(w, sy0);
      ctx.lineTo(headLen, sy0);
      ctx.lineTo(headLen, 0);
      ctx.lineTo(0, h / 2);
      ctx.lineTo(headLen, h);
      ctx.lineTo(headLen, sy1);
      ctx.lineTo(w, sy1);
    }
  } else {
    const halfShaft = (w * shaft) / 2;
    const sx0 = w / 2 - halfShaft;
    const sx1 = w / 2 + halfShaft;
    const headLen = h * head;
    if (direction === 2) {
      ctx.moveTo(sx0, h);
      ctx.lineTo(sx0, headLen);
      ctx.lineTo(0, headLen);
      ctx.lineTo(w / 2, 0);
      ctx.lineTo(w, headLen);
      ctx.lineTo(sx1, headLen);
      ctx.lineTo(sx1, h);
    } else {
      ctx.moveTo(sx0, 0);
      ctx.lineTo(sx0, h - headLen);
      ctx.lineTo(0, h - headLen);
      ctx.lineTo(w / 2, h);
      ctx.lineTo(w, h - headLen);
      ctx.lineTo(sx1, h - headLen);
      ctx.lineTo(sx1, 0);
    }
  }
  ctx.closePath();
}

/** Builds a path for a recognized geometry kind (assumes `beginPath`). */
function traceGeometryKind(
  ctx: Ctx2D,
  kind: GeometryKind,
  w: number,
  h: number,
  adjustments?: readonly number[],
): void {
  ctx.beginPath();
  const a0 = adjustments ? adjustments[0] : undefined;
  const a1 = adjustments ? adjustments[1] : undefined;
  switch (kind) {
    case "rect":
      ctx.rect(0, 0, w, h);
      ctx.closePath();
      return;
    case "roundRect": {
      const adj = a0 !== undefined && Number.isFinite(a0) ? clamp(a0, 0, 0.5) : 0.16667;
      traceRoundedRect(ctx, w, h, Math.min(Math.abs(w), Math.abs(h)) * adj);
      return;
    }
    case "terminator":
      traceRoundedRect(ctx, w, h, Math.min(Math.abs(w), Math.abs(h)) * 0.5);
      return;
    case "ellipse":
      traceEllipse(ctx, w, h);
      return;
    case "diamond":
      ctx.moveTo(w / 2, 0);
      ctx.lineTo(w, h / 2);
      ctx.lineTo(w / 2, h);
      ctx.lineTo(0, h / 2);
      ctx.closePath();
      return;
    case "triangle":
      ctx.moveTo(w / 2, 0);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      return;
    case "rtTriangle":
      ctx.moveTo(0, 0);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      return;
    case "parallelogram": {
      const adj = a0 !== undefined && Number.isFinite(a0) ? clamp(a0, 0, 0.5) : 0.25;
      const dx = w * adj;
      ctx.moveTo(dx, 0);
      ctx.lineTo(w, 0);
      ctx.lineTo(w - dx, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      return;
    }
    case "trapezoid": {
      const adj = a0 !== undefined && Number.isFinite(a0) ? clamp(a0, 0, 0.5) : 0.25;
      const dx = w * adj;
      ctx.moveTo(dx, 0);
      ctx.lineTo(w - dx, 0);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      return;
    }
    case "pentagon":
      traceRegularPolygon(ctx, w / 2, h / 2, w / 2, h / 2, 5, -Math.PI / 2);
      return;
    case "heptagon":
      traceRegularPolygon(ctx, w / 2, h / 2, w / 2, h / 2, 7, -Math.PI / 2);
      return;
    case "octagon":
      traceRegularPolygon(ctx, w / 2, h / 2, w / 2, h / 2, 8, -Math.PI / 8);
      return;
    case "hexagon": {
      const adj = a0 !== undefined && Number.isFinite(a0) ? clamp(a0, 0, 0.5) : 0.25;
      const dx = Math.min(Math.min(Math.abs(w), Math.abs(h)) * adj, w / 2);
      ctx.moveTo(0, h / 2);
      ctx.lineTo(dx, 0);
      ctx.lineTo(w - dx, 0);
      ctx.lineTo(w, h / 2);
      ctx.lineTo(w - dx, h);
      ctx.lineTo(dx, h);
      ctx.closePath();
      return;
    }
    case "plus": {
      const adj = a0 !== undefined && Number.isFinite(a0) ? clamp(a0, 0.05, 0.5) : 0.25;
      const s = Math.min(Math.abs(w), Math.abs(h)) * adj;
      const ax = Math.min(s, w / 2);
      const ay = Math.min(s, h / 2);
      ctx.moveTo(w / 2 - ax, 0);
      ctx.lineTo(w / 2 + ax, 0);
      ctx.lineTo(w / 2 + ax, h / 2 - ay);
      ctx.lineTo(w, h / 2 - ay);
      ctx.lineTo(w, h / 2 + ay);
      ctx.lineTo(w / 2 + ax, h / 2 + ay);
      ctx.lineTo(w / 2 + ax, h);
      ctx.lineTo(w / 2 - ax, h);
      ctx.lineTo(w / 2 - ax, h / 2 + ay);
      ctx.lineTo(0, h / 2 + ay);
      ctx.lineTo(0, h / 2 - ay);
      ctx.lineTo(w / 2 - ax, h / 2 - ay);
      ctx.closePath();
      return;
    }
    case "rightArrow":
      traceArrow(ctx, w, h, 0, a0, a1);
      return;
    case "leftArrow":
      traceArrow(ctx, w, h, 1, a0, a1);
      return;
    case "upArrow":
      traceArrow(ctx, w, h, 2, a0, a1);
      return;
    case "downArrow":
      traceArrow(ctx, w, h, 3, a0, a1);
      return;
    case "star4":
      traceStar(ctx, w / 2, h / 2, w / 2, h / 2, 4, 0.382, -Math.PI / 2);
      return;
    case "star5":
      traceStar(ctx, w / 2, h / 2, w / 2, h / 2, 5, 0.382, -Math.PI / 2);
      return;
    case "star6":
      traceStar(ctx, w / 2, h / 2, w / 2, h / 2, 6, 0.5, -Math.PI / 2);
      return;
    case "heart":
      ctx.moveTo(w * 0.5, h);
      ctx.bezierCurveTo(w * 0.08, h * 0.68, 0, h * 0.38, w * 0.08, h * 0.2);
      ctx.bezierCurveTo(w * 0.16, h * 0.02, w * 0.4, 0, w * 0.5, h * 0.18);
      ctx.bezierCurveTo(w * 0.6, 0, w * 0.84, h * 0.02, w * 0.92, h * 0.2);
      ctx.bezierCurveTo(w, h * 0.38, w * 0.92, h * 0.68, w * 0.5, h);
      ctx.closePath();
      return;
    case "line":
      ctx.moveTo(0, 0);
      ctx.lineTo(w, h);
      return;
    case "bent2":
      ctx.moveTo(0, 0);
      ctx.lineTo(w, 0);
      ctx.lineTo(w, h);
      return;
    case "bent3": {
      const mid = a0 !== undefined && Number.isFinite(a0) ? clamp(a0, 0, 1) : 0.5;
      const mx = w * mid;
      ctx.moveTo(0, 0);
      ctx.lineTo(mx, 0);
      ctx.lineTo(mx, h);
      ctx.lineTo(w, h);
      return;
    }
    case "bent4": {
      const mid = a0 !== undefined && Number.isFinite(a0) ? clamp(a0, 0, 1) : 0.5;
      const mx = w * mid;
      ctx.moveTo(0, 0);
      ctx.lineTo(mx, 0);
      ctx.lineTo(mx, h / 2);
      ctx.lineTo(w, h / 2);
      return;
    }
    case "curved2":
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(w / 2, 0, w / 2, h, w, h);
      return;
    case "curved3":
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(w / 2, 0, w / 2, h, w, h);
      return;
  }
}

/**
 * Traces an OOXML preset geometry in the node-local box `(0, 0, w, h)`.
 * Always starts a new path. Unknown presets fall back to a rectangle.
 * Returns true when a path has been built (currently always true).
 */
export function traceGeometry(
  ctx: Ctx2D,
  geometry: string,
  w: number,
  h: number,
  adjustments?: readonly number[],
): boolean {
  const kind = GEOMETRY_KINDS.get(geometry.toLowerCase());
  if (kind === undefined) {
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.closePath();
    return true;
  }
  traceGeometryKind(ctx, kind, w, h, adjustments);
  return true;
}

const CONNECTOR_KINDS = new Set<GeometryKind>([
  "line",
  "bent2",
  "bent3",
  "bent4",
  "curved2",
  "curved3",
]);

/** Connectors only stroke: known connector presets use their path, anything else is a straight line. */
function traceConnectorPath(ctx: Ctx2D, geometry: string, w: number, h: number): void {
  const kind = GEOMETRY_KINDS.get(geometry.toLowerCase());
  if (kind !== undefined && CONNECTOR_KINDS.has(kind)) {
    traceGeometryKind(ctx, kind, w, h, undefined);
    return;
  }
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(w, h);
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

function drawLineText(
  ctx: Ctx2D,
  line: LaidOutLine,
  left: number,
  top: number,
  stats: RenderStats,
): void {
  stats.textLines++;
  const bullet = line.bullet;
  if (bullet) {
    ctx.font = buildCanvasFont(bullet.style);
    ctx.fillStyle = colorToCss(bullet.style.color);
    ctx.fillText(bullet.text, left + bullet.x, top + bullet.baselineY);
  }
  const runs = line.runs;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (run === undefined) continue;
    const style = run.style;
    const color = colorToCss(style.color);
    const x = left + run.x;
    const baseline = top + run.baselineY;
    ctx.font = buildCanvasFont(style);
    ctx.fillStyle = color;
    ctx.fillText(run.text, x, baseline);
    if (run.width > 0 && (style.underline || style.strike)) {
      const endX = x + run.width;
      ctx.strokeStyle = color;
      ctx.setLineDash(EMPTY_DASH);
      ctx.lineWidth = Math.max(1, style.fontSize * 0.06);
      if (style.underline) {
        const y = baseline + style.fontSize * 0.1;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(endX, y);
        ctx.stroke();
      }
      if (style.strike) {
        const y = baseline - style.fontSize * 0.3;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(endX, y);
        ctx.stroke();
      }
    }
  }
}

/**
 * Draws laid-out text in the current coordinate system; `text.insets` offset
 * the content box from the current origin. No-op when `text.layout` is unset.
 */
export function drawSceneText(ctx: Ctx2D, text: SceneText, stats: RenderStats): void {
  const layout = text.layout;
  if (!layout) return;
  const left = text.insets.left;
  const top = text.insets.top;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  const lines = layout.lines;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    drawLineText(ctx, line, left, top, stats);
  }
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

function validImage(image: ImageResource): boolean {
  return (
    image.width > 0 &&
    image.height > 0 &&
    Number.isFinite(image.width) &&
    Number.isFinite(image.height)
  );
}

/**
 * Draws `image` into `(x, y, w, h)`. With a crop, the source rectangle is
 * `img * (1 - left - right)` / `img * (1 - top - bottom)`; crop fractions are
 * clamped to 0..1, over-cropped axes are normalized, and source extents are
 * kept >= 0.0001 px.
 */
function drawSceneImage(
  ctx: Ctx2D,
  image: ImageResource,
  crop: { left: number; top: number; right: number; bottom: number } | undefined,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  // Reference rasterizers snap picture destination boxes outward to whole
  // device pixels, while canvas drawImage keeps sub-pixel edges and leaves a
  // half-covered / uncovered edge row (visible as thin rims around posters
  // and photos). Map the destination rect into device space, expand it
  // outward to pixel boundaries, and map it back into user space. Only
  // axis-aligned transforms are snapped; rotated ones (and contexts without
  // getTransform(), e.g. minimal mocks) draw the original rect.
  if (w <= 0 || h <= 0) return;
  if (typeof ctx.getTransform === "function") {
    const m = ctx.getTransform();
    const axisAligned =
      Math.abs(m.b) < 1e-9 &&
      Math.abs(m.c) < 1e-9 &&
      Math.abs(m.a) > 1e-9 &&
      Math.abs(m.d) > 1e-9;
    if (axisAligned) {
      const EPS = 1e-6;
      const px0 = m.a * x + m.e;
      const px1 = m.a * (x + w) + m.e;
      const py0 = m.d * y + m.f;
      const py1 = m.d * (y + h) + m.f;
      const sx0 = Math.floor(Math.min(px0, px1) + EPS);
      const sx1 = Math.ceil(Math.max(px0, px1) - EPS);
      const sy0 = Math.floor(Math.min(py0, py1) + EPS);
      const sy1 = Math.ceil(Math.max(py0, py1) - EPS);
      const lx0 = (sx0 - m.e) / m.a;
      const lx1 = (sx1 - m.e) / m.a;
      const ly0 = (sy0 - m.f) / m.d;
      const ly1 = (sy1 - m.f) / m.d;
      x = Math.min(lx0, lx1);
      y = Math.min(ly0, ly1);
      w = Math.abs(lx1 - lx0);
      h = Math.abs(ly1 - ly0);
    }
  }
  if (!crop) {
    ctx.drawImage(image.source, x, y, w, h);
    return;
  }
  // OOXML srcRect may carry negative crops (e.g. Google Slides writes
  // r="-694" for a 0.694% right-edge expansion). Negative values are not
  // clamped: the source rectangle legitimately extends past the image, and
  // the canvas drawImage() source-rect clipping rule maps the in-bounds part
  // proportionally. Only over-cropping on the positive side is normalized.
  let left = finiteOr(crop.left, 0);
  let right = finiteOr(crop.right, 0);
  let top = finiteOr(crop.top, 0);
  let bottom = finiteOr(crop.bottom, 0);
  const hasNegative =
    left < 0 || right < 0 || top < 0 || bottom < 0;
  const minInsetX = 0.0001 / Math.max(image.width, 0.0001);
  if (left > 0) left = Math.max(left, minInsetX);
  if (right > 0) right = Math.max(right, minInsetX);
  if (top > 0) top = Math.max(top, minInsetX);
  if (bottom > 0) bottom = Math.max(bottom, minInsetX);
  const sumX = left + right;
  if (sumX > 1) {
    left /= sumX;
    right /= sumX;
  }
  const sumY = top + bottom;
  if (sumY > 1) {
    top /= sumY;
    bottom /= sumY;
  }
  const sw = Math.max(image.width * (1 - left - right), 0.0001);
  const sh = Math.max(image.height * (1 - top - bottom), 0.0001);
  let sx = image.width * left;
  let sy = image.height * top;
  if (!hasNegative) {
    sx = clamp(sx, 0, Math.max(0, image.width - sw));
    sy = clamp(sy, 0, Math.max(0, image.height - sh));
  }
  ctx.drawImage(image.source, sx, sy, sw, sh, x, y, w, h);
}

function recordMissing(stats: RenderStats, seen: Set<string>, part: string): void {
  if (seen.has(part)) return;
  seen.add(part);
  stats.missingImages.push(part);
}

// ---------------------------------------------------------------------------
// Node rendering
// ---------------------------------------------------------------------------

function drawShape(ctx: Ctx2D, node: SceneShapeNode, stats: RenderStats): void {
  const w = node.transform.width;
  const h = node.transform.height;
  traceGeometry(ctx, node.geometry, w, h, node.adjustments);
  if (node.fill.type !== "none" && applyFill(ctx, node.fill, 0, 0, w, h)) {
    ctx.fill();
  }
  const stroke = node.stroke;
  if (stroke && applyStroke(ctx, stroke, 0, 0, w, h)) {
    ctx.stroke();
  }
  const text = node.text;
  if (text && text.layout) {
    if (node.clipToBox) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, w, h);
      ctx.clip();
      drawSceneText(ctx, text, stats);
      ctx.restore();
    } else {
      drawSceneText(ctx, text, stats);
    }
  }
}

function drawConnector(ctx: Ctx2D, node: SceneConnectorNode): void {
  const stroke = node.stroke;
  if (!stroke) return;
  const w = node.transform.width;
  const h = node.transform.height;
  if (!applyStroke(ctx, stroke, 0, 0, w, h)) return;
  traceConnectorPath(ctx, node.geometry, w, h);
  ctx.stroke();
}

function drawPicture(
  ctx: Ctx2D,
  node: ScenePictureNode,
  options: RenderSlideOptions,
  stats: RenderStats,
  seen: Set<string>,
): void {
  const part = node.image.part;
  const image = options.images?.get(part);
  if (!image || !validImage(image)) {
    recordMissing(stats, seen, part);
    return;
  }
  const w = node.transform.width;
  const h = node.transform.height;
  const fill = node.fill;
  if (fill && fill.type !== "none") {
    traceGeometry(ctx, node.geometry, w, h);
    if (applyFill(ctx, fill, 0, 0, w, h)) ctx.fill();
  }
  // Clip the picture (and its crop) to the picture's geometry.
  ctx.save();
  traceGeometry(ctx, node.geometry, w, h);
  ctx.clip();
  const imageOpacity =
    node.image.opacity !== undefined
      ? clamp(finiteOr(node.image.opacity, 1), 0, 1)
      : 1;
  if (imageOpacity < 1) {
    const base =
      typeof ctx.globalAlpha === "number" && Number.isFinite(ctx.globalAlpha)
        ? ctx.globalAlpha
        : 1;
    ctx.globalAlpha = clamp(base * imageOpacity, 0, 1);
  }
  drawSceneImage(ctx, image, node.image.crop, 0, 0, w, h);
  ctx.restore();
  stats.images++;
  const stroke = node.stroke;
  if (stroke) {
    traceGeometry(ctx, node.geometry, w, h);
    if (applyStroke(ctx, stroke, 0, 0, w, h)) ctx.stroke();
  }
}

function drawCellBorder(
  ctx: Ctx2D,
  stroke: StrokeStyle | undefined,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  boxX: number,
  boxY: number,
  boxW: number,
  boxH: number,
): void {
  if (!stroke) return;
  if (!applyStroke(ctx, stroke, boxX, boxY, boxW, boxH)) return;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
}

function drawTable(ctx: Ctx2D, node: SceneTableNode, stats: RenderStats): void {
  const cells = node.table.cells;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    if (cell === undefined) continue;
    const rect = cell.rect;
    const x = rect.x;
    const y = rect.y;
    const w = rect.width;
    const h = rect.height;
    if (cell.fill.type !== "none" && applyFill(ctx, cell.fill, x, y, w, h)) {
      ctx.fillRect(x, y, w, h);
    }
    const borders = cell.borders;
    if (borders) {
      drawCellBorder(ctx, borders.top, x, y, x + w, y, x, y, w, h);
      drawCellBorder(ctx, borders.right, x + w, y, x + w, y + h, x, y, w, h);
      drawCellBorder(ctx, borders.bottom, x, y + h, x + w, y + h, x, y, w, h);
      drawCellBorder(ctx, borders.left, x, y, x, y + h, x, y, w, h);
    }
    const text = cell.text;
    if (text && text.layout) {
      ctx.save();
      ctx.translate(x, y);
      ctx.beginPath();
      ctx.rect(0, 0, w, h);
      ctx.clip();
      drawSceneText(ctx, text, stats);
      ctx.restore();
    }
  }
}

function renderNode(
  ctx: Ctx2D,
  node: SceneNode,
  options: RenderSlideOptions,
  stats: RenderStats,
  seen: Set<string>,
): void {
  stats.nodes++;
  const t = node.transform;
  const w = t.width;
  const h = t.height;
  ctx.save();
  const baseAlpha =
    typeof ctx.globalAlpha === "number" && Number.isFinite(ctx.globalAlpha)
      ? ctx.globalAlpha
      : 1;
  const opacity = clamp(finiteOr(node.opacity, 1), 0, 1);
  ctx.globalAlpha = clamp(baseAlpha * opacity, 0, 1);
  ctx.translate(t.x + w / 2, t.y + h / 2);
  if (t.rotation) ctx.rotate((t.rotation * Math.PI) / 180);
  ctx.scale(t.flipH ? -1 : 1, t.flipV ? -1 : 1);
  ctx.translate(-w / 2, -h / 2);

  switch (node.kind) {
    case "shape":
      drawShape(ctx, node, stats);
      break;
    case "connector":
      drawConnector(ctx, node);
      break;
    case "picture":
      drawPicture(ctx, node, options, stats, seen);
      break;
    case "table":
      if (node.clipToBox) {
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        ctx.clip();
      }
      drawTable(ctx, node, stats);
      break;
    case "group":
      if (node.clipToBox) {
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        ctx.clip();
      }
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        if (child !== undefined) renderNode(ctx, child, options, stats, seen);
      }
      break;
  }
  ctx.restore();
}

/**
 * Renders a slide scene into `ctx`. Assumes `ctx` is untransformed; all state
 * changes are wrapped in save/restore. Never draws placeholders for missing
 * images: their part names are collected (unique) in `stats.missingImages`.
 */
export function renderSlide(
  ctx: Ctx2D,
  scene: SlideScene,
  options: RenderSlideOptions = {},
): RenderStats {
  const start = now();
  const stats: RenderStats = {
    nodes: 0,
    textLines: 0,
    images: 0,
    missingImages: [],
    warnings: scene.warnings.slice(),
    durationMs: 0,
  };
  const seen = new Set<string>();
  ctx.save();
  try {
    if (options.clear !== false) {
      ctx.clearRect(0, 0, scene.width, scene.height);
    }
    // Slide background: solid/gradient fill, then optional background image
    // stretched over the whole slide (with crop).
    const background = scene.background;
    if (
      background.fill.type !== "none" &&
      applyFill(ctx, background.fill, 0, 0, scene.width, scene.height)
    ) {
      ctx.fillRect(0, 0, scene.width, scene.height);
    }
    const backgroundImage = background.image;
    if (backgroundImage) {
      const image = options.images?.get(backgroundImage.part);
      if (!image || !validImage(image)) {
        recordMissing(stats, seen, backgroundImage.part);
      } else {
        ctx.save();
        const imageOpacity =
          backgroundImage.opacity !== undefined
            ? clamp(finiteOr(backgroundImage.opacity, 1), 0, 1)
            : 1;
        if (imageOpacity < 1) {
          const base =
            typeof ctx.globalAlpha === "number" && Number.isFinite(ctx.globalAlpha)
              ? ctx.globalAlpha
              : 1;
          ctx.globalAlpha = clamp(base * imageOpacity, 0, 1);
        }
        drawSceneImage(
          ctx,
          image,
          backgroundImage.crop,
          0,
          0,
          scene.width,
          scene.height,
        );
        ctx.restore();
        stats.images++;
      }
    }
    const nodes = scene.nodes;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node !== undefined) renderNode(ctx, node, options, stats, seen);
    }
  } finally {
    ctx.restore();
    stats.durationMs = now() - start;
  }
  return stats;
}
