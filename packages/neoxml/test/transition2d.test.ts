import { describe, expect, test } from "bun:test";
import type { Ctx2D } from "../src/render/canvas2d.ts";
import {
  CANVAS2D_SUPPORTED_KINDS,
  CANVAS2D_TRANSITION_CAPABILITIES,
  drawFrame,
  renderTransition2D,
} from "../src/render/canvas2d-transition.ts";
import type { SceneTransition } from "../src/scene/types.ts";
import {
  TIER0_KINDS,
  TIER1_KINDS,
  TIER2_KINDS,
  TIER3_KINDS,
  classifyTransition,
  describeTransition,
  normalizeTransitionKind,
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
}

interface MockSnapshot {
  alpha: number;
  composite: string;
  matrix: Matrix;
  clipDepth: number;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

class MockCtx {
  globalAlpha = 1;
  globalCompositeOperation = "source-over";
  matrix: Matrix = [...IDENTITY];
  clipDepth = 0;
  calls: RecordedCall[] = [];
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
    });
  }

  save(): void {
    this.#stack.push({
      alpha: this.globalAlpha,
      composite: this.globalCompositeOperation,
      matrix: [...this.matrix],
      clipDepth: this.clipDepth,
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
        "checker",
        "checkerboard",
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
    expect(classifyTransition("checker-board")).toBe(0);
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
      tier: 0,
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
  "checker",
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
    expect(run(makeRequest("checkerBoard", 0.5)).result).toEqual({
      exact: true,
      usedKind: "checker",
    });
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
  test("fade crossfades alphas and multiplies existing globalAlpha", () => {
    const ctx = new MockCtx();
    ctx.globalAlpha = 0.8;
    const r = run(makeRequest("fade", 0.25), undefined, ctx);
    expect(r.result).toEqual({ exact: true, usedKind: "fade" });
    expect(images(ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
    const alphas = callsOf(ctx, "drawImage").map((call) => call.alpha);
    expectClose(alphas[0], 0.8 * 0.75);
    expectClose(alphas[1], 0.8 * 0.25);
    expectClean(ctx, 0.8);

    const mid = run(makeRequest("fade", 0.5));
    expect(callsOf(mid.ctx, "drawImage").map((c) => c.alpha)).toEqual([0.5, 0.5]);

    const late = run(makeRequest("fade", 0.75));
    expect(callsOf(late.ctx, "drawImage").map((c) => c.alpha)).toEqual([0.25, 0.75]);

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

  test("push translates from out and to in along dir l/r/u/d", () => {
    // At progress 0.25 with W=960, H=540.
    const cases: Array<[string, number, number, number, number]> = [
      ["l", -240, 0, 720, 0],
      ["r", 240, 0, -720, 0],
      ["u", 0, -135, 0, 405],
      ["d", 0, 135, 0, -405],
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
    expectClose(callsOf(right.ctx, "drawImage")[0]!.matrix[4], 240);
    const up = run(makeRequest("push", 0.25, { raw: { dir: "up" } }));
    expectClose(callsOf(up.ctx, "drawImage")[1]!.matrix[5], 405);
  });

  test("wipe clips the incoming slide to the reveal rect", () => {
    const cases: Array<[string, number[]]> = [
      ["l", [720, 0, 240, 540]],
      ["r", [0, 0, 240, 540]],
      ["u", [0, 405, 960, 135]],
      ["d", [0, 0, 960, 135]],
    ];
    for (const [dir, expected] of cases) {
      const ctx = new MockCtx();
      const r = run(makeRequest("wipe", 0.25, { raw: { dir } }), undefined, ctx);
      expect(r.result).toEqual({ exact: true, usedKind: "wipe" });
      expect(rectArgs(ctx)).toEqual([expected]);
      expect(images(ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
      expect(callsOf(ctx, "clip").length).toBe(1);
      const drawCalls = callsOf(ctx, "drawImage");
      // Incoming frame is drawn inside the clip.
      expect(drawCalls[1]!.clipDepth).toBe(1);
      expectClean(ctx);
    }
    const word = run(makeRequest("wipe", 0.25, { direction: "left" }));
    expect(rectArgs(word.ctx)).toEqual([[720, 0, 240, 540]]);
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

  test("checker reveals a deterministic staggered grid and respects orientation", () => {
    const a = run(makeRequest("checker", 0.25, { raw: { dir: "horz" } }));
    const b = run(makeRequest("checker", 0.25, { raw: { dir: "horz" } }));
    expect(a.ctx.calls).toEqual(b.ctx.calls);
    const rects25 = rectArgs(a.ctx);
    expect(rects25.length).toBeGreaterThan(0);
    expect(rects25.length).toBeLessThan(48);
    expect(images(a.ctx)).toEqual([FROM_IMAGE, TO_IMAGE]);
    expect(callsOf(a.ctx, "clip").length).toBe(1);
    expectClean(a.ctx);

    const rects50 = rectArgs(run(makeRequest("checker", 0.5, { raw: { dir: "horz" } })).ctx);
    const rects75 = rectArgs(run(makeRequest("checker", 0.75, { raw: { dir: "horz" } })).ctx);
    expect(rects50.length).toBeGreaterThan(rects25.length);
    expect(rects75.length).toBeGreaterThan(rects50.length);

    const vert = run(makeRequest("checker", 0.25, { raw: { dir: "vert" } }));
    expect(rectArgs(vert.ctx)).not.toEqual(rects25);
    expect(rectArgs(vert.ctx).length).toBe(rects25.length);

    // Default dir = horz.
    const def = run(makeRequest("checker", 0.25));
    expect(rectArgs(def.ctx)).toEqual(rects25);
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
      expect(draws.map((c) => c.alpha)).toEqual([0.75, 0.25]);
      expect(callsOf(mid.ctx, "clip").length).toBe(0);
      expectClean(mid.ctx);

      const half = run(makeRequest(kind, 0.5, { tier }));
      expect(half.result.exact).toBe(false);
      expect(callsOf(half.ctx, "drawImage").map((c) => c.alpha)).toEqual([
        0.5, 0.5,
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
    expect(draws.map((c) => c.alpha)).toEqual([0.75, 0.25]);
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
    expect(draws.map((c) => c.alpha)).toEqual([0.75, 0.25]);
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
