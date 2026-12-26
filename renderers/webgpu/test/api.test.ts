// GPU-free tests: WGSL source sanity, prepared reflections, pure direction /
// progress helpers, and the createEffect / renderEffectFrame API driven by
// vgpu's in-process mock adapter. These run on any machine (no adapter needed)
// while the real pixel assertions live in effects.test.ts.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { init as initMock, target } from "vgpu/mock";
import type { Gpu, Target } from "vgpu";
import {
  DEFAULT_DIRECTION,
  DEFAULT_PATTERN_SIZE,
  EFFECT_KINDS,
  PATTERN_MARKER_SIZE,
  clampProgress,
  createEffect,
  createLinearSampler,
  directionVector,
  isEffectKind,
  loadEffectSource,
  loadPatternSource,
  normalizeDirection,
  prepareEffectShader,
  preparePatternShader,
  renderEffectFrame,
  type Direction,
  type EffectKind,
} from "../src/index.ts";

const EXPECTED_BINDINGS = [
  { name: "params", group: 0, binding: 0, kind: "buffer" },
  { name: "fromTex", group: 0, binding: 1, kind: "texture" },
  { name: "toTex", group: 0, binding: 2, kind: "texture" },
  { name: "samp", group: 0, binding: 3, kind: "sampler" },
] as const;

describe("effect sources and prepared shaders", () => {
  test("EFFECT_KINDS lists the five ported WebGL2 effects", () => {
    expect(EFFECT_KINDS).toEqual(["fade", "push", "wipe", "ripple", "vortex"]);
    expect(EFFECT_KINDS.every(isEffectKind)).toBe(true);
    expect(isEffectKind("fade")).toBe(true);
    expect(isEffectKind("cube")).toBe(false);
    expect(isEffectKind("")).toBe(false);
    expect(isEffectKind(undefined)).toBe(false);
    expect(isEffectKind(3)).toBe(false);
  });

  test("loadEffectSource returns self-contained WGSL for every kind", () => {
    for (const kind of EFFECT_KINDS) {
      const source = loadEffectSource(kind);
      expect(source.length).toBeGreaterThan(300);
      expect(source).toContain("@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f");
      expect(source).toContain("struct Params {");
      expect(source).toContain("@group(0) @binding(0) var<uniform> params: Params;");
      expect(source).toContain("@group(0) @binding(1) var fromTex: texture_2d<f32>;");
      expect(source).toContain("@group(0) @binding(2) var toTex: texture_2d<f32>;");
      expect(source).toContain("@group(0) @binding(3) var samp: sampler;");
      expect(source).toContain("textureSampleLevel(fromTex, samp");
      expect(source).toContain("textureSampleLevel(toTex, samp");
      expect(source).toContain("params.progress");
      // No WGSL import graph to resolve: prepareShader() can reflect it directly.
      expect(/^\s*import\s/m.test(source)).toBe(false);
      // Deterministic: no time / frame / clock inputs.
      expect(source).not.toMatch(/\b(clock|time|deltaTime|frameCount)\b/);
    }
  });

  test("prepareEffectShader reflects the binding contract and caches", () => {
    for (const kind of EFFECT_KINDS) {
      const prepared = prepareEffectShader(kind);
      expect(Object.isFrozen(prepared)).toBe(true);
      expect(prepareEffectShader(kind)).toBe(prepared);

      const bindings = prepared.reflection.bindings.map((b) => ({
        name: b.name,
        group: b.group,
        binding: b.binding,
        kind: b.kind,
      }));
      expect(bindings).toEqual([...EXPECTED_BINDINGS]);

      const entryPoints = prepared.reflection.entryPoints.map((e) => ({
        name: e.name,
        stage: e.stage,
      }));
      expect(entryPoints).toEqual([{ name: "fs_main", stage: "fragment" }]);
    }
  });

  test("unknown effect kinds are rejected", () => {
    expect(() => loadEffectSource("cube" as EffectKind)).toThrow(RangeError);
    expect(() => loadEffectSource("cube" as EffectKind)).toThrow(/Unknown effect kind/);
    expect(() => prepareEffectShader("cube" as EffectKind)).toThrow(RangeError);
  });

  test("pattern fixture source is self-contained and matches the documented layout", () => {
    const source = loadPatternSource();
    expect(source).toContain("@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f");
    expect(source).toContain("struct PatternParams {");
    expect(source).toContain("params.mode");
    expect(source).toContain("px.x < 8.0 && px.y < 8.0");
    expect(source).not.toMatch(/\b(clock|time|deltaTime|frameCount)\b/);

    const prepared = preparePatternShader();
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(preparePatternShader()).toBe(prepared);
    expect(prepared.reflection.bindings.map((b) => b.name)).toEqual(["params"]);
    expect(DEFAULT_PATTERN_SIZE).toEqual([64, 36]);
    expect(PATTERN_MARKER_SIZE).toBe(8);
    // Both dimensions are even so quarter-step translations are integer texels.
    expect(DEFAULT_PATTERN_SIZE[0] % 4).toBe(0);
    expect(DEFAULT_PATTERN_SIZE[1] % 4).toBe(0);
    expect(PATTERN_MARKER_SIZE).toBeLessThanOrEqual(DEFAULT_PATTERN_SIZE[0] / 2);
    expect(PATTERN_MARKER_SIZE).toBeLessThanOrEqual(DEFAULT_PATTERN_SIZE[1] / 2);
  });
});

