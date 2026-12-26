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
  LineEndStyle,
  Paint,
  RGBA,
  SceneChart,
  SceneChartNode,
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
// Line-end decorations (arrowheads)
// ---------------------------------------------------------------------------

interface LineEndPoint {
  x: number;
  y: number;
  /** Unit vector pointing outward from the path at this endpoint. */
  ux: number;
  uy: number;
}

interface LineEndEndpoints {
  start: LineEndPoint;
  end: LineEndPoint;
}

function normalizeVec(
  x: number,
  y: number,
): { x: number; y: number } | undefined {
  const length = Math.hypot(x, y);
  if (!(length > 1e-9)) return undefined;
  return { x: x / length, y: y / length };
}

function straightLineEnds(
  w: number,
  h: number,
): LineEndEndpoints | undefined {
  const dir = normalizeVec(w, h);
  if (!dir) return undefined;
  return {
    start: { x: 0, y: 0, ux: -dir.x, uy: -dir.y },
    end: { x: w, y: h, ux: dir.x, uy: dir.y },
  };
}

function lineEndEndpoints(
  kind: GeometryKind | undefined,
  w: number,
  h: number,
  adjustments: readonly number[] | undefined,
): LineEndEndpoints | undefined {
  if (kind === undefined || kind === "line") {
    return straightLineEnds(w, h);
  }
  if (!CONNECTOR_KINDS.has(kind)) return undefined;
  const a0 =
    adjustments && adjustments[0] !== undefined && Number.isFinite(adjustments[0])
      ? clamp(adjustments[0], 0, 1)
      : 0.5;
  const fallback = normalizeVec(w, h);
  let startVec: { x: number; y: number } | undefined;
  let endVec: { x: number; y: number } | undefined;
  switch (kind) {
    case "bent2":
      startVec = normalizeVec(w, 0) ?? normalizeVec(0, h) ?? fallback;
      endVec = normalizeVec(0, h) ?? normalizeVec(w, 0) ?? fallback;
      break;
    case "bent3": {
      const mx = w * a0;
      startVec = normalizeVec(mx, 0) ?? normalizeVec(0, h) ?? fallback;
      endVec = normalizeVec(w - mx, 0) ?? normalizeVec(0, h) ?? fallback;
      break;
    }
    case "bent4": {
      const mx = w * a0;
      startVec = normalizeVec(mx, 0) ?? normalizeVec(0, h) ?? fallback;
      endVec = normalizeVec(w - mx, 0) ?? normalizeVec(0, h) ?? fallback;
      break;
    }
    case "curved2":
    case "curved3":
      startVec = normalizeVec(w / 2, 0) ?? fallback;
      endVec = normalizeVec(w / 2, 0) ?? fallback;
      break;
    default:
      startVec = fallback;
      endVec = fallback;
      break;
  }
  if (!startVec || !endVec) return undefined;
  return {
    start: { x: 0, y: 0, ux: -startVec.x, uy: -startVec.y },
    end: { x: w, y: h, ux: endVec.x, uy: endVec.y },
  };
}

// Multipliers relative to stroke width. Calibrated against desktop PowerPoint:
// a 1pt (1.333px) line with a medium/medium triangle head renders ~7px long
// and ~7px wide in the COM export (~5.25x line width).
const LINE_END_SIZE_FACTORS = {
  sm: 3.5,
  med: 5.25,
  lg: 8.75,
} as const;

