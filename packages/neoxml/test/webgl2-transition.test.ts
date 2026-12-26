import { describe, expect, test } from "bun:test";
import {
  CHECKER_GAP,
  CHECKER_MAX_DELAY,
  CHECKER_ROWS,
  WEBGL2_EFFECT_TIERS,
  WEBGL2_TRANSITION_CAPABILITIES,
  WEBGL2_TRANSITION_KINDS,
  checkerGrid,
  checkerTileAxis,
  checkerTileDelay,
  checkerTilePhase,
  clampProgress,
  createWebGL2TransitionRenderer,
  directionVector,
  easeInOut,
  getWebGL2EffectTier,
  normalizeDirection,
  resolveWebGL2Effect,
} from "../src/transition/webgl2.ts";
import {
  FLAT_FRAGMENT_SHADER,
  FLAT_VERTEX_SHADER,
  MESH_FRAGMENT_SHADER,
  MESH_VERTEX_SHADER,
  WEBGL2_TRANSITION_SHADERS,
} from "../src/transition/webgl2-shaders.ts";

function isVersion300(source: string): boolean {
  return source.startsWith("#version 300 es\n");
}

function bracesBalanced(source: string): boolean {
  let depth = 0;
  for (const ch of source) {
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

describe("WebGL2 transition capabilities", () => {
  test("default capabilities declare tier 3 and all implemented kinds", () => {
    expect(WEBGL2_TRANSITION_CAPABILITIES.maxTier).toBe(3);
    expect(WEBGL2_TRANSITION_CAPABILITIES.fallback).toBe(true);
    expect(WEBGL2_TRANSITION_CAPABILITIES.kinds).toEqual([
      "fade",
      "push",
      "wipe",
      "cube",
      "flip",
      "doors",
      "window",
      "gallery",
      "rotate",
      "orbit",
      "checker",
      "ripple",
      "vortex",
    ]);
    expect(WEBGL2_TRANSITION_CAPABILITIES.kinds).toEqual([
      ...WEBGL2_TRANSITION_KINDS,
    ]);
  });

  test("morph is not listed as a texture shader", () => {
    expect(WEBGL2_TRANSITION_CAPABILITIES.kinds).not.toContain("morph");
    expect(WEBGL2_TRANSITION_KINDS).not.toContain("morph" as never);
  });

  test("every kind has a tier and lookup reports it", () => {
    for (const kind of WEBGL2_TRANSITION_KINDS) {
      const tier = getWebGL2EffectTier(kind);
      expect(tier).toBe(WEBGL2_EFFECT_TIERS[kind]);
      expect([0, 2, 3]).toContain(tier as number);
    }
    expect(getWebGL2EffectTier("fade")).toBe(0);
    expect(getWebGL2EffectTier("push")).toBe(0);
    expect(getWebGL2EffectTier("wipe")).toBe(0);
    expect(getWebGL2EffectTier("cube")).toBe(2);
    expect(getWebGL2EffectTier("checker")).toBe(2);
    expect(getWebGL2EffectTier("ripple")).toBe(3);
    expect(getWebGL2EffectTier("vortex")).toBe(3);
    expect(getWebGL2EffectTier("morph")).toBeUndefined();
    expect(getWebGL2EffectTier("nope")).toBeUndefined();
  });

  test("capabilities object is frozen", () => {
    expect(Object.isFrozen(WEBGL2_TRANSITION_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(WEBGL2_TRANSITION_CAPABILITIES.kinds)).toBe(true);
  });
});

describe("resolveWebGL2Effect", () => {
  test("all implemented kinds resolve exactly with default capabilities", () => {
    for (const kind of WEBGL2_TRANSITION_KINDS) {
      const r = resolveWebGL2Effect(kind);
      expect(r).toEqual({ kind, exact: true });
    }
  });

  test("kind matching is case/whitespace tolerant", () => {
    expect(resolveWebGL2Effect("  Cube ")).toEqual({ kind: "cube", exact: true });
    expect(resolveWebGL2Effect("RIPPLE")).toEqual({ kind: "ripple", exact: true });
  });

  test("morph falls back to fade with a vector-level warning", () => {
    const r = resolveWebGL2Effect("morph");
    expect(r.kind).toBe("fade");
    expect(r.exact).toBe(false);
    expect(r.warning).toContain("morph");
    expect(r.warning).toContain("vector");
    expect(r.warning).toContain("fade");
  });

  test("unknown or missing kinds fall back to fade with warning", () => {
    for (const bad of ["dissolve", "p159:bogus", "", "   ", undefined, null]) {
      const r = resolveWebGL2Effect(bad);
      expect(r.kind).toBe("fade");
      expect(r.exact).toBe(false);
      expect(typeof r.warning).toBe("string");
      expect(r.warning!.length).toBeGreaterThan(0);
    }
    const unknown = resolveWebGL2Effect("dissolve");
    expect(unknown.warning).toContain("dissolve");
    expect(unknown.warning).toContain("fade");
  });

  test("capabilities.kinds acts as an allow-list", () => {
    const excluded = resolveWebGL2Effect("cube", {
      maxTier: 3,
      kinds: ["fade", "wipe"],
      fallback: true,
    });
    expect(excluded.kind).toBe("fade");
    expect(excluded.exact).toBe(false);
    expect(excluded.warning).toContain("cube");
    expect(excluded.warning).toContain("capabilities.kinds");

    const included = resolveWebGL2Effect("wipe", {
      maxTier: 3,
      kinds: ["fade", "wipe"],
      fallback: true,
    });
    expect(included).toEqual({ kind: "wipe", exact: true });

    const upper = resolveWebGL2Effect("cube", {
      maxTier: 3,
      kinds: ["CUBE"],
    });
    expect(upper).toEqual({ kind: "cube", exact: true });
  });

  test("maxTier gates higher-tier effects", () => {
    const tier0 = resolveWebGL2Effect("cube", { maxTier: 0, fallback: true });
    expect(tier0.kind).toBe("fade");
    expect(tier0.exact).toBe(false);
    expect(tier0.warning).toContain("tier");

    const tier1 = { maxTier: 1 as const, fallback: true };
    expect(resolveWebGL2Effect("fade", tier1)).toEqual({ kind: "fade", exact: true });
    expect(resolveWebGL2Effect("push", tier1)).toEqual({ kind: "push", exact: true });
    expect(resolveWebGL2Effect("wipe", tier1)).toEqual({ kind: "wipe", exact: true });
    expect(resolveWebGL2Effect("cube", tier1).exact).toBe(false);

    const tier2 = { maxTier: 2 as const, fallback: true };
    expect(resolveWebGL2Effect("cube", tier2)).toEqual({ kind: "cube", exact: true });
    expect(resolveWebGL2Effect("checker", tier1).kind).toBe("fade");
    expect(resolveWebGL2Effect("checker", tier1).exact).toBe(false);
    expect(resolveWebGL2Effect("checker", tier1).warning).toContain("tier 2");
    expect(resolveWebGL2Effect("checker", tier2)).toEqual({
      kind: "checker",
      exact: true,
    });
    expect(resolveWebGL2Effect("ripple", tier2)).toEqual({
      kind: "fade",
      exact: false,
      warning: expect.stringContaining("tier 3"),
    });
    expect(resolveWebGL2Effect("vortex", tier2).exact).toBe(false);

    const tier3 = { maxTier: 3 as const, fallback: true };
    expect(resolveWebGL2Effect("ripple", tier3)).toEqual({ kind: "ripple", exact: true });
    expect(resolveWebGL2Effect("vortex", tier3)).toEqual({ kind: "vortex", exact: true });
  });

  test("fallback still renders fade when capabilities.fallback is false", () => {
    const r = resolveWebGL2Effect("cube", { maxTier: 1, fallback: false });
    expect(r.kind).toBe("fade");
    expect(r.exact).toBe(false);
    expect(r.warning).toBeTruthy();
  });

  test("allow-list check happens before tier check", () => {
    const r = resolveWebGL2Effect("ripple", { maxTier: 2, kinds: ["fade"] });
    expect(r.kind).toBe("fade");
    expect(r.warning).toContain("capabilities.kinds");
  });
});

describe("progress and easing helpers", () => {
  test("clampProgress handles range and non-finite values", () => {
    expect(clampProgress(-2)).toBe(0);
    expect(clampProgress(0)).toBe(0);
    expect(clampProgress(0.25)).toBe(0.25);
    expect(clampProgress(1)).toBe(1);
    expect(clampProgress(5)).toBe(1);
    expect(clampProgress(NaN)).toBe(0);
    expect(clampProgress(Infinity)).toBe(0);
    expect(clampProgress(-Infinity)).toBe(0);
    expect(clampProgress("0.5" as unknown as number)).toBe(0);
  });

  test("easeInOut is deterministic, monotonic and pins endpoints", () => {
    expect(easeInOut(0)).toBe(0);
    expect(easeInOut(1)).toBe(1);
    expect(easeInOut(0.5)).toBe(0.5);
    expect(easeInOut(0.5)).toBe(easeInOut(0.5));
    expect(easeInOut(NaN)).toBe(0);
    expect(easeInOut(-1)).toBe(0);
    expect(easeInOut(3)).toBe(1);
    let prev = -1;
    for (let i = 0; i <= 20; i++) {
      const v = easeInOut(i / 20);
      expect(v).toBeGreaterThanOrEqual(prev);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
      prev = v;
    }
    for (const t of [0.1, 0.25, 0.4]) {
      expect(easeInOut(t) + easeInOut(1 - t)).toBeCloseTo(1, 12);
    }
  });
});

describe("direction helpers", () => {
  test("normalizeDirection maps OOXML and friendly spellings", () => {
    expect(normalizeDirection("l")).toBe("l");
    expect(normalizeDirection("left")).toBe("l");
    expect(normalizeDirection("L")).toBe("l");
    expect(normalizeDirection("r")).toBe("r");
    expect(normalizeDirection("right")).toBe("r");
    expect(normalizeDirection("u")).toBe("u");
    expect(normalizeDirection("up")).toBe("u");
    expect(normalizeDirection("d")).toBe("d");
    expect(normalizeDirection("down")).toBe("d");
    expect(normalizeDirection(" lu ")).toBe("l");
    expect(normalizeDirection("rd")).toBe("r");
    expect(normalizeDirection("west")).toBe("l");
    expect(normalizeDirection("north")).toBe("u");
  });

  test("normalizeDirection defaults to l", () => {
    expect(normalizeDirection(undefined)).toBe("l");
    expect(normalizeDirection(null)).toBe("l");
    expect(normalizeDirection("")).toBe("l");
    expect(normalizeDirection("sideways")).toBe("l");
  });

  test("directionVector returns uv-space motion vectors", () => {
    expect(directionVector("l")).toEqual([-1, 0]);
    expect(directionVector("r")).toEqual([1, 0]);
    expect(directionVector("u")).toEqual([0, 1]);
    expect(directionVector("d")).toEqual([0, -1]);
    expect(directionVector(undefined)).toEqual([-1, 0]);
  });
});

describe("checker tile-flip scheduling", () => {
  test("grid dimensions track aspect ratio (4:3 -> 6x4, 16:9 -> 8x4)", () => {
    expect(checkerGrid(4 / 3)).toEqual({ cols: 6, rows: CHECKER_ROWS });
    expect(checkerGrid(16 / 9)).toEqual({ cols: 8, rows: CHECKER_ROWS });
    expect(checkerGrid(1)).toEqual({ cols: 4, rows: 4 });
    expect(checkerGrid(NaN)).toEqual({ cols: 4, rows: 4 });
    expect(checkerGrid(-2)).toEqual({ cols: 4, rows: 4 });
  });

  test("tile delays are deterministic, within range and direction-sensitive", () => {
    const cols = 8;
    const rows = 4;
    const l = directionVector("l");
    const r = directionVector("r");
    const u = directionVector("u");
    const d = directionVector("d");
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const dl = checkerTileDelay(col, row, cols, rows, l);
        expect(dl).toBe(checkerTileDelay(col, row, cols, rows, l));
        expect(dl).toBeGreaterThanOrEqual(0);
        expect(dl).toBeLessThanOrEqual(CHECKER_MAX_DELAY);
        // Reversing the direction mirrors the start time.
        const dr = checkerTileDelay(cols - 1 - col, row, cols, rows, r);
        expect(dr).toBeCloseTo(dl, 12);
      }
    }
    // "l" sweeps left -> right, "r" right -> left.
    expect(checkerTileDelay(0, 0, cols, rows, l)).toBeLessThan(
      checkerTileDelay(cols - 1, 0, cols, rows, l),
    );
    expect(checkerTileDelay(cols - 1, 0, cols, rows, r)).toBeLessThan(
      checkerTileDelay(0, 0, cols, rows, r),
    );
    // "u" sweeps bottom -> top, "d" top -> bottom (row 0 is the bottom row).
    expect(checkerTileDelay(0, 0, cols, rows, u)).toBeLessThan(
      checkerTileDelay(0, rows - 1, cols, rows, u),
    );
    expect(checkerTileDelay(0, rows - 1, cols, rows, d)).toBeLessThan(
      checkerTileDelay(0, 0, cols, rows, d),
    );
    // Checkerboard stagger: adjacent rows in a column do not start together.
    const a = checkerTileDelay(2, 0, cols, rows, l);
    const b = checkerTileDelay(2, 2, cols, rows, l);
    expect(Math.abs(a - b)).toBeGreaterThan(0);
  });

  test("tile phases pin endpoints, are monotonic and finish by p=1", () => {
    const cols = 6;
    const rows = 4;
    const dir = directionVector("l");
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const delay = checkerTileDelay(col, row, cols, rows, dir);
        expect(checkerTilePhase(0, delay)).toBe(0);
        expect(checkerTilePhase(1, delay)).toBe(1);
        expect(checkerTilePhase(2, delay)).toBe(1);
        expect(checkerTilePhase(-1, delay)).toBe(0);
        let prev = -1;
        for (let i = 0; i <= 20; i++) {
          const phase = checkerTilePhase(i / 20, delay);
          expect(phase).toBeGreaterThanOrEqual(prev);
          expect(phase).toBeGreaterThanOrEqual(0);
          expect(phase).toBeLessThanOrEqual(1);
          prev = phase;
        }
      }
    }
  });

  test("midpoint staggers tiles between from and to", () => {
    const cols = 8;
    const rows = 4;
    const dir = directionVector("l");
    let early = 0;
    let late = 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const delay = checkerTileDelay(col, row, cols, rows, dir);
        const phase = checkerTilePhase(0.5, delay);
        if (phase < 0.5) early += 1;
        else if (phase > 0.5) late += 1;
      }
    }
    expect(early).toBeGreaterThan(0);
    expect(late).toBeGreaterThan(0);
    expect(early + late).toBeGreaterThan(cols * rows * 0.5);
  });

  test("tile flip axes alternate by checkerboard parity", () => {
    expect(checkerTileAxis(0, 0)).toBe("y");
    expect(checkerTileAxis(1, 0)).toBe("x");
    expect(checkerTileAxis(0, 1)).toBe("x");
    expect(checkerTileAxis(1, 1)).toBe("y");
    expect(checkerTileAxis(2, 1)).toBe("x");
  });

  test("checker gap stays a sane fraction of the cell", () => {
    expect(CHECKER_GAP).toBeGreaterThan(0);
    expect(CHECKER_GAP).toBeLessThan(0.2);
  });
});

