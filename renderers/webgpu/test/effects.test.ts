// Deterministic headless pixel tests for the WGSL transition effects.
//
// Runs against a real WebGPU adapter through `vgpu/node` (Dawn): each test
// renders fixed fractional progress values into an offscreen target, reads
// the RGBA bytes back and compares them to exact expectations or to a CPU
// reference of the shader math. On machines without a working adapter (some
// CI runners) the whole suite is skipped cleanly with a warning.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { NodeGpu } from "vgpu/node";
import type { Target } from "vgpu";
import {
  DEFAULT_DIRECTION,
  DEFAULT_PATTERN_SIZE,
  EFFECT_KINDS,
  PATTERN_MARKER_SIZE,
  createEffect,
  createPatternTarget,
  directionVector,
  renderEffectFrame,
  type CreateEffectOptions,
  type Direction,
  type EffectKind,
} from "../src/index.ts";

const [W, H] = DEFAULT_PATTERN_SIZE;
const DIRECTIONS: readonly Direction[] = ["l", "r", "u", "d"];
const PROGRESS_STEPS = [0, 0.25, 0.5, 0.75, 1] as const;
const MID_PROGRESS_STEPS = [0.5] as const;

type VgpuNode = typeof import("vgpu/node");
type Pixels = Uint8Array;
type Rgb = [number, number, number];

interface GpuReadiness {
  readonly gpu?: NodeGpu;
  readonly node?: VgpuNode;
  readonly error?: string;
}

async function initGpu(): Promise<GpuReadiness> {
  try {
    const node = await import("vgpu/node");
    return { gpu: await node.init(), node };
  } catch (error) {
    return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

const readiness = await initGpu();
const gpuReady = readiness.gpu !== undefined && readiness.node !== undefined;
if (!gpuReady) {
  console.warn(
    `[neoxml-renderer-webgpu] SKIPPING WebGPU pixel tests: no usable adapter (${readiness.error ?? "unknown error"}). ` +
      "Run `bunx vgpu doctor` for diagnostics or `npx vgpu install-software-renderer` on GPU-less CI.",
  );
}
const gpuTest = gpuReady ? describe : describe.skip;

// ---------------------------------------------------------------------------
// Pixel helpers
// ---------------------------------------------------------------------------

function pixel(px: Pixels, x: number, y: number): [number, number, number, number] {
  const i = (y * W + x) * 4;
  return [px[i]!, px[i + 1]!, px[i + 2]!, px[i + 3]!];
}

function rgb(px: Pixels, x: number, y: number): Rgb {
  return [px[(y * W + x) * 4]!, px[(y * W + x) * 4 + 1]!, px[(y * W + x) * 4 + 2]!];
}

interface ImageDiff {
  readonly maxChannelDelta: number;
  readonly differingChannels: number;
  readonly differingPixels: number;
  readonly firstDelta?: { x: number; y: number; channel: number; actual: number; expected: number };
}

function imageDiff(actual: Pixels, expected: Pixels, tolerance = 0): ImageDiff {
  let maxChannelDelta = 0;
  let differingChannels = 0;
  let differingPixels = 0;
  let firstDelta: ImageDiff["firstDelta"];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let pixelDiffers = false;
      for (let c = 0; c < 4; c++) {
        const a = actual[i + c]!;
        const e = expected[i + c]!;
        const delta = Math.abs(a - e);
        if (delta > maxChannelDelta) maxChannelDelta = delta;
        if (delta > tolerance) {
          differingChannels++;
          pixelDiffers = true;
          if (!firstDelta) firstDelta = { x, y, channel: c, actual: a, expected: e };
        }
      }
      if (pixelDiffers) differingPixels++;
    }
  }
  return { maxChannelDelta, differingChannels, differingPixels, firstDelta };
}

