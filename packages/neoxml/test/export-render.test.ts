import { describe, expect, test } from "bun:test";
import {
  renderExportFrame,
  type ExportFrameRenderOptions,
  type ExportRenderResult,
} from "../src/export/canvas2d-export.ts";
import { frameInfoAt, planExport } from "../src/export/plan.ts";
import type { ExportPlan } from "../src/export/plan.ts";
import type { AnimationTrack, MotionPathPoint, SlideTimeline } from "../src/animation/types.ts";
import {
  colorToCss,
  type Ctx2D,
  type ImageProvider,
  type ImageResource,
} from "../src/render/canvas2d.ts";
import type {
  Paint,
  RGBA,
  SceneNode,
  ScenePictureNode,
  SceneShapeNode,
  SceneTransform,
  SlideScene,
} from "../src/scene/types.ts";

// ---------------------------------------------------------------------------
// Recording mock 2D context (tracks matrix, alpha, clip depth and calls)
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
  strokeStyle: unknown;
  font: string;
  lineWidth: number;
  textBaseline: string;
  textAlign: string;
  lineCap: string;
  lineJoin: string;
  dash: number[];
}

class MockCtx {
  globalAlpha = 1;
  globalCompositeOperation = "source-over";
  fillStyle: unknown = "#000000";
  strokeStyle: unknown = "#000000";
  font = "10px sans-serif";
  lineWidth = 1;
  textBaseline = "alphabetic";
  textAlign = "left";
  lineCap = "butt";
  lineJoin = "miter";
  matrix: Matrix = [1, 0, 0, 1, 0, 0];
  clipDepth = 0;
  calls: RecordedCall[] = [];
  #stack: MockSnapshot[] = [];
  #dash: number[] = [];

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
      strokeStyle: this.strokeStyle,
      font: this.font,
      lineWidth: this.lineWidth,
      textBaseline: this.textBaseline,
      textAlign: this.textAlign,
      lineCap: this.lineCap,
      lineJoin: this.lineJoin,
      dash: this.#dash.slice(),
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
      this.strokeStyle = state.strokeStyle;
      this.font = state.font;
      this.lineWidth = state.lineWidth;
      this.textBaseline = state.textBaseline;
      this.textAlign = state.textAlign;
      this.lineCap = state.lineCap;
      this.lineJoin = state.lineJoin;
      this.#dash = state.dash;
    }
    this.#record("restore", []);
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    this.#record("clearRect", [x, y, w, h]);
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

  rotate(angle: number): void {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const m = this.matrix;
    this.matrix = [
      m[0] * cos + m[2] * sin,
      m[1] * cos + m[3] * sin,
      m[0] * -sin + m[2] * cos,
      m[1] * -sin + m[3] * cos,
      m[4],
      m[5],
    ];
    this.#record("rotate", [angle]);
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
  bezierCurveTo(...args: number[]): void {
    this.#record("bezierCurveTo", args);
  }
  quadraticCurveTo(...args: number[]): void {
    this.#record("quadraticCurveTo", args);
  }
  ellipse(...args: number[]): void {
    this.#record("ellipse", args);
  }
  arcTo(...args: number[]): void {
    this.#record("arcTo", args);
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
  fill(): void {
    this.#record("fill", []);
  }
  stroke(): void {
    this.#record("stroke", []);
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.#record("fillRect", [x, y, w, h]);
  }
  fillText(text: string, x: number, y: number): void {
    this.#record("fillText", [text, x, y]);
  }
  setLineDash(segments: number[]): void {
    this.#dash = segments.slice();
    this.#record("setLineDash", [segments.slice()]);
  }
  drawImage(...args: unknown[]): void {
    this.#record("drawImage", args);
  }
}

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

const WHITE: RGBA = { r: 255, g: 255, b: 255, a: 1 };
const RED: RGBA = { r: 255, g: 0, b: 0, a: 1 };
const GREEN: RGBA = { r: 0, g: 128, b: 0, a: 1 };
const BLUE: RGBA = { r: 0, g: 0, b: 255, a: 1 };

function solid(color: RGBA): Paint {
  return { type: "solid", color };
}

function tf(overrides: Partial<SceneTransform> = {}): SceneTransform {
  return {
    x: 100,
    y: 50,
    width: 200,
    height: 100,
    rotation: 0,
    flipH: false,
    flipV: false,
    ...overrides,
  };
}

function shapeNode(id: string, overrides: Partial<SceneShapeNode> = {}): SceneShapeNode {
  return {
    id,
    name: id,
    kind: "shape",
    geometry: "rect",
    transform: tf(),
    opacity: 1,
    fill: solid(RED),
    ...overrides,
  };
}

function pictureNode(
  id: string,
  part: string,
  overrides: Partial<ScenePictureNode> = {},
): ScenePictureNode {
  return {
    id,
    name: id,
    kind: "picture",
    geometry: "rect",
    transform: tf(),
    opacity: 1,
    image: { part },
    ...overrides,
  };
}

function makeScene(
  index: number,
  nodes: SceneNode[] = [],
  overrides: Partial<SlideScene> = {},
): SlideScene {
  return {
    index,
    width: 960,
    height: 540,
    pixelsPerEmu: 1 / 9525,
    background: { fill: solid(WHITE) },
    nodes,
    warnings: [],
    ...overrides,
  };
}

function makeTimeline(durationMs: number, tracks: AnimationTrack[] = []): SlideTimeline {
  return {
    slideIndex: 1,
    hasAnimations: tracks.length > 0,
    durationMs,
    tracks,
    steps: [],
    warnings: [],
  };
}

let trackSeq = 0;
function fadeTrack(
  nodeId: string,
  durationMs: number,
  overrides: Partial<AnimationTrack> = {},
): AnimationTrack {
  trackSeq += 1;
  return {
    id: "fade-" + trackSeq,
    nodeId,
    kind: "fade",
    trigger: "auto",
    stepIndex: -1,
    startMs: 0,
    durationMs,
    ...overrides,
  } as AnimationTrack;
}

function motionTrack(
  nodeId: string,
  durationMs: number,
  motionPath: MotionPathPoint[],
): AnimationTrack {
  trackSeq += 1;
  return {
    id: "motion-" + trackSeq,
    nodeId,
    kind: "motion",
    trigger: "auto",
    stepIndex: -1,
    startMs: 0,
    durationMs,
    motionPath,
  } as AnimationTrack;
}

interface FakeCanvas {
  width: number;
  height: number;
  ctx: MockCtx;
  getContext: (contextId: string) => MockCtx | null;
}

function makeFactory(): {
  createCanvas: (width: number, height: number) => HTMLCanvasElement;
  created: FakeCanvas[];
} {
  const created: FakeCanvas[] = [];
  const createCanvas = (width: number, height: number): HTMLCanvasElement => {
    const ctx = new MockCtx();
    const canvas: FakeCanvas = {
      width,
      height,
      ctx,
      getContext: (contextId: string) => (contextId === "2d" ? ctx : null),
    };
    created.push(canvas);
    return canvas as unknown as HTMLCanvasElement;
  };
  return { createCanvas, created };
}

function render(
  ctx: MockCtx,
  scenes: readonly SlideScene[],
  plan: ExportPlan,
  frameIndex: number,
  options?: ExportFrameRenderOptions,
): ExportRenderResult {
  return renderExportFrame(ctx as unknown as Ctx2D, scenes, plan, frameIndex, options);
}

function callsOf(ctx: MockCtx, ...ops: string[]): RecordedCall[] {
  return ctx.calls.filter((call) => ops.includes(call.op));
}

function fills(ctx: MockCtx): RecordedCall[] {
  return callsOf(ctx, "fill");
}

function expectBalanced(ctx: MockCtx): void {
  expect(callsOf(ctx, "save").length).toBe(callsOf(ctx, "restore").length);
  expect(ctx.depth).toBe(0);
  expect(ctx.clipDepth).toBe(0);
}

function expectClose(actual: number, expected: number, digits = 6): void {
  expect(actual).toBeCloseTo(expected, digits);
}

function imageProvider(entries: Record<string, ImageResource>): ImageProvider {
  return { get: (part: string) => entries[part] };
}

function fadeTransition(durationMs = 1000): SlideScene["transition"] {
  return { type: "fade", durationMs };
}

// ---------------------------------------------------------------------------
// Slide segments
// ---------------------------------------------------------------------------

describe("renderExportFrame slide segments", () => {
  test("renders a static slide: clears, clips, draws and restores state", () => {
    const scenes = [makeScene(1, [shapeNode("s1")])];
    const plan = planExport(scenes, { fps: 30, defaultSlideDurationMs: 1000 });
    const ctx = new MockCtx();

    const result = render(ctx, scenes, plan, 15);
    expect(result).toEqual({ exact: true });
    expect("warning" in result).toBe(false);
    expect("usedKind" in result).toBe(false);

    expect(ctx.calls[0]?.op).toBe("save");
    expect(callsOf(ctx, "clearRect")[0]?.args).toEqual([0, 0, 960, 540]);
    const clipRects = callsOf(ctx, "rect");
    expect(clipRects[0]?.args).toEqual([0, 0, 960, 540]);
    expect(callsOf(ctx, "clip")).toHaveLength(1);

    const background = callsOf(ctx, "fillRect")[0];
    expect(background?.args).toEqual([0, 0, 960, 540]);
    expect(background?.matrix).toEqual([1, 0, 0, 1, 0, 0]);
    expect(background?.alpha).toBe(1);

    const shapeFills = fills(ctx);
    expect(shapeFills).toHaveLength(1);
    expect(shapeFills[0]?.matrix).toEqual([1, 0, 0, 1, 100, 50]);
    expect(shapeFills[0]?.alpha).toBe(1);

    expectBalanced(ctx);
    expect(ctx.matrix).toEqual([1, 0, 0, 1, 0, 0]);
    expect(ctx.globalAlpha).toBe(1);
  });

  test("samples the slide timeline at the frame's local time", () => {
    const scene = makeScene(1, [shapeNode("s1", { opacity: 1 })], {
      timeline: makeTimeline(1000, [fadeTrack("s1", 1000)]),
    });
    const before = JSON.stringify(scene);
    const scenes = [scene];
    const plan = planExport(scenes, { fps: 30, defaultSlideDurationMs: 9999 });
    expect(plan.totalFrames).toBe(30);

    const at = (frameIndex: number): MockCtx => {
      const ctx = new MockCtx();
      expect(render(ctx, scenes, plan, frameIndex).exact).toBe(true);
      expectBalanced(ctx);
      return ctx;
    };

    // Fade-in from 0 at t=0 to base opacity 1 at t=1000ms.
    expect(fills(at(0))[0]?.alpha).toBeCloseTo(0, 10);
    expect(fills(at(15))[0]?.alpha).toBeCloseTo(0.5, 10);
    expect(fills(at(29))[0]?.alpha).toBeCloseTo(29 / 30, 10);

    // Sampling never mutates the source scene.
    expect(JSON.stringify(scene)).toBe(before);
  });

  test("stretches scenes to plan dimensions with clip and preserves caller transform", () => {
    const scenes = [makeScene(1, [shapeNode("s1")])];
    const plan = planExport(scenes, {
      fps: 30,
      defaultSlideDurationMs: 1000,
      width: 1280,
      height: 720,
    });
    const ctx = new MockCtx();
    // Simulate a caller-owned DPR transform (must be preserved).
    ctx.scale(2, 2);
    ctx.globalAlpha = 0.75;
    const beforeCalls = ctx.calls.length;

    const result = render(ctx, scenes, plan, 0);
    expect(result).toEqual({ exact: true });

    const newCalls = ctx.calls.slice(beforeCalls);
    const clears = newCalls.filter((c) => c.op === "clearRect");
    expect(clears[0]?.args).toEqual([0, 0, 1280, 720]);
    expect(clears[0]?.matrix).toEqual([2, 0, 0, 2, 0, 0]);

    const clipRect = newCalls.find((c) => c.op === "rect");
    expect(clipRect?.args).toEqual([0, 0, 1280, 720]);
    expect(clipRect?.matrix).toEqual([2, 0, 0, 2, 0, 0]);

    const scales = newCalls.filter((c) => c.op === "scale");
    expect(scales.some((c) => c.args[0] === 1280 / 960 && c.args[1] === 720 / 540)).toBe(true);

    const sx = 2 * (1280 / 960);
    const sy = 2 * (720 / 540);
    const background = newCalls.find((c) => c.op === "fillRect");
    expect(background?.matrix[0]).toBeCloseTo(sx, 10);
    expect(background?.matrix[3]).toBeCloseTo(sy, 10);
    expect(background?.alpha).toBeCloseTo(0.75, 10);

    const shapeFill = newCalls.find((c) => c.op === "fill");
    expectClose(shapeFill?.matrix[4] ?? Number.NaN, sx * 100, 8);
    expectClose(shapeFill?.matrix[5] ?? Number.NaN, sy * 50, 8);
    expectClose(shapeFill?.alpha ?? Number.NaN, 0.75, 10);

    expectBalanced(ctx);
    expect(ctx.matrix).toEqual([2, 0, 0, 2, 0, 0]);
    expect(ctx.globalAlpha).toBe(0.75);
  });

  test("maps scene width/height to plan width/height independently (no letterboxing)", () => {
    const scenes = [makeScene(1, [shapeNode("s1")])];
    const plan = planExport(scenes, {
      fps: 30,
      defaultSlideDurationMs: 1000,
      width: 1200,
      height: 540,
    });
    const ctx = new MockCtx();
    expect(render(ctx, scenes, plan, 0).exact).toBe(true);

    expect(callsOf(ctx, "scale").some((c) => c.args[0] === 1.25 && c.args[1] === 1)).toBe(true);
    const background = callsOf(ctx, "fillRect")[0];
    expect(background?.matrix[0]).toBeCloseTo(1.25, 10);
    expect(background?.matrix[3]).toBe(1);
    const shapeFill = fills(ctx)[0];
    expectClose(shapeFill?.matrix[4] ?? Number.NaN, 125, 8);
    expect(shapeFill?.matrix[5]).toBe(50);
    expectBalanced(ctx);
  });

  test("passes the image provider through to renderSlide", () => {
    const source = { id: "picture-source" } as unknown as CanvasImageSource;
    const resource: ImageResource = { source, width: 100, height: 50 };
    const scenes = [makeScene(1, [pictureNode("p1", "ppt/media/image1.png")])];
    const plan = planExport(scenes, { fps: 30, defaultSlideDurationMs: 1000 });

    const withImages = new MockCtx();
    expect(render(withImages, scenes, plan, 0, { images: imageProvider({ "ppt/media/image1.png": resource }) }).exact).toBe(true);
    const draws = callsOf(withImages, "drawImage");
    expect(draws.length).toBeGreaterThan(0);
    expect(draws[0]?.args[0]).toBe(source);
    expectBalanced(withImages);

    const withoutImages = new MockCtx();
    expect(render(withoutImages, scenes, plan, 0).exact).toBe(true);
    expect(callsOf(withoutImages, "drawImage")).toHaveLength(0);
    expectBalanced(withoutImages);
  });
});

// ---------------------------------------------------------------------------
// Morph transitions
// ---------------------------------------------------------------------------

describe("renderExportFrame morph transitions", () => {
  test("renders sampleMorphScene output without scratch canvases", () => {
    const fromScene = makeScene(1, [
      shapeNode("s1", { transform: tf({ x: 0, y: 10, width: 100, height: 100 }) }),
    ]);
    const toScene = makeScene(2, [
      shapeNode("s1", {
        transform: tf({ x: 200, y: 10, width: 300, height: 100 }),
        fill: solid(BLUE),
      }),
    ]);
    toScene.transition = { type: "morph" };
    const beforeFrom = JSON.stringify(fromScene);
    const beforeTo = JSON.stringify(toScene);

    const scenes = [fromScene, toScene];
    const plan = planExport(scenes, {
      fps: 30,
      defaultSlideDurationMs: 1000,
      defaultTransitionDurationMs: 1000,
    });
    // slide A [0,30), morph [30,60), slide B [60,90)
    expect(plan.segments.map((s) => [s.kind, s.startFrame, s.frameCount])).toEqual([
      ["slide", 0, 30],
      ["transition", 30, 30],
      ["slide", 60, 30],
    ]);
    const factory = makeFactory();
    const options: ExportFrameRenderOptions = {
      createCanvas: (w, h) => {
        throw new Error(`morph must not request scratch canvases (${w}x${h})`);
      },
    };

    const ctx = new MockCtx();
    // Frame 45: local transition progress = (1500 - 1000) / 1000 = 0.5.
    // Eased t = 0.5 -> x = 0 + (200 - 0) * 0.5 = 100.
    const result = render(ctx, scenes, plan, 45, options);
    expect(result).toEqual({ exact: true, usedKind: "morph" });
    expect("warning" in result).toBe(false);
    expect(factory.created).toHaveLength(0);
    expectClose(fills(ctx)[0]?.matrix[4] ?? Number.NaN, 100, 6);
    expectClose(fills(ctx)[0]?.matrix[5] ?? Number.NaN, 10, 6);
    expectBalanced(ctx);

    const atStart = new MockCtx();
    expect(render(atStart, scenes, plan, 30, options)).toEqual({ exact: true, usedKind: "morph" });
    expectClose(fills(atStart)[0]?.matrix[4] ?? Number.NaN, 0, 6);

    const late = new MockCtx();
    expect(render(late, scenes, plan, 59, options).exact).toBe(true);
    const p = (59 * 1000) / 30 - 1000;
    const progress = p / 1000;
    const eased = progress * progress * (3 - 2 * progress);
    expectClose(fills(late)[0]?.matrix[4] ?? Number.NaN, 200 * eased, 6);

    // Frame 60 is slide B's first frame (toScene at time 0).
    const nextSlide = new MockCtx();
    expect(render(nextSlide, scenes, plan, 60, options)).toEqual({ exact: true });
    expectClose(fills(nextSlide)[0]?.matrix[4] ?? Number.NaN, 200, 6);

    expect(JSON.stringify(fromScene)).toBe(beforeFrom);
    expect(JSON.stringify(toScene)).toBe(beforeTo);
  });

  test("samples outgoing at its end and incoming at time 0 before morphing", () => {
    // Outgoing motion ends at x = 100 + 0.25 * 960 = 340.
    const fromScene = makeScene(
      1,
      [shapeNode("s1", { transform: tf({ x: 100, y: 10 }) })],
      {
        timeline: makeTimeline(1000, [
          motionTrack("s1", 1000, [
            { timeMs: 0, dx: 0, dy: 0 },
            { timeMs: 1000, dx: 0.25, dy: 0 },
          ]),
        ]),
      },
    );
    // Incoming motion starts at dx=0.2 -> x = 100 + 0.2 * 960 = 292.
    const toScene = makeScene(
      2,
      [shapeNode("s1", { transform: tf({ x: 100, y: 10 }) })],
      {
        timeline: makeTimeline(1000, [
          motionTrack("s1", 1000, [
            { timeMs: 0, dx: 0.2, dy: 0 },
            { timeMs: 1000, dx: 0.4, dy: 0 },
          ]),
        ]),
      },
    );
    toScene.transition = { type: "morph" };
    const scenes = [fromScene, toScene];
    const plan = planExport(scenes, { fps: 30 });
    expect(plan.totalFrames).toBe(90);
    const options: ExportFrameRenderOptions = {
      createCanvas: () => {
        throw new Error("morph must not use scratch canvases");
      },
    };

    const startCtx = new MockCtx();
    expect(render(startCtx, scenes, plan, 30, options)).toEqual({ exact: true, usedKind: "morph" });
    // Progress 0 -> outgoing sampled at its end (x=340).
    expectClose(fills(startCtx)[0]?.matrix[4] ?? Number.NaN, 340, 5);

    const midCtx = new MockCtx();
    expect(render(midCtx, scenes, plan, 45, options).exact).toBe(true);
    // Midpoint between outgoing end x=340 and incoming start x=292.
    expectClose(fills(midCtx)[0]?.matrix[4] ?? Number.NaN, 316, 5);

    // Incoming slide starts at time 0 -> x=292.
    const toCtx = new MockCtx();
    expect(render(toCtx, scenes, plan, 60, options)).toEqual({ exact: true });
    expectClose(fills(toCtx)[0]?.matrix[4] ?? Number.NaN, 292, 5);
    expectBalanced(startCtx);
    expectBalanced(midCtx);
    expectBalanced(toCtx);
  });

  test("scales the morphed scene to plan dimensions", () => {
    const fromScene = makeScene(1, [
      shapeNode("s1", { transform: tf({ x: 0, y: 10, width: 100, height: 100 }) }),
    ]);
    const toScene = makeScene(2, [
      shapeNode("s1", { transform: tf({ x: 200, y: 10, width: 300, height: 100 }) }),
    ]);
    toScene.transition = { type: "morph" };
    const scenes = [fromScene, toScene];
    const plan = planExport(scenes, {
      fps: 30,
      defaultSlideDurationMs: 1000,
      defaultTransitionDurationMs: 1000,
      width: 1920,
      height: 1080,
    });
    const ctx = new MockCtx();
    expect(render(ctx, scenes, plan, 45)).toEqual({ exact: true, usedKind: "morph" });
    const fill = fills(ctx)[0];
    expectClose(fill?.matrix[0] ?? Number.NaN, 2, 6);
    expectClose(fill?.matrix[3] ?? Number.NaN, 2, 6);
    expectClose(fill?.matrix[4] ?? Number.NaN, 200, 6);
    expectClose(fill?.matrix[5] ?? Number.NaN, 20, 6);
    expect(callsOf(ctx, "scale").some((c) => c.args[0] === 2 && c.args[1] === 2)).toBe(true);
    expectBalanced(ctx);
  });

  test("surfaces MorphResult warnings and reports fallback as exact:false", () => {
    const matchedFrom = makeScene(1, [shapeNode("s1")]);
    const matchedTo = makeScene(2, [shapeNode("s1", { transform: tf({ x: 150 }) })]);
    matchedTo.transition = { type: "morph", raw: { option: "byWord" } };
    const matchedScenes = [matchedFrom, matchedTo];
    const matchedPlan = planExport(matchedScenes, {
      fps: 30,
      defaultSlideDurationMs: 1000,
      defaultTransitionDurationMs: 1000,
    });
    const matchedCtx = new MockCtx();
    const matchedResult = render(matchedCtx, matchedScenes, matchedPlan, 45);
    expect(matchedResult.exact).toBe(true);
    expect(matchedResult.usedKind).toBe("morph");
    expect(matchedResult.warning).toContain("approximated");
    expectBalanced(matchedCtx);

    // Different geometry and no shared id/name => no matches => crossfade fallback.
    const unmatchedFrom = makeScene(1, [shapeNode("a", { geometry: "rect" })]);
    const unmatchedTo = makeScene(2, [
      shapeNode("b", { geometry: "ellipse", transform: tf({ x: 400, y: 300 }) }),
    ]);
    unmatchedTo.transition = { type: "morph" };
    const unmatchedScenes = [unmatchedFrom, unmatchedTo];
    const unmatchedPlan = planExport(unmatchedScenes, {
      fps: 30,
      defaultSlideDurationMs: 1000,
      defaultTransitionDurationMs: 1000,
    });
    const unmatchedCtx = new MockCtx();
    const unmatchedResult = render(unmatchedCtx, unmatchedScenes, unmatchedPlan, 45);
    expect(unmatchedResult.exact).toBe(false);
    expect(unmatchedResult.usedKind).toBe("morph");
    expect(unmatchedResult.warning).toContain("crossfade fallback");
    expect(fills(unmatchedCtx).length).toBeGreaterThan(0);
    expectBalanced(unmatchedCtx);
  });
});

// ---------------------------------------------------------------------------
// Non-morph transitions
// ---------------------------------------------------------------------------

describe("renderExportFrame Canvas2D transitions", () => {
  function twoSlidePlan(
    transition: SlideScene["transition"],
    options: Parameters<typeof planExport>[1] = {},
  ): { scenes: SlideScene[]; plan: ExportPlan } {
    const fromScene = makeScene(1, [shapeNode("from")]);
    const toScene = makeScene(2, [shapeNode("to", { fill: solid(GREEN) })]);
    if (transition !== undefined) toScene.transition = transition;
    const scenes = [fromScene, toScene];
    const plan = planExport(scenes, {
      fps: 30,
      defaultSlideDurationMs: 1000,
      defaultTransitionDurationMs: 1000,
      ...options,
    });
    return { scenes, plan };
  }

  test("fade transition pre-renders both slides into scratch canvases and composites them", () => {
    const { scenes, plan } = twoSlidePlan(fadeTransition(1000));
    // slide A [0,30), fade [30,60), slide B [60,90)
    const factory = makeFactory();
    const ctx = new MockCtx();
    const result = render(ctx, scenes, plan, 45, { createCanvas: factory.createCanvas });

    expect(result).toEqual({ exact: true, usedKind: "fade" });
    expect("warning" in result).toBe(false);
    expect(factory.created).toHaveLength(2);
    expect(factory.created.map((c) => [c.width, c.height])).toEqual([
      [960, 540],
      [960, 540],
    ]);

    const [fromCanvas, toCanvas] = factory.created;
    expect(fromCanvas).toBeDefined();
    expect(toCanvas).toBeDefined();
    // Scratch canvases render outgoing then incoming scenes at plan size.
    for (const canvas of factory.created) {
      expectBalanced(canvas.ctx);
      expect(callsOf(canvas.ctx, "clearRect")[0]?.args).toEqual([0, 0, 960, 540]);
      expect(callsOf(canvas.ctx, "clip")).toHaveLength(1);
    }
    expect(fills(fromCanvas!.ctx)).toHaveLength(1);
    expect(fills(fromCanvas!.ctx)[0]?.fillStyle).toBe(colorToCss(RED));
    expect(fills(toCanvas!.ctx)).toHaveLength(1);
    expect(fills(toCanvas!.ctx)[0]?.fillStyle).toBe(colorToCss(GREEN));
    expect(callsOf(fromCanvas!.ctx, "drawImage")).toHaveLength(0);
    expect(callsOf(toCanvas!.ctx, "drawImage")).toHaveLength(0);

    // Output context: cleared + clipped before compositing, then fade draws both images.
    expect(callsOf(ctx, "clearRect")[0]?.args).toEqual([0, 0, 960, 540]);
    expect(callsOf(ctx, "rect")[0]?.args).toEqual([0, 0, 960, 540]);
    const draws = callsOf(ctx, "drawImage");
    expect(draws).toHaveLength(2);
    expect(draws[0]?.args[0]).toBe(fromCanvas as unknown as CanvasImageSource);
    expect(draws[1]?.args[0]).toBe(toCanvas as unknown as CanvasImageSource);
    expect(draws[0]?.args.slice(1)).toEqual([0, 0, 960, 540]);
    expect(draws[1]?.args.slice(1)).toEqual([0, 0, 960, 540]);
    // Fade paints outgoing opaque, then incoming at alpha = progress.
    expect(draws[0]?.alpha).toBeCloseTo(1, 10);
    expect(draws[1]?.alpha).toBeCloseTo(0.5, 10);
    expectBalanced(ctx);
    expect(ctx.matrix).toEqual([1, 0, 0, 1, 0, 0]);
    expect(ctx.globalAlpha).toBe(1);
  });

  test("fade endpoints: progress 0 draws only outgoing, near 1 weights incoming", () => {
    const { scenes, plan } = twoSlidePlan(fadeTransition(1000));

    const firstFactory = makeFactory();
    const firstCtx = new MockCtx();
    const firstResult = render(firstCtx, scenes, plan, 30, { createCanvas: firstFactory.createCanvas });
    expect(firstResult).toEqual({ exact: true, usedKind: "fade" });
    expect(firstFactory.created).toHaveLength(2);
    expect(frameInfoAt(plan, 30)?.progress).toBe(0);
    const firstDraws = callsOf(firstCtx, "drawImage");
    expect(firstDraws).toHaveLength(1);
    expect(firstDraws[0]?.args[0]).toBe(firstFactory.created[0] as unknown as CanvasImageSource);
    expect(firstDraws[0]?.alpha).toBe(1);
    expectBalanced(firstCtx);

    const lateFactory = makeFactory();
    const lateCtx = new MockCtx();
    const lateResult = render(lateCtx, scenes, plan, 59, { createCanvas: lateFactory.createCanvas });
    expect(lateResult).toEqual({ exact: true, usedKind: "fade" });
    const progress = ((59 * 1000) / 30 - 1000) / 1000;
    const lateDraws = callsOf(lateCtx, "drawImage");
    expect(lateDraws).toHaveLength(2);
    expect(lateDraws[0]?.alpha).toBeCloseTo(1, 10);
    // Fade uses the calibrated smoothstep easing.
    const eased = progress * progress * (3 - 2 * progress);
    expect(lateDraws[1]?.alpha).toBeCloseTo(eased, 10);

    // Frame 60 is a slide segment: no scratch canvases, no transition compositing.
    const slideFactory = makeFactory();
    const slideCtx = new MockCtx();
    const slideResult = render(slideCtx, scenes, plan, 60, {
      createCanvas: slideFactory.createCanvas,
    });
    expect(slideResult).toEqual({ exact: true });
    expect(slideFactory.created).toHaveLength(0);
    expect(callsOf(slideCtx, "drawImage")).toHaveLength(0);
    expect(fills(slideCtx)[0]?.fillStyle).toBe(colorToCss(GREEN));
    expectBalanced(slideCtx);
  });

  test("samples outgoing at its end and incoming at time 0 for transitions", () => {
    const fromScene = makeScene(1, [shapeNode("s1")], {
      timeline: makeTimeline(1000, [fadeTrack("s1", 1000, { targetVisible: false })]),
    });
    const toScene = makeScene(2, [shapeNode("s1")], {
      timeline: makeTimeline(1000, [fadeTrack("s1", 1000)]),
    });
    toScene.transition = fadeTransition(1000);
    const scenes = [fromScene, toScene];
    const plan = planExport(scenes, { fps: 30 });
    expect(plan.segments.map((s) => [s.kind, s.durationMs])).toEqual([
      ["slide", 1000],
      ["transition", 1000],
      ["slide", 1000],
    ]);

    const factory = makeFactory();
    const ctx = new MockCtx();
    expect(render(ctx, scenes, plan, 45, { createCanvas: factory.createCanvas }).exact).toBe(true);
    expect(factory.created).toHaveLength(2);
    // Outgoing hold-exit ends at opacity 0; incoming fade-in starts at opacity 0.
    expect(fills(factory.created[0]!.ctx)[0]?.alpha).toBeCloseTo(0, 10);
    expect(fills(factory.created[1]!.ctx)[0]?.alpha).toBeCloseTo(0, 10);
    expectBalanced(factory.created[0]!.ctx);
    expectBalanced(factory.created[1]!.ctx);
    expectBalanced(ctx);
  });

  test("passes transition direction/raw attributes through to the compositor", () => {
    const { scenes, plan } = twoSlidePlan({
      type: "push",
      durationMs: 1000,
      raw: { dir: "r" },
    });
    const factory = makeFactory();
    const ctx = new MockCtx();
    const result = render(ctx, scenes, plan, 45, { createCanvas: factory.createCanvas });
    expect(result).toEqual({ exact: true, usedKind: "push" });
    const [fromCanvas, toCanvas] = factory.created;
    const draws = callsOf(ctx, "drawImage");
    expect(draws).toHaveLength(2);
    expect(draws[0]?.args[0]).toBe(fromCanvas as unknown as CanvasImageSource);
    expect(draws[1]?.args[0]).toBe(toCanvas as unknown as CanvasImageSource);
    // dir "r": outgoing moves right by w*progress (+480), incoming enters from left (-480).
    expectClose(draws[0]?.matrix[4] ?? Number.NaN, 480, 6);
    expectClose(draws[1]?.matrix[4] ?? Number.NaN, -480, 6);
    expectBalanced(ctx);
  });

  test("passes the image provider to both scratch canvases", () => {
    const fromSource = { id: "from-image" } as unknown as CanvasImageSource;
    const toSource = { id: "to-image" } as unknown as CanvasImageSource;
    const fromScene = makeScene(1, [pictureNode("p1", "ppt/media/from.png")]);
    const toScene = makeScene(2, [pictureNode("p2", "ppt/media/to.png")]);
    toScene.transition = fadeTransition(1000);
    const scenes = [fromScene, toScene];
    const plan = planExport(scenes, { fps: 30, defaultSlideDurationMs: 1000 });
    const images = imageProvider({
      "ppt/media/from.png": { source: fromSource, width: 100, height: 50 },
      "ppt/media/to.png": { source: toSource, width: 100, height: 50 },
    });

    const factory = makeFactory();
    const ctx = new MockCtx();
    expect(
      render(ctx, scenes, plan, 45, { createCanvas: factory.createCanvas, images }).exact,
    ).toBe(true);
    const fromDraw = callsOf(factory.created[0]!.ctx, "drawImage");
    const toDraw = callsOf(factory.created[1]!.ctx, "drawImage");
    expect(fromDraw.length).toBeGreaterThan(0);
    expect(toDraw.length).toBeGreaterThan(0);
    expect(fromDraw[0]?.args[0]).toBe(fromSource);
    expect(toDraw[0]?.args[0]).toBe(toSource);
    expect(factory.created[0]!.ctx.calls.some((c) => c.op === "clip")).toBe(true);
    expect(factory.created[1]!.ctx.calls.some((c) => c.op === "clip")).toBe(true);
  });

  test("scales both scratch canvases to plan dimensions and preserves caller state", () => {
    const { scenes, plan } = twoSlidePlan(fadeTransition(1000), {
      width: 1920,
      height: 1080,
    });
    const factory = makeFactory();
    const ctx = new MockCtx();
    ctx.scale(2, 2);
    ctx.globalAlpha = 0.5;
    ctx.globalCompositeOperation = "screen";

    const result = render(ctx, scenes, plan, 45, { createCanvas: factory.createCanvas });
    expect(result).toEqual({ exact: true, usedKind: "fade" });
    for (const canvas of factory.created) {
      expect(canvas.width).toBe(1920);
      expect(canvas.height).toBe(1080);
      expect(callsOf(canvas.ctx, "scale").some((c) => c.args[0] === 2 && c.args[1] === 2)).toBe(true);
      const bg = callsOf(canvas.ctx, "fillRect")[0];
      expect(bg?.matrix[0]).toBeCloseTo(2, 10);
      expect(bg?.matrix[3]).toBeCloseTo(2, 10);
      expectBalanced(canvas.ctx);
    }
    // The compositor runs under the caller's transform and alpha.
    const draws = callsOf(ctx, "drawImage");
    expect(draws).toHaveLength(2);
    expect(draws[0]?.matrix).toEqual([2, 0, 0, 2, 0, 0]);
    // Caller alpha 0.5 multiplies both fade layers (outgoing opaque, incoming at progress 0.5).
    expect(draws[0]?.alpha).toBeCloseTo(0.5, 10);
    expect(draws[1]?.alpha).toBeCloseTo(0.25, 10);
    expectBalanced(ctx);
    expect(ctx.matrix).toEqual([2, 0, 0, 2, 0, 0]);
    expect(ctx.globalAlpha).toBe(0.5);
    expect(ctx.globalCompositeOperation).toBe("screen");
  });

  test("Tier 1/2/3 and unknown transition kinds fall back to fade with exact:false + warning", () => {
    const cases: Array<[string, string]> = [
      ["flip", "fade"],
      ["cube", "fade"],
      ["ripple", "fade"],
      ["mystery", "fade"],
    ];
    for (const [kind, usedKind] of cases) {
      const { scenes, plan } = twoSlidePlan({ type: kind, durationMs: 1000 });
      const factory = makeFactory();
      const ctx = new MockCtx();
      const result = render(ctx, scenes, plan, 45, { createCanvas: factory.createCanvas });
      expect(result.exact).toBe(false);
      expect(result.usedKind).toBe(usedKind);
      expect(result.warning).toContain(kind);
      // Still draws a non-blank fade fallback frame (both textures).
      const draws = callsOf(ctx, "drawImage");
      expect(draws).toHaveLength(2);
      expect(factory.created).toHaveLength(2);
      expect(factory.created.every((c) => fills(c.ctx).length === 1)).toBe(true);
      for (const canvas of factory.created) expectBalanced(canvas.ctx);
      expectBalanced(ctx);
    }
  });

  test("cut transition switches at the midpoint through the Canvas2D compositor", () => {
    const { scenes, plan } = twoSlidePlan({ type: "cut" });
    // cut default duration 1000 => transition [30,60); midpoint frame 45 -> progress 0.5
    const factory = makeFactory();
    const ctx = new MockCtx();
    const result = render(ctx, scenes, plan, 45, { createCanvas: factory.createCanvas });
    expect(result).toEqual({ exact: true, usedKind: "cut" });
    const draws = callsOf(ctx, "drawImage");
    expect(draws).toHaveLength(1);
    expect(draws[0]?.args[0]).toBe(factory.created[1] as unknown as CanvasImageSource);
    expectBalanced(ctx);

    const earlyFactory = makeFactory();
    const earlyCtx = new MockCtx();
    expect(render(earlyCtx, scenes, plan, 44, { createCanvas: earlyFactory.createCanvas }).exact).toBe(true);
    const earlyDraws = callsOf(earlyCtx, "drawImage");
    expect(earlyDraws).toHaveLength(1);
    expect(earlyDraws[0]?.args[0]).toBe(earlyFactory.created[0] as unknown as CanvasImageSource);
  });

  test("scratch canvas failures throw before touching the output context", () => {
    const { scenes, plan } = twoSlidePlan(fadeTransition(1000));
    const boom = new MockCtx();
    expect(() =>
      render(boom, scenes, plan, 45, {
        createCanvas: () => {
          throw new Error("factory boom");
        },
      }),
    ).toThrow(/factory boom/);
    expect(boom.calls).toHaveLength(0);

    const noContext = new MockCtx();
    expect(() =>
      render(noContext, scenes, plan, 45, {
        createCanvas: () =>
          ({ width: 0, height: 0, getContext: () => null }) as unknown as HTMLCanvasElement,
      }),
    ).toThrow(/2D context/);
    expect(noContext.calls).toHaveLength(0);

    const noGetContext = new MockCtx();
    expect(() =>
      render(noGetContext, scenes, plan, 45, {
        createCanvas: () => ({}) as unknown as HTMLCanvasElement,
      }),
    ).toThrow(/2D context/);
    expect(noGetContext.calls).toHaveLength(0);
  });

  test("throws when no canvas factory is available (Bun has no OffscreenCanvas/document)", () => {
    const { scenes, plan } = twoSlidePlan(fadeTransition(1000));
    if (typeof OffscreenCanvas === "undefined" && typeof document === "undefined") {
      const ctx = new MockCtx();
      expect(() => render(ctx, scenes, plan, 45)).toThrow(/createCanvas|scratch canvas/i);
      expect(ctx.calls).toHaveLength(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Invalid requests / full-plan smoke
// ---------------------------------------------------------------------------

describe("renderExportFrame validation and sequencing", () => {
  function singleSlide(): { scenes: SlideScene[]; plan: ExportPlan } {
    const scenes = [makeScene(1, [shapeNode("s1")])];
    return { scenes, plan: planExport(scenes, { fps: 30, defaultSlideDurationMs: 1000 }) };
  }

  test("out-of-range or non-integer frame indices return exact:false without touching ctx", () => {
    const { scenes, plan } = singleSlide();
    for (const frameIndex of [-1, 30, 31, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const ctx = new MockCtx();
      const result = render(ctx, scenes, plan, frameIndex);
      expect(result.exact).toBe(false);
      expect(result.warning).toContain("frameIndex");
      expect(result.usedKind).toBeUndefined();
      expect(ctx.calls).toHaveLength(0);
    }
  });

  test("empty plans return a warning and draw nothing", () => {
    const plan = planExport([]);
    const ctx = new MockCtx();
    const result = render(ctx, [], plan, 0);
    expect(result.exact).toBe(false);
    expect(result.warning).toContain("frameIndex");
    expect(ctx.calls).toHaveLength(0);
  });

  test("missing scenes and invalid plan dimensions return exact:false without drawing", () => {
    const { scenes, plan } = singleSlide();

    const missingCtx = new MockCtx();
    const missing = render(missingCtx, [], plan, 0);
    expect(missing.exact).toBe(false);
    expect(missing.warning).toContain("scene for slide 1");
    expect(missingCtx.calls).toHaveLength(0);

    const zeroWidthCtx = new MockCtx();
    const zeroWidth = render(zeroWidthCtx, scenes, { ...plan, width: 0 }, 0);
    expect(zeroWidth.exact).toBe(false);
    expect(zeroWidth.warning).toContain("width/height");
    expect(zeroWidthCtx.calls).toHaveLength(0);

    const nanHeightCtx = new MockCtx();
    const nanHeight = render(nanHeightCtx, scenes, { ...plan, height: Number.NaN }, 0);
    expect(nanHeight.exact).toBe(false);
    expect(nanHeightCtx.calls).toHaveLength(0);
  });

  test("transition with missing outgoing scene reports a warning", () => {
    const fromScene = makeScene(1, [shapeNode("from")]);
    const toScene = makeScene(2, [shapeNode("to")]);
    toScene.transition = fadeTransition(1000);
    const plan = planExport([fromScene, toScene], { fps: 30, defaultSlideDurationMs: 1000 });
    const ctx = new MockCtx();
    const result = render(ctx, [undefined as unknown as SlideScene, toScene], plan, 45, {
      createCanvas: makeFactory().createCanvas,
    });
    expect(result.exact).toBe(false);
    expect(result.warning).toContain("outgoing scene");
    expect(ctx.calls).toHaveLength(0);
  });

  test("hand-built transition segment without transition metadata reports a warning", () => {
    const scenes = [makeScene(1, [shapeNode("a")]), makeScene(2, [shapeNode("b")])];
    const plan: ExportPlan = {
      fps: 30,
      width: 960,
      height: 540,
      totalFrames: 2,
      totalDurationMs: 2000 / 30,
      segments: [
        { kind: "transition", slideIndex: 2, fromSlideIndex: 1, durationMs: 1000, startFrame: 0, frameCount: 1, startMs: 0 },
        { kind: "slide", slideIndex: 2, durationMs: 1000, startFrame: 1, frameCount: 1, startMs: 1000 },
      ],
      slideIndices: [1, 2],
    };
    const ctx = new MockCtx();
    const withoutKind = render(ctx, scenes, plan, 0, { createCanvas: makeFactory().createCanvas });
    expect(withoutKind.exact).toBe(false);
    expect(withoutKind.warning).toContain("no transition descriptor");
    expect(ctx.calls).toHaveLength(0);

    // A manually specified transitionKind is still usable without scene.transition.
    const factory = makeFactory();
    const syntheticPlan: ExportPlan = {
      ...plan,
      segments: [
        { ...plan.segments[0]!, transitionKind: "fade" },
        plan.segments[1]!,
      ],
    };
    const syntheticCtx = new MockCtx();
    const synthetic = render(syntheticCtx, scenes, syntheticPlan, 0, {
      createCanvas: factory.createCanvas,
    });
    expect(synthetic).toEqual({ exact: true, usedKind: "fade" });
    expect(factory.created).toHaveLength(2);
    expectBalanced(syntheticCtx);
  });

  test("renders every frame of a mixed slide/transition plan deterministically", () => {
    const scenes = [
      makeScene(1, [shapeNode("s1", { fill: solid(RED) })], {
        timeline: makeTimeline(300, [fadeTrack("s1", 300)]),
      }),
      makeScene(2, [shapeNode("s1", { fill: solid(GREEN) })], {
        timeline: makeTimeline(300),
      }),
      makeScene(3, [shapeNode("s1", { fill: solid(BLUE) })], {
        timeline: makeTimeline(300),
      }),
    ];
    scenes[1]!.transition = fadeTransition(200);
    scenes[2]!.transition = { type: "morph", durationMs: 200 };
    const plan = planExport(scenes, { fps: 30 });
    expect(plan.segments.map((s) => [s.kind, s.slideIndex, s.startFrame, s.frameCount, s.durationMs])).toEqual([
      ["slide", 1, 0, 9, 300],
      ["transition", 2, 9, 6, 200],
      ["slide", 2, 15, 9, 300],
      ["transition", 3, 24, 6, 200],
      ["slide", 3, 30, 9, 300],
    ]);
    expect(plan.totalFrames).toBe(39);

    const seenKinds: string[] = [];
    for (let frame = 0; frame < plan.totalFrames; frame++) {
      const info = frameInfoAt(plan, frame);
      expect(info).toBeDefined();
      if (!info) continue;
      const ctx = new MockCtx();
      const factory = makeFactory();
      const result = render(ctx, scenes, plan, frame, { createCanvas: factory.createCanvas });
      expect(result.exact).toBe(true);
      expect(ctx.calls.length).toBeGreaterThan(0);
      expectBalanced(ctx);
      expect(callsOf(ctx, "clearRect")[0]?.args).toEqual([0, 0, 960, 540]);

      if (info.kind === "transition") {
        seenKinds.push(`${info.segmentIndex}:${result.usedKind}`);
        if (result.usedKind === "morph") {
          expect(factory.created).toHaveLength(0);
        } else {
          expect(factory.created).toHaveLength(2);
        }
      } else {
        expect(result).toEqual({ exact: true });
        expect(factory.created).toHaveLength(0);
      }
      expect(callsOf(ctx, "drawImage").length).toBeGreaterThanOrEqual(0);
    }
    expect(seenKinds).toEqual([
      "1:fade", "1:fade", "1:fade", "1:fade", "1:fade", "1:fade",
      "3:morph", "3:morph", "3:morph", "3:morph", "3:morph", "3:morph",
    ]);
  });
});
