/**
 * Deterministic, pure animation timeline sampler.
 *
 * Evaluates a SlideTimeline at an explicit timeMs and returns an effective
 * SlideScene for rendering. The input scene (and its nested nodes/paints) is
 * never mutated; the returned scene is a deep clone with animation state
 * applied. Unknown kinds/attrs/effects/formulas never throw: they are ignored
 * or fall back to a documented approximation, with a deduplicated
 * "sampler: ..." warning on the returned scene.warnings.
 *
 * Semantics and documented approximations:
 * - startMs is authoritative and already includes delayMs (the frozen
 *   AnimationTrack contract says the parser folds delayMs into startMs), so
 *   delayMs is treated as diagnostics and not added again.
 * - repeatCount counts total iterations (1 = play once). "indefinite" is
 *   capped at options.maxRepeats (default 8) iterations. repeatDurMs caps the
 *   total active duration. autoReverse doubles each iteration (forward then
 *   backward); repeatCount counts full forward+backward cycles.
 * - fill: hold/freeze keep the final active state after the active window;
 *   remove reverts to the static base after the window. Missing/unknown fill
 *   defaults to hold so enter effects stay visible. Before startMs every
 *   track is inactive (base state).
 * - accel/decel warp the normalized local time of each iteration with the
 *   piecewise-linear-velocity ease curve in easing.ts. Keyframes/motion path
 *   are then looked up at the warped local time. autoReverse replays the warped
 *   timeline backwards.
 * - Tracks are filtered by stepIndex <= maxStep (when maxStep is given) and
 *   composed in ascending startMs order (stable for ties), later tracks
 *   overriding earlier ones for the properties they touch. Active later
 *   tracks override earlier tracks; inactive ones leave prior state intact.
 * - Motion path dx/dy are slide fractions added to the node's base top-left
 *   (dx * scene.width, dy * scene.height). Nested nodes receive the offset in
 *   their own local coordinates (no coordinate conversion).
 * - Scale multiplies the node's base width/height and keeps the current
 *   center fixed. Rotate adds degrees to the node's base rotation.
 * - slide enters/exits with opacity plus a translation of 1/4 of the slide
 *   width/height (SLIDE_OFFSET_FRACTION) along the direction (default left).
 * - wipe is approximated as an opacity ramp plus an edge-anchored scale along
 *   the wipe direction; without a recognized direction it degrades to fade.
 *   Other effects/filters (wheel, blinds, ...) degrade to fade.
 * - Text builds are applied to the whole node (approximation) with one
 *   warning; paragraph/word/letter text is never modified.
 * - Color interpolation is linear per channel in sRGB (no gamma), channels
 *   continuous. Keyframe formulas use the small safe evaluator in easing.ts.
 */

import { parseHexColor } from "../scene/color.ts";
import type { Paint, RGBA, SceneNode, SlideScene } from "../scene/types.ts";
import {
  applyEasing,
  clamp01,
  evaluateAnimationFormula,
  type FormulaContext,
} from "./easing.ts";
import type {
  AnimationKeyframe,
  AnimationTrack,
  AnimationValue,
  MotionPathPoint,
} from "./types.ts";

export interface SampleSlideOptions {
  /** limit tracks to steps <= maxStep (e.g. -1 = only automatic, 0 = first click step; default unlimited) */
  maxStep?: number;
  /** cap for indefinite repeats, default 8 */
  maxRepeats?: number;
  /** attach sampler warnings to the returned scene.warnings, default true */
  includeWarnings?: boolean;
}

/** Default cap for "indefinite" repeat counts during sampling. */
export const DEFAULT_MAX_REPEATS = 8;

/** Slide-fraction offset used by the slide approximation. */
const SLIDE_OFFSET_FRACTION = 0.25;

type Warn = (message: string) => void;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneData<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneData(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    out[key] = cloneData((value as Record<string, unknown>)[key]);
  }
  return out as T;
}

function cleanZero(value: number): number {
  return value === 0 ? 0 : value;
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clampRange(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function isPresent(value: unknown): value is AnimationValue {
  return value !== undefined && value !== null;
}

function trackIdOf(track: AnimationTrack): string {
  return typeof track.id === "string" && track.id ? track.id : "(unnamed)";
}

function trackStart(track: AnimationTrack): number {
  return finiteNumber(track.startMs, 0);
}

function trackStep(track: AnimationTrack): number {
  return finiteNumber(track.stepIndex, -1);
}

function trackDuration(track: AnimationTrack): number {
  const d = finiteNumber(track.durationMs, 0);
  return d > 0 ? d : 0;
}

function findNodeById(nodes: readonly SceneNode[], id: string): SceneNode | undefined {
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    if (node.id === id) return node;
    if (node.kind === "group" && Array.isArray(node.children)) {
      const found = findNodeById(node.children, id);
      if (found) return found;
    }
  }
  return undefined;
}

function mapNodes(nodes: readonly SceneNode[]): Map<string, SceneNode> {
  const map = new Map<string, SceneNode>();
  const visit = (list: readonly SceneNode[]): void => {
    for (const node of list) {
      if (!node || typeof node !== "object") continue;
      if (typeof node.id === "string" && !map.has(node.id)) map.set(node.id, node);
      if (node.kind === "group" && Array.isArray(node.children)) visit(node.children);
    }
  };
  visit(nodes);
  return map;
}

// ---------------------------------------------------------------------------
// Track timing
// ---------------------------------------------------------------------------

interface TrackTiming {
  /** True when the track contributes a value at the requested time. */
  active: boolean;
  /** True when the active window has ended and fill holds the final state. */
  afterEnd: boolean;
  /** Eased normalized progress in [0,1] for the current iteration/phase. */
  progress: number;
  /** Track-local lookup time (ms) after the accel/decel warp. Infinity = final. */
  lookupMs: number;
  /** Effective iteration duration in ms (0 for instant tracks). */
  durationMs: number;
}

function isRemoveFill(track: AnimationTrack): boolean {
  if (typeof track.fill !== "string") return false;
  const f = track.fill.trim().toLowerCase();
  return f === "remove" || f === "removeafter" || f === "removeall";
}

function repeatCycles(repeatCount: unknown, maxRepeats: number): number {
  if (repeatCount === "indefinite") return maxRepeats;
  if (typeof repeatCount === "number") {
    if (repeatCount === Number.POSITIVE_INFINITY) return maxRepeats;
    if (Number.isFinite(repeatCount) && repeatCount > 0) return repeatCount;
  }
  return 1;
}

/** Active duration of a track (excluding startMs), after repeats/repeatDur. */
function trackActiveDuration(track: AnimationTrack, maxRepeats: number): number {
  const duration = trackDuration(track);
  if (duration <= 0) return 0;
  const cycleDur = track.autoReverse === true ? duration * 2 : duration;
  const cycles = repeatCycles(track.repeatCount, maxRepeats);
  let active = cycles * cycleDur;
  const repeatDur = track.repeatDurMs;
  if (typeof repeatDur === "number" && Number.isFinite(repeatDur) && repeatDur > 0) {
    active = Math.min(active, repeatDur);
  }
  return Number.isFinite(active) && active > 0 ? active : 0;
}

/**
 * Maps a local active time (ms) to the raw forward fraction f in [0,1].
 * For autoReverse, the second half of each cycle maps 1 -> 0.
 */
function forwardFraction(
  localMs: number,
  durationMs: number,
  autoReverse: boolean,
  atEnd: boolean,
): number {
  if (durationMs <= 0) return 1;
  const cycleDur = autoReverse ? durationMs * 2 : durationMs;
  if (!(localMs > 0)) return 0;
  const rem = localMs % cycleDur;
  const EPS = 1e-9;
  if (!autoReverse) {
    if (atEnd && (rem < EPS || cycleDur - rem < EPS)) return 1;
    return clamp01(rem / durationMs);
  }
  if (atEnd && (rem < EPS || cycleDur - rem < EPS)) return 0;
  if (rem <= durationMs) return clamp01(rem / durationMs);
  return clamp01(1 - (rem - durationMs) / durationMs);
}

function evaluateTrackTiming(
  track: AnimationTrack,
  timeMs: number,
  maxRepeats: number,
): TrackTiming {
  const inactive: TrackTiming = {
    active: false,
    afterEnd: false,
    progress: 0,
    lookupMs: 0,
    durationMs: 0,
  };
  const startMs = trackStart(track);
  const durationMs = trackDuration(track);
  const elapsed = timeMs - startMs;
  if (!(elapsed >= 0)) return inactive;
  const autoReverse = track.autoReverse === true;
  const remove = isRemoveFill(track);

  if (durationMs <= 0) {
    // Instantaneous track: final state from startMs onwards when held.
    if (remove) return inactive;
    return {
      active: true,
      afterEnd: true,
      progress: 1,
      lookupMs: Number.POSITIVE_INFINITY,
      durationMs: 0,
    };
  }

  const activeDur = trackActiveDuration(track, maxRepeats);
  if (!(activeDur > 0)) return inactive;
  const afterEnd = elapsed >= activeDur;
  if (afterEnd && remove) return inactive;
  const localMs = afterEnd ? activeDur : elapsed;
  const rawFraction = forwardFraction(localMs, durationMs, autoReverse, afterEnd);
  const progress = applyEasing(rawFraction, track.accel, track.decel);
  return {
    active: true,
    afterEnd,
    progress,
    lookupMs: progress * durationMs,
    durationMs,
  };
}

// ---------------------------------------------------------------------------
// Value parsing / interpolation
// ---------------------------------------------------------------------------

function parseNumberLike(
  value: unknown,
  options: { percentAsFraction?: boolean } = {},
): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return undefined;
    const isPercent = s.endsWith("%");
    let core = isPercent ? s.slice(0, -1).trim() : s;
    if (!isPercent) core = core.replace(/(?:deg|°|px)$/i, "").trim();
    if (!core) return undefined;
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(core)) return undefined;
    const n = Number(core);
    if (!Number.isFinite(n)) return undefined;
    if (isPercent) return options.percentAsFraction === false ? n : n / 100;
    return n;
  }
  return undefined;
}

