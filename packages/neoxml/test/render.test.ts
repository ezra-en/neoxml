import { describe, expect, test } from "bun:test";
import type { OpcPackage } from "../src/opc/package.ts";
import type {
  ImageCrop,
  FontSpec,
  GradientStop,
  LaidOutLine,
  LaidOutText,
  LaidOutTextRun,
  Paint,
  RGBA,
  SceneConnectorNode,
  SceneChartNode,
  SceneGroupNode,
  SceneNode,
  ScenePictureNode,
  SceneShapeNode,
  SceneTableNode,
  SceneTableCell,
  SceneText,
  SceneTransform,
  SlideScene,
  StrokeStyle,
  TextRun,
} from "../src/scene/types.ts";
import {
  buildCanvasFont,
  colorToCss,
  drawSceneText,
  renderSlide,
  traceGeometry,
  type Ctx2D,
  type ImageProvider,
  type ImageResource,
  type RenderSlideOptions,
  type RenderStats,
} from "../src/render/canvas2d.ts";
import { collectImageParts, ImageStore } from "../src/render/images.ts";

// ---------------------------------------------------------------------------
// Recording mock 2D context
// ---------------------------------------------------------------------------

interface RecordedCall {
  op: string;
  args: unknown[];
  fillStyle: unknown;
  strokeStyle: unknown;
  font: string;
  lineWidth: number;
  globalAlpha: number;
  textBaseline: string;
  textAlign: string;
  lineCap: string;
  lineJoin: string;
  dash: number[];
  gradient?: MockGradient;
}

interface MockGradient {
  kind: "linear";
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  stops: Array<{ position: number; color: string }>;
  addColorStop(position: number, color: string): void;
}

interface MockState {
  fillStyle: unknown;
  strokeStyle: unknown;
  font: string;
  lineWidth: number;
  globalAlpha: number;
  textBaseline: string;
  textAlign: string;
  lineCap: string;
  lineJoin: string;
  dash: number[];
}

class MockCtx {
  fillStyle: unknown = "#000000";
  strokeStyle: unknown = "#000000";
  font = "10px sans-serif";
  lineWidth = 1;
  globalAlpha = 1;
  textBaseline = "alphabetic";
  textAlign = "left";
  lineCap = "butt";
  lineJoin = "miter";
  calls: RecordedCall[] = [];
  #dash: number[] = [];
  #stack: MockState[] = [];

