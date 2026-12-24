import { describe, expect, test } from "bun:test";
import { applyEasing, evaluateAnimationFormula } from "../src/animation/easing.ts";
import {
  sampleSlideAt,
  sampleTimelineDuration,
  type SampleSlideOptions,
} from "../src/animation/sample.ts";
import type { AnimationTrack, SlideTimeline } from "../src/animation/types.ts";
import type {
  Paint,
  SceneGroupNode,
  SceneNode,
  SceneShapeNode,
  SceneTransform,
  SlideScene,
} from "../src/scene/types.ts";

let seq = 0;

function trk(
  nodeId: string,
  overrides: Partial<AnimationTrack> & { kind: AnimationTrack["kind"] },
): AnimationTrack {
  seq += 1;
  return {
    id: "t" + seq,
    nodeId,
    trigger: "auto",
    stepIndex: -1,
    startMs: 0,
    durationMs: 1000,
    ...overrides,
  } as AnimationTrack;
}

function tf(partial: Partial<SceneTransform> = {}): SceneTransform {
  return {
    x: 100,
    y: 50,
    width: 200,
    height: 100,
    rotation: 0,
    flipH: false,
    flipV: false,
    ...partial,
  };
}

const BLACK = { r: 0, g: 0, b: 0, a: 1 };

function makeShape(id: string, overrides: Partial<SceneShapeNode> = {}): SceneShapeNode {
  return {
    id,
    name: id,
    kind: "shape",
    geometry: "rect",
    transform: tf(),
    opacity: 1,
    fill: { type: "solid", color: { ...BLACK } },
    ...overrides,
  };
}

function makeGroup(
  id: string,
  children: SceneNode[],
  overrides: Partial<SceneGroupNode> = {},
): SceneGroupNode {
  return {
    id,
    name: id,
    kind: "group",
    transform: tf({ x: 300, y: 200, width: 400, height: 300 }),
    opacity: 1,
    children,
    ...overrides,
  };
}

function makeScene(nodes: SceneNode[], timeline?: SlideTimeline): SlideScene {
  const scene: SlideScene = {
    index: 1,
    width: 960,
    height: 540,
    pixelsPerEmu: 1 / 9525,
    background: { fill: { type: "solid", color: { r: 255, g: 255, b: 255, a: 1 } } },
    nodes,
    warnings: [],
  };
  if (timeline) scene.timeline = timeline;
  return scene;
}

function makeTimeline(tracks: AnimationTrack[], durationMs = 0): SlideTimeline {
  return {
    slideIndex: 1,
    hasAnimations: tracks.length > 0,
    durationMs,
    tracks,
    steps: [],
    warnings: [],
  };
}

function findNode(nodes: readonly SceneNode[], id: string): SceneNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.kind === "group") {
      const found = findNode(node.children, id);
      if (found) return found;
    }
  }
  return undefined;
}

function shapeOf(scene: SlideScene, id: string): SceneShapeNode {
  const found = findNode(scene.nodes, id);
  if (!found) throw new Error("missing node " + id);
  return found as SceneShapeNode;
}

function close(actual: number, expected: number, digits = 6): void {
  expect(actual).toBeCloseTo(expected, digits);
}

function closeColor(actual: { r: number; g: number; b: number; a: number }, expected: [number, number, number, number]): void {
  close(actual.r, expected[0]);
  close(actual.g, expected[1]);
  close(actual.b, expected[2]);
  close(actual.a, expected[3]);
}

function solidColor(scene: SlideScene, id: string): { r: number; g: number; b: number; a: number } {
  const shape = shapeOf(scene, id);
  const fill = shape.fill;
  if (!fill || fill.type !== "solid") throw new Error("not solid");
  return fill.color;
}

function sample(
  scene: SlideScene,
  timeMs: number,
  options?: SampleSlideOptions,
): SlideScene {
  return sampleSlideAt(scene, timeMs, options);
}

// ---------------------------------------------------------------------------
// Easing + formulas
// ---------------------------------------------------------------------------