function parseOpacityValue(value: unknown): number | undefined {
  const n = parseNumberLike(value, { percentAsFraction: true });
  return n === undefined ? undefined : clamp01(n);
}

function parseVisibilityValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value !== 0 : undefined;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (s === "visible" || s === "true" || s === "1" || s === "show" || s === "shown" || s === "on") return true;
    if (s === "hidden" || s === "false" || s === "0" || s === "hide" || s === "off" || s === "collapse") return false;
  }
  return undefined;
}

function parseRotationValue(value: unknown): number | undefined {
  const direct = parseNumberLike(value);
  if (direct !== undefined) return direct;
  if (Array.isArray(value)) {
    return value.length > 0 ? parseRotationValue(value[0]) : undefined;
  }
  if (isObject(value)) {
    for (const key of ["deg", "degrees", "angle", "rotation", "value", "to"]) {
      if (key in value) {
        const n = parseRotationValue(value[key]);
        if (n !== undefined) return n;
      }
    }
  }
  return undefined;
}

interface Scale2D {
  sx: number;
  sy: number;
}

function parseScaleValue(value: unknown): Scale2D | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? { sx: Math.max(0, value), sy: Math.max(0, value) } : undefined;
  }
  if (typeof value === "string") {
    const n = parseNumberLike(value);
    return n === undefined ? undefined : { sx: Math.max(0, n), sy: Math.max(0, n) };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    const nums: number[] = [];
    for (const item of value) {
      const n = parseNumberLike(item);
      if (n === undefined) return undefined;
      nums.push(n);
    }
    const sx = Math.max(0, nums[0] as number);
    const sy = nums.length >= 2 ? Math.max(0, nums[1] as number) : sx;
    return { sx, sy };
  }
  if (isObject(value)) {
    const uniform = parseNumberLike(value.scale ?? value.s);
    let sx = parseNumberLike(value.sx ?? value.x ?? value.width);
    let sy = parseNumberLike(value.sy ?? value.y ?? value.height);
    if (sx === undefined && sy === undefined && uniform !== undefined) {
      return { sx: Math.max(0, uniform), sy: Math.max(0, uniform) };
    }
    if (sx === undefined) sx = sy ?? uniform;
    if (sy === undefined) sy = sx ?? uniform;
    if (sx === undefined || sy === undefined) return undefined;
    return { sx: Math.max(0, sx), sy: Math.max(0, sy) };
  }
  return undefined;
}

function parseColorValue(value: unknown): RGBA | undefined {
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return undefined;
    const hex = s.startsWith("#") ? s.slice(1) : s;
    if (/^[0-9a-fA-F]{8}$/.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: Number.parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
    const parsed = parseHexColor(s);
    if (parsed) return parsed;
    const m = /^rgba?\(([^)]+)\)$/i.exec(s);
    if (m && m[1]) {
      const parts = m[1].split(/[\s,/]+/).filter((p) => p.length > 0);
      if (parts.length < 3) return undefined;
      const r = parseNumberLike(parts[0]);
      const g = parseNumberLike(parts[1]);
      const b = parseNumberLike(parts[2]);
      if (r === undefined || g === undefined || b === undefined) return undefined;
      let a = 1;
      if (parts.length >= 4) {
        const aText = parts[3] as string;
        const pa = parseNumberLike(aText, { percentAsFraction: true });
        if (pa === undefined) return undefined;
        a = clamp01(pa);
      }
      return { r, g, b, a };
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    if (value.length < 3) return undefined;
    const nums: number[] = [];
    for (let i = 0; i < Math.min(value.length, 4); i++) {
      const n = parseNumberLike(value[i]);
      if (n === undefined) return undefined;
      nums.push(n);
    }
    const r = nums[0] as number;
    const g = nums[1] as number;
    const b = nums[2] as number;
    const a = nums.length >= 4 ? clamp01(nums[3] as number) : 1;
    return { r, g, b, a };
  }
  if (isObject(value)) {
    const r = parseNumberLike(value.r ?? value.red);
    const g = parseNumberLike(value.g ?? value.green);
    const b = parseNumberLike(value.b ?? value.blue);
    if (r === undefined || g === undefined || b === undefined) return undefined;
    let a = 1;
    const rawA = value.a ?? value.alpha;
    if (rawA !== undefined) {
      const pa = parseNumberLike(rawA, { percentAsFraction: true });
      if (pa === undefined) return undefined;
      a = clamp01(pa);
    }
    return { r, g, b, a };
  }
  return undefined;
}

