import { describe, expect, test } from "bun:test";
import {
  MORPH_PHASE,
  matchMorphNodes,
  sampleMorphScene,
  type MorphSampleOptions,
} from "../src/transition/morph.ts";
import type {
  LaidOutText,
  Paint,
  RGBA,
  SceneChartNode,
  SceneConnectorNode,
  SceneGroupNode,
  SceneNode,
  ScenePictureNode,
  SceneShapeNode,
  SceneTableNode,
  SceneText,
  SceneTransform,
  SceneTransition,
  SlideScene,
  StrokeStyle,
  TextRun,
} from "../src/scene/types.ts";

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

const BLACK: RGBA = { r: 0, g: 0, b: 0, a: 1 };
const WHITE: RGBA = { r: 255, g: 255, b: 255, a: 1 };
const RED: RGBA = { r: 255, g: 0, b: 0, a: 1 };
const BLUE: RGBA = { r: 0, g: 0, b: 255, a: 1 };

const EASE = {
  p0: 0,
  p25: 0.15625,
  p5: 0.5,
  p75: 0.84375,
  p1: 1,
} as const;

// Matched-node smoothstep at progress 0.125 (for early-phase tests).
const EASE_P125 = 0.125 * 0.125 * (3 - 2 * 0.125);

// Ease-out quadratic fade-in factor at progress 0.5 with fadeInStart = 0.49:
// r = (0.5 - 0.49) / (1 - 0.49) = 1/51 -> 1 - (50/51)^2 = 101/2601.
const ENTER_AT_HALF = 1 - (50 / 51) ** 2;
// Same factor at progress 0.75: r = 26/51 -> 1 - (25/51)^2 = 1976/2601.
const ENTER_AT_75 = 1 - (25 / 51) ** 2;

function transform(overrides: Partial<SceneTransform> = {}): SceneTransform {
  return {
    x: 0,
    y: 0,
    width: 100,
    height: 50,
    rotation: 0,
    flipH: false,
    flipV: false,
    ...overrides,
  };
}

function solid(color: RGBA): Paint {
  return { type: "solid", color };
}

function stroke(
  color: RGBA,
  width: number,
  extra: Partial<StrokeStyle> = {},
): StrokeStyle {
  return { paint: solid(color), width, ...extra };
}

function run(text: string, overrides: Partial<TextRun> = {}): TextRun {
  return {
    text,
    fontSize: 20,
    fontFamily: "Arial",
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    color: BLACK,
    ...overrides,
  };
}

function text(content: string, overrides: Partial<SceneText> = {}): SceneText {
  return {
    paragraphs: [
      {
        runs: [run(content)],
        align: "left",
        level: 0,
        marginLeft: 0,
        indent: 0,
        spaceBefore: 0,
        spaceAfter: 0,
      },
    ],
    insets: { left: 0, top: 0, right: 0, bottom: 0 },
    anchor: "top",
    wrap: true,
    ...overrides,
  };
}

function layoutFor(content: string, style: Partial<TextRun> = {}): LaidOutText {
  return {
    lines: [
      {
        runs: [
          {
            text: content,
            x: 0,
            width: 100,
            baselineY: 16,
            style: run(content, style),
          },
        ],
        x: 0,
        y: 0,
        width: 100,
        height: 24,
        baselineY: 16,
        paragraphIndex: 0,
      },
    ],
    totalHeight: 24,
    contentWidth: 100,
    contentHeight: 24,
    overflow: false,
    fontScale: 1,
  };
}

function shape(
  id: string,
  name: string,
  overrides: Partial<Omit<SceneShapeNode, "kind" | "id" | "name">> = {},
): SceneShapeNode {
  return {
    id,
    name,
    kind: "shape",
    transform: transform(),
    opacity: 1,
    geometry: "rect",
    fill: solid(BLACK),
    ...overrides,
  };
}

function picture(
  id: string,
  name: string,
  overrides: Partial<Omit<ScenePictureNode, "kind" | "id" | "name">> = {},
): ScenePictureNode {
  return {
    id,
    name,
    kind: "picture",
    transform: transform(),
    opacity: 1,
    geometry: "rect",
    image: { part: "ppt/media/image1.png" },
    ...overrides,
  };
}

function connector(
  id: string,
  name: string,
  overrides: Partial<Omit<SceneConnectorNode, "kind" | "id" | "name">> = {},
): SceneConnectorNode {
  return {
    id,
    name,
    kind: "connector",
    transform: transform({ height: 0 }),
    opacity: 1,
    geometry: "straightConnector1",
    stroke: stroke(BLACK, 2),
    ...overrides,
  };
}

function table(id: string, name: string, cellText = "A"): SceneTableNode {
  return {
    id,
    name,
    kind: "table",
    transform: transform({ width: 200, height: 100 }),
    opacity: 1,
    table: {
      rows: 1,
      cols: 1,
      columnWidths: [200],
      rowHeights: [100],
      cells: [
        {
          row: 0,
          col: 0,
          rowSpan: 1,
          colSpan: 1,
          rect: { x: 0, y: 0, width: 200, height: 100 },
          fill: solid(WHITE),
          text: text(cellText),
        },
      ],
    },
  };
}

function chart(id: string, name: string, title = "A"): SceneChartNode {
  return {
    id,
    name,
    kind: "chart",
    transform: transform({ width: 300, height: 200 }),
    opacity: 1,
    chart: {
      part: "ppt/charts/chart1.xml",
      type: "bar",
      grouping: "clustered",
      title,
      categories: ["Q1"],
      series: [{ name: "S1", values: [1] }],
    },
  };
}

function group(
  id: string,
  name: string,
  children: SceneNode[],
  overrides: Partial<Omit<SceneGroupNode, "kind" | "id" | "name" | "children">> = {},
): SceneGroupNode {
  return {
    id,
    name,
    kind: "group",
    transform: transform({ width: 300, height: 200 }),
    opacity: 1,
    children,
    ...overrides,
  };
}

function scene(
  nodes: SceneNode[],
  overrides: Partial<SlideScene> = {},
): SlideScene {
  return {
    index: 1,
    width: 960,
    height: 540,
    pixelsPerEmu: 1 / 9525,
    background: { fill: solid(WHITE) },
    nodes,
    warnings: [],
    ...overrides,
  };
}