describe("pure helpers", () => {
  test("clampProgress clamps to 0..1 and collapses non-finite input to 0", () => {
    const cases: ReadonlyArray<readonly [number, number]> = [
      [0, 0],
      [0.25, 0.25],
      [0.5, 0.5],
      [1, 1],
      [-0.0001, 0],
      [-5, 0],
      [1.0001, 1],
      [9, 1],
      [Number.NaN, 0],
      [Number.POSITIVE_INFINITY, 0],
      [Number.NEGATIVE_INFINITY, 0],
    ];
    for (const [input, expected] of cases) {
      expect(clampProgress(input)).toBe(expected);
    }
  });

  test("normalizeDirection accepts tokens and words, defaults to left", () => {
    expect(DEFAULT_DIRECTION).toBe("l");
    const cases: ReadonlyArray<readonly [string | null | undefined, Direction]> = [
      ["l", "l"],
      ["r", "r"],
      ["u", "u"],
      ["d", "d"],
      ["left", "l"],
      ["right", "r"],
      ["up", "u"],
      ["down", "d"],
      ["  R ", "r"],
      ["West", "l"],
      ["east", "r"],
      ["north", "u"],
      ["SOUTH", "d"],
      [undefined, "l"],
      [null, "l"],
      ["diagonal", "l"],
      ["", "l"],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeDirection(input)).toBe(expected);
    }
  });

  test("directionVector is in top-origin UV space (y grows downward)", () => {
    expect(directionVector("l")).toEqual([-1, 0]);
    expect(directionVector("r")).toEqual([1, 0]);
    expect(directionVector("u")).toEqual([0, -1]);
    expect(directionVector("d")).toEqual([0, 1]);
    expect(directionVector("up")).toEqual([0, -1]);
    expect(directionVector(undefined)).toEqual([-1, 0]);
    expect(directionVector("bogus")).toEqual([-1, 0]);
  });
});

describe("renderer API on vgpu's mock adapter (no real adapter required)", () => {
  let gpu: Gpu;
  let from: Target;
  let to: Target;
  let out: Target;

  beforeAll(async () => {
    gpu = await initMock();
    from = target(gpu, { size: [64, 36], label: "mock-from" });
    to = target(gpu, { size: [64, 36], label: "mock-to" });
    out = target(gpu, { size: [64, 36], label: "mock-out" });
  });

  afterAll(() => {
    gpu.dispose();
  });

  test("createEffect builds, clamps progress and disposes cleanly", () => {
    for (const kind of EFFECT_KINDS) {
      const fx = createEffect(gpu, kind, { from, to, direction: "r" });
      expect(fx.kind).toBe(kind);
      expect(Object.isFrozen(fx.shader)).toBe(true);
      expect(fx.render(0, out)).toBe(0);
      expect(fx.render(0.5, out)).toBe(0.5);
      expect(fx.render(-2, out)).toBe(0);
      expect(fx.render(2, out)).toBe(1);
      expect(fx.render(Number.NaN, out)).toBe(0);
      expect(fx.render(0.5, out, { direction: "u", aspect: 2 })).toBe(0.5);
      expect(fx.update({ progress: 0.25 }, out)).toBe(0.25);
      expect(fx.update({ progress: 3 }, out)).toBe(1);
      expect(fx.update({ progress: -1 })).toBe(0);
      expect(fx.update({ progress: 0.75, direction: "l", aspect: 1 }, out)).toBe(0.75);

      fx.dispose();
      expect(() => fx.dispose()).not.toThrow(); // idempotent
      expect(() => fx.render(0.5, out)).toThrow(/VGPU-DRAW-DISPOSED|disposed/);
      expect(() => fx.update({ progress: 0.5 }, out)).toThrow(/disposed/);
    }
  });

  test("createEffect rejects unknown kinds and accepts sampler/shader overrides", () => {
    expect(() => createEffect(gpu, "cube" as EffectKind, { from, to })).toThrow(RangeError);

    const sampler = createLinearSampler(gpu);
    const fx = createEffect(gpu, "vortex", {
      from,
      to,
      sampler,
      shader: prepareEffectShader("vortex"),
      label: "custom-vortex",
    });
    expect(fx.render(0.5, out)).toBe(0.5);
    fx.dispose();
  });

  test("renderEffectFrame is one-shot and returns clamped progress", () => {
    for (const kind of EFFECT_KINDS) {
      expect(renderEffectFrame(gpu, { kind, progress: 0.5, from, to, out })).toBe(0.5);
      expect(renderEffectFrame(gpu, { kind, progress: -1, from, to, out })).toBe(0);
      expect(renderEffectFrame(gpu, { kind, progress: 5, from, to, out })).toBe(1);
      expect(
        renderEffectFrame(gpu, { kind, progress: 0.5, direction: "d", from, to, out }),
      ).toBe(0.5);
    }
  });
});