function lerpColor(a: RGBA, b: RGBA, t: number): RGBA {
  return {
    r: lerp(a.r, b.r, t),
    g: lerp(a.g, b.g, t),
    b: lerp(a.b, b.b, t),
    a: lerp(a.a, b.a, t),
  };
}

function finalizeColor(color: RGBA): RGBA {
  return {
    r: cleanZero(clampRange(finiteNumber(color.r, 0), 0, 255)),
    g: cleanZero(clampRange(finiteNumber(color.g, 0), 0, 255)),
    b: cleanZero(clampRange(finiteNumber(color.b, 0), 0, 255)),
    a: clamp01(finiteNumber(color.a, 1)),
  };
}

function parseScaleTuple(value: unknown): Scale2D | undefined {
  return parseScaleValue(value);
}

// ---------------------------------------------------------------------------
// Keyframe lookup
// ---------------------------------------------------------------------------

function formulaWarning(formula: string): string {
  return 'unsupported formula "' + formula + '" - using linear fallback';
}

interface Timed<T> {
  timeMs: number;
  value: T;
  formula?: string;
}

function locateSpan<T extends { timeMs: number }>(
  items: readonly T[],
  t: number,
): { a: T; b: T; alpha: number } {
  const first = items[0] as T;
  const last = items[items.length - 1] as T;
  if (items.length === 1) return { a: first, b: first, alpha: 0 };
  if (t < first.timeMs) return { a: first, b: first, alpha: 0 };
  if (t >= last.timeMs) return { a: last, b: last, alpha: 0 };
  let idx = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as T;
    if (item.timeMs <= t) idx = i;
    else break;
  }
  const a = items[idx] as T;
  const b = items[idx + 1] ?? a;
  const span = b.timeMs - a.timeMs;
  if (!(span > 0)) return { a, b: a, alpha: 0 };
  const alpha = (t - a.timeMs) / span;
  return { a, b, alpha: alpha <= 0 ? 0 : alpha >= 1 ? 1 : alpha };
}

function stepLookup<T extends { timeMs: number }>(items: readonly T[], t: number): T {
  let chosen = items[0] as T;
  for (const item of items) {
    if (item.timeMs <= t) chosen = item;
    else break;
  }
  return chosen;
}

function sortedKeyframes(raw: unknown, trackId: string, warn: Warn): AnimationKeyframe[] {
  if (!Array.isArray(raw)) return [];
  const entries: { kf: AnimationKeyframe; i: number }[] = [];
  let sawInvalid = false;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isObject(item)) continue;
    const kf = item as unknown as AnimationKeyframe;
    if (typeof kf.timeMs !== "number" || !Number.isFinite(kf.timeMs)) {
      sawInvalid = true;
      continue;
    }
    entries.push({ kf, i });
  }
  if (sawInvalid) {
    warn('track "' + trackId + '" has a keyframe with an invalid time - skipped');
  }
  entries.sort((a, b) => a.kf.timeMs - b.kf.timeMs || a.i - b.i);
  return entries.map((e) => e.kf);
}

function parseKeyframes<T>(
  kfs: readonly AnimationKeyframe[],
  parse: (value: unknown) => T | undefined,
  trackId: string,
  label: string,
  allowFormula: boolean,
  warn: Warn,
): Timed<T>[] {
  const out: Timed<T>[] = [];
  let dropped = false;
  for (const kf of kfs) {
    const value = parse(kf.value);
    if (value === undefined) {
      dropped = true;
      continue;
    }
    const formula = typeof kf.formula === "string" && kf.formula.trim() ? kf.formula : undefined;
    if (formula && !allowFormula) warn(formulaWarning(formula));
    out.push({ timeMs: kf.timeMs, value, formula: allowFormula ? formula : undefined });
  }
  if (dropped) {
    warn('track "' + trackId + '" has an invalid ' + label + ' keyframe value - skipped');
  }
  return out;
}

function evalScalarFormula(formula: string, value: number, tFraction: number, warn: Warn): number {
  const out = evaluateAnimationFormula(formula, { x: value, y: value, t: tFraction });
  if (out === undefined) {
    warn(formulaWarning(formula));
    return value;
  }
  return out;
}

function evalPairFormula(
  formula: string,
  x: number,
  y: number,
  tFraction: number,
  warn: Warn,
): number | undefined {
  const out = evaluateAnimationFormula(formula, { x, y, t: tFraction });
  if (out === undefined) warn(formulaWarning(formula));
  return out;
}

function sampleNumericItems(items: readonly Timed<number>[], timing: TrackTiming, warn: Warn): number {
  // Each keyframe formula is evaluated against that keyframe's own value/time
  // first; the resulting numeric keyframes are then interpolated linearly.
  const durationMs = timing.durationMs;
  const evaluated = items.map((item) => {
    let value = item.value;
    if (item.formula) {
      const frac = durationMs > 0 ? clamp01(item.timeMs / durationMs) : 0;
      value = evalScalarFormula(item.formula, value, frac, warn);
    }
    return { timeMs: item.timeMs, value };
  });
  const span = locateSpan(evaluated, timing.lookupMs);
  return span.alpha === 0 ? span.a.value : lerp(span.a.value, span.b.value, span.alpha);
}

// ---------------------------------------------------------------------------
// Attr / paint helpers
// ---------------------------------------------------------------------------

type AttrKey =
  | "visibility"
  | "opacity"
  | "x"
  | "y"
  | "ppt_x"
  | "ppt_y"
  | "width"
  | "height"
  | "ppt_w"
  | "ppt_h"
  | "rotation"
  | "scale"
  | "fill"
  | "stroke";

function canonicalAttr(attrName: unknown): AttrKey | undefined {
  if (typeof attrName !== "string") return undefined;
  switch (attrName.trim().toLowerCase()) {
    case "style.visibility":
    case "visibility":
    case "visible":
    case "hidden":
    case "style.visible":
      return "visibility";
    case "style.opacity":
    case "opacity":
    case "style.alpha":
    case "alpha":
      return "opacity";
    case "x":
    case "style.x":
    case "left":
    case "pos.x":
      return "x";
    case "y":
    case "style.y":
    case "top":
    case "pos.y":
      return "y";
    case "ppt_x":
      return "ppt_x";
    case "ppt_y":
      return "ppt_y";
    case "width":
    case "w":
    case "style.width":
      return "width";
    case "height":
    case "h":
    case "style.height":
      return "height";
    case "ppt_w":
      return "ppt_w";
    case "ppt_h":
      return "ppt_h";
    case "rotation":
    case "rot":
    case "angle":
    case "style.rotation":
      return "rotation";
    case "scale":
    case "style.scale":
      return "scale";
    case "fillcolor":
    case "fill.color":
    case "fill":
    case "color":
    case "style.fill":
    case "style.fillcolor":
      return "fill";
    case "strokecolor":
    case "stroke.color":
    case "stroke":
    case "linecolor":
    case "line.color":
    case "style.stroke":
    case "style.strokecolor":
      return "stroke";
    default:
      return undefined;
  }
}