describe("shader sources", () => {
  const all = [FLAT_VERTEX_SHADER, FLAT_FRAGMENT_SHADER, MESH_VERTEX_SHADER, MESH_FRAGMENT_SHADER];

  test("all shaders are GLSL ES 3.00 with balanced braces", () => {
    for (const src of all) {
      expect(isVersion300(src)).toBe(true);
      expect(bracesBalanced(src)).toBe(true);
      expect(src).toContain("void main()");
    }
    expect(WEBGL2_TRANSITION_SHADERS.flatVertex).toBe(FLAT_VERTEX_SHADER);
    expect(WEBGL2_TRANSITION_SHADERS.meshFragment).toBe(MESH_FRAGMENT_SHADER);
  });

  test("flat shader declares required uniforms and five effect branches", () => {
    expect(FLAT_FRAGMENT_SHADER).toContain("uniform sampler2D uFrom;");
    expect(FLAT_FRAGMENT_SHADER).toContain("uniform sampler2D uTo;");
    expect(FLAT_FRAGMENT_SHADER).toContain("uniform float uProgress;");
    expect(FLAT_FRAGMENT_SHADER).toContain("uniform int uEffect;");
    expect(FLAT_FRAGMENT_SHADER).toContain("uniform vec2 uDir;");
    expect(FLAT_FRAGMENT_SHADER).toContain("uniform float uAspect;");
    expect(FLAT_FRAGMENT_SHADER).toContain("out vec4 outColor;");
    expect(FLAT_FRAGMENT_SHADER).toContain("uEffect == 0");
    expect(FLAT_FRAGMENT_SHADER).toContain("uEffect == 1");
    expect(FLAT_FRAGMENT_SHADER).toContain("uEffect == 2");
    expect(FLAT_FRAGMENT_SHADER).toContain("uEffect == 3");
    expect(FLAT_FRAGMENT_SHADER).toContain("uEffect == 4");
    expect(FLAT_FRAGMENT_SHADER).toContain("smoothstep");
  });

  test("flat vertex shader exposes aPosition and vUv", () => {
    expect(FLAT_VERTEX_SHADER).toContain("in vec2 aPosition;");
    expect(FLAT_VERTEX_SHADER).toContain("out vec2 vUv;");
    expect(FLAT_VERTEX_SHADER).toContain("layout(location = 0)");
  });

  test("mesh shaders declare attributes, matrices and face materials", () => {
    expect(MESH_VERTEX_SHADER).toContain("layout(location = 0) in vec3 aPosition;");
    expect(MESH_VERTEX_SHADER).toContain("layout(location = 1) in vec2 aUv;");
    expect(MESH_VERTEX_SHADER).toContain("layout(location = 2) in float aFace;");
    expect(MESH_VERTEX_SHADER).toContain("layout(location = 3) in vec3 aNormal;");
    expect(MESH_VERTEX_SHADER).toContain("uniform mat4 uProj;");
    expect(MESH_VERTEX_SHADER).toContain("uniform mat4 uView;");
    expect(MESH_FRAGMENT_SHADER).toContain("uniform sampler2D uFrom;");
    expect(MESH_FRAGMENT_SHADER).toContain("uniform sampler2D uTo;");
    expect(MESH_FRAGMENT_SHADER).toContain("vFace < 0.5");
    expect(MESH_FRAGMENT_SHADER).toContain("vFace < 1.5");
    expect(MESH_FRAGMENT_SHADER).toContain("out vec4 outColor;");
  });
});