  #record(op: string, args: unknown[]): void {
    this.calls.push({
      op,
      args,
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      font: this.font,
      lineWidth: this.lineWidth,
      globalAlpha: this.globalAlpha,
      textBaseline: this.textBaseline,
      textAlign: this.textAlign,
      lineCap: this.lineCap,
      lineJoin: this.lineJoin,
      dash: this.#dash.slice(),
    });
  }

  save(): void {
    this.#stack.push({
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      font: this.font,
      lineWidth: this.lineWidth,
      globalAlpha: this.globalAlpha,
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
      this.fillStyle = state.fillStyle;
      this.strokeStyle = state.strokeStyle;
      this.font = state.font;
      this.lineWidth = state.lineWidth;
      this.globalAlpha = state.globalAlpha;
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
    this.#record("translate", [x, y]);
  }
  rotate(angle: number): void {
    this.#record("rotate", [angle]);
  }
  scale(x: number, y: number): void {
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
  arc(...args: number[]): void {
    this.#record("arc", args);
  }
  arcTo(...args: number[]): void {
    this.#record("arcTo", args);
  }
  ellipse(...args: number[]): void {
    this.#record("ellipse", args);
  }
  bezierCurveTo(...args: number[]): void {
    this.#record("bezierCurveTo", args);
  }
  quadraticCurveTo(...args: number[]): void {
    this.#record("quadraticCurveTo", args);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.#record("rect", [x, y, w, h]);
  }
  clip(): void {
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
  createLinearGradient(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): MockGradient {
    const gradient: MockGradient = {
      kind: "linear",
      x0,
      y0,
      x1,
      y1,
      stops: [],
      addColorStop: (position: number, color: string): void => {
        gradient.stops.push({ position, color });
        this.#record("addColorStop", [position, color]);
      },
    };
    this.#record("createLinearGradient", [x0, y0, x1, y1]);
    const recorded = this.calls[this.calls.length - 1];
    if (recorded !== undefined) recorded.gradient = gradient;
    return gradient;
  }
}

function render(
  scene: SlideScene,
  options?: RenderSlideOptions,
  ctx: MockCtx = new MockCtx(),
): { ctx: MockCtx; stats: RenderStats } {
  const stats = renderSlide(ctx as unknown as Ctx2D, scene, options);
  return { ctx, stats };
}

function callsOf(ctx: MockCtx, ...ops: string[]): RecordedCall[] {
  return ctx.calls.filter((call) => ops.includes(call.op));
}

function opNames(ctx: MockCtx): string[] {
  return ctx.calls.map((call) => call.op);
}

function expectClose(actual: number, expected: number, digits = 6): void {
  expect(actual).toBeCloseTo(expected, digits);
}

function expectBalanced(ctx: MockCtx): void {
  expect(callsOf(ctx, "save").length).toBe(callsOf(ctx, "restore").length);
}

// ---------------------------------------------------------------------------
// Synthetic scene fixtures (hand-built; does not use the scene builder)
// ---------------------------------------------------------------------------

const WHITE: RGBA = { r: 255, g: 255, b: 255, a: 1 };
const RED: RGBA = { r: 255, g: 0, b: 0, a: 1 };
const GREEN: RGBA = { r: 0, g: 128, b: 0, a: 1 };
const BLUE: RGBA = { r: 0, g: 0, b: 255, a: 0.5 };
const BLACK: RGBA = { r: 0, g: 0, b: 0, a: 1 };
const NONE: Paint = { type: "none" };

function solid(color: RGBA): Paint {
  return { type: "solid", color };
}

function tx(overrides: Partial<SceneTransform> = {}): SceneTransform {
  return {
    x: 10,
    y: 20,
    width: 100,
    height: 50,
    rotation: 0,
    flipH: false,
    flipV: false,
    ...overrides,
  };
}

function shape(overrides: Partial<SceneShapeNode> = {}): SceneShapeNode {
  return {
    id: "s1",
    name: "Shape 1",
    kind: "shape",
    transform: tx(),
    opacity: 1,
    geometry: "rect",
    fill: solid(RED),
    ...overrides,
  };
}

function connector(
  overrides: Partial<SceneConnectorNode> = {},
): SceneConnectorNode {
  return {
    id: "c1",
    name: "Connector 1",
    kind: "connector",
    transform: tx(),
    opacity: 1,
    geometry: "straightConnector1",
    stroke: { paint: solid(BLACK), width: 2 },
    ...overrides,
  };
}

function pictureNode(
  overrides: Partial<ScenePictureNode> = {},
): ScenePictureNode {
  return {
    id: "p1",
    name: "Picture 1",
    kind: "picture",
    transform: tx({ x: 50, y: 60, width: 120, height: 80 }),
    opacity: 1,
    geometry: "rect",
    image: { part: "ppt/media/pic.png" },
    ...overrides,
  };
}

function groupNode(overrides: Partial<SceneGroupNode> = {}): SceneGroupNode {
  return {
    id: "g1",
    name: "Group 1",
    kind: "group",
    transform: tx({ x: 100, y: 100, width: 200, height: 100 }),
    opacity: 1,
    children: [],
    ...overrides,
  };
}

function scene(overrides: Partial<SlideScene> = {}): SlideScene {
  return {
    index: 1,
    width: 960,
    height: 540,
    pixelsPerEmu: 1 / 9525,
    background: { fill: solid(WHITE) },
    nodes: [],
    warnings: [],
    ...overrides,
  };
}

function textRun(overrides: Partial<TextRun> = {}): TextRun {
  return {
    text: "run",
    fontSize: 20,
    fontFamily: "Arial",
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    color: { r: 10, g: 20, b: 30, a: 1 },
    ...overrides,
  };
}

function laidOutRun(
  text: string,
  x: number,
  width: number,
  baselineY: number,
  style: TextRun = textRun({ text }),
): LaidOutTextRun {
  return { text, x, width, baselineY, style };
}

function layoutOf(
  lines: LaidOutLine[],
  overrides: Partial<LaidOutText> = {},
): LaidOutText {
  return {
    lines,
    totalHeight: 0,
    contentWidth: 0,
    contentHeight: 0,
    overflow: false,
    fontScale: 1,
    ...overrides,
  };
}

function fakeImage(
  width = 400,
  height = 200,
  name = "source",
): ImageResource & { source: { name: string } } {
  return {
    source: { name } as unknown as CanvasImageSource,
    width,
    height,
  } as ImageResource & { source: { name: string } };
}

function providerFor(
  entries: Record<string, ImageResource>,
): ImageProvider {
  return {
    get: (part: string): ImageResource | undefined => entries[part],
  };
}

// ---------------------------------------------------------------------------
// Color / font helpers
// ---------------------------------------------------------------------------

describe("colorToCss", () => {
  test("formats rgba with rounded channels and clamped alpha", () => {
    expect(colorToCss({ r: 255, g: 0, b: 0, a: 1 })).toBe(
      "rgba(255, 0, 0, 1)",
    );
    expect(colorToCss({ r: 12.4, g: 200.6, b: 0.4, a: 0.5 })).toBe(
      "rgba(12, 201, 0, 0.5)",
    );
  });

  test("clamps out-of-range channels and alpha", () => {
    expect(colorToCss({ r: 300, g: -5, b: 255.9, a: 2 })).toBe(
      "rgba(255, 0, 255, 1)",
    );
    expect(colorToCss({ r: -0.4, g: 128, b: 127.5, a: -1 })).toBe(
      "rgba(0, 128, 128, 0)",
    );
  });
});

describe("buildCanvasFont", () => {
  const base: FontSpec = {
    fontSize: 16,
    fontFamily: "Arial",
    bold: false,
    italic: false,
  };

  test("plain, bold and italic variants", () => {
    expect(buildCanvasFont(base)).toBe("16px Arial");
    expect(buildCanvasFont({ ...base, bold: true })).toBe("bold 16px Arial");
    expect(buildCanvasFont({ ...base, italic: true })).toBe(
      "italic 16px Arial",
    );
    expect(
      buildCanvasFont({ ...base, bold: true, italic: true, fontSize: 24 }),
    ).toBe("italic bold 24px Arial");
  });

  test("quotes family names containing spaces", () => {
    expect(buildCanvasFont({ ...base, fontFamily: "Segoe UI" })).toBe(
      '16px "Segoe UI"',
    );
    expect(buildCanvasFont({ ...base, fontFamily: "  Times New Roman  " })).toBe(
      '16px "Times New Roman"',
    );
  });

  test("keeps quoted names, generic families and fallback lists", () => {
    expect(buildCanvasFont({ ...base, fontFamily: '"Segoe UI"' })).toBe(
      '16px "Segoe UI"',
    );
    expect(buildCanvasFont({ ...base, fontFamily: "sans-serif" })).toBe(
      "16px sans-serif",
    );
    expect(
      buildCanvasFont({ ...base, fontFamily: '"Segoe UI", Arial, sans-serif' }),
    ).toBe('16px "Segoe UI", Arial, sans-serif');
    expect(buildCanvasFont({ ...base, fontFamily: "Arial, sans-serif" })).toBe(
      "16px Arial, sans-serif",
    );
  });

  test("falls back to sans-serif for empty family", () => {
    expect(buildCanvasFont({ ...base, fontFamily: "   " })).toBe(
      "16px sans-serif",
    );
  });
});

// ---------------------------------------------------------------------------
// Background and clearing
// ---------------------------------------------------------------------------

describe("background", () => {
  test("clears canvas and fills slide background", () => {
    const warnings = ["unsupported: thing"];
    const s = scene({ warnings });
    const { ctx, stats } = render(s);
    expect(ctx.calls[0]?.op).toBe("save");
    const clear = callsOf(ctx, "clearRect")[0];
    expect(clear?.args).toEqual([0, 0, 960, 540]);
    const fillRect = callsOf(ctx, "fillRect")[0];
    expect(fillRect?.args).toEqual([0, 0, 960, 540]);
    expect(fillRect?.fillStyle).toBe("rgba(255, 255, 255, 1)");
    expect(opNames(ctx)[0]).toBe("save");
    expect(opNames(ctx).at(-1)).toBe("restore");
    expectBalanced(ctx);
    expect(stats.nodes).toBe(0);
    expect(stats.textLines).toBe(0);
    expect(stats.images).toBe(0);
    expect(stats.missingImages).toEqual([]);
    expect(stats.warnings).toEqual(warnings);
    expect(stats.warnings).not.toBe(warnings);
    expect(Number.isFinite(stats.durationMs)).toBe(true);
    expect(stats.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("clear: false skips clearRect", () => {
    const { ctx } = render(scene(), { clear: false });
    expect(callsOf(ctx, "clearRect").length).toBe(0);
    expect(callsOf(ctx, "fillRect").length).toBe(1);
  });

  test("background paint none skips fillRect", () => {
    const { ctx } = render(
      scene({ background: { fill: NONE } }),
    );
    expect(callsOf(ctx, "fillRect").length).toBe(0);
    expect(callsOf(ctx, "clearRect").length).toBe(1);
  });

  test("background fill supports linear gradients over the slide box", () => {
    const s = scene({
      background: {
        fill: {
          type: "linearGradient",
          angle: 90,
          stops: [
            { position: 0, color: RED },
            { position: 1, color: BLUE },
          ],
        },
      },
    });
    const { ctx } = render(s);
    const gradientCall = callsOf(ctx, "createLinearGradient")[0];
    expect(gradientCall?.args.length).toBe(4);
    const gradArgs = gradientCall?.args as number[];
    expectClose(gradArgs[0] as number, 480);
    expectClose(gradArgs[1] as number, 0);
    expectClose(gradArgs[2] as number, 480);
    expectClose(gradArgs[3] as number, 540);
    const fillRect = callsOf(ctx, "fillRect")[0];
    expect(fillRect?.fillStyle).toBe(gradientCall?.gradient);
  });

  test("background image is drawn across the slide with crop", () => {
    const image = fakeImage(800, 400, "bg");
    const s = scene({
      background: {
        fill: NONE,
        image: {
          part: "ppt/media/bg.png",
          crop: { left: 0.25, top: 0.25, right: 0.25, bottom: 0.25 },
        },
      },
    });
    const { ctx, stats } = render(s, {
      images: providerFor({ "ppt/media/bg.png": image }),
    });
    const draw = callsOf(ctx, "drawImage")[0];
    expect(draw?.args[0]).toBe(image.source);
    const nums = draw?.args.slice(1) as number[];
    expect(nums[0]).toBeCloseTo(200, 6);
    expect(nums[1]).toBeCloseTo(100, 6);
    expect(nums[2]).toBeCloseTo(400, 6);
    expect(nums[3]).toBeCloseTo(200, 6);
    expect(nums.slice(4)).toEqual([0, 0, 960, 540]);
    expect(stats.images).toBe(1);
    expect(stats.missingImages).toEqual([]);
  });

  test("missing background image is recorded and not drawn", () => {
    const s = scene({
      background: {
        fill: NONE,
        image: { part: "ppt/media/bg.png" },
      },
    });
    const { ctx, stats } = render(s);
    expect(callsOf(ctx, "drawImage").length).toBe(0);
    expect(stats.images).toBe(0);
    expect(stats.missingImages).toEqual(["ppt/media/bg.png"]);
  });
});

// ---------------------------------------------------------------------------
// Node order, transforms, opacity, groups
// ---------------------------------------------------------------------------

describe("node rendering order and transforms", () => {
  test("draws nodes bottom-to-top in order", () => {
    const a = shape({ id: "a", geometry: "ellipse", fill: solid(RED) });
    const b = shape({
      id: "b",
      transform: tx({ x: 200, y: 100 }),
      geometry: "diamond",
      fill: solid(GREEN),
    });
    const { ctx, stats } = render(scene({ nodes: [a, b] }));
    const fills = callsOf(ctx, "fill");
    expect(fills.map((call) => call.fillStyle)).toEqual([
      "rgba(255, 0, 0, 1)",
      "rgba(0, 128, 0, 1)",
    ]);
    // Ellipse path must be built before the diamond path.
    const ops = opNames(ctx);
    const ellipseIndex = ops.indexOf("ellipse");
    const diamondMoveIndex = ctx.calls.findIndex(
      (call) => call.op === "moveTo" && call.args[0] === 50 && call.args[1] === 0,
    );
    expect(ellipseIndex).toBeGreaterThan(-1);
    expect(diamondMoveIndex).toBeGreaterThan(ellipseIndex);
    expect(stats.nodes).toBe(2);
    expectBalanced(ctx);
  });

  test("applies center translate, rotate, flip scale, origin translate in order", () => {
    const node = shape({
      transform: tx({
        x: 10,
        y: 20,
        width: 100,
        height: 50,
        rotation: 90,
        flipH: true,
      }),
    });
    const { ctx } = render(scene({ nodes: [node] }));
    const translate = callsOf(ctx, "translate").map((call) => call.args);
    const rotate = callsOf(ctx, "rotate").map((call) => call.args);
    const scale = callsOf(ctx, "scale").map((call) => call.args);
    expect(translate.length).toBe(2);
    expect(translate[0]).toEqual([60, 45]);
    expect(translate[1]).toEqual([-50, -25]);
    expect(rotate.length).toBe(1);
    expectClose(rotate[0]?.[0] as number, Math.PI / 2);
    expect(scale).toEqual([[-1, 1]]);

    const firstTranslate = ctx.calls.findIndex((call) => call.op === "translate");
    const rotateIndex = ctx.calls.findIndex((call) => call.op === "rotate");
    const scaleIndex = ctx.calls.findIndex((call) => call.op === "scale");
    const fillIndex = ctx.calls.findIndex((call) => call.op === "fill");
    expect(firstTranslate).toBeGreaterThan(-1);
    expect(rotateIndex).toBeGreaterThan(firstTranslate);
    expect(scaleIndex).toBeGreaterThan(rotateIndex);
    // The second translate precedes the fill.
    const translates = ctx.calls
      .map((call, index) => ({ call, index }))
      .filter((entry) => entry.call.op === "translate");
    expect(translates[1]?.index).toBeGreaterThan(scaleIndex);
    expect(translates[1]?.index).toBeLessThan(fillIndex);
  });

  test("flipV scales by (1, -1); no rotation skips rotate()", () => {
    const node = shape({
      transform: tx({ flipV: true, rotation: 0 }),
      fill: NONE,
    });
    const { ctx } = render(scene({ nodes: [node] }));
    expect(callsOf(ctx, "rotate").length).toBe(0);
    expect(callsOf(ctx, "scale").map((call) => call.args)).toEqual([[1, -1]]);
  });

  test("node opacity multiplies globalAlpha and restores it", () => {
    const node = shape({ opacity: 0.3 });
    const { ctx } = render(scene({ nodes: [node] }));
    const fill = callsOf(ctx, "fill")[0];
    expectClose(fill?.globalAlpha as number, 0.3);
    expect(ctx.globalAlpha).toBe(1);
    expectBalanced(ctx);
  });

  test("groups apply their transform/clip and render children recursively", () => {
    const child1 = shape({
      id: "c1",
      transform: tx({ x: 0, y: 0, width: 20, height: 10 }),
      fill: solid(RED),
    });
    const child2 = shape({
      id: "c2",
      transform: tx({ x: 30, y: 5, width: 20, height: 10 }),
      fill: solid(GREEN),
    });
    const nested = groupNode({
      id: "g2",
      transform: tx({ x: 10, y: 10, width: 50, height: 20, rotation: 45 }),
      opacity: 0.5,
      children: [
        shape({
          id: "c3",
          transform: tx({ x: 0, y: 0, width: 10, height: 10 }),
          opacity: 0.5,
          fill: solid(BLUE),
        }),
      ],
    });
    const group = groupNode({
      opacity: 0.5,
      clipToBox: true,
      children: [child1, child2, nested],
    });
    const { ctx, stats } = render(scene({ nodes: [group] }));

    const fills = callsOf(ctx, "fill");
    expect(fills.map((call) => call.fillStyle)).toEqual([
      "rgba(255, 0, 0, 1)",
      "rgba(0, 128, 0, 1)",
      "rgba(0, 0, 255, 0.5)",
    ]);
    expectClose(fills[0]?.globalAlpha as number, 0.5);
    expectClose(fills[1]?.globalAlpha as number, 0.5);
    expectClose(fills[2]?.globalAlpha as number, 0.125);

    // Group clip (clipToBox) happens once, before any child draws.
    const clips = callsOf(ctx, "clip");
    expect(clips.length).toBe(1);
    const clipIndex = ctx.calls.findIndex((call) => call.op === "clip");
    const rectBeforeClip = ctx.calls[clipIndex - 1];
    expect(rectBeforeClip?.op).toBe("rect");
    expect(rectBeforeClip?.args).toEqual([0, 0, 200, 100]);
    const firstFillIndex = ctx.calls.findIndex((call) => call.op === "fill");
    expect(clipIndex).toBeLessThan(firstFillIndex);

    // Group transform precedes child transforms.
    const translates = callsOf(ctx, "translate").map((call) => call.args);
    expect(translates[0]).toEqual([200, 150]);
    expect(translates[1]).toEqual([-100, -50]);
    expect(translates[2]).toEqual([10, 5]);
    expect(translates[3]).toEqual([-10, -5]);

    // Group + 2 children + nested group + its child.
    expect(stats.nodes).toBe(5);
    expect(ctx.globalAlpha).toBe(1);
    expectBalanced(ctx);
  });
});

// ---------------------------------------------------------------------------
// Geometry / paints
// ---------------------------------------------------------------------------

describe("geometry and paint", () => {
  test("ellipse path is centered in the node box", () => {
    const node = shape({
      geometry: "ellipse",
      stroke: { paint: solid(BLACK), width: 2 },
    });
    const { ctx } = render(scene({ nodes: [node] }));
    const ellipse = callsOf(ctx, "ellipse")[0];
    expect(ellipse).toBeDefined();
    const args = ellipse?.args as number[];
    expect(args[0]).toBe(50);
    expect(args[1]).toBe(25);
    expect(args[2]).toBe(50);
    expect(args[3]).toBe(25);
    expect(args[4]).toBe(0);
    expect(args[5]).toBe(0);
    expectClose(args[6] as number, Math.PI * 2);
    expect(callsOf(ctx, "fill").length).toBe(1);
    expect(callsOf(ctx, "stroke").length).toBe(1);
  });

  test("roundRect builds arcs manually with default and adjusted radius", () => {
    const dflt = shape({ geometry: "roundRect" });
    let { ctx } = render(scene({ nodes: [dflt] }));
    const defaultR = 50 * 0.16667;
    const move0 = callsOf(ctx, "moveTo")[0];
    expectClose(move0?.args[0] as number, defaultR);
    expect(move0?.args[1]).toBe(0);
    const arcToCalls = callsOf(ctx, "arcTo");
    expect(arcToCalls.length).toBe(4);
    expectClose(arcToCalls[0]?.args[4] as number, defaultR);
    expect(callsOf(ctx, "arc").length).toBe(0);
    expectBalanced(ctx);

    const adjusted = shape({
      geometry: "roundRect",
      adjustments: [0.2],
    });
    ({ ctx } = render(scene({ nodes: [adjusted] })));
    expectClose(callsOf(ctx, "moveTo")[0]?.args[0] as number, 10);

    const clamped = shape({
      geometry: "roundRect",
      adjustments: [0.95],
    });
    ({ ctx } = render(scene({ nodes: [clamped] })));
    expectClose(callsOf(ctx, "moveTo")[0]?.args[0] as number, 25);
  });

  test("unknown geometry falls back to rect without throwing", () => {
    const node = shape({
      geometry: "mysteryPreset",
      stroke: { paint: solid(BLACK), width: 1 },
    });
    const { ctx, stats } = render(scene({ nodes: [node] }));
    const rect = callsOf(ctx, "rect")[0];
    expect(rect?.args).toEqual([0, 0, 100, 50]);
    expect(callsOf(ctx, "fill").length).toBe(1);
    expect(callsOf(ctx, "stroke").length).toBe(1);
    expect(stats.nodes).toBe(1);
    expectBalanced(ctx);
  });

  test("all recognized geometries trace paths without throwing", () => {
    const names = [
      "rect",
      "roundRect",
      "ellipse",
      "diamond",
      "triangle",
      "isocelesTriangle",
      "rtTriangle",
      "parallelogram",
      "trapezoid",
      "pentagon",
      "hexagon",
      "heptagon",
      "octagon",
      "plus",
      "rightArrow",
      "leftArrow",
      "upArrow",
      "downArrow",
      "star4",
      "star5",
      "star6",
      "heart",
      "line",
      "straightConnector1",
      "bentConnector2",
      "bentConnector3",
      "bentConnector4",
      "curvedConnector2",
      "curvedConnector3",
      "flowChartProcess",
      "flowChartDecision",
      "flowChartTerminator",
      "unknownPreset",
    ];
    const nodes = names.map((geometry, index) =>
      shape({
        id: `g${index}`,
        geometry,
        fill: solid(RED),
        stroke: { paint: solid(BLACK), width: 1 },
      }),
    );
    const { ctx, stats } = render(scene({ nodes }));
    expect(stats.nodes).toBe(names.length);
    expect(callsOf(ctx, "fill").length).toBe(names.length);
    expect(callsOf(ctx, "stroke").length).toBe(names.length);
    expectBalanced(ctx);
  });

  test("fill none with stroke still strokes with full stroke state", () => {
    const node = shape({
      fill: NONE,
      geometry: "rect",
      stroke: {
        paint: solid(BLUE),
        width: 3,
        dash: [4, 2],
        cap: "round",
        join: "bevel",
      },
    });
    const { ctx } = render(scene({ nodes: [node] }));
    expect(callsOf(ctx, "fill").length).toBe(0);
    const strokes = callsOf(ctx, "stroke");
    expect(strokes.length).toBe(1);
    const stroke = strokes[0];
    expect(stroke?.strokeStyle).toBe("rgba(0, 0, 255, 0.5)");
    expect(stroke?.lineWidth).toBe(3);
    expect(stroke?.dash).toEqual([4, 2]);
    expect(stroke?.lineCap).toBe("round");
    expect(stroke?.lineJoin).toBe("bevel");
    expect(callsOf(ctx, "setLineDash")[0]?.args[0]).toEqual([4, 2]);
  });

  test("default stroke cap/join/dash and skipped zero-width or none strokes", () => {
    let res = render(
      scene({
        nodes: [
          shape({
            fill: NONE,
            stroke: { paint: solid(BLACK), width: 2 },
          }),
        ],
      }),
    );
    let stroke = callsOf(res.ctx, "stroke")[0];
    expect(stroke?.lineCap).toBe("butt");
    expect(stroke?.lineJoin).toBe("miter");
    expect(stroke?.dash).toEqual([]);

    res = render(
      scene({
        nodes: [
          shape({
            fill: solid(RED),
            stroke: { paint: solid(BLACK), width: 0 },
          }),
          shape({
            fill: NONE,
            stroke: { paint: NONE, width: 2 },
          }),
        ],
      }),
    );
    expect(callsOf(res.ctx, "stroke").length).toBe(0);
    expect(callsOf(res.ctx, "fill").length).toBe(1);
  });

  test("linearGradient fill creates sorted, clamped stops over the box", () => {
    const stops: GradientStop[] = [
      { position: 1.5, color: BLUE },
      { position: -0.5, color: RED },
      { position: 0.5, color: GREEN },
    ];
    const node = shape({
      fill: { type: "linearGradient", angle: 0, stops },
    });
    const { ctx } = render(scene({ nodes: [node] }));
    const gradCalls = callsOf(ctx, "createLinearGradient");
    expect(gradCalls.length).toBe(1);
    expect(gradCalls[0]?.args).toEqual([0, 25, 100, 25]);
    const gradient = gradCalls[0]?.gradient;
    expect(gradient).toBeDefined();
    expect(gradient?.stops.map((stop) => stop.position)).toEqual([0, 0.5, 1]);
    expect(gradient?.stops.map((stop) => stop.color)).toEqual([
      "rgba(255, 0, 0, 1)",
      "rgba(0, 128, 0, 1)",
      "rgba(0, 0, 255, 0.5)",
    ]);
    // Input stops array untouched.
    expect(stops[0]?.position).toBe(1.5);
    const stopOps = callsOf(ctx, "addColorStop").map((call) => call.args);
    expect(stopOps).toEqual([
      [0, "rgba(255, 0, 0, 1)"],
      [0.5, "rgba(0, 128, 0, 1)"],
      [1, "rgba(0, 0, 255, 0.5)"],
    ]);
    const fill = callsOf(ctx, "fill")[0];
    expect(fill?.fillStyle).toBe(gradient);
  });

  test("gradient direction follows angle (0, 45, 90, 180)", () => {
    const cases: Array<{ angle: number; expected: number[] }> = [
      { angle: 0, expected: [0, 25, 100, 25] },
      { angle: 45, expected: [12.5, -12.5, 87.5, 62.5] },
      { angle: 90, expected: [50, 0, 50, 50] },
      { angle: 180, expected: [100, 25, 0, 25] },
      { angle: 270, expected: [50, 50, 50, 0] },
    ];
    for (const { angle, expected } of cases) {
      const node = shape({
        fill: {
          type: "linearGradient",
          angle,
          stops: [
            { position: 0, color: RED },
            { position: 1, color: BLUE },
          ],
        },
      });
      const { ctx } = render(scene({ nodes: [node] }));
      const args = callsOf(ctx, "createLinearGradient")[0]?.args as number[];
      for (let i = 0; i < 4; i++) {
        expectClose(args[i] as number, expected[i] as number, 5);
      }
    }
  });

  test("empty gradient stops skip fill/stroke without state assignment", () => {
    const node = shape({
      fill: { type: "linearGradient", angle: 0, stops: [] },
      stroke: { paint: { type: "linearGradient", angle: 0, stops: [] }, width: 2 },
    });
    const { ctx } = render(scene({ nodes: [node] }));
    expect(callsOf(ctx, "createLinearGradient").length).toBe(0);
    expect(callsOf(ctx, "fill").length).toBe(0);
    expect(callsOf(ctx, "stroke").length).toBe(0);
  });

  test("gradient stroke uses the box and solid stroke uses rgba", () => {
    const gradientStroke: StrokeStyle = {
      paint: {
        type: "linearGradient",
        angle: 0,
        stops: [
          { position: 0, color: RED },
          { position: 1, color: GREEN },
        ],
      },
      width: 4,
    };
    const node = shape({ fill: NONE, stroke: gradientStroke });
    const { ctx } = render(scene({ nodes: [node] }));
    const gradCall = callsOf(ctx, "createLinearGradient")[0];
    expect(gradCall?.args).toEqual([0, 25, 100, 25]);
    const stroke = callsOf(ctx, "stroke")[0];
    expect(stroke?.strokeStyle).toBe(gradCall?.gradient);
    expect(stroke?.lineWidth).toBe(4);
  });

  test("shape with no fill, no stroke and text still draws text", () => {
    const style = textRun({ text: "Hi" });
    const text: SceneText = {
      paragraphs: [],
      insets: { left: 1, top: 2, right: 0, bottom: 0 },
      anchor: "top",
      wrap: true,
      layout: layoutOf([
        {
          runs: [laidOutRun("Hi", 0, 10, 12, style)],
          x: 0,
          y: 0,
          width: 10,
          height: 14,
          baselineY: 12,
          paragraphIndex: 0,
        },
      ]),
    };
    const node = shape({ fill: NONE, text });
    const { ctx, stats } = render(scene({ nodes: [node] }));
    expect(callsOf(ctx, "fill").length).toBe(0);
    expect(callsOf(ctx, "stroke").length).toBe(0);
    expect(callsOf(ctx, "fillText").length).toBe(1);
    expect(stats.textLines).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

describe("text rendering", () => {
  const styleA = textRun({
    text: "Hello",
    fontSize: 20,
    fontFamily: "Segoe UI",
    bold: true,
    italic: false,
    underline: true,
    color: { r: 10, g: 20, b: 30, a: 1 },
  });
  const styleB = textRun({
    text: " world",
    fontSize: 16,
    fontFamily: "Times New Roman",
    bold: false,
    italic: true,
    underline: false,
    strike: true,
    color: BLUE,
  });
  const bulletStyle = textRun({
    text: "\u2022",
    fontSize: 18,
    fontFamily: "Arial",
    color: GREEN,
  });
  const richText: SceneText = {
    paragraphs: [],
    insets: { left: 7, top: 11, right: 3, bottom: 2 },
    anchor: "top",
    wrap: true,
    layout: layoutOf(
      [
        {
          runs: [
            laidOutRun("Hello", 14, 52, 22, styleA),
            laidOutRun(" world", 66, 40, 22, styleB),
          ],
          x: 0,
          y: 0,
          width: 106,
          height: 24,
          baselineY: 22,
          paragraphIndex: 0,
          bullet: { text: "\u2022", x: 0, baselineY: 22, style: bulletStyle },
        },
        {
          runs: [],
          x: 0,
          y: 24,
          width: 0,
          height: 24,
          baselineY: 46,
          paragraphIndex: 1,
        },
      ],
      { totalHeight: 48, contentWidth: 96, contentHeight: 34 },
    ),
  };

  test("draws bullet and runs at inset-relative positions with fonts/colors", () => {
    const node = shape({ fill: NONE, text: richText });
    const { ctx, stats } = render(scene({ nodes: [node] }));
    const texts = callsOf(ctx, "fillText");
    expect(texts.length).toBe(3);

    expect(texts[0]?.args[0]).toBe("\u2022");
    expect(texts[0]?.args[1]).toBe(7);
    expect(texts[0]?.args[2]).toBe(33);
    expect(texts[0]?.font).toBe("18px Arial");
    expect(texts[0]?.fillStyle).toBe("rgba(0, 128, 0, 1)");

    expect(texts[1]?.args[0]).toBe("Hello");
    expect(texts[1]?.args[1]).toBe(21);
    expect(texts[1]?.args[2]).toBe(33);
    expect(texts[1]?.font).toBe('bold 20px "Segoe UI"');
    expect(texts[1]?.fillStyle).toBe("rgba(10, 20, 30, 1)");
    expect(texts[1]?.textAlign).toBe("left");
    expect(texts[1]?.textBaseline).toBe("alphabetic");

    expect(texts[2]?.args[0]).toBe(" world");
    expect(texts[2]?.args[1]).toBe(73);
    expect(texts[2]?.args[2]).toBe(33);
    expect(texts[2]?.font).toBe('italic 16px "Times New Roman"');
    expect(texts[2]?.fillStyle).toBe("rgba(0, 0, 255, 0.5)");

    expect(stats.textLines).toBe(2);
    expect(stats.nodes).toBe(1);
  });

  test("underline and strike lines use run.width and style-derived metrics", () => {
    const node = shape({ fill: NONE, text: richText });
    const { ctx } = render(scene({ nodes: [node] }));
    const strokes = callsOf(ctx, "stroke");
    expect(strokes.length).toBe(2);

    // Underline for run A: baseline 33 + 20*0.1 = 35, x 21..73, width max(1, 1.2).
    const underlineStroke = strokes[0];
    expect(underlineStroke?.strokeStyle).toBe("rgba(10, 20, 30, 1)");
    expectClose(underlineStroke?.lineWidth as number, 1.2);
    expect(underlineStroke?.dash).toEqual([]);
    // Strike for run B: baseline 33 - 16*0.3 = 28.2, x 73..113, width max(1, 0.96) = 1.
    const strikeStroke = strokes[1];
    expect(strikeStroke?.strokeStyle).toBe("rgba(0, 0, 255, 0.5)");
    expect(strikeStroke?.lineWidth).toBe(1);

    // Find the two moveTo/lineTo pairs (only shape text here).
    const moveTos = callsOf(ctx, "moveTo").map((call) => call.args);
    const lineTos = callsOf(ctx, "lineTo").map((call) => call.args);
    expect(moveTos.length).toBe(2);
    expect(lineTos.length).toBe(2);
    expectClose(moveTos[0]?.[0] as number, 21);
    expectClose(moveTos[0]?.[1] as number, 35);
    expectClose(lineTos[0]?.[0] as number, 73);
    expectClose(lineTos[0]?.[1] as number, 35);
    expectClose(moveTos[1]?.[0] as number, 73);
    expectClose(moveTos[1]?.[1] as number, 28.2);
    expectClose(lineTos[1]?.[0] as number, 113);
    expectClose(lineTos[1]?.[1] as number, 28.2);
    // Underline/strike reset dashed state before stroking.
    const dashCalls = callsOf(ctx, "setLineDash").map((call) => call.args[0]);
    expect(dashCalls).toEqual([[], []]);
  });

  test("text without layout draws nothing and does not throw", () => {
    const node = shape({
      fill: NONE,
      text: {
        paragraphs: [],
        insets: { left: 0, top: 0, right: 0, bottom: 0 },
        anchor: "top",
        wrap: true,
      },
      clipToBox: true,
    });
    const { ctx, stats } = render(scene({ nodes: [node] }));
    expect(callsOf(ctx, "fillText").length).toBe(0);
    expect(callsOf(ctx, "clip").length).toBe(0);
    expect(stats.textLines).toBe(0);
    expectBalanced(ctx);
  });

  test("clipToBox clips shape text to the node box, after fill/stroke", () => {
    const node = shape({
      clipToBox: true,
      fill: solid(RED),
      stroke: { paint: solid(BLACK), width: 1 },
      text: richText,
    });
    const { ctx } = render(scene({ nodes: [node] }));
    const clipCalls = callsOf(ctx, "clip");
    expect(clipCalls.length).toBe(1);
    const clipIndex = ctx.calls.findIndex((call) => call.op === "clip");
    expect(ctx.calls[clipIndex - 1]?.op).toBe("rect");
    expect(ctx.calls[clipIndex - 1]?.args).toEqual([0, 0, 100, 50]);
    const fillIndex = ctx.calls.findIndex((call) => call.op === "fill");
    const strokeIndex = ctx.calls.findIndex((call) => call.op === "stroke");
    const firstTextIndex = ctx.calls.findIndex((call) => call.op === "fillText");
    expect(fillIndex).toBeLessThan(clipIndex);
    expect(strokeIndex).toBeLessThan(clipIndex);
    expect(firstTextIndex).toBeGreaterThan(clipIndex);
    expectBalanced(ctx);
  });

  test("without clipToBox, shape text is not clipped", () => {
    const node = shape({ fill: NONE, text: richText });
    const { ctx } = render(scene({ nodes: [node] }));
    expect(callsOf(ctx, "clip").length).toBe(0);
    expect(callsOf(ctx, "fillText").length).toBe(3);
  });

  test("drawSceneText/bullet-only line works directly on a context", () => {
    const ctx = new MockCtx();
    const stats: RenderStats = {
      nodes: 0,
      textLines: 0,
      images: 0,
      missingImages: [],
      warnings: [],
      durationMs: 0,
    };
    const text: SceneText = {
      paragraphs: [],
      insets: { left: 2, top: 3, right: 0, bottom: 0 },
      anchor: "top",
      wrap: true,
      layout: layoutOf([
        {
          runs: [],
          x: 0,
          y: 0,
          width: 0,
          height: 10,
          baselineY: 9,
          paragraphIndex: 0,
          bullet: { text: "-", x: 4, baselineY: 9, style: bulletStyle },
        },
      ]),
    };
    drawSceneText(ctx as unknown as Ctx2D, text, stats);
    const texts = callsOf(ctx, "fillText");
    expect(texts.length).toBe(1);
    expect(texts[0]?.args).toEqual(["-", 6, 12]);
    expect(stats.textLines).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------

describe("pictures", () => {
  const crop: ImageCrop = { left: 0.1, top: 0.2, right: 0.3, bottom: 0.05 };

  test("draws image stretched to the node box with crop source rect", () => {
    const image = fakeImage(400, 200);
    const node = pictureNode({ image: { part: "ppt/media/pic.png", crop } });
    const { ctx, stats } = render(scene({ nodes: [node] }), {
      images: providerFor({ "ppt/media/pic.png": image }),
    });
    const draw = callsOf(ctx, "drawImage")[0];
    expect(draw).toBeDefined();
    expect(draw?.args[0]).toBe(image.source);
    const nums = draw?.args.slice(1) as number[];
    expectClose(nums[0] as number, 40);
    expectClose(nums[1] as number, 40);
    expectClose(nums[2] as number, 240);
    expectClose(nums[3] as number, 150);
    expect(nums.slice(4)).toEqual([0, 0, 120, 80]);
    expect(stats.images).toBe(1);
    expect(stats.missingImages).toEqual([]);

    // Clipped to the geometry path before drawing.
    const ops = opNames(ctx);
    const clipIndex = ops.indexOf("clip");
    const drawIndex = ops.indexOf("drawImage");
    expect(clipIndex).toBeGreaterThan(-1);
    expect(drawIndex).toBeGreaterThan(clipIndex);
    const rectIndex = ctx.calls.findIndex(
      (call) =>
        call.op === "rect" &&
        call.args[0] === 0 &&
        call.args[1] === 0 &&
        call.args[2] === 120 &&
        call.args[3] === 80,
    );
    expect(rectIndex).toBeGreaterThan(-1);
    expect(rectIndex).toBeLessThan(clipIndex);
    expectBalanced(ctx);
  });

  test("uses 5-argument drawImage when there is no crop", () => {
    const image = fakeImage(400, 200);
    const node = pictureNode();
    const { ctx } = render(scene({ nodes: [node] }), {
      images: providerFor({ "ppt/media/pic.png": image }),
    });
    const draw = callsOf(ctx, "drawImage")[0];
    expect(draw?.args).toEqual([image.source, 0, 0, 120, 80]);
  });

  test("missing image records unique part names and draws nothing", () => {
    const node = pictureNode({
      stroke: { paint: solid(BLACK), width: 2 },
    });
    const twin = pictureNode({ id: "p2", transform: tx({ x: 200 }) });
    const { ctx, stats } = render(scene({ nodes: [node, twin] }));
    expect(callsOf(ctx, "drawImage").length).toBe(0);
    expect(callsOf(ctx, "stroke").length).toBe(0);
    expect(callsOf(ctx, "fill").length).toBe(0);
    expect(stats.images).toBe(0);
    expect(stats.missingImages).toEqual(["ppt/media/pic.png"]);
    expect(stats.nodes).toBe(2);
  });

  test("provider returning undefined is treated as missing", () => {
    const { ctx, stats } = render(scene({ nodes: [pictureNode()] }), {
      images: providerFor({}),
    });
    expect(callsOf(ctx, "drawImage").length).toBe(0);
    expect(stats.missingImages).toEqual(["ppt/media/pic.png"]);
  });

  test("image with non-positive dimensions is treated as missing", () => {
    const zero = { source: {} as CanvasImageSource, width: 0, height: 0 };
    const { ctx, stats } = render(scene({ nodes: [pictureNode()] }), {
      images: providerFor({ "ppt/media/pic.png": zero }),
    });
    expect(callsOf(ctx, "drawImage").length).toBe(0);
    expect(stats.missingImages).toEqual(["ppt/media/pic.png"]);
    expect(stats.images).toBe(0);
  });

  test("positive over-crop is normalized; negative crop expands source rect", () => {
    const image = fakeImage(400, 200);
    const overCrops: ImageCrop[] = [
      { left: 0.6, top: 0.6, right: 0.6, bottom: 0.6 },
      { left: 2, top: 1, right: 2, bottom: 3 },
      { left: 1, top: 1, right: 0, bottom: 0 },
    ];
    for (const badCrop of overCrops) {
      const node = pictureNode({
        image: { part: "ppt/media/pic.png", crop: badCrop },
      });
      const { ctx } = render(scene({ nodes: [node] }), {
        images: providerFor({ "ppt/media/pic.png": image }),
      });
      const nums = callsOf(ctx, "drawImage")[0]?.args.slice(1) as number[];
      const [sx, sy, sw, sh] = nums;
      expect(sx as number).toBeGreaterThanOrEqual(0);
      expect(sy as number).toBeGreaterThanOrEqual(0);
      expect(sw as number).toBeGreaterThan(0.0001 - 1e-12);
      expect(sh as number).toBeGreaterThan(0.0001 - 1e-12);
      expect((sx as number) + (sw as number)).toBeLessThanOrEqual(400 + 1e-9);
      expect((sy as number) + (sh as number)).toBeLessThanOrEqual(200 + 1e-9);
      expect(sw as number).toBeLessThanOrEqual(400);
      expect(sh as number).toBeLessThanOrEqual(200);
    }

    // Negative OOXML crop (e.g. r="-694" => -0.00694) extends the source
    // rectangle beyond the image; canvas drawImage clips proportionally.
    const negativeCrop: ImageCrop = { left: -0.05, top: 0, right: -0.1, bottom: 0 };
    const node = pictureNode({
      image: { part: "ppt/media/pic.png", crop: negativeCrop },
    });
    const { ctx } = render(scene({ nodes: [node] }), {
      images: providerFor({ "ppt/media/pic.png": image }),
    });
    const nums = callsOf(ctx, "drawImage")[0]?.args.slice(1) as number[];
    expect(nums[0]).toBeCloseTo(-20, 6); // sx = 400 * -0.05
    expect(nums[1]).toBeCloseTo(0, 6);
    expect(nums[2]).toBeCloseTo(460, 6); // sw = 400 * 1.15
    expect(nums[3]).toBeCloseTo(200, 6);
  });

  test("picture stroke is drawn after the image and geometry clips it", () => {
    const image = fakeImage(100, 100);
    const node = pictureNode({
      geometry: "ellipse",
      image: { part: "ppt/media/pic.png" },
      fill: solid(GREEN),
      stroke: { paint: solid(BLUE), width: 3 },
    });
    const { ctx } = render(scene({ nodes: [node] }), {
      images: providerFor({ "ppt/media/pic.png": image }),
    });
    const ops = opNames(ctx);
    const fillIndex = ops.indexOf("fill");
    const clipIndex = ops.indexOf("clip");
    const drawIndex = ops.indexOf("drawImage");
    const strokeIndex = ops.indexOf("stroke");
    expect(fillIndex).toBeGreaterThan(-1);
    expect(fillIndex).toBeLessThan(clipIndex);
    expect(clipIndex).toBeLessThan(drawIndex);
    expect(drawIndex).toBeLessThan(strokeIndex);
    // Once for the fill, once for the image clip, once for the stroke.
    expect(callsOf(ctx, "ellipse").length).toBe(3);
    const stroke = callsOf(ctx, "stroke")[0];
    expect(stroke?.strokeStyle).toBe("rgba(0, 0, 255, 0.5)");
    expect(stroke?.lineWidth).toBe(3);
    expectBalanced(ctx);
  });
});

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------

describe("connectors", () => {
  test("straight connector strokes from (0,0) to (w,h) and never fills", () => {
    const node = connector({
      geometry: "straightConnector1",
      transform: tx({ x: 10, y: 20, width: 100, height: 50, flipV: true }),
    });
    const { ctx, stats } = render(scene({ nodes: [node] }));
    expect(callsOf(ctx, "fill").length).toBe(0);
    expect(callsOf(ctx, "stroke").length).toBe(1);
    expect(callsOf(ctx, "moveTo")[0]?.args).toEqual([0, 0]);
    expect(callsOf(ctx, "lineTo")[0]?.args).toEqual([100, 50]);
    expect(callsOf(ctx, "scale")[0]?.args).toEqual([1, -1]);
    expect(stats.nodes).toBe(1);
  });

  test("connector stroke style is applied; missing/none stroke draws nothing", () => {
    let res = render(
      scene({
        nodes: [
          connector({
            stroke: {
              paint: solid(BLACK),
              width: 1.5,
              dash: [6, 3],
              cap: "square",
              join: "round",
            },
          }),
        ],
      }),
    );
    const stroke = callsOf(res.ctx, "stroke")[0];
    expect(stroke?.lineWidth).toBe(1.5);
    expect(stroke?.dash).toEqual([6, 3]);
    expect(stroke?.lineCap).toBe("square");
    expect(stroke?.lineJoin).toBe("round");

    res = render(
      scene({
        nodes: [
          connector({ stroke: undefined }),
          connector({ stroke: { paint: NONE, width: 2 } }),
          connector({ stroke: { paint: solid(BLACK), width: 0 } }),
        ],
      }),
    );
    expect(callsOf(res.ctx, "stroke").length).toBe(0);
    expect(callsOf(res.ctx, "moveTo").length).toBe(0);
    expect(res.stats.nodes).toBe(3);
  });

  test("bent/curved connectors use their path; unknown connector falls back to line", () => {
    let res = render(
      scene({
        nodes: [
          connector({ geometry: "bentConnector3" }),
          connector({ geometry: "curvedConnector3" }),
        ],
      }),
    );
    const bentMoves = callsOf(res.ctx, "moveTo").map((call) => call.args);
    expect(bentMoves[0]).toEqual([0, 0]);
    expect(callsOf(res.ctx, "lineTo").length).toBe(3);
    expect(callsOf(res.ctx, "bezierCurveTo").length).toBe(1);
    expect(callsOf(res.ctx, "stroke").length).toBe(2);

    res = render(
      scene({ nodes: [connector({ geometry: "curvedConnector9" })] }),
    );
    expect(callsOf(res.ctx, "rect").length).toBe(0);
    expect(callsOf(res.ctx, "moveTo")[0]?.args).toEqual([0, 0]);
    expect(callsOf(res.ctx, "lineTo")[0]?.args).toEqual([100, 50]);
    expect(callsOf(res.ctx, "stroke").length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

describe("tables", () => {
  function cellText(text: string, runX: number): SceneText {
    return {
      paragraphs: [],
      insets: { left: 3, top: 4, right: 3, bottom: 2 },
      anchor: "top",
      wrap: true,
      layout: layoutOf([
        {
          runs: [
            laidOutRun(
              text,
              runX,
              12,
              14,
              textRun({ text, fontSize: 14, fontFamily: "Arial" }),
            ),
          ],
          x: 0,
          y: 0,
          width: 12,
          height: 16,
          baselineY: 14,
          paragraphIndex: 0,
        },
      ]),
    };
  }

  function cells(): SceneTableCell[] {
    return [
      {
        row: 0,
        col: 0,
        rowSpan: 1,
        colSpan: 1,
        rect: { x: 0, y: 0, width: 100, height: 40 },
        fill: solid(RED),
        borders: {
          top: { paint: solid(BLACK), width: 2 },
          right: { paint: solid(GREEN), width: 1 },
          bottom: { paint: solid(BLUE), width: 1 },
          left: { paint: solid(BLACK), width: 2 },
        },
        text: cellText("A1", 2),
      },
      {
        row: 0,
        col: 1,
        rowSpan: 1,
        colSpan: 1,
        rect: { x: 100, y: 0, width: 100, height: 40 },
        fill: {
          type: "linearGradient",
          angle: 90,
          stops: [
            { position: 0, color: RED },
            { position: 1, color: BLUE },
          ],
        },
        borders: {
          top: { paint: solid(BLACK), width: 2 },
        },
        text: cellText("B1", 4),
      },
    ];
  }

  function tableNode(overrides: Partial<SceneTableNode> = {}): SceneTableNode {
    return {
      id: "t1",
      name: "Table 1",
      kind: "table",
      transform: tx({ x: 100, y: 50, width: 200, height: 100 }),
      opacity: 1,
      clipToBox: true,
      table: {
        rows: 1,
        cols: 2,
        columnWidths: [100, 100],
        rowHeights: [40],
        cells: cells(),
      },
      ...overrides,
    };
  }

  test("fills cells, draws borders on each side, and draws cell text", () => {
    const node = tableNode();
    const { ctx, stats } = render(
      scene({ background: { fill: NONE }, nodes: [node] }),
    );

    // Node transform: center at (100 + 100, 50 + 50).
    expect(callsOf(ctx, "translate")[0]?.args).toEqual([200, 100]);

    // Cell fills in table-local coordinates.
    const fills = callsOf(ctx, "fillRect");
    expect(fills.length).toBe(2);
    expect(fills[0]?.args).toEqual([0, 0, 100, 40]);
    expect(fills[0]?.fillStyle).toBe("rgba(255, 0, 0, 1)");
    expect(fills[1]?.args).toEqual([100, 0, 100, 40]);

    // Gradient fill uses the cell rect as its gradient box.
    const gradCalls = callsOf(ctx, "createLinearGradient");
    expect(gradCalls.length).toBe(1);
    expect(gradCalls[0]?.args).toEqual([150, 0, 150, 40]);
    expect(gradCalls[0]?.gradient?.stops.map((stop) => stop.color)).toEqual([
      "rgba(255, 0, 0, 1)",
      "rgba(0, 0, 255, 0.5)",
    ]);
    expect(fills[1]?.fillStyle).toBe(gradCalls[0]?.gradient);

    // Borders: 4 for cell 0 + 1 for cell 1.
    const strokes = callsOf(ctx, "stroke");
    expect(strokes.length).toBe(5);
    expect(strokes[0]?.lineWidth).toBe(2);
    expect(strokes[0]?.strokeStyle).toBe("rgba(0, 0, 0, 1)");
    expect(strokes[0]?.lineCap).toBe("butt");
    expect(strokes[0]?.lineJoin).toBe("miter");
    expect(strokes[0]?.dash).toEqual([]);
    expect(strokes[1]?.strokeStyle).toBe("rgba(0, 128, 0, 1)");
    expect(strokes[2]?.strokeStyle).toBe("rgba(0, 0, 255, 0.5)");
    expect(strokes[2]?.lineWidth).toBe(1);

    const borderMoves = callsOf(ctx, "moveTo").map((call) => call.args);
    const borderLines = callsOf(ctx, "lineTo").map((call) => call.args);
    expect(borderMoves).toEqual([
      [0, 0],
      [100, 0],
      [0, 40],
      [0, 0],
      [100, 0],
    ]);
    expect(borderLines).toEqual([
      [100, 0],
      [100, 40],
      [100, 40],
      [0, 40],
      [200, 0],
    ]);

    // Cell text is drawn in cell-local coordinates after translate(x, y).
    const cellTranslates = callsOf(ctx, "translate").slice(2);
    expect(cellTranslates.map((call) => call.args)).toEqual([
      [0, 0],
      [100, 0],
    ]);
    const texts = callsOf(ctx, "fillText");
    expect(texts.length).toBe(2);
    expect(texts[0]?.args).toEqual(["A1", 5, 18]);
    expect(texts[0]?.font).toBe("14px Arial");
    expect(texts[1]?.args).toEqual(["B1", 7, 18]);

    // Table node clip + one clip per text-bearing cell.
    const clips = callsOf(ctx, "clip");
    expect(clips.length).toBe(3);
    const firstClipIndex = ctx.calls.findIndex((call) => call.op === "clip");
    expect(ctx.calls[firstClipIndex - 1]?.args).toEqual([0, 0, 200, 100]);

    expect(stats.nodes).toBe(1);
    expect(stats.textLines).toBe(2);
    expect(stats.images).toBe(0);
    expectBalanced(ctx);
  });

  test("cells without borders or text still fill; no clipToBox means no node clip", () => {
    const node = tableNode({ clipToBox: false });
    node.table = {
      rows: 1,
      cols: 1,
      columnWidths: [50],
      rowHeights: [20],
      cells: [
        {
          row: 0,
          col: 0,
          rowSpan: 1,
          colSpan: 1,
          rect: { x: 5, y: 5, width: 50, height: 20 },
          fill: solid(GREEN),
        },
      ],
    };
    const { ctx, stats } = render(
      scene({ background: { fill: NONE }, nodes: [node] }),
    );
    expect(callsOf(ctx, "clip").length).toBe(0);
    expect(callsOf(ctx, "fillRect").length).toBe(1);
    expect(callsOf(ctx, "fillRect")[0]?.args).toEqual([5, 5, 50, 20]);
    expect(callsOf(ctx, "stroke").length).toBe(0);
    expect(callsOf(ctx, "fillText").length).toBe(0);
    expect(stats.textLines).toBe(0);
    expect(stats.nodes).toBe(1);
    expectBalanced(ctx);
  });

  test("cell with fill none and a gradient border uses the cell box for the gradient", () => {
    const node = tableNode({ clipToBox: false });
    node.table = {
      rows: 1,
      cols: 1,
      columnWidths: [80],
      rowHeights: [30],
      cells: [
        {
          row: 0,
          col: 0,
          rowSpan: 1,
          colSpan: 1,
          rect: { x: 10, y: 20, width: 80, height: 30 },
          fill: NONE,
          borders: {
            bottom: {
              paint: {
                type: "linearGradient",
                angle: 0,
                stops: [
                  { position: 0, color: RED },
                  { position: 1, color: GREEN },
                ],
              },
              width: 1,
            },
          },
        },
      ],
    };
    const { ctx } = render(
      scene({ background: { fill: NONE }, nodes: [node] }),
    );
    expect(callsOf(ctx, "fillRect").length).toBe(0);
    const gradCall = callsOf(ctx, "createLinearGradient")[0];
    expect(gradCall?.args).toEqual([10, 35, 90, 35]);
    const stroke = callsOf(ctx, "stroke")[0];
    expect(stroke?.strokeStyle).toBe(gradCall?.gradient);
    expect(callsOf(ctx, "moveTo")[0]?.args).toEqual([10, 50]);
    expect(callsOf(ctx, "lineTo")[0]?.args).toEqual([90, 50]);
  });
});

// ---------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------

describe("charts", () => {
  function chartNode(overrides: Partial<SceneChartNode> = {}): SceneChartNode {
    const { chart, ...rest } = overrides;
    const baseChart: SceneChartNode["chart"] = {
      part: "ppt/charts/chart1.xml",
      type: "column",
      grouping: "clustered",
      title: "Sales",
      categories: ["Q1", "Q2"],
      series: [
        { name: "A", values: [10, 20], color: RED },
        { name: "B", values: [5, 15], color: GREEN },
      ],
      palette: [RED, GREEN, BLUE],
      legend: { position: "bottom" },
    };
    return {
      id: "ch1",
      name: "Chart 1",
      kind: "chart",
      transform: tx({ x: 10, y: 20, width: 240, height: 140 }),
      opacity: 1,
      ...rest,
      chart: { ...baseChart, ...(chart ?? {}) },
    };
  }

  test("column chart clips to frame and draws title, axes, bars and legend", () => {
    const node = chartNode();
    const { ctx, stats } = render(
      scene({ background: { fill: NONE }, nodes: [node] }),
    );
    expect(stats.nodes).toBe(1);
    expectBalanced(ctx);

    const clipIndex = ctx.calls.findIndex((call) => call.op === "clip");
    expect(clipIndex).toBeGreaterThan(-1);
    expect(ctx.calls[clipIndex - 1]?.op).toBe("rect");
    expect(ctx.calls[clipIndex - 1]?.args).toEqual([0, 0, 240, 140]);

    const texts = callsOf(ctx, "fillText");
    const labels = texts.map((call) => String(call.args[0]));
    expect(labels).toContain("Sales");
    expect(labels).toContain("Q1");
    expect(labels).toContain("Q2");
    expect(labels).toContain("A");
    expect(labels).toContain("B");
    const title = texts.find((call) => call.args[0] === "Sales");
    expect(title?.font).toContain("bold");
    expect(title?.textAlign).toBe("center");

    const rects = callsOf(ctx, "fillRect");
    const redRects = rects.filter(
      (call) => call.fillStyle === "rgba(255, 0, 0, 1)",
    );
    const greenRects = rects.filter(
      (call) => call.fillStyle === "rgba(0, 128, 0, 1)",
    );
    // Two bars per series plus one legend marker each.
    expect(redRects.length).toBe(3);
    expect(greenRects.length).toBe(3);
    expect(callsOf(ctx, "stroke").length).toBeGreaterThan(0);
    for (const call of texts) {
      expect(Number.isFinite(call.args[1] as number)).toBe(true);
      expect(Number.isFinite(call.args[2] as number)).toBe(true);
    }
    expect(ctx.globalAlpha).toBe(1);
  });

  test("percent-stacked charts normalize values and draw percent labels", () => {
    const node = chartNode({
      chart: {
        part: "ppt/charts/chart2.xml",
        type: "column",
        grouping: "percentStacked",
        categories: ["Q1", "Q2"],
        series: [
          { name: "A", values: [1, 3], color: RED },
          { name: "B", values: [3, 1], color: GREEN },
        ],
        dataLabels: {
          showValue: true,
          showCategoryName: false,
          showSeriesName: false,
          showPercent: false,
        },
        legend: undefined,
      },
    });
    const { ctx, stats } = render(
      scene({ background: { fill: NONE }, nodes: [node] }),
    );
    const labels = callsOf(ctx, "fillText").map((call) =>
      String(call.args[0]),
    );
    expect(labels).toContain("0%");
    expect(labels).toContain("50%");
    expect(labels).toContain("100%");
    expect(labels).toContain("25%");
    expect(labels).toContain("75%");
    expect(callsOf(ctx, "fillRect").length).toBe(4);
    expect(stats.nodes).toBe(1);
    expectBalanced(ctx);
  });

  test("horizontal bars, line gaps, area, scatter and doughnut render cleanly", () => {
    const bar = chartNode({
      chart: {
        part: "ppt/charts/bar.xml",
        type: "bar",
        grouping: "clustered",
        categories: ["A", "B"],
        series: [{ name: "S", values: [10, -5], color: RED }],
        legend: undefined,
      },
    });
    let res = render(scene({ background: { fill: NONE }, nodes: [bar] }));
    expect(
      res.ctx.calls.filter(
        (call) => call.op === "fillRect" &&
          call.fillStyle === "rgba(255, 0, 0, 1)",
      ).length,
    ).toBe(2);
    expect(
      res.ctx.calls
        .filter((call) => call.op === "fillText")
        .map((call) => String(call.args[0])),
    ).toContain("B");
    expectBalanced(res.ctx);

    const line = chartNode({
      chart: {
        part: "ppt/charts/line.xml",
        type: "line",
        grouping: "standard",
        categories: ["A", "B", "C", "D", "E"],
        series: [{ name: "S", values: [1, 2, null, 3, 4], color: BLUE }],
      },
    });
    res = render(scene({ background: { fill: NONE }, nodes: [line] }));
    const lineStrokes = res.ctx.calls.filter(
      (call) =>
        call.op === "stroke" &&
        call.strokeStyle === "rgba(0, 0, 255, 0.5)",
    );
    // Null value splits the series into two line segments.
    expect(lineStrokes.length).toBeGreaterThanOrEqual(2);
    expect(lineStrokes.every((call) => call.lineWidth >= 1)).toBe(true);
    expectBalanced(res.ctx);

    const area = chartNode({
      chart: {
        part: "ppt/charts/area.xml",
        type: "area",
        grouping: "stacked",
        categories: ["A", "B"],
        series: [
          { name: "S1", values: [2, 3], color: RED },
          { name: "S2", values: [1, 2], color: GREEN },
        ],
      },
    });
    res = render(scene({ background: { fill: NONE }, nodes: [area] }));
    const areaFills = res.ctx.calls.filter(
      (call) =>
        call.op === "fill" &&
        typeof call.fillStyle === "string" &&
        call.fillStyle.startsWith("rgba(255, 0, 0"),
    );
    expect(areaFills.length).toBeGreaterThanOrEqual(1);
    expectBalanced(res.ctx);

    const scatter = chartNode({
      chart: {
        part: "ppt/charts/scatter.xml",
        type: "scatter",
        grouping: "standard",
        categories: ["1", "2", "3"],
        series: [{ name: "Points", values: [5, 7, 6], color: GREEN }],
      },
    });
    res = render(scene({ background: { fill: NONE }, nodes: [scatter] }));
    expect(callsOf(res.ctx, "arc").length).toBeGreaterThanOrEqual(3);
    expect(
      res.ctx.calls.some(
        (call) =>
          call.op === "fill" && call.fillStyle === "rgba(0, 128, 0, 1)",
      ),
    ).toBe(true);
    expectBalanced(res.ctx);

    const doughnut = chartNode({
      chart: {
        part: "ppt/charts/doughnut.xml",
        type: "doughnut",
        grouping: "standard",
        categories: ["Alpha", "Beta", "Gamma"],
        series: [{ name: "Share", values: [1, 2, 3] }],
        palette: [RED, GREEN, BLUE],
        holeSize: 0.6,
        dataLabels: {
          showValue: false,
          showCategoryName: false,
          showSeriesName: false,
          showPercent: true,
        },
        legend: { position: "right" },
      },
    });
    res = render(scene({ background: { fill: NONE }, nodes: [doughnut] }));
    // Doughnut slices use two arcs (outer + inner) each.
    expect(callsOf(res.ctx, "arc").length).toBeGreaterThanOrEqual(6);
    const donutLabels = callsOf(res.ctx, "fillText").map((call) =>
      String(call.args[0]),
    );
    expect(donutLabels).toContain("Alpha");
    expect(donutLabels).toContain("Gamma");
    expect(donutLabels.some((text) => text.endsWith("%"))).toBe(true);
    expectBalanced(res.ctx);
  });

  test("pie without a palette uses the default palette; tiny frames are no-ops", () => {
    const pie = chartNode({
      chart: {
        part: "ppt/charts/pie.xml",
        type: "pie",
        grouping: "standard",
        categories: ["A", "B"],
        series: [{ name: "Share", values: [1, 1] }],
        palette: undefined,
        legend: undefined,
      },
    });
    let res = render(scene({ background: { fill: NONE }, nodes: [pie] }));
    const fills = res.ctx.calls.filter((call) => call.op === "fill");
    expect(fills.some((call) => call.fillStyle === "rgba(68, 114, 196, 1)"))
      .toBe(true);
    expect(fills.some((call) => call.fillStyle === "rgba(237, 125, 49, 1)"))
      .toBe(true);
    expectBalanced(res.ctx);

    const tiny = chartNode({
      transform: tx({ width: 1, height: 1 }),
    });
    res = render(scene({ background: { fill: NONE }, nodes: [tiny] }));
    expect(callsOf(res.ctx, "fillText").length).toBe(0);
    expect(callsOf(res.ctx, "fillRect").length).toBe(0);
    expect(res.stats.nodes).toBe(1);
    expectBalanced(res.ctx);
  });

  test("chart node honors rotation/flip transform and opacity", () => {
    const node = chartNode({
      opacity: 0.5,
      transform: tx({
        x: 10,
        y: 20,
        width: 240,
        height: 140,
        rotation: 45,
        flipH: true,
      }),
    });
    const { ctx } = render(
      scene({ background: { fill: NONE }, nodes: [node] }),
    );
    expect(callsOf(ctx, "rotate").length).toBe(1);
    expect(callsOf(ctx, "scale")[0]?.args).toEqual([-1, 1]);
    const title = callsOf(ctx, "fillText").find(
      (call) => call.args[0] === "Sales",
    );
    expectClose(title?.globalAlpha as number, 0.5);
    expectBalanced(ctx);
  });
});

// ---------------------------------------------------------------------------
// traceGeometry direct checks
// ---------------------------------------------------------------------------

describe("traceGeometry", () => {
  test("begins a path and falls back to rect for unknown presets", () => {
    const ctx = new MockCtx();
    const ok = traceGeometry(ctx as unknown as Ctx2D, "bogus", 30, 20);
    expect(ok).toBe(true);
    expect(ctx.calls[0]?.op).toBe("beginPath");
    expect(callsOf(ctx, "rect")[0]?.args).toEqual([0, 0, 30, 20]);
  });

  test("is case-insensitive for preset names", () => {
    const ctx = new MockCtx();
    traceGeometry(ctx as unknown as Ctx2D, "Ellipse", 30, 20);
    expect(callsOf(ctx, "ellipse").length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Image parts + ImageStore
// ---------------------------------------------------------------------------

function fakePkg(files: Record<string, Uint8Array>): {
  pkg: OpcPackage;
  calls: string[];
} {
  const calls: string[] = [];
  const pkg = {
    async bytes(part: string): Promise<Uint8Array> {
      calls.push(part);
      const data = files[part];
      if (data === undefined) {
        throw new Error(`Part not found in package: "${part}"`);
      }
      return data;
    },
  } as unknown as OpcPackage;
  return { pkg, calls };
}

describe("collectImageParts", () => {
  test("collects background and nested pictures uniquely in order of appearance", () => {
    const childGroup: SceneGroupNode = groupNode({
      id: "g2",
      children: [
        shape({ id: "s1" }),
        pictureNode({
          id: "p4",
          image: { part: "ppt/media/a.png" },
        }),
        connector({ id: "c1" }),
      ],
    });
    const s = scene({
      background: {
        fill: solid(WHITE),
        image: { part: "ppt/media/bg.png" },
      },
      nodes: [
        shape({ id: "s0" }),
        pictureNode({ id: "p1", image: { part: "ppt/media/a.png" } }),
        groupNode({
          id: "g1",
          children: [
            pictureNode({ id: "p2", image: { part: "ppt/media/b.png" } }),
            childGroup,
            pictureNode({ id: "p3", image: { part: "ppt/media/c.svg" } }),
          ],
        }),
        pictureNode({ id: "p5", image: { part: "ppt/media/a.png" } }),
      ],
    });
    expect(collectImageParts(s)).toEqual([
      "ppt/media/bg.png",
      "ppt/media/a.png",
      "ppt/media/b.png",
      "ppt/media/c.svg",
    ]);
  });

  test("returns empty list when no images are used", () => {
    expect(collectImageParts(scene({ nodes: [shape()] }))).toEqual([]);
  });
});

describe("ImageStore", () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

  test("cache starts empty; missing() returns unique unordered parts", () => {
    const { pkg } = fakePkg({});
    const store = new ImageStore(pkg);
    expect(store.has("ppt/media/a.png")).toBe(false);
    expect(store.get("ppt/media/a.png")).toBeUndefined();
    expect(
      store.missing(["ppt/media/a.png", "ppt/media/b.jpg", "ppt/media/a.png"]),
    ).toEqual(["ppt/media/a.png", "ppt/media/b.jpg"]);
  });

  test("unsupported formats fail cleanly without reading bytes", async () => {
    const { pkg, calls } = fakePkg({
      "ppt/media/image1.emf": new Uint8Array([1]),
      "ppt/media/image2.tiff": new Uint8Array([2]),
      "ppt/media/noext": new Uint8Array([3]),
    });
    const store = new ImageStore(pkg);
    const result = await store.load([
      "ppt/media/image1.emf",
      "ppt/media/image2.tiff",
      "ppt/media/noext",
    ]);
    expect(result.loaded).toEqual([]);
    expect(result.failed.length).toBe(3);
    const emf = result.failed.find((f) => f.part === "ppt/media/image1.emf");
    expect(emf?.error).toContain("Unsupported image format");
    expect(emf?.error).toContain(".emf");
    expect(
      result.failed.find((f) => f.part === "ppt/media/image2.tiff")?.error,
    ).toContain(".tiff");
    expect(
      result.failed.find((f) => f.part === "ppt/media/noext")?.error,
    ).toContain("unknown");
    expect(calls).toEqual([]);
    expect(store.has("ppt/media/image1.emf")).toBe(false);
    expect(store.missing(["ppt/media/image1.emf"])).toEqual([
      "ppt/media/image1.emf",
    ]);
  });

  test("missing package parts and empty parts are reported, not thrown", async () => {
    const { pkg } = fakePkg({ "ppt/media/empty.png": new Uint8Array(0) });
    const store = new ImageStore(pkg);
    const result = await store.load([
      "ppt/media/absent.png",
      "ppt/media/empty.png",
    ]);
    expect(result.loaded).toEqual([]);
    expect(result.failed.length).toBe(2);
    expect(
      result.failed.find((f) => f.part === "ppt/media/absent.png")?.error,
    ).toContain("Part not found");
    expect(
      result.failed.find((f) => f.part === "ppt/media/empty.png")?.error,
    ).toContain("empty");
  });

  test("decodes through createImageBitmap, caches, and dedupes concurrent loads", async () => {
    const g = globalThis as { createImageBitmap?: typeof createImageBitmap };
    const original = g.createImageBitmap;
    const blobTypes: string[] = [];
    let decodeCount = 0;
    let releaseGate: () => void = () => {};
    let gate: Promise<void> | null = null;
    try {
      g.createImageBitmap = (async (
        source: ImageBitmapSource,
      ): Promise<ImageBitmap> => {
        decodeCount++;
        if (source instanceof Blob) blobTypes.push(source.type);
        if (gate !== null) await gate;
        return {
          width: 10,
          height: 20,
          close(): void {},
        } as unknown as ImageBitmap;
      }) as typeof createImageBitmap;

      const { pkg, calls } = fakePkg({
        "ppt/media/photo.png": pngBytes,
        "ppt/media/photo.jpg": new Uint8Array([0xff, 0xd8, 0xff]),
        "ppt/media/vector.svg": new TextEncoder().encode("<svg/>"),
        "ppt/media/anim.gif": new Uint8Array([0x47, 0x49, 0x46]),
        "ppt/media/pic.webp": new Uint8Array([1, 2]),
        "ppt/media/pic.bmp": new Uint8Array([1, 2]),
        "ppt/media/pic.jpeg": new Uint8Array([1, 2]),
      });
      const store = new ImageStore(pkg);

      // Concurrent duplicate requests share one decode.
      gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const sceneA = scene({
        nodes: [
          pictureNode({ image: { part: "ppt/media/photo.png" } }),
          pictureNode({ id: "p2", image: { part: "ppt/media/photo.png" } }),
        ],
      });
      const p1 = store.loadScene(sceneA);
      const p2 = store.load(["ppt/media/photo.png"]);
      releaseGate();
      const [r1, r2] = await Promise.all([p1, p2]);
      gate = null;
      expect(decodeCount).toBe(1);
      expect(r1.loaded).toEqual(["ppt/media/photo.png"]);
      expect(r1.failed).toEqual([]);
      expect(r2.loaded).toEqual(["ppt/media/photo.png"]);
      expect(blobTypes[0]).toBe("image/png");
      expect(store.has("ppt/media/photo.png")).toBe(true);
      const res = store.get("ppt/media/photo.png");
      expect(res?.width).toBe(10);
      expect(res?.height).toBe(20);
      expect(res?.source).toBeDefined();
      expect(store.missing(["ppt/media/photo.png"])).toEqual([]);

      // Second load is served from the cache without decoding again.
      const before = decodeCount;
      const cached = await store.load(["ppt/media/photo.png"]);
      expect(cached.loaded).toEqual(["ppt/media/photo.png"]);
      expect(decodeCount).toBe(before);

      // Remaining extensions map to the expected MIME types.
      const r3 = await store.load([
        "ppt/media/photo.jpg",
        "ppt/media/pic.jpeg",
        "ppt/media/vector.svg",
        "ppt/media/anim.gif",
        "ppt/media/pic.webp",
        "ppt/media/pic.bmp",
        "ppt/media/photo.png",
      ]);
      expect(r3.loaded).toEqual([
        "ppt/media/photo.jpg",
        "ppt/media/pic.jpeg",
        "ppt/media/vector.svg",
        "ppt/media/anim.gif",
        "ppt/media/pic.webp",
        "ppt/media/pic.bmp",
        "ppt/media/photo.png",
      ]);
      expect(r3.failed).toEqual([]);
      expect(blobTypes).toEqual([
        "image/png",
        "image/jpeg",
        "image/jpeg",
        "image/svg+xml",
        "image/gif",
        "image/webp",
        "image/bmp",
      ]);
      // png bytes were requested once (cached), other parts once each.
      expect(calls.filter((part) => part === "ppt/media/photo.png").length).toBe(
        1,
      );
    } finally {
      gate = null;
      if (original === undefined) delete g.createImageBitmap;
      else g.createImageBitmap = original;
    }
  });

  test("load dedupes repeated input parts and preserves order", async () => {
    const g = globalThis as { createImageBitmap?: typeof createImageBitmap };
    const original = g.createImageBitmap;
    try {
      g.createImageBitmap = (async (): Promise<ImageBitmap> =>
        ({ width: 3, height: 4, close(): void {} }) as unknown as ImageBitmap) as typeof createImageBitmap;
      const { pkg } = fakePkg({
        "ppt/media/b.png": pngBytes,
        "ppt/media/a.jpg": new Uint8Array([1]),
      });
      const store = new ImageStore(pkg);
      const result = await store.load([
        "ppt/media/b.png",
        "ppt/media/a.jpg",
        "ppt/media/b.png",
        "ppt/media/nope.emf",
      ]);
      expect(result.loaded).toEqual(["ppt/media/b.png", "ppt/media/a.jpg"]);
      expect(result.failed.map((f) => f.part)).toEqual(["ppt/media/nope.emf"]);
    } finally {
      if (original === undefined) delete g.createImageBitmap;
      else g.createImageBitmap = original;
    }
  });

  test("falls back to HTMLImageElement when createImageBitmap is unavailable", async () => {
    const g = globalThis as {
      createImageBitmap?: typeof createImageBitmap;
      Image?: typeof Image;
      URL?: typeof URL;
    };
    const originalBitmap = g.createImageBitmap;
    const originalImage = g.Image;
    const originalURL = g.URL;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 32;
      naturalHeight = 16;
      width = 32;
      height = 16;
      decoding = "auto";
      #src = "";
      get src(): string {
        return this.#src;
      }
      set src(value: string) {
        this.#src = value;
        if (value.includes("broken")) {
          queueMicrotask(() => this.onerror?.());
        } else {
          queueMicrotask(() => this.onload?.());
        }
      }
    }
    const fakeURL = {
      createObjectURL: (blob: Blob): string => {
        const index = createdUrls.length;
        const url =
          index === 1
            ? `blob:broken/${index}?type=${blob.type}`
            : `blob:fake/${index}?type=${blob.type}`;
        createdUrls.push(url);
        return url;
      },
      revokeObjectURL: (url: string): void => {
        revokedUrls.push(url);
      },
    };
    try {
      delete g.createImageBitmap;
      g.Image = FakeImage as unknown as typeof Image;
      g.URL = fakeURL as unknown as typeof URL;
      const { pkg } = fakePkg({
        "ppt/media/vector.svg": new TextEncoder().encode("<svg/>"),
        "ppt/media/broken.png": pngBytes,
      });
      const store = new ImageStore(pkg);
      const result = await store.load([
        "ppt/media/vector.svg",
        "ppt/media/broken.png",
      ]);
      expect(result.loaded).toEqual(["ppt/media/vector.svg"]);
      expect(result.failed.length).toBe(1);
      expect(result.failed[0]?.part).toBe("ppt/media/broken.png");
      expect(result.failed[0]?.error).toContain("Failed to decode");
      expect(createdUrls.length).toBe(2);
      expect(createdUrls[0]).toContain("image/svg+xml");
      expect(revokedUrls).toEqual(createdUrls);
      const resource = store.get("ppt/media/vector.svg");
      expect(resource?.width).toBe(32);
      expect(resource?.height).toBe(16);
      expect(resource?.source).toBeInstanceOf(FakeImage);
    } finally {
      if (originalBitmap === undefined) delete g.createImageBitmap;
      else g.createImageBitmap = originalBitmap;
      if (originalImage === undefined) delete g.Image;
      else g.Image = originalImage;
      if (originalURL === undefined) delete g.URL;
      else g.URL = originalURL;
    }
  });

  test("ImageStore can be passed directly as the renderer's ImageProvider", async () => {
    const g = globalThis as { createImageBitmap?: typeof createImageBitmap };
    const original = g.createImageBitmap;
    try {
      g.createImageBitmap = (async (): Promise<ImageBitmap> =>
        ({ width: 50, height: 25, close(): void {} }) as unknown as ImageBitmap) as typeof createImageBitmap;
      const { pkg } = fakePkg({ "ppt/media/pic.png": pngBytes });
      const store = new ImageStore(pkg);
      const s = scene({ nodes: [pictureNode()] });
      const loaded = await store.loadScene(s);
      expect(loaded.loaded).toEqual(["ppt/media/pic.png"]);
      const { ctx, stats } = render(s, { images: store });
      expect(callsOf(ctx, "drawImage").length).toBe(1);
      expect(stats.images).toBe(1);
      expect(stats.missingImages).toEqual([]);
    } finally {
      if (original === undefined) delete g.createImageBitmap;
      else g.createImageBitmap = original;
    }
  });
});

// ---------------------------------------------------------------------------
// Performance sanity
// ---------------------------------------------------------------------------

describe("performance sanity", () => {
  test("renders 300 synthetic shapes on the mock context in under 500ms", () => {
    const geometries = [
      "rect",
      "roundRect",
      "ellipse",
      "diamond",
      "triangle",
      "hexagon",
      "pentagon",
      "star5",
      "rightArrow",
      "flowChartProcess",
      "unknownPreset",
    ];
    const gradient: Paint = {
      type: "linearGradient",
      angle: 45,
      stops: [
        { position: 0, color: RED },
        { position: 0.5, color: GREEN },
        { position: 1, color: BLUE },
      ],
    };
    const nodes: SceneNode[] = [];
    for (let i = 0; i < 300; i++) {
      const col = i % 20;
      const row = Math.floor(i / 20);
      nodes.push(
        shape({
          id: `perf-${i}`,
          geometry: geometries[i % geometries.length] ?? "rect",
          transform: tx({
            x: (col * 960) / 20,
            y: (row * 540) / 15,
            width: 48,
            height: 36,
            rotation: i % 7 === 0 ? 15 : 0,
          }),
          opacity: 0.5 + ((i % 5) * 0.1),
          fill: i % 2 === 0 ? solid(RED) : gradient,
          stroke:
            i % 3 === 0
              ? { paint: solid(BLACK), width: 1.5, dash: [3, 2] }
              : undefined,
        }),
      );
    }
    const s = scene({ nodes });
    const mockCtx = new MockCtx();
    const t0 = performance.now();
    const { ctx, stats } = render(s, undefined, mockCtx);
    const wall = performance.now() - t0;
    console.log(
      `[perf] 300 shapes: stats.durationMs=${stats.durationMs.toFixed(3)}ms wall=${wall.toFixed(3)}ms calls=${ctx.calls.length}`,
    );
    expect(stats.nodes).toBe(300);
    expect(stats.durationMs).toBeLessThan(500);
    expect(wall).toBeLessThan(500);
    expect(stats.images).toBe(0);
    expectBalanced(ctx);
  });
});