type PaintTarget = "fill" | "stroke";

function solidPaintOf(node: SceneNode, target: PaintTarget): Paint | undefined {
  if (target === "fill") {
    if (node.kind === "shape" || node.kind === "picture") {
      return node.fill && node.fill.type === "solid" ? node.fill : undefined;
    }
    return undefined;
  }
  if (node.kind === "shape" || node.kind === "picture" || node.kind === "connector") {
    const paint = node.stroke?.paint;
    return paint && paint.type === "solid" ? paint : undefined;
  }
  return undefined;
}

function assignSolidPaint(node: SceneNode, target: PaintTarget, color: RGBA): boolean {
  if (!solidPaintOf(node, target)) return false;
  const next: Paint = { type: "solid", color: finalizeColor(color) };
  if (target === "fill") {
    if (node.kind === "shape" || node.kind === "picture") node.fill = next;
  } else if (node.kind === "shape" || node.kind === "picture" || node.kind === "connector") {
    if (node.stroke) node.stroke.paint = next;
  }
  return true;
}

function baseSolidColor(node: SceneNode, target: PaintTarget): RGBA | undefined {
  const paint = solidPaintOf(node, target);
  if (paint && paint.type === "solid") {
    const c = paint.color;
    return { r: c.r, g: c.g, b: c.b, a: c.a };
  }
  return undefined;
}

function setVisibility(node: SceneNode, base: SceneNode, visible: boolean): void {
  if (!visible) {
    node.opacity = 0;
    return;
  }
  // Visible level is the node's static opacity when it is positive; a node
  // whose static opacity is 0 (initially hidden) appears at full opacity 1.
  const baseOpacity = finiteNumber(base.opacity, 1);
  node.opacity = baseOpacity > 0 ? clamp01(baseOpacity) : 1;
}

function applyScale(node: SceneNode, base: SceneNode, factor: Scale2D): void {
  const baseW = Math.max(0, finiteNumber(base.transform.width, 0));
  const baseH = Math.max(0, finiteNumber(base.transform.height, 0));
  const w = baseW * factor.sx;
  const h = baseH * factor.sy;
  const cx = finiteNumber(node.transform.x, 0) + finiteNumber(node.transform.width, 0) / 2;
  const cy = finiteNumber(node.transform.y, 0) + finiteNumber(node.transform.height, 0) / 2;
  node.transform.width = cleanZero(w);
  node.transform.height = cleanZero(h);
  node.transform.x = cleanZero(cx - w / 2);
  node.transform.y = cleanZero(cy - h / 2);
}

function applyRotation(node: SceneNode, base: SceneNode, degrees: number): void {
  node.transform.rotation = cleanZero(finiteNumber(base.transform.rotation, 0) + degrees);
}

function missingPaintWarning(nodeId: string, target: PaintTarget): string {
  return 'node "' + nodeId + '" has no solid ' + target + ' paint to animate - ignored';
}

function applyAttrValue(
  attr: AttrKey,
  value: unknown,
  node: SceneNode,
  base: SceneNode,
  scene: SlideScene,
  trackId: string,
  rawAttrName: string,
  warn: Warn,
): void {
  const invalid = (): void => {
    warn('track "' + trackId + '" has an invalid value for "' + rawAttrName + '" - ignored');
  };
  switch (attr) {
    case "visibility": {
      const vis = parseVisibilityValue(value);
      if (vis === undefined) return invalid();
      setVisibility(node, base, vis);
      return;
    }
    case "opacity": {
      const n = parseOpacityValue(value);
      if (n === undefined) return invalid();
      node.opacity = n;
      return;
    }
    case "x": {
      const n = parseNumberLike(value);
      if (n === undefined) return invalid();
      node.transform.x = cleanZero(n);
      return;
    }
    case "y": {
      const n = parseNumberLike(value);
      if (n === undefined) return invalid();
      node.transform.y = cleanZero(n);
      return;
    }
    case "ppt_x": {
      const n = parseNumberLike(value);
      if (n === undefined) return invalid();
      const center = n * finiteNumber(scene.width, 0);
      node.transform.x = cleanZero(center - finiteNumber(node.transform.width, 0) / 2);
      return;
    }
    case "ppt_y": {
      const n = parseNumberLike(value);
      if (n === undefined) return invalid();
      const center = n * finiteNumber(scene.height, 0);
      node.transform.y = cleanZero(center - finiteNumber(node.transform.height, 0) / 2);
      return;
    }
    case "width": {
      const n = parseNumberLike(value);
      if (n === undefined) return invalid();
      node.transform.width = cleanZero(Math.max(0, n));
      return;
    }
    case "height": {
      const n = parseNumberLike(value);
      if (n === undefined) return invalid();
      node.transform.height = cleanZero(Math.max(0, n));
      return;
    }
    case "ppt_w": {
      const n = parseNumberLike(value);
      if (n === undefined) return invalid();
      const w = Math.max(0, n * finiteNumber(scene.width, 0));
      const cx = finiteNumber(node.transform.x, 0) + finiteNumber(node.transform.width, 0) / 2;
      node.transform.width = cleanZero(w);
      node.transform.x = cleanZero(cx - w / 2);
      return;
    }
    case "ppt_h": {
      const n = parseNumberLike(value);
      if (n === undefined) return invalid();
      const h = Math.max(0, n * finiteNumber(scene.height, 0));
      const cy = finiteNumber(node.transform.y, 0) + finiteNumber(node.transform.height, 0) / 2;
      node.transform.height = cleanZero(h);
      node.transform.y = cleanZero(cy - h / 2);
      return;
    }
    case "rotation": {
      const n = parseRotationValue(value);
      if (n === undefined) return invalid();
      applyRotation(node, base, n);
      return;
    }
    case "scale": {
      const s = parseScaleValue(value);
      if (s === undefined) return invalid();
      applyScale(node, base, s);
      return;
    }
    case "fill":
    case "stroke": {
      const c = parseColorValue(value);
      if (c === undefined) return invalid();
      if (!assignSolidPaint(node, attr, c)) {
        warn(missingPaintWarning(node.id, attr));
      }
      return;
    }
  }
}

