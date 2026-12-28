import { describe, expect, test } from "bun:test";
import type { Ctx2D } from "../src/render/canvas2d.ts";
import {
  CANVAS2D_SUPPORTED_KINDS,
  CANVAS2D_TRANSITION_CAPABILITIES,
  blendFadeRgba,
  drawFrame,
  renderTransition2D,
} from "../src/render/canvas2d-transition.ts";
import type { SceneTransition } from "../src/scene/types.ts";
import {
  FADE_BLEND_GAMMA,
  TIER0_KINDS,
  TIER1_KINDS,
  TIER2_KINDS,
  TIER3_KINDS,
  TRANSITION_SPEED_DURATIONS,
  WIPE_FEATHER_FULL_WIDTH_RATIO,
  classifyTransition,
  describeTransition,
  fadeGammaBlendChannel,
  normalizeTransitionKind,
  resolveTransitionSpeedDurationMs,
  transitionEasedProgress,
  transitionEasing,
} from "../src/transition/describe.ts";
import type {
  TransitionDescriptor,
  TransitionFrameSource,
  TransitionRenderOptions,
  TransitionRenderResult,
  TransitionRequest,
  TransitionTier,
} from "../src/transition/types.ts";

// ---------------------------------------------------------------------------
// Recording mock 2D context (same style as render.test.ts)
// ---------------------------------------------------------------------------

type Matrix = [number, number, number, number, number, number];

interface RecordedCall {
  op: string;
  args: unknown[];
  alpha: number;
  composite: string;
  matrix: Matrix;
  clipDepth: number;
  fillStyle: unknown;
}

interface MockSnapshot {
  alpha: number;
  composite: string;
  matrix: Matrix;
  clipDepth: number;
  fillStyle: unknown;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

class MockGradient {
  readonly stops: Array<{ offset: number; color: string }> = [];
  constructor(
    readonly x0: number,
    readonly y0: number,
    readonly x1: number,
    readonly y1: number,
  ) {}

  addColorStop(offset: number, color: string): void {
    this.stops.push({ offset, color });
  }
}

class MockCtx {
  globalAlpha = 1;
  globalCompositeOperation = "source-over";
  fillStyle: unknown = "#000000";
  matrix: Matrix = [...IDENTITY];
  clipDepth = 0;
  calls: RecordedCall[] = [];
  gradients: MockGradient[] = [];
  #stack: MockSnapshot[] = [];

  get depth(): number {
    return this.#stack.length;
  }

  #record(op: string, args: unknown[]): void {
    this.calls.push({
      op,
      args,
      alpha: this.globalAlpha,
      composite: this.globalCompositeOperation,
      matrix: [...this.matrix],
      clipDepth: this.clipDepth,
      fillStyle: this.fillStyle,
    });
  }

  save(): void {
    this.#stack.push({
      alpha: this.globalAlpha,
      composite: this.globalCompositeOperation,
      matrix: [...this.matrix],
      clipDepth: this.clipDepth,
      fillStyle: this.fillStyle,
    });
    this.#record("save", []);
  }

  restore(): void {
    const state = this.#stack.pop();
    if (state !== undefined) {
      this.globalAlpha = state.alpha;
      this.globalCompositeOperation = state.composite;
      this.matrix = state.matrix;
      this.clipDepth = state.clipDepth;
      this.fillStyle = state.fillStyle;
    }
    this.#record("restore", []);
  }

  translate(x: number, y: number): void {
    const m = this.matrix;
    this.matrix = [
      m[0],
      m[1],
      m[2],
      m[3],
      m[4] + m[0] * x + m[2] * y,
      m[5] + m[1] * x + m[3] * y,
    ];
    this.#record("translate", [x, y]);
  }

  scale(x: number, y: number): void {
    const m = this.matrix;
    this.matrix = [m[0] * x, m[1] * x, m[2] * y, m[3] * y, m[4], m[5]];
    this.#record("scale", [x, y]);
  }

  beginPath(): void {
    this.#record("beginPath", []);
  }
  closePath(): void {
    this.#record("closePath", []);
  }
  moveTo(x: number, y: number): void {
    this.#record("moveTo", [x, y]);
  }
  lineTo(x: number, y: number): void {
    this.#record("lineTo", [x, y]);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.#record("rect", [x, y, w, h]);
  }
  arc(...args: number[]): void {
    this.#record("arc", args);
  }
  clip(): void {
    this.clipDepth++;
    this.#record("clip", []);
  }
  drawImage(...args: unknown[]): void {
    this.#record("drawImage", args);
  }
  createLinearGradient(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): MockGradient {
    const gradient = new MockGradient(x0, y0, x1, y1);
    this.gradients.push(gradient);
    this.#record("createLinearGradient", [x0, y0, x1, y1]);
    return gradient;
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.#record("fillRect", [x, y, w, h]);
  }
  /** Test-only marker emitted by draw-callback frame sources. */
  mark(label: string): void {
    this.#record("mark", [label]);
  }
}

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

const W = 960;
const H = 540;
const SOURCE_W = 480;
const SOURCE_H = 270;

const FROM_IMAGE = { id: "from-image" } as unknown as CanvasImageSource;
const TO_IMAGE = { id: "to-image" } as unknown as CanvasImageSource;

function imageSource(
  image: CanvasImageSource,
  width = SOURCE_W,
  height = SOURCE_H,
): TransitionFrameSource {
  return { width, height, image };
}

function drawSource(
  label: string,
  width = SOURCE_W,
  height = SOURCE_H,
): TransitionFrameSource {
  return {
    width,
    height,
    draw: (ctx) => {
      (ctx as unknown as MockCtx).mark(label);
    },
  };
}

interface RequestOptions {
  direction?: string;
  raw?: Record<string, string>;
  from?: TransitionFrameSource;
  to?: TransitionFrameSource;
  width?: number;
  height?: number;
  tier?: TransitionTier;
}

function makeRequest(
  kind: string,
  progress: number,
  opts: RequestOptions = {},
): TransitionRequest {
  const descriptor: TransitionDescriptor = {
    kind,
    tier: opts.tier ?? classifyTransition(kind),
  };
  if (opts.direction !== undefined) descriptor.direction = opts.direction;
  if (opts.raw !== undefined) descriptor.raw = opts.raw;
  return {
    effect: descriptor,
    progress,
    width: opts.width ?? W,
    height: opts.height ?? H,
    from: opts.from ?? imageSource(FROM_IMAGE),
    to: opts.to ?? imageSource(TO_IMAGE),
  };
}

function run(
  request: TransitionRequest,
  options?: TransitionRenderOptions,
  ctx: MockCtx = new MockCtx(),
): { ctx: MockCtx; result: TransitionRenderResult } {
  const result = renderTransition2D(ctx as unknown as Ctx2D, request, options);
  return { ctx, result };
}

function callsOf(ctx: MockCtx, ...ops: string[]): RecordedCall[] {
  return ctx.calls.filter((call) => ops.includes(call.op));
}

function images(ctx: MockCtx): unknown[] {
  return callsOf(ctx, "drawImage").map((call) => call.args[0]);
}

function marks(ctx: MockCtx): string[] {
  return callsOf(ctx, "mark").map((call) => call.args[0] as string);
}

function rectArgs(ctx: MockCtx): unknown[][] {
  return callsOf(ctx, "rect").map((call) => call.args);
}

function expectBalanced(ctx: MockCtx): void {
  expect(callsOf(ctx, "save").length).toBe(callsOf(ctx, "restore").length);
  expect(ctx.depth).toBe(0);
  expect(ctx.clipDepth).toBe(0);
}

function expectClean(
  ctx: MockCtx,
  alpha = 1,
  composite = "source-over",
): void {
  expectBalanced(ctx);
  expect(ctx.globalAlpha).toBeCloseTo(alpha, 10);
  expect(ctx.globalCompositeOperation).toBe(composite);
  expect(ctx.matrix).toEqual(IDENTITY);
}

function expectClose(actual: unknown, expected: number, digits = 6): void {
  expect(typeof actual).toBe("number");
  expect(actual as number).toBeCloseTo(expected, digits);
}

// ---------------------------------------------------------------------------
// Classification + descriptor
// ---------------------------------------------------------------------------

