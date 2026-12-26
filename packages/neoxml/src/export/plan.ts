/**
 * Deterministic fixed-FPS export frame planner (pure, clock-free, DOM-free).
 *
 * A plan is a JSON-serializable timeline of sequential `slide` and
 * `transition` segments partitioned into integer frame ranges
 * `[startFrame, startFrame + frameCount)` that exactly cover
 * `[0, totalFrames)`. Frame `n` is sampled at `timeMs = n * 1000 / fps`;
 * nothing in this module reads a clock or renders pixels.
 *
 * Timeline model (sequential, non-overlapping):
 *
 *   slide A (duration A) -> transition A->B (duration T) -> slide B (duration B)
 *
 * This differs from PowerPoint's transition overlap (the outgoing slide's
 * clock effectively continues during a transition); export calibration can
 * tune durations/defaults without changing this planner's contract.
 *
 * Duration rules
 * --------------
 * - Slide: `scene.timeline.durationMs` when it is a finite number > 0;
 *   otherwise `options.defaultSlideDurationMs` (default 3000 ms). Click steps
 *   are already chained into the automatic timeline by the parser, so
 *   `sampleSlideAt(scene, localTimeMs)` covers the whole slide.
 * - Transition: only emitted between two consecutive included slides, using
 *   the **incoming** slide's `scene.transition` (`describeTransition` must
 *   succeed, so missing/empty/"none" types are hard cuts). Duration precedence:
 *     1. explicit `transition.durationMs` when finite: if > 0 use it, if <= 0
 *        the transition is suppressed (hard cut) - speed/default are NOT used;
 *     2. otherwise `transition.speed` (trimmed, case-insensitive):
 *        "slow" -> 2000 ms, "med"/"medium" -> 1000 ms, "fast" -> 500 ms;
 *     3. otherwise `options.defaultTransitionDurationMs` (default 1000 ms).
 *   A transition is only emitted when the resolved duration is finite and > 0.
 *   `transitionKind` is the normalized descriptor kind ("morph", "fade", ...).
 *   The first included slide never gets an incoming transition segment, even
 *   if its `transition` is set (its predecessor is outside the export range).
 *
 * Frame boundary rules
 * --------------------
 * - `totalDurationMs` is the sum of the emitted segment durations and
 *   `totalFrames = max(ceil(totalDurationMs * fps / 1000), segments.length)`
 *   (the ceil uses a 1e-9-frame epsilon to absorb float noise). The extra
 *   `segments.length` bound guarantees every positive-duration segment gets
 *   at least one frame even when segments are shorter than one frame.
 * - Segment boundaries are computed from cumulative end times with
 *   `ceil(endMs * fps / 1000 - 1e-9)`, then clamped to be strictly increasing
 *   (`>= previous end + 1`) and to leave at least one frame for every
 *   remaining segment. The final segment ends exactly at `totalFrames`.
 *   Therefore segments always partition `[0, totalFrames)` with no gaps or
 *   overlaps, and (except for tiny forced-minimum segments) frame times fall
 *   inside the segment's `[startMs, startMs + durationMs)` window.
 * - `frameInfoAt()` rejects non-integers and out-of-range indices. It computes
 *   `timeMs = frameIndex * 1000 / fps`,
 *   `localTimeMs = clamp(timeMs - segment.startMs, 0, durationMs)` and
 *   `progress = durationMs > 0 ? clamp(localTimeMs / durationMs, 0, 1) : 1`
 *   for every segment kind (for slide segments this is the elapsed fraction of
 *   the slide; for transition segments it is the transition blend progress).
 *
 * Options normalization / validation
 * ----------------------------------
 * - `fps`: finite numbers are rounded to the nearest integer and clamped to
 *   1..120; missing or non-finite values default to 30.
 * - `defaultSlideDurationMs` / `defaultTransitionDurationMs`: finite values
 *   > 0 are used as-is; otherwise 3000 / 1000.
 * - `includeTransitions`: only explicit `false` disables transitions.
 * - `width` / `height`: finite values > 0 override; otherwise the first scene's
 *   dimensions are used (0 when there are no scenes or no valid size).
 * - `startSlide` / `endSlide`: 1-based inclusive positions into the input
 *   `scenes` array (normally equal to `SlideScene.index` for a full deck).
 *   Invalid ranges (non-integer, < 1, > scenes.length, start > end) throw
 *   `RangeError`; an empty `scenes` array returns an empty plan.
 * - `slideIndex` / `fromSlideIndex` in segments and frame info are 1-based
 *   positions into the input `scenes` array; `slideIndices` lists the included
 *   positions in order.
 */