function defaultAttrValue(attr: AttrKey, base: SceneNode, scene: SlideScene): AnimationValue | undefined {
  const t = base.transform;
  switch (attr) {
    case "visibility":
      return finiteNumber(base.opacity, 1) > 0 ? "visible" : "hidden";
    case "opacity":
      return clamp01(finiteNumber(base.opacity, 1));
    case "x":
      return finiteNumber(t.x, 0);
    case "y":
      return finiteNumber(t.y, 0);
    case "ppt_x": {
      const w = finiteNumber(scene.width, 0);
      return w > 0 ? (finiteNumber(t.x, 0) + finiteNumber(t.width, 0) / 2) / w : 0;
    }
    case "ppt_y": {
      const h = finiteNumber(scene.height, 0);
      return h > 0 ? (finiteNumber(t.y, 0) + finiteNumber(t.height, 0) / 2) / h : 0;
    }
    case "width":
      return finiteNumber(t.width, 0);
    case "height":
      return finiteNumber(t.height, 0);
    case "ppt_w": {
      const w = finiteNumber(scene.width, 0);
      return w > 0 ? finiteNumber(t.width, 0) / w : 0;
    }
    case "ppt_h": {
      const h = finiteNumber(scene.height, 0);
      return h > 0 ? finiteNumber(t.height, 0) / h : 0;
    }
    case "rotation":
      return 0;
    case "scale":
      return { x: 1, y: 1 };
    case "fill":
    case "stroke": {
      const c = baseSolidColor(base, attr);
      return c ? { r: c.r, g: c.g, b: c.b, a: c.a } : undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Track-specific evaluation
// ---------------------------------------------------------------------------

function attrNumberParser(attr: AttrKey): (value: unknown) => number | undefined {
  if (attr === "opacity") return parseOpacityValue;
  return (value) => parseNumberLike(value);
}

function sampleAttrTrack(
  attr: AttrKey,
  track: AnimationTrack,
  timing: TrackTiming,
  node: SceneNode,
  base: SceneNode,
  scene: SlideScene,
  warn: Warn,
): void {
  const trackId = trackIdOf(track);
  const rawAttrName = typeof track.attrName === "string" ? track.attrName : String(track.attrName ?? "");
  const applyValue = (value: unknown): void => {
    applyAttrValue(attr, value, node, base, scene, trackId, rawAttrName, warn);
  };
  const kfs = sortedKeyframes(track.keyframes, trackId, warn);

  if (attr === "visibility") {
    if (kfs.length > 0) {
      applyValue(stepLookup(kfs, timing.lookupMs).value);
      return;
    }
    const value = isPresent(track.to) ? track.to : isPresent(track.from) ? track.from : undefined;
    if (value === undefined) {
      warn('track "' + trackId + '" has no animation values - ignored');
      return;
    }
    applyValue(value);
    return;
  }

  if (kfs.length > 0) {
    if (attr === "fill" || attr === "stroke") {
      const items = parseKeyframes(
        kfs,
        (v) => {
          const c = parseColorValue(v);
          return c ? finalizeColor(c) : undefined;
        },
        trackId,
        "color",
        false,
        warn,
      );
      if (items.length === 0) return;
      const span = locateSpan(items, timing.lookupMs);
      const c = span.alpha === 0 ? span.a.value : lerpColor(span.a.value, span.b.value, span.alpha);
      applyValue({ r: c.r, g: c.g, b: c.b, a: c.a });
      return;
    }
    if (attr === "scale") {
      const items = parseKeyframes(kfs, parseScaleTuple, trackId, "scale", false, warn);
      if (items.length === 0) return;
      const span = locateSpan(items, timing.lookupMs);
      const s = span.alpha === 0
        ? span.a.value
        : { sx: lerp(span.a.value.sx, span.b.value.sx, span.alpha), sy: lerp(span.a.value.sy, span.b.value.sy, span.alpha) };
      applyAttrValue(attr, { x: s.sx, y: s.sy }, node, base, scene, trackId, rawAttrName, warn);
      return;
    }
    const parse = attr === "rotation" ? parseRotationValue : attrNumberParser(attr);
    const items = parseKeyframes(kfs, parse, trackId, rawAttrName || attr, attr === "rotation" || attrNumberParser(attr) !== undefined, warn);
    if (items.length === 0) return;
    const value = sampleNumericItems(items, timing, warn);
    applyValue(value);
    return;
  }

  // from/to (or single-ended) animation.
  const hasFrom = isPresent(track.from);
  const hasTo = isPresent(track.to);
  if (!hasFrom && !hasTo) {
    warn('track "' + trackId + '" has no animation values - ignored');
    return;
  }
  const fromValue: unknown = hasFrom ? track.from : defaultAttrValue(attr, base, scene);
  const toValue: unknown = hasTo ? track.to : fromValue;
  const progress = timing.progress;

  if (attr === "fill" || attr === "stroke") {
    const a = parseColorValue(fromValue);
    const b = parseColorValue(toValue);
    if (!a || !b) {
      warn('track "' + trackId + '" has an invalid value for "' + rawAttrName + '" - ignored');
      return;
    }
    applyValue(lerpColor(a, b, progress));
    return;
  }
  if (attr === "scale") {
    const a = parseScaleValue(fromValue);
    const b = parseScaleValue(toValue);
    if (!a || !b) {
      warn('track "' + trackId + '" has an invalid value for "' + rawAttrName + '" - ignored');
      return;
    }
    const s = { sx: lerp(a.sx, b.sx, progress), sy: lerp(a.sy, b.sy, progress) };
    applyAttrValue(attr, { x: s.sx, y: s.sy }, node, base, scene, trackId, rawAttrName, warn);
    return;
  }
  const parse = attr === "rotation" ? parseRotationValue : attrNumberParser(attr);
  const a = parse(fromValue);
  const b = parse(toValue);
  if (a === undefined || b === undefined) {
    warn('track "' + trackId + '" has an invalid value for "' + rawAttrName + '" - ignored');
    return;
  }
  applyValue(lerp(a, b, progress));
}

function sampleSetTrack(
  attr: AttrKey,
  track: AnimationTrack,
  timing: TrackTiming,
  node: SceneNode,
  base: SceneNode,
  scene: SlideScene,
  warn: Warn,
): void {
  const trackId = trackIdOf(track);
  const rawAttrName = typeof track.attrName === "string" ? track.attrName : String(track.attrName ?? "");
  const kfs = sortedKeyframes(track.keyframes, trackId, warn);
  let value: unknown;
  if (kfs.length > 0) {
    const chosen = stepLookup(kfs, timing.lookupMs);
    value = chosen.value;
    const formula = typeof chosen.formula === "string" && chosen.formula.trim() ? chosen.formula : undefined;
    if (formula) {
      const frac = timing.durationMs > 0 ? clamp01(chosen.timeMs / timing.durationMs) : 0;
      if (attr === "rotation") {
        const n = parseRotationValue(value);
        if (n !== undefined) value = evalScalarFormula(formula, n, frac, warn);
      } else if (attr === "opacity" || attr === "x" || attr === "y" || attr === "ppt_x" || attr === "ppt_y" || attr === "width" || attr === "height" || attr === "ppt_w" || attr === "ppt_h") {
        const n = attr === "opacity" ? parseOpacityValue(value) : parseNumberLike(value);
        if (n !== undefined) value = evalScalarFormula(formula, n, frac, warn);
      } else {
        warn(formulaWarning(formula));
      }
    }
  } else if (isPresent(track.to)) {
    value = track.to;
  } else if (isPresent(track.from)) {
    value = track.from;
  } else {
    warn('set track "' + trackId + '" has no value - ignored');
    return;
  }
  applyAttrValue(attr, value, node, base, scene, trackId, rawAttrName, warn);
}

function sampleScaleTrack(
  track: AnimationTrack,
  timing: TrackTiming,
  node: SceneNode,
  base: SceneNode,
  warn: Warn,
): void {
  const trackId = trackIdOf(track);
  const kfs = sortedKeyframes(track.keyframes, trackId, warn);
  let factor: Scale2D | undefined;
  if (kfs.length > 0) {
    const items = parseKeyframes(kfs, parseScaleTuple, trackId, "scale", false, warn);
    if (items.length > 0) {
      const span = locateSpan(items, timing.lookupMs);
      factor = span.alpha === 0
        ? span.a.value
        : { sx: lerp(span.a.value.sx, span.b.value.sx, span.alpha), sy: lerp(span.a.value.sy, span.b.value.sy, span.alpha) };
    }
  }
  if (!factor) {
    const hasFrom = isPresent(track.from);
    const hasTo = isPresent(track.to);
    if (!hasFrom && !hasTo) {
      warn('scale track "' + trackId + '" has no values - ignored');
      return;
    }
    const a = parseScaleTuple(hasFrom ? track.from : { x: 1, y: 1 });
    const b = parseScaleTuple(hasTo ? track.to : hasFrom ? track.from : { x: 1, y: 1 });
    if (!a || !b) {
      warn('scale track "' + trackId + '" has an invalid scale value - ignored');
      return;
    }
    factor = { sx: lerp(a.sx, b.sx, timing.progress), sy: lerp(a.sy, b.sy, timing.progress) };
  }
  applyScale(node, base, factor);
}

function sampleRotateTrack(
  track: AnimationTrack,
  timing: TrackTiming,
  node: SceneNode,
  base: SceneNode,
  warn: Warn,
): void {
  const trackId = trackIdOf(track);
  const kfs = sortedKeyframes(track.keyframes, trackId, warn);
  let degrees: number | undefined;
  if (kfs.length > 0) {
    const items = parseKeyframes(kfs, parseRotationValue, trackId, "rotation", true, warn);
    if (items.length > 0) degrees = sampleNumericItems(items, timing, warn);
  }
  if (degrees === undefined) {
    const hasFrom = isPresent(track.from);
    const hasTo = isPresent(track.to);
    if (!hasFrom && !hasTo) {
      warn('rotate track "' + trackId + '" has no values - ignored');
      return;
    }
    const a = parseRotationValue(hasFrom ? track.from : 0);
    const b = parseRotationValue(hasTo ? track.to : hasFrom ? track.from : 0);
    if (a === undefined || b === undefined) {
      warn('rotate track "' + trackId + '" has an invalid rotation value - ignored');
      return;
    }
    degrees = lerp(a, b, timing.progress);
  }
  if (!Number.isFinite(degrees)) return;
  applyRotation(node, base, degrees);
}

function sampleMotionTrack(
  track: AnimationTrack,
  timing: TrackTiming,
  node: SceneNode,
  base: SceneNode,
  scene: SlideScene,
  warn: Warn,
): void {
  const trackId = trackIdOf(track);
  const raw = track.motionPath;
  if (!Array.isArray(raw) || raw.length === 0) {
    warn('motion track "' + trackId + '" has no motion path - ignored');
    return;
  }
  const entries: { p: MotionPathPoint; i: number }[] = [];
  let skipped = false;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isObject(item)) {
      skipped = true;
      continue;
    }
    const p = item as unknown as MotionPathPoint;
    const timeMs = parseNumberLike(p.timeMs);
    const dx = parseNumberLike(p.dx);
    const dy = parseNumberLike(p.dy);
    if (timeMs === undefined || dx === undefined || dy === undefined) {
      skipped = true;
      continue;
    }
    entries.push({ p: { ...p, timeMs, dx, dy }, i });
  }
  if (skipped) warn('motion track "' + trackId + '" has invalid motion path points - skipped');
  if (entries.length === 0) {
    warn('motion track "' + trackId + '" has no valid motion path - ignored');
    return;
  }
  entries.sort((a, b) => a.p.timeMs - b.p.timeMs || a.i - b.i);

  // Evaluate per-point formulas first, then interpolate offsets.
  const points = entries.map(({ p }) => {
    let dx = p.dx;
    let dy = p.dy;
    const formula = typeof p.formula === "string" && p.formula.trim() ? p.formula : undefined;
    if (formula) {
      const frac = timing.durationMs > 0 ? clamp01(p.timeMs / timing.durationMs) : 0;
      const out = evalPairFormula(formula, dx, dy, frac, warn);
      if (out !== undefined) dx = out;
    }
    return { timeMs: p.timeMs, dx, dy };
  });

  const span = locateSpan(points, timing.lookupMs);
  const dx = span.alpha === 0 ? span.a.dx : lerp(span.a.dx, span.b.dx, span.alpha);
  const dy = span.alpha === 0 ? span.a.dy : lerp(span.a.dy, span.b.dy, span.alpha);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
  const baseX = finiteNumber(base.transform.x, 0);
  const baseY = finiteNumber(base.transform.y, 0);
  node.transform.x = cleanZero(baseX + dx * finiteNumber(scene.width, 0));
  node.transform.y = cleanZero(baseY + dy * finiteNumber(scene.height, 0));
}

function sampleColorTrack(
  target: PaintTarget,
  track: AnimationTrack,
  timing: TrackTiming,
  node: SceneNode,
  base: SceneNode,
  warn: Warn,
): void {
  const trackId = trackIdOf(track);
  const kfs = sortedKeyframes(track.keyframes, trackId, warn);
  let color: RGBA | undefined;
  if (kfs.length > 0) {
    const items = parseKeyframes(
      kfs,
      (v) => {
        const c = parseColorValue(v);
        return c ? finalizeColor(c) : undefined;
      },
      trackId,
      "color",
      false,
      warn,
    );
    if (items.length > 0) {
      const span = locateSpan(items, timing.lookupMs);
      color = span.alpha === 0 ? span.a.value : lerpColor(span.a.value, span.b.value, span.alpha);
    }
  }
  if (!color) {
    const hasFrom = isPresent(track.from);
    const hasTo = isPresent(track.to);
    if (!hasFrom && !hasTo) {
      warn('color track "' + trackId + '" has no values - ignored');
      return;
    }
    const baseColor = baseSolidColor(base, target);
    const fromVal: unknown = hasFrom ? track.from : baseColor ? { r: baseColor.r, g: baseColor.g, b: baseColor.b, a: baseColor.a } : undefined;
    const toVal: unknown = hasTo ? track.to : fromVal;
    const a = parseColorValue(fromVal);
    const b = parseColorValue(toVal);
    if (!a || !b) {
      warn('color track "' + trackId + '" has an invalid color value - ignored');
      return;
    }
    color = lerpColor(a, b, timing.progress);
  }
  if (!assignSolidPaint(node, target, color)) {
    warn(missingPaintWarning(node.id, target));
  }
}

// ---------------------------------------------------------------------------
// Fade / slide / wipe approximations
// ---------------------------------------------------------------------------

interface ResolvedEffect {
  base: "fade" | "slide" | "wipe";
  dirText: string;
  /** Set when the requested effect/filter was unsupported and degraded to fade. */
  unsupportedName?: string;
}

function optionalFilter(track: AnimationTrack): string {
  const loose = track as unknown as { filter?: unknown };
  if (typeof loose.filter === "string" && loose.filter.trim()) return loose.filter;
  if (isObject(track.raw)) {
    for (const key of Object.keys(track.raw)) {
      if (key.toLowerCase() === "filter") {
        const v = track.raw[key];
        if (typeof v === "string" && v.trim()) return v;
      }
    }
  }
  return "";
}

function resolveEffect(track: AnimationTrack): ResolvedEffect {
  const kind = typeof track.kind === "string" ? track.kind : "";
  const kindIsEffect = kind === "fade" || kind === "slide" || kind === "wipe";
  const effectText = typeof track.effect === "string" ? track.effect.trim() : "";
  let base = "";
  let arg = "";
  if (effectText) {
    const m = /^([A-Za-z0-9_]+)\s*(?:\(([^)]*)\))?/.exec(effectText);
    if (m) {
      base = (m[1] ?? "").toLowerCase();
      arg = (m[2] ?? "").trim();
      if (base.startsWith("slide") && base.length > 5) {
        arg = (base.slice(5) + " " + arg).trim();
        base = "slide";
      } else if (base.startsWith("wipe") && base.length > 4) {
        arg = (base.slice(4) + " " + arg).trim();
        base = "wipe";
      } else if (base.startsWith("fade") && base.length > 4) {
        arg = (base.slice(4) + " " + arg).trim();
        base = "fade";
      }
    } else {
      base = effectText.toLowerCase();
    }
  } else {
    base = kindIsEffect ? kind : kind;
  }
  const dirParts = [
    arg,
    typeof track.direction === "string" ? track.direction.trim() : "",
    optionalFilter(track).trim(),
  ].filter((part) => part.length > 0);
  // De-duplicate identical direction text fragments.
  const dirText = dirParts.filter((part, i) => dirParts.indexOf(part) === i).join(" ");
  if (base === "fade" || base === "slide" || base === "wipe") {
    return { base, dirText };
  }
  return { base: "fade", dirText, unsupportedName: base || effectText || "unknown" };
}