function drawLineEnd(
  ctx: Ctx2D,
  end: LineEndStyle,
  tip: LineEndPoint,
  lineWidth: number,
): void {
  const lengthFactor = LINE_END_SIZE_FACTORS[end.length ?? "med"];
  const widthFactor = LINE_END_SIZE_FACTORS[end.width ?? "med"];
  const len = lineWidth * lengthFactor;
  const halfWidth = (lineWidth * widthFactor) / 2;
  const ux = tip.ux;
  const uy = tip.uy;
  const nx = -uy;
  const ny = ux;
  const baseX = tip.x - ux * len;
  const baseY = tip.y - uy * len;
  switch (end.type) {
    case "triangle": {
      ctx.beginPath();
      ctx.moveTo(tip.x, tip.y);
      ctx.lineTo(baseX + nx * halfWidth, baseY + ny * halfWidth);
      ctx.lineTo(baseX - nx * halfWidth, baseY - ny * halfWidth);
      ctx.closePath();
      ctx.fill();
      return;
    }
    case "stealth": {
      const notchX = tip.x - ux * len * 0.65;
      const notchY = tip.y - uy * len * 0.65;
      ctx.beginPath();
      ctx.moveTo(tip.x, tip.y);
      ctx.lineTo(baseX + nx * halfWidth, baseY + ny * halfWidth);
      ctx.lineTo(notchX, notchY);
      ctx.lineTo(baseX - nx * halfWidth, baseY - ny * halfWidth);
      ctx.closePath();
      ctx.fill();
      return;
    }
    case "diamond": {
      const midX = tip.x - ux * len * 0.5;
      const midY = tip.y - uy * len * 0.5;
      ctx.beginPath();
      ctx.moveTo(tip.x, tip.y);
      ctx.lineTo(midX + nx * halfWidth, midY + ny * halfWidth);
      ctx.lineTo(baseX, baseY);
      ctx.lineTo(midX - nx * halfWidth, midY - ny * halfWidth);
      ctx.closePath();
      ctx.fill();
      return;
    }
    case "oval": {
      const cx = tip.x - ux * len * 0.5;
      const cy = tip.y - uy * len * 0.5;
      const angle = Math.atan2(uy, ux);
      ctx.beginPath();
      ctx.ellipse(cx, cy, len / 2, halfWidth, angle, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    case "arrow": {
      ctx.beginPath();
      ctx.moveTo(baseX + nx * halfWidth, baseY + ny * halfWidth);
      ctx.lineTo(tip.x, tip.y);
      ctx.lineTo(baseX - nx * halfWidth, baseY - ny * halfWidth);
      ctx.stroke();
      return;
    }
  }
}

function drawLineEnds(
  ctx: Ctx2D,
  stroke: StrokeStyle,
  geometry: string,
  w: number,
  h: number,
  adjustments: readonly number[] | undefined,
  allowStraightFallback: boolean,
): void {
  if (!stroke.headEnd && !stroke.tailEnd) return;
  const kind = GEOMETRY_KINDS.get(geometry.toLowerCase());
  if (kind === undefined && !allowStraightFallback) return;
  const endpoints = lineEndEndpoints(kind, w, h, adjustments);
  if (!endpoints) return;
  const lineWidth = stroke.width;
  if (!(lineWidth > 0) || !Number.isFinite(lineWidth)) return;
  ctx.save();
  ctx.setLineDash(EMPTY_DASH);
  ctx.fillStyle = ctx.strokeStyle;
  if (stroke.headEnd) drawLineEnd(ctx, stroke.headEnd, endpoints.start, lineWidth);
  if (stroke.tailEnd) drawLineEnd(ctx, stroke.tailEnd, endpoints.end, lineWidth);
  ctx.restore();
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
// Charts
// ---------------------------------------------------------------------------

const DEFAULT_CHART_PALETTE: readonly RGBA[] = [
  { r: 68, g: 114, b: 196, a: 1 },
  { r: 237, g: 125, b: 49, a: 1 },
  { r: 165, g: 165, b: 165, a: 1 },
  { r: 255, g: 192, b: 0, a: 1 },
  { r: 91, g: 155, b: 213, a: 1 },
  { r: 112, g: 173, b: 71, a: 1 },
  { r: 38, g: 68, b: 120, a: 1 },
  { r: 255, g: 102, b: 255, a: 1 },
];
const CHART_TEXT_COLOR: RGBA = { r: 64, g: 64, b: 64, a: 1 };
const CHART_MUTED_COLOR: RGBA = { r: 112, g: 112, b: 112, a: 1 };
const CHART_GRID_COLOR: RGBA = { r: 217, g: 217, b: 217, a: 1 };
const CHART_AXIS_COLOR: RGBA = { r: 160, g: 160, b: 160, a: 1 };
const CHART_LIGHT_TEXT: RGBA = { r: 255, g: 255, b: 255, a: 1 };

interface ChartRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ChartLegendEntry {
  label: string;
  color: RGBA;
}

interface ChartLegendLayout {
  x: number;
  y: number;
  width: number;
  height: number;
  orientation: "vertical" | "horizontal";
}

interface ChartScale {
  min: number;
  max: number;
  step: number;
  ticks: number[];
}

interface ChartSeriesPlot {
  low: Array<number | null>;
  high: Array<number | null>;
}

function chartPaletteColor(chart: SceneChart, index: number, alpha = 1): RGBA {
  const palette =
    chart.palette && chart.palette.length > 0
      ? chart.palette
      : DEFAULT_CHART_PALETTE;
  const len = palette.length;
  const idx = len > 0 ? ((index % len) + len) % len : 0;
  const base = palette[idx] ?? DEFAULT_CHART_PALETTE[0]!;
  return alpha === 1 ? base : { ...base, a: base.a * alpha };
}

function chartSeriesColor(chart: SceneChart, index: number, alpha = 1): RGBA {
  const base =
    chart.series[index]?.color ?? chartPaletteColor(chart, index);
  return alpha === 1 ? base : { ...base, a: base.a * alpha };
}

function chartFont(size: number, bold = false): string {
  return buildCanvasFont({
    fontSize: Math.max(1, size),
    fontFamily: "Arial, sans-serif",
    bold,
    italic: false,
  });
}

function formatChartNumber(value: number): string {
  if (!Number.isFinite(value)) return "";
  const rounded = Math.round(value * 100) / 100;
  if (rounded === 0) return "0";
  if (Number.isInteger(rounded)) return String(rounded);
  return rounded.toFixed(2).replace(/\.?0+$/, "");
}

function formatChartPercent(value: number): string {
  return `${formatChartNumber(value * 100)}%`;
}

function normalizeTick(value: number, step: number): number {
  const rounded = Math.round(value / step) * step;
  const abs = Math.abs(rounded);
  if (abs < step * 1e-9) return 0;
  if (abs >= 1e6) return Math.round(rounded);
  return Number(rounded.toPrecision(12));
}

function computeChartScale(dataMin: number, dataMax: number): ChartScale {
  let min = Number.isFinite(dataMin) ? Math.min(0, dataMin) : 0;
  let max = Number.isFinite(dataMax) ? Math.max(0, dataMax) : 0;
  if (min === max) max = min === 0 ? 1 : max + 1;
  const span = max - min;
  const rough = span / 4;
  const magnitude = Math.pow(
    10,
    Math.floor(Math.log10(Math.max(rough, 1e-12))),
  );
  const residual = rough / magnitude;
  let factor: number;
  if (residual <= 1) factor = 1;
  else if (residual <= 2) factor = 2;
  else if (residual <= 2.5) factor = 2.5;
  else if (residual <= 5) factor = 5;
  else factor = 10;
  let step = factor * magnitude;
  if (!(step > 0) || !Number.isFinite(step)) step = 1;
  let niceMin = Math.floor(min / step) * step;
  let niceMax = Math.ceil(max / step) * step;
  if (niceMax === niceMin) niceMax = niceMin + step;
  let count = Math.round((niceMax - niceMin) / step);
  while (count > 12) {
    step *= 2;
    niceMin = Math.floor(min / step) * step;
    niceMax = Math.ceil(max / step) * step;
    count = Math.round((niceMax - niceMin) / step);
  }
  const ticks: number[] = [];
  for (let i = 0; i <= count; i++) {
    ticks.push(normalizeTick(niceMin + i * step, step));
  }
  return { min: niceMin, max: niceMax, step, ticks };
}

function chartLegendEntries(chart: SceneChart): ChartLegendEntry[] {
  if (chart.type === "pie" || chart.type === "doughnut") {
    const series = chart.series[0];
    if (!series) return [];
    const cats = series.categories ?? chart.categories;
    const count = Math.max(
      cats.length,
      series.values.length,
      chart.categories.length,
    );
    const entries: ChartLegendEntry[] = [];
    for (let i = 0; i < count; i++) {
      const label = cats[i] ?? chart.categories[i] ?? String(i + 1);
      entries.push({ label, color: chartPaletteColor(chart, i) });
    }
    return entries;
  }
  const entries: ChartLegendEntry[] = [];
  for (let i = 0; i < chart.series.length; i++) {
    const series = chart.series[i];
    entries.push({
      label: series?.name || `Series ${i + 1}`,
      color: chartSeriesColor(chart, i),
    });
  }
  return entries;
}

function drawChartLegend(
  ctx: Ctx2D,
  entries: readonly ChartLegendEntry[],
  rect: ChartLegendLayout,
  fontSize: number,
): void {
  if (entries.length === 0 || !(rect.width > 1) || !(rect.height > 1)) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.width, rect.height);
  ctx.clip();
  const marker = Math.max(2, fontSize * 0.75);
  const inset = Math.max(1, fontSize * 0.2);
  const rowHeight = fontSize * 1.65;
  ctx.font = chartFont(fontSize);
  if (rect.orientation === "vertical") {
    const x = rect.x + inset;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const centerY = rect.y + rowHeight * (i + 0.5);
      if (centerY - rowHeight / 2 > rect.y + rect.height) break;
      ctx.fillStyle = colorToCss(entry.color);
      ctx.fillRect(x, centerY - marker / 2, marker, marker);
      ctx.fillStyle = colorToCss(CHART_TEXT_COLOR);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(entry.label, x + marker + fontSize * 0.45, centerY);
    }
  } else {
    const itemGap = fontSize * 1.1;
    let x = rect.x + inset;
    let row = 0;
    for (const entry of entries) {
      const itemWidth =
        marker + fontSize * 0.4 + entry.label.length * fontSize * 0.55;
      if (x > rect.x + inset && x + itemWidth > rect.x + rect.width) {
        row++;
        x = rect.x + inset;
      }
      const centerY = rect.y + rowHeight * (row + 0.5);
      if (centerY - rowHeight / 2 > rect.y + rect.height) break;
      ctx.fillStyle = colorToCss(entry.color);
      ctx.fillRect(x, centerY - marker / 2, marker, marker);
      ctx.fillStyle = colorToCss(CHART_TEXT_COLOR);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(entry.label, x + marker + fontSize * 0.4, centerY);
      x += itemWidth + itemGap;
    }
  }
  ctx.restore();
}

function chartAxisCategory(chart: SceneChart, index: number): string {
  const first = chart.series[0];
  const label = first?.categories?.[index] ?? chart.categories[index];
  return label !== undefined ? label : String(index + 1);
}

function buildChartSeriesPlots(
  chart: SceneChart,
  count: number,
): ChartSeriesPlot[] {
  const seriesCount = chart.series.length;
  const plots: ChartSeriesPlot[] = [];
  for (let s = 0; s < seriesCount; s++) {
    plots.push({
      low: new Array<number | null>(count).fill(null),
      high: new Array<number | null>(count).fill(null),
    });
  }
  const stacked =
    chart.grouping === "stacked" || chart.grouping === "percentStacked";
  const percent = chart.grouping === "percentStacked";
  if (!stacked) {
    for (let s = 0; s < seriesCount; s++) {
      const series = chart.series[s]!;
      const plot = plots[s]!;
      for (let i = 0; i < count; i++) {
        const value = series.values[i];
        if (typeof value === "number" && Number.isFinite(value)) {
          plot.low[i] = 0;
          plot.high[i] = value;
        }
      }
    }
    return plots;
  }
  for (let i = 0; i < count; i++) {
    let posTotal = 0;
    let negTotal = 0;
    for (let s = 0; s < seriesCount; s++) {
      const value = chart.series[s]!.values[i];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      if (value > 0) posTotal += value;
      else if (value < 0) negTotal += Math.abs(value);
    }
    let posAcc = 0;
    let negAcc = 0;
    for (let s = 0; s < seriesCount; s++) {
      const value = chart.series[s]!.values[i];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const plot = plots[s]!;
      if (value >= 0) {
        const scaled = percent
          ? posTotal > 0
            ? value / posTotal
            : 0
          : value;
        plot.low[i] = posAcc;
        posAcc += scaled;
        plot.high[i] = posAcc;
      } else {
        const scaled = percent
          ? negTotal > 0
            ? value / negTotal
            : 0
          : value;
        plot.low[i] = negAcc;
        negAcc += scaled;
        plot.high[i] = negAcc;
      }
    }
  }
  return plots;
}

function drawChartCartesian(
  ctx: Ctx2D,
  chart: SceneChart,
  plot: ChartRect,
  labelSize: number,
): void {
  const seriesList = chart.series;
  const seriesCount = seriesList.length;
  let maxLen = chart.categories.length;
  for (const series of seriesList) {
    if (series.values.length > maxLen) maxLen = series.values.length;
    if (series.categories && series.categories.length > maxLen) {
      maxLen = series.categories.length;
    }
  }
  if (maxLen === 0 || seriesCount === 0) return;
  const count = maxLen;
  const plots = buildChartSeriesPlots(chart, count);

  let dataMin = 0;
  let dataMax = 0;
  for (const plotData of plots) {
    for (let i = 0; i < count; i++) {
      const lo = plotData.low[i];
      const hi = plotData.high[i];
      if (typeof lo === "number" && Number.isFinite(lo)) {
        if (lo < dataMin) dataMin = lo;
        if (lo > dataMax) dataMax = lo;
      }
      if (typeof hi === "number" && Number.isFinite(hi)) {
        if (hi < dataMin) dataMin = hi;
        if (hi > dataMax) dataMax = hi;
      }
    }
  }
  if (chart.grouping === "percentStacked") {
    if (dataMax < 1 && dataMin >= 0) dataMax = 1;
    if (dataMin > -1 && dataMax <= 0) dataMin = -1;
  }
  const scale = computeChartScale(dataMin, dataMax);
  const percentAxis = chart.grouping === "percentStacked";
  const tickLabels = scale.ticks.map((tick) =>
    percentAxis ? formatChartPercent(tick) : formatChartNumber(tick),
  );
  let maxTickChars = 1;
  for (const label of tickLabels) {
    if (label.length > maxTickChars) maxTickChars = label.length;
  }
  let maxCatChars = 1;
  for (let i = 0; i < count; i++) {
    const label = chartAxisCategory(chart, i);
    if (label.length > maxCatChars) maxCatChars = label.length;
  }

  const horizontal = chart.type === "bar";
  let gutterLeft: number;
  let gutterRight = labelSize * 0.4;
  let gutterTop = labelSize * 0.4;
  let gutterBottom = labelSize * 1.5;
  if (horizontal) {
    gutterLeft = Math.min(
      plot.width * 0.35,
      Math.max(
        labelSize * 1.5,
        maxCatChars * labelSize * 0.55 + labelSize * 0.8,
      ),
    );
  } else {
    gutterLeft = Math.min(
      plot.width * 0.3,
      Math.max(
        labelSize * 1.5,
        maxTickChars * labelSize * 0.58 + labelSize * 0.9,
      ),
    );
  }
  const inner: ChartRect = {
    x: plot.x + gutterLeft,
    y: plot.y + gutterTop,
    width: plot.width - gutterLeft - gutterRight,
    height: plot.height - gutterTop - gutterBottom,
  };
  if (!(inner.width > 1) || !(inner.height > 1)) return;

  const valueSpan = scale.max - scale.min;
  const valueToY = (value: number): number => {
    const t = (value - scale.min) / valueSpan;
    return inner.y + inner.height * (1 - clamp(t, 0, 1));
  };
  const valueToX = (value: number): number => {
    const t = (value - scale.min) / valueSpan;
    return inner.x + inner.width * clamp(t, 0, 1);
  };

  // Gridlines and value axis tick labels.
  ctx.setLineDash([]);
  ctx.lineWidth = 1;
  ctx.lineJoin = "miter";
  ctx.lineCap = "butt";
  ctx.font = chartFont(labelSize);
  for (let t = 0; t < scale.ticks.length; t++) {
    const tick = scale.ticks[t]!;
    const label = tickLabels[t] ?? "";
    ctx.strokeStyle = colorToCss(CHART_GRID_COLOR);
    ctx.beginPath();
    if (horizontal) {
      const x = valueToX(tick);
      ctx.moveTo(x, inner.y);
      ctx.lineTo(x, inner.y + inner.height);
      ctx.stroke();
      ctx.fillStyle = colorToCss(CHART_MUTED_COLOR);
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(label, x, inner.y + inner.height + labelSize * 0.35);
    } else {
      const y = valueToY(tick);
      ctx.moveTo(inner.x, y);
      ctx.lineTo(inner.x + inner.width, y);
      ctx.stroke();
      ctx.fillStyle = colorToCss(CHART_MUTED_COLOR);
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(label, inner.x - labelSize * 0.4, y);
    }
  }
  // Axis baselines.
  ctx.strokeStyle = colorToCss(CHART_AXIS_COLOR);
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (horizontal) {
    const x0 = valueToX(0);
    ctx.moveTo(x0, inner.y);
    ctx.lineTo(x0, inner.y + inner.height);
    ctx.moveTo(inner.x, inner.y + inner.height);
    ctx.lineTo(inner.x + inner.width, inner.y + inner.height);
  } else {
    const y0 = valueToY(0);
    ctx.moveTo(inner.x, y0);
    ctx.lineTo(inner.x + inner.width, y0);
    ctx.moveTo(inner.x, inner.y);
    ctx.lineTo(inner.x, inner.y + inner.height);
  }
  ctx.stroke();

  // Category labels.
  ctx.font = chartFont(labelSize);
  ctx.fillStyle = colorToCss(CHART_MUTED_COLOR);
  if (horizontal) {
    const band = inner.height / count;
    const step = band > 0 ? Math.max(1, Math.ceil((labelSize * 1.15) / band)) : 1;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let i = 0; i < count; i += step) {
      const label = chartAxisCategory(chart, i);
      if (label === "") continue;
      const y = inner.y + band * (i + 0.5);
      ctx.fillText(label, inner.x - labelSize * 0.4, y);
    }
  } else {
    const band = inner.width / count;
    const estWidth = maxCatChars * labelSize * 0.55 + labelSize * 0.5;
    const maxLabels = Math.max(
      1,
      Math.floor(inner.width / Math.max(estWidth, 1)),
    );
    const step = Math.max(1, Math.ceil(count / maxLabels));
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let i = 0; i < count; i += step) {
      const label = chartAxisCategory(chart, i);
      if (label === "") continue;
      const x = inner.x + band * (i + 0.5);
      ctx.fillText(label, x, inner.y + inner.height + labelSize * 0.35);
    }
  }

  const showValueLabels =
    chart.dataLabels?.showValue === true && labelSize >= 4;

  if (chart.type === "bar" || chart.type === "column") {
    const stackedBars =
      chart.grouping === "stacked" || chart.grouping === "percentStacked";
    if (chart.type === "bar") {
      const band = inner.height / count;
      for (let i = 0; i < count; i++) {
        const groupStart = inner.y + band * i;
        if (stackedBars) {
          const barHeight = Math.max(1, band * 0.66);
          const y = groupStart + (band - barHeight) / 2;
          for (let s = 0; s < seriesCount; s++) {
            const plotData = plots[s]!;
            const lo = plotData.low[i];
            const hi = plotData.high[i];
            if (typeof lo !== "number" || typeof hi !== "number") continue;
            const x0 = valueToX(lo);
            const x1 = valueToX(hi);
            const leftX = Math.min(x0, x1);
            const width = Math.abs(x1 - x0);
            if (width > 0) {
              ctx.fillStyle = colorToCss(chartSeriesColor(chart, s));
              ctx.fillRect(leftX, y, width, barHeight);
            }
            if (showValueLabels) {
              const raw = chart.series[s]!.values[i];
              if (typeof raw === "number" && Number.isFinite(raw)) {
                const text = percentAxis
                  ? formatChartPercent(Math.abs(hi - lo))
                  : formatChartNumber(raw);
                ctx.font = chartFont(Math.max(3, labelSize * 0.9));
                ctx.fillStyle = colorToCss(CHART_MUTED_COLOR);
                ctx.textAlign = raw >= 0 ? "left" : "right";
                ctx.textBaseline = "middle";
                ctx.fillText(
                  text,
                  raw >= 0 ? Math.max(x0, x1) + labelSize * 0.25 : leftX - labelSize * 0.25,
                  y + barHeight / 2,
                );
              }
            }
          }
        } else {
          const groupHeight = band * 0.74;
          const slot = groupHeight / seriesCount;
          const barHeight = Math.max(1, slot * 0.86);
          const groupTop = groupStart + (band - groupHeight) / 2;
          for (let s = 0; s < seriesCount; s++) {
            const plotData = plots[s]!;
            const lo = plotData.low[i];
            const hi = plotData.high[i];
            if (typeof lo !== "number" || typeof hi !== "number") continue;
            const y = groupTop + slot * s + (slot - barHeight) / 2;
            const x0 = valueToX(lo);
            const x1 = valueToX(hi);
            const leftX = Math.min(x0, x1);
            const width = Math.abs(x1 - x0);
            if (width > 0) {
              ctx.fillStyle = colorToCss(chartSeriesColor(chart, s));
              ctx.fillRect(leftX, y, width, barHeight);
            }
            if (showValueLabels) {
              const raw = chart.series[s]!.values[i];
              if (typeof raw === "number" && Number.isFinite(raw)) {
                ctx.font = chartFont(Math.max(3, labelSize * 0.9));
                ctx.fillStyle = colorToCss(CHART_MUTED_COLOR);
                ctx.textAlign = raw >= 0 ? "left" : "right";
                ctx.textBaseline = "middle";
                ctx.fillText(
                  formatChartNumber(raw),
                  raw >= 0 ? Math.max(x0, x1) + labelSize * 0.25 : leftX - labelSize * 0.25,
                  y + barHeight / 2,
                );
              }
            }
          }
        }
      }
    } else {
      const band = inner.width / count;
      for (let i = 0; i < count; i++) {
        const groupStart = inner.x + band * i;
        if (stackedBars) {
          const barWidth = Math.max(1, band * 0.66);
          const x = groupStart + (band - barWidth) / 2;
          for (let s = 0; s < seriesCount; s++) {
            const plotData = plots[s]!;
            const lo = plotData.low[i];
            const hi = plotData.high[i];
            if (typeof lo !== "number" || typeof hi !== "number") continue;
            const y0 = valueToY(lo);
            const y1 = valueToY(hi);
            const topY = Math.min(y0, y1);
            const height = Math.abs(y1 - y0);
            if (height > 0) {
              ctx.fillStyle = colorToCss(chartSeriesColor(chart, s));
              ctx.fillRect(x, topY, barWidth, height);
            }
            if (showValueLabels) {
              const raw = chart.series[s]!.values[i];
              if (typeof raw === "number" && Number.isFinite(raw)) {
                const text = percentAxis
                  ? formatChartPercent(Math.abs(hi - lo))
                  : formatChartNumber(raw);
                ctx.font = chartFont(Math.max(3, labelSize * 0.9));
                ctx.fillStyle = colorToCss(CHART_MUTED_COLOR);
                ctx.textAlign = "center";
                ctx.textBaseline = raw >= 0 ? "bottom" : "top";
                ctx.fillText(
                  text,
                  x + barWidth / 2,
                  raw >= 0 ? topY - labelSize * 0.25 : topY + height + labelSize * 0.25,
                );
              }
            }
          }
        } else {
          const groupWidth = band * 0.74;
          const slot = groupWidth / seriesCount;
          const barWidth = Math.max(1, slot * 0.86);
          const groupLeft = groupStart + (band - groupWidth) / 2;
          for (let s = 0; s < seriesCount; s++) {
            const plotData = plots[s]!;
            const lo = plotData.low[i];
            const hi = plotData.high[i];
            if (typeof lo !== "number" || typeof hi !== "number") continue;
            const x = groupLeft + slot * s + (slot - barWidth) / 2;
            const y0 = valueToY(lo);
            const y1 = valueToY(hi);
            const topY = Math.min(y0, y1);
            const height = Math.abs(y1 - y0);
            if (height > 0) {
              ctx.fillStyle = colorToCss(chartSeriesColor(chart, s));
              ctx.fillRect(x, topY, barWidth, height);
            }
            if (showValueLabels) {
              const raw = chart.series[s]!.values[i];
              if (typeof raw === "number" && Number.isFinite(raw)) {
                ctx.font = chartFont(Math.max(3, labelSize * 0.9));
                ctx.fillStyle = colorToCss(CHART_MUTED_COLOR);
                ctx.textAlign = "center";
                ctx.textBaseline = raw >= 0 ? "bottom" : "top";
                ctx.fillText(
                  formatChartNumber(raw),
                  x + barWidth / 2,
                  raw >= 0 ? topY - labelSize * 0.25 : topY + height + labelSize * 0.25,
                );
              }
            }
          }
        }
      }
    }
    return;
  }

  if (
    chart.type === "line" ||
    chart.type === "area" ||
    chart.type === "scatter"
  ) {
    const band = inner.width / count;
    const xAt = (index: number): number => inner.x + band * (index + 0.5);
    const lineWidth = clamp(
      Math.min(inner.width, inner.height) * 0.015,
      1,
      3,
    );
    const markerRadius = clamp(
      Math.min(inner.width, inner.height) * 0.012,
      1.5,
      4,
    );
    interface ChartPoint {
      x: number;
      y: number;
      index: number;
    }
    for (let s = 0; s < seriesCount; s++) {
      const plotData = plots[s]!;
      const color = chartSeriesColor(chart, s);
      const segments: ChartPoint[][] = [];
      let current: ChartPoint[] = [];
      for (let i = 0; i < count; i++) {
        const hi = plotData.high[i];
        if (typeof hi !== "number") {
          if (current.length > 0) {
            segments.push(current);
            current = [];
          }
          continue;
        }
        current.push({ x: xAt(i), y: valueToY(hi), index: i });
      }
      if (current.length > 0) segments.push(current);

      if (chart.type === "area") {
        for (const segment of segments) {
          if (segment.length < 2) continue;
          ctx.beginPath();
          const first = segment[0]!;
          ctx.moveTo(first.x, valueToY(plotData.low[first.index] ?? 0));
          for (const point of segment) ctx.lineTo(point.x, point.y);
          for (let k = segment.length - 1; k >= 0; k--) {
            const point = segment[k]!;
            ctx.lineTo(
              point.x,
              valueToY(plotData.low[point.index] ?? 0),
            );
          }
          ctx.closePath();
          ctx.fillStyle = colorToCss({
            ...color,
            a: color.a * 0.72,
          });
          ctx.fill();
        }
      }

      if (chart.type === "line" || chart.type === "area") {
        ctx.strokeStyle = colorToCss(color);
        ctx.lineWidth = lineWidth;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.setLineDash([]);
        for (const segment of segments) {
          if (segment.length < 2) continue;
          ctx.beginPath();
          for (let k = 0; k < segment.length; k++) {
            const point = segment[k]!;
            if (k === 0) ctx.moveTo(point.x, point.y);
            else ctx.lineTo(point.x, point.y);
          }
          ctx.stroke();
        }
      }

      if (chart.type === "scatter") {
        ctx.fillStyle = colorToCss(color);
        for (const segment of segments) {
          for (const point of segment) {
            ctx.beginPath();
            ctx.arc(point.x, point.y, markerRadius, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else if (chart.type === "line") {
        ctx.fillStyle = colorToCss(color);
        for (const segment of segments) {
          if (segment.length !== 1) continue;
          const point = segment[0]!;
          ctx.beginPath();
          ctx.arc(point.x, point.y, markerRadius, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (showValueLabels) {
        ctx.font = chartFont(Math.max(3, labelSize * 0.9));
        ctx.fillStyle = colorToCss(CHART_MUTED_COLOR);
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        for (const segment of segments) {
          for (const point of segment) {
            const raw = chart.series[s]!.values[point.index];
            if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
            const text = percentAxis
              ? formatChartPercent(
                  Math.abs(
                    (plotData.high[point.index] ?? 0) -
                      (plotData.low[point.index] ?? 0),
                  ),
                )
              : formatChartNumber(raw);
            ctx.fillText(text, point.x, point.y - markerRadius - 1);
          }
        }
      }
    }
  }
}

function drawChartPie(
  ctx: Ctx2D,
  chart: SceneChart,
  plot: ChartRect,
  labelSize: number,
): void {
  const series = chart.series[0];
  if (!series) return;
  interface ChartSlice {
    value: number;
    color: RGBA;
  }
  const slices: ChartSlice[] = [];
  let total = 0;
  for (let i = 0; i < series.values.length; i++) {
    const value = series.values[i];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      continue;
    }
    total += value;
    slices.push({ value, color: chartPaletteColor(chart, i) });
  }
  if (!(total > 0) || slices.length === 0) return;
  const cx = plot.x + plot.width / 2;
  const cy = plot.y + plot.height / 2;
  const radius = Math.min(plot.width, plot.height) * 0.45;
  if (!(radius > 1)) return;
  const isDoughnut = chart.type === "doughnut";
  const hole = isDoughnut ? clamp(chart.holeSize ?? 0.5, 0.05, 0.9) : 0;
  const innerRadius = radius * hole;
  const startOffset =
    -Math.PI / 2 + ((chart.firstSliceAngle ?? 0) * Math.PI) / 180;
  let angle = startOffset;
  const labels = chart.dataLabels;
  const showLabels =
    (labels?.showValue === true || labels?.showPercent === true) &&
    labelSize >= 4;
  for (let s = 0; s < slices.length; s++) {
    const slice = slices[s]!;
    const fraction = slice.value / total;
    const sweep = fraction * Math.PI * 2;
    const endAngle = angle + sweep;
    const full = sweep >= Math.PI * 2 - 1e-6;
    ctx.fillStyle = colorToCss(slice.color);
    ctx.beginPath();
    if (isDoughnut) {
      if (full) {
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.arc(cx, cy, innerRadius, Math.PI * 2, 0, true);
      } else {
        ctx.arc(cx, cy, radius, angle, endAngle);
        ctx.arc(cx, cy, innerRadius, endAngle, angle, true);
      }
      ctx.closePath();
      ctx.fill();
    } else if (full) {
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, radius, angle, endAngle);
      ctx.closePath();
      ctx.fill();
    }
    if (showLabels && sweep >= 0.08) {
      const mid = angle + sweep / 2;
      const labelRadius =
        innerRadius > 0 ? (innerRadius + radius) / 2 : radius * 0.65;
      const x = cx + Math.cos(mid) * labelRadius;
      const y = cy + Math.sin(mid) * labelRadius;
      const text =
        labels?.showPercent === true
          ? formatChartPercent(fraction)
          : formatChartNumber(slice.value);
      const luminance =
        0.299 * slice.color.r + 0.587 * slice.color.g + 0.114 * slice.color.b;
      ctx.font = chartFont(Math.max(3, labelSize * 0.95));
      ctx.fillStyle = colorToCss(
        luminance > 150 ? CHART_TEXT_COLOR : CHART_LIGHT_TEXT,
      );
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, x, y);
    }
    angle = endAngle;
  }
}

function drawChart(ctx: Ctx2D, node: SceneChartNode): void {
  const chart = node.chart;
  const width = finiteOr(node.transform.width, 0);
  const height = finiteOr(node.transform.height, 0);
  if (!(width > 2) || !(height > 2)) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  const pad = clamp(Math.min(width, height) * 0.04, 2, 12);
  const titleSize = clamp(Math.min(height * 0.08, width * 0.045), 4, 18);
  const labelSize = clamp(Math.min(height * 0.05, width * 0.03), 3, 12);
  let left = pad;
  let top = pad;
  let right = width - pad;
  let bottom = height - pad;

  const title = chart.title?.trim() ?? "";
  if (title !== "") {
    const titleBand = titleSize * 1.7;
    if (bottom - top > titleBand) {
      ctx.font = chartFont(titleSize, true);
      ctx.fillStyle = colorToCss(CHART_TEXT_COLOR);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(title, (left + right) / 2, top + titleBand / 2);
      top += titleBand;
    }
  }
  if (!(right - left > 4) || !(bottom - top > 4)) {
    ctx.restore();
    return;
  }

  const entries = chart.legend ? chartLegendEntries(chart) : [];
  let legendLayout: ChartLegendLayout | undefined;
  if (chart.legend && entries.length > 0) {
    const position = chart.legend.position;
    if (position === "left" || position === "right") {
      let maxLabel = 1;
      for (const entry of entries) {
        if (entry.label.length > maxLabel) maxLabel = entry.label.length;
      }
      const ideal = Math.min(
        width * 0.35,
        maxLabel * labelSize * 0.55 + labelSize * 2.4 + 4,
      );
      const legendWidth = Math.min(ideal, (right - left) * 0.45);
      if (legendWidth > labelSize * 1.4) {
        if (position === "right") {
          legendLayout = {
            x: right - legendWidth,
            y: top,
            width: legendWidth,
            height: bottom - top,
            orientation: "vertical",
          };
          right -= legendWidth;
        } else {
          legendLayout = {
            x: left,
            y: top,
            width: legendWidth,
            height: bottom - top,
            orientation: "vertical",
          };
          left += legendWidth;
        }
      }
    } else {
      const available = Math.max(0, right - left);
      const marker = Math.max(2, labelSize * 0.75);
      const rowHeight = labelSize * 1.65;
      let rows = 1;
      let xCursor = 0;
      for (const entry of entries) {
        const itemWidth =
          marker + labelSize * 0.4 + entry.label.length * labelSize * 0.55;
        if (xCursor > 0 && xCursor + itemWidth > available) {
          rows++;
          xCursor = 0;
        }
        xCursor += itemWidth + labelSize * 1.1;
      }
      const maxAllowed = Math.max(rowHeight, (bottom - top) * 0.3);
      let legendHeight = Math.min(rows * rowHeight, maxAllowed);
      if (rows * rowHeight > legendHeight) {
        rows = Math.max(1, Math.floor(legendHeight / rowHeight));
        legendHeight = rows * rowHeight;
      }
      if (position === "bottom") {
        legendLayout = {
          x: left,
          y: bottom - legendHeight,
          width: available,
          height: legendHeight,
          orientation: "horizontal",
        };
        bottom -= legendHeight;
      } else {
        legendLayout = {
          x: left,
          y: top,
          width: available,
          height: legendHeight,
          orientation: "horizontal",
        };
        top += legendHeight;
      }
    }
  }

  const plot: ChartRect = {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
  if (plot.width > 2 && plot.height > 2) {
    if (chart.type === "pie" || chart.type === "doughnut") {
      drawChartPie(ctx, chart, plot, labelSize);
    } else {
      drawChartCartesian(ctx, chart, plot, labelSize);
    }
  }
  if (legendLayout) {
    drawChartLegend(ctx, entries, legendLayout, labelSize);
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Node rendering
// ---------------------------------------------------------------------------

function drawShape(
  ctx: Ctx2D,
  node: SceneShapeNode,
  options: RenderSlideOptions,
  stats: RenderStats,
  seen: Set<string>,
): void {
  const w = node.transform.width;
  const h = node.transform.height;
  const imageFill = node.imageFill;
  if (imageFill) {
    const image = options.images?.get(imageFill.part);
    if (!image || !validImage(image)) {
      recordMissing(stats, seen, imageFill.part);
    } else {
      ctx.save();
      traceGeometry(ctx, node.geometry, w, h, node.adjustments);
      ctx.clip();
      const imageOpacity =
        imageFill.opacity !== undefined
          ? clamp(finiteOr(imageFill.opacity, 1), 0, 1)
          : 1;
      if (imageOpacity < 1) {
        const base =
          typeof ctx.globalAlpha === "number" &&
          Number.isFinite(ctx.globalAlpha)
            ? ctx.globalAlpha
            : 1;
        ctx.globalAlpha = clamp(base * imageOpacity, 0, 1);
      }
      drawSceneImage(ctx, image, imageFill.crop, 0, 0, w, h);
      ctx.restore();
      stats.images++;
    }
  }
  traceGeometry(ctx, node.geometry, w, h, node.adjustments);
  if (node.fill.type !== "none" && applyFill(ctx, node.fill, 0, 0, w, h)) {
    ctx.fill();
  }
  const stroke = node.stroke;
  if (stroke && applyStroke(ctx, stroke, 0, 0, w, h)) {
    ctx.stroke();
    drawLineEnds(ctx, stroke, node.geometry, w, h, node.adjustments, false);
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
  drawLineEnds(ctx, stroke, node.geometry, w, h, undefined, true);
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
      drawShape(ctx, node, options, stats, seen);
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
    case "chart":
      drawChart(ctx, node);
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