describe("easing and formulas", () => {
  test("applyEasing endpoints, linear, accel/decel shapes and clamping", () => {
    expect(applyEasing(0)).toBe(0);
    expect(applyEasing(1)).toBe(1);
    expect(applyEasing(0.5)).toBe(0.5);
    expect(applyEasing(0.25)).toBe(0.25);
    expect(applyEasing(0.5, 1)).toBeCloseTo(0.25, 10);
    expect(applyEasing(0.5, 0, 1)).toBeCloseTo(0.75, 10);
    expect(applyEasing(0.25, 0, 1)).toBeCloseTo(0.4375, 10);
    expect(applyEasing(0.25, 0.5, 0.5)).toBeCloseTo(0.125, 10);
    expect(applyEasing(0.5, 0.5, 0.5)).toBeCloseTo(0.5, 10);
    expect(applyEasing(0.75, 0.5, 0.5)).toBeCloseTo(0.875, 10);
    // accel+decel > 1 is normalized proportionally.
    expect(applyEasing(0.5, 0.8, 0.8)).toBeCloseTo(0.5, 10);
    expect(applyEasing(1, 0.8, 0.8)).toBeCloseTo(1, 10);
    // Non-finite/invalid inputs fall back to sane bounds.
    expect(applyEasing(-1, 0.2, 0.2)).toBe(0);
    expect(applyEasing(2, 0.2, 0.2)).toBe(1);
    expect(applyEasing(0.5, Number.NaN, Number.NaN)).toBe(0.5);
    // Monotonic across a mixed curve.
    let prev = -1;
    for (let i = 0; i <= 20; i++) {
      const v = applyEasing(i / 20, 0.3, 0.2);
      expect(v).toBeGreaterThanOrEqual(prev);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
      prev = v;
    }
  });

  test("safe formula evaluator supports trivial arithmetic and rejects JS", () => {
    expect(evaluateAnimationFormula("#ppt_x", { x: 3, y: 4, t: 0.5 })).toBe(3);
    expect(evaluateAnimationFormula("#ppt_y", { x: 3, y: 4, t: 0.5 })).toBe(4);
    expect(evaluateAnimationFormula("1-#ppt_x", { x: 0.25, y: 0, t: 0 })).toBeCloseTo(0.75, 10);
    expect(evaluateAnimationFormula("#ppt_x * 2 + 1", { x: 2, y: 0 })).toBe(5);
    expect(evaluateAnimationFormula("(1 + 2) * 3", { x: 0, y: 0 })).toBe(9);
    expect(evaluateAnimationFormula("-x + 1", { x: 0.5, y: 0 })).toBeCloseTo(0.5, 10);
    expect(evaluateAnimationFormula("progress", { x: 0, y: 0, t: 0.4 })).toBe(0.4);
    expect(evaluateAnimationFormula("1 / 0", { x: 0, y: 0 })).toBeUndefined();
    expect(evaluateAnimationFormula("unknown + 1", { x: 0, y: 0 })).toBeUndefined();
    expect(evaluateAnimationFormula("", { x: 0, y: 0 })).toBeUndefined();
    expect(evaluateAnimationFormula("globalThis", { x: 0, y: 0 })).toBeUndefined();
    expect(evaluateAnimationFormula("((1)", { x: 0, y: 0 })).toBeUndefined();
    expect(evaluateAnimationFormula("1;alert(1)", { x: 0, y: 0 })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Unchanged clone / immutability
// ---------------------------------------------------------------------------

describe("sampling contract", () => {
  test("no timeline returns an unchanged deep clone", () => {
    const scene = makeScene([makeShape("s1")]);
    const out = sample(scene, 500);
    expect(out).not.toBe(scene);
    expect(out).toEqual(scene);
    expect(out.nodes).not.toBe(scene.nodes);
    expect(out.nodes[0]).not.toBe(scene.nodes[0]);
    expect(out.warnings).toEqual([]);
    out.nodes.pop();
    expect(scene.nodes.length).toBe(1);
  });

  test("empty timeline or invalid timeMs returns an unchanged deep clone without warnings", () => {
    const shape = makeShape("s1", { opacity: 0 });
    const timed = makeScene(
      [shape],
      makeTimeline([trk("s1", { kind: "appear", startMs: 100, durationMs: 100 })]),
    );
    const snapshot = JSON.stringify(timed);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const out = sample(timed, bad);
      expect(out).not.toBe(timed);
      expect(out).toEqual(timed);
      expect(out.warnings).toEqual([]);
    }
    expect(JSON.stringify(timed)).toBe(snapshot);

    const empty = makeScene([makeShape("s1")], makeTimeline([]));
    const outEmpty = sample(empty, 100);
    expect(outEmpty).toEqual(empty);
    expect(outEmpty).not.toBe(empty);
    expect(outEmpty.nodes[0]).not.toBe(empty.nodes[0]);
  });

  test("is immutable and deterministic", () => {
    const shape = makeShape("s1", {
      fill: { type: "solid", color: { r: 10, g: 20, b: 30, a: 1 } },
      stroke: { paint: { type: "solid", color: { r: 255, g: 0, b: 0, a: 1 } }, width: 2 },
    });
    const scene = makeScene(
      [shape],
      makeTimeline([
        trk("s1", { kind: "fade", startMs: 0, durationMs: 1000 }),
        trk("s1", { kind: "motion", startMs: 0, durationMs: 1000, motionPath: [{ timeMs: 0, dx: 0, dy: 0 }, { timeMs: 1000, dx: 0.2, dy: 0.1 }] }),
        trk("s1", { kind: "scale", startMs: 0, durationMs: 1000, from: 1, to: 1.5 }),
        trk("s1", { kind: "rotate", startMs: 0, durationMs: 1000, from: 0, to: 90 }),
        trk("s1", { kind: "color", startMs: 0, durationMs: 1000, from: [0, 0, 0], to: [200, 100, 50] }),
        trk("s1", { kind: "color", attrName: "strokecolor", startMs: 0, durationMs: 1000, from: "#000000", to: "#ffffff" }),
      ]),
    );
    const snapshot = JSON.stringify(scene);
    const a = sample(scene, 500);
    const b = sample(scene, 500);
    expect(JSON.stringify(scene)).toBe(snapshot);
    expect(a).toEqual(b);
    expect(a).not.toBe(scene);
    expect(a.nodes[0]).not.toBe(scene.nodes[0]);
    const aNode = shapeOf(a, "s1");
    const srcNode = shapeOf(scene, "s1");
    expect(aNode.fill).not.toBe(srcNode.fill);
    expect(aNode.stroke?.paint).not.toBe(srcNode.stroke?.paint);
    expect(aNode.fill).toEqual({ type: "solid", color: { r: 100, g: 50, b: 25, a: 1 } });
    expect(aNode.opacity).toBeCloseTo(0.5, 10);
    expect(aNode.transform.rotation).toBeCloseTo(45, 10);
    // Input still untouched.
    expect(shapeOf(scene, "s1")).toEqual(shape);
  });
});

// ---------------------------------------------------------------------------
// Visibility: appear / disappear / set
// ---------------------------------------------------------------------------

describe("visibility tracks", () => {
  test("appear with base opacity 0 becomes visible from start and holds", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 0 })],
      makeTimeline([trk("s1", { kind: "appear", startMs: 100, durationMs: 100 })]),
    );
    expect(shapeOf(sample(scene, 0), "s1").opacity).toBe(0);
    expect(shapeOf(sample(scene, 99), "s1").opacity).toBe(0);
    expect(shapeOf(sample(scene, 100), "s1").opacity).toBe(1);
    expect(shapeOf(sample(scene, 150), "s1").opacity).toBe(1);
    expect(shapeOf(sample(scene, 5000), "s1").opacity).toBe(1);
  });

  test("appear with fill remove reverts to base after end; before start is always base", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 0 })],
      makeTimeline([trk("s1", { kind: "appear", startMs: 100, durationMs: 100, fill: "remove" })]),
    );
    expect(shapeOf(sample(scene, 50), "s1").opacity).toBe(0);
    expect(shapeOf(sample(scene, 150), "s1").opacity).toBe(1);
    expect(shapeOf(sample(scene, 200), "s1").opacity).toBe(0);
    expect(shapeOf(sample(scene, 400), "s1").opacity).toBe(0);
  });

  test("appear restores base opacity when visible; zero-duration appear is instant", () => {
    const base = makeShape("s1", { opacity: 0.4 });
    const scene = makeScene(
      [makeShape("s2", { opacity: 0 }), base],
      makeTimeline([
        trk("s2", { kind: "appear", startMs: 200, durationMs: 0 }),
        trk("s1", { kind: "appear", startMs: 0, durationMs: 0 }),
      ]),
    );
    expect(shapeOf(sample(scene, 199), "s2").opacity).toBe(0);
    expect(shapeOf(sample(scene, 200), "s2").opacity).toBe(1);
    expect(shapeOf(sample(scene, 5000), "s2").opacity).toBe(1);
    expect(shapeOf(sample(scene, 0), "s1").opacity).toBeCloseTo(0.4, 10);

    const instantRemove = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "disappear", startMs: 100, durationMs: 0, fill: "remove" })]),
    );
    expect(shapeOf(sample(instantRemove, 150), "s1").opacity).toBe(1);
  });

  test("disappear hides at start, holds or reverts with fill", () => {
    const hold = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "disappear", startMs: 100, durationMs: 200 })]),
    );
    expect(shapeOf(sample(hold, 0), "s1").opacity).toBe(1);
    expect(shapeOf(sample(hold, 100), "s1").opacity).toBe(0);
    expect(shapeOf(sample(hold, 250), "s1").opacity).toBe(0);
    expect(shapeOf(sample(hold, 5000), "s1").opacity).toBe(0);

    const remove = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "disappear", startMs: 100, durationMs: 200, fill: "remove" })]),
    );
    expect(shapeOf(sample(remove, 150), "s1").opacity).toBe(0);
    expect(shapeOf(sample(remove, 300), "s1").opacity).toBe(1);
  });

  test("set style.visibility drives opacity and honors fill freeze/remove", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "set", attrName: "style.visibility", to: "hidden", startMs: 100, durationMs: 500 })]),
    );
    expect(shapeOf(sample(scene, 50), "s1").opacity).toBe(1);
    expect(shapeOf(sample(scene, 100), "s1").opacity).toBe(0);
    expect(shapeOf(sample(scene, 350), "s1").opacity).toBe(0);
    expect(shapeOf(sample(scene, 700), "s1").opacity).toBe(0);

    const remove = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "set", attrName: "style.visibility", to: "hidden", startMs: 100, durationMs: 500, fill: "remove" })]),
    );
    expect(shapeOf(sample(remove, 200), "s1").opacity).toBe(0);
    expect(shapeOf(sample(remove, 700), "s1").opacity).toBe(1);

    const freeze = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "set", attrName: "style.visibility", to: "hidden", startMs: 0, durationMs: 100, fill: "freeze" })]),
    );
    expect(shapeOf(sample(freeze, 500), "s1").opacity).toBe(0);

    const show = makeScene(
      [makeShape("s1", { opacity: 0.4 })],
      makeTimeline([trk("s1", { kind: "set", attrName: "style.visibility", to: true, startMs: 0, durationMs: 100 })]),
    );
    expect(shapeOf(sample(show, 0), "s1").opacity).toBeCloseTo(0.4, 10);
  });

  test("set supports percentages, colors and keyframe steps", () => {
    const scene = makeScene(
      [makeShape("s1"), makeShape("s2")],
      makeTimeline([
        trk("s1", { kind: "set", attrName: "style.opacity", to: "50%", startMs: 0, durationMs: 100 }),
        trk("s2", { kind: "set", attrName: "fillcolor", to: "#ff0000", startMs: 0, durationMs: 100 }),
      ]),
    );
    const out = sample(scene, 10);
    expect(shapeOf(out, "s1").opacity).toBeCloseTo(0.5, 10);
    closeColor(solidColor(out, "s2"), [255, 0, 0, 1]);

    const stepwise = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "set",
          attrName: "fillcolor",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: 0, value: "#000000" },
            { timeMs: 500, value: "#ff0000" },
          ],
        }),
      ]),
    );
    closeColor(solidColor(sample(stepwise, 250), "s1"), [0, 0, 0, 1]);
    closeColor(solidColor(sample(stepwise, 500), "s1"), [255, 0, 0, 1]);
    closeColor(solidColor(sample(stepwise, 900), "s1"), [255, 0, 0, 1]);
  });
});

// ---------------------------------------------------------------------------
// Fade / slide / wipe
// ---------------------------------------------------------------------------