interface DirectionInfo {
  hasX: boolean;
  x: number;
  hasY: boolean;
  y: number;
  /** True when the direction text uses "fromX" (source-edge) naming. */
  fromEdge: boolean;
}

function parseDirection(text: string): DirectionInfo {
  const norm = (text || "").toLowerCase().replace(/[^a-z]/g, "");
  let x = 0;
  let y = 0;
  if (norm.includes("left")) x = -1;
  else if (norm.includes("right")) x = 1;
  if (/(top|up|upper)/.test(norm)) y = -1;
  else if (/(bottom|down|lower)/.test(norm)) y = 1;
  return { hasX: x !== 0, x, hasY: y !== 0, y, fromEdge: norm.includes("from") };
}

function applyFade(node: SceneNode, base: SceneNode, progress: number, exit: boolean): void {
  const baseOpacity = clamp01(finiteNumber(base.opacity, 1));
  const factor = exit ? 1 - progress : progress;
  node.opacity = clamp01(baseOpacity * factor);
}

function applySlide(
  effect: ResolvedEffect,
  node: SceneNode,
  base: SceneNode,
  scene: SlideScene,
  progress: number,
  exit: boolean,
): void {
  const dir = parseDirection(effect.dirText);
  const vx = dir.hasX ? dir.x : dir.hasY ? 0 : -1;
  const vy = dir.hasY ? dir.y : 0;
  const offsetX = vx * SLIDE_OFFSET_FRACTION * finiteNumber(scene.width, 0);
  const offsetY = vy * SLIDE_OFFSET_FRACTION * finiteNumber(scene.height, 0);
  const moveFactor = exit ? progress : 1 - progress;
  node.transform.x = cleanZero(finiteNumber(base.transform.x, 0) + offsetX * moveFactor);
  node.transform.y = cleanZero(finiteNumber(base.transform.y, 0) + offsetY * moveFactor);
  const baseOpacity = clamp01(finiteNumber(base.opacity, 1));
  const opacityFactor = exit ? 1 - progress : progress;
  node.opacity = clamp01(baseOpacity * opacityFactor);
}