describe("classifyTransition / normalizeTransitionKind", () => {
  const tierCases: Array<[string[], TransitionTier]> = [
    [
      [
        "cut",
        "fade",
        "push",
        "wipe",
        "split",
        "cover",
        "uncover",
        "randomBar",
        "randomBars",
        "blinds",
        "dissolve",
        "shape",
        "circle",
        "diamond",
        "plus",
        "wheel",
        "wedge",
        "strips",
        "comb",
        "newsflash",
        "random",
        "flash",
      ],
      0,
    ],
    [["morph", "flip", "pan", "reveal", "zoom", "fadedZoom"], 1],
    [
      [
        "cube",
        "rotate",
        "orbit",
        "gallery",
        "conveyor",
        "ferrisWheel",
        "doors",
        "window",
        "prism",
        "switch",
        "airplane",
        "origami",
        "prestige",
        "checker",
        "checkerboard",
      ],
      2,
    ],
    [
      [
        "ripple",
        "honeycomb",
        "vortex",
        "glitter",
        "shred",
        "fracture",
        "crush",
        "peelOff",
        "pageCurl",
        "drape",
        "curtains",
        "wind",
        "fallOver",
        "flythrough",
      ],
      3,
    ],
  ];

  for (const [names, tier] of tierCases) {
    test(`tier ${tier}: ${names.join(", ")}`, () => {
      for (const name of names) {
        expect(classifyTransition(name)).toBe(tier);
        // Casing and surrounding whitespace never change the tier.
        expect(classifyTransition(`  ${name.toUpperCase()}  `)).toBe(tier);
      }
    });
  }

  test("exported tier sets contain canonical names", () => {
    expect(TIER0_KINDS.has("fade")).toBe(true);
    expect(TIER0_KINDS.has("randombar")).toBe(true);
    expect(TIER0_KINDS.has("shape")).toBe(true);
    expect(TIER1_KINDS.has("morph")).toBe(true);
    expect(TIER1_KINDS.has("pan")).toBe(true);
    expect(TIER2_KINDS.has("ferriswheel")).toBe(true);
    expect(TIER2_KINDS.has("cube")).toBe(true);
    // COM pass 1: checker is a 3D tile-flip, not a flat 2D mask.
    expect(TIER0_KINDS.has("checker")).toBe(false);
    expect(TIER2_KINDS.has("checker")).toBe(true);
    expect(TIER3_KINDS.has("pagecurl")).toBe(true);
    expect(TIER3_KINDS.has("fallover")).toBe(true);
    expect(TIER0_KINDS.has("fade")).toBe(true);
  });

  test("qualified / namespaced names strip prefixes", () => {
    expect(classifyTransition("p159:morph")).toBe(1);
    expect(classifyTransition("p14:ripple")).toBe(3);
    expect(classifyTransition("P14:FerrisWheel")).toBe(2);
    expect(classifyTransition("p:push")).toBe(0);
    expect(classifyTransition("p14:pageCurl")).toBe(3);
    expect(classifyTransition("p14:peelOff")).toBe(3);
    expect(classifyTransition("p14:fallOver")).toBe(3);
    expect(classifyTransition("{ns}cube")).toBe(2);
    expect(classifyTransition("ns:p14:vortex")).toBe(3);
  });

  test("aliases and separator variants normalize", () => {
    expect(normalizeTransitionKind("p159:morph")).toBe("morph");
    expect(normalizeTransitionKind("P14:FerrisWheel")).toBe("ferriswheel");
    expect(normalizeTransitionKind("p14:randomBar")).toBe("randombar");
    expect(normalizeTransitionKind("randomBars")).toBe("randombar");
    expect(normalizeTransitionKind("checkerboard")).toBe("checker");
    expect(normalizeTransitionKind("Cross-Fade")).toBe("fade");
    expect(normalizeTransitionKind("cross dissolve")).toBe("dissolve");
    expect(normalizeTransitionKind("page_curl")).toBe("pagecurl");
    expect(normalizeTransitionKind("ferris wheel")).toBe("ferriswheel");
    expect(normalizeTransitionKind("pull")).toBe("uncover");
    expect(normalizeTransitionKind("conveyorBelt")).toBe("conveyor");
    expect(normalizeTransitionKind("fadedZoom")).toBe("zoom");
    expect(normalizeTransitionKind("  ")).toBe("");
    expect(normalizeTransitionKind("")).toBe("");

    expect(classifyTransition("random-bars")).toBe(0);
    expect(classifyTransition("ferris wheel")).toBe(2);
    expect(classifyTransition("checker-board")).toBe(2);
  });

  test("unknown and empty names conservatively classify as Tier 0", () => {
    expect(classifyTransition("totallyMadeUpEffect")).toBe(0);
    expect(classifyTransition("")).toBe(0);
    expect(classifyTransition("p14:unknownThing")).toBe(0);
    expect(classifyTransition("none")).toBe(0);
  });
});

describe("describeTransition", () => {
  test("returns undefined for missing / empty / none transitions", () => {
    expect(describeTransition(undefined)).toBeUndefined();
    expect(describeTransition({ type: "none" })).toBeUndefined();
    expect(describeTransition({ type: "" })).toBeUndefined();
    expect(describeTransition({ type: "   " })).toBeUndefined();
  });

  test("minimal descriptor only includes kind and tier", () => {
    expect(describeTransition({ type: "p14:ripple" })).toEqual({
      kind: "ripple",
      tier: 3,
    });
    expect(describeTransition({ type: "fade" })).toEqual({
      kind: "fade",
      tier: 0,
    });
  });

  test("full descriptor maps fields, option and raw attributes", () => {
    const transition: SceneTransition = {
      type: "p159:morph",
      speed: "slow",
      durationMs: 800,
      direction: "l",
      raw: { option: "byWord", dir: "l" },
    };
    const descriptor = describeTransition(transition);
    expect(descriptor).toEqual({
      kind: "morph",
      tier: 1,
      speed: "slow",
      durationMs: 800,
      direction: "l",
      option: "byWord",
      raw: { option: "byWord", dir: "l" },
    });
    // raw is copied, not shared.
    expect(descriptor?.raw).not.toBe(transition.raw);
  });

  test("reads namespaced option / dir from raw", () => {
    expect(
      describeTransition({
        type: "morph",
        raw: { "p159:option": "byChar" },
      }),
    ).toEqual({
      kind: "morph",
      tier: 1,
      option: "byChar",
      raw: { "p159:option": "byChar" },
    });

    expect(
      describeTransition({
        type: "split",
        direction: "out",
        raw: { orient: "vert", dir: "out" },
      }),
    ).toEqual({
      kind: "split",
      tier: 0,
      direction: "out",
      raw: { orient: "vert", dir: "out" },
    });

    // Direction falls back to raw.dir / raw.orient when unset.
    expect(
      describeTransition({ type: "wipe", raw: { dir: "r" } }),
    ).toEqual({
      kind: "wipe",
      tier: 0,
      direction: "r",
      raw: { dir: "r" },
    });
    expect(
      describeTransition({ type: "blinds", raw: { orient: "vert" } }),
    ).toEqual({
      kind: "blinds",
      tier: 0,
      direction: "vert",
      raw: { orient: "vert" },
    });
  });

  test("aliases and options are reflected in kind/tier", () => {
    expect(describeTransition({ type: "randomBars", raw: { dir: "vert" } })).toEqual({
      kind: "randombar",
      tier: 0,
      direction: "vert",
      raw: { dir: "vert" },
    });
    expect(describeTransition({ type: "checkerboard" })).toEqual({
      kind: "checker",
      tier: 2,
    });
    expect(describeTransition({ type: "pull", raw: { dir: "l" } })).toEqual({
      kind: "uncover",
      tier: 0,
      direction: "l",
      raw: { dir: "l" },
    });
  });

  test("invalid optional values are omitted", () => {
    const descriptor = describeTransition({
      type: "fade",
      speed: "  ",
      durationMs: Number.NaN,
      raw: {},
    });
    expect(descriptor).toEqual({ kind: "fade", tier: 0 });
    expect(descriptor?.speed).toBeUndefined();
    expect(descriptor?.durationMs).toBeUndefined();
    expect(descriptor?.raw).toBeUndefined();
  });

  test("speed defaults populate durationMs when no explicit p14:dur", () => {
    // com-fidelity pass 3: PowerPoint COM SlideShowTransition.Duration
    // reports exact defaults slow=1.0s, med=0.75s, fast=0.5s.
    expect(TRANSITION_SPEED_DURATIONS).toEqual({
      slow: 1000,
      med: 750,
      fast: 500,
    });
    expect(describeTransition({ type: "push", speed: "slow" })).toEqual({
      kind: "push",
      tier: 0,
      speed: "slow",
      durationMs: 1000,
    });
    expect(describeTransition({ type: "fade", speed: "slow" })?.durationMs).toBe(1000);
    expect(describeTransition({ type: "fade", speed: "MED" })?.durationMs).toBe(750);
    expect(describeTransition({ type: "fade", speed: "medium" })?.durationMs).toBe(750);
    expect(describeTransition({ type: "fade", speed: " Fast " })?.durationMs).toBe(500);

    // Explicit p14:dur / durationMs wins over speed, including 0.
    expect(
      describeTransition({ type: "fade", speed: "slow", durationMs: 700 })
        ?.durationMs,
    ).toBe(700);
    expect(
      describeTransition({ type: "fade", speed: "slow", durationMs: 0 })
        ?.durationMs,
    ).toBe(0);
    expect(
      describeTransition({
        type: "fade",
        speed: "slow",
        raw: { "p14:dur": "1234" },
      }),
    ).toEqual({
      kind: "fade",
      tier: 0,
      speed: "slow",
      durationMs: 1234,
      raw: { "p14:dur": "1234" },
    });
    expect(
      describeTransition({ type: "fade", raw: { dur: "45" } })?.durationMs,
    ).toBe(45);

    // Unknown / missing speed omits durationMs (export planner fallback works).
    expect(describeTransition({ type: "fade", speed: "turbo" })).toEqual({
      kind: "fade",
      tier: 0,
      speed: "turbo",
    });
    expect(describeTransition({ type: "fade" })?.durationMs).toBeUndefined();
    expect(describeTransition({ type: "fade", durationMs: Number.NaN, speed: "fast" }))
      .toEqual({
        kind: "fade",
        tier: 0,
        speed: "fast",
        durationMs: 500,
      });
    expect(resolveTransitionSpeedDurationMs("slow")).toBe(1000);
    expect(resolveTransitionSpeedDurationMs("medium")).toBe(750);
    expect(resolveTransitionSpeedDurationMs("fast")).toBe(500);
    expect(resolveTransitionSpeedDurationMs("turbo")).toBeUndefined();
    expect(resolveTransitionSpeedDurationMs(undefined)).toBeUndefined();
  });
});