describe("fade, slide and wipe", () => {
  test("fade enter ramps opacity from 0 to base and holds", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 100, durationMs: 1000 })]),
    );
    expect(shapeOf(sample(scene, 0), "s1").opacity).toBe(1);
    expect(shapeOf(sample(scene, 99), "s1").opacity).toBe(1);
    expect(shapeOf(sample(scene, 100), "s1").opacity).toBe(0);
    expect(shapeOf(sample(scene, 600), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(scene, 1100), "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sample(scene, 9000), "s1").opacity).toBeCloseTo(1, 10);
  });

  test("fade enter respects base opacity and fade exit fades to 0", () => {
    const enter = makeScene(
      [makeShape("s1", { opacity: 0.8 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000 })]),
    );
    expect(shapeOf(sample(enter, 0), "s1").opacity).toBe(0);
    expect(shapeOf(sample(enter, 500), "s1").opacity).toBeCloseTo(0.4, 10);
    expect(shapeOf(sample(enter, 1000), "s1").opacity).toBeCloseTo(0.8, 10);

    const exit = makeScene(
      [makeShape("s1", { opacity: 0.8 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 100, durationMs: 1000, targetVisible: false })]),
    );
    expect(shapeOf(sample(exit, 0), "s1").opacity).toBeCloseTo(0.8, 10);
    expect(shapeOf(sample(exit, 100), "s1").opacity).toBeCloseTo(0.8, 10);
    expect(shapeOf(sample(exit, 600), "s1").opacity).toBeCloseTo(0.4, 10);
    expect(shapeOf(sample(exit, 1100), "s1").opacity).toBeCloseTo(0, 10);
    expect(shapeOf(sample(exit, 5000), "s1").opacity).toBe(0);

    const exitRemove = makeScene(
      [makeShape("s1", { opacity: 0.8 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 100, durationMs: 1000, targetVisible: false, fill: "remove" })]),
    );
    expect(shapeOf(sample(exitRemove, 600), "s1").opacity).toBeCloseTo(0.4, 10);
    expect(shapeOf(sample(exitRemove, 1200), "s1").opacity).toBeCloseTo(0.8, 10);
  });

  test("slide enter translates from direction offset plus fades in", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "slide", effect: "slide(fromRight)", startMs: 0, durationMs: 1000 })]),
    );
    const t0 = shapeOf(sample(scene, 0), "s1");
    expect(t0.transform.x).toBeCloseTo(340, 6);
    expect(t0.transform.y).toBeCloseTo(50, 6);
    expect(t0.opacity).toBe(0);
    const mid = shapeOf(sample(scene, 500), "s1");
    expect(mid.transform.x).toBeCloseTo(220, 6);
    expect(mid.transform.y).toBeCloseTo(50, 6);
    expect(mid.opacity).toBeCloseTo(0.5, 10);
    const end = shapeOf(sample(scene, 1000), "s1");
    expect(end.transform.x).toBeCloseTo(100, 6);
    expect(end.transform.y).toBeCloseTo(50, 6);
    expect(end.opacity).toBeCloseTo(1, 10);
    const held = shapeOf(sample(scene, 5000), "s1");
    expect(held.transform.x).toBeCloseTo(100, 6);
    expect(held.opacity).toBeCloseTo(1, 10);
  });

  test("slide direction via direction field, effect string and diagonal", () => {
    const top = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "slide", direction: "fromTop", startMs: 0, durationMs: 1000 })]),
    );
    expect(shapeOf(sample(top, 0), "s1").transform.y).toBeCloseTo(-85, 6);
    expect(shapeOf(sample(top, 500), "s1").transform.y).toBeCloseTo(-17.5, 6);
    expect(shapeOf(sample(top, 500), "s1").transform.x).toBeCloseTo(100, 6);
    expect(shapeOf(sample(top, 1000), "s1").transform.y).toBeCloseTo(50, 6);

    const diagonal = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "slide", effect: "slide(fromTopLeft)", startMs: 0, durationMs: 1000 })]),
    );
    const mid = shapeOf(sample(diagonal, 500), "s1");
    expect(mid.transform.x).toBeCloseTo(-20, 6);
    expect(mid.transform.y).toBeCloseTo(-17.5, 6);
    expect(mid.opacity).toBeCloseTo(0.5, 10);
  });

  test("slide exit moves toward direction and fades out", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "slide", direction: "left", targetVisible: false, startMs: 0, durationMs: 1000 })]),
    );
    const t0 = shapeOf(sample(scene, 0), "s1");
    expect(t0.transform.x).toBeCloseTo(100, 6);
    expect(t0.opacity).toBeCloseTo(1, 10);
    const mid = shapeOf(sample(scene, 500), "s1");
    expect(mid.transform.x).toBeCloseTo(-20, 6);
    expect(mid.opacity).toBeCloseTo(0.5, 10);
    const end = shapeOf(sample(scene, 1000), "s1");
    expect(end.transform.x).toBeCloseTo(-140, 6);
    expect(end.opacity).toBeCloseTo(0, 10);
  });

  test("wipe with direction is approximated as edge-anchored scale + fade", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "wipe", effect: "wipe(up)", startMs: 0, durationMs: 1000 })]),
    );
    const t0 = shapeOf(sample(scene, 0), "s1");
    expect(t0.transform.x).toBeCloseTo(100, 6);
    expect(t0.transform.y).toBeCloseTo(150, 6);
    expect(t0.transform.width).toBeCloseTo(200, 6);
    expect(t0.transform.height).toBeCloseTo(0, 6);
    expect(t0.opacity).toBe(0);
    const mid = shapeOf(sample(scene, 500), "s1");
    expect(mid.transform.height).toBeCloseTo(50, 6);
    expect(mid.transform.y).toBeCloseTo(100, 6);
    expect(mid.opacity).toBeCloseTo(0.5, 10);
    const end = shapeOf(sample(scene, 1000), "s1");
    expect(end.transform.height).toBeCloseTo(100, 6);
    expect(end.transform.y).toBeCloseTo(50, 6);
    expect(end.opacity).toBeCloseTo(1, 10);
    expect(sample(scene, 500).warnings).toContain(
      "sampler: wipe approximated as an edge-anchored scale + fade",
    );
  });

  test("wipe exit, direction semantics and fade fallback", () => {
    const exit = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "wipe", effect: "wipe(up)", targetVisible: false, startMs: 0, durationMs: 1000 })]),
    );
    const exitMid = shapeOf(sample(exit, 500), "s1");
    expect(exitMid.transform.height).toBeCloseTo(50, 6);
    expect(exitMid.transform.y).toBeCloseTo(100, 6);
    expect(exitMid.opacity).toBeCloseTo(0.5, 10);
    const exitEnd = shapeOf(sample(exit, 1000), "s1");
    expect(exitEnd.transform.height).toBeCloseTo(0, 6);
    expect(exitEnd.transform.y).toBeCloseTo(150, 6);
    expect(exitEnd.opacity).toBe(0);

    const fromLeft = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "wipe", direction: "fromLeft", startMs: 0, durationMs: 1000 })]),
    );
    const fl = shapeOf(sample(fromLeft, 500), "s1");
    expect(fl.transform.x).toBeCloseTo(100, 6);
    expect(fl.transform.width).toBeCloseTo(100, 6);
    expect(fl.transform.height).toBeCloseTo(100, 6);
    expect(fl.opacity).toBeCloseTo(0.5, 10);

    const rawLeft = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "wipe", effect: "wipe(left)", startMs: 0, durationMs: 1000 })]),
    );
    const rl = shapeOf(sample(rawLeft, 500), "s1");
    expect(rl.transform.x).toBeCloseTo(200, 6);
    expect(rl.transform.width).toBeCloseTo(100, 6);
    expect(rl.transform.height).toBeCloseTo(100, 6);

    const noDir = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "wipe", startMs: 0, durationMs: 1000 })]),
    );
    const nd = shapeOf(sample(noDir, 500), "s1");
    expect(nd.transform.x).toBeCloseTo(100, 6);
    expect(nd.transform.y).toBeCloseTo(50, 6);
    expect(nd.transform.width).toBeCloseTo(200, 6);
    expect(nd.transform.height).toBeCloseTo(100, 6);
    expect(nd.opacity).toBeCloseTo(0.5, 10);
    expect(sample(noDir, 500).warnings).toContain(
      "sampler: wipe without a recognized direction approximated as fade",
    );
  });

  test("wheel and other unsupported filters fall back to fade with a warning", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "fade", effect: "wheel(4)", startMs: 0, durationMs: 1000 })]),
    );
    const mid = shapeOf(sample(scene, 500), "s1");
    expect(mid.opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(scene, 1000), "s1").opacity).toBeCloseTo(1, 10);
    const out = sample(scene, 500);
    expect(out.warnings).toContain('sampler: effect "wheel" approximated as fade');
  });
});

// ---------------------------------------------------------------------------
// Motion, scale, rotate, color
// ---------------------------------------------------------------------------