function applyWipe(
  effect: ResolvedEffect,
  node: SceneNode,
  base: SceneNode,
  progress: number,
  exit: boolean,
): void {
  const dir = parseDirection(effect.dirText);
  const baseOpacity = clamp01(finiteNumber(base.opacity, 1));
  if (!dir.hasX && !dir.hasY) {
    // No recognizable direction: pure fade fallback.
    const factor = exit ? 1 - progress : progress;
    node.opacity = clamp01(baseOpacity * factor);
    return;
  }
  const s = exit ? 1 - progress : progress;
  const bx = finiteNumber(base.transform.x, 0);
  const by = finiteNumber(base.transform.y, 0);
  const bw = Math.max(0, finiteNumber(base.transform.width, 0));
  const bh = Math.max(0, finiteNumber(base.transform.height, 0));
  let w = bw;
  let h = bh;
  let x = bx;
  let y = by;
  if (dir.hasX) {
    // "fromLeft" anchors the left edge; raw motion token "left" (wipe moves
    // leftward) anchors the right edge (content appears from the right).
    const anchorLeft = dir.fromEdge ? dir.x < 0 : dir.x > 0;
    w = bw * s;
    x = anchorLeft ? bx : bx + bw - w;
  }
  if (dir.hasY) {
    const anchorTop = dir.fromEdge ? dir.y < 0 : dir.y > 0;
    h = bh * s;
    y = anchorTop ? by : by + bh - h;
  }
  node.transform.x = cleanZero(x);
  node.transform.y = cleanZero(y);
  node.transform.width = cleanZero(Math.max(0, w));
  node.transform.height = cleanZero(Math.max(0, h));
  node.opacity = clamp01(baseOpacity * s);
}

// ---------------------------------------------------------------------------
// Feature pre-validation (warnings independent of playback time)
// ---------------------------------------------------------------------------