describe("transition calibration helpers", () => {
  test("easing: smoothstep for fade/push, linear for wipe/cut and others", () => {
    expect(transitionEasing("fade")).toBe("smoothstep");
    expect(transitionEasing("Cross-Fade")).toBe("smoothstep");
    expect(transitionEasing("p14:push")).toBe("smoothstep");
    expect(transitionEasing("wipe")).toBe("linear");
    expect(transitionEasing("cut")).toBe("linear");
    expect(transitionEasing("split")).toBe("linear");

    // smoothstep(p) = p^2 (3 - 2p); exact endpoints and midpoint.
    expect(transitionEasedProgress("fade", 0)).toBe(0);
    expect(transitionEasedProgress("fade", 0.25)).toBeCloseTo(0.15625, 12);
    expect(transitionEasedProgress("fade", 0.5)).toBe(0.5);
    expect(transitionEasedProgress("fade", 0.75)).toBeCloseTo(0.84375, 12);
    expect(transitionEasedProgress("fade", 1)).toBe(1);
    expect(transitionEasedProgress("push", 0.25)).toBeCloseTo(0.15625, 12);
    for (const kind of ["wipe", "cut", "split", "cover", "uncover"]) {
      for (const p of [0, 0.25, 0.5, 0.75, 1]) {
        expect(transitionEasedProgress(kind, p)).toBe(p);
      }
    }
    // Non-finite / out-of-range values clamp like the renderer.
    expect(transitionEasedProgress("fade", Number.NaN)).toBe(0);
    expect(transitionEasedProgress("fade", -1)).toBe(0);
    expect(transitionEasedProgress("fade", 2)).toBe(1);
    expect(transitionEasedProgress("wipe", Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("wipe feather constant and fade gamma blend helper", () => {
    expect(WIPE_FEATHER_FULL_WIDTH_RATIO).toBe(0.59);
    // Linear ramp 10-90% feather ~= 0.8 * full width = 47.2% of slide.
    expect(WIPE_FEATHER_FULL_WIDTH_RATIO * 0.8).toBeCloseTo(0.472, 6);

    expect(FADE_BLEND_GAMMA).toBeCloseTo(1.6, 12);
    // gamma = 1 is the linear sRGB crossfade.
    expect(fadeGammaBlendChannel(0.2, 0.8, 0.25, 1)).toBeCloseTo(0.35, 12);
    // Endpoints exact and clamped.
    expect(fadeGammaBlendChannel(0.2, 0.8, 0)).toBe(0.2);
    expect(fadeGammaBlendChannel(0.2, 0.8, 1)).toBe(0.8);
    expect(fadeGammaBlendChannel(-1, 2, 0.5)).toBeCloseTo(
      Math.pow(0.5, 1 / 1.6),
      12,
    );
    // At p = 0.5 gamma 1.6 gives a brighter midpoint than linear sRGB.
    const linearMid = fadeGammaBlendChannel(0.2, 0.8, 0.5, 1);
    const gammaMid = fadeGammaBlendChannel(0.2, 0.8, 0.5);
    expect(gammaMid).toBeGreaterThan(linearMid);
    expect(gammaMid).toBeCloseTo(
      Math.pow(0.5 * Math.pow(0.2, 1.6) + 0.5 * Math.pow(0.8, 1.6), 1 / 1.6),
      12,
    );
    // Non-finite progress behaves like 0; invalid gamma falls back to linear.
    expect(fadeGammaBlendChannel(0.2, 0.8, Number.NaN)).toBe(0.2);
    expect(fadeGammaBlendChannel(0.2, 0.8, 0.5, 0)).toBe(linearMid);
  });
});

// ---------------------------------------------------------------------------
// Tier 0 rendering
// ---------------------------------------------------------------------------

const TIER0_RENDER_KINDS: readonly string[] = [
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
];

describe("Tier 0 effects: endpoints, determinism and state", () => {
  for (const kind of TIER0_RENDER_KINDS) {
    test(`${kind}: image sources at 0, 0.25, 0.5, 0.75, 1`, () => {
      const atZero = run(makeRequest(kind, 0));
      expect(atZero.result).toEqual({ exact: true, usedKind: kind });
      expect(atZero.result.warning).toBeUndefined();
      expect(images(atZero.ctx)).toEqual([FROM_IMAGE]);
      expect(atZero.ctx.calls.map((call) => call.op)).toEqual([
        "save",
        "drawImage",
        "restore",
      ]);
      expectClean(atZero.ctx);

      const atOne = run(makeRequest(kind, 1));
      expect(atOne.result).toEqual({ exact: true, usedKind: kind });
      expect(images(atOne.ctx)).toEqual([TO_IMAGE]);
      expect(atOne.ctx.calls.map((call) => call.op)).toEqual([
        "save",
        "drawImage",
        "restore",
      ]);
      expectClean(atOne.ctx);

      for (const progress of [0.25, 0.5, 0.75]) {
        const first = run(makeRequest(kind, progress));
        expect(first.result).toEqual({ exact: true, usedKind: kind });
        expectBalanced(first.ctx);
        expectClean(first.ctx);

        // Deterministic: identical draw calls on a fresh context.
        const second = run(makeRequest(kind, progress));
        expect(second.ctx.calls).toEqual(first.ctx.calls);

        const drawn = images(first.ctx);
        if (kind === "cut") {
          // Instant switch at progress >= 0.5.
          expect(drawn).toEqual(progress < 0.5 ? [FROM_IMAGE] : [TO_IMAGE]);
        } else if (kind === "uncover") {
          // New slide is painted underneath, then the old slide slides away.
          expect(drawn.length).toBeGreaterThanOrEqual(2);
          expect(drawn[0]).toBe(TO_IMAGE);
          expect(drawn[drawn.length - 1]).toBe(FROM_IMAGE);
        } else if (kind === "wipe") {
          // Incoming is masked by the soft gradient, then outgoing is put
          // back underneath with destination-over.
          expect(drawn.length).toBeGreaterThanOrEqual(2);
          expect(drawn[0]).toBe(TO_IMAGE);
          expect(drawn[drawn.length - 1]).toBe(FROM_IMAGE);
        } else {
          expect(drawn.length).toBeGreaterThanOrEqual(2);
          expect(drawn[0]).toBe(FROM_IMAGE);
          expect(drawn[drawn.length - 1]).toBe(TO_IMAGE);
        }
      }
    });

    test(`${kind}: draw callback sources at 0.25, 0.5, 0.75`, () => {
      for (const progress of [0.25, 0.5, 0.75]) {
        const request = makeRequest(kind, progress, {
          from: drawSource("from"),
          to: drawSource("to"),
        });
        const first = run(request);
        const second = run(request);
        expect(first.result).toEqual({ exact: true, usedKind: kind });
        expect(second.ctx.calls).toEqual(first.ctx.calls);
        expectBalanced(first.ctx);
        expectClean(first.ctx);

        const painted = marks(first.ctx);
        if (kind === "cut") {
          expect(painted).toEqual(progress < 0.5 ? ["from"] : ["to"]);
        } else if (kind === "uncover") {
          expect(painted).toContain("from");
          expect(painted).toContain("to");
          expect(painted[0]).toBe("to");
          expect(painted[painted.length - 1]).toBe("from");
        } else if (kind === "wipe") {
          expect(painted).toContain("from");
          expect(painted).toContain("to");
          expect(painted[0]).toBe("to");
          expect(painted[painted.length - 1]).toBe("from");
        } else {
          expect(painted).toContain("from");
          expect(painted).toContain("to");
          expect(painted[0]).toBe("from");
          expect(painted[painted.length - 1]).toBe("to");
        }
        // Source 480x270 is scaled 2x into the 960x540 target.
        for (const call of callsOf(first.ctx, "mark")) {
          expectClose(call.matrix[0], 2);
          expectClose(call.matrix[1], 0);
          expectClose(call.matrix[2], 0);
          expectClose(call.matrix[3], 2);
        }
      }
    });
  }

  test("normalizes aliases and namespaced kinds when dispatching", () => {
    expect(run(makeRequest("randomBars", 0.5)).result).toEqual({
      exact: true,
      usedKind: "randombar",
    });
    const checker = run(makeRequest("checkerBoard", 0.5)).result;
    expect(checker.exact).toBe(false);
    expect(checker.usedKind).toBe("fade");
    expect(checker.warning).toContain("checkerBoard");
    expect(checker.warning).toContain("tier 2");
    expect(checker.warning).toContain("falling back");
    expect(run(makeRequest("p14:PUSH", 0.5)).result).toEqual({
      exact: true,
      usedKind: "push",
    });
    expect(run(makeRequest("Cross-Fade", 0.5)).result).toEqual({
      exact: true,
      usedKind: "fade",
    });
  });

  test("re-derives tier from kind (mislabeled descriptor cannot force a 3D effect)", () => {
    const mislabeled = run(makeRequest("ripple", 0.5, { tier: 0 }));
    expect(mislabeled.result.exact).toBe(false);
    expect(mislabeled.result.usedKind).toBe("fade");
    expect(typeof mislabeled.result.warning).toBe("string");
    expect(images(mislabeled.ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
  });
});

// ---------------------------------------------------------------------------
// Effect-specific geometry
// ---------------------------------------------------------------------------

describe("Tier 0 effect details", () => {
  test("fade overlays incoming over outgoing and multiplies existing globalAlpha", () => {
    const ctx = new MockCtx();
    ctx.globalAlpha = 0.8;
    const r = run(makeRequest("fade", 0.25), undefined, ctx);
    expect(r.result).toEqual({ exact: true, usedKind: "fade" });
    expect(images(ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
    const alphas = callsOf(ctx, "drawImage").map((call) => call.alpha);
    expectClose(alphas[0], 0.8);
    // fade uses calibrated smoothstep easing: p=0.25 -> 0.15625.
    expectClose(alphas[1], 0.8 * 0.15625);
    expectClean(ctx, 0.8);

    const mid = run(makeRequest("fade", 0.5));
    expect(callsOf(mid.ctx, "drawImage").map((c) => c.alpha)).toEqual([1, 0.5]);

    const late = run(makeRequest("fade", 0.75));
    // smoothstep(0.75) = 0.84375.
    const lateAlphas = callsOf(late.ctx, "drawImage").map((c) => c.alpha);
    expectClose(lateAlphas[1], 0.84375);

    // Eased blend weight is strictly between endpoints at p=0.25 (not 0.25).
    const early = run(makeRequest("fade", 0.25));
    expectClose(
      callsOf(early.ctx, "drawImage")[1]!.alpha,
      0.15625,
    );

    // No clip/translate is needed for a crossfade.
    expect(callsOf(mid.ctx, "clip").length).toBe(0);
    expect(callsOf(mid.ctx, "translate").length).toBe(0);
  });

  test("cut switches exactly at 0.5", () => {
    expect(images(run(makeRequest("cut", 0.499)).ctx)).toEqual([FROM_IMAGE]);
    expect(images(run(makeRequest("cut", 0.5)).ctx)).toEqual([TO_IMAGE]);
    expect(images(run(makeRequest("cut", 0.25)).ctx)).toEqual([FROM_IMAGE]);
    expect(images(run(makeRequest("cut", 0.75)).ctx)).toEqual([TO_IMAGE]);
  });

  test("push translates from out and to in along dir l/r/u/d (smoothstep)", () => {
    // At progress 0.25 -> smoothstep = 0.15625; W=960, H=540.
    const cases: Array<[string, number, number, number, number]> = [
      ["l", -150, 0, 810, 0],
      ["r", 150, 0, -810, 0],
      ["u", 0, -84.375, 0, 455.625],
      ["d", 0, 84.375, 0, -455.625],
    ];
    for (const [dir, fdx, fdy, tdx, tdy] of cases) {
      const ctx = new MockCtx();
      const r = run(makeRequest("push", 0.25, { raw: { dir } }), undefined, ctx);
      expect(r.result).toEqual({ exact: true, usedKind: "push" });
      const draws = callsOf(ctx, "drawImage");
      expect(draws.length).toBe(2);
      expect(draws[0]!.args[0]).toBe(FROM_IMAGE);
      expectClose(draws[0]!.matrix[4], fdx);
      expectClose(draws[0]!.matrix[5], fdy);
      expect(draws[1]!.args[0]).toBe(TO_IMAGE);
      expectClose(draws[1]!.matrix[4], tdx);
      expectClose(draws[1]!.matrix[5], tdy);
      expect(callsOf(ctx, "clip").length).toBe(1);
      expect(rectArgs(ctx)).toEqual([[0, 0, W, H]]);
      expectClean(ctx);
    }

    // Word directions work, including via descriptor.direction.
    const right = run(makeRequest("push", 0.25, { direction: "Right" }));
    expectClose(callsOf(right.ctx, "drawImage")[0]!.matrix[4], 150);
    const up = run(makeRequest("push", 0.25, { raw: { dir: "up" } }));
    expectClose(callsOf(up.ctx, "drawImage")[1]!.matrix[5], 455.625);

    // Midpoint smoothstep(0.5) = 0.5 keeps the geometric midpoint.
    const mid = run(makeRequest("push", 0.5, { raw: { dir: "l" } }));
    expectClose(callsOf(mid.ctx, "drawImage")[0]!.matrix[4], -480);
    expectClose(callsOf(mid.ctx, "drawImage")[1]!.matrix[4], 480);
  });

  test("wipe masks the incoming slide with a soft translating linear gradient", () => {
    // W=960, H=540, feather ratio 0.59 -> horizontal ramp 566.4, vertical 318.6.
    // At p=0.25: start = axis - 0.25 * (axis + feather).
    const cases: Array<
      [string, [number, number, number, number]]
    > = [
      ["l", [578.4, 0, 1144.8, 0]],
      ["r", [381.6, 0, -184.8, 0]],
      ["u", [0, 325.35, 0, 643.95]],
      ["d", [0, 214.65, 0, -103.95]],
    ];
    for (const [dir, expected] of cases) {
      const ctx = new MockCtx();
      const r = run(makeRequest("wipe", 0.25, { raw: { dir } }), undefined, ctx);
      expect(r.result).toEqual({ exact: true, usedKind: "wipe" });
      // Clip keeps the destination-in mask inside the logical slide rect.
      expect(rectArgs(ctx)).toEqual([[0, 0, 960, 540]]);
      expect(callsOf(ctx, "clip").length).toBe(1);
      // Incoming first (masked destination-in), outgoing restored underneath.
      expect(images(ctx)).toEqual([TO_IMAGE, FROM_IMAGE]);
      const drawCalls = callsOf(ctx, "drawImage");
      expect(drawCalls[0]!.clipDepth).toBe(1);
      expect(drawCalls[0]!.composite).toBe("source-over");
      expect(drawCalls[0]!.alpha).toBe(1);
      expect(drawCalls[1]!.clipDepth).toBe(1);
      expect(drawCalls[1]!.composite).toBe("destination-over");
      expect(drawCalls[1]!.alpha).toBe(1);

      expect(callsOf(ctx, "createLinearGradient").length).toBe(1);
      const gradient = ctx.gradients[0]!;
      expectClose(gradient.x0, expected[0]);
      expectClose(gradient.y0, expected[1]);
      expectClose(gradient.x1, expected[2]);
      expectClose(gradient.y1, expected[3]);
      expect(gradient.stops).toEqual([
        { offset: 0, color: "rgba(0,0,0,0)" },
        { offset: 1, color: "rgba(0,0,0,1)" },
      ]);
      const fills = callsOf(ctx, "fillRect");
      expect(fills.length).toBe(1);
      expect(fills[0]!.args).toEqual([0, 0, 960, 540]);
      expect(fills[0]!.fillStyle).toBe(gradient);
      expectClean(ctx);
    }

    // Default direction is l (reveal right -> left); words work too.
    const word = run(makeRequest("wipe", 0.25, { direction: "left" }));
    expectClose(word.ctx.gradients[0]!.x0, 578.4);
    const def = run(makeRequest("wipe", 0.25));
    expectClose(def.ctx.gradients[0]!.x0, 578.4);

    // At p=0.5 the ramp is centered on the slide (start 196.8 -> end 763.2).
    const mid = run(makeRequest("wipe", 0.5));
    const midGrad = mid.ctx.gradients[0]!;
    expectClose(midGrad.x0, 196.8);
    expectClose(midGrad.x1, 763.2);
    expectClose((midGrad.x0 + midGrad.x1) / 2, 480);

    // Caller alpha is applied once to the composed frame as a group.
    const ctx = new MockCtx();
    ctx.globalAlpha = 0.8;
    run(makeRequest("wipe", 0.25, { raw: { dir: "l" } }), undefined, ctx);
    const alphaFills = callsOf(ctx, "fillRect");
    expect(alphaFills.length).toBe(2);
    expect(alphaFills[1]!.fillStyle).toBe("rgba(0,0,0,0.8)");
    expect(alphaFills[1]!.composite).toBe("destination-in");
    expectClean(ctx, 0.8);
  });

  test("split handles orient/dir combinations", () => {
    const cases: Array<[string, string, number[][]]> = [
      [
        "horz",
        "out",
        [
          [240, 0, 240, 540],
          [480, 0, 240, 540],
        ],
      ],
      [
        "horz",
        "in",
        [
          [0, 0, 240, 540],
          [720, 0, 240, 540],
        ],
      ],
      [
        "vert",
        "out",
        [
          [0, 135, 960, 135],
          [0, 270, 960, 135],
        ],
      ],
      [
        "vert",
        "in",
        [
          [0, 0, 960, 135],
          [0, 405, 960, 135],
        ],
      ],
    ];
    for (const [orient, dir, expected] of cases) {
      const ctx = new MockCtx();
      const r = run(makeRequest("split", 0.5, { raw: { orient, dir } }), undefined, ctx);
      expect(r.result).toEqual({ exact: true, usedKind: "split" });
      expect(rectArgs(ctx)).toEqual(expected);
      expect(callsOf(ctx, "clip").length).toBe(1);
      expect(images(ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
      expectClean(ctx);
    }

    // orient can come from descriptor.direction if raw has no orient.
    const viaDirection = run(
      makeRequest("split", 0.5, { direction: "vert", raw: { dir: "in" } }),
    );
    expect(rectArgs(viaDirection.ctx)).toEqual([
      [0, 0, 960, 135],
      [0, 405, 960, 135],
    ]);

    // Defaults: orient horz, dir out.
    const defaults = run(makeRequest("split", 0.5));
    expect(rectArgs(defaults.ctx)).toEqual([
      [240, 0, 240, 540],
      [480, 0, 240, 540],
    ]);

    // Descriptor-only direction (no raw) still selects in/out.
    const inOut = run(makeRequest("split", 0.5, { direction: "in" }));
    expect(rectArgs(inOut.ctx)).toEqual([
      [0, 0, 240, 540],
      [720, 0, 240, 540],
    ]);
  });

  test("cover slides new over stationary old; uncover slides old away", () => {
    const cover = new MockCtx();
    const rc = run(makeRequest("cover", 0.25, { raw: { dir: "l" } }), undefined, cover);
    expect(rc.result).toEqual({ exact: true, usedKind: "cover" });
    const coverDraws = callsOf(cover, "drawImage");
    expect(coverDraws.map((c) => c.args[0])).toEqual([FROM_IMAGE, TO_IMAGE]);
    expectClose(coverDraws[0]!.matrix[4], 0);
    expectClose(coverDraws[1]!.matrix[4], 720);
    expect(callsOf(cover, "clip").length).toBe(1);
    expectClean(cover);

    const uncover = new MockCtx();
    const ru = run(makeRequest("uncover", 0.25, { raw: { dir: "l" } }), undefined, uncover);
    expect(ru.result).toEqual({ exact: true, usedKind: "uncover" });
    const uncoverDraws = callsOf(uncover, "drawImage");
    expect(uncoverDraws.map((c) => c.args[0])).toEqual([TO_IMAGE, FROM_IMAGE]);
    expectClose(uncoverDraws[0]!.matrix[4], 0);
    expectClose(uncoverDraws[1]!.matrix[4], -240);
    expectClean(uncover);

    // Default direction is l; words and vertical directions work.
    const def = run(makeRequest("cover", 0.25));
    expectClose(callsOf(def.ctx, "drawImage")[1]!.matrix[4], 720);
    const down = run(makeRequest("uncover", 0.25, { raw: { dir: "down" } }));
    expectClose(callsOf(down.ctx, "drawImage")[1]!.matrix[5], 135);
    const rightCover = run(makeRequest("cover", 0.25, { raw: { dir: "r" } }));
    expectClose(callsOf(rightCover.ctx, "drawImage")[1]!.matrix[4], -720);
  });

  test("blinds opens slats horizontally or vertically", () => {
    const horz = new MockCtx();
    run(makeRequest("blinds", 0.25, { raw: { dir: "horz" } }), undefined, horz);
    const hRects = rectArgs(horz);
    expect(hRects.length).toBe(6);
    expect(hRects[0]).toEqual([0, 33.75, 960, 22.5]);
    expect(hRects[1]).toEqual([0, 123.75, 960, 22.5]);
    expect(callsOf(horz, "clip").length).toBe(1);
    expectClean(horz);

    const vert = new MockCtx();
    run(makeRequest("blinds", 0.25, { raw: { dir: "vert" } }), undefined, vert);
    const vRects = rectArgs(vert);
    expect(vRects.length).toBe(6);
    expect(vRects[0]).toEqual([60, 0, 40, 540]);
    expect(vRects[1]).toEqual([220, 0, 40, 540]);
    expectClean(vert);

    // Default dir = horz.
    const def = run(makeRequest("blinds", 0.25));
    expect(rectArgs(def.ctx)).toEqual(hRects);

    const mid = run(makeRequest("blinds", 0.5, { raw: { dir: "horz" } }));
    expect(rectArgs(mid.ctx)[0]).toEqual([0, 22.5, 960, 45]);
  });

  test("checker is Tier 2 (3D tile flip) and falls back to eased fade", () => {
    for (const name of ["checker", "checkerBoard", "checkerboard"]) {
      const res = run(makeRequest(name, 0.25));
      expect(res.result.exact).toBe(false);
      expect(res.result.usedKind).toBe("fade");
      expect(res.result.warning).toContain(name);
      expect(res.result.warning).toContain("tier 2");
      expect(res.result.warning).toContain("maxTier 0");
      expect(res.result.warning).toContain("falling back");
      // Fallback fade uses calibrated smoothstep easing (0.25 -> 0.15625).
      const draws = callsOf(res.ctx, "drawImage");
      expect(draws.map((c) => c.args[0])).toEqual([FROM_IMAGE, TO_IMAGE]);
      expectClose(draws[1]!.alpha, 0.15625);
      expect(callsOf(res.ctx, "clip").length).toBe(0);
      expectClean(res.ctx);
    }
    expect(CANVAS2D_SUPPORTED_KINDS).not.toContain("checker");
  });

  test("random bars use a fixed pseudo-random order", () => {
    const a = run(makeRequest("randombar", 0.25, { raw: { dir: "horz" } }));
    const b = run(makeRequest("randombar", 0.25, { raw: { dir: "horz" } }));
    expect(a.ctx.calls).toEqual(b.ctx.calls);
    const r25 = rectArgs(a.ctx);
    const r50 = rectArgs(run(makeRequest("randombar", 0.5, { raw: { dir: "horz" } })).ctx);
    const r75 = rectArgs(run(makeRequest("randombar", 0.75, { raw: { dir: "horz" } })).ctx);
    expect(r25.length).toBeGreaterThan(0);
    expect(r25.length).toBeLessThan(12);
    expect(r50.length).toBeGreaterThan(r25.length);
    expect(r75.length).toBe(12);
    expect(images(a.ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
    expect(callsOf(a.ctx, "clip").length).toBe(1);
    expectClean(a.ctx);

    // Horizontal bars: full-height bands stacked vertically, anchored at x=0.
    for (const args of [...r25, ...r75]) {
      const [x, , w, h] = args as number[];
      expect(x).toBe(0);
      expect(w as number).toBeGreaterThan(0);
      expect(w as number).toBeLessThanOrEqual(W);
      expectClose(h, H / 12);
    }

    // Vertical bars: bands side by side, anchored at y=0.
    const vert = run(makeRequest("randombar", 0.25, { raw: { dir: "vert" } }));
    const vRects = rectArgs(vert.ctx);
    expect(vRects.length).toBeGreaterThan(0);
    expect(vRects.length).toBeLessThan(12);
    for (const args of vRects) {
      const [, y, w, h] = args as number[];
      expect(y).toBe(0);
      expectClose(w, W / 12);
      expect(h as number).toBeGreaterThan(0);
      expect(h as number).toBeLessThanOrEqual(H);
    }
    expect(rectArgs(vert.ctx)).not.toEqual(r25);

    // Default dir = horz.
    const def = run(makeRequest("randombar", 0.25));
    expect(rectArgs(def.ctx)).toEqual(r25);
  });

  test("dissolve reveals deterministic pixel blocks on a fixed grid", () => {
    const a = run(makeRequest("dissolve", 0.25));
    const b = run(makeRequest("dissolve", 0.25));
    expect(a.ctx.calls).toEqual(b.ctx.calls);
    const r25 = rectArgs(a.ctx);
    const r50 = rectArgs(run(makeRequest("dissolve", 0.5)).ctx);
    const r75 = rectArgs(run(makeRequest("dissolve", 0.75)).ctx);
    expect(r25.length).toBeGreaterThan(0);
    expect(r50.length).toBeGreaterThan(r25.length);
    expect(r75.length).toBeGreaterThan(r50.length);
    expect(r75.length).toBeLessThan(32 * 18);
    for (const args of r25.slice(0, 12)) {
      const [x, y, w, h] = args as number[];
      expectClose(w, W / 32);
      expectClose(h, H / 18);
      expect((x as number) % (W / 32)).toBe(0);
      expect((y as number) % (H / 18)).toBe(0);
    }
    expect(images(a.ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
    expect(callsOf(a.ctx, "clip").length).toBe(1);
    expectClean(a.ctx);
  });

  test("shape masks: circle default, diamond / plus variants", () => {
    const circle = new MockCtx();
    const rc = run(makeRequest("shape", 0.5), undefined, circle);
    expect(rc.result).toEqual({ exact: true, usedKind: "shape" });
    const arcs = callsOf(circle, "arc");
    expect(arcs.length).toBe(1);
    expectClose(arcs[0]!.args[0], 480);
    expectClose(arcs[0]!.args[1], 270);
    expectClose(arcs[0]!.args[2], Math.hypot(480, 270) * 1.05 * 0.5);
    expectClose(arcs[0]!.args[3], 0);
    expectClose(arcs[0]!.args[4], Math.PI * 2);
    expect(images(circle)).toEqual([FROM_IMAGE, TO_IMAGE]);
    expect(callsOf(circle, "clip").length).toBe(1);
    expectClean(circle);

    const diamond = new MockCtx();
    const rd = run(
      makeRequest("shape", 0.5, { raw: { shape: "diamond" } }),
      undefined,
      diamond,
    );
    expect(rd.result).toEqual({ exact: true, usedKind: "shape" });
    expect(callsOf(diamond, "arc").length).toBe(0);
    const moves = callsOf(diamond, "moveTo");
    expect(moves.length).toBe(1);
    expect(moves[0]!.args).toEqual([480, 270 - 540 * 1.1 * 0.5]);
    expect(callsOf(diamond, "lineTo").length).toBe(3);
    expect(callsOf(diamond, "closePath").length).toBe(1);
    expectClean(diamond);

    const plus = new MockCtx();
    run(makeRequest("shape", 0.5, { raw: { shape: "plus" } }), undefined, plus);
    expect(rectArgs(plus)).toEqual([
      [0, 135, 960, 270],
      [240, 0, 480, 540],
    ]);
    expect(callsOf(plus, "arc").length).toBe(0);
    expectClean(plus);

    // Unknown shape names fall back to circle; raw.dir / direction select a shape.
    const fallback = run(makeRequest("shape", 0.5, { raw: { shape: "star" } }));
    expect(callsOf(fallback.ctx, "arc").length).toBe(1);
    const viaDirection = run(makeRequest("shape", 0.5, { direction: "plus" }));
    expect(rectArgs(viaDirection.ctx).length).toBe(2);
    const viaRawDir = run(makeRequest("shape", 0.5, { raw: { dir: "diamond" } }));
    expect(callsOf(viaRawDir.ctx, "moveTo").length).toBe(1);

    // Preset kinds use their own geometry and report their own usedKind.
    expect(callsOf(run(makeRequest("circle", 0.5)).ctx, "arc").length).toBe(1);
    const dKind = run(makeRequest("diamond", 0.5));
    expect(dKind.result).toEqual({ exact: true, usedKind: "diamond" });
    expect(callsOf(dKind.ctx, "moveTo").length).toBe(1);
    const pKind = run(makeRequest("plus", 0.5));
    expect(pKind.result).toEqual({ exact: true, usedKind: "plus" });
    expect(rectArgs(pKind.ctx).length).toBe(2);
  });

  test("wheel reveals rotating wedges and respects spokes", () => {
    const wheel = new MockCtx();
    const rw = run(makeRequest("wheel", 0.5), undefined, wheel);
    expect(rw.result).toEqual({ exact: true, usedKind: "wheel" });
    const arcs = callsOf(wheel, "arc");
    expect(arcs.length).toBe(4);
    const step = Math.PI / 2;
    for (let i = 0; i < 4; i++) {
      const start = -Math.PI / 2 + i * step;
      expectClose(arcs[i]!.args[0], 480);
      expectClose(arcs[i]!.args[1], 270);
      expectClose(arcs[i]!.args[2], Math.hypot(480, 270));
      expectClose(arcs[i]!.args[3], start);
      expectClose(arcs[i]!.args[4], start + step * 0.5);
    }
    expect(callsOf(wheel, "moveTo").length).toBe(4);
    expect(callsOf(wheel, "closePath").length).toBe(4);
    expect(callsOf(wheel, "clip").length).toBe(1);
    expect(images(wheel)).toEqual([FROM_IMAGE, TO_IMAGE]);
    expectClean(wheel);

    const eight = callsOf(
      run(makeRequest("wheel", 0.25, { raw: { spokes: "8" } })).ctx,
      "arc",
    );
    expect(eight.length).toBe(8);
    expectClose(eight[0]!.args[4], -Math.PI / 2 + (Math.PI / 4) * 0.25);

    // Invalid / missing spokes fall back to 4; values clamp to 1..16.
    expect(
      callsOf(run(makeRequest("wheel", 0.5, { raw: { spokes: "abc" } })).ctx, "arc")
        .length,
    ).toBe(4);
    expect(
      callsOf(run(makeRequest("wheel", 0.5, { raw: { spokes: "0" } })).ctx, "arc")
        .length,
    ).toBe(4);
    expect(
      callsOf(run(makeRequest("wheel", 0.5, { raw: { spokes: "99" } })).ctx, "arc")
        .length,
    ).toBe(16);
    expect(
      callsOf(run(makeRequest("wheel", 0.5, { raw: { spokes: "1" } })).ctx, "arc")
        .length,
    ).toBe(1);

    // wedge = single-spoke wheel.
    const wedge = run(makeRequest("wedge", 0.5));
    expect(wedge.result).toEqual({ exact: true, usedKind: "wedge" });
    expect(callsOf(wedge.ctx, "arc").length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Fallbacks and capabilities
// ---------------------------------------------------------------------------

describe("fallback policy", () => {
  const fallbackKinds: Array<[string, TransitionTier, string]> = [
    ["morph", 1, "morph"],
    ["checker", 2, "checker"],
    ["flip", 1, "flip"],
    ["pan", 1, "pan"],
    ["cube", 2, "cube"],
    ["ripple", 3, "ripple"],
    ["vortex", 3, "vortex"],
    ["totallyBogus", 0, "totallybogus"],
    ["p14:ripple", 3, "ripple"],
    ["p159:morph", 1, "morph"],
    ["strips", 0, "strips"],
    ["comb", 0, "comb"],
    ["newsflash", 0, "newsflash"],
    ["random", 0, "random"],
    ["flash", 0, "flash"],
  ];

  for (const [kind, tier, token] of fallbackKinds) {
    test(`unsupported "${kind}" (tier ${tier}) renders fade fallback + warning`, () => {
      const mid = run(makeRequest(kind, 0.25, { tier }));
      expect(mid.result.exact).toBe(false);
      expect(mid.result.usedKind).toBe("fade");
      const warning = mid.result.warning;
      expect(typeof warning).toBe("string");
      expect((warning as string).toLowerCase()).toContain(token);
      expect((warning as string).toLowerCase()).toContain("fade");
      expect((warning as string).toLowerCase()).toContain("falling back");

      // Renders the same crossfade as "fade".
      const draws = callsOf(mid.ctx, "drawImage");
      expect(draws.map((c) => c.args[0])).toEqual([FROM_IMAGE, TO_IMAGE]);
      // Fallback fade uses the calibrated smoothstep easing (0.25 -> 0.15625).
      expect(draws.map((c) => c.alpha)).toEqual([1, 0.15625]);
      expect(callsOf(mid.ctx, "clip").length).toBe(0);
      expectClean(mid.ctx);

      const half = run(makeRequest(kind, 0.5, { tier }));
      expect(half.result.exact).toBe(false);
      expect(callsOf(half.ctx, "drawImage").map((c) => c.alpha)).toEqual([
        1, 0.5,
      ]);

      // Endpoints still match from / to.
      const start = run(makeRequest(kind, 0, { tier }));
      expect(start.result.exact).toBe(false);
      expect(start.result.usedKind).toBe("fade");
      expect(images(start.ctx)).toEqual([FROM_IMAGE]);
      expectClean(start.ctx);

      const end = run(makeRequest(kind, 1, { tier }));
      expect(end.result.exact).toBe(false);
      expect(end.result.usedKind).toBe("fade");
      expect(images(end.ctx)).toEqual([TO_IMAGE]);
      expectClean(end.ctx);
    });
  }

  test("fallback crosses over draw callback sources too", () => {
    const r = run(
      makeRequest("morph", 0.25, {
        from: drawSource("from"),
        to: drawSource("to"),
      }),
    );
    expect(r.result.exact).toBe(false);
    expect(r.result.usedKind).toBe("fade");
    expect(marks(r.ctx)).toEqual(["from", "to"]);
    expectBalanced(r.ctx);
    expectClean(r.ctx);
  });

  test("fallback warnings explain why", () => {
    const morph = run(makeRequest("morph", 0.25)).result;
    expect(morph.warning).toContain("tier 1");
    expect(morph.warning).toContain("maxTier 0");

    const cube = run(makeRequest("cube", 0.25)).result;
    expect(cube.warning).toContain("tier 2");

    const ripple = run(makeRequest("ripple", 0.25)).result;
    expect(ripple.warning).toContain("tier 3");

    const unknown = run(makeRequest("MysteryWipe", 0.25)).result;
    expect(unknown.warning).toContain("MysteryWipe");
    expect(unknown.warning).toContain("does not implement");
  });
});

describe("capabilities negotiation", () => {
  test("default capabilities advertise Tier 0 with fallback", () => {
    expect(CANVAS2D_TRANSITION_CAPABILITIES).toEqual({
      maxTier: 0,
      fallback: true,
    });
    for (const kind of TIER0_RENDER_KINDS) {
      expect(CANVAS2D_SUPPORTED_KINDS).toContain(kind);
    }
  });

  test("kinds allow-list exclusion falls back to fade", () => {
    const options: TransitionRenderOptions = {
      capabilities: { maxTier: 0, kinds: ["fade"], fallback: true },
    };
    const r = run(makeRequest("push", 0.25, { raw: { dir: "l" } }), options);
    expect(r.result.exact).toBe(false);
    expect(r.result.usedKind).toBe("fade");
    expect(r.result.warning).toContain("push");
    expect(r.result.warning).toContain("allow-list");
    expect(r.result.warning).toContain("fade");
    const draws = callsOf(r.ctx, "drawImage");
    expect(draws.map((c) => c.args[0])).toEqual([FROM_IMAGE, TO_IMAGE]);
    expect(draws.map((c) => c.alpha)).toEqual([1, 0.15625]);
    expect(callsOf(r.ctx, "translate").length).toBe(0);
    expectClean(r.ctx);
  });

  test("kinds allow-list accepts normalized aliases", () => {
    const r = run(makeRequest("randomBar", 0.25), {
      capabilities: { maxTier: 0, kinds: ["fade", "randomBars"] },
    });
    expect(r.result).toEqual({ exact: true, usedKind: "randombar" });
    expect(callsOf(r.ctx, "clip").length).toBe(1);

    const fade = run(makeRequest("fade", 0.25), {
      capabilities: { maxTier: 0, kinds: ["fade"] },
    });
    expect(fade.result).toEqual({ exact: true, usedKind: "fade" });
  });

  test("empty allow-list falls back for every request", () => {
    const r = run(makeRequest("fade", 0.25), {
      capabilities: { maxTier: 0, kinds: [], fallback: true },
    });
    expect(r.result.exact).toBe(false);
    expect(r.result.usedKind).toBe("fade");
    expect(r.result.warning).toContain("allow-list");
    expect(images(r.ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
    expectClean(r.ctx);
  });

  test("fallback:false still renders fade (never blank) with warning", () => {
    const r = run(makeRequest("push", 0.25), {
      capabilities: { maxTier: 0, kinds: ["fade"], fallback: false },
    });
    expect(r.result.exact).toBe(false);
    expect(r.result.usedKind).toBe("fade");
    expect(r.result.warning).toContain("push");
    expect(r.result.warning).toContain("disabled");
    expect(r.result.warning).toContain("fade");
    const draws = callsOf(r.ctx, "drawImage");
    expect(draws.map((c) => c.args[0])).toEqual([FROM_IMAGE, TO_IMAGE]);
    expect(draws.map((c) => c.alpha)).toEqual([1, 0.15625]);
    expectClean(r.ctx);
  });

  test("maxTier below requested tier falls back with tier reason", () => {
    const r = run(makeRequest("cube", 0.25), {
      capabilities: { maxTier: 0, fallback: true },
    });
    expect(r.result.exact).toBe(false);
    expect(r.result.usedKind).toBe("fade");
    expect(r.result.warning).toContain("tier 2");
    expect(r.result.warning).toContain("maxTier 0");
  });

  test("higher renderer maxTier cannot make Canvas2D render 3D/morph", () => {
    const morph = run(makeRequest("morph", 0.25), {
      capabilities: { maxTier: 1, kinds: ["morph"], fallback: true },
    });
    expect(morph.result.exact).toBe(false);
    expect(morph.result.usedKind).toBe("fade");
    expect(morph.result.warning).toContain("Canvas2D");

    const cube = run(makeRequest("cube", 0.25), {
      capabilities: { maxTier: 3, fallback: true },
    });
    expect(cube.result.exact).toBe(false);
    expect(cube.result.usedKind).toBe("fade");
    expect(cube.result.warning).toContain("Canvas2D");
  });
});

// ---------------------------------------------------------------------------
// Progress clamping / invalid inputs
// ---------------------------------------------------------------------------

describe("progress clamping and invalid inputs", () => {
  test("out-of-range and non-finite progress clamps deterministically", () => {
    for (const progress of [
      -1,
      -0.25,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const r = run(makeRequest("push", progress));
      expect(r.result).toEqual({ exact: true, usedKind: "push" });
      expect(images(r.ctx)).toEqual([FROM_IMAGE]);
      expect(callsOf(r.ctx, "translate").length).toBe(0);
      expectClean(r.ctx);
    }
    for (const progress of [1.0001, 2, 100]) {
      const r = run(makeRequest("push", progress));
      expect(r.result).toEqual({ exact: true, usedKind: "push" });
      expect(images(r.ctx)).toEqual([TO_IMAGE]);
      expect(callsOf(r.ctx, "translate").length).toBe(0);
      expectClean(r.ctx);
    }

    // Missing progress behaves like 0.
    const missing = makeRequest("wipe", 0.5);
    (missing as { progress: number }).progress = undefined as unknown as number;
    expect(images(run(missing).ctx)).toEqual([FROM_IMAGE]);
  });

  test("cut boundary under invalid progress", () => {
    expect(images(run(makeRequest("cut", Number.NaN)).ctx)).toEqual([
      FROM_IMAGE,
    ]);
    expect(images(run(makeRequest("cut", Number.POSITIVE_INFINITY)).ctx)).toEqual([
      FROM_IMAGE,
    ]);
    expect(images(run(makeRequest("cut", 2)).ctx)).toEqual([TO_IMAGE]);
  });

  test("fade endpoints under invalid progress", () => {
    expect(images(run(makeRequest("fade", Number.NaN)).ctx)).toEqual([
      FROM_IMAGE,
    ]);
    expect(images(run(makeRequest("fade", 2)).ctx)).toEqual([TO_IMAGE]);
  });

  test("unsupported effect under non-finite progress still fades from", () => {
    const r = run(makeRequest("morph", Number.NaN));
    expect(r.result.exact).toBe(false);
    expect(r.result.usedKind).toBe("fade");
    expect(images(r.ctx)).toEqual([FROM_IMAGE]);
    expectClean(r.ctx);
  });

  test("invalid dimensions draw nothing but stay exact and balanced", () => {
    const cases: Array<[number, number]> = [
      [0, 540],
      [960, 0],
      [-10, 540],
      [Number.NaN, 540],
      [960, Number.POSITIVE_INFINITY],
    ];
    for (const [width, height] of cases) {
      const r = run(makeRequest("fade", 0.5, { width, height }));
      expect(r.result).toEqual({ exact: true, usedKind: "fade" });
      expect(r.ctx.calls).toEqual([]);
      expectClean(r.ctx);
    }

    const fallback = run(makeRequest("morph", 0.5, { width: 0, height: 0 }));
    expect(fallback.result.exact).toBe(false);
    expect(fallback.result.usedKind).toBe("fade");
    expect(typeof fallback.result.warning).toBe("string");
    expect(fallback.ctx.calls).toEqual([]);
  });

  test("malformed request/effect does not throw", () => {
    const ctx = new MockCtx();
    const result = renderTransition2D(
      ctx as unknown as Ctx2D,
      undefined as unknown as TransitionRequest,
    );
    expect(result.exact).toBe(false);
    expect(result.usedKind).toBe("fade");
    expect(typeof result.warning).toBe("string");
    expect(ctx.calls).toEqual([]);
    expectClean(ctx);

    const noEffect = run({
      effect: undefined as unknown as TransitionDescriptor,
      progress: 0.5,
      width: W,
      height: H,
      from: imageSource(FROM_IMAGE),
      to: imageSource(TO_IMAGE),
    });
    expect(noEffect.result.exact).toBe(false);
    expect(noEffect.result.usedKind).toBe("fade");
    expect(images(noEffect.ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
    expectClean(noEffect.ctx);
  });
});

// ---------------------------------------------------------------------------
// drawFrame
// ---------------------------------------------------------------------------

describe("drawFrame", () => {
  test("image path draws via drawImage at target size and restores", () => {
    const ctx = new MockCtx();
    ctx.globalAlpha = 0.8;
    drawFrame(
      ctx as unknown as Ctx2D,
      { width: 100, height: 50, image: FROM_IMAGE },
      W,
      H,
    );
    const draws = callsOf(ctx, "drawImage");
    expect(draws.length).toBe(1);
    expect(draws[0]!.args).toEqual([FROM_IMAGE, 0, 0, W, H]);
    expect(draws[0]!.alpha).toBe(0.8);
    expectClean(ctx, 0.8);
  });

  test("draw callback is scaled from source size and state changes cannot leak", () => {
    const ctx = new MockCtx();
    ctx.globalAlpha = 0.9;
    const source: TransitionFrameSource = {
      width: SOURCE_W,
      height: SOURCE_H,
      draw: (c) => {
        const mock = c as unknown as MockCtx;
        mock.globalAlpha = 0.1;
        mock.translate(5, 7);
        mock.mark("paint");
      },
    };
    drawFrame(ctx as unknown as Ctx2D, source, W, H);
    const mark = callsOf(ctx, "mark")[0]!;
    expect(mark.args).toEqual(["paint"]);
    expect(mark.alpha).toBe(0.1);
    expect(mark.matrix).toEqual([2, 0, 0, 2, 10, 14]);
    expectClean(ctx, 0.9);
  });

  test("prefers image when both image and draw are present", () => {
    const ctx = new MockCtx();
    const source: TransitionFrameSource = {
      width: SOURCE_W,
      height: SOURCE_H,
      image: FROM_IMAGE,
      draw: () => {
        throw new Error("draw callback must not run when image exists");
      },
    };
    drawFrame(ctx as unknown as Ctx2D, source, W, H);
    expect(images(ctx)).toEqual([FROM_IMAGE]);
    expect(marks(ctx)).toEqual([]);
    expectClean(ctx);
  });

  test("draw callback throwing still restores context state", () => {
    const ctx = new MockCtx();
    ctx.globalAlpha = 0.6;
    const source: TransitionFrameSource = {
      width: 10,
      height: 10,
      draw: (c) => {
        (c as unknown as MockCtx).translate(3, 4);
        throw new Error("boom");
      },
    };
    expect(() => drawFrame(ctx as unknown as Ctx2D, source, 20, 20)).toThrow(
      "boom",
    );
    expectClean(ctx, 0.6);
  });

  test("missing source or invalid target size is a no-op", () => {
    const ctx = new MockCtx();
    drawFrame(ctx as unknown as Ctx2D, undefined, W, H);
    drawFrame(ctx as unknown as Ctx2D, imageSource(FROM_IMAGE), 0, H);
    drawFrame(ctx as unknown as Ctx2D, imageSource(FROM_IMAGE), W, Number.NaN);
    expect(ctx.calls).toEqual([]);
    expectClean(ctx);
  });
});

// ---------------------------------------------------------------------------
// State isolation with hostile frame callbacks
// ---------------------------------------------------------------------------

describe("state isolation", () => {
  function hostileSource(label: string): TransitionFrameSource {
    return {
      width: SOURCE_W,
      height: SOURCE_H,
      draw: (c) => {
        const mock = c as unknown as MockCtx;
        mock.globalAlpha = 0.05;
        mock.globalCompositeOperation = "xor";
        mock.translate(13, 17);
        mock.beginPath();
        mock.rect(0, 0, 5, 5);
        mock.clip();
        mock.mark(label);
      },
    };
  }

  test("hostile draw callbacks cannot leak alpha/composite/transform/clip", () => {
    const kinds = [
      "fade",
      "push",
      "wipe",
      "split",
      "blinds",
      "dissolve",
      "shape",
      "wheel",
      "cover",
      "uncover",
      "cut",
    ];
    for (const kind of kinds) {
      for (const progress of [0.25, 0.5, 0.75]) {
        const ctx = new MockCtx();
        ctx.globalAlpha = 0.7;
        ctx.globalCompositeOperation = "multiply";
        const r = run(
          makeRequest(kind, progress, {
            from: hostileSource("from"),
            to: hostileSource("to"),
          }),
          undefined,
          ctx,
        );
        expect(r.result).toEqual({ exact: true, usedKind: kind });
        expectClean(ctx, 0.7, "multiply");
      }
    }
  });

  test("unsupported effect with hostile callbacks still restores state", () => {
    const ctx = new MockCtx();
    ctx.globalAlpha = 0.8;
    ctx.globalCompositeOperation = "screen";
    const r = run(
      makeRequest("ripple", 0.5, {
        from: hostileSource("from"),
        to: hostileSource("to"),
      }),
      undefined,
      ctx,
    );
    expect(r.result.exact).toBe(false);
    expectClean(ctx, 0.8, "screen");
  });
});


// ---------------------------------------------------------------------------
// Gamma-aware fade pixel blending (COM pass 3)
// ---------------------------------------------------------------------------

describe("gamma fade pixel blending", () => {
  function solid(rgba: [number, number, number, number], pixels: number): Uint8ClampedArray {
    const out = new Uint8ClampedArray(pixels * 4);
    for (let i = 0; i < pixels; i++) {
      out[i * 4] = rgba[0];
      out[i * 4 + 1] = rgba[1];
      out[i * 4 + 2] = rgba[2];
      out[i * 4 + 3] = rgba[3];
    }
    return out;
  }

  test("opaque pixels match fadeGammaBlendChannel at gamma 1.6 and gamma 1", () => {
    const samples: Array<[number[], number[]]> = [
      [[0, 0, 0, 255], [255, 255, 255, 255]],
      [[255, 0, 128, 255], [0, 255, 64, 255]],
      [[12, 34, 56, 255], [210, 180, 150, 255]],
    ];
    for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
      for (const gamma of [FADE_BLEND_GAMMA, 1]) {
        const from = new Uint8ClampedArray(samples.flatMap(([f]) => f));
        const to = new Uint8ClampedArray(samples.flatMap(([, t]) => t));
        const out = new Uint8ClampedArray(from.length);
        blendFadeRgba(from, to, out, progress, gamma);
        for (let i = 0; i < samples.length; i++) {
          for (let c = 0; c < 3; c++) {
            const expected = Math.round(
              fadeGammaBlendChannel(
                samples[i]![0]![c]! / 255,
                samples[i]![1]![c]! / 255,
                progress,
                gamma,
              ) * 255,
            );
            expect(out[i * 4 + c]).toBe(expected);
          }
          expect(out[i * 4 + 3]).toBe(255);
        }
      }
    }
  });

  test("gamma 1.6 differs from linear sRGB mid-fade", () => {
    const from = solid([0, 0, 0, 255], 1);
    const to = solid([255, 255, 255, 255], 1);
    const gammaOut = new Uint8ClampedArray(4);
    const linearOut = new Uint8ClampedArray(4);
    blendFadeRgba(from, to, gammaOut, 0.5, FADE_BLEND_GAMMA);
    blendFadeRgba(from, to, linearOut, 0.5, 1);
    expect(linearOut[0]).toBe(128);
    expect(gammaOut[0]).toBe(
      Math.round(fadeGammaBlendChannel(0, 1, 0.5, FADE_BLEND_GAMMA) * 255),
    );
    expect(gammaOut[0]!).toBeGreaterThan(140);
    expect(gammaOut[0]!).toBeLessThan(190);
    expect(gammaOut[3]).toBe(255);
  });

  test("semi-transparent pixels use source-over alpha and alpha-weighted gamma", () => {
    const from = solid([255, 255, 255, 255], 1);
    const to = solid([255, 0, 0, 128], 1);
    const out = new Uint8ClampedArray(4);
    blendFadeRgba(from, to, out, 0.5, FADE_BLEND_GAMMA);
    const srcA = 0.5 * (128 / 255);
    const outA = srcA + 1 * (1 - srcA);
    const weight = srcA / outA;
    expect(out[0]).toBe(255);
    expect(out[1]).toBe(
      Math.round(fadeGammaBlendChannel(1, 0, weight, FADE_BLEND_GAMMA) * 255),
    );
    expect(out[2]).toBe(out[1] ?? 0);
    expect(out[3]).toBe(Math.round(outA * 255));

    // Transparent outgoing frame -> straight incoming color over its alpha.
    const transparent = solid([0, 0, 0, 0], 1);
    const semiTo = solid([200, 100, 50, 128], 1);
    const overEmpty = new Uint8ClampedArray(4);
    blendFadeRgba(transparent, semiTo, overEmpty, 0.5, FADE_BLEND_GAMMA);
    expect(Array.from(overEmpty)).toEqual([200, 100, 50, 64]);

    // Both transparent -> fully transparent.
    const empty = new Uint8ClampedArray(4);
    blendFadeRgba(transparent, transparent, empty, 0.5, FADE_BLEND_GAMMA);
    expect(Array.from(empty)).toEqual([0, 0, 0, 0]);
  });

  test("output buffer may alias the from buffer; endpoints are exact", () => {
    const from = solid([10, 20, 30, 255], 1);
    const to = solid([240, 230, 220, 255], 1);
    const alias = new Uint8ClampedArray(from);
    blendFadeRgba(alias, to, alias, 0.5, FADE_BLEND_GAMMA);
    const expected = new Uint8ClampedArray(4);
    blendFadeRgba(from, to, expected, 0.5, FADE_BLEND_GAMMA);
    expect(Array.from(alias)).toEqual(Array.from(expected));

    const atStart = new Uint8ClampedArray(4);
    blendFadeRgba(from, to, atStart, 0, FADE_BLEND_GAMMA);
    expect(Array.from(atStart)).toEqual([10, 20, 30, 255]);
    const atEnd = new Uint8ClampedArray(4);
    blendFadeRgba(from, to, atEnd, 1, FADE_BLEND_GAMMA);
    expect(Array.from(atEnd)).toEqual([240, 230, 220, 255]);
  });

  class MockOffscreenCtx {
    canvas: MockOffscreenCanvas;
    globalAlpha = 1;
    globalCompositeOperation = "source-over";
    constructor(canvas: MockOffscreenCanvas) {
      this.canvas = canvas;
    }
    save(): void {}
    restore(): void {}
    setTransform(): void {}
    clearRect(): void {
      this.canvas.pixels.fill(0);
    }
    drawImage(image: unknown): void {
      const source = image as { __rgba?: [number, number, number, number] };
      if (!source || !Array.isArray(source.__rgba)) return;
      this.fill(
        source.__rgba[0],
        source.__rgba[1],
        source.__rgba[2],
        source.__rgba[3],
      );
    }
    fill(r: number, g: number, b: number, a: number): void {
      const p = this.canvas.pixels;
      for (let i = 0; i < p.length; i += 4) {
        p[i] = r;
        p[i + 1] = g;
        p[i + 2] = b;
        p[i + 3] = a;
      }
    }
    getImageData(): { data: Uint8ClampedArray; width: number; height: number } {
      return {
        data: new Uint8ClampedArray(this.canvas.pixels),
        width: this.canvas.width,
        height: this.canvas.height,
      };
    }
    putImageData(image: { data: Uint8ClampedArray }): void {
      this.canvas.pixels.set(image.data);
    }
  }

  class MockOffscreenCanvas {
    width: number;
    height: number;
    pixels: Uint8ClampedArray;
    ctx: MockOffscreenCtx;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      this.pixels = new Uint8ClampedArray(width * height * 4);
      this.ctx = new MockOffscreenCtx(this);
    }
    getContext(kind: string): MockOffscreenCtx | null {
      return kind === "2d" ? this.ctx : null;
    }
  }

  function withMockOffscreen(fn: () => void): void {
    const g = globalThis as unknown as { OffscreenCanvas?: unknown };
    const previous = g.OffscreenCanvas;
    g.OffscreenCanvas = MockOffscreenCanvas;
    try {
      fn();
    } finally {
      if (previous === undefined) delete g.OffscreenCanvas;
      else g.OffscreenCanvas = previous;
    }
  }

  test("renderTransition2D uses gamma pixel blend path when offscreen surfaces exist", () => {
    withMockOffscreen(() => {
      const W2 = 4;
      const H2 = 3;
      const fromImage = { __rgba: [0, 0, 0, 255] } as unknown as CanvasImageSource;
      const toImage = { __rgba: [255, 255, 255, 255] } as unknown as CanvasImageSource;
      const ctx = new MockCtx();
      ctx.globalAlpha = 0.8;
      const req = makeRequest("fade", 0.5, {
        width: W2,
        height: H2,
        from: { width: W2, height: H2, image: fromImage },
        to: { width: W2, height: H2, image: toImage },
      });
      const r = run(req, undefined, ctx);
      expect(r.result).toEqual({ exact: true, usedKind: "fade" });
      const draws = callsOf(ctx, "drawImage");
      expect(draws.length).toBe(1);
      const blit = draws[0]!;
      expect(blit.args.slice(1)).toEqual([0, 0, W2, H2]);
      expectClose(blit.alpha, 0.8);
      expectClean(ctx, 0.8);
      const blended = blit.args[0] as unknown as MockOffscreenCanvas;
      const expected = Math.round(
        fadeGammaBlendChannel(0, 1, 0.5, FADE_BLEND_GAMMA) * 255,
      );
      // Opaque gamma blend, not linear 128.
      expect(blended.pixels[0]).toBe(expected);
      expect(blended.pixels[1]).toBe(expected);
      expect(blended.pixels[2]).toBe(expected);
      expect(blended.pixels[3]).toBe(255);
      expect(expected).not.toBe(128);

      // Endpoints stay direct frame draws (no offscreen blend).
      const startCtx = new MockCtx();
      run(
        makeRequest("fade", 0, {
          width: W2,
          height: H2,
          from: { width: W2, height: H2, image: fromImage },
          to: { width: W2, height: H2, image: toImage },
        }),
        undefined,
        startCtx,
      );
      expect(images(startCtx)).toEqual([fromImage]);
      const endCtx = new MockCtx();
      run(
        makeRequest("fade", 1, {
          width: W2,
          height: H2,
          from: { width: W2, height: H2, image: fromImage },
          to: { width: W2, height: H2, image: toImage },
        }),
        undefined,
        endCtx,
      );
      expect(images(endCtx)).toEqual([toImage]);
    });
  });

  test("pixel blend path renders draw(ctx) frame sources like image sources", () => {
    withMockOffscreen(() => {
      const W2 = 4;
      const H2 = 3;
      const from: TransitionFrameSource = {
        width: W2,
        height: H2,
        draw: (c) => (c as unknown as MockOffscreenCtx).fill(0, 0, 0, 255),
      };
      const to: TransitionFrameSource = {
        width: W2,
        height: H2,
        draw: (c) => (c as unknown as MockOffscreenCtx).fill(255, 255, 255, 255),
      };
      const ctx = new MockCtx();
      const r = run(
        makeRequest("fade", 0.5, { width: W2, height: H2, from, to }),
        undefined,
        ctx,
      );
      expect(r.result).toEqual({ exact: true, usedKind: "fade" });
      const draws = callsOf(ctx, "drawImage");
      expect(draws.length).toBe(1);
      const blended = draws[0]!.args[0] as unknown as MockOffscreenCanvas;
      const expected = Math.round(
        fadeGammaBlendChannel(0, 1, 0.5, FADE_BLEND_GAMMA) * 255,
      );
      expect(blended.pixels[0]).toBe(expected);
      expectClean(ctx);
    });
  });

  test("non-source-over composite and readback failures fall back to linear fade", () => {
    withMockOffscreen(() => {
      const W2 = 4;
      const H2 = 3;
      const fromImage = { __rgba: [0, 0, 0, 255] } as unknown as CanvasImageSource;
      const toImage = { __rgba: [255, 255, 255, 255] } as unknown as CanvasImageSource;
      const from = { width: W2, height: H2, image: fromImage };
      const to = { width: W2, height: H2, image: toImage };

      const ctx = new MockCtx();
      ctx.globalCompositeOperation = "multiply";
      run(makeRequest("fade", 0.5, { width: W2, height: H2, from, to }), undefined, ctx);
      expect(images(ctx)).toEqual([fromImage, toImage]);
      expect(callsOf(ctx, "drawImage").map((c) => c.alpha)).toEqual([1, 0.5]);
      expectClean(ctx, 1, "multiply");

      // Tainted canvas / getImageData throwing falls back to linear draws.
      const ctx2 = new MockCtx();
      const originalGet = MockOffscreenCtx.prototype.getImageData;
      MockOffscreenCtx.prototype.getImageData = function () {
        throw new Error("SecurityError: tainted");
      };
      try {
        run(makeRequest("fade", 0.5, { width: W2, height: H2, from, to }), undefined, ctx2);
      } finally {
        MockOffscreenCtx.prototype.getImageData = originalGet;
      }
      expect(images(ctx2)).toEqual([fromImage, toImage]);
      expect(callsOf(ctx2, "drawImage").map((c) => c.alpha)).toEqual([1, 0.5]);
      expectClean(ctx2);
    });
  });
});
