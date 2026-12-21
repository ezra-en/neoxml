import { describe, expect, test } from "bun:test";
import type { ImageCrop, RGBA, ScenePictureNode, SceneTransform, SlideScene } from "../src/scene/types.ts";
import {
  renderSlide,
  type Ctx2D,
  type ImageProvider,
  type ImageResource,
} from "../src/render/canvas2d.ts";

// ---------------------------------------------------------------------------
// Recording mock 2D context with a controllable transform matrix
// ---------------------------------------------------------------------------

interface Matrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

interface DrawCall {
  args: unknown[];
  globalAlpha: number;
}

class SnappingMockCtx {
  fillStyle: unknown = "#000000";
  strokeStyle: unknown = "#000000";
  font = "10px sans-serif";
  lineWidth = 1;
  globalAlpha = 1;
  textBaseline = "alphabetic";
  textAlign = "left";
  lineCap = "butt";
  lineJoin = "miter";
  imageSmoothingEnabled = true;
  imageSmoothingQuality: ImageSmoothingQuality = "low";
  draws: DrawCall[] = [];
  ops: string[] = [];
  #matrix: Matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  #stack: Array<{ alpha: number; matrix: Matrix }> = [];

  constructor(matrix?: Partial<Matrix>) {
    if (matrix) this.#matrix = { ...this.#matrix, ...matrix };
  }