function collectFormulaSyntaxWarnings(track: AnimationTrack, warn: Warn): void {
  const check = (formula: unknown): void => {
    if (typeof formula !== "string" || !formula.trim()) return;
    if (evaluateAnimationFormula(formula, { x: 0, y: 0, t: 0 }) === undefined) {
      warn(formulaWarning(formula));
    }
  };
  if (Array.isArray(track.keyframes)) {
    for (const kf of track.keyframes) {
      if (isObject(kf)) check(kf.formula);
    }
  }
  if (Array.isArray(track.motionPath)) {
    for (const p of track.motionPath) {
      if (isObject(p)) check(p.formula);
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Evaluates slide.timeline at an explicit timeMs and returns an effective
 * SlideScene. Never throws and never mutates the input scene. When the scene
 * has no timeline/tracks or timeMs is not a finite number, an unchanged deep
 * clone is returned (no sampler warnings added).
 */
export function sampleSlideAt(
  scene: SlideScene,
  timeMs: number,
  options?: SampleSlideOptions,
): SlideScene {
  let effective: SlideScene;
  try {
    effective = cloneData(scene);
  } catch {
    return scene;
  }
  try {
    const timeline = effective.timeline;
    if (
      !timeline ||
      !Array.isArray(timeline.tracks) ||
      timeline.tracks.length === 0 ||
      !Array.isArray(effective.nodes)
    ) {
      return effective;
    }
    if (typeof timeMs !== "number" || !Number.isFinite(timeMs)) {
      return effective;
    }
    const opts: SampleSlideOptions = isObject(options) ? options : {};
    const includeWarnings = opts.includeWarnings !== false;
    const maxStep =
      typeof opts.maxStep === "number" && Number.isFinite(opts.maxStep) ? opts.maxStep : undefined;
    const maxRepeatsRaw = opts.maxRepeats;
    const maxRepeats =
      typeof maxRepeatsRaw === "number" && Number.isFinite(maxRepeatsRaw) && maxRepeatsRaw >= 1
        ? Math.floor(maxRepeatsRaw)
        : DEFAULT_MAX_REPEATS;

    const collected: string[] = [];
    const seen = new Set<string>();
    const warn: Warn = (message) => {
      const full = message.startsWith("sampler:") ? message : "sampler: " + message;
      if (seen.has(full)) return;
      seen.add(full);
      collected.push(full);
    };

    const baseById = mapNodes(scene.nodes);
    const cloneById = mapNodes(effective.nodes);

    const eligible: { track: AnimationTrack; index: number }[] = [];
    for (let i = 0; i < timeline.tracks.length; i++) {
      const track = timeline.tracks[i];
      if (!isObject(track)) continue;
      if (maxStep !== undefined && trackStep(track) > maxStep) continue;
      eligible.push({ track, index: i });
    }
    eligible.sort((a, b) => trackStart(a.track) - trackStart(b.track) || a.index - b.index);

    const supportedKinds = new Set([
      "appear",
      "disappear",
      "fade",
      "slide",
      "wipe",
      "motion",
      "scale",
      "rotate",
      "color",
      "set",
      "attr",
    ]);

    for (const { track } of eligible) {
      const kind = typeof track.kind === "string" ? track.kind : "";
      if (kind === "command" || kind === "media") continue; // non-visual, ignored
      if (!supportedKinds.has(kind)) {
        warn('unsupported animation kind "' + (kind || "undefined") + '" ignored');
        continue;
      }
      const nodeId = typeof track.nodeId === "string" ? track.nodeId : "";
      if (!nodeId) {
        warn("animation track has no target node id - ignored");
        continue;
      }
      const baseNode = baseById.get(nodeId);
      const node = cloneById.get(nodeId);
      if (!baseNode || !node) {
        warn('animation track target node "' + nodeId + '" not found - ignored');
        continue;
      }
      if (track.textBuild) {
        warn("text build approximated as whole shape");
      }

      const trackId = trackIdOf(track);
      let skipTrack = false;
      let attrKey: AttrKey | undefined;
      let colorTarget: PaintTarget = "fill";
      let effect: ResolvedEffect | undefined;

      if (kind === "set" || kind === "attr") {
        const rawAttr = typeof track.attrName === "string" ? track.attrName.trim() : "";
        if (!rawAttr) {
          warn(kind + " track has no attrName - ignored");
          skipTrack = true;
        } else {
          attrKey = canonicalAttr(rawAttr);
          if (!attrKey) {
            warn('unsupported attribute "' + rawAttr + '" ignored');
            skipTrack = true;
          }
        }
      } else if (kind === "color") {
        const rawAttr = typeof track.attrName === "string" ? track.attrName.trim() : "";
        if (rawAttr) {
          const resolved = canonicalAttr(rawAttr);
          if (resolved === "fill" || resolved === "stroke") {
            colorTarget = resolved;
          } else {
            warn('unsupported attribute "' + rawAttr + '" ignored');
            skipTrack = true;
          }
        }
      } else if (kind === "fade" || kind === "slide" || kind === "wipe") {
        effect = resolveEffect(track);
        if (effect.unsupportedName) {
          warn('effect "' + effect.unsupportedName + '" approximated as fade');
        }
        if (effect.base === "wipe") {
          const dir = parseDirection(effect.dirText);
          if (!dir.hasX && !dir.hasY) {
            warn("wipe without a recognized direction approximated as fade");
          } else {
            warn("wipe approximated as an edge-anchored scale + fade");
          }
        }
      }

      collectFormulaSyntaxWarnings(track, warn);
      if (skipTrack) continue;

      const timing = evaluateTrackTiming(track, timeMs, maxRepeats);
      if (!timing.active) continue;

      switch (kind) {
        case "appear":
          setVisibility(node, baseNode, true);
          break;
        case "disappear":
          setVisibility(node, baseNode, false);
          break;
        case "set":
          if (attrKey) sampleSetTrack(attrKey, track, timing, node, baseNode, effective, warn);
          break;
        case "attr":
          if (attrKey) sampleAttrTrack(attrKey, track, timing, node, baseNode, effective, warn);
          break;
        case "scale":
          sampleScaleTrack(track, timing, node, baseNode, warn);
          break;
        case "rotate":
          sampleRotateTrack(track, timing, node, baseNode, warn);
          break;
        case "color":
          sampleColorTrack(colorTarget, track, timing, node, baseNode, warn);
          break;
        case "motion":
          sampleMotionTrack(track, timing, node, baseNode, effective, warn);
          break;
        case "fade":
        case "slide":
        case "wipe": {
          const resolved = effect ?? resolveEffect(track);
          const exit = track.targetVisible === false;
          const p = timing.progress;
          if (resolved.base === "slide") applySlide(resolved, node, baseNode, effective, p, exit);
          else if (resolved.base === "wipe") applyWipe(resolved, node, baseNode, p, exit);
          else applyFade(node, baseNode, p, exit);
          break;
        }
        default:
          break;
      }
    }

    if (includeWarnings && collected.length > 0) {
      if (!Array.isArray(effective.warnings)) effective.warnings = [];
      const existing = new Set<string>(effective.warnings);
      for (const w of collected) {
        if (!existing.has(w)) {
          effective.warnings.push(w);
          existing.add(w);
        }
      }
    }
    return effective;
  } catch {
    // Defensive: never throw from the sampler. Return the cloned (or original)
    // scene without partially applied state if an unexpected error occurred.
    return cloneData(scene);
  }
}

/**
 * Total automatic playback duration in ms for the scene timeline, including
 * repeats (indefinite repeats capped at maxRepeats, default 8), repeatDur and
 * autoReverse. Returns 0 when the scene has no timeline.
 */
export function sampleTimelineDuration(
  scene: SlideScene,
  options?: { maxStep?: number; maxRepeats?: number },
): number {
  const timeline = scene?.timeline;
  if (!timeline || !Array.isArray(timeline.tracks)) return 0;
  const maxStep =
    typeof options?.maxStep === "number" && Number.isFinite(options.maxStep)
      ? options.maxStep
      : undefined;
  const maxRepeats =
    typeof options?.maxRepeats === "number" &&
    Number.isFinite(options.maxRepeats) &&
    options.maxRepeats >= 1
      ? Math.floor(options.maxRepeats)
      : DEFAULT_MAX_REPEATS;
  let total = typeof timeline.durationMs === "number" && Number.isFinite(timeline.durationMs) && timeline.durationMs > 0 ? timeline.durationMs : 0;
  for (const track of timeline.tracks) {
    if (!isObject(track)) continue;
    if (maxStep !== undefined && trackStep(track) > maxStep) continue;
    const end = trackStart(track) + trackActiveDuration(track, maxRepeats);
    if (Number.isFinite(end) && end > total) total = end;
  }
  return total > 0 ? total : 0;
}