function expectImageEqual(
  label: string,
  actual: Pixels,
  expected: Pixels,
  tolerance = 0,
): void {
  const diff = imageDiff(actual, expected, tolerance);
  if (diff.differingChannels > 0) {
    throw new Error(
      `${label}: ${diff.differingChannels} channel(s) across ${diff.differingPixels} pixel(s) exceed tolerance ${tolerance} ` +
        `(max channel delta ${diff.maxChannelDelta}); first mismatch ${JSON.stringify(diff.firstDelta)}`,
    );
  }
  expect(diff.differingChannels).toBe(0);
}

function expectRgbNear(
  label: string,
  actual: readonly number[],
  expected: readonly number[],
  tolerance: number,
): void {
  for (let c = 0; c < 3; c++) {
    const delta = Math.abs(actual[c]! - expected[c]!);
    if (delta > tolerance) {
      throw new Error(
        `${label}: channel ${c} expected ${expected[c]} ± ${tolerance}, got ${actual[c]} ` +
          `(actual rgb ${actual.slice(0, 3).join(",")}, expected rgb ${expected.slice(0, 3).join(",")})`,
      );
    }
  }
  expect(actual.length).toBeGreaterThanOrEqual(3);
}

/** Count RGB channels whose value differs from `reference` by more than `tolerance`. */
function changedChannels(actual: Pixels, reference: Pixels, tolerance = 2): number {
  let count = 0;
  for (let i = 0; i < actual.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      if (Math.abs(actual[i + c]! - reference[i + c]!) > tolerance) count++;
    }
  }
  return count;
}

function rgbDistance(a: readonly number[], b: readonly number[]): number {
  return Math.abs(a[0]! - b[0]!) + Math.abs(a[1]! - b[1]!) + Math.abs(a[2]! - b[2]!);
}

function midpointMix(a: Pixels, b: Pixels, x: number, y: number): Rgb {
  const pa = rgb(a, x, y);
  const pb = rgb(b, x, y);
  return [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2];
}

// ---------------------------------------------------------------------------
// CPU references for the exact-math effects (fade / push / wipe)
// ---------------------------------------------------------------------------

/** fade: round(from + (to - from) * p) per channel. */
function mixReference(from: Pixels, to: Pixels, progress: number): Pixels {
  const out = new Uint8Array(from.length);
  for (let i = 0; i < from.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      out[i + c] = Math.round(from[i + c]! + (to[i + c]! - from[i + c]!) * progress);
    }
    out[i + 3] = 255;
  }
  return out;
}

/**
 * push reference: both slides translate by progress * size along the motion
 * vector. With 64x36 fixtures and quarter steps every shift is an integer
 * number of texels, so nearest-neighbour indexing matches texture sampling at
 * texel centers exactly.
 */
function pushReference(
  from: Pixels,
  to: Pixels,
  direction: Direction,
  progress: number,
): Pixels {
  const [dx, dy] = directionVector(direction);
  const shiftX = dx * progress * W;
  const shiftY = dy * progress * H;
  if (!Number.isInteger(shiftX) || !Number.isInteger(shiftY)) {
    throw new Error(`pushReference expects integer shifts, got (${shiftX}, ${shiftY})`);
  }
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const fromX = x - shiftX;
      const fromY = y - shiftY;
      const toX = fromX + dx * W;
      const toY = fromY + dy * H;
      const inFrom = fromX >= 0 && fromX < W && fromY >= 0 && fromY < H;
      const inTo = !inFrom && toX >= 0 && toX < W && toY >= 0 && toY < H;
      if (!inFrom && !inTo) continue; // uncovered pixels stay black (transparent)
      const src = inFrom ? from : to;
      const sx = inFrom ? fromX : toX;
      const sy = inFrom ? fromY : toY;
      const dst = (y * W + x) * 4;
      const si = (sy * W + sx) * 4;
      out.set(src.subarray(si, si + 4), dst);
    }
  }
  return out;
}

/** Mirrors the shader's hard wipe reveal predicate at texel centers. */
function wipeReveal(x: number, y: number, direction: Direction, progress: number): boolean {
  const u = (x + 0.5) / W;
  const v = (y + 0.5) / H;
  switch (direction) {
    case "l":
      return u > 1 - progress;
    case "r":
      return u < progress;
    case "u":
      return v > 1 - progress;
    case "d":
      return v < progress;
  }
}