import type { SceneTransition, SlideScene } from "../scene/types.ts";
import { describeTransition } from "../transition/describe.ts";

export interface ExportPlanOptions {
  /** Integer 1..120; finite values are rounded/clamped; default 30. */
  fps?: number;
  /** For slides with no/zero timeline duration; default 3000. */
  defaultSlideDurationMs?: number;
  /** When a transition has no explicit durationMs or known speed; default 1000. */
  defaultTransitionDurationMs?: number;
  /** Emit transition segments for incoming slide transitions; default true. */
  includeTransitions?: boolean;
  /** 1-based inclusive range into `scenes`; default all slides. */
  startSlide?: number;
  endSlide?: number;
  /** Optional output logical size; default from `scenes[0]`. */
  width?: number;
  height?: number;
}

export type ExportSegmentKind = "slide" | "transition";

export interface ExportSegment {
  kind: ExportSegmentKind;
  /** Slide index being shown (1-based) for slide segments; incoming (to) slide for transitions. */
  slideIndex: number;
  /** For transition segments: outgoing slide index (1-based). */
  fromSlideIndex?: number;
  /** Normalized transition descriptor kind for transition segments ("fade", "morph", ...). */
  transitionKind?: string;
  durationMs: number;
  /** Frame indices covered are [startFrame, startFrame + frameCount). */
  startFrame: number;
  frameCount: number;
  /** Local timeline time of the segment when its first frame starts (ms). */
  startMs: number;
}

export interface ExportFrameInfo {
  frameIndex: number;
  /** Global timeline time in ms = frameIndex * 1000 / fps. */
  timeMs: number;
  segmentIndex: number;
  kind: ExportSegmentKind;
  /** Slide shown (incoming slide for transitions). */
  slideIndex: number;
  /** Outgoing slide for transition segments only. */
  fromSlideIndex?: number;
  /** Clamped local time inside the segment: clamp(timeMs - startMs, 0, durationMs). */
  localTimeMs: number;
  /**
   * Clamped progress 0..1 = durationMs > 0 ? clamp(localTimeMs / durationMs, 0, 1) : 1.
   * For slide segments this is the elapsed fraction of the slide; for
   * transition segments it is the transition blend progress.
   */
  progress: number;
}

export interface ExportPlan {
  fps: number;
  width: number;
  height: number;
  totalFrames: number;
  totalDurationMs: number;
  segments: ExportSegment[];
  /** 1-based positions into the input scenes array that are included, in order. */
  slideIndices: number[];
}

export const DEFAULT_EXPORT_FPS = 30;
export const MIN_EXPORT_FPS = 1;
export const MAX_EXPORT_FPS = 120;
export const DEFAULT_SLIDE_DURATION_MS = 3000;
export const DEFAULT_TRANSITION_DURATION_MS = 1000;

/** OOXML `p:transition/@spd` duration mapping used when durationMs is absent. */
export const TRANSITION_SPEED_DURATION_MS: Readonly<Record<"slow" | "med" | "fast", number>> =
  Object.freeze({ slow: 2000, med: 1000, fast: 500 });

/** Guard against float noise when ceil-ing frame counts (e.g. 333.33... ms). */
const FRAME_EPSILON = 1e-9;

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