  getTransform(): Matrix {
    return { ...this.#matrix };
  }

  setTransform(m: Partial<Matrix>): void {
    this.#matrix = { ...this.#matrix, ...m };
  }

  save(): void {
    this.#stack.push({ alpha: this.globalAlpha, matrix: { ...this.#matrix } });
    this.ops.push("save");
  }

  restore(): void {
    const state = this.#stack.pop();
    if (state) {
      this.globalAlpha = state.alpha;
      this.#matrix = state.matrix;
    }
    this.ops.push("restore");
  }

  clearRect(): void {}
  fillRect(): void {}
  translate(): void {}
  rotate(): void {}
  scale(): void {}
  beginPath(): void {}
  closePath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  arcTo(): void {}
  ellipse(): void {}
  bezierCurveTo(): void {}
  rect(): void {}
  clip(): void {
    this.ops.push("clip");
  }
  fill(): void {}
  stroke(): void {}
  fillText(): void {}
  setLineDash(): void {}

  drawImage(...args: unknown[]): void {
    this.draws.push({ args, globalAlpha: this.globalAlpha });
    this.ops.push("drawImage");
  }

  createLinearGradient(): never {
    throw new Error("not used");
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const WHITE: RGBA = { r: 255, g: 255, b: 255, a: 1 };

function transform(overrides: Partial<SceneTransform> = {}): SceneTransform {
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

function picture(overrides: Partial<ScenePictureNode> = {}): ScenePictureNode {
  return {
    id: "p1",
    name: "Picture 1",
    kind: "picture",
    transform: transform(),
    opacity: 1,
    geometry: "rect",
    image: { part: "ppt/media/pic.png" },
    ...overrides,
  };
}

function scene(nodes: ScenePictureNode[]): SlideScene {
  return {
    index: 1,
    width: 960,
    height: 540,
    pixelsPerEmu: 1 / 9525,
    background: { fill: { type: "solid", color: WHITE } },
    nodes,
    warnings: [],
  };
}

function image(width = 400, height = 200, name = "src"): ImageResource & { source: { name: string } } {
  return {
    source: { name } as unknown as CanvasImageSource,
    width,
    height,
  } as ImageResource & { source: { name: string } };
}

function provider(entry: ImageResource): ImageProvider {
  return { get: (part) => (part === "ppt/media/pic.png" ? entry : undefined) };
}

function dest(draw: DrawCall): number[] {
  const args = draw.args;
  return args.length === 5
    ? (args.slice(1) as number[])
    : (args.slice(5) as number[]);
}

function render(
  node: ScenePictureNode,
  matrix?: Partial<Matrix>,
  img: ImageResource = image(),
): { ctx: SnappingMockCtx; stats: ReturnType<typeof renderSlide> } {
  const ctx = new SnappingMockCtx(matrix);
  const stats = renderSlide(
    ctx as unknown as Ctx2D,
    scene([node]),
    { images: provider(img) },
  );
  return { ctx, stats };
}

// ---------------------------------------------------------------------------
// Destination-rect device-pixel snapping
// ---------------------------------------------------------------------------

describe("image destination snapping", () => {
  test("expands fractional identity destination outward to pixel boundaries", () => {
    const { ctx, stats } = render(
      picture({ transform: transform({ width: 100.2, height: 50.4 }) }),
    );
    expect(ctx.draws.length).toBe(1);
    const [x, y, w, h] = dest(ctx.draws[0]!);
    expect([x, y, w, h]).toEqual([0, 0, 101, 51]);
    expect(ctx.draws[0]!.args.length).toBe(5);
    expect(stats.images).toBe(1);
    expect(stats.missingImages).toEqual([]);
  });

  test("snaps in device space and maps back through scale + translate", () => {
    const { ctx } = render(
      picture({ transform: transform({ width: 10, height: 5 }) }),
      { a: 2, d: 2, e: 10.2, f: 20.4 },
    );
    const [x, y, w, h] = dest(ctx.draws[0]!);
    // Device rect [10.2, 30.2] x [20.4, 30.4] -> [10, 31] x [20, 31].
    expect(x).toBeCloseTo(-0.1, 9);
    expect(y).toBeCloseTo(-0.2, 9);
    expect(w).toBeCloseTo(10.5, 9);
    expect(h).toBeCloseTo(5.5, 9);
  });

  test("does not expand when device edges are already integral within epsilon", () => {
    const { ctx } = render(
      picture({ transform: transform({ width: 40, height: 20 }) }),
      { a: 1.5, d: 1.5, e: 100, f: 50 },
    );
    const [x, y, w, h] = dest(ctx.draws[0]!);
    expect(x).toBeCloseTo(0, 9);
    expect(y).toBeCloseTo(0, 9);
    expect(w).toBeCloseTo(40, 9);
    expect(h).toBeCloseTo(20, 9);
  });

  test("handles flipped (negative) axis scale without inverting the box", () => {
    const { ctx } = render(
      picture({ transform: transform({ width: 40.3, height: 20.2 }) }),
      { a: -1, d: 1, e: 100, f: 0 },
    );
    const [x, y, w, h] = dest(ctx.draws[0]!);
    // Local x [0, 40.3] maps to device [59.7, 100] -> snapped [59, 100].
    expect(x).toBeCloseTo(0, 9);
    expect(w).toBeCloseTo(41, 9);
    expect(y).toBe(0);
    expect(h).toBe(21);
  });

  test("does not snap rotated transforms", () => {
    const { ctx } = render(
      picture({ transform: transform({ width: 100.2, height: 50.4, rotation: 25 }) }),
      { a: Math.cos(0.4363323129985824), b: Math.sin(0.4363323129985824) },
    );
    const [x, y, w, h] = dest(ctx.draws[0]!);
    expect([x, y, w, h]).toEqual([0, 0, 100.2, 50.4]);
  });

  test("keeps the original fractional rect when getTransform is unavailable", () => {
    const ctx = new SnappingMockCtx();
    (ctx as unknown as { getTransform?: unknown }).getTransform = undefined;
    renderSlide(
      ctx as unknown as Ctx2D,
      scene([picture({ transform: transform({ width: 100.2, height: 50.4 }) })]),
      { images: provider(image()) },
    );
    const [x, y, w, h] = dest(ctx.draws[0]!);
    expect([x, y, w, h]).toEqual([0, 0, 100.2, 50.4]);
  });

  test("zero-width or zero-height pictures do not issue drawImage", () => {
    const { ctx, stats } = render(
      picture({ transform: transform({ width: 0, height: 50 }) }),
    );
    expect(ctx.draws.length).toBe(0);
    expect(stats.images).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Crop, clip, opacity, immutability, missing images
// ---------------------------------------------------------------------------

describe("image rendering regressions", () => {
  test("image opacity (alphaModFix) multiplies globalAlpha for drawImage and restores", () => {
    const node = picture({
      opacity: 0.5,
      image: { part: "ppt/media/pic.png", opacity: 0.49 },
    });
    const { ctx, stats } = render(node);
    expect(ctx.draws.length).toBe(1);
    expect(ctx.draws[0]!.globalAlpha).toBeCloseTo(0.5 * 0.49, 9);
    expect(ctx.globalAlpha).toBeCloseTo(1, 9);
    expect(stats.images).toBe(1);
  });

  test("crop source rect is preserved while the destination is snapped", () => {
    const crop: ImageCrop = { left: 0.1, top: 0.2, right: 0.3, bottom: 0.05 };
    Object.freeze(crop);
    const node = picture({
      transform: transform({ width: 120.3, height: 80.2 }),
      image: { part: "ppt/media/pic.png", crop },
    });
    const { ctx, stats } = render(node, undefined, image(400, 200));

    const draw = ctx.draws[0]!;
    expect(draw.args.length).toBe(9);
    const nums = draw.args.slice(1) as number[];
    expect(nums[0]).toBeCloseTo(40, 9);
    expect(nums[1]).toBeCloseTo(40, 9);
    expect(nums[2]).toBeCloseTo(240, 9);
    expect(nums[3]).toBeCloseTo(150, 9);
    // Clip precedes the draw call.
    const clipAt = ctx.ops.indexOf("clip");
    const drawAt = ctx.ops.indexOf("drawImage");
    expect(clipAt).toBeGreaterThanOrEqual(0);
    expect(drawAt).toBeGreaterThan(clipAt);
    expect(stats.images).toBe(1);
  });

  test("opacity, stroke and missing-image accounting are unchanged", () => {
    const node = picture({
      transform: transform({ width: 100.3, height: 50.2 }),
      opacity: 0.4,
      geometry: "ellipse",
      stroke: { paint: { type: "solid", color: WHITE }, width: 2 },
    });
    const { ctx, stats } = render(node);
    expect(ctx.draws.length).toBe(1);
    expect(ctx.draws[0]!.globalAlpha).toBeCloseTo(0.4, 9);
    expect(dest(ctx.draws[0]!)).toEqual([0, 0, 101, 51]);
    expect(stats.images).toBe(1);
    expect(stats.missingImages).toEqual([]);
    expect(ctx.globalAlpha).toBe(1);

    const missing = new SnappingMockCtx();
    const missingStats = renderSlide(
      missing as unknown as Ctx2D,
      scene([picture({ image: { part: "ppt/media/nope.png" } })]),
      { images: provider(image()) },
    );
    expect(missing.draws.length).toBe(0);
    expect(missingStats.images).toBe(0);
    expect(missingStats.missingImages).toEqual(["ppt/media/nope.png"]);
  });

  test("does not mutate scene node, transform, or image descriptors", () => {
    const crop: ImageCrop = { left: 0.25, top: 0.125, right: 0, bottom: 0 };
    const node = picture({
      transform: transform({ x: 10.3, y: 20.7, width: 100.6, height: 50.9 }),
      image: { part: "ppt/media/pic.png", crop },
    });
    const before = JSON.stringify(node);
    const img = image(400, 200);
    const { ctx } = render(node, { a: 1.25, d: 1.25, e: 4.4, f: 8.6 }, img);
    expect(ctx.draws.length).toBe(1);
    expect(JSON.stringify(node)).toBe(before);
    expect(img.width).toBe(400);
    expect(img.height).toBe(200);
    expect(crop).toEqual({ left: 0.25, top: 0.125, right: 0, bottom: 0 });
  });
});