function wipeReference(
  from: Pixels,
  to: Pixels,
  direction: Direction,
  progress: number,
): Pixels {
  const out = new Uint8Array(from.length);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const src = wipeReveal(x, y, direction, progress) ? to : from;
      out.set(src.subarray(i, i + 4), i);
    }
  }
  return out;
}

/** Count pixels whose RGB deviates from the per-pixel midpoint mix by > threshold. */
function midpointDeviationPixels(
  actual: Pixels,
  from: Pixels,
  to: Pixels,
  threshold: number,
): number {
  let count = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const a = rgb(actual, x, y);
      const mid = midpointMix(from, to, x, y);
      const deviates = [0, 1, 2].some((c) => Math.abs(a[c]! - mid[c]!) > threshold);
      if (deviates) count++;
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// GPU suite
// ---------------------------------------------------------------------------

gpuTest("WebGPU transition effects (deterministic pixel tests)", () => {
  const gpu = readiness.gpu!;
  const node = readiness.node!;

  let from!: Target;
  let to!: Target;
  let out!: Target;
  let fromPx!: Pixels;
  let toPx!: Pixels;

  const readOut = async (): Promise<Pixels> => out.color.read({ mipLevel: 0, region: "all" });

  const withEffect = async <T>(
    kind: EffectKind,
    options: Omit<CreateEffectOptions, "from" | "to">,
    body: (fx: ReturnType<typeof createEffect>) => Promise<T> | T,
  ): Promise<T> => {
    const fx = createEffect(gpu, kind, { from, to, ...options });
    try {
      return await body(fx);
    } finally {
      fx.dispose();
    }
  };

  beforeAll(async () => {
    from = createPatternTarget(gpu, { mode: "from" });
    to = createPatternTarget(gpu, { mode: "to" });
    out = node.target(gpu, { size: [W, H], label: "transition-out" });
    fromPx = await from.color.read({ mipLevel: 0, region: "all" });
    toPx = await to.color.read({ mipLevel: 0, region: "all" });
    expect(fromPx.length).toBe(W * H * 4);
    expect(toPx.length).toBe(W * H * 4);
  });

  afterAll(() => {
    gpu.dispose();
  });

  test("pattern fixtures are exact, top-origin and deterministic", async () => {
    expect([W, H]).toEqual([64, 36]);
    expect(PATTERN_MARKER_SIZE).toBe(8);

    // from: TL red, TR green, BL blue, BR yellow.
    expect(pixel(fromPx, 16, 9)).toEqual([255, 0, 0, 255]);
    expect(pixel(fromPx, 48, 9)).toEqual([0, 255, 0, 255]);
    expect(pixel(fromPx, 16, 27)).toEqual([0, 0, 255, 255]);
    expect(pixel(fromPx, 48, 27)).toEqual([255, 255, 0, 255]);

    // to: TL cyan, TR magenta, BL orange, BR lavender.
    expect(pixel(toPx, 16, 9)).toEqual([0, 255, 255, 255]);
    expect(pixel(toPx, 48, 9)).toEqual([255, 0, 255, 255]);
    expect(pixel(toPx, 16, 27)).toEqual([255, 191, 0, 255]);
    expect(pixel(toPx, 48, 27)).toEqual([191, 191, 255, 255]);

    // 8x8 white marker in the top-left corner, nothing in the bottom-left.
    for (const [x, y] of [[0, 0], [3, 3], [7, 7]] as const) {
      expect(pixel(fromPx, x, y)).toEqual([255, 255, 255, 255]);
      expect(pixel(toPx, x, y)).toEqual([255, 255, 255, 255]);
    }
    expect(rgb(fromPx, 8, 7)).toEqual([255, 0, 0]); // right of marker -> TL red
    expect(rgb(fromPx, 3, 8)).toEqual([255, 0, 0]); // below marker -> TL red
    expect(rgb(fromPx, 3, H - 4)).toEqual([0, 0, 255]); // bottom-left is blue, not white
    expect(rgb(toPx, 3, H - 4)).toEqual([255, 191, 0]); // bottom-left orange, not white

    // Re-rendering a fixture produces byte-identical pixels.
    const again = createPatternTarget(gpu, { mode: "from" });
    const againPx = await again.color.read({ mipLevel: 0, region: "all" });
    expectImageEqual("pattern re-render", againPx, fromPx, 0);
  });

  test("fade: endpoints exact, intermediates are linear mixes", async () => {
    await withEffect("fade", {}, async (fx) => {
      for (const p of PROGRESS_STEPS) {
        expect(fx.render(p, out)).toBe(p);
        const px = await readOut();
        if (p === 0) {
          expectImageEqual("fade p=0 equals from", px, fromPx, 0);
        } else if (p === 1) {
          expectImageEqual("fade p=1 equals to", px, toPx, 0);
        } else {
          const expected = mixReference(fromPx, toPx, p);
          // GPU float rounding can differ from CPU rounding by 1/255 on ties.
          expectImageEqual(`fade p=${p} linear mix`, px, expected, 1);
        }
      }
    });

    // Explicit midpoint probes: mix(from, to, 0.5).
    await withEffect("fade", {}, async (fx) => {
      fx.render(0.5, out);
      const px = await readOut();
      // TL: red (255,0,0) -> cyan (0,255,255) = (127.5, 127.5, 127.5)
      expectRgbNear("fade 0.5 TL", rgb(px, 16, 9), [127.5, 127.5, 127.5], 1);
      // BL: blue (0,0,255) -> orange (255,191,0) = (127.5, 95.5, 127.5)
      expectRgbNear("fade 0.5 BL", rgb(px, 16, 27), [127.5, 95.5, 127.5], 1);
      // BR: yellow (255,255,0) -> lavender (191,191,255) = (223, 223, 127.5)
      expectRgbNear("fade 0.5 BR", rgb(px, 48, 27), [223, 223, 127.5], 1);
      // White marker in both inputs stays white.
      expectRgbNear("fade 0.5 marker", rgb(px, 3, 3), [255, 255, 255], 1);
    });
  });

  test("push: all directions match the CPU translation reference", async () => {
    for (const direction of DIRECTIONS) {
      await withEffect("push", { direction }, async (fx) => {
        for (const p of PROGRESS_STEPS) {
          expect(fx.render(p, out)).toBe(p);
          const px = await readOut();
          const expected = pushReference(fromPx, toPx, direction, p);
          expectImageEqual(`push dir=${direction} p=${p}`, px, expected, 0);
        }
      });
    }
  });

  test("push: orientation marker and midpoint halves", async () => {
    await withEffect("push", { direction: "l" }, async (fx) => {
      fx.render(0.5, out);
      const px = await readOut();
      // Left half shows from's right half; right half shows to's left half.
      expect(rgb(px, 3, 3)).toEqual(rgb(fromPx, 35, 3));
      expect(rgb(px, 35, 3)).toEqual([255, 255, 255]); // to's marker shifted right, still on top
      expect(rgb(px, 35, H - 4)).not.toEqual([255, 255, 255]);
      expect(rgb(px, 16, 9)).toEqual(rgb(fromPx, 48, 9));
      expect(rgb(px, 48, 9)).toEqual(rgb(toPx, 16, 9));
    });

    await withEffect("push", { direction: "r" }, async (fx) => {
      fx.render(0.5, out);
      const px = await readOut();
      // Left half shows to's right half; right half shows from's left half.
      expect(rgb(px, 16, 9)).toEqual(rgb(toPx, 48, 9));
      expect(rgb(px, 48, 9)).toEqual(rgb(fromPx, 16, 9));
      expect(rgb(px, 35, 3)).toEqual([255, 255, 255]); // from's marker shifted right, still on top
      expect(rgb(px, 35, H - 4)).not.toEqual([255, 255, 255]);
    });

    await withEffect("push", { direction: "u" }, async (fx) => {
      fx.render(0.5, out);
      const px = await readOut();
      // Top half shows from's bottom half; bottom half shows to's top half.
      expect(rgb(px, 16, 9)).toEqual(rgb(fromPx, 16, 27));
      expect(rgb(px, 16, 27)).toEqual(rgb(toPx, 16, 9));
      expect(rgb(px, 3, 21)).toEqual([255, 255, 255]); // to's marker arrives in the lower half, upright
      expect(rgb(px, 3, 32)).not.toEqual([255, 255, 255]);
    });

    await withEffect("push", { direction: "d" }, async (fx) => {
      fx.render(0.5, out);
      const px = await readOut();
      // Top half shows to's bottom half; bottom half shows from's top half.
      expect(rgb(px, 16, 9)).toEqual(rgb(toPx, 16, 27));
      expect(rgb(px, 16, 27)).toEqual(rgb(fromPx, 16, 9));
      expect(rgb(px, 3, 21)).toEqual([255, 255, 255]); // from's marker arrives in the lower half, upright
      expect(rgb(px, 3, 32)).not.toEqual([255, 255, 255]);
    });
  });

  test("wipe: all directions match the CPU reveal reference", async () => {
    for (const direction of DIRECTIONS) {
      await withEffect("wipe", { direction }, async (fx) => {
        for (const p of PROGRESS_STEPS) {
          expect(fx.render(p, out)).toBe(p);
          const px = await readOut();
          const expected = wipeReference(fromPx, toPx, direction, p);
          expectImageEqual(`wipe dir=${direction} p=${p}`, px, expected, 0);
        }
      });
    }
  });

  test("wipe: hard edge reveals evenly and in the right screen direction", async () => {
    // Wipe down ("d") at 0.25: top 9 rows (25% of 36) are to, the rest from.
    await withEffect("wipe", { direction: "d" }, async (fx) => {
      fx.render(0.25, out);
      const px = await readOut();
      expect(rgb(px, 16, 0)).toEqual(rgb(toPx, 16, 0));
      expect(rgb(px, 16, 2)).toEqual(rgb(toPx, 16, 2));
      expect(rgb(px, 16, 8)).toEqual(rgb(toPx, 16, 8)); // last revealed row (y + 0.5 < 9)
      expect(rgb(px, 16, 9)).toEqual(rgb(fromPx, 16, 9)); // hard clip edge: row 9 is still "from"
      expect(rgb(px, 16, 20)).toEqual(rgb(fromPx, 16, 20));
      expect(rgb(px, 16, 33)).toEqual(rgb(fromPx, 16, 33));
    });

    for (const direction of DIRECTIONS) {
      await withEffect("wipe", { direction }, async (fx) => {
        fx.render(0.5, out);
        const px = await readOut();
        expect(changedChannels(px, fromPx, 0)).toBeGreaterThan(0);
        expect(changedChannels(px, toPx, 0)).toBeGreaterThan(0);
        let fromPixels = 0;
        let toPixels = 0;
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            if (wipeReveal(x, y, direction, 0.5)) toPixels++;
            else fromPixels++;
          }
        }
        // Exactly half the frame is revealed at p=0.5 for every direction.
        expect(fromPixels).toBe((W * H) / 2);
        expect(toPixels).toBe((W * H) / 2);
      });
    }
  });

  test("ripple: exact endpoints, expanding reveal, deterministic distortion", async () => {
    await withEffect("ripple", {}, async (fx) => {
      fx.render(0, out);
      expectImageEqual("ripple p=0 equals from", await readOut(), fromPx, 0);
      fx.render(1, out);
      expectImageEqual("ripple p=1 equals to", await readOut(), toPx, 0);

      const frames = new Map<number, Pixels>();
      for (const p of [0.25, 0.5, 0.75] as const) {
        fx.render(p, out);
        const px = await readOut();
        frames.set(p, px);
        // Intermediate frames differ meaningfully from both inputs.
        const fromDiff = changedChannels(px, fromPx, 2);
        const toDiff = changedChannels(px, toPx, 2);
        expect(fromDiff).toBeGreaterThan(500);
        expect(toDiff).toBeGreaterThan(500);
      }

      const mid = frames.get(0.5)!;
      expect(changedChannels(mid, fromPx, 2)).toBeGreaterThan(2500);
      expect(changedChannels(mid, toPx, 2)).toBeGreaterThan(2500);

      // Mid-bottom-left stays on the outgoing slide while the centre has
      // already revealed the incoming one.
      const outerFrom = rgb(fromPx, 3, 32);
      const outer = rgb(mid, 3, 32);
      expect(rgbDistance(outer, outerFrom)).toBeLessThanOrEqual(2);

      // Expand radius: inner probe is still mostly "from" at 0.25, then "to".
      const innerFrom = rgb(fromPx, 24, 12);
      const innerTo = rgb(toPx, 24, 12);
      const inner25 = rgb(frames.get(0.25)!, 24, 12);
      expect(rgbDistance(inner25, innerFrom)).toBeLessThan(rgbDistance(inner25, innerTo));
      const inner50 = rgb(mid, 24, 12);
      expect(rgbDistance(inner50, innerTo)).toBeLessThan(rgbDistance(inner50, innerFrom));
      const inner75 = rgb(frames.get(0.75)!, 24, 12);
      expect(rgbDistance(inner75, innerTo)).toBeLessThan(rgbDistance(inner75, innerFrom));

      // Orientation marker stays top-left (no vertical flip).
      expectRgbNear("ripple 0.5 marker", rgb(mid, 3, 3), [255, 255, 255], 2);
    });
  });

  test("vortex: exact endpoints, swirl distortion, flat corners and orientation", async () => {
    await withEffect("vortex", {}, async (fx) => {
      fx.render(0, out);
      expectImageEqual("vortex p=0 equals from", await readOut(), fromPx, 0);
      fx.render(1, out);
      expectImageEqual("vortex p=1 equals to", await readOut(), toPx, 0);

      const frames = new Map<number, Pixels>();
      for (const p of [0.25, 0.5, 0.75] as const) {
        fx.render(p, out);
        const px = await readOut();
        frames.set(p, px);
        // Both inputs are still visible, yet the frame is neither input.
        expect(changedChannels(px, fromPx, 2)).toBeGreaterThan(500);
        expect(changedChannels(px, toPx, 2)).toBeGreaterThan(500);
      }

      const mid = frames.get(0.5)!;
      // At p=0.5 the crossfade is exactly 0.5; pixels outside the falloff
      // radius (the corners) show the plain midpoint composite.
      expectRgbNear("vortex 0.5 corner BL", rgb(mid, 3, 32), midpointMix(fromPx, toPx, 3, 32), 3);
      expectRgbNear("vortex 0.5 corner BR", rgb(mid, 60, 32), midpointMix(fromPx, toPx, 60, 32), 3);
      expectRgbNear("vortex 0.5 corner TR", rgb(mid, 60, 3), midpointMix(fromPx, toPx, 60, 3), 3);
      // ...while most of the frame is visibly displaced away from that mix.
      expect(midpointDeviationPixels(mid, fromPx, toPx, 8)).toBeGreaterThan(1500);

      // Orientation marker stays white in the top-left across progress.
      for (const p of [0.25, 0.5, 0.75] as const) {
        expectRgbNear(`vortex ${p} marker`, rgb(frames.get(p)!, 3, 3), [255, 255, 255], 2);
      }
      expectRgbNear("vortex 0.5 bottom-left", rgb(mid, 3, H - 4), midpointMix(fromPx, toPx, 3, H - 4), 3);
    });
  });

  test("determinism: repeated renders are byte-identical", async () => {
    for (const kind of EFFECT_KINDS) {
      for (const p of MID_PROGRESS_STEPS) {
        await withEffect(kind, { direction: "l" }, async (fx) => {
          fx.render(p, out);
          const first = await readOut();
          fx.render(p, out);
          const second = await readOut();
          expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);

          // A fresh effect instance renders the same bytes.
          const fresh = createEffect(gpu, kind, { from, to, direction: "l" });
          try {
            fresh.render(p, out);
            const third = await readOut();
            expect(Buffer.from(third).equals(Buffer.from(first))).toBe(true);
          } finally {
            fresh.dispose();
          }
        });
      }
    }
  });

  test("clamping: out-of-range and non-finite progress collapse to endpoints", async () => {
    for (const kind of EFFECT_KINDS) {
      await withEffect(kind, {}, async (fx) => {
        for (const [input, expectedP] of [
          [-0.001, 0],
          [-3, 0],
          [1.001, 1],
          [42, 1],
        ] as const) {
          expect(fx.render(input, out)).toBe(expectedP);
          const px = await readOut();
          expectImageEqual(
            `${kind} progress=${input} clamps to ${expectedP}`,
            px,
            expectedP === 0 ? fromPx : toPx,
            0,
          );
        }
        for (const input of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
          expect(fx.render(input, out)).toBe(0);
          expectImageEqual(`${kind} progress=${String(input)} -> from`, await readOut(), fromPx, 0);
        }
      });
    }

    // One-shot helper also clamps.
    expect(
      renderEffectFrame(gpu, { kind: "wipe", direction: "u", progress: 3, from, to, out }),
    ).toBe(1);
    expectImageEqual("renderEffectFrame clamped to to", await readOut(), toPx, 0);
  });

  test("one-shot helper, update() and overrides agree with a configured effect", async () => {
    // renderEffectFrame == createEffect(...).render(...)
    const returned = renderEffectFrame(gpu, {
      kind: "push",
      direction: "r",
      progress: 0.5,
      from,
      to,
      out,
    });
    expect(returned).toBe(0.5);
    const oneShot = await readOut();
    await withEffect("push", { direction: "r" }, async (fx) => {
      fx.render(0.5, out);
      expectImageEqual("renderEffectFrame vs createEffect", await readOut(), oneShot, 0);
    });

    // update() writes uniforms that the next draw (even via the underlying
    // vgpu effect) picks up, and direction overrides the bound default.
    await withEffect("wipe", { direction: "l" }, async (fx) => {
      fx.render(0.5, out);
      const leftSweep = await readOut();

      expect(fx.update({ progress: 0.5, direction: "r" }, out)).toBe(0.5);
      fx.effect.draw(out);
      const updated = await readOut();
      // Direction override equals an effect bound to "r" from the start.
      const boundRight = createEffect(gpu, "wipe", { from, to, direction: "r" });
      try {
        boundRight.render(0.5, out);
        expectImageEqual("update() override vs bound direction", await readOut(), updated, 0);
      } finally {
        boundRight.dispose();
      }
      // Left and right sweeps are genuinely different frames.
      expect(Buffer.from(updated).equals(Buffer.from(leftSweep))).toBe(false);

      // update() clamps too and returns the clamped value.
      expect(fx.update({ progress: 9 }, out)).toBe(1);
    });

    // Explicit aspect affects radial effects and can be overridden per frame.
    const defaultAspect = createEffect(gpu, "ripple", { from, to });
    const squareAspect = createEffect(gpu, "ripple", { from, to, aspect: 1 });
    try {
      defaultAspect.render(0.5, out);
      const defaultPx = await readOut();
      squareAspect.render(0.5, out);
      const squarePx = await readOut();
      expect(Buffer.from(squarePx).equals(Buffer.from(defaultPx))).toBe(false);

      defaultAspect.render(0.5, out, { aspect: 1 });
      expectImageEqual("per-frame aspect override", await readOut(), squarePx, 0);
    } finally {
      defaultAspect.dispose();
      squareAspect.dispose();
    }
  });

  test("orientation convention: DEFAULT_DIRECTION is left and dir vectors use top-origin UVs", () => {
    // Pure contract pin lives in the GPU file too so it is visible next to
    // the pixel orientation assertions.
    expect(DEFAULT_DIRECTION).toBe("l");
    expect(directionVector("u")).toEqual([0, -1]); // up = negative y in top-origin UVs
    expect(directionVector("d")).toEqual([0, 1]);
  });
});