describe("motion, scale, rotate, color", () => {
  const motionPath = [
    { timeMs: 0, dx: 0, dy: 0 },
    { timeMs: 500, dx: 0.25, dy: 0.1 },
    { timeMs: 1000, dx: 0.5, dy: 0 },
  ];

  test("motion path interpolates slide-fraction offsets and holds", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "motion", startMs: 0, durationMs: 1000, motionPath })]),
    );
    const t250 = shapeOf(sample(scene, 250), "s1");
    expect(t250.transform.x).toBeCloseTo(220, 6);
    expect(t250.transform.y).toBeCloseTo(77, 6);
    const t750 = shapeOf(sample(scene, 750), "s1");
    expect(t750.transform.x).toBeCloseTo(460, 6);
    expect(t750.transform.y).toBeCloseTo(77, 6);
    const held = shapeOf(sample(scene, 1500), "s1");
    expect(held.transform.x).toBeCloseTo(580, 6);
    expect(held.transform.y).toBeCloseTo(50, 6);
    const t1000 = shapeOf(sample(scene, 1000), "s1");
    expect(t1000.transform.x).toBeCloseTo(580, 6);
  });

  test("motion path fill remove reverts to base after end", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "motion", startMs: 0, durationMs: 1000, motionPath, fill: "remove" })]),
    );
    expect(shapeOf(sample(scene, 250), "s1").transform.x).toBeCloseTo(220, 6);
    expect(shapeOf(sample(scene, 1000), "s1").transform.x).toBeCloseTo(100, 6);
    expect(shapeOf(sample(scene, 1500), "s1").transform.x).toBeCloseTo(100, 6);
    expect(shapeOf(sample(scene, 1500), "s1").transform.y).toBeCloseTo(50, 6);
  });

  test("motion path supports trivial formulas and falls back on unsupported ones", () => {
    const formulaScene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "motion",
          startMs: 0,
          durationMs: 1000,
          motionPath: [
            { timeMs: 0, dx: 0.25, dy: 0, formula: "1-#ppt_x" },
            { timeMs: 1000, dx: 0.5, dy: 0 },
          ],
        }),
      ]),
    );
    const out = sample(formulaScene, 500);
    expect(shapeOf(out, "s1").transform.x).toBeCloseTo(700, 6); // (0.75+0.5)/2*960 + 100
    expect(out.warnings).toEqual([]);

    const badScene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "motion",
          startMs: 0,
          durationMs: 1000,
          motionPath: [
            { timeMs: 0, dx: 0.25, dy: 0, formula: "bogus(#ppt_x)" },
            { timeMs: 1000, dx: 0.5, dy: 0 },
          ],
        }),
      ]),
    );
    const badOut = sample(badScene, 0);
    expect(shapeOf(badOut, "s1").transform.x).toBeCloseTo(340, 6);
    expect(badOut.warnings).toContain(
      'sampler: unsupported formula "bogus(#ppt_x)" - using linear fallback',
    );
  });

  test("motion missing path warns and leaves the node unchanged", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "motion", startMs: 0, durationMs: 1000 })]),
    );
    const out = sample(scene, 500);
    expect(shapeOf(out, "s1").transform).toEqual(tf());
    expect(out.warnings.some((w) => w.includes("has no motion path"))).toBe(true);
  });

  test("scale expands around the center using from/to, only-to and percentages", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "scale", startMs: 0, durationMs: 1000, from: 1, to: 2 })]),
    );
    const mid = shapeOf(sample(scene, 500), "s1");
    expect(mid.transform.width).toBeCloseTo(300, 6);
    expect(mid.transform.height).toBeCloseTo(150, 6);
    expect(mid.transform.x).toBeCloseTo(50, 6);
    expect(mid.transform.y).toBeCloseTo(25, 6);
    expect(mid.transform.x + mid.transform.width / 2).toBeCloseTo(200, 6);
    expect(mid.transform.y + mid.transform.height / 2).toBeCloseTo(100, 6);
    const end = shapeOf(sample(scene, 1000), "s1");
    expect(end.transform.width).toBeCloseTo(400, 6);
    expect(end.transform.height).toBeCloseTo(200, 6);
    expect(end.transform.x).toBeCloseTo(0, 6);
    expect(end.transform.y).toBeCloseTo(0, 6);

    const onlyTo = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "scale", startMs: 0, durationMs: 1000, to: 2 })]),
    );
    expect(shapeOf(sample(onlyTo, 500), "s1").transform.width).toBeCloseTo(300, 6);

    const nonUniform = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "scale", startMs: 0, durationMs: 1000, from: { x: 1, y: 1 }, to: { x: 2, y: 0.5 } })]),
    );
    const nu = shapeOf(sample(nonUniform, 500), "s1");
    expect(nu.transform.width).toBeCloseTo(300, 6);
    expect(nu.transform.height).toBeCloseTo(75, 6);
    expect(nu.transform.x).toBeCloseTo(50, 6);
    expect(nu.transform.y).toBeCloseTo(62.5, 6);

    const percent = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "scale", startMs: 0, durationMs: 1000, to: "200%" })]),
    );
    expect(shapeOf(sample(percent, 500), "s1").transform.width).toBeCloseTo(300, 6);

    const arrayValue = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "scale", startMs: 0, durationMs: 1000, from: [2, 0.5], to: [2, 0.5] })]),
    );
    const av = shapeOf(sample(arrayValue, 100), "s1");
    expect(av.transform.width).toBeCloseTo(400, 6);
    expect(av.transform.height).toBeCloseTo(50, 6);
    expect(av.transform.x).toBeCloseTo(0, 6);
    expect(av.transform.y).toBeCloseTo(75, 6);
  });

  test("rotate adds degrees to the base rotation", () => {
    const scene = makeScene(
      [makeShape("s1", { transform: tf({ rotation: 15 }) })],
      makeTimeline([trk("s1", { kind: "rotate", startMs: 0, durationMs: 1000, from: 0, to: 180 })]),
    );
    expect(shapeOf(sample(scene, 0), "s1").transform.rotation).toBeCloseTo(15, 10);
    expect(shapeOf(sample(scene, 500), "s1").transform.rotation).toBeCloseTo(105, 10);
    expect(shapeOf(sample(scene, 1000), "s1").transform.rotation).toBeCloseTo(195, 10);
    expect(shapeOf(sample(scene, 5000), "s1").transform.rotation).toBeCloseTo(195, 10);

    const deg = makeScene(
      [makeShape("s1", { transform: tf({ rotation: 15 }) })],
      makeTimeline([trk("s1", { kind: "rotate", startMs: 0, durationMs: 1000, to: "90deg" })]),
    );
    expect(shapeOf(sample(deg, 500), "s1").transform.rotation).toBeCloseTo(60, 10);
    expect(shapeOf(sample(deg, 1000), "s1").transform.rotation).toBeCloseTo(105, 10);
  });

  test("color interpolates solid fill in sRGB, supports alpha, hex, only-to and stroke", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "color", startMs: 0, durationMs: 1000, from: [0, 0, 0], to: [200, 100, 50] })]),
    );
    closeColor(solidColor(sample(scene, 500), "s1"), [100, 50, 25, 1]);
    closeColor(solidColor(sample(scene, 1000), "s1"), [200, 100, 50, 1]);
    closeColor(solidColor(sample(scene, 5000), "s1"), [200, 100, 50, 1]);

    const alpha = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "color", startMs: 0, durationMs: 1000, from: [0, 0, 0, 0], to: [255, 255, 255, 1] })]),
    );
    closeColor(solidColor(sample(alpha, 500), "s1"), [127.5, 127.5, 127.5, 0.5]);

    const hex = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "color", startMs: 0, durationMs: 1000, from: "#000000", to: "#ffffff" })]),
    );
    closeColor(solidColor(sample(hex, 250), "s1"), [63.75, 63.75, 63.75, 1]);

    const onlyTo = makeScene(
      [makeShape("s1", { fill: { type: "solid", color: { r: 100, g: 100, b: 100, a: 1 } } })],
      makeTimeline([trk("s1", { kind: "color", startMs: 0, durationMs: 1000, to: "#ffffff" })]),
    );
    closeColor(solidColor(sample(onlyTo, 500), "s1"), [177.5, 177.5, 177.5, 1]);

    const strokeShape = makeShape("s1", {
      stroke: { paint: { type: "solid", color: { r: 255, g: 0, b: 0, a: 1 } }, width: 2 },
    });
    const strokeScene = makeScene(
      [strokeShape],
      makeTimeline([trk("s1", { kind: "color", attrName: "strokecolor", startMs: 0, durationMs: 1000, from: "#000000", to: "#ffffff" })]),
    );
    const strokeOut = sample(strokeScene, 500);
    const strokePaint = shapeOf(strokeOut, "s1").stroke?.paint;
    expect(strokePaint?.type).toBe("solid");
    if (strokePaint?.type === "solid") closeColor(strokePaint.color, [127.5, 127.5, 127.5, 1]);
    closeColor(solidColor(strokeOut, "s1"), [0, 0, 0, 1]); // fill untouched
    expect(strokeScene.warnings).toEqual([]);
    expect(shapeOf(strokeScene, "s1").stroke?.paint).toEqual({ type: "solid", color: { r: 255, g: 0, b: 0, a: 1 } });
  });

  test("color warns and ignores non-solid paints, missing strokes and unsupported color attrs", () => {
    const gradient: Paint = {
      type: "linearGradient",
      angle: 0,
      stops: [
        { position: 0, color: { r: 255, g: 0, b: 0, a: 1 } },
        { position: 1, color: { r: 0, g: 0, b: 255, a: 1 } },
      ],
    };
    const scene = makeScene(
      [
        makeShape("grad", { fill: gradient }),
        makeShape("nostroke"),
        makeShape("s1"),
      ],
      makeTimeline([
        trk("grad", { kind: "color", startMs: 0, durationMs: 1000, from: [0, 0, 0], to: [255, 255, 255] }),
        trk("nostroke", { kind: "color", attrName: "stroke", startMs: 0, durationMs: 1000, from: [0, 0, 0], to: [255, 255, 255] }),
        trk("s1", { kind: "color", attrName: "textcolor", startMs: 0, durationMs: 1000, from: [0, 0, 0], to: [255, 255, 255] }),
      ]),
    );
    const out = sample(scene, 500);
    expect(shapeOf(out, "grad").fill).toEqual(gradient);
    expect(shapeOf(out, "nostroke").stroke).toBeUndefined();
    closeColor(solidColor(out, "s1"), [0, 0, 0, 1]);
    expect(out.warnings).toContain('sampler: node "grad" has no solid fill paint to animate - ignored');
    expect(out.warnings).toContain('sampler: node "nostroke" has no solid stroke paint to animate - ignored');
    expect(out.warnings).toContain('sampler: unsupported attribute "textcolor" ignored');
  });
});

// ---------------------------------------------------------------------------
// Generic attr tracks + keyframes
// ---------------------------------------------------------------------------

describe("attr tracks and keyframes", () => {
  test("attr opacity, position, width, ppt_x/ppt_w, scale and rotation", () => {
    const mk = (track: AnimationTrack): SlideScene =>
      makeScene([makeShape("s1", { transform: tf({ rotation: 15 }) })], makeTimeline([track]));

    const opacity = mk(trk("s1", { kind: "attr", attrName: "opacity", startMs: 0, durationMs: 1000, from: "20%", to: "80%" }));
    expect(shapeOf(sample(opacity, 500), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(opacity, 1000), "s1").opacity).toBeCloseTo(0.8, 10);

    const opacityOnlyTo = mk(trk("s1", { kind: "attr", attrName: "style.opacity", startMs: 0, durationMs: 1000, to: 0.4 }));
    expect(shapeOf(sample(opacityOnlyTo, 500), "s1").opacity).toBeCloseTo(0.7, 10);

    const xTrack = mk(trk("s1", { kind: "attr", attrName: "x", startMs: 0, durationMs: 1000, from: 100, to: 300 }));
    expect(shapeOf(sample(xTrack, 250), "s1").transform.x).toBeCloseTo(150, 10);
    expect(shapeOf(sample(xTrack, 1000), "s1").transform.x).toBeCloseTo(300, 10);
    expect(shapeOf(sample(xTrack, 2000), "s1").transform.x).toBeCloseTo(300, 10);

    const yTrack = mk(trk("s1", { kind: "attr", attrName: "y", startMs: 0, durationMs: 1000, to: 150 }));
    expect(shapeOf(sample(yTrack, 500), "s1").transform.y).toBeCloseTo(100, 10);

    const widthTrack = mk(trk("s1", { kind: "attr", attrName: "width", startMs: 0, durationMs: 1000, from: 200, to: 400 }));
    const wMid = shapeOf(sample(widthTrack, 500), "s1");
    expect(wMid.transform.width).toBeCloseTo(300, 10);
    expect(wMid.transform.x).toBeCloseTo(100, 10);

    const pptX = mk(trk("s1", { kind: "attr", attrName: "ppt_x", startMs: 0, durationMs: 1000, to: 0.5 }));
    const pxMid = shapeOf(sample(pptX, 500), "s1");
    expect(pxMid.transform.x + pxMid.transform.width / 2).toBeCloseTo(340, 6);
    expect(pxMid.transform.x).toBeCloseTo(240, 6);
    const pxEnd = shapeOf(sample(pptX, 1000), "s1");
    expect(pxEnd.transform.x).toBeCloseTo(380, 6);

    const pptW = mk(trk("s1", { kind: "attr", attrName: "ppt_w", startMs: 0, durationMs: 1000, to: 0.5 }));
    const pwEnd = shapeOf(sample(pptW, 1000), "s1");
    expect(pwEnd.transform.width).toBeCloseTo(480, 6);
    expect(pwEnd.transform.x).toBeCloseTo(-40, 6);
    expect(pwEnd.transform.height).toBeCloseTo(100, 6);

    const scaleTrack = mk(trk("s1", { kind: "attr", attrName: "scale", startMs: 0, durationMs: 1000, from: 1, to: 2 }));
    const sc = shapeOf(sample(scaleTrack, 500), "s1");
    expect(sc.transform.width).toBeCloseTo(300, 6);
    expect(sc.transform.height).toBeCloseTo(150, 6);
    expect(sc.transform.x).toBeCloseTo(50, 6);
    expect(sc.transform.y).toBeCloseTo(25, 6);

    const rotTrack = mk(trk("s1", { kind: "attr", attrName: "rotation", startMs: 0, durationMs: 1000, from: 0, to: 90 }));
    expect(shapeOf(sample(rotTrack, 500), "s1").transform.rotation).toBeCloseTo(60, 10);

    const fillTrack = mk(trk("s1", { kind: "attr", attrName: "fillcolor", startMs: 0, durationMs: 1000, from: [0, 0, 0], to: [255, 0, 0] }));
    closeColor(solidColor(sample(fillTrack, 500), "s1"), [127.5, 0, 0, 1]);

    const invalid = mk(trk("s1", { kind: "attr", attrName: "x", startMs: 0, durationMs: 1000, to: {} }));
    const invOut = sample(invalid, 500);
    expect(shapeOf(invOut, "s1").transform.x).toBe(100);
    expect(invOut.warnings.some((w) => w.includes("invalid value"))).toBe(true);
  });

  test("numeric keyframes interpolate, clamp, sort and honor formulas", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "attr",
          attrName: "opacity",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: 1000, value: 0.5 },
            { timeMs: 0, value: 0 },
            { timeMs: 400, value: 1 },
          ],
        }),
      ]),
    );
    expect(shapeOf(sample(scene, 0), "s1").opacity).toBe(0);
    expect(shapeOf(sample(scene, 200), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(scene, 400), "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sample(scene, 700), "s1").opacity).toBeCloseTo(0.75, 10);
    expect(shapeOf(sample(scene, 1000), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(scene, 3000), "s1").opacity).toBeCloseTo(0.5, 10);

    const clamped = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "attr",
          attrName: "opacity",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: 200, value: 0.2 },
            { timeMs: 800, value: 0.8 },
          ],
        }),
      ]),
    );
    expect(shapeOf(sample(clamped, 100), "s1").opacity).toBeCloseTo(0.2, 10);
    expect(shapeOf(sample(clamped, 900), "s1").opacity).toBeCloseTo(0.8, 10);

    const formulaMult = makeScene(
      [makeShape("s1", { transform: tf({ x: 0 }) })],
      makeTimeline([
        trk("s1", {
          kind: "attr",
          attrName: "x",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: 0, value: 50, formula: "#ppt_x*2" },
            { timeMs: 1000, value: 200 },
          ],
        }),
      ]),
    );
    expect(shapeOf(sample(formulaMult, 0), "s1").transform.x).toBeCloseTo(100, 10);
    expect(shapeOf(sample(formulaMult, 500), "s1").transform.x).toBeCloseTo(150, 10);
    expect(shapeOf(sample(formulaMult, 1000), "s1").transform.x).toBeCloseTo(200, 10);

    const formulaComplement = makeScene(
      [makeShape("s1", { transform: tf({ x: 0 }) })],
      makeTimeline([
        trk("s1", {
          kind: "attr",
          attrName: "x",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: 0, value: 0.2, formula: "1-#ppt_x" },
            { timeMs: 1000, value: 0.6, formula: "#ppt_x" },
          ],
        }),
      ]),
    );
    expect(shapeOf(sample(formulaComplement, 0), "s1").transform.x).toBeCloseTo(0.8, 10);
    expect(shapeOf(sample(formulaComplement, 500), "s1").transform.x).toBeCloseTo(0.7, 10);
    expect(shapeOf(sample(formulaComplement, 1000), "s1").transform.x).toBeCloseTo(0.6, 10);

    const badFormula = makeScene(
      [makeShape("s1", { transform: tf({ x: 0 }) })],
      makeTimeline([
        trk("s1", {
          kind: "attr",
          attrName: "x",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: 0, value: 10, formula: "nope(#ppt_x)" },
            { timeMs: 1000, value: 30 },
          ],
        }),
      ]),
    );
    const badOut = sample(badFormula, 500);
    expect(shapeOf(badOut, "s1").transform.x).toBeCloseTo(20, 10);
    expect(badOut.warnings).toContain('sampler: unsupported formula "nope(#ppt_x)" - using linear fallback');
  });

  test("color and scale keyframes; invalid keyframes are skipped with warnings", () => {
    const colorScene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "color",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: 0, value: "#000000" },
            { timeMs: 1000, value: "#ffffff" },
          ],
        }),
      ]),
    );
    closeColor(solidColor(sample(colorScene, 250), "s1"), [63.75, 63.75, 63.75, 1]);

    const scaleScene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "scale",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: 0, value: 1 },
            { timeMs: 1000, value: "200%" },
          ],
        }),
      ]),
    );
    const sc = shapeOf(sample(scaleScene, 250), "s1");
    expect(sc.transform.width).toBeCloseTo(250, 6);
    expect(sc.transform.height).toBeCloseTo(125, 6);
    expect(sc.transform.x).toBeCloseTo(75, 6);
    expect(sc.transform.y).toBeCloseTo(37.5, 6);

    const messy = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "attr",
          attrName: "opacity",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: Number.NaN, value: 0.9 },
            { timeMs: 0, value: 0 },
            { timeMs: 500, value: "bogus" as unknown as number },
            { timeMs: 1000, value: 1 },
          ],
        }),
      ]),
    );
    const out = sample(messy, 500);
    expect(shapeOf(out, "s1").opacity).toBeCloseTo(0.5, 10);
    expect(out.warnings.some((w) => w.includes("keyframe with an invalid time"))).toBe(true);
    expect(out.warnings.some((w) => w.includes("keyframe value"))).toBe(true);
  });

  test("formulas on color keyframes warn and fall back to linear values", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "color",
          startMs: 0,
          durationMs: 1000,
          keyframes: [
            { timeMs: 0, value: "#000000", formula: "#ppt_x" },
            { timeMs: 1000, value: "#ffffff" },
          ],
        }),
      ]),
    );
    const out = sample(scene, 500);
    closeColor(solidColor(out, "s1"), [127.5, 127.5, 127.5, 1]);
    expect(out.warnings).toContain('sampler: unsupported formula "#ppt_x" - using linear fallback');
  });
});

// ---------------------------------------------------------------------------
// Easing in the sampler
// ---------------------------------------------------------------------------

describe("accel and decel", () => {
  test("accel/decel warp progress for fade and keyframe lookup", () => {
    const mk = (accel?: number, decel?: number): SlideScene =>
      makeScene(
        [makeShape("s1")],
        makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, accel, decel })]),
      );

    const accel = mk(1, 0);
    expect(shapeOf(sample(accel, 0), "s1").opacity).toBe(0);
    expect(shapeOf(sample(accel, 250), "s1").opacity).toBeCloseTo(0.0625, 10);
    expect(shapeOf(sample(accel, 500), "s1").opacity).toBeCloseTo(0.25, 10);
    expect(shapeOf(sample(accel, 1000), "s1").opacity).toBeCloseTo(1, 10);

    const decel = mk(0, 1);
    expect(shapeOf(sample(decel, 250), "s1").opacity).toBeCloseTo(0.4375, 10);
    expect(shapeOf(sample(decel, 500), "s1").opacity).toBeCloseTo(0.75, 10);

    const both = mk(0.5, 0.5);
    expect(shapeOf(sample(both, 250), "s1").opacity).toBeCloseTo(0.125, 10);
    expect(shapeOf(sample(both, 500), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(both, 750), "s1").opacity).toBeCloseTo(0.875, 10);

    // Keyframes are evaluated at the eased (warped) local time.
    const kf = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", {
          kind: "rotate",
          startMs: 0,
          durationMs: 1000,
          accel: 1,
          keyframes: [
            { timeMs: 0, value: 0 },
            { timeMs: 500, value: 100 },
            { timeMs: 1000, value: 200 },
          ],
        }),
      ]),
    );
    // At t=250 progress=0.0625 -> lookupMs=62.5 -> 62.5/500*100 = 12.5
    expect(shapeOf(sample(kf, 250), "s1").transform.rotation).toBeCloseTo(12.5, 6);
    // At t=500 progress=0.25 -> lookupMs=250 -> 50
    expect(shapeOf(sample(kf, 500), "s1").transform.rotation).toBeCloseTo(50, 6);
  });
});

// ---------------------------------------------------------------------------
// Repeats, autoReverse, fill
// ---------------------------------------------------------------------------

describe("repeat, autoReverse, fill and delay", () => {
  test("finite repeatCount loops the track and holds the final state", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, repeatCount: 3 })]),
    );
    expect(shapeOf(sample(scene, 250), "s1").opacity).toBeCloseTo(0.25, 10);
    expect(shapeOf(sample(scene, 1250), "s1").opacity).toBeCloseTo(0.25, 10);
    expect(shapeOf(sample(scene, 1500), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(scene, 2250), "s1").opacity).toBeCloseTo(0.25, 10);
    expect(shapeOf(sample(scene, 3000), "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sample(scene, 5000), "s1").opacity).toBeCloseTo(1, 10);
  });

  test("fractional repeatCount stops mid-iteration and holds; remove reverts", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, repeatCount: 2.5 })]),
    );
    expect(shapeOf(sample(scene, 1250), "s1").opacity).toBeCloseTo(0.25, 10);
    expect(shapeOf(sample(scene, 2300), "s1").opacity).toBeCloseTo(0.3, 10);
    expect(shapeOf(sample(scene, 2500), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(scene, 3000), "s1").opacity).toBeCloseTo(0.5, 10);

    const remove = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, repeatCount: 2.5, fill: "remove" })]),
    );
    expect(shapeOf(sample(remove, 2300), "s1").opacity).toBeCloseTo(0.3, 10);
    expect(shapeOf(sample(remove, 2600), "s1").opacity).toBeCloseTo(1, 10);
  });

  test("repeatDurMs caps the active duration", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, repeatCount: 5, repeatDurMs: 1500 })]),
    );
    expect(shapeOf(sample(scene, 1250), "s1").opacity).toBeCloseTo(0.25, 10);
    expect(shapeOf(sample(scene, 1500), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(scene, 2500), "s1").opacity).toBeCloseTo(0.5, 10);

    const remove = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, repeatCount: 5, repeatDurMs: 1500, fill: "remove" })]),
    );
    expect(shapeOf(sample(remove, 1400), "s1").opacity).toBeCloseTo(0.4, 10);
    expect(shapeOf(sample(remove, 1600), "s1").opacity).toBeCloseTo(1, 10);
  });

  test("autoReverse plays forward then backward per cycle", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, repeatCount: 2, autoReverse: true })]),
    );
    expect(shapeOf(sample(scene, 0), "s1").opacity).toBeCloseTo(0, 10);
    expect(shapeOf(sample(scene, 250), "s1").opacity).toBeCloseTo(0.25, 10);
    expect(shapeOf(sample(scene, 1000), "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sample(scene, 1250), "s1").opacity).toBeCloseTo(0.75, 10);
    expect(shapeOf(sample(scene, 2000), "s1").opacity).toBeCloseTo(0, 10);
    expect(shapeOf(sample(scene, 2250), "s1").opacity).toBeCloseTo(0.25, 10);
    expect(shapeOf(sample(scene, 3000), "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sample(scene, 4000), "s1").opacity).toBeCloseTo(0, 10);
    expect(shapeOf(sample(scene, 4500), "s1").opacity).toBeCloseTo(0, 10);
  });

  test("indefinite repeatCount is capped by maxRepeats (default 8)", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, repeatCount: "indefinite" })]),
    );
    expect(shapeOf(sample(scene, 7500), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(scene, 7999), "s1").opacity).toBeCloseTo(0.999, 3);
    expect(shapeOf(sample(scene, 8000), "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sample(scene, 9000), "s1").opacity).toBeCloseTo(1, 10);

    const capped = sample(scene, 2500, { maxRepeats: 2 });
    expect(shapeOf(capped, "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sample(scene, 1500, { maxRepeats: 2 }), "s1").opacity).toBeCloseTo(0.5, 10);

    const autoScene = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, repeatCount: "indefinite", autoReverse: true })]),
    );
    expect(shapeOf(sample(autoScene, 3000, { maxRepeats: 2 }), "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sample(autoScene, 3500, { maxRepeats: 2 }), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(sample(autoScene, 4000, { maxRepeats: 2 }), "s1").opacity).toBeCloseTo(0, 10);
    expect(shapeOf(sample(autoScene, 4100, { maxRepeats: 2 }), "s1").opacity).toBeCloseTo(0, 10);
  });

  test("fill hold/freeze keep final, remove reverts, unknown fill holds", () => {
    const mk = (fill: string): SlideScene =>
      makeScene(
        [makeShape("s1", { opacity: 1 })],
        makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, targetVisible: false, fill })]),
      );
    expect(shapeOf(sample(mk("hold"), 5000), "s1").opacity).toBeCloseTo(0, 10);
    expect(shapeOf(sample(mk("freeze"), 5000), "s1").opacity).toBeCloseTo(0, 10);
    expect(shapeOf(sample(mk("HOLD"), 5000), "s1").opacity).toBeCloseTo(0, 10);
    expect(shapeOf(sample(mk("something-unknown"), 5000), "s1").opacity).toBeCloseTo(0, 10);
    expect(shapeOf(sample(mk("remove"), 5000), "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sample(mk("remove"), 500), "s1").opacity).toBeCloseTo(0.5, 10);
  });

  test("delayMs is diagnostic because the parser folds it into startMs", () => {
    const scene = makeScene(
      [makeShape("s1", { opacity: 1 })],
      makeTimeline([trk("s1", { kind: "fade", startMs: 500, delayMs: 500, durationMs: 1000 })]),
    );
    expect(shapeOf(sample(scene, 499), "s1").opacity).toBe(1);
    expect(shapeOf(sample(scene, 500), "s1").opacity).toBe(0);
    expect(shapeOf(sample(scene, 1000), "s1").opacity).toBeCloseTo(0.5, 10);
  });
});

// ---------------------------------------------------------------------------
// maxStep
// ---------------------------------------------------------------------------

describe("maxStep filtering", () => {
  function stepScene(): SlideScene {
    const timeline = makeTimeline([
      trk("s1", { kind: "appear", stepIndex: -1, startMs: 0, durationMs: 100 }),
      trk("s2", { kind: "attr", attrName: "opacity", stepIndex: 0, startMs: 0, durationMs: 1000, from: 0, to: 1 }),
      trk("s3", { kind: "rotate", stepIndex: 1, startMs: 0, durationMs: 1000, from: 0, to: 180 }),
      trk("s4", { kind: "color", stepIndex: 2, startMs: 0, durationMs: 1000, from: [0, 0, 0], to: [200, 0, 0] }),
    ]);
    return makeScene(
      [
        makeShape("s1", { opacity: 0 }),
        makeShape("s2", { opacity: 1 }),
        makeShape("s3"),
        makeShape("s4"),
      ],
      timeline,
    );
  }

  test("limits tracks to stepIndex <= maxStep", () => {
    const scene = stepScene();
    const all = sample(scene, 500);
    expect(shapeOf(all, "s1").opacity).toBe(1);
    expect(shapeOf(all, "s2").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(all, "s3").transform.rotation).toBeCloseTo(90, 10);
    closeColor(solidColor(all, "s4"), [100, 0, 0, 1]);

    const auto = sample(scene, 500, { maxStep: -1 });
    expect(shapeOf(auto, "s1").opacity).toBe(1);
    expect(shapeOf(auto, "s2").opacity).toBe(1);
    expect(shapeOf(auto, "s3").transform.rotation).toBe(0);
    closeColor(solidColor(auto, "s4"), [0, 0, 0, 1]);

    const step0 = sample(scene, 500, { maxStep: 0 });
    expect(shapeOf(step0, "s2").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(step0, "s3").transform.rotation).toBe(0);
    closeColor(solidColor(step0, "s4"), [0, 0, 0, 1]);

    const step1 = sample(scene, 500, { maxStep: 1 });
    expect(shapeOf(step1, "s2").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(step1, "s3").transform.rotation).toBeCloseTo(90, 10);
    closeColor(solidColor(step1, "s4"), [0, 0, 0, 1]);

    const step2 = sample(scene, 500, { maxStep: 2 });
    closeColor(solidColor(step2, "s4"), [100, 0, 0, 1]);
  });

  test("excluded tracks do not emit warnings", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", { kind: "boomerang", stepIndex: 2, startMs: 0, durationMs: 100 }),
        trk("s1", { kind: "appear", stepIndex: -1, startMs: 0, durationMs: 100 }),
      ]),
    );
    const out = sample(scene, 50, { maxStep: 0 });
    expect(out.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Nested groups + composition
// ---------------------------------------------------------------------------

describe("nested groups and composition", () => {
  test("targets nodes nested inside groups using local transforms", () => {
    const child = makeShape("child", { transform: tf({ x: 20, y: 10, width: 40, height: 20 }) });
    const grand = makeShape("grand", { transform: tf({ x: 10, y: 5, width: 20, height: 10 }) });
    const inner = makeGroup("g-inner", [grand], { transform: tf({ x: 0, y: 0, width: 100, height: 100 }) });
    const group = makeGroup("g1", [child, inner]);
    const scene = makeScene(
      [group],
      makeTimeline([
        trk("child", {
          kind: "motion",
          startMs: 0,
          durationMs: 1000,
          motionPath: [
            { timeMs: 0, dx: 0, dy: 0 },
            { timeMs: 1000, dx: 0.1, dy: 0.2 },
          ],
        }),
        trk("grand", { kind: "scale", startMs: 0, durationMs: 1000, from: 1, to: 2 }),
        trk("g1", { kind: "fade", startMs: 0, durationMs: 1000 }),
        trk("g-inner", { kind: "rotate", startMs: 0, durationMs: 1000, from: 0, to: 90 }),
      ]),
    );
    const mid = sample(scene, 500);
    const outChild = shapeOf(mid, "child");
    expect(outChild.transform.x).toBeCloseTo(20 + 0.05 * 960, 6);
    expect(outChild.transform.y).toBeCloseTo(10 + 0.1 * 540, 6);
    expect(outChild.transform.width).toBeCloseTo(40, 6);
    expect(outChild.transform.rotation).toBe(0);

    const outGrand = shapeOf(mid, "grand");
    expect(outGrand.transform.width).toBeCloseTo(30, 6);
    expect(outGrand.transform.height).toBeCloseTo(15, 6);
    expect(outGrand.transform.x).toBeCloseTo(5, 6);
    expect(outGrand.transform.y).toBeCloseTo(2.5, 6);

    const outGroup = shapeOf(mid, "g1");
    expect(outGroup.transform).toEqual(tf({ x: 300, y: 200, width: 400, height: 300 }));
    expect(outGroup.opacity).toBeCloseTo(0.5, 10);
    const outInner = findNode(mid.nodes, "g-inner");
    expect(outInner?.opacity).toBe(1);
    expect(outInner?.transform.rotation).toBeCloseTo(45, 10);
    // Input nodes untouched.
    expect(shapeOf(scene, "child").transform).toEqual(tf({ x: 20, y: 10, width: 40, height: 20 }));
    expect(shapeOf(scene, "grand").transform).toEqual(tf({ x: 10, y: 5, width: 20, height: 10 }));
  });

  test("same-node tracks compose; later-starting tracks override earlier ones", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", { kind: "attr", attrName: "x", startMs: 0, durationMs: 1000, from: 100, to: 300 }),
        trk("s1", { kind: "attr", attrName: "x", startMs: 500, durationMs: 1000, from: 0, to: 100 }),
      ]),
    );
    expect(shapeOf(sample(scene, 250), "s1").transform.x).toBeCloseTo(150, 10);
    expect(shapeOf(sample(scene, 750), "s1").transform.x).toBeCloseTo(25, 10);
    expect(shapeOf(sample(scene, 1600), "s1").transform.x).toBeCloseTo(100, 10);

    const removeOverride = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", { kind: "attr", attrName: "x", startMs: 0, durationMs: 1000, from: 100, to: 300 }),
        trk("s1", { kind: "attr", attrName: "x", startMs: 500, durationMs: 500, from: 0, to: 100, fill: "remove" }),
      ]),
    );
    expect(shapeOf(sample(removeOverride, 750), "s1").transform.x).toBeCloseTo(50, 10);
    expect(shapeOf(sample(removeOverride, 1200), "s1").transform.x).toBeCloseTo(300, 10);

    const combined = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", { kind: "fade", startMs: 0, durationMs: 1000 }),
        trk("s1", { kind: "rotate", startMs: 0, durationMs: 1000, from: 0, to: 180 }),
      ]),
    );
    const c = shapeOf(sample(combined, 500), "s1");
    expect(c.opacity).toBeCloseTo(0.5, 10);
    expect(c.transform.rotation).toBeCloseTo(90, 10);

    // Array order is irrelevant when start times differ: chronological order wins.
    const unsorted = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", { kind: "attr", attrName: "x", startMs: 500, durationMs: 1000, from: 900, to: 1000 }),
        trk("s1", { kind: "attr", attrName: "x", startMs: 0, durationMs: 1000, from: 100, to: 0 }),
      ]),
    );
    expect(shapeOf(sample(unsorted, 750), "s1").transform.x).toBeCloseTo(925, 10);
  });
});

// ---------------------------------------------------------------------------
// Text builds, warnings, robustness, helpers
// ---------------------------------------------------------------------------

describe("text builds, warnings and tolerance", () => {
  test("textBuild is applied to the whole node with one warning and text untouched", () => {
    const text = {
      paragraphs: [
        {
          runs: [
            {
              text: "Hello",
              fontSize: 24,
              fontFamily: "Arial",
              bold: false,
              italic: false,
              underline: false,
              strike: false,
              color: { r: 0, g: 0, b: 0, a: 1 },
            },
          ],
          align: "left" as const,
          level: 0,
          marginLeft: 0,
          indent: 0,
          spaceBefore: 0,
          spaceAfter: 0,
        },
      ],
      insets: { left: 4, top: 2, right: 4, bottom: 2 },
      anchor: "top" as const,
      wrap: true,
    };
    const shape = makeShape("s1", { text });
    const scene = makeScene(
      [shape],
      makeTimeline([
        trk("s1", { kind: "fade", startMs: 0, durationMs: 1000, textBuild: { kind: "p", groupId: "g1" } }),
        trk("s1", { kind: "rotate", startMs: 0, durationMs: 1000, from: 0, to: 90, textBuild: { kind: "word" } }),
      ]),
    );
    const out = sample(scene, 500);
    const node = shapeOf(out, "s1");
    expect(node.opacity).toBeCloseTo(0.5, 10);
    expect(node.transform.rotation).toBeCloseTo(45, 10);
    expect(node.text).toEqual(text);
    expect(node.text).not.toBe(shape.text);
    const buildWarnings = out.warnings.filter((w) => w === "sampler: text build approximated as whole shape");
    expect(buildWarnings.length).toBe(1);
  });

  test("unknown kinds/attrs/missing nodes warn once, dedupe and never throw", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", { kind: "command", command: "ppaction://whatever", startMs: 0, durationMs: 100 }),
        trk("s1", { kind: "media", startMs: 0, durationMs: 100 }),
        trk("s1", { kind: "boomerang", startMs: 0, durationMs: 100 }),
        trk("s1", { kind: "boomerang", startMs: 50, durationMs: 100 }),
        trk("s1", { kind: "attr", attrName: "spin", to: 1, startMs: 0, durationMs: 100 }),
        trk("s1", { kind: "attr", attrName: "spin", to: 2, startMs: 0, durationMs: 100 }),
        trk("s1", { kind: "set", to: "x", startMs: 0, durationMs: 100 }),
        trk("s1", { kind: "attr", to: 1, startMs: 0, durationMs: 100 }),
        trk("ghost", { kind: "fade", startMs: 0, durationMs: 100 }),
        trk("ghost", { kind: "fade", startMs: 0, durationMs: 100 }),
        { ...trk("s1", { kind: "fade", startMs: 0, durationMs: 100 }), nodeId: "" },
      ]),
    );
    const out = sample(scene, 50);
    expect(shapeOf(out, "s1")).toEqual(makeShape("s1"));
    expect(out.warnings).toContain('sampler: unsupported animation kind "boomerang" ignored');
    expect(out.warnings).toContain('sampler: unsupported attribute "spin" ignored');
    expect(out.warnings).toContain("sampler: set track has no attrName - ignored");
    expect(out.warnings).toContain("sampler: attr track has no attrName - ignored");
    expect(out.warnings).toContain('sampler: animation track target node "ghost" not found - ignored');
    expect(out.warnings).toContain("sampler: animation track has no target node id - ignored");
    expect(out.warnings.filter((w) => w.includes("boomerang")).length).toBe(1);
    expect(out.warnings.filter((w) => w.includes('node "ghost"')).length).toBe(1);
    expect(out.warnings.every((w) => w.startsWith("sampler:"))).toBe(true);
    expect(out.warnings.some((w) => w.includes("command") || w.includes("media"))).toBe(false);
    // Deterministic: sampling twice produces the same warning list.
    expect(sample(scene, 50).warnings).toEqual(out.warnings);
  });

  test("includeWarnings false suppresses sampler warnings but still applies state", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", { kind: "boomerang", startMs: 0, durationMs: 100 }),
        trk("s1", { kind: "fade", startMs: 0, durationMs: 1000 }),
      ]),
    );
    const out = sample(scene, 500, { includeWarnings: false });
    expect(shapeOf(out, "s1").opacity).toBeCloseTo(0.5, 10);
    expect(out.warnings).toEqual([]);
  });

  test("existing warnings are preserved and sampler warnings are appended/deduped", () => {
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "boomerang", startMs: 0, durationMs: 100 })]),
    );
    scene.warnings = ["existing warning", 'sampler: unsupported animation kind "boomerang" ignored'];
    const out = sample(scene, 10);
    expect(out.warnings[0]).toBe("existing warning");
    expect(out.warnings.filter((w) => w.includes("boomerang")).length).toBe(1);
    // Input warnings untouched.
    expect(scene.warnings).toEqual([
      "existing warning",
      'sampler: unsupported animation kind "boomerang" ignored',
    ]);
  });

  test("malformed tracks and values are tolerated without throwing", () => {
    const badTracks = [
      {
        id: "bad1",
        nodeId: "s1",
        kind: "fade",
        trigger: "auto",
        stepIndex: -1,
        startMs: Number.NaN,
        durationMs: Number.NaN,
        accel: "x",
        decel: 5,
        repeatCount: Number.NaN,
        repeatDurMs: -5,
      },
      {
        id: "bad2",
        nodeId: "s1",
        kind: "motion",
        trigger: "auto",
        stepIndex: -1,
        startMs: 0,
        durationMs: 500,
        motionPath: [null, { timeMs: "bad" }, { timeMs: 0, dx: "a", dy: 0 }],
      },
      {
        id: "bad3",
        nodeId: "s1",
        kind: "color",
        trigger: "auto",
        stepIndex: -1,
        startMs: 0,
        durationMs: 500,
        from: "not-a-color",
        to: [1, 2],
      },
      {
        id: "bad4",
        nodeId: "s1",
        kind: "scale",
        trigger: "auto",
        stepIndex: -1,
        startMs: 0,
        durationMs: 500,
        from: "abc",
        to: { x: "?" },
      },
      {
        id: "bad5",
        nodeId: "s1",
        kind: "attr",
        attrName: "opacity",
        trigger: "auto",
        stepIndex: -1,
        startMs: 0,
        durationMs: 500,
        keyframes: "nope",
        to: {},
      },
      {
        id: "bad6",
        nodeId: "s1",
        kind: "fade",
        trigger: "auto",
        stepIndex: -1,
        startMs: 0,
        durationMs: 500,
        keyframes: [null, 42, { timeMs: Number.NaN, value: 1 }],
      },
      {
        id: "bad7",
        nodeId: "s1",
        kind: "rotate",
        trigger: "auto",
        stepIndex: -1,
        startMs: 0,
        durationMs: 500,
        from: {},
        to: "???",
      },
      {
        id: "bad8",
        nodeId: "s1",
        kind: "attr",
        attrName: "x",
        trigger: "auto",
        stepIndex: -1,
        startMs: 0,
        durationMs: 500,
        to: Number.NaN,
      },
    ] as unknown as AnimationTrack[];
    const scene = makeScene([makeShape("s1")], makeTimeline(badTracks));
    for (const time of [-100, 0, 250, 500, 1000, 1e9]) {
      const out = sampleSlideAt(scene, time);
      const node = shapeOf(out, "s1");
      expect(Number.isFinite(node.transform.x)).toBe(true);
      expect(Number.isFinite(node.transform.y)).toBe(true);
      expect(Number.isFinite(node.transform.width)).toBe(true);
      expect(Number.isFinite(node.transform.height)).toBe(true);
      expect(Number.isFinite(node.transform.rotation)).toBe(true);
      expect(Number.isFinite(node.opacity)).toBe(true);
      expect(node.opacity).toBeGreaterThanOrEqual(0);
      expect(node.opacity).toBeLessThanOrEqual(1);
      expect(out.warnings.every((w) => w.startsWith("sampler:"))).toBe(true);
      expect(() => JSON.stringify(out)).not.toThrow();
    }
  });

  test("sampled scenes are JSON-serializable with finite numbers", () => {
    const shape = makeShape("s1", { opacity: 1 });
    const scene = makeScene(
      [shape],
      makeTimeline([
        trk("s1", { kind: "fade", startMs: 100, durationMs: 500, repeatCount: 2, autoReverse: true, accel: 0.2, decel: 0.3 }),
        trk("s1", { kind: "motion", startMs: 0, durationMs: 1000, motionPath: [{ timeMs: 0, dx: 0, dy: 0 }, { timeMs: 1000, dx: 0.2, dy: 0.1 }] }),
        trk("s1", { kind: "scale", startMs: 0, durationMs: 1000, from: 1, to: 1.5 }),
        trk("s1", { kind: "rotate", startMs: 0, durationMs: 1000, to: "360deg" }),
        trk("s1", { kind: "color", startMs: 0, durationMs: 1000, from: "#102030", to: "rgba(255, 128, 64, 0.5)" }),
        trk("s1", { kind: "set", attrName: "style.visibility", to: "visible", startMs: 0, durationMs: 100 }),
      ]),
    );
    for (const time of [0, 250, 750, 1500, 4000]) {
      const out = sample(scene, time);
      const roundTrip = JSON.parse(JSON.stringify(out)) as SlideScene;
      expect(roundTrip).toEqual(out);
    }
  });

  test("sampleTimelineDuration accounts for repeats, autoReverse, repeatDur, cap and maxStep", () => {
    const noTimeline = makeScene([makeShape("s1")]);
    expect(sampleTimelineDuration(noTimeline)).toBe(0);

    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline([
        trk("s1", { kind: "fade", stepIndex: -1, startMs: 100, durationMs: 500, repeatCount: 3 }), // end 1600
        trk("s1", { kind: "fade", stepIndex: 0, startMs: 0, durationMs: 1000, repeatCount: 2, autoReverse: true }), // end 4000
        trk("s1", { kind: "fade", stepIndex: -1, startMs: 0, durationMs: 100, repeatCount: "indefinite" }), // end 800 (or 200)
        trk("s1", { kind: "fade", stepIndex: -1, startMs: 1000, durationMs: 1000, repeatCount: 5, repeatDurMs: 200 }), // end 1200
      ]),
    );
    expect(sampleTimelineDuration(scene)).toBe(4000);
    expect(sampleTimelineDuration(scene, { maxStep: -1 })).toBe(1600);
    expect(sampleTimelineDuration(scene, { maxStep: -1, maxRepeats: 2 })).toBe(1600);
    expect(sampleTimelineDuration(scene, { maxStep: 0, maxRepeats: 2 })).toBe(4000);

    const withMeta = makeScene(
      [makeShape("s1")],
      makeTimeline([trk("s1", { kind: "fade", startMs: 0, durationMs: 100 })], 5000),
    );
    expect(sampleTimelineDuration(withMeta)).toBe(5000);
  });
});