function resolveFps(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_EXPORT_FPS;
  return Math.min(MAX_EXPORT_FPS, Math.max(MIN_EXPORT_FPS, Math.round(value)));
}

function resolveSlideDurationMs(scene: SlideScene, defaultMs: number): number {
  const timelineDuration = finitePositive(scene.timeline?.durationMs);
  return timelineDuration ?? defaultMs;
}

function resolveSpeedDurationMs(speed: unknown): number | undefined {
  if (typeof speed !== "string") return undefined;
  const token = speed.trim().toLowerCase();
  if (token === "slow") return TRANSITION_SPEED_DURATION_MS.slow;
  if (token === "med" || token === "medium") return TRANSITION_SPEED_DURATION_MS.med;
  if (token === "fast") return TRANSITION_SPEED_DURATION_MS.fast;
  return undefined;
}

function resolveTransitionDurationMs(
  transition: SceneTransition,
  descriptorDurationMs: number | undefined,
  defaultMs: number,
): number {
  const explicitCandidate =
    descriptorDurationMs !== undefined ? descriptorDurationMs : transition.durationMs;
  if (typeof explicitCandidate === "number" && Number.isFinite(explicitCandidate)) {
    // An explicit finite duration wins; values <= 0 suppress the transition.
    return explicitCandidate > 0 ? explicitCandidate : 0;
  }
  const speedMs = resolveSpeedDurationMs(transition.speed);
  if (speedMs !== undefined) return speedMs;
  return defaultMs;
}

function ceilFrames(timeMs: number, fps: number): number {
  return Math.ceil((timeMs * fps) / 1000 - FRAME_EPSILON);
}

/**
 * Builds a deterministic export plan for `scenes`. Pure: never mutates the
 * input scenes or options. See the module header for duration, rounding and
 * validation semantics.
 */
export function planExport(scenes: readonly SlideScene[], options?: ExportPlanOptions): ExportPlan {
  const list: readonly SlideScene[] = Array.isArray(scenes) ? scenes : [];
  const opts: ExportPlanOptions =
    options !== null && typeof options === "object" ? options : {};
  const fps = resolveFps(opts.fps);
  const defaultSlideDurationMs =
    finitePositive(opts.defaultSlideDurationMs) ?? DEFAULT_SLIDE_DURATION_MS;
  const defaultTransitionDurationMs =
    finitePositive(opts.defaultTransitionDurationMs) ?? DEFAULT_TRANSITION_DURATION_MS;
  const includeTransitions = opts.includeTransitions !== false;
  const count = list.length;
  const first = list[0];
  const width = finitePositive(opts.width) ?? finitePositive(first?.width) ?? 0;
  const height = finitePositive(opts.height) ?? finitePositive(first?.height) ?? 0;

  if (count === 0) {
    return {
      fps,
      width,
      height,
      totalFrames: 0,
      totalDurationMs: 0,
      segments: [],
      slideIndices: [],
    };
  }

  const startSlide = opts.startSlide === undefined ? 1 : opts.startSlide;
  const endSlide = opts.endSlide === undefined ? count : opts.endSlide;
  if (
    !Number.isInteger(startSlide) ||
    !Number.isInteger(endSlide) ||
    startSlide < 1 ||
    endSlide > count ||
    startSlide > endSlide
  ) {
    throw new RangeError(
      `planExport: startSlide/endSlide must be integers with 1 <= startSlide <= endSlide <= ${count} (got startSlide=${String(startSlide)}, endSlide=${String(endSlide)})`,
    );
  }

  const slideIndices: number[] = [];
  const segments: ExportSegment[] = [];
  let cursorMs = 0;

  for (let position = startSlide; position <= endSlide; position++) {
    const scene = list[position - 1];
    if (scene === undefined) {
      throw new RangeError(`planExport: scenes[${position - 1}] is missing`);
    }
    slideIndices.push(position);
    const slideDurationMs = resolveSlideDurationMs(scene, defaultSlideDurationMs);
    segments.push({
      kind: "slide",
      slideIndex: position,
      durationMs: slideDurationMs,
      startFrame: 0,
      frameCount: 0,
      startMs: cursorMs,
    });
    cursorMs += slideDurationMs;

    if (!includeTransitions || position === endSlide) continue;
    const incoming = list[position];
    if (incoming === undefined) continue;
    const transition = incoming.transition;
    const descriptor = describeTransition(transition);
    if (transition === undefined || descriptor === undefined) continue;
    const durationMs = resolveTransitionDurationMs(
      transition,
      descriptor.durationMs,
      defaultTransitionDurationMs,
    );
    if (!(durationMs > 0) || !Number.isFinite(durationMs)) continue;
    segments.push({
      kind: "transition",
      slideIndex: position + 1,
      fromSlideIndex: position,
      transitionKind: descriptor.kind,
      durationMs,
      startFrame: 0,
      frameCount: 0,
      startMs: cursorMs,
    });
    cursorMs += durationMs;
  }

  const totalDurationMs = cursorMs;
  const segmentCount = segments.length;
  const totalFrames = Math.max(ceilFrames(totalDurationMs, fps), segmentCount, 0);

  let startFrame = 0;
  for (let i = 0; i < segmentCount; i++) {
    const segment = segments[i];
    if (segment === undefined) continue;
    let endFrame: number;
    if (i === segmentCount - 1) {
      endFrame = totalFrames;
    } else {
      const remaining = segmentCount - 1 - i;
      const boundaryMs = segment.startMs + segment.durationMs;
      const rawEnd = ceilFrames(boundaryMs, fps);
      const minEnd = startFrame + 1;
      const maxEnd = totalFrames - remaining;
      endFrame = Math.min(Math.max(rawEnd, minEnd), maxEnd);
    }
    segment.startFrame = startFrame;
    segment.frameCount = endFrame - startFrame;
    startFrame = endFrame;
  }

  return {
    fps,
    width,
    height,
    totalFrames,
    totalDurationMs,
    segments,
    slideIndices,
  };
}

/**
 * Returns frame metadata for an integer `frameIndex` in `[0, plan.totalFrames)`,
 * or `undefined` for out-of-range / non-integer indices. Pure and O(log n).
 */
export function frameInfoAt(plan: ExportPlan, frameIndex: number): ExportFrameInfo | undefined {
  if (
    plan === null ||
    typeof plan !== "object" ||
    !Array.isArray(plan.segments) ||
    typeof frameIndex !== "number" ||
    !Number.isInteger(frameIndex) ||
    frameIndex < 0 ||
    frameIndex >= plan.totalFrames
  ) {
    return undefined;
  }

  const segments = plan.segments;
  let lo = 0;
  let hi = segments.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = segments[mid];
    if (candidate === undefined) break;
    if (frameIndex < candidate.startFrame) {
      hi = mid - 1;
    } else if (frameIndex >= candidate.startFrame + candidate.frameCount) {
      lo = mid + 1;
    } else {
      found = mid;
      break;
    }
  }
  if (found < 0) return undefined;

  const segment = segments[found];
  if (segment === undefined) return undefined;
  const timeMs = (frameIndex * 1000) / plan.fps;
  const durationMs = segment.durationMs;
  const localTimeMs = clamp(timeMs - segment.startMs, 0, durationMs);
  const progress =
    durationMs > 0 && Number.isFinite(durationMs)
      ? clamp(localTimeMs / durationMs, 0, 1)
      : 1;

  const info: ExportFrameInfo = {
    frameIndex,
    timeMs,
    segmentIndex: found,
    kind: segment.kind,
    slideIndex: segment.slideIndex,
    localTimeMs,
    progress,
  };
  if (segment.kind === "transition" && segment.fromSlideIndex !== undefined) {
    info.fromSlideIndex = segment.fromSlideIndex;
  }
  return info;
}
