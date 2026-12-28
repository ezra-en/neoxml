import { describe, expect, test } from "bun:test";
import type { SlideTimeline } from "../src/animation/types.ts";
import { frameInfoAt, planExport } from "../src/export/plan.ts";
import type { ExportPlan, ExportPlanOptions } from "../src/export/plan.ts";
import type { SceneTransition, SlideScene } from "../src/scene/types.ts";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

function scene(index: number, overrides: Partial<SlideScene> = {}): SlideScene {
  return {
    index,
    width: 960,
    height: 540,
    pixelsPerEmu: 1 / 9525,
    background: { fill: { type: "solid", color: { r: 255, g: 255, b: 255, a: 1 } } },
    nodes: [],
    warnings: [],
    ...overrides,
  };
}

function timeline(durationMs: number): SlideTimeline {
  return {
    slideIndex: 1,
    hasAnimations: false,
    durationMs,
    tracks: [],
    steps: [],
    warnings: [],
  };
}

function timedScene(
  index: number,
  durationMs: number,
  transition?: SceneTransition,
): SlideScene {
  const s = scene(index, { timeline: timeline(durationMs) });
  if (transition !== undefined) s.transition = transition;
  return s;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function transitionDurationWith(
  transition: SceneTransition | undefined,
  options: ExportPlanOptions = {},
): number | undefined {
  const first = timedScene(1, 1000);
  const second = timedScene(2, 1000, transition);
  const plan = planExport([first, second], options);
  const segment = plan.segments.find((s) => s.kind === "transition");
  return segment?.durationMs;
}

/** Asserts the plan's frame ranges partition [0, totalFrames) and frameInfoAt matches. */
function assertPartition(plan: ExportPlan): void {
  expect(Number.isInteger(plan.totalFrames)).toBe(true);
  expect(plan.totalFrames).toBeGreaterThanOrEqual(0);
  let cursor = 0;
  for (let i = 0; i < plan.segments.length; i++) {
    const segment = plan.segments[i]!;
    expect(Number.isInteger(segment.startFrame)).toBe(true);
    expect(Number.isInteger(segment.frameCount)).toBe(true);
    expect(segment.startFrame).toBe(cursor);
    expect(segment.frameCount).toBeGreaterThanOrEqual(1);
    expect(segment.durationMs).toBeGreaterThan(0);

    for (let f = segment.startFrame; f < segment.startFrame + segment.frameCount; f++) {
      const info = frameInfoAt(plan, f);
      expect(info).toBeDefined();
      if (!info) continue;
      expect(info.frameIndex).toBe(f);
      expect(info.segmentIndex).toBe(i);
      expect(info.kind).toBe(segment.kind);
      expect(info.slideIndex).toBe(segment.slideIndex);
      if (segment.kind === "transition") {
        expect(info.fromSlideIndex).toBe(segment.fromSlideIndex);
      } else {
        expect("fromSlideIndex" in info).toBe(false);
      }
      expect(info.timeMs).toBeCloseTo((f * 1000) / plan.fps, 9);
      const expectedLocal = Math.min(
        segment.durationMs,
        Math.max(0, info.timeMs - segment.startMs),
      );
      expect(info.localTimeMs).toBeCloseTo(expectedLocal, 9);
      expect(info.localTimeMs).toBeGreaterThanOrEqual(0);
      expect(info.localTimeMs).toBeLessThanOrEqual(segment.durationMs + 1e-9);
      expect(info.progress).toBeCloseTo(
        Math.min(1, Math.max(0, info.localTimeMs / segment.durationMs)),
        9,
      );
      expect(info.progress).toBeGreaterThanOrEqual(0);
      expect(info.progress).toBeLessThanOrEqual(1);
    }
    cursor += segment.frameCount;
  }
  expect(cursor).toBe(plan.totalFrames);
  expect(frameInfoAt(plan, -1)).toBeUndefined();
  expect(frameInfoAt(plan, plan.totalFrames)).toBeUndefined();
  expect(frameInfoAt(plan, 1.5)).toBeUndefined();
  expect(frameInfoAt(plan, Number.NaN)).toBeUndefined();
}

// ---------------------------------------------------------------------------
// Basics / frame math
// ---------------------------------------------------------------------------

describe("planExport basics", () => {
  test("30fps defaults: 3 slides -> 270 frames in 90-frame slide segments", () => {
    const scenes = [scene(1), scene(2), scene(3)];
    const plan = planExport(scenes);

    expect(plan).toEqual({
      fps: 30,
      width: 960,
      height: 540,
      totalFrames: 270,
      totalDurationMs: 9000,
      segments: [
        { kind: "slide", slideIndex: 1, durationMs: 3000, startFrame: 0, frameCount: 90, startMs: 0 },
        { kind: "slide", slideIndex: 2, durationMs: 3000, startFrame: 90, frameCount: 90, startMs: 3000 },
        { kind: "slide", slideIndex: 3, durationMs: 3000, startFrame: 180, frameCount: 90, startMs: 6000 },
      ],
      slideIndices: [1, 2, 3],
    });
    assertPartition(plan);
    expect("fromSlideIndex" in plan.segments[0]!).toBe(false);
    expect("transitionKind" in plan.segments[0]!).toBe(false);
  });

  test("24fps uses per-slide timeline duration and falls back to defaultSlideDurationMs", () => {
    const scenes = [
      timedScene(1, 4000),
      timedScene(2, 0),
      scene(3, { timeline: timeline(-100) }),
    ];
    const plan = planExport(scenes, { fps: 24 });

    expect(plan.fps).toBe(24);
    expect(plan.totalDurationMs).toBe(10000);
    expect(plan.totalFrames).toBe(240);
    expect(plan.segments.map((s) => [s.slideIndex, s.durationMs, s.startFrame, s.frameCount, s.startMs])).toEqual([
      [1, 4000, 0, 96, 0],
      [2, 3000, 96, 72, 4000],
      [3, 3000, 168, 72, 7000],
    ]);
    assertPartition(plan);
  });

  test("defaultSlideDurationMs applies to slides without a positive timeline duration", () => {
    const noTimeline = [scene(1), scene(2)];
    const plan = planExport(noTimeline, { defaultSlideDurationMs: 1000 });
    expect(plan.totalDurationMs).toBe(2000);
    expect(plan.totalFrames).toBe(60);
    expect(plan.segments.map((s) => [s.startFrame, s.frameCount, s.startMs])).toEqual([
      [0, 30, 0],
      [30, 30, 1000],
    ]);
    assertPartition(plan);

    const invalidDefaults = [0, -5, Number.NaN, Number.POSITIVE_INFINITY];
    for (const bad of invalidDefaults) {
      const fallback = planExport([scene(1)], { defaultSlideDurationMs: bad });
      expect(fallback.totalDurationMs).toBe(3000);
      expect(fallback.totalFrames).toBe(90);
    }

    const nonFiniteTimeline = planExport(
      [scene(1, { timeline: timeline(Number.NaN) }), scene(2, { timeline: timeline(Number.POSITIVE_INFINITY) })],
      { defaultSlideDurationMs: 500 },
    );
    expect(nonFiniteTimeline.totalDurationMs).toBe(1000);
    expect(nonFiniteTimeline.totalFrames).toBe(30);
    assertPartition(nonFiniteTimeline);
  });

  test("frameInfoAt returns global/local times, progress and optional fields", () => {
    const plan = planExport([scene(1), scene(2), scene(3)]);
    expect(frameInfoAt(plan, 0)).toEqual({
      frameIndex: 0,
      timeMs: 0,
      segmentIndex: 0,
      kind: "slide",
      slideIndex: 1,
      localTimeMs: 0,
      progress: 0,
    });
    expect(frameInfoAt(plan, 45)).toEqual({
      frameIndex: 45,
      timeMs: 1500,
      segmentIndex: 0,
      kind: "slide",
      slideIndex: 1,
      localTimeMs: 1500,
      progress: 0.5,
    });
    expect(frameInfoAt(plan, 90)).toEqual({
      frameIndex: 90,
      timeMs: 3000,
      segmentIndex: 1,
      kind: "slide",
      slideIndex: 2,
      localTimeMs: 0,
      progress: 0,
    });
    const last = frameInfoAt(plan, 269);
    expect(last).toBeDefined();
    expect(last?.segmentIndex).toBe(2);
    expect(last?.slideIndex).toBe(3);
    expect(last?.timeMs).toBeCloseTo((269 * 1000) / 30, 9);
    expect(last?.localTimeMs).toBeCloseTo((269 * 1000) / 30 - 6000, 9);
    expect(last?.progress).toBeCloseTo(((269 * 1000) / 30 - 6000) / 3000, 9);
  });
});

// ---------------------------------------------------------------------------
// Options normalization
// ---------------------------------------------------------------------------

describe("planExport options", () => {
  const oneSecondSlide = () => [timedScene(1, 1000)];

  test("fps is rounded/clamped to 1..120; non-finite defaults to 30", () => {
    expect(planExport(oneSecondSlide(), { fps: 60 }).fps).toBe(60);
    expect(planExport(oneSecondSlide(), { fps: 60 }).totalFrames).toBe(60);
    expect(planExport(oneSecondSlide(), { fps: 29.97 }).fps).toBe(30);
    expect(planExport(oneSecondSlide(), { fps: 23.7 }).fps).toBe(24);
    expect(planExport(oneSecondSlide(), { fps: 1000 }).fps).toBe(120);
    expect(planExport(oneSecondSlide(), { fps: 1000 }).totalFrames).toBe(120);
    expect(planExport(oneSecondSlide(), { fps: 0 }).fps).toBe(1);
    expect(planExport(oneSecondSlide(), { fps: 0 }).totalFrames).toBe(1);
    expect(planExport(oneSecondSlide(), { fps: -30 }).fps).toBe(1);
    expect(planExport(oneSecondSlide(), { fps: Number.NaN }).fps).toBe(30);
    expect(planExport(oneSecondSlide(), { fps: Number.POSITIVE_INFINITY }).fps).toBe(30);
    expect(planExport(oneSecondSlide(), {}).fps).toBe(30);
  });

  test("width/height override independently and fall back to scenes[0] when invalid", () => {
    const scenes = [
      scene(1, { width: 960, height: 540 }),
      scene(2, { width: 1280, height: 720 }),
    ];
    expect(planExport(scenes)).toMatchObject({ width: 960, height: 540 });
    expect(planExport(scenes, { width: 1920 })).toMatchObject({ width: 1920, height: 540 });
    expect(planExport(scenes, { height: 1080 })).toMatchObject({ width: 960, height: 1080 });
    expect(planExport(scenes, { width: 0, height: -1 })).toMatchObject({ width: 960, height: 540 });
    expect(
      planExport(scenes, { width: Number.NaN, height: Number.POSITIVE_INFINITY }),
    ).toMatchObject({ width: 960, height: 540 });
    expect(planExport(scenes, { width: 640, height: 360 })).toMatchObject({
      width: 640,
      height: 360,
    });
  });

  test("empty scenes returns an empty plan without throwing", () => {
    expect(planExport([])).toEqual({
      fps: 30,
      width: 0,
      height: 0,
      totalFrames: 0,
      totalDurationMs: 0,
      segments: [],
      slideIndices: [],
    });
    expect(planExport([], { fps: 1000, width: 1280, height: 720, startSlide: 4 })).toEqual({
      fps: 120,
      width: 1280,
      height: 720,
      totalFrames: 0,
      totalDurationMs: 0,
      segments: [],
      slideIndices: [],
    });
    expect(frameInfoAt(planExport([]), 0)).toBeUndefined();
  });

  test("options object defensively tolerates null/undefined", () => {
    expect(planExport([scene(1)], undefined).totalFrames).toBe(90);
    expect(planExport([scene(1)], null as unknown as ExportPlanOptions).totalFrames).toBe(90);
    expect(planExport([scene(1)], "nope" as unknown as ExportPlanOptions).totalFrames).toBe(90);
  });

  test("planExport is pure (frozen inputs) and JSON-serializable", () => {
    const scenes = [
      timedScene(1, 1500),
      timedScene(2, 2000, { type: "fade", durationMs: 750, direction: "l", raw: { dir: "l" } }),
    ];
    const options: ExportPlanOptions = { fps: 24, defaultSlideDurationMs: 900, width: 1280 };
    deepFreeze(scenes);
    deepFreeze(options);
    const before = JSON.stringify(scenes);
    const plan = planExport(scenes, options);
    expect(JSON.stringify(scenes)).toBe(before);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    assertPartition(plan);
  });
});

// ---------------------------------------------------------------------------
// Slide range
// ---------------------------------------------------------------------------

describe("planExport slide range", () => {
  function deck(): SlideScene[] {
    return [
      timedScene(1, 1000),
      timedScene(2, 1000, { type: "fade" }),
      timedScene(3, 1000, { type: "push" }),
      timedScene(4, 1000, { type: "morph" }),
    ];
  }

  test("full deck emits transitions from each incoming slide", () => {
    const plan = planExport(deck());
    expect(plan.slideIndices).toEqual([1, 2, 3, 4]);
    expect(plan.segments.map((s) => `${s.kind}:${s.slideIndex}${s.kind === "transition" ? ":" + s.transitionKind : ""}`)).toEqual([
      "slide:1",
      "transition:2:fade",
      "slide:2",
      "transition:3:push",
      "slide:3",
      "transition:4:morph",
      "slide:4",
    ]);
    assertPartition(plan);
  });

  test("startSlide/endSlide restrict slides and only emit transitions between included neighbors", () => {
    const plan = planExport(deck(), { startSlide: 2, endSlide: 3 });
    expect(plan.slideIndices).toEqual([2, 3]);
    expect(plan.segments.map((s) => [s.kind, s.slideIndex, s.fromSlideIndex, s.transitionKind, s.startMs])).toEqual([
      ["slide", 2, undefined, undefined, 0],
      ["transition", 3, 2, "push", 1000],
      ["slide", 3, undefined, undefined, 2000],
    ]);
    for (const segment of plan.segments) {
      if (segment.kind === "slide") {
        expect(segment.fromSlideIndex).toBeUndefined();
        expect(segment.transitionKind).toBeUndefined();
      }
    }
    assertPartition(plan);

    const fromThird = planExport(deck(), { startSlide: 3 });
    expect(fromThird.slideIndices).toEqual([3, 4]);
    expect(fromThird.segments[0]).toMatchObject({ kind: "slide", slideIndex: 3, startMs: 0 });
    expect(fromThird.segments.filter((s) => s.kind === "transition").map((s) => s.transitionKind)).toEqual(["morph"]);

    const toSecond = planExport(deck(), { endSlide: 2 });
    expect(toSecond.slideIndices).toEqual([1, 2]);
    expect(toSecond.segments.filter((s) => s.kind === "transition").map((s) => s.transitionKind)).toEqual(["fade"]);

    const single = planExport(deck(), { startSlide: 2, endSlide: 2 });
    expect(single.slideIndices).toEqual([2]);
    expect(single.segments).toHaveLength(1);
    expect(single.segments[0]).toMatchObject({ kind: "slide", slideIndex: 2, startMs: 0, startFrame: 0 });
    expect(single.totalDurationMs).toBe(1000);
    expect(single.totalFrames).toBe(30);
    assertPartition(single);
  });

  test("invalid 1-based ranges throw RangeError", () => {
    const scenes = deck();
    const invalid: Array<Partial<ExportPlanOptions>> = [
      { startSlide: 0 },
      { startSlide: -1 },
      { endSlide: 5 },
      { startSlide: 3, endSlide: 2 },
      { startSlide: 1.5 },
      { endSlide: 2.5 },
      { startSlide: Number.NaN },
      { endSlide: Number.POSITIVE_INFINITY },
    ];
    for (const options of invalid) {
      expect(() => planExport(scenes, options)).toThrow(RangeError);
    }
  });
});

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

describe("planExport transitions", () => {
  test("sequential timeline: slide -> transition -> slide with frame ranges", () => {
    const scenes = [
      timedScene(1, 3000),
      timedScene(2, 2000, { type: "fade" }),
      timedScene(3, 1000, { type: "push", speed: "fast" }),
    ];
    const plan = planExport(scenes);

    // Calibrated speed defaults: fast -> 500 ms (COM pass 3).
    expect(plan.totalDurationMs).toBe(7500);
    expect(plan.totalFrames).toBe(225);
    expect(plan.segments).toEqual([
      { kind: "slide", slideIndex: 1, durationMs: 3000, startFrame: 0, frameCount: 90, startMs: 0 },
      { kind: "transition", slideIndex: 2, fromSlideIndex: 1, transitionKind: "fade", durationMs: 1000, startFrame: 90, frameCount: 30, startMs: 3000 },
      { kind: "slide", slideIndex: 2, durationMs: 2000, startFrame: 120, frameCount: 60, startMs: 4000 },
      { kind: "transition", slideIndex: 3, fromSlideIndex: 2, transitionKind: "push", durationMs: 500, startFrame: 180, frameCount: 15, startMs: 6000 },
      { kind: "slide", slideIndex: 3, durationMs: 1000, startFrame: 195, frameCount: 30, startMs: 6500 },
    ]);
    assertPartition(plan);

    expect(frameInfoAt(plan, 105)).toEqual({
      frameIndex: 105,
      timeMs: 3500,
      segmentIndex: 1,
      kind: "transition",
      slideIndex: 2,
      fromSlideIndex: 1,
      localTimeMs: 500,
      progress: 0.5,
    });
    expect(frameInfoAt(plan, 90)).toMatchObject({
      segmentIndex: 1,
      kind: "transition",
      slideIndex: 2,
      fromSlideIndex: 1,
      localTimeMs: 0,
      progress: 0,
    });
    expect(frameInfoAt(plan, 119)).toMatchObject({ segmentIndex: 1, kind: "transition" });
    const lastTransitionFrame = frameInfoAt(plan, 119);
    expect(lastTransitionFrame?.localTimeMs).toBeCloseTo((119 * 1000) / 30 - 3000, 9);
    expect(lastTransitionFrame?.progress).toBeCloseTo(((119 * 1000) / 30 - 3000) / 1000, 9);
    expect(frameInfoAt(plan, 120)).toEqual({
      frameIndex: 120,
      timeMs: 4000,
      segmentIndex: 2,
      kind: "slide",
      slideIndex: 2,
      localTimeMs: 0,
      progress: 0,
    });
    expect(frameInfoAt(plan, 180)).toMatchObject({
      segmentIndex: 3,
      kind: "transition",
      slideIndex: 3,
      fromSlideIndex: 2,
      localTimeMs: 0,
      progress: 0,
    });
    const firstSlide3Frame = frameInfoAt(plan, 195);
    expect(firstSlide3Frame).toMatchObject({
      segmentIndex: 4,
      kind: "slide",
      slideIndex: 3,
    });
    expect(firstSlide3Frame?.localTimeMs).toBeCloseTo(
      (195 * 1000) / 30 - 6500,
      9,
    );
    expect(firstSlide3Frame?.progress).toBeCloseTo(
      ((195 * 1000) / 30 - 6500) / 1000,
      9,
    );
  });

  test("transition duration precedence: explicit durationMs, speed mapping, default", () => {
    // Calibrated speed defaults from COM pass 3: slow 1000, med 750, fast 500.
    expect(transitionDurationWith({ type: "fade", speed: "slow" })).toBe(1000);
    expect(transitionDurationWith({ type: "fade", speed: "SLOW" })).toBe(1000);
    expect(transitionDurationWith({ type: "fade", speed: " slow " })).toBe(1000);
    expect(transitionDurationWith({ type: "fade", speed: "med" })).toBe(750);
    expect(transitionDurationWith({ type: "fade", speed: "medium" })).toBe(750);
    expect(transitionDurationWith({ type: "fade", speed: "MED" })).toBe(750);
    expect(transitionDurationWith({ type: "fade", speed: "fast" })).toBe(500);
    expect(transitionDurationWith({ type: "fade", speed: "Fast" })).toBe(500);

    // Unknown/missing speed falls back to defaultTransitionDurationMs.
    expect(transitionDurationWith({ type: "fade", speed: "turbo" }, { defaultTransitionDurationMs: 750 })).toBe(750);
    expect(transitionDurationWith({ type: "fade" }, { defaultTransitionDurationMs: 750 })).toBe(750);
    expect(transitionDurationWith({ type: "fade", speed: "" }, { defaultTransitionDurationMs: 750 })).toBe(750);
    expect(transitionDurationWith({ type: "fade", speed: "turbo" })).toBe(1000);

    // Speed mapping beats defaultTransitionDurationMs.
    expect(transitionDurationWith({ type: "fade", speed: "slow" }, { defaultTransitionDurationMs: 750 })).toBe(1000);

    // Invalid defaultTransitionDurationMs falls back to 1000.
    for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(transitionDurationWith({ type: "fade" }, { defaultTransitionDurationMs: bad })).toBe(1000);
    }

    // Explicit finite durationMs wins over speed and default.
    expect(transitionDurationWith({ type: "fade", speed: "slow", durationMs: 1234 })).toBe(1234);
    expect(transitionDurationWith({ type: "fade", speed: "slow", durationMs: 1234 }, { defaultTransitionDurationMs: 750 })).toBe(1234);

    // Explicit <= 0 suppresses the transition even when a speed is present.
    expect(transitionDurationWith({ type: "fade", speed: "slow", durationMs: 0 })).toBeUndefined();
    expect(transitionDurationWith({ type: "fade", speed: "slow", durationMs: -5 })).toBeUndefined();

    // Non-finite durationMs is ignored in favor of speed / default.
    expect(transitionDurationWith({ type: "fade", speed: "slow", durationMs: Number.NaN })).toBe(1000);
    expect(transitionDurationWith({ type: "fade", speed: "slow", durationMs: Number.POSITIVE_INFINITY })).toBe(1000);
    expect(transitionDurationWith({ type: "fade", durationMs: Number.NaN }, { defaultTransitionDurationMs: 750 })).toBe(750);
  });

  test("suppressed, none, and disabled transitions are hard cuts with contiguous slide segments", () => {
    const cases: Array<{ transition?: SceneTransition; options?: ExportPlanOptions }> = [
      { transition: { type: "fade", durationMs: 0 } },
      { transition: { type: "fade", durationMs: -1 } },
      { transition: { type: "none", durationMs: 500 } },
      { transition: { type: "", durationMs: 500 } },
      { transition: { type: "fade" }, options: { includeTransitions: false } },
      { transition: { type: "fade", durationMs: 0 }, options: { includeTransitions: false } },
      { transition: undefined },
    ];
    for (const { transition, options } of cases) {
      const plan = planExport(
        [timedScene(1, 1000), timedScene(2, 1000, transition)],
        { fps: 30, ...options },
      );
      expect(plan.segments).toEqual([
        { kind: "slide", slideIndex: 1, durationMs: 1000, startFrame: 0, frameCount: 30, startMs: 0 },
        { kind: "slide", slideIndex: 2, durationMs: 1000, startFrame: 30, frameCount: 30, startMs: 1000 },
      ]);
      expect(plan.totalDurationMs).toBe(2000);
      expect(plan.totalFrames).toBe(60);
      assertPartition(plan);
    }

    // includeTransitions: true is the default and still emits.
    expect(
      transitionDurationWith({ type: "fade", durationMs: 500 }, { includeTransitions: true }),
    ).toBe(500);
  });

  test("transitionKind is the normalized descriptor kind", () => {
    const scenes = [
      timedScene(1, 1000),
      timedScene(2, 1000, { type: "p159:morph" }),
      timedScene(3, 1000, { type: "CrossFade" }),
      timedScene(4, 1000, { type: "p14:ripple" }),
      timedScene(5, 1000, { type: "cut" }),
      timedScene(6, 1000, { type: "cube", speed: "medium" }),
    ];
    const plan = planExport(scenes);
    const transitions = plan.segments.filter((s) => s.kind === "transition");
    expect(transitions.map((s) => [s.transitionKind, s.fromSlideIndex, s.slideIndex])).toEqual([
      ["morph", 1, 2],
      ["fade", 2, 3],
      ["ripple", 3, 4],
      ["cut", 4, 5],
      ["cube", 5, 6],
    ]);
    expect(transitions.map((s) => s.durationMs)).toEqual([1000, 1000, 1000, 1000, 750]);
    assertPartition(plan);

    // "cut" is an explicit transition kind, not a missing transition.
    const cut = planExport([
      timedScene(1, 1000),
      timedScene(2, 1000, { type: "cut", durationMs: 0 }),
    ]);
    expect(cut.segments.some((s) => s.kind === "transition")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Rounding / edge cases
// ---------------------------------------------------------------------------

describe("planExport frame rounding", () => {
  test("ceil boundaries with clamping partition non-divisible durations", () => {
    // 24 fps, three 100ms slides: 2.4 frames each, total 7.2 -> 8 frames.
    const plan = planExport(
      [timedScene(1, 100), timedScene(2, 100), timedScene(3, 100)],
      { fps: 24 },
    );
    expect(plan.totalDurationMs).toBe(300);
    expect(plan.totalFrames).toBe(8);
    expect(plan.segments.map((s) => [s.startFrame, s.frameCount, s.startMs])).toEqual([
      [0, 3, 0],
      [3, 2, 100],
      [5, 3, 200],
    ]);
    assertPartition(plan);

    expect(frameInfoAt(plan, 2)).toMatchObject({ segmentIndex: 0, slideIndex: 1 });
    expect(frameInfoAt(plan, 2)?.localTimeMs).toBeCloseTo(2000 / 24, 9);
    expect(frameInfoAt(plan, 2)?.progress).toBeCloseTo(2000 / 24 / 100, 9);
    expect(frameInfoAt(plan, 3)).toMatchObject({ segmentIndex: 1, slideIndex: 2 });
    expect(frameInfoAt(plan, 3)?.localTimeMs).toBeCloseTo(3000 / 24 - 100, 9);
    expect(frameInfoAt(plan, 3)?.progress).toBeCloseTo((3000 / 24 - 100) / 100, 9);
    expect(frameInfoAt(plan, 5)).toMatchObject({ segmentIndex: 2, slideIndex: 3 });
    expect(frameInfoAt(plan, 5)?.localTimeMs).toBeCloseTo(5000 / 24 - 200, 9);
    expect(frameInfoAt(plan, 7)?.localTimeMs).toBeCloseTo(7000 / 24 - 200, 9);
  });

  test("1/3-second slides do not over-count frames from floating-point noise", () => {
    const third = 1000 / 3; // 333.3333333333333; three sum to 999.9999999999999
    const plan = planExport(
      [timedScene(1, third), timedScene(2, third), timedScene(3, third)],
      { fps: 30 },
    );
    expect(plan.totalFrames).toBe(30);
    expect(plan.segments.map((s) => [s.startFrame, s.frameCount])).toEqual([
      [0, 10],
      [10, 10],
      [20, 10],
    ]);
    assertPartition(plan);
  });

  test("odd fps / transition durations still partition exactly", () => {
    const scenes = [
      timedScene(1, 1100),
      timedScene(2, 1300, { type: "fade", speed: "fast" }),
      timedScene(3, 700, { type: "push", durationMs: 333 }),
    ];
    for (const fps of [24, 25, 29.97, 30, 60]) {
      const plan = planExport(scenes, { fps });
      expect(plan.totalDurationMs).toBe(1100 + 500 + 1300 + 333 + 700);
      assertPartition(plan);
      const last = plan.segments[plan.segments.length - 1]!;
      expect(last.startFrame + last.frameCount).toBe(plan.totalFrames);
      expect(plan.totalFrames).toBeGreaterThanOrEqual(
        Math.ceil((plan.totalDurationMs * plan.fps) / 1000) - 1,
      );
    }
  });

  test("segments shorter than one frame each get at least one frame", () => {
    const scenes = Array.from({ length: 10 }, (_, i) => timedScene(i + 1, 1));
    const plan = planExport(scenes, { fps: 30 });
    expect(plan.totalDurationMs).toBe(10);
    expect(plan.totalFrames).toBe(10);
    expect(plan.segments.every((s) => s.frameCount === 1)).toBe(true);
    expect(plan.segments.map((s) => s.startFrame)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assertPartition(plan);

    // Frame 5 is at 166.67ms, far past segment 5 (1ms); local time clamps.
    const info = frameInfoAt(plan, 5);
    expect(info).toMatchObject({ segmentIndex: 5, slideIndex: 6, localTimeMs: 1, progress: 1 });
    expect(info?.timeMs).toBeCloseTo((5 * 1000) / 30, 9);

    const twoSlides = planExport([timedScene(1, 10), timedScene(2, 10)], { fps: 24 });
    expect(twoSlides.totalFrames).toBe(2);
    expect(twoSlides.segments.map((s) => [s.startFrame, s.frameCount])).toEqual([
      [0, 1],
      [1, 1],
    ]);
    assertPartition(twoSlides);
    const clamped = frameInfoAt(twoSlides, 1);
    expect(clamped?.localTimeMs).toBe(10);
    expect(clamped?.progress).toBe(1);
  });

  test("tiny trailing segments force boundaries earlier without breaking coverage", () => {
    const plan = planExport(
      [timedScene(1, 1000), timedScene(2, 10), timedScene(3, 10), timedScene(4, 10)],
      { fps: 30 },
    );
    expect(plan.totalDurationMs).toBe(1030);
    expect(plan.totalFrames).toBe(31);
    expect(plan.segments.map((s) => [s.startFrame, s.frameCount])).toEqual([
      [0, 28],
      [28, 1],
      [29, 1],
      [30, 1],
    ]);
    assertPartition(plan);
    const frame27 = frameInfoAt(plan, 27);
    expect(frame27).toMatchObject({ segmentIndex: 0, slideIndex: 1 });
    expect(frame27?.localTimeMs).toBeCloseTo(900, 9);
    // Frame 28 (933.33ms) is forced into segment 1 which starts at 1000ms.
    expect(frameInfoAt(plan, 28)).toMatchObject({
      segmentIndex: 1,
      slideIndex: 2,
      localTimeMs: 0,
      progress: 0,
    });
  });
});