function morphTransition(raw?: Record<string, string>): SceneTransition {
  return { type: "morph", ...(raw !== undefined ? { raw } : {}) };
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

function findNode(sceneResult: SlideScene, id: string): SceneNode {
  const found = sceneResult.nodes.find((node) => node.id === id);
  if (!found) throw new Error(`missing node ${id}`);
  return found;
}

// ---------------------------------------------------------------------------
// Matching priority
// ---------------------------------------------------------------------------

describe("morph matching", () => {
  test("id match wins over name match and is reported via matchMorphNodes", () => {
    const from = scene([
      shape("1", "X", { transform: transform({ x: 0 }) }),
      shape("2", "Old", { transform: transform({ x: 100 }) }),
    ]);
    const to = scene([
      shape("1", "Y", { transform: transform({ x: 200 }) }),
      shape("2", "X", { transform: transform({ x: 300 }) }),
    ]);
    const match = matchMorphNodes(from.nodes, to.nodes);
    expect(match.matches).toEqual([
      { fromIndex: 0, toIndex: 0, via: "id" },
      { fromIndex: 1, toIndex: 1, via: "id" },
    ]);
    expect(match.fromOnly).toEqual([]);
    expect(match.toOnly).toEqual([]);
    expect(match.fallback).toBe(false);

    const result = sampleMorphScene(from, to, undefined, 0.5);
    expect(result.matched).toBe(2);
    expect(result.fromOnly).toBe(0);
    expect(result.toOnly).toBe(0);
    expect(result.fallback).toBe(false);
    // Node 0 matched by id despite different names.
    const n0 = findNode(result.scene, "1");
    expect(n0.name).toBe("Y");
    expect(n0.transform.x).toBe(100);
  });

  test("name match pairs nodes with different ids and compatible kinds", () => {
    const from = scene([
      shape("10", "Shared", { transform: transform({ x: 0, width: 100 }) }),
      shape("11", "OnlyFrom", { text: text("Only from") }),
    ]);
    const to = scene([
      shape("20", "Shared", {
        transform: transform({ x: 200, width: 300 }),
        fill: solid(BLUE),
      }),
      shape("21", "OnlyTo", { text: text("Only to") }),
    ]);
    const match = matchMorphNodes(from.nodes, to.nodes);
    expect(match.matches).toEqual([
      { fromIndex: 0, toIndex: 0, via: "name" },
    ]);
    expect(match.fromOnly).toEqual([1]);
    expect(match.toOnly).toEqual([1]);

    const result = sampleMorphScene(from, to, undefined, 0.5);
    expect(result.matched).toBe(1);
    expect(result.fromOnly).toBe(1);
    expect(result.toOnly).toBe(1);
    // Output keeps the outgoing id for matched nodes.
    const matched = result.scene.nodes.find((n) => n.kind === "shape" && n.name === "Shared");
    expect(matched?.id).toBe("10");
    expect(matched?.transform.x).toBe(100);
    expect(matched?.transform.width).toBe(200);
  });

  test("name match requires compatible kind (table vs shape not paired)", () => {
    const from = scene([shape("1", "Box")]);
    const to = scene([table("2", "Box")]);
    const match = matchMorphNodes(from.nodes, to.nodes);
    expect(match.matches).toEqual([]);
    expect(match.fallback).toBe(true);

    const result = sampleMorphScene(from, to, undefined, 0.5);
    expect(result.matched).toBe(0);
    expect(result.fallback).toBe(true);
    expect(result.warnings).toContain(
      "morph: no matching nodes; crossfade fallback",
    );
  });

  test("shape/connector/picture are compatible for name matching, table/chart/group are not", () => {
    const from = scene([
      shape("1", "Visual"),
      table("2", "Tbl"),
      chart("3", "Cht"),
      group("4", "Grp", []),
    ]);
    const to = scene([
      picture("10", "Visual"),
      shape("20", "Tbl"),
      table("30", "Cht"),
      shape("40", "Grp"),
    ]);
    const match = matchMorphNodes(from.nodes, to.nodes);
    expect(match.matches).toEqual([
      { fromIndex: 0, toIndex: 0, via: "name" },
    ]);
    expect(match.fromOnly).toEqual([1, 2, 3]);
    expect(match.toOnly).toEqual([1, 2, 3]);
  });

  test("heuristic matches identical shape text + same geometry", () => {
    const from = scene([
      shape("a", "", {
        geometry: "ellipse",
        transform: transform({ x: 10, y: 20, width: 100, height: 50 }),
        text: text("Hello"),
      }),
      shape("a2", "", {
        geometry: "ellipse",
        transform: transform({ x: 400, y: 20, width: 100, height: 50 }),
        text: text("Hello"),
      }),
    ]);
    const to = scene([
      shape("b", "", {
        geometry: "ellipse",
        transform: transform({ x: 20, y: 20, width: 100, height: 50 }),
        text: text("Hello"),
      }),
    ]);
    const match = matchMorphNodes(from.nodes, to.nodes);
    expect(match.matches).toEqual([
      { fromIndex: 0, toIndex: 0, via: "heuristic" },
    ]);
    expect(match.fromOnly).toEqual([1]);

    const result = sampleMorphScene(from, to, undefined, 0.5);
    expect(result.matched).toBe(1);
    expect(result.warnings).not.toContain(
      "morph: no matching nodes; crossfade fallback",
    );
  });

  test("heuristic does not match different text, different geometry, or distant textless shapes", () => {
    const from = scene([
      shape("a", "", { text: text("Hello") }),
      shape("b", "", { geometry: "ellipse" }),
      shape("c", "", { geometry: "triangle", transform: transform({ x: 0, y: 0 }) }),
    ]);
    const to = scene([
      shape("x", "", { text: text("World") }),
      shape("y", "", { geometry: "rect" }),
      shape("z", "", { transform: transform({ x: 500, y: 400 }) }),
    ]);
    const match = matchMorphNodes(from.nodes, to.nodes);
    expect(match.matches).toEqual([]);
    expect(match.fallback).toBe(true);
  });

  test("heuristic matches textless shape, picture and connector with near-identical transform", () => {
    const from = scene([
      shape("s", "", { transform: transform({ x: 100, y: 100, width: 80, height: 40 }) }),
      picture("p", "", {
        transform: transform({ x: 300, y: 100, width: 80, height: 40 }),
        image: { part: "ppt/media/image7.png" },
      }),
      connector("c", "", { transform: transform({ x: 50, y: 300, width: 200, height: 0 }) }),
    ]);
    const to = scene([
      shape("s2", "", { transform: transform({ x: 101, y: 100, width: 80, height: 40 }) }),
      picture("p2", "", {
        transform: transform({ x: 300, y: 100.5, width: 80, height: 40 }),
        image: { part: "ppt/media/image7.png" },
      }),
      connector("c2", "", { transform: transform({ x: 50, y: 300, width: 201, height: 0 }) }),
    ]);
    const match = matchMorphNodes(from.nodes, to.nodes);
    expect(match.matches.map((m) => [m.fromIndex, m.toIndex, m.via])).toEqual([
      [0, 0, "heuristic"],
      [1, 1, "heuristic"],
      [2, 2, "heuristic"],
    ]);
    expect(match.fallback).toBe(false);
  });

  test("picture heuristic requires same image part", () => {
    const from = scene([picture("p", "", { image: { part: "ppt/media/a.png" } })]);
    const to = scene([picture("p2", "", { image: { part: "ppt/media/b.png" } })]);
    expect(matchMorphNodes(from.nodes, to.nodes).matches).toEqual([]);
  });

  test("matching is one-to-one and deterministic with duplicate ids and names", () => {
    const from = scene([
      shape("1", "Name", { transform: transform({ x: 0 }) }),
      shape("1", "Name", { transform: transform({ x: 100 }) }),
    ]);
    const to = scene([
      shape("1", "Name", { transform: transform({ x: 10 }) }),
      shape("1", "Name", { transform: transform({ x: 200 }) }),
      shape("1", "Name", { transform: transform({ x: 400 }) }),
    ]);
    expect(matchMorphNodes(from.nodes, to.nodes).matches).toEqual([
      { fromIndex: 0, toIndex: 0, via: "id" },
      { fromIndex: 1, toIndex: 1, via: "id" },
    ]);
    // Sample at 0.75 so the to-only node is visible mid-fade-in.
    const result = sampleMorphScene(from, to, undefined, 0.75);
    expect(result.matched).toBe(2);
    expect(result.toOnly).toBe(1);
    const ids = result.scene.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(["1", "1~2", "1~3"]);
    const byId = new Map(result.scene.nodes.map((n) => [n.id, n]));
    expect(byId.get("1")?.transform.x).toBeCloseTo(10 * EASE.p75, 8);
    expect(byId.get("1~2")?.transform.x).toBeCloseTo(100 + 100 * EASE.p75, 8);
    // to-only node id "1" collided, so it received suffix "~3".
    const toOnly = byId.get("1~3");
    expect(toOnly?.transform.x).toBe(400);
    expect(toOnly?.opacity).toBeCloseTo(ENTER_AT_75, 8);
  });

  test("duplicate names pair deterministically in order", () => {
    const from = scene([
      shape("a", "Dup", { transform: transform({ x: 0 }) }),
      shape("b", "Dup", { transform: transform({ x: 100 }) }),
    ]);
    const to = scene([
      shape("c", "Dup", { transform: transform({ x: 10 }) }),
      shape("d", "Dup", { transform: transform({ x: 200 }) }),
    ]);
    expect(matchMorphNodes(from.nodes, to.nodes).matches).toEqual([
      { fromIndex: 0, toIndex: 0, via: "name" },
      { fromIndex: 1, toIndex: 1, via: "name" },
    ]);
    const result = sampleMorphScene(from, to, undefined, 0.5);
    expect(result.matched).toBe(2);
    const ids = result.scene.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(2);
    expect(result.scene.nodes[0]!.transform.x).toBeCloseTo(5, 8);
    expect(result.scene.nodes[1]!.transform.x).toBeCloseTo(150, 8);
  });

  test("matched node keeps from id while colliding duplicate-id to-only node gets a suffix", () => {
    // The first to node matches by id; the second to node with the same id
    // enters and cannot reuse the matched node's output id.
    const from = scene([shape("1", "shared")]);
    const to = scene([
      shape("1", "shared", { transform: transform({ x: 10 }) }),
      shape("1", "other", { transform: transform({ x: 300 }) }),
    ]);
    // Sample at 0.75 so the to-only node is mid-fade-in (second half).
    const result = sampleMorphScene(from, to, undefined, 0.75);
    expect(result.matched).toBe(1);
    expect(result.toOnly).toBe(1);
    const ids = result.scene.nodes.map((n) => n.id);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids).toContain("1");
    expect(ids).toContain("1~2");
    const entering = result.scene.nodes.find((n) => n.id === "1~2")!;
    expect(entering.name).toBe("other");
    expect(entering.opacity).toBeCloseTo(ENTER_AT_75, 8);
    expect(entering.transform.x).toBe(300);
  });

  test("maxMatches caps matches; 0 forces fallback for non-empty scenes", () => {
    const from = scene([
      shape("1", "a"),
      shape("2", "b"),
      shape("3", "c"),
    ]);
    const to = scene([
      shape("1", "a"),
      shape("2", "b"),
      shape("3", "c"),
    ]);
    const two = matchMorphNodes(from.nodes, to.nodes, { maxMatches: 2 });
    expect(two.matches.map((m) => m.fromIndex)).toEqual([0, 1]);
    expect(two.fromOnly).toEqual([2]);
    expect(two.toOnly).toEqual([2]);

    const zero = sampleMorphScene(from, to, undefined, 0.5, { maxMatches: 0 });
    expect(zero.matched).toBe(0);
    expect(zero.fromOnly).toBe(3);
    expect(zero.toOnly).toBe(3);
    expect(zero.fallback).toBe(true);
    expect(zero.warnings).toContain(
      "morph: no matching nodes; crossfade fallback",
    );
    // During the hold gap (before fadeInStart) both unmatched sets vanish.
    const hold = sampleMorphScene(from, to, undefined, 0.3, { maxMatches: 0 });
    expect(hold.scene.nodes).toEqual([]);
    // At 0.5 the to-only half has just begun its fast-start fade-in.
    expect(zero.scene.nodes.length).toBe(3);
    for (const node of zero.scene.nodes) {
      expect(node.opacity).toBeCloseTo(ENTER_AT_HALF, 8);
    }
    const late = sampleMorphScene(from, to, undefined, 0.75, { maxMatches: 0 });
    expect(late.scene.nodes.length).toBe(3);
    for (const node of late.scene.nodes) {
      expect(node.opacity).toBeCloseTo(ENTER_AT_75, 8);
    }

    const negative = matchMorphNodes(from.nodes, to.nodes, { maxMatches: -3 });
    expect(negative.matches).toEqual([]);
    const nan = matchMorphNodes(from.nodes, to.nodes, { maxMatches: Number.NaN });
    expect(nan.matches.length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Continuous blending at 0 / 0.25 / 0.5 / 0.75 / 1
// ---------------------------------------------------------------------------

describe("morph interpolation", () => {
  test("transform, rotation, flip, opacity, fill and stroke at 0/0.25/0.5/0.75/1", () => {
    const from = scene([
      shape("1", "Start", {
        transform: transform({
          x: 0,
          y: 0,
          width: 100,
          height: 50,
          rotation: 0,
          flipH: false,
          flipV: false,
        }),
        opacity: 1,
        fill: solid(RED),
        stroke: stroke(RED, 2, { dash: [2, 2], cap: "butt", join: "miter" }),
      }),
    ]);
    const to = scene([
      shape("1", "End", {
        transform: transform({
          x: 200,
          y: 100,
          width: 300,
          height: 150,
          rotation: 90,
          flipH: true,
          flipV: true,
        }),
        opacity: 0.5,
        fill: solid(BLUE),
        stroke: stroke(BLUE, 6, { dash: [6, 10], cap: "round", join: "bevel" }),
      }),
    ]);

    const expected = [
      { p: 0, t: EASE.p0, flip: false, cap: "butt" as const, join: "miter" as const },
      { p: 0.25, t: EASE.p25, flip: false, cap: "butt" as const, join: "miter" as const },
      { p: 0.5, t: EASE.p5, flip: true, cap: "round" as const, join: "bevel" as const },
      { p: 0.75, t: EASE.p75, flip: true, cap: "round" as const, join: "bevel" as const },
      { p: 1, t: EASE.p1, flip: true, cap: "round" as const, join: "bevel" as const },
    ];

    for (const row of expected) {
      const result = sampleMorphScene(from, to, morphTransition(), row.p);
      expect(result.matched).toBe(1);
      expect(result.fromOnly).toBe(0);
      expect(result.toOnly).toBe(0);
      const node = result.scene.nodes[0]!;
      expect(node.kind).toBe("shape");
      if (node.kind !== "shape") throw new Error("expected shape");
      expect(node.transform.x).toBeCloseTo(200 * row.t, 8);
      expect(node.transform.y).toBeCloseTo(100 * row.t, 8);
      expect(node.transform.width).toBeCloseTo(100 + 200 * row.t, 8);
      expect(node.transform.height).toBeCloseTo(50 + 100 * row.t, 8);
      expect(node.transform.rotation).toBeCloseTo(90 * row.t, 8);
      expect(node.transform.flipH).toBe(row.flip);
      expect(node.transform.flipV).toBe(row.flip);
      expect(node.opacity).toBeCloseTo(1 - 0.5 * row.t, 8);
      expect(node.name).toBe(row.t >= 0.5 ? "End" : "Start");
      expect(node.fill.type).toBe("solid");
      if (node.fill.type === "solid") {
        expect(node.fill.color.r).toBeCloseTo(255 * (1 - row.t), 8);
        expect(node.fill.color.g).toBe(0);
        expect(node.fill.color.b).toBeCloseTo(255 * row.t, 8);
        expect(node.fill.color.a).toBe(1);
      }
      expect(node.stroke).toBeDefined();
      expect(node.stroke!.width).toBeCloseTo(2 + 4 * row.t, 8);
      expect(node.stroke!.cap).toBe(row.cap);
      expect(node.stroke!.join).toBe(row.join);
      expect(node.stroke!.dash![0]).toBeCloseTo(2 + 4 * row.t, 8);
      expect(node.stroke!.dash![1]).toBeCloseTo(2 + 8 * row.t, 8);
      expect(node.stroke!.paint.type).toBe("solid");
      if (node.stroke!.paint.type === "solid") {
        expect(node.stroke!.paint.color.r).toBeCloseTo(255 * (1 - row.t), 8);
        expect(node.stroke!.paint.color.b).toBeCloseTo(255 * row.t, 8);
      }
    }
  });

  test("endpoint values exactly equal fromScene at progress 0 and toScene at progress 1", () => {
    const fromShape = shape("1", "From", {
      transform: transform({ x: 1, y: 2, width: 30, height: 40, rotation: 5 }),
      opacity: 0.8,
      fill: solid(RED),
      stroke: stroke(RED, 1.5, { dash: [1, 2] }),
    });
    const toShape = shape("1", "To", {
      transform: transform({ x: 50, y: 60, width: 70, height: 80, rotation: 45, flipH: true }),
      opacity: 0.4,
      fill: solid(BLUE),
      stroke: stroke(BLUE, 3, { dash: [3, 4] }),
    });
    const from = scene([fromShape], { index: 7 });
    const to = scene([toShape], { index: 9 });

    const at0 = sampleMorphScene(from, to, undefined, 0);
    expect(at0.scene.index).toBe(7);
    expect(at0.scene.nodes.length).toBe(1);
    const n0 = at0.scene.nodes[0]!;
    expect(n0.transform).toEqual(fromShape.transform);
    expect(n0.opacity).toBe(fromShape.opacity);
    expect(n0.name).toBe("From");
    expect(n0.kind === "shape" && n0.fill).toEqual(fromShape.fill);
    expect(n0.kind === "shape" && n0.stroke).toEqual(fromShape.stroke);

    const at1 = sampleMorphScene(from, to, undefined, 1);
    expect(at1.scene.index).toBe(7);
    expect(at1.scene.nodes.length).toBe(1);
    const n1 = at1.scene.nodes[0]!;
    expect(n1.transform).toEqual(toShape.transform);
    expect(n1.opacity).toBe(toShape.opacity);
    expect(n1.name).toBe("To");
    expect(n1.id).toBe("1");
    expect(n1.kind === "shape" && n1.fill).toEqual(toShape.fill);
    expect(n1.kind === "shape" && n1.stroke).toEqual(toShape.stroke);
  });

  test("solid fill alpha and sRGB channels lerp", () => {
    const from = scene([
      shape("1", "a", { fill: solid({ r: 10, g: 20, b: 30, a: 1 }) }),
    ]);
    const to = scene([
      shape("1", "a", { fill: solid({ r: 110, g: 220, b: 130, a: 0.2 }) }),
    ]);
    const res = sampleMorphScene(from, to, undefined, 0.5).scene.nodes[0]!;
    if (res.kind !== "shape" || res.fill.type !== "solid") throw new Error("bad");
    expect(res.fill.color.r).toBeCloseTo(60, 8);
    expect(res.fill.color.g).toBeCloseTo(120, 8);
    expect(res.fill.color.b).toBeCloseTo(80, 8);
    expect(res.fill.color.a).toBeCloseTo(0.6, 8);
  });

  test("gradient fills lerp stops and angle; mismatched gradients switch with warning", () => {
    const gradA: Paint = {
      type: "linearGradient",
      angle: 0,
      stops: [
        { position: 0, color: RED },
        { position: 1, color: WHITE },
      ],
    };
    const gradB: Paint = {
      type: "linearGradient",
      angle: 90,
      stops: [
        { position: 0.2, color: BLUE },
        { position: 0.8, color: BLACK },
      ],
    };
    const from = scene([shape("1", "a", { fill: gradA })]);
    const to = scene([shape("1", "a", { fill: gradB })]);
    const res = sampleMorphScene(from, to, undefined, 0.5);
    const node = res.scene.nodes[0]!;
    if (node.kind !== "shape" || node.fill.type !== "linearGradient") {
      throw new Error("expected linear gradient");
    }
    expect(node.fill.angle).toBeCloseTo(45, 8);
    expect(node.fill.stops[0]!.position).toBeCloseTo(0.1, 8);
    expect(node.fill.stops[0]!.color.r).toBeCloseTo(127.5, 8);
    expect(node.fill.stops[0]!.color.b).toBeCloseTo(127.5, 8);
    expect(node.fill.stops[1]!.position).toBeCloseTo(0.9, 8);
    expect(res.warnings.length).toBe(0);

    // Different stop count -> discrete switch at midpoint + warning.
    const gradC: Paint = {
      type: "linearGradient",
      angle: 0,
      stops: [
        { position: 0, color: RED },
        { position: 0.5, color: WHITE },
        { position: 1, color: BLUE },
      ],
    };
    const toShort = scene([shape("1", "a", { fill: gradC })]);
    const early = sampleMorphScene(from, toShort, undefined, 0.25);
    const late = sampleMorphScene(from, toShort, undefined, 0.5);
    expect(early.scene.nodes[0]!.kind === "shape" && early.scene.nodes[0]!.fill).toEqual(gradA);
    expect(late.scene.nodes[0]!.kind === "shape" && late.scene.nodes[0]!.fill).toEqual(gradC);
    expect(early.warnings).toContain(
      "morph: paint types or gradient stops differ; switching at midpoint",
    );
  });

  test("mismatched paint types switch at midpoint with warning", () => {
    const from = scene([shape("1", "a", { fill: { type: "none" } })]);
    const to = scene([shape("1", "a", { fill: solid(RED) })]);
    const early = sampleMorphScene(from, to, undefined, 0.25);
    const late = sampleMorphScene(from, to, undefined, 0.5);
    expect(early.scene.nodes[0]!.kind === "shape" && early.scene.nodes[0]!.fill).toEqual({
      type: "none",
    });
    expect(late.scene.nodes[0]!.kind === "shape" && late.scene.nodes[0]!.fill).toEqual(solid(RED));
    expect(late.warnings).toContain(
      "morph: paint types or gradient stops differ; switching at midpoint",
    );
  });

  test("gradient to solid switches at midpoint", () => {
    const grad: Paint = {
      type: "radialGradient",
      cx: 0.5,
      cy: 0.5,
      radius: 0.5,
      stops: [
        { position: 0, color: WHITE },
        { position: 1, color: BLACK },
      ],
    };
    const from = scene([shape("1", "a", { fill: grad })]);
    const to = scene([shape("1", "a", { fill: solid(RED) })]);
    expect(
      sampleMorphScene(from, to, undefined, 0.49).scene.nodes[0]!.kind === "shape" &&
        (sampleMorphScene(from, to, undefined, 0.49).scene.nodes[0] as SceneShapeNode).fill,
    ).toEqual(grad);
    expect(
      (sampleMorphScene(from, to, undefined, 0.5).scene.nodes[0] as SceneShapeNode).fill,
    ).toEqual(solid(RED));
  });
});

// ---------------------------------------------------------------------------
// Text, geometry, kind and content switching
// ---------------------------------------------------------------------------

describe("morph text and discrete switches", () => {
  test("identical text lerps run style and compatible layout", () => {
    const fromText = text("Hello", {
      insets: { left: 0, top: 0, right: 0, bottom: 0 },
      layout: layoutFor("Hello", { fontSize: 20, color: BLACK, bold: false }),
    });
    const toText = text("Hello", {
      insets: { left: 10, top: 20, right: 30, bottom: 40 },
      layout: layoutFor("Hello", { fontSize: 40, color: WHITE, bold: true }),
    });
    toText.paragraphs[0]!.runs[0]!.fontSize = 40;
    toText.paragraphs[0]!.runs[0]!.color = WHITE;
    toText.paragraphs[0]!.runs[0]!.bold = true;
    const from = scene([shape("1", "a", { text: fromText })]);
    const to = scene([shape("1", "a", { text: toText })]);

    const res = sampleMorphScene(from, to, undefined, 0.5);
    expect(res.warnings).toEqual([]);
    const node = res.scene.nodes[0]!;
    if (node.kind !== "shape" || !node.text) throw new Error("expected text");
    expect(node.text.insets).toEqual({ left: 5, top: 10, right: 15, bottom: 20 });
    const runRes = node.text.paragraphs[0]!.runs[0]!;
    expect(runRes.fontSize).toBeCloseTo(30, 8);
    expect(runRes.color.r).toBeCloseTo(127.5, 8);
    expect(runRes.bold).toBe(true);
    expect(node.text.layout).toBeDefined();
    expect(node.text.layout!.lines[0]!.runs[0]!.style.fontSize).toBeCloseTo(30, 8);
    expect(node.text.layout!.lines[0]!.runs[0]!.style.bold).toBe(true);
  });

  test("differing text content snaps at midpoint with warning", () => {
    const from = scene([shape("1", "a", { text: text("Hello") })]);
    const to = scene([
      shape("1", "a", { text: text("World", { anchor: "bottom", wrap: false }) }),
    ]);
    const early = sampleMorphScene(from, to, undefined, 0.25);
    const late = sampleMorphScene(from, to, undefined, 0.5);
    const earlyNode = early.scene.nodes[0]!;
    const lateNode = late.scene.nodes[0]!;
    if (earlyNode.kind !== "shape" || !earlyNode.text) throw new Error("bad");
    if (lateNode.kind !== "shape" || !lateNode.text) throw new Error("bad");
    expect(earlyNode.text.paragraphs[0]!.runs[0]!.text).toBe("Hello");
    expect(lateNode.text.paragraphs[0]!.runs[0]!.text).toBe("World");
    expect(lateNode.text.anchor).toBe("bottom");
    expect(lateNode.text.wrap).toBe(false);
    expect(early.warnings).toContain(
      "morph: text content differs between matched nodes; switching at midpoint",
    );
  });

  test("text appearing/disappearing switches at midpoint", () => {
    const from = scene([shape("1", "a", { text: text("Caption") })]);
    const to = scene([shape("1", "a")]);
    const early = sampleMorphScene(from, to, undefined, 0.25).scene.nodes[0]!;
    const late = sampleMorphScene(from, to, undefined, 0.5).scene.nodes[0]!;
    expect(early.kind === "shape" && early.text?.paragraphs[0]!.runs[0]!.text).toBe("Caption");
    expect(late.kind === "shape" && late.text).toBeUndefined();
  });

  test("shape geometry and adjustments switch at midpoint with warning", () => {
    const from = scene([
      shape("1", "a", { geometry: "roundRect", adjustments: [0.1, 0.2] }),
    ]);
    const to = scene([
      shape("1", "a", { geometry: "ellipse", adjustments: [0.4, 0.6] }),
    ]);
    const early = sampleMorphScene(from, to, undefined, 0.25);
    const late = sampleMorphScene(from, to, undefined, 0.5);
    const earlyNode = early.scene.nodes[0] as SceneShapeNode;
    const lateNode = late.scene.nodes[0] as SceneShapeNode;
    expect(earlyNode.geometry).toBe("roundRect");
    expect(earlyNode.adjustments).toEqual([0.1, 0.2]);
    expect(lateNode.geometry).toBe("ellipse");
    expect(lateNode.adjustments).toEqual([0.4, 0.6]);
    expect(early.warnings).toContain(
      "morph: shape geometry differs; switching at midpoint",
    );
  });

  test("same geometry lerps adjustment values", () => {
    const from = scene([
      shape("1", "a", { geometry: "roundRect", adjustments: [0, 1] }),
    ]);
    const to = scene([
      shape("1", "a", { geometry: "roundRect", adjustments: [0.4, 0.2] }),
    ]);
    const node = sampleMorphScene(from, to, undefined, 0.5).scene.nodes[0] as SceneShapeNode;
    expect(node.geometry).toBe("roundRect");
    expect(node.adjustments![0]).toBeCloseTo(0.2, 8);
    expect(node.adjustments![1]).toBeCloseTo(0.6, 8);
  });

  test("same node id across different kinds switches payload at midpoint with warning", () => {
    const pic = picture("1", "Incoming", {
      transform: transform({ x: 200, y: 100, width: 300, height: 200 }),
      image: { part: "ppt/media/image9.png" },
    });
    const from = scene([
      shape("1", "Outgoing", {
        transform: transform({ x: 0, y: 0, width: 100, height: 50 }),
        fill: solid(RED),
      }),
    ]);
    const to = scene([pic]);
    const early = sampleMorphScene(from, to, undefined, 0.25);
    const late = sampleMorphScene(from, to, undefined, 0.5);
    const e = early.scene.nodes[0]!;
    const l = late.scene.nodes[0]!;
    expect(e.kind).toBe("shape");
    expect(e.transform.x).toBeCloseTo(200 * EASE.p25, 8);
    expect(e.opacity).toBe(1);
    expect(e.kind === "shape" && e.fill).toEqual(solid(RED));
    expect(l.kind).toBe("picture");
    if (l.kind !== "picture") throw new Error("expected picture");
    expect(l.name).toBe("Incoming");
    expect(l.image).toEqual(pic.image);
    expect(l.transform.x).toBeCloseTo(100, 8);
    expect(l.transform.width).toBeCloseTo(200, 8);
    expect(early.warnings).toContain(
      "morph: matched nodes differ in kind; switching at midpoint",
    );
    expect(early.matched).toBe(1);
    expect(early.fallback).toBe(false);
  });

  test("clipToBox, hyperlinks and mouseOver switch at midpoint", () => {
    const from = scene([
      shape("1", "a", {
        clipToBox: true,
        hyperlink: { url: "https://from.example" },
      }),
    ]);
    const to = scene([
      shape("1", "a", {
        clipToBox: false,
        hyperlink: { url: "https://to.example" },
        mouseOverHyperlink: { url: "https://hover.example" },
      }),
    ]);
    const early = sampleMorphScene(from, to, undefined, 0.25).scene.nodes[0]!;
    const late = sampleMorphScene(from, to, undefined, 0.5).scene.nodes[0]!;
    expect(early.clipToBox).toBe(true);
    expect(early.hyperlink).toEqual({ url: "https://from.example" });
    expect(early.mouseOverHyperlink).toBeUndefined();
    expect(late.clipToBox).toBe(false);
    expect(late.hyperlink).toEqual({ url: "https://to.example" });
    expect(late.mouseOverHyperlink).toEqual({ url: "https://hover.example" });
  });
});

// ---------------------------------------------------------------------------
// Unmatched nodes, z-order and endpoints
// ---------------------------------------------------------------------------

describe("morph unmatched nodes and endpoints", () => {
  test("unmatched nodes follow sequential schedule: out, hold, in", () => {
    const from = scene([
      shape("old", "Old", { opacity: 1, text: text("Old") }),
      shape("shared", "Shared", {
        transform: transform({ x: 0, width: 100 }),
        text: text("Shared"),
      }),
    ]);
    const to = scene([
      shape("shared2", "Shared", {
        transform: transform({ x: 200, width: 300 }),
        text: text("Shared"),
      }),
      shape("new", "New", { opacity: 0.8, text: text("New") }),
    ]);
    // shared matched by name (ids differ); old exits; new enters.
    const at0 = sampleMorphScene(from, to, undefined, 0);
    expect(at0.matched).toBe(1);
    expect(at0.fromOnly).toBe(1);
    expect(at0.toOnly).toBe(1);
    expect(at0.fallback).toBe(false);
    expect(at0.scene.nodes.map((n) => n.id)).toEqual(["old", "shared"]);
    expect(findNode(at0.scene, "old").opacity).toBe(1);
    expect(findNode(at0.scene, "shared").transform.x).toBe(0);

    // Fade-out window [0, 0.25]: smoothstep over the first quarter.
    const atQuarterOut = sampleMorphScene(from, to, undefined, 0.0625);
    // r = 0.25 -> smoothstep(0.25) = 0.15625 -> exit factor 0.84375.
    expect(findNode(atQuarterOut.scene, "old").opacity).toBeCloseTo(
      0.84375,
      8,
    );
    const atHalfOut = sampleMorphScene(from, to, undefined, 0.125);
    expect(atHalfOut.scene.nodes.map((n) => n.id)).toEqual(["old", "shared"]);
    // r = 0.5 -> smoothstep(0.5) = 0.5 -> exit factor 0.5.
    expect(findNode(atHalfOut.scene, "old").opacity).toBeCloseTo(0.5, 8);

    // At 0.25 fade-out is complete and the to-only node has not started.
    const at25 = sampleMorphScene(from, to, undefined, 0.25);
    expect(at25.scene.nodes.map((n) => n.id)).toEqual(["shared"]);
    expect(findNode(at25.scene, "shared").transform.x).toBeCloseTo(
      200 * EASE.p25,
      8,
    );

    // Hold gap (0.25, 0.49): only matched nodes remain.
    for (const midProgress of [0.3, 0.4, 0.48]) {
      const mid = sampleMorphScene(from, to, undefined, midProgress);
      expect(mid.scene.nodes.map((n) => n.id)).toEqual(["shared"]);
    }

    // Fade-in window (0.49, 1]: ease-out quadratic (fast-start).
    const at5 = sampleMorphScene(from, to, undefined, 0.5);
    expect(at5.scene.nodes.map((n) => n.id)).toEqual(["shared", "new"]);
    expect(findNode(at5.scene, "new").opacity).toBeCloseTo(
      0.8 * ENTER_AT_HALF,
      8,
    );

    const at60 = sampleMorphScene(from, to, undefined, 0.6);
    // r = (0.6 - 0.49) / 0.51 = 11/51 -> 1 - (40/51)^2 = 1001/2601.
    expect(at60.scene.nodes.map((n) => n.id)).toEqual(["shared", "new"]);
    expect(findNode(at60.scene, "new").opacity).toBeCloseTo(
      0.8 * (1 - (40 / 51) ** 2),
      8,
    );

    const at75 = sampleMorphScene(from, to, undefined, 0.75);
    // r = (0.75 - 0.49) / 0.51 = 26/51 -> 1 - (25/51)^2 = 1976/2601.
    expect(findNode(at75.scene, "new").opacity).toBeCloseTo(
      0.8 * (1 - (25 / 51) ** 2),
      8,
    );
    expect(findNode(at75.scene, "shared").transform.x).toBeCloseTo(
      200 * EASE.p75,
      8,
    );

    const at1 = sampleMorphScene(from, to, undefined, 1);
    expect(at1.scene.nodes.map((n) => n.id)).toEqual(["shared", "new"]);
    expect(findNode(at1.scene, "new").opacity).toBe(0.8);
    expect(findNode(at1.scene, "shared").transform.x).toBe(200);
  });

  test("MORPH_PHASE documents the normalized COM-calibrated schedule", () => {
    expect(MORPH_PHASE).toEqual({
      fadeOutEnd: 0.25,
      fadeInStart: 0.49,
      fadeInEnd: 1,
    });
    // Different geometries prevent heuristic matching (unmatched-only).
    const from = scene([shape("old", "Old", { geometry: "rect" })]);
    const to = scene([shape("new", "New", { geometry: "ellipse" })]);
    // Unmatched-only endpoints are exact and NaN clamps to progress 0.
    expect(
      sampleMorphScene(from, to, undefined, 0).scene.nodes.map((n) => n.id),
    ).toEqual(["old"]);
    expect(
      sampleMorphScene(from, to, undefined, Number.NaN).scene.nodes.map(
        (n) => n.id,
      ),
    ).toEqual(["old"]);
    expect(
      sampleMorphScene(from, to, undefined, 1).scene.nodes.map((n) => n.id),
    ).toEqual(["new"]);
  });

  test("from-only below matched below to-only (no overlap; check phases)", () => {
    const from = scene([
      shape("exit", "Exit", { text: text("Exit") }),
      shape("m", "M", { text: text("M") }),
      shape("m2", "M2", { text: text("M2") }),
    ]);
    const to = scene([
      shape("m", "M", { text: text("M") }),
      shape("enter", "Enter", { text: text("Enter") }),
    ]);
    // Early: exiting nodes sit below matched nodes.
    const early = sampleMorphScene(from, to, undefined, 0.125);
    expect(early.scene.nodes.map((n) => n.id)).toEqual(["exit", "m2", "m"]);
    // Hold: unmatched nodes are gone until the fade-in starts.
    const hold = sampleMorphScene(from, to, undefined, 0.48);
    expect(hold.scene.nodes.map((n) => n.id)).toEqual(["m"]);
    // Late: entering nodes sit above matched nodes.
    const late = sampleMorphScene(from, to, undefined, 0.75);
    expect(late.scene.nodes.map((n) => n.id)).toEqual(["m", "enter"]);
  });

  test("endpoint visual equivalence: counted nodes and opacities match from/to", () => {
    const from = scene([
      shape("f1", "Shared", { transform: transform({ x: 10 }), fill: solid(RED) }),
      shape("f2", "Exiting", { opacity: 0.7 }),
      picture("f3", "Pic", { image: { part: "ppt/media/a.png" } }),
    ]);
    const to = scene([
      shape("t1", "Shared", { transform: transform({ x: 90 }), fill: solid(BLUE) }),
      shape("t2", "Entering", { opacity: 0.9 }),
      picture("t3", "Pic", { image: { part: "ppt/media/b.png" } }),
    ]);
    const res0 = sampleMorphScene(from, to, undefined, 0);
    expect(res0.scene.nodes.length).toBe(from.nodes.length);
    expect(res0.scene.nodes.map((n) => n.name).sort()).toEqual(
      from.nodes.map((n) => n.name).sort(),
    );
    expect(res0.scene.nodes.find((n) => n.name === "Exiting")!.opacity).toBe(0.7);
    expect(res0.scene.nodes.find((n) => n.name === "Shared")!.transform.x).toBe(10);
    expect(res0.scene.nodes.some((n) => n.name === "Entering")).toBe(false);

    const res1 = sampleMorphScene(from, to, undefined, 1);
    expect(res1.scene.nodes.length).toBe(to.nodes.length);
    expect(res1.scene.nodes.map((n) => n.name).sort()).toEqual(
      to.nodes.map((n) => n.name).sort(),
    );
    expect(res1.scene.nodes.find((n) => n.name === "Entering")!.opacity).toBe(0.9);
    const shared1 = res1.scene.nodes.find((n) => n.name === "Shared")!;
    expect(shared1.transform.x).toBe(90);
    expect(shared1.kind === "shape" && shared1.fill).toEqual(solid(BLUE));
    expect(res1.scene.nodes.some((n) => n.name === "Exiting")).toBe(false);
    // matched nodes keep from id
    expect(shared1.id).toBe("f1");
  });

  test("zero-opacity nodes are omitted at endpoints", () => {
    const from = scene([
      shape("a", "A", { opacity: 0 }),
      shape("b", "B"),
    ]);
    const to = scene([shape("b", "B")]);
    const res0 = sampleMorphScene(from, to, undefined, 0);
    expect(res0.scene.nodes.map((n) => n.id)).toEqual(["b"]);
  });
});

// ---------------------------------------------------------------------------
// Fallback and empty scenes
// ---------------------------------------------------------------------------

describe("morph fallback", () => {
  test("no matches -> fallback true with warning and sequential unmatched fades", () => {
    const from = scene([shape("a", "Alpha", { text: text("One") })]);
    const to = scene([shape("b", "Beta", { text: text("Two") })]);
    const res = sampleMorphScene(from, to, undefined, 0.25);
    expect(res.fallback).toBe(true);
    expect(res.matched).toBe(0);
    expect(res.fromOnly).toBe(1);
    expect(res.toOnly).toBe(1);
    expect(res.warnings).toContain(
      "morph: no matching nodes; crossfade fallback",
    );
    expect(res.scene.warnings).toContain(
      "morph: no matching nodes; crossfade fallback",
    );
    expect(new Set(res.warnings).size).toBe(res.warnings.length);
    // At 0.25 the schedule is between fade-out and hold: both unmatched nodes
    // are omitted (background only).
    expect(res.scene.nodes).toEqual([]);

    const early = sampleMorphScene(from, to, undefined, 0.125);
    expect(early.scene.nodes.map((n) => n.id)).toEqual(["a"]);
    expect(findNode(early.scene, "a").opacity).toBeCloseTo(0.5, 8);

    const late = sampleMorphScene(from, to, undefined, 0.75);
    expect(late.scene.nodes.map((n) => n.id)).toEqual(["b"]);
    expect(findNode(late.scene, "b").opacity).toBeCloseTo(ENTER_AT_75, 8);

    const at0 = sampleMorphScene(from, to, undefined, 0);
    expect(at0.scene.nodes.map((n) => n.id)).toEqual(["a"]);
    const at1 = sampleMorphScene(from, to, undefined, 1);
    expect(at1.scene.nodes.map((n) => n.id)).toEqual(["b"]);
  });

  test("warnings are deduped across multiple mismatched nodes", () => {
    const from = scene([
      shape("1", "a", { text: text("One"), fill: { type: "none" } }),
      shape("2", "b", { text: text("Three"), fill: { type: "none" } }),
    ]);
    const to = scene([
      shape("1", "a", { text: text("Two"), fill: solid(RED) }),
      shape("2", "b", { text: text("Four"), fill: solid(BLUE) }),
    ]);
    const res = sampleMorphScene(from, to, undefined, 0.5);
    expect(res.warnings.length).toBe(new Set(res.warnings).size);
    expect(
      res.warnings.filter((w) => w.includes("text content differs")).length,
    ).toBe(1);
    expect(
      res.warnings.filter((w) => w.includes("paint types")).length,
    ).toBe(1);
  });

  test("empty scenes still return a valid scene and no fallback", () => {
    const empty = scene([]);
    const res = sampleMorphScene(empty, empty, undefined, 0.5);
    expect(res.fallback).toBe(false);
    expect(res.matched).toBe(0);
    expect(res.scene.nodes).toEqual([]);
    expect(res.scene.background.fill).toEqual(solid(WHITE));
    expect(res.warnings).toEqual([]);

    const onlyFrom = scene([shape("a", "A")]);
    const res2 = sampleMorphScene(onlyFrom, empty, undefined, 0.125);
    expect(res2.fallback).toBe(false);
    expect(res2.matched).toBe(0);
    expect(res2.fromOnly).toBe(1);
    expect(res2.toOnly).toBe(0);
    expect(res2.scene.nodes[0]!.opacity).toBe(0.5);

    const held = sampleMorphScene(onlyFrom, empty, undefined, 0.5);
    expect(held.fallback).toBe(false);
    expect(held.scene.nodes).toEqual([]);

    const res3 = sampleMorphScene(empty, onlyFrom, undefined, 0.75);
    expect(res3.fallback).toBe(false);
    expect(res3.scene.nodes.length).toBe(1);
    expect(res3.scene.nodes[0]!.opacity).toBeCloseTo(ENTER_AT_75, 8);
  });
});

// ---------------------------------------------------------------------------
// Background
// ---------------------------------------------------------------------------

describe("morph background", () => {
  test("solid backgrounds lerp by eased progress with exact endpoints", () => {
    const from = scene([], { background: { fill: solid(RED) } });
    const to = scene([], { background: { fill: solid(BLUE) } });

    const at0 = sampleMorphScene(from, to, undefined, 0);
    expect(at0.scene.background).toEqual(from.background);
    const at1 = sampleMorphScene(from, to, undefined, 1);
    expect(at1.scene.background).toEqual(to.background);

    const at25 = sampleMorphScene(from, to, undefined, 0.25);
    const fill25 = at25.scene.background.fill;
    expect(fill25.type).toBe("solid");
    if (fill25.type !== "solid") throw new Error("bad");
    expect(fill25.color.r).toBeCloseTo(255 * (1 - EASE.p25), 8);
    expect(fill25.color.b).toBeCloseTo(255 * EASE.p25, 8);
    expect(fill25.color.g).toBe(0);
    expect(fill25.color.a).toBe(1);
    expect(at25.warnings).toEqual([]);
  });

  test("compatible gradients lerp angle and stops", () => {
    const from = scene([], {
      background: {
        fill: {
          type: "linearGradient",
          angle: 0,
          stops: [
            { position: 0, color: RED },
            { position: 1, color: WHITE },
          ],
        },
      },
    });
    const to = scene([], {
      background: {
        fill: {
          type: "linearGradient",
          angle: 180,
          stops: [
            { position: 0.5, color: BLUE },
            { position: 1, color: BLACK },
          ],
        },
      },
    });
    const bg = sampleMorphScene(from, to, undefined, 0.5).scene.background;
    if (bg.fill.type !== "linearGradient") throw new Error("bad");
    expect(bg.fill.angle).toBeCloseTo(90, 8);
    expect(bg.fill.stops[0]!.position).toBeCloseTo(0.25, 8);
    expect(bg.fill.stops[0]!.color.r).toBeCloseTo(127.5, 8);
  });

  test("different background paint types switch at midpoint with warning", () => {
    const from = scene([], { background: { fill: solid(RED) } });
    const grad: Paint = {
      type: "linearGradient",
      angle: 90,
      stops: [
        { position: 0, color: WHITE },
        { position: 1, color: BLUE },
      ],
    };
    const to = scene([], { background: { fill: grad } });
    const early = sampleMorphScene(from, to, undefined, 0.25);
    const late = sampleMorphScene(from, to, undefined, 0.5);
    expect(early.scene.background.fill).toEqual(solid(RED));
    expect(late.scene.background.fill).toEqual(grad);
    expect(early.warnings).toContain(
      "morph: background paint differs; switching at midpoint",
    );
  });

  test("background images: same part lerps crop/opacity; different part switches with warning", () => {
    const from = scene([], {
      background: {
        fill: solid(WHITE),
        image: {
          part: "ppt/media/bg.png",
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
          opacity: 1,
        },
      },
    });
    const to = scene([], {
      background: {
        fill: solid(WHITE),
        image: {
          part: "ppt/media/bg.png",
          crop: { left: 0.2, top: 0.4, right: 0.6, bottom: 0.8 },
          opacity: 0.5,
        },
      },
    });
    const res = sampleMorphScene(from, to, undefined, 0.5);
    const img = res.scene.background.image!;
    expect(img.part).toBe("ppt/media/bg.png");
    expect(img.crop).toEqual({ left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 });
    expect(img.opacity).toBeCloseTo(0.75, 8);
    expect(res.warnings).toEqual([]);

    const other = scene([], {
      background: {
        fill: solid(WHITE),
        image: { part: "ppt/media/other.png" },
      },
    });
    const early = sampleMorphScene(from, other, undefined, 0.25);
    const late = sampleMorphScene(from, other, undefined, 0.5);
    expect(early.scene.background.image).toEqual(from.background.image);
    expect(late.scene.background.image).toEqual(other.background.image);
    expect(early.warnings).toContain(
      "morph: background image differs; switching at midpoint",
    );
  });
});

// ---------------------------------------------------------------------------
// Pictures, tables, charts, connectors
// ---------------------------------------------------------------------------

describe("morph pictures, tables, charts and connectors", () => {
  test("picture same part lerps crop and opacity; crop missing treated as zero", () => {
    const from = scene([
      picture("1", "Pic", {
        transform: transform({ x: 0, width: 100 }),
        image: {
          part: "ppt/media/image1.png",
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      }),
    ]);
    const to = scene([
      picture("1", "Pic", {
        transform: transform({ x: 100, width: 200 }),
        image: {
          part: "ppt/media/image1.png",
          crop: { left: 0.2, top: 0.4, right: 0.6, bottom: 0.8 },
          opacity: 0.4,
        },
      }),
    ]);
    const res = sampleMorphScene(from, to, undefined, 0.5);
    const node = res.scene.nodes[0]!;
    if (node.kind !== "picture") throw new Error("expected picture");
    expect(node.image.part).toBe("ppt/media/image1.png");
    expect(node.image.crop).toEqual({ left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 });
    expect(node.image.opacity).toBeCloseTo(0.7, 8);
    expect(node.transform.x).toBe(50);
    expect(node.transform.width).toBe(150);
    expect(res.warnings).toEqual([]);

    // Missing crop on from side behaves as zero crop at progress 0 exactly.
    const fromNoCrop = scene([
      picture("1", "Pic", { image: { part: "ppt/media/image1.png" } }),
    ]);
    const at0 = sampleMorphScene(fromNoCrop, to, undefined, 0);
    const n0 = at0.scene.nodes[0] as ScenePictureNode;
    expect(n0.image.crop).toBeUndefined();
    expect(n0.image.opacity).toBeUndefined();
    const at5 = sampleMorphScene(fromNoCrop, to, undefined, 0.5);
    const n5 = at5.scene.nodes[0] as ScenePictureNode;
    expect(n5.image.crop).toEqual({ left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 });
    expect(n5.image.opacity).toBeCloseTo(0.7, 8);
  });

  test("picture different image part switches at midpoint with warning", () => {
    const from = scene([picture("1", "Pic", { image: { part: "ppt/media/a.png" } })]);
    const to = scene([
      picture("1", "Pic", {
        image: { part: "ppt/media/b.png", crop: { left: 0.1, top: 0, right: 0, bottom: 0 } },
      }),
    ]);
    const early = sampleMorphScene(from, to, undefined, 0.25);
    const late = sampleMorphScene(from, to, undefined, 0.5);
    expect((early.scene.nodes[0] as ScenePictureNode).image.part).toBe("ppt/media/a.png");
    expect((late.scene.nodes[0] as ScenePictureNode).image.part).toBe("ppt/media/b.png");
    expect(early.warnings).toContain(
      "morph: image part differs; switching at midpoint",
    );
  });

  test("table content switches at midpoint with warning while transform lerps", () => {
    const from = scene([table("1", "Tbl", "Before")]);
    const to = scene([
      { ...table("1", "Tbl", "After"), transform: transform({ x: 200, width: 400, height: 200 }) },
    ]);
    const early = sampleMorphScene(from, to, undefined, 0.25);
    const late = sampleMorphScene(from, to, undefined, 0.5);
    const e = early.scene.nodes[0] as SceneTableNode;
    const l = late.scene.nodes[0] as SceneTableNode;
    expect(e.table.cells[0]!.text!.paragraphs[0]!.runs[0]!.text).toBe("Before");
    expect(l.table.cells[0]!.text!.paragraphs[0]!.runs[0]!.text).toBe("After");
    expect(e.transform.x).toBeCloseTo(200 * EASE.p25, 8);
    expect(l.transform.x).toBe(100);
    expect(l.transform.width).toBe(300);
    expect(early.warnings).toContain(
      "morph: table content differs; switching at midpoint",
    );
  });

  test("chart content switches at midpoint with warning", () => {
    const from = scene([chart("1", "C", "Old title")]);
    const to = scene([chart("1", "C", "New title")]);
    const early = sampleMorphScene(from, to, undefined, 0.25);
    const late = sampleMorphScene(from, to, undefined, 0.5);
    expect((early.scene.nodes[0] as SceneChartNode).chart.title).toBe("Old title");
    expect((late.scene.nodes[0] as SceneChartNode).chart.title).toBe("New title");
    expect(early.warnings).toContain(
      "morph: chart content differs; switching at midpoint",
    );
  });

  test("identical table content emits no warning and stays independent copy", () => {
    const from = scene([table("1", "Tbl", "Same")]);
    const to = scene([table("1", "Tbl", "Same")]);
    const res = sampleMorphScene(from, to, undefined, 0.5);
    expect(res.warnings).toEqual([]);
    const node = res.scene.nodes[0] as SceneTableNode;
    const fromTable = from.nodes[0] as SceneTableNode;
    expect(node.table).toEqual(fromTable.table);
    expect(node.table).not.toBe(fromTable.table);
  });

  test("connector stroke blends and geometry switches at midpoint", () => {
    const from = scene([
      connector("1", "Line", {
        geometry: "straightConnector1",
        transform: transform({ x: 0, width: 100 }),
        stroke: stroke(RED, 2),
      }),
    ]);
    const to = scene([
      connector("1", "Line", {
        geometry: "bentConnector3",
        transform: transform({ x: 100, width: 200 }),
        stroke: stroke(BLUE, 4),
      }),
    ]);
    const mid = sampleMorphScene(from, to, undefined, 0.5);
    const node = mid.scene.nodes[0] as SceneConnectorNode;
    expect(node.geometry).toBe("bentConnector3");
    expect(node.transform.x).toBe(50);
    expect(node.stroke!.width).toBe(3);
    expect(node.stroke!.paint.type).toBe("solid");
    if (node.stroke!.paint.type === "solid") {
      expect(node.stroke!.paint.color.r).toBeCloseTo(127.5, 8);
      expect(node.stroke!.paint.color.b).toBeCloseTo(127.5, 8);
    }
    expect(mid.warnings).toContain(
      "morph: connector geometry differs; switching at midpoint",
    );
  });
});

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

describe("morph groups", () => {
  test("matched groups recurse into children with matching, fading and unique ids", () => {
    const from = scene([
      group(
        "g",
        "Group",
        [
          shape("c1", "Child", { transform: transform({ x: 0 }) }),
          shape("c2", "Removed", { transform: transform({ x: 0 }) }),
        ],
        { transform: transform({ x: 0 }), opacity: 0.8 },
      ),
    ]);
    const to = scene([
      group(
        "g",
        "Group",
        [
          shape("c1", "Child", { transform: transform({ x: 100 }) }),
          shape("c3", "Added", { transform: transform({ x: 50 }) }),
        ],
        { transform: transform({ x: 40 }), opacity: 0.4 },
      ),
    ]);
    const res = sampleMorphScene(from, to, undefined, 0.5);
    expect(res.matched).toBe(2); // group + child c1
    expect(res.fromOnly).toBe(1); // c2
    expect(res.toOnly).toBe(1); // c3
    expect(res.fallback).toBe(false);
    expect(res.scene.nodes.length).toBe(1);
    const g = res.scene.nodes[0]!;
    if (g.kind !== "group") throw new Error("expected group");
    expect(g.id).toBe("g");
    expect(g.transform.x).toBe(20);
    expect(g.opacity).toBeCloseTo(0.6, 8);
    // At 0.5 the added to-only child has just begun its fast-start fade-in.
    expect(g.children.map((c) => c.id)).toEqual(["c1", "c3"]);
    expect(g.children[0]!.transform.x).toBe(50);
    expect(g.children[1]!.opacity).toBeCloseTo(ENTER_AT_HALF, 8);

    // At 0.48 the schedule is still in its hold gap: no unmatched children.
    const held = sampleMorphScene(from, to, undefined, 0.48);
    const gh = held.scene.nodes[0]!;
    if (gh.kind !== "group") throw new Error("expected group");
    expect(gh.children.map((c) => c.id)).toEqual(["c1"]);

    // Early fade-out: removed child below matched child.
    const early = sampleMorphScene(from, to, undefined, 0.125);
    const ge = early.scene.nodes[0]!;
    if (ge.kind !== "group") throw new Error("expected group");
    expect(ge.children.map((c) => c.id)).toEqual(["c2", "c1"]);
    expect(ge.children[0]!.opacity).toBeCloseTo(0.5, 8);
    expect(ge.children[1]!.transform.x).toBeCloseTo(100 * EASE_P125, 8);
    expect(ge.transform.x).toBeCloseTo(40 * EASE_P125, 8);
    expect(ge.opacity).toBeCloseTo(0.8 - 0.4 * EASE_P125, 8);

    // Late fade-in: added child above matched child.
    const late = sampleMorphScene(from, to, undefined, 0.75);
    const gl = late.scene.nodes[0]!;
    if (gl.kind !== "group") throw new Error("expected group");
    expect(gl.children.map((c) => c.id)).toEqual(["c1", "c3"]);
    expect(gl.children[0]!.transform.x).toBeCloseTo(100 * EASE.p75, 8);
    expect(gl.children[1]!.opacity).toBeCloseTo(ENTER_AT_75, 8);
    expect(gl.transform.x).toBeCloseTo(40 * EASE.p75, 8);
    expect(gl.opacity).toBeCloseTo(0.8 - 0.4 * EASE.p75, 8);
    expect(new Set(gl.children.map((c) => c.id)).size).toBe(2);

    const at1 = sampleMorphScene(from, to, undefined, 1);
    const g1 = at1.scene.nodes[0]!;
    if (g1.kind !== "group") throw new Error("expected group");
    expect(g1.children.map((c) => c.name)).toEqual(["Child", "Added"]);
    expect(g1.children[0]!.transform.x).toBe(100);
    expect(g1.children[1]!.opacity).toBe(1);
    expect(g1.transform.x).toBe(40);
    expect(g1.opacity).toBeCloseTo(0.4, 8);
  });

  test("group matching shares the maxMatches budget", () => {
    const from = scene([
      group("g", "Group", [
        shape("a", "A"),
        shape("b", "B"),
      ]),
    ]);
    const to = scene([
      group("g", "Group", [
        shape("a", "A"),
        shape("b", "B"),
      ]),
    ]);
    const res = sampleMorphScene(from, to, undefined, 0.5, { maxMatches: 1 });
    expect(res.matched).toBe(1); // group only
    expect(res.fromOnly).toBe(2);
    expect(res.toOnly).toBe(2);
    const g = res.scene.nodes[0]!;
    if (g.kind !== "group") throw new Error("expected group");
    // At 0.5 the two to-only children have just begun their fade-in.
    expect(g.children.map((c) => c.id)).toEqual(["a", "b"]);
    for (const child of g.children) {
      expect(child.opacity).toBeCloseTo(ENTER_AT_HALF, 8);
    }

    // Hold gap: all four unmatched children are omitted.
    const held = sampleMorphScene(from, to, undefined, 0.3, { maxMatches: 1 });
    const gh = held.scene.nodes[0]!;
    if (gh.kind !== "group") throw new Error("expected group");
    expect(gh.children.length).toBe(0);

    const early = sampleMorphScene(from, to, undefined, 0.125, {
      maxMatches: 1,
    });
    const ge = early.scene.nodes[0]!;
    if (ge.kind !== "group") throw new Error("expected group");
    expect(ge.children.map((c) => c.id)).toEqual(["a", "b"]);
    for (const child of ge.children) {
      expect(child.opacity).toBeCloseTo(0.5, 8);
    }

    const late = sampleMorphScene(from, to, undefined, 0.75, {
      maxMatches: 1,
    });
    const gl = late.scene.nodes[0]!;
    if (gl.kind !== "group") throw new Error("expected group");
    expect(gl.children.map((c) => c.id)).toEqual(["a", "b"]);
    for (const child of gl.children) {
      expect(child.opacity).toBeCloseTo(ENTER_AT_75, 8);
    }
  });

  test("group children duplicate ids/names are uniquified deterministically", () => {
    const from = scene([
      group("g", "G", [
        shape("dup", "Same", { transform: transform({ x: 0 }) }),
        shape("dup", "Same", { transform: transform({ x: 20 }) }),
      ]),
    ]);
    const to = scene([
      group("g", "G", [
        shape("dup", "Same", { transform: transform({ x: 100 }) }),
        shape("dup", "Same", { transform: transform({ x: 200 }) }),
      ]),
    ]);
    const res = sampleMorphScene(from, to, undefined, 0.5);
    const g = res.scene.nodes[0]!;
    if (g.kind !== "group") throw new Error("expected group");
    const ids = g.children.map((c) => c.id);
    expect(ids).toEqual(["dup", "dup~2"]);
    expect(g.children[0]!.transform.x).toBe(50);
    expect(g.children[1]!.transform.x).toBe(110);
  });

  test("unmatched group follows the single-node schedule", () => {
    const from = scene([
      group("gone", "Gone", [shape("child", "Child")]),
    ]);
    const to = scene([
      group("new", "New", [shape("child2", "Child2")]),
    ]);
    const res = sampleMorphScene(from, to, undefined, 0.125);
    expect(res.fallback).toBe(true);
    expect(res.matched).toBe(0);
    expect(res.fromOnly).toBe(1);
    expect(res.toOnly).toBe(1);
    expect(res.scene.nodes.length).toBe(1);
    const gone = res.scene.nodes[0]!;
    if (gone.kind !== "group") throw new Error("expected group");
    expect(gone.opacity).toBe(0.5);
    expect(gone.children.length).toBe(1);
    expect(gone.children[0]!.id).toBe("child");

    const held = sampleMorphScene(from, to, undefined, 0.48);
    expect(held.scene.nodes).toEqual([]);

    const at5 = sampleMorphScene(from, to, undefined, 0.5);
    expect(at5.scene.nodes.length).toBe(1);
    expect(at5.scene.nodes[0]!.opacity).toBeCloseTo(ENTER_AT_HALF, 8);

    const late = sampleMorphScene(from, to, undefined, 0.75);
    expect(late.scene.nodes.length).toBe(1);
    expect(late.scene.nodes[0]!.opacity).toBeCloseTo(ENTER_AT_75, 8);
  });
});

// ---------------------------------------------------------------------------
// Option parsing (byObject / byWord / byChar) and transition raw attributes
// ---------------------------------------------------------------------------

describe("morph options", () => {
  test("default option is byObject; transition undefined is fine", () => {
    const from = scene([shape("1", "A", { transform: transform({ width: 100 }) })]);
    const to = scene([shape("1", "A", { transform: transform({ width: 200 }) })]);
    const res = sampleMorphScene(from, to, undefined, 0.5);
    expect(res.warnings).toEqual([]);
    expect(res.scene.nodes[0]!.transform.width).toBe(150);

    const res2 = sampleMorphScene(from, to, { type: "morph" }, 0.5);
    expect(res2.warnings).toEqual([]);
    const res3 = sampleMorphScene(from, to, morphTransition({ option: "byObject" }), 0.5);
    expect(res3.warnings).toEqual([]);
  });

  test("reads morph option from option / p159:option / p14:option raw attributes", () => {
    const from = scene([shape("1", "A", { text: text("one two") })]);
    const to = scene([shape("1", "A", { text: text("one three") })]);
    for (const key of ["option", "p159:option", "p14:option"]) {
      const res = sampleMorphScene(
        from,
        to,
        morphTransition({ [key]: "byWord" }),
        0.5,
      );
      expect(res.warnings.some((w) => w.includes("byWord is approximated"))).toBe(true);
      // Shape transform/style still morph (text content switches at midpoint).
      expect(res.matched).toBe(1);
      const node = res.scene.nodes[0] as SceneShapeNode;
      expect(node.text!.paragraphs[0]!.runs[0]!.text).toBe("one three");
    }
  });

  test("byChar and options.option work and emit approximation warning", () => {
    const from = scene([shape("1", "A", { transform: transform({ x: 0 }) })]);
    const to = scene([shape("1", "A", { transform: transform({ x: 100 }) })]);
    const options: MorphSampleOptions = { option: "byChar", maxMatches: 10 };
    const res = sampleMorphScene(from, to, undefined, 0.5, options);
    expect(res.scene.nodes[0]!.transform.x).toBe(50);
    expect(res.warnings.some((w) => w.includes("byChar is approximated"))).toBe(true);

    const override = sampleMorphScene(
      from,
      to,
      morphTransition({ option: "byWord" }),
      0.5,
      { option: "byChar" },
    );
    expect(override.warnings.some((w) => w.includes("byChar is approximated"))).toBe(true);
    expect(override.warnings.some((w) => w.includes("byWord is approximated"))).toBe(false);
  });

  test("unknown option warns and falls back to byObject", () => {
    const from = scene([shape("1", "A")]);
    const to = scene([shape("1", "A")]);
    const res = sampleMorphScene(
      from,
      to,
      morphTransition({ option: "byBogus" }),
      0.5,
    );
    expect(res.warnings).toContain(
      'morph: unknown option "byBogus"; using byObject',
    );
    expect(res.warnings.some((w) => w.includes("approximated"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Purity, immutability, clamping, serialization
// ---------------------------------------------------------------------------

describe("morph purity and robustness", () => {
  test("progress is clamped and non-finite progress behaves as 0", () => {
    const from = scene([
      shape("1", "A", {
        transform: transform({ x: 0, rotation: 0, flipH: false }),
        fill: solid(RED),
      }),
      shape("old", "Old"),
    ]);
    const to = scene([
      shape("1", "B", {
        transform: transform({ x: 200, rotation: 90, flipH: true }),
        fill: solid(BLUE),
      }),
      shape("new", "New"),
    ]);
    const at0 = JSON.stringify(sampleMorphScene(from, to, undefined, 0).scene);
    expect(JSON.stringify(sampleMorphScene(from, to, undefined, -4).scene)).toBe(at0);
    expect(JSON.stringify(sampleMorphScene(from, to, undefined, Number.NaN).scene)).toBe(at0);
    expect(
      JSON.stringify(sampleMorphScene(from, to, undefined, Number.POSITIVE_INFINITY).scene),
    ).toBe(at0);
    expect(
      JSON.stringify(sampleMorphScene(from, to, undefined, Number.NEGATIVE_INFINITY).scene),
    ).toBe(at0);

    const at1 = JSON.stringify(sampleMorphScene(from, to, undefined, 1).scene);
    expect(JSON.stringify(sampleMorphScene(from, to, undefined, 3).scene)).toBe(at1);
  });

  test("inputs are never mutated (deep-frozen inputs and JSON snapshots)", () => {
    const gradient: Paint = {
      type: "linearGradient",
      angle: 45,
      stops: [
        { position: 0, color: RED },
        { position: 1, color: BLUE },
      ],
    };
    const from = scene([
      group("g", "Group", [
        shape("1", "Shape", {
          transform: transform({ x: 10, rotation: 10 }),
          fill: gradient,
          stroke: stroke(RED, 2, { dash: [1, 2], cap: "round", join: "round" }),
          text: text("Same", { layout: layoutFor("Same") }),
        }),
      ]),
      table("t", "Table", "Cell"),
      picture("p", "Pic", {
        image: {
          part: "ppt/media/image1.png",
          crop: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1 },
          opacity: 0.5,
        },
      }),
    ]);
    const to = scene([
      group("g", "Group", [
        shape("1", "Shape", {
          transform: transform({ x: 110, rotation: 50 }),
          fill: gradient,
          stroke: stroke(BLUE, 4, { dash: [3, 4], cap: "butt", join: "miter" }),
          text: text("Same", { layout: layoutFor("Same") }),
        }),
      ]),
      table("t", "Table", "Other"),
      picture("p", "Pic", {
        image: {
          part: "ppt/media/image1.png",
          crop: { left: 0.3, top: 0.1, right: 0.1, bottom: 0.1 },
          opacity: 1,
        },
      }),
      shape("new", "New"),
    ]);
    const beforeFrom = JSON.stringify(from);
    const beforeTo = JSON.stringify(to);
    deepFreeze(from);
    deepFreeze(to);

    for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
      for (const option of ["byObject", "byWord", "byChar"]) {
        const res = sampleMorphScene(
          from,
          to,
          morphTransition({ option }),
          progress,
          { maxMatches: 10 },
        );
        // Output must not share mutable references with inputs.
        expect(res.scene).not.toBe(from);
        expect(res.scene).not.toBe(to);
        expect(res.scene.nodes[0]).not.toBe(from.nodes[0]);
        expect(res.scene.background).not.toBe(from.background);
        expect(JSON.stringify(res.scene).length).toBeGreaterThan(0);
      }
    }
    expect(JSON.stringify(from)).toBe(beforeFrom);
    expect(JSON.stringify(to)).toBe(beforeTo);
  });

  test("output scene is JSON-serializable and round-trips", () => {
    const from = scene([
      group("g", "Group", [
        shape("1", "Shape", {
          text: text("Hello", { layout: layoutFor("Hello") }),
          fill: {
            type: "radialGradient",
            cx: 0.5,
            cy: 0.5,
            radius: 0.5,
            stops: [
              { position: 0, color: RED },
              { position: 1, color: BLUE },
            ],
          },
          stroke: stroke(BLACK, 2),
        }),
      ]),
      table("t", "Table", "Cell"),
      picture("p", "Pic", {
        image: { part: "ppt/media/image1.png", opacity: 0.5 },
      }),
    ]);
    const to = scene([
      group("g", "Group", [
        shape("1", "Shape", {
          text: text("Hello", { layout: layoutFor("Hello") }),
          fill: solid(BLUE),
          stroke: stroke(RED, 4),
        }),
      ]),
      table("t", "Table", "Changed"),
      picture("p", "Pic", {
        image: { part: "ppt/media/image2.png" },
      }),
      shape("extra", "Extra"),
    ]);
    for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
      const res = sampleMorphScene(
        from,
        to,
        morphTransition({ "p159:option": "byChar" }),
        progress,
      );
      const json = JSON.stringify(res.scene);
      expect(typeof json).toBe("string");
      const parsed = JSON.parse(json) as unknown;
      expect(parsed).toEqual(res.scene);
      // Output scene metadata mirrors fromScene.
      expect(res.scene.index).toBe(from.index);
      expect(res.scene.width).toBe(from.width);
      expect(res.scene.height).toBe(from.height);
      expect(res.scene.pixelsPerEmu).toBe(from.pixelsPerEmu);
      // No undefined values survive into enumerable JSON keys.
      const check = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const item of value) check(item);
        } else if (value !== null && typeof value === "object") {
          for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            expect(key.length).toBeGreaterThan(0);
            expect(item).not.toBeUndefined();
            check(item);
          }
        }
      };
      check(res.scene);
    }
  });
});