describe("createWebGL2TransitionRenderer without WebGL2", () => {
  test("throws a descriptive error when canvas lacks getContext", () => {
    const fake = {} as unknown as HTMLCanvasElement;
    expect(() => createWebGL2TransitionRenderer(fake)).toThrow(/getContext/);
  });

  test("throws a descriptive error when WebGL2 context is unavailable", () => {
    let requested: string | undefined;
    const fake = {
      width: 320,
      height: 180,
      getContext(id: string) {
        requested = id;
        return null;
      },
    } as unknown as HTMLCanvasElement;
    expect(() => createWebGL2TransitionRenderer(fake)).toThrow(/WebGL2/);
    expect(requested).toBe("webgl2");
    expect(() => createWebGL2TransitionRenderer(fake)).toThrow(/Canvas2D|fall back/);
  });

  test("throws when getContext itself throws", () => {
    const fake = {
      width: 10,
      height: 10,
      getContext() {
        throw new Error("boom");
      },
    } as unknown as HTMLCanvasElement;
    expect(() => createWebGL2TransitionRenderer(fake)).toThrow(/boom/);
  });

  test("throws a descriptive error when the returned context is not usable", () => {
    const fake = {
      width: 10,
      height: 10,
      getContext() {
        return { notGL: true };
      },
    } as unknown as HTMLCanvasElement;
    expect(() => createWebGL2TransitionRenderer(fake)).toThrow(/not a usable WebGL2/);
  });

  test("passes sensible default context attributes and options overrides", () => {
    const seen: Array<WebGLContextAttributes | undefined> = [];
    const makeFake = () => ({
      width: 10,
      height: 10,
      getContext(_id: string, attrs?: WebGLContextAttributes) {
        seen.push(attrs);
        return null;
      },
    }) as unknown as HTMLCanvasElement;

    expect(() => createWebGL2TransitionRenderer(makeFake())).toThrow();
    expect(seen[0]).toMatchObject({
      alpha: false,
      depth: true,
      preserveDrawingBuffer: true,
      antialias: true,
    });

    expect(() =>
      createWebGL2TransitionRenderer(makeFake(), {
        alpha: true,
        contextAttributes: { preserveDrawingBuffer: false, antialias: false },
      }),
    ).toThrow();
    expect(seen[1]).toMatchObject({
      alpha: true,
      preserveDrawingBuffer: false,
      antialias: false,
      depth: true,
    });
  });
});