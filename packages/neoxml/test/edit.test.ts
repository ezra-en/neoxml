import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  EditableDocument,
  OpcPackage,
  Presentation,
  attr,
  childNamed,
  hitTest,
  parseXml,
  serializeXml,
  type SceneConnectorNode,
  type SceneGroupNode,
  type SceneNode,
  type ScenePictureNode,
  type SceneShapeNode,
  type SceneTransform,
  type SlideScene,
  type TextMeasurer,
  type XmlElement,
} from "../src/index.ts";

const EMU_PER_PX = 9525;

function fixturePath(name: string): string {
  return join(import.meta.dir, "fixtures", name);
}

async function fixtureBytes(name: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await Bun.file(fixturePath(name)).arrayBuffer());
}

const MAHC_PATH = join(
  import.meta.dir,
  "../../../../16-slides-compat/MAHC Template (1).pptx",
);
const mahcExists = await Bun.file(MAHC_PATH).exists();

let mahcBytesPromise: Promise<Uint8Array<ArrayBuffer>> | undefined;
function loadMahcBytes(): Promise<Uint8Array<ArrayBuffer>> {
  if (!mahcBytesPromise) {
    mahcBytesPromise = Bun.file(MAHC_PATH)
      .arrayBuffer()
      .then((buffer) => new Uint8Array(buffer));
  }
  return mahcBytesPromise;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function findNode(scene: SlideScene, id: string): SceneNode {
  const node = scene.nodes.find((n) => n.id === id);
  if (!node) throw new Error(`test setup: node "${id}" not found in scene`);
  return node;
}

const NV_LOCAL_BY_SHAPE_LOCAL: Record<string, string> = {
  sp: "nvSpPr",
  pic: "nvPicPr",
  cxnSp: "nvCxnSpPr",
  graphicFrame: "nvGraphicFramePr",
  grpSp: "nvGrpSpPr",
};

function topLevelShape(root: XmlElement, id: string): XmlElement | undefined {
  const spTree = childNamed(childNamed(root, "cSld"), "spTree");
  if (!spTree) return undefined;
  for (const child of spTree.children) {
    if (child.kind !== "element") continue;
    const nvLocal = NV_LOCAL_BY_SHAPE_LOCAL[child.local];
    if (!nvLocal) continue;
    const cNvPr = childNamed(childNamed(child, nvLocal), "cNvPr");
    if (attr(cNvPr, "id") === id) return child;
  }
  return undefined;
}

function shapeXfrm(root: XmlElement, id: string): XmlElement | undefined {
  const shape = topLevelShape(root, id);
  if (!shape) return undefined;
  if (shape.local === "graphicFrame") return childNamed(shape, "xfrm");
  if (shape.local === "grpSp") {
    return childNamed(childNamed(shape, "grpSpPr"), "xfrm");
  }
  return childNamed(childNamed(shape, "spPr"), "xfrm");
}

interface XfrmNumbers {
  x: number;
  y: number;
  cx: number;
  cy: number;
  rot: number;
  flipH: string | undefined;
  flipV: string | undefined;
}

function xfrmNumbers(xfrm: XmlElement): XfrmNumbers {
  const off = childNamed(xfrm, "off");
  const ext = childNamed(xfrm, "ext");
  return {
    x: Number(attr(off, "x")),
    y: Number(attr(off, "y")),
    cx: Number(attr(ext, "cx")),
    cy: Number(attr(ext, "cy")),
    rot: Number(attr(xfrm, "rot")),
    flipH: attr(xfrm, "flipH"),
    flipV: attr(xfrm, "flipV"),
  };
}

function transform(partial: Partial<SceneTransform> = {}): SceneTransform {
  return {
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    flipH: false,
    flipV: false,
    ...partial,
  };
}

function shapeNode(
  id: string,
  partial: Partial<SceneTransform> = {},
): SceneShapeNode {
  return {
    id,
    name: id,
    kind: "shape",
    transform: transform(partial),
    opacity: 1,
    geometry: "rect",
    fill: { type: "solid", color: { r: 0, g: 0, b: 0, a: 1 } },
  };
}

function groupNode(
  id: string,
  partial: Partial<SceneTransform>,
  children: SceneNode[],
): SceneGroupNode {
  return {
    id,
    name: id,
    kind: "group",
    transform: transform(partial),
    opacity: 1,
    children,
  };
}

function makeScene(nodes: SceneNode[]): SlideScene {
  return {
    index: 1,
    width: 1280,
    height: 720,
    pixelsPerEmu: 1 / EMU_PER_PX,
    background: { fill: { type: "none" } },
    nodes,
    warnings: [],
  };
}

function expectCloseTo(actual: number, expected: number, tolerance = 1e-6): void {
  expect(Number.isFinite(actual)).toBe(true);
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

// ---------------------------------------------------------------------------
// serializeXml
// ---------------------------------------------------------------------------

describe("serializeXml", () => {
  test("emits the XML declaration by default and omits it on request", () => {
    const root = parseXml('<p:root xmlns:p="urn:p"><p:empty/></p:root>');
    expect(serializeXml(root)).toBe(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:root xmlns:p="urn:p"><p:empty/></p:root>',
    );
    expect(serializeXml(root, { declaration: true })).toBe(serializeXml(root));
    expect(serializeXml(root, { declaration: false })).toBe(
      '<p:root xmlns:p="urn:p"><p:empty/></p:root>',
    );
  });

  test("escapes attribute values and text, preserving namespaces and attribute order", () => {
    const source =
      '<p:root xmlns:p="urn:p" xmlns:a="urn:a" z="1" a:val="a &amp; b &lt; c &gt; &quot;q&quot; &apos;s&apos;">' +
      '<p:item k="x&amp;y">1 &lt; 2 &amp; 3 &gt; 0</p:item>' +
      "<p:empty/>" +
      "<p:ws>   </p:ws>" +
      "</p:root>";
    const root = parseXml(source);
    const xml = serializeXml(root, { declaration: false });

    expect(xml).toContain('xmlns:p="urn:p"');
    expect(xml).toContain('xmlns:a="urn:a"');
    expect(xml).toContain('a:val="a &amp; b &lt; c &gt; &quot;q&quot; \'s\'"');
    expect(xml).toContain('<p:item k="x&amp;y">1 &lt; 2 &amp; 3 &gt; 0</p:item>');
    expect(xml).toContain("<p:empty/>");
    expect(xml).toContain("<p:ws>   </p:ws>");
    expect(xml).not.toContain("&apos;");

    const reparsed = parseXml(xml);
    expect(reparsed).toEqual(root);
    expect(Object.keys(reparsed.attrs)).toEqual([
      "xmlns:p",
      "xmlns:a",
      "z",
      "a:val",
    ]);
    expect(reparsed.attrs["a:val"]).toBe('a & b < c > "q" \'s\'');
    expect(reparsed.attrs["z"]).toBe("1");
    expect(childNamed(reparsed, "item")?.attrs).toEqual({ k: "x&y" });
    expect(childNamed(reparsed, "empty")?.children).toEqual([]);
    expect(serializeXml(reparsed, { declaration: false })).toBe(xml);
  });

  test("round-trips CDATA, numeric character references and mixed text", () => {
    const source =
      "<r>A<![CDATA[ <not-a-tag> & stuff ]]>B&#33;&#x21;<c>x &amp;&lt;&gt; y</c>tail &gt; end</r>";
    const parsed = parseXml(source);
    const serialized = serializeXml(parsed, { declaration: false });
    expect(serialized).not.toContain("<![CDATA[");
    expect(serialized).toContain("A &lt;not-a-tag&gt; &amp; stuff B!!");
    expect(serialized).toContain("<c>x &amp;&lt;&gt; y</c>");
    expect(serialized).toContain("tail &gt; end");
    expect(parseXml(serialized)).toEqual(parsed);
  });

  test("round-trips self-closing and empty elements with declarations", () => {
    const root = parseXml(
      '<?xml version="1.0" standalone="yes"?><p:sld xmlns:p="urn:p"><p:cSld><p:spTree/></p:cSld></p:sld>',
    );
    const xml = serializeXml(root);
    expect(
      xml.startsWith(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld',
      ),
    ).toBe(true);
    expect(xml).toContain("<p:spTree/>");
    expect(parseXml(xml)).toEqual(root);
    expect(serializeXml(parseXml(xml))).toBe(xml);
  });

  test("round-trips a real slide part and serializes quickly", async () => {
    const presentation = await Presentation.open(
      await fixtureBytes("transitions.pptx"),
    );
    const part = presentation.slidePartNames[0]!;
    const originalText = await presentation.pkg.text(part);
    const root = parseXml(originalText);

    const serialized = serializeXml(root);
    expect(
      serialized.startsWith(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="',
      ),
    ).toBe(true);
    expect(serialized).toContain("<a:lstStyle/>");
    const reparsed = parseXml(serialized);
    expect(reparsed).toEqual(root);
    expect(serializeXml(reparsed)).toBe(serialized);

    const iterations = 20;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) serializeXml(root);
    const avgMs = (performance.now() - start) / iterations;
    console.log(
      `[perf] serializeXml(${originalText.length} chars slide XML): ${avgMs.toFixed(3)} ms avg`,
    );
    expect(avgMs).toBeLessThan(50);
  });
});

// ---------------------------------------------------------------------------
// hitTest
// ---------------------------------------------------------------------------

describe("hitTest", () => {
  test("hits axis-aligned boxes with inclusive bounds in local coordinates", () => {
    const node = shapeNode("box", { x: 100, y: 100, width: 200, height: 100 });
    const scene = makeScene([node]);

    const topLeft = hitTest(scene, 100, 100);
    expect(topLeft?.node).toBe(node);
    expect(topLeft?.path).toEqual([node]);
    expect(topLeft?.localX).toBe(0);
    expect(topLeft?.localY).toBe(0);

    const inner = hitTest(scene, 150, 160);
    expect(inner?.node).toBe(node);
    expect(inner?.localX).toBe(50);
    expect(inner?.localY).toBe(60);

    // Far corner is inclusive.
    const bottomRight = hitTest(scene, 300, 200);
    expect(bottomRight?.node).toBe(node);
    expect(bottomRight?.localX).toBe(200);
    expect(bottomRight?.localY).toBe(100);

    expect(hitTest(scene, 99.999, 150)).toBeUndefined();
    expect(hitTest(scene, 300.001, 150)).toBeUndefined();
    expect(hitTest(scene, 150, 99.999)).toBeUndefined();
    expect(hitTest(scene, 150, 200.001)).toBeUndefined();
    expect(hitTest(scene, 500, 500)).toBeUndefined();
    expect(hitTest(scene, Number.NaN, 150)).toBeUndefined();
  });

  test("maps points through a 90 degree clockwise rotation", () => {
    // Box (100..200, 50..90) rotated 90° clockwise around its center (150, 70):
    // in parent space it spans x 130..170 and y 20..120.
    const node = shapeNode("rot", {
      x: 100,
      y: 50,
      width: 100,
      height: 40,
      rotation: 90,
    });
    const scene = makeScene([node]);

    const center = hitTest(scene, 150, 70);
    expect(center?.node).toBe(node);
    expectCloseTo(center!.localX, 50, 1e-9);
    expectCloseTo(center!.localY, 20, 1e-9);

    // Top edge of the rotated box faces +x; local (0, 20) lands at (150, 20).
    const top = hitTest(scene, 150, 20);
    expect(top?.node).toBe(node);
    expectCloseTo(top!.localX, 0, 1e-9);
    expectCloseTo(top!.localY, 20, 1e-9);

    // Right edge of the rotated box is local y=0; local (50, 0) lands at (170, 70).
    const right = hitTest(scene, 170, 70);
    expect(right?.node).toBe(node);
    expectCloseTo(right!.localX, 50, 1e-9);
    expectCloseTo(right!.localY, 0, 1e-9);

    // Bottom tip: local (100, 20) lands at (150, 120), inclusive.
    const bottom = hitTest(scene, 150, 120);
    expect(bottom?.node).toBe(node);
    expectCloseTo(bottom!.localX, 100, 1e-9);
    expectCloseTo(bottom!.localY, 20, 1e-9);

    // Just outside each edge of the rotated footprint.
    expect(hitTest(scene, 129.5, 70)).toBeUndefined();
    expect(hitTest(scene, 170.5, 70)).toBeUndefined();
    expect(hitTest(scene, 150, 19.5)).toBeUndefined();
    expect(hitTest(scene, 150, 120.5)).toBeUndefined();
  });

  test("applies horizontal and vertical flips when computing local coordinates", () => {
    const flipH = shapeNode("flipH", {
      x: 0,
      y: 0,
      width: 100,
      height: 50,
      flipH: true,
    });
    const hitH = hitTest(makeScene([flipH]), 10, 10);
    expect(hitH?.node).toBe(flipH);
    expectCloseTo(hitH!.localX, 90, 1e-9);
    expectCloseTo(hitH!.localY, 10, 1e-9);

    const flipV = shapeNode("flipV", {
      x: 0,
      y: 0,
      width: 100,
      height: 50,
      flipV: true,
    });
    const hitV = hitTest(makeScene([flipV]), 10, 10);
    expect(hitV?.node).toBe(flipV);
    expectCloseTo(hitV!.localX, 10, 1e-9);
    expectCloseTo(hitV!.localY, 40, 1e-9);

    const flipHV = shapeNode("flipHV", {
      x: 0,
      y: 0,
      width: 100,
      height: 50,
      flipH: true,
      flipV: true,
    });
    const hitHV = hitTest(makeScene([flipHV]), 10, 10);
    expect(hitHV?.node).toBe(flipHV);
    expectCloseTo(hitHV!.localX, 90, 1e-9);
    expectCloseTo(hitHV!.localY, 40, 1e-9);
    const hitHV2 = hitTest(makeScene([flipHV]), 90, 40);
    expectCloseTo(hitHV2!.localX, 10, 1e-9);
    expectCloseTo(hitHV2!.localY, 10, 1e-9);
  });

  test("returns the topmost overlapping node (last in z-order)", () => {
    const low = shapeNode("low", { x: 0, y: 0, width: 500, height: 500 });
    const high = shapeNode("high", { x: 100, y: 100, width: 200, height: 200 });
    const scene = makeScene([low, high]);

    const overlap = hitTest(scene, 150, 150);
    expect(overlap?.node).toBe(high);
    expect(overlap?.path).toEqual([high]);
    expect(overlap?.localX).toBe(50);
    expect(overlap?.localY).toBe(50);

    const onlyLow = hitTest(scene, 50, 50);
    expect(onlyLow?.node).toBe(low);
    expect(onlyLow?.localX).toBe(50);
    expect(onlyLow?.localY).toBe(50);
  });

  test("descends into groups, returning group-to-leaf path and child-local coordinates", () => {
    const childA = shapeNode("a", { x: 10, y: 10, width: 20, height: 20 });
    const childB = shapeNode("b", { x: 15, y: 15, width: 20, height: 20 });
    const group = groupNode(
      "g",
      { x: 100, y: 50, width: 100, height: 100 },
      [childA, childB],
    );
    const under = shapeNode("under", {
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    });
    const scene = makeScene([under, group]);

    // Parent (120, 70) → group-local (20, 20) → childB-local (5, 5).
    const hit = hitTest(scene, 120, 70);
    expect(hit).toBeDefined();
    expect(hit!.node).toBe(childB);
    expect(hit!.path).toEqual([group, childB]);
    expect(hit!.path[hit!.path.length - 1]).toBe(hit!.node);
    expectCloseTo(hit!.localX, 5, 1e-9);
    expectCloseTo(hit!.localY, 5, 1e-9);

    // Parent (117, 67) → group-local (17, 17): inside both children, topmost wins.
    const overlap = hitTest(scene, 117, 67);
    expect(overlap?.node).toBe(childB);
    expect(overlap?.path).toEqual([group, childB]);
    expectCloseTo(overlap!.localX, 2, 1e-9);
    expectCloseTo(overlap!.localY, 2, 1e-9);

    // Inside the group box but outside every child: group is not a hit, so the
    // node beneath receives the point in its own local coordinates.
    const through = hitTest(scene, 160, 110);
    expect(through).toBeDefined();
    expect(through!.node).toBe(under);
    expect(through!.path).toEqual([under]);
    expectCloseTo(through!.localX, 160, 1e-9);
    expectCloseTo(through!.localY, 110, 1e-9);
  });

  test("recurses into a rotated group using the group's local space", () => {
    const leaf = shapeNode("leaf", { x: 10, y: 10, width: 20, height: 20 });
    const rotatedGroup = groupNode(
      "rg",
      { x: 100, y: 100, width: 80, height: 40, rotation: 90 },
      [leaf],
    );
    const scene = makeScene([rotatedGroup]);

    // Group-local (20, 20) maps to parent (140, 100); leaf-local is (10, 10).
    const hit = hitTest(scene, 140, 100);
    expect(hit).toBeDefined();
    expect(hit!.node).toBe(leaf);
    expect(hit!.path).toEqual([rotatedGroup, leaf]);
    expectCloseTo(hit!.localX, 10, 1e-9);
    expectCloseTo(hit!.localY, 10, 1e-9);

    // (145, 100) → group-local (20, 15) → leaf-local (10, 5).
    const offAxis = hitTest(scene, 145, 100);
    expect(offAxis?.node).toBe(leaf);
    expectCloseTo(offAxis!.localX, 10, 1e-9);
    expectCloseTo(offAxis!.localY, 5, 1e-9);

    // (140, 92) → group-local (12, 20) → leaf-local (2, 10).
    const inner = hitTest(scene, 140, 92);
    expect(inner?.node).toBe(leaf);
    expectCloseTo(inner!.localX, 2, 1e-9);
    expectCloseTo(inner!.localY, 10, 1e-9);

    // Just past the leaf's group-local x edges (9 and 31) falls through.
    expect(hitTest(scene, 140, 89)).toBeUndefined();
    expect(hitTest(scene, 140, 111)).toBeUndefined();
  });

  test("skips zero-size and non-finite nodes defensively", () => {
    const base = shapeNode("base", { x: 0, y: 0, width: 400, height: 400 });
    const zeroWidth = shapeNode("zeroW", {
      x: 50,
      y: 50,
      width: 0,
      height: 100,
    });
    const zeroHeight = shapeNode("zeroH", {
      x: 50,
      y: 50,
      width: 100,
      height: 0,
    });
    const nanX = shapeNode("nan", {
      x: Number.NaN,
      y: 50,
      width: 100,
      height: 100,
    });
    const infiniteWidth = shapeNode("inf", {
      x: 0,
      y: 0,
      width: Number.POSITIVE_INFINITY,
      height: 100,
    });
    const nanRotation = shapeNode("nanRot", {
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      rotation: Number.NaN,
    });
    const scene = makeScene([
      base,
      zeroWidth,
      zeroHeight,
      nanX,
      infiniteWidth,
      nanRotation,
    ]);
    const hit = hitTest(scene, 75, 75);
    expect(hit?.node).toBe(base);
    expect(hit?.localX).toBe(75);
    expect(hit?.localY).toBe(75);

    expect(
      hitTest(makeScene([zeroWidth, zeroHeight, nanX, infiniteWidth]), 0, 0),
    ).toBeUndefined();
  });

  test("treats non-group node kinds as leaves", () => {
    const picture: ScenePictureNode = {
      id: "pic",
      name: "pic",
      kind: "picture",
      transform: transform({ x: 10, y: 10, width: 50, height: 40 }),
      opacity: 1,
      geometry: "rect",
      image: { part: "ppt/media/image1.png" },
    };
    const connector: SceneConnectorNode = {
      id: "cxn",
      name: "cxn",
      kind: "connector",
      transform: transform({ x: 100, y: 10, width: 80, height: 10 }),
      opacity: 1,
      geometry: "line",
    };
    const scene = makeScene([picture, connector]);
    const picHit = hitTest(scene, 20, 20);
    expect(picHit?.node).toBe(picture);
    expect(picHit?.localX).toBe(10);
    expect(picHit?.localY).toBe(10);
    const cxnHit = hitTest(scene, 150, 15);
    expect(cxnHit?.node).toBe(connector);
    expect(cxnHit?.localX).toBe(50);
    expect(cxnHit?.localY).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// EditableDocument
// ---------------------------------------------------------------------------

describe("EditableDocument", () => {
  test("opens from Uint8Array, Blob and Presentation with clean history", async () => {
    const bytes = await fixtureBytes("transitions.pptx");
    const fromBytes = await EditableDocument.open(bytes);
    const fromBlob = await EditableDocument.open(new Blob([bytes]));
    const presentation = await Presentation.open(bytes);
    const fromPresentation = await EditableDocument.open(presentation);

    expect(fromPresentation.presentation).toBe(presentation);
    for (const doc of [fromBytes, fromBlob, fromPresentation]) {
      expect(doc.isModified()).toBe(false);
      expect(doc.isModified(1)).toBe(false);
      expect(doc.history()).toEqual({
        canUndo: false,
        canRedo: false,
        undoDepth: 0,
        redoDepth: 0,
      });
      expect(await doc.undo(1)).toBeUndefined();
      expect(await doc.redo(1)).toBeUndefined();
      const scene = await doc.scene(1);
      expect(scene.index).toBe(1);
      expect(scene.nodes.length).toBe(8);
    }
  });

  test("hit-tests the transitions fixture through a group and translates a placeholder shape", async () => {
    const doc = await EditableDocument.open(
      await fixtureBytes("transitions.pptx"),
    );
    const scene = await doc.scene(1);

    // Whole-slide tile groups: (100, 100) lands in group 14, child 4.
    const groupHit = await doc.hitTest(1, 100, 100);
    expect(groupHit).toBeDefined();
    expect(groupHit!.node.id).toBe("4");
    expect(groupHit!.path.map((n) => n.id)).toEqual(["14", "4"]);
    expectCloseTo(groupHit!.localX, 100, 1e-9);
    expectCloseTo(groupHit!.localY, 100, 1e-9);

    // Title placeholder ("2") inherits its transform from the layout and has
    // an empty <p:spPr/> in the slide XML.
    const part = doc.presentation.slidePartNames[0]!;
    const originalXml = await doc.presentation.pkg.text(part);
    expect(shapeXfrm(parseXml(originalXml), "2")).toBeUndefined();

    const title0 = findNode(scene, "2");
    expect(title0.transform.x).toBe(160);
    const dx = 20;
    const dy = -10;
    const updated = await doc.translateNode(1, "2", dx, dy);
    const title1 = findNode(updated, "2");
    expect(title1.transform.x).toBeCloseTo(title0.transform.x + dx, 6);
    expect(title1.transform.y).toBeCloseTo(title0.transform.y + dy, 6);
    expect(title1.transform.width).toBeCloseTo(title0.transform.width, 4);
    expect(title1.transform.height).toBeCloseTo(title0.transform.height, 4);
    expect(doc.isModified()).toBe(true);
    expect(doc.isModified(1)).toBe(true);
    expect(doc.isModified(2)).toBe(false);

    const ppemu = scene.pixelsPerEmu;
    const root = parseXml(await doc.presentation.pkg.text(part));
    const spPr = childNamed(topLevelShape(root, "2")!, "spPr")!;
    const xfrm = shapeXfrm(root, "2")!;
    expect(xfrm).toBeDefined();
    // xfrm is written as the first child of spPr (schema order).
    expect(spPr.children[0]).toBe(xfrm);
    expect(
      xfrm.children
        .filter((c) => c.kind === "element")
        .map((c) => c.local),
    ).toEqual(["off", "ext"]);
    const off = childNamed(xfrm, "off")!;
    const ext = childNamed(xfrm, "ext")!;
    // Raw slide XML now carries explicit EMU values for the edited transform.
    expect(attr(off, "x")).toBe(
      String(Math.round((title0.transform.x + dx) / ppemu)),
    );
    expect(attr(off, "y")).toBe(
      String(Math.round((title0.transform.y + dy) / ppemu)),
    );
    expect(attr(off, "x")).toBe(
      String(Math.round((title0.transform.x + dx) * EMU_PER_PX)),
    );
    expect(attr(ext, "cx")).toBe(
      String(Math.round(title0.transform.width / ppemu)),
    );
    expect(attr(ext, "cy")).toBe(
      String(Math.round(title0.transform.height / ppemu)),
    );
    expect(attr(xfrm, "rot")).toBe("0");
    expect(attr(xfrm, "flipH")).toBe("0");
    expect(attr(xfrm, "flipV")).toBe("0");

    // Save and reopen: edits persist in the OPC package.
    const saved = await doc.save();
    expect(saved).toBeInstanceOf(Uint8Array);
    const savedAgain = await doc.save();
    expect(savedAgain.byteLength).toBe(saved.byteLength);

    for (const bytes of [saved, savedAgain]) {
      const reopened = await EditableDocument.open(bytes);
      const reopenedScene = await reopened.scene(1);
      const reopenedTitle = findNode(reopenedScene, "2");
      expect(reopenedTitle.transform.x).toBeCloseTo(title0.transform.x + dx, 3);
      expect(reopenedTitle.transform.y).toBeCloseTo(title0.transform.y + dy, 3);
      expect(reopenedTitle.transform.width).toBeCloseTo(
        title0.transform.width,
        3,
      );
      expect(reopenedTitle.transform.height).toBeCloseTo(
        title0.transform.height,
        3,
      );
      expect(reopened.isModified()).toBe(false);
    }
  });

  test("patches width, height, rotation and flips into the shape xfrm", async () => {
    const doc = await EditableDocument.open(
      await fixtureBytes("transitions.pptx"),
    );
    const scene0 = await doc.scene(2);
    const original = findNode(scene0, "5");
    expect(original.transform).toMatchObject({
      x: 1152,
      y: 0,
      width: 128,
      height: 128,
      rotation: 180,
      flipH: false,
      flipV: false,
    });

    const scene1 = await doc.updateNodeTransform(2, "5", {
      width: 160,
      height: 80,
      rotation: 45,
      flipH: true,
    });
    const updated = findNode(scene1, "5");
    expect(updated.transform.x).toBeCloseTo(1152, 3);
    expect(updated.transform.y).toBeCloseTo(0, 3);
    expect(updated.transform.width).toBeCloseTo(160, 3);
    expect(updated.transform.height).toBeCloseTo(80, 3);
    expect(updated.transform.rotation).toBeCloseTo(45, 5);
    expect(updated.transform.flipH).toBe(true);
    expect(updated.transform.flipV).toBe(false);

    const part = doc.presentation.slidePartNames[1]!;
    let root = parseXml(await doc.presentation.pkg.text(part));
    let xfrm = shapeXfrm(root, "5")!;
    expect(xfrmNumbers(xfrm)).toEqual({
      x: 1152 * EMU_PER_PX,
      y: 0,
      cx: 160 * EMU_PER_PX,
      cy: 80 * EMU_PER_PX,
      rot: 45 * 60000,
      flipH: "1",
      flipV: "0",
    });
    expect(
      xfrm.children
        .filter((c) => c.kind === "element")
        .map((c) => c.local),
    ).toEqual(["off", "ext"]);

    // A patch that names only flipV preserves width/height/rotation/flipH.
    const scene2 = await doc.updateNodeTransform(2, "5", { flipV: true });
    const updated2 = findNode(scene2, "5");
    expect(updated2.transform.width).toBeCloseTo(160, 3);
    expect(updated2.transform.height).toBeCloseTo(80, 3);
    expect(updated2.transform.rotation).toBeCloseTo(45, 5);
    expect(updated2.transform.flipH).toBe(true);
    expect(updated2.transform.flipV).toBe(true);

    root = parseXml(await doc.presentation.pkg.text(part));
    xfrm = shapeXfrm(root, "5")!;
    expect(xfrmNumbers(xfrm)).toEqual({
      x: 1152 * EMU_PER_PX,
      y: 0,
      cx: 160 * EMU_PER_PX,
      cy: 80 * EMU_PER_PX,
      rot: 45 * 60000,
      flipH: "1",
      flipV: "1",
    });
    expect(doc.history().undoDepth).toBe(2);
  });

  test("updates a top-level group xfrm while preserving chOff/chExt order", async () => {
    const doc = await EditableDocument.open(
      await fixtureBytes("transitions.pptx"),
    );
    const scene = await doc.updateNodeTransform(1, "14", {
      x: 40,
      y: 10,
      rotation: 15,
      flipH: true,
    });
    const group = findNode(scene, "14");
    expect(group.kind).toBe("group");
    expect(group.transform).toMatchObject({
      x: 40,
      y: 10,
      width: 1280,
      height: 128,
      rotation: 15,
      flipH: true,
      flipV: false,
    });
    if (group.kind === "group") expect(group.children.length).toBe(10);

    const part = doc.presentation.slidePartNames[0]!;
    const root = parseXml(await doc.presentation.pkg.text(part));
    const xfrm = shapeXfrm(root, "14")!;
    expect(xfrm).toBeDefined();
    expect(
      xfrm.children
        .filter((c) => c.kind === "element")
        .map((c) => c.local),
    ).toEqual(["off", "ext", "chOff", "chExt"]);
    expect(attr(childNamed(xfrm, "off"), "x")).toBe(
      String(Math.round(40 * EMU_PER_PX)),
    );
    expect(attr(childNamed(xfrm, "off"), "y")).toBe(
      String(Math.round(10 * EMU_PER_PX)),
    );
    expect(attr(childNamed(xfrm, "ext"), "cx")).toBe(
      String(Math.round(1280 * EMU_PER_PX)),
    );
    expect(attr(childNamed(xfrm, "ext"), "cy")).toBe(
      String(Math.round(128 * EMU_PER_PX)),
    );
    expect(attr(xfrm, "rot")).toBe("900000");
    expect(attr(xfrm, "flipH")).toBe("1");
    expect(attr(xfrm, "flipV")).toBe("0");
    // Child coordinate space is preserved untouched.
    const chOff = childNamed(xfrm, "chOff")!;
    const chExt = childNamed(xfrm, "chExt")!;
    expect(attr(chOff, "x")).toBe("0");
    expect(attr(chOff, "y")).toBe("0");
    expect(attr(chExt, "cx")).toBe("11867740");
    expect(attr(chExt, "cy")).toBe("1186774");
  });

  test("rejects invalid patches, bad indices and non-top-level ids without side effects", async () => {
    const doc = await EditableDocument.open(
      await fixtureBytes("transitions.pptx"),
    );
    await doc.scene(1);
    const part = doc.presentation.slidePartNames[0]!;
    const originalXml = await doc.presentation.pkg.text(part);

    await expect(doc.updateNodeTransform(0, "2", { x: 1 })).rejects.toThrow(
      /out of range/,
    );
    await expect(doc.updateNodeTransform(6, "2", { x: 1 })).rejects.toThrow(
      /out of range/,
    );
    await expect(
      doc.updateNodeTransform(1, "does-not-exist", { x: 1 }),
    ).rejects.toThrow(/Unknown top-level node id/);
    // "4" exists only as a child of top-level group "14".
    await expect(doc.updateNodeTransform(1, "4", { x: 1 })).rejects.toThrow(
      /Unknown top-level node id/,
    );
    // Width/height zero and negative are rejected.
    await expect(doc.updateNodeTransform(1, "2", { width: 0 })).rejects.toThrow(
      /width/,
    );
    await expect(
      doc.updateNodeTransform(1, "2", { width: -10 }),
    ).rejects.toThrow(/width/);
    await expect(
      doc.updateNodeTransform(1, "2", { height: 0 }),
    ).rejects.toThrow(/height/);
    await expect(
      doc.updateNodeTransform(1, "2", { height: -1 }),
    ).rejects.toThrow(/height/);
    // Non-finite / mistyped values are rejected.
    await expect(
      doc.updateNodeTransform(1, "2", { x: Number.NaN }),
    ).rejects.toThrow(/finite/);
    await expect(
      doc.updateNodeTransform(1, "2", { rotation: Number.POSITIVE_INFINITY }),
    ).rejects.toThrow(/finite/);
    await expect(
      doc.updateNodeTransform(1, "2", { flipH: "yes" as unknown as boolean }),
    ).rejects.toThrow(/boolean/);
    await expect(
      doc.translateNode(1, "2", Number.NaN, 0),
    ).rejects.toThrow(/finite/);

    expect(doc.history()).toEqual({
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
    });
    expect(doc.isModified()).toBe(false);
    expect(await doc.presentation.pkg.text(part)).toBe(originalXml);
  });

  test("supports undo/redo with modification tracking and clears redo on new edits", async () => {
    const doc = await EditableDocument.open(
      await fixtureBytes("transitions.pptx"),
    );
    const part = doc.presentation.slidePartNames[0]!;
    const originalXml = await doc.presentation.pkg.text(part);
    const scene0 = await doc.scene(1);
    const t0 = findNode(scene0, "2").transform;

    expect(doc.isModified()).toBe(false);
    expect(doc.history()).toEqual({
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
    });

    // Edit 1: move.
    const s1 = await doc.updateNodeTransform(1, "2", { x: 200, y: 140 });
    expect(findNode(s1, "2").transform).toMatchObject({
      x: 200,
      y: 140,
      rotation: 0,
    });
    expect(doc.isModified()).toBe(true);
    expect(doc.isModified(1)).toBe(true);
    expect(doc.isModified(2)).toBe(false);
    expect(doc.history()).toEqual({
      canUndo: true,
      canRedo: false,
      undoDepth: 1,
      redoDepth: 0,
    });

    // Edit 2: rotate on top of edit 1.
    const s2 = await doc.updateNodeTransform(1, "2", { rotation: 30 });
    expect(findNode(s2, "2").transform).toMatchObject({
      x: 200,
      y: 140,
      rotation: 30,
    });
    expect(doc.history()).toEqual({
      canUndo: true,
      canRedo: false,
      undoDepth: 2,
      redoDepth: 0,
    });
    let root = parseXml(await doc.presentation.pkg.text(part));
    expect(attr(shapeXfrm(root, "2"), "rot")).toBe("1800000");

    // Undo 2 → state after edit 1.
    const u1 = await doc.undo(1);
    expect(u1).toBeDefined();
    expect(findNode(u1!, "2").transform).toMatchObject({
      x: 200,
      y: 140,
      rotation: 0,
    });
    expect(doc.isModified()).toBe(true);
    expect(doc.history()).toEqual({
      canUndo: true,
      canRedo: true,
      undoDepth: 1,
      redoDepth: 1,
    });
    root = parseXml(await doc.presentation.pkg.text(part));
    expect(attr(shapeXfrm(root, "2"), "rot")).toBe("0");

    // Undo 1 → original XML restored verbatim; slide is unmodified again.
    const u2 = await doc.undo(1);
    expect(u2).toBeDefined();
    const restored = findNode(u2!, "2").transform;
    expect(restored.x).toBeCloseTo(t0.x, 6);
    expect(restored.y).toBeCloseTo(t0.y, 6);
    expect(restored.rotation).toBe(0);
    expect(await doc.presentation.pkg.text(part)).toBe(originalXml);
    expect(doc.isModified()).toBe(false);
    expect(doc.isModified(1)).toBe(false);
    expect(doc.history()).toEqual({
      canUndo: false,
      canRedo: true,
      undoDepth: 0,
      redoDepth: 2,
    });
    expect(await doc.undo(1)).toBeUndefined();

    // Redo restores edit 1, then edit 2.
    const r1 = await doc.redo(1);
    expect(findNode(r1!, "2").transform).toMatchObject({
      x: 200,
      y: 140,
      rotation: 0,
    });
    expect(doc.isModified()).toBe(true);
    const r2 = await doc.redo(1);
    expect(findNode(r2!, "2").transform).toMatchObject({
      x: 200,
      y: 140,
      rotation: 30,
    });
    expect(doc.history()).toEqual({
      canUndo: true,
      canRedo: false,
      undoDepth: 2,
      redoDepth: 0,
    });
    expect(await doc.redo(1)).toBeUndefined();
    await expect(doc.undo(6)).rejects.toThrow(/out of range/);

    // New edit after an undo discards the redo stack.
    await doc.undo(1);
    expect(doc.history()).toEqual({
      canUndo: true,
      canRedo: true,
      undoDepth: 1,
      redoDepth: 1,
    });
    expect(doc.history().redoDepth).toBe(1);
    const s3 = await doc.updateNodeTransform(1, "2", { width: 640 });
    expect(doc.history()).toEqual({
      canUndo: true,
      canRedo: false,
      undoDepth: 2,
      redoDepth: 0,
    });
    expect(findNode(s3, "2").transform.width).toBeCloseTo(640, 3);
    expect(findNode(s3, "2").transform.x).toBeCloseTo(200, 4);
    expect(await doc.redo(1)).toBeUndefined();
  });

  test("keeps a single document-wide history across slides", async () => {
    const doc = await EditableDocument.open(
      await fixtureBytes("transitions.pptx"),
    );
    const a = findNode(await doc.scene(1), "2");
    const b = findNode(await doc.scene(2), "5");
    await doc.updateNodeTransform(1, "2", { x: a.transform.x + 10 });
    await doc.updateNodeTransform(2, "5", { y: b.transform.y + 20 });
    expect(doc.isModified(1)).toBe(true);
    expect(doc.isModified(2)).toBe(true);
    expect(doc.history().undoDepth).toBe(2);

    const u2 = await doc.undo(2);
    expect(u2?.index).toBe(2);
    expect(findNode(u2!, "5").transform.y).toBeCloseTo(b.transform.y, 4);
    expect(doc.isModified(2)).toBe(false);
    expect(doc.isModified(1)).toBe(true);

    const u1 = await doc.undo(1);
    expect(u1?.index).toBe(1);
    expect(findNode(u1!, "2").transform.x).toBeCloseTo(a.transform.x, 4);
    expect(doc.isModified()).toBe(false);

    const r1 = await doc.redo(1);
    expect(r1?.index).toBe(1);
    expect(findNode(r1!, "2").transform.x).toBeCloseTo(a.transform.x + 10, 3);
    const r2 = await doc.redo(2);
    expect(r2?.index).toBe(2);
    expect(findNode(r2!, "5").transform.y).toBeCloseTo(b.transform.y + 20, 3);
  });

  test("save is lossless for untouched parts and round-trips the edited part", async () => {
    const originalBytes = await fixtureBytes("transitions.pptx");
    const doc = await EditableDocument.open(originalBytes);
    const modifiedPart = doc.presentation.slidePartNames[0]!;
    const untouchedSlidePart = doc.presentation.slidePartNames[1]!;
    await doc.updateNodeTransform(1, "2", { x: 200, y: 150 });

    const saved = await doc.save();
    const originalPkg = OpcPackage.open(originalBytes);
    const savedPkg = OpcPackage.open(saved);

    // Same part names in the same order.
    expect(savedPkg.partNames()).toEqual(originalPkg.partNames());

    // Every untouched part decodes to the exact same bytes as the original.
    for (const part of originalPkg.partNames()) {
      if (part === modifiedPart) continue;
      const before = await originalPkg.bytes(part);
      const after = await savedPkg.bytes(part);
      expect(after.byteLength).toBe(before.byteLength);
      expect(after).toEqual(before);
    }

    // The raw stored (compressed) bytes of untouched parts are reused verbatim.
    expect(savedPkg.zip.compressedBytes(untouchedSlidePart)).toEqual(
      originalPkg.zip.compressedBytes(untouchedSlidePart),
    );
    const storedEntry = savedPkg.zip.byName.get(untouchedSlidePart);
    const originalEntry = originalPkg.zip.byName.get(untouchedSlidePart);
    expect(storedEntry?.method).toBe(originalEntry?.method);
    expect(storedEntry?.crc32).toBe(originalEntry?.crc32);

    // The modified slide part is re-serialized XML with the new transform.
    const originalSlideText = await originalPkg.text(modifiedPart);
    const savedSlideText = await savedPkg.text(modifiedPart);
    expect(savedSlideText).not.toBe(originalSlideText);
    const root = parseXml(savedSlideText);
    expect(xfrmNumbers(shapeXfrm(root, "2")!)).toEqual({
      x: 200 * EMU_PER_PX,
      y: 150 * EMU_PER_PX,
      cx: 960 * EMU_PER_PX,
      cy: Math.round(250.66666666666669 * EMU_PER_PX),
      rot: 0,
      flipH: "0",
      flipV: "0",
    });

    // Reopening the saved package shows the edit.
    const reopened = await EditableDocument.open(saved);
    const scene = await reopened.scene(1);
    expect(findNode(scene, "2").transform.x).toBeCloseTo(200, 4);
    expect(findNode(scene, "2").transform.y).toBeCloseTo(150, 4);
    expect(reopened.isModified()).toBe(false);
  });

  test("previewTransform mutates only the cached scene until committed", async () => {
    const doc = await EditableDocument.open(
      await fixtureBytes("transitions.pptx"),
    );
    const scene = await doc.scene(2);
    const part = doc.presentation.slidePartNames[1]!;
    const xmlBefore = await doc.presentation.pkg.text(part);
    const node = findNode(scene, "5");

    const preview = doc.previewTransform(2, "5", {
      x: 1000,
      y: 50,
      width: 200,
      rotation: 45,
      flipH: true,
    });
    expect(preview).toBe(scene);
    expect(await doc.scene(2)).toBe(scene);
    expect(node.transform).toMatchObject({
      x: 1000,
      y: 50,
      width: 200,
      height: 128,
      rotation: 45,
      flipH: true,
      flipV: false,
    });
    // No XML, history or modification state changes from a preview.
    expect(doc.isModified()).toBe(false);
    expect(doc.history()).toEqual({
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
    });
    expect(await doc.presentation.pkg.text(part)).toBe(xmlBefore);

    // Non-finite numbers are ignored; width/height clamp to >= 0.
    doc.previewTransform(2, "5", {
      x: Number.NaN,
      y: Number.POSITIVE_INFINITY,
      width: -25,
      height: -5,
      rotation: Number.NaN,
      flipH: "yes" as unknown as boolean,
    });
    expect(node.transform).toMatchObject({
      x: 1000,
      y: 50,
      width: 0,
      height: 0,
      rotation: 45,
      flipH: true,
      flipV: false,
    });
    // Restore size before committing.
    doc.previewTransform(2, "5", { width: 200, height: 128 });

    expect(() => doc.previewTransform(2, "missing", { x: 1 })).toThrow(
      /Unknown top-level node id/,
    );
    expect(() => doc.previewTransform(3, "5", { x: 1 })).toThrow(
      /not loaded/,
    );

    // Commit builds on the previewed cached transform (x/y/w/rot/flipH) and
    // patches height; the returned scene is a fresh rebuild.
    const committed = await doc.updateNodeTransform(2, "5", { height: 64 });
    expect(committed).not.toBe(scene);
    const updated = findNode(committed, "5");
    expect(updated.transform.x).toBeCloseTo(1000, 3);
    expect(updated.transform.y).toBeCloseTo(50, 3);
    expect(updated.transform.width).toBeCloseTo(200, 3);
    expect(updated.transform.height).toBeCloseTo(64, 3);
    expect(updated.transform.rotation).toBeCloseTo(45, 5);
    expect(updated.transform.flipH).toBe(true);
    expect(updated.transform.flipV).toBe(false);

    const root = parseXml(await doc.presentation.pkg.text(part));
    expect(xfrmNumbers(shapeXfrm(root, "5")!)).toEqual({
      x: 1000 * EMU_PER_PX,
      y: 50 * EMU_PER_PX,
      cx: 200 * EMU_PER_PX,
      cy: 64 * EMU_PER_PX,
      rot: 45 * 60000,
      flipH: "1",
      flipV: "0",
    });
    expect(doc.isModified()).toBe(true);
    expect(doc.history().undoDepth).toBe(1);

    // Undo restores the original XML: the preview never leaked into history.
    const undone = await doc.undo(2);
    expect(findNode(undone!, "5").transform).toMatchObject({
      x: 1152,
      y: 0,
      width: 128,
      height: 128,
      rotation: 180,
      flipH: false,
      flipV: false,
    });
    expect(await doc.presentation.pkg.text(part)).toBe(xmlBefore);
  });

  test.skipIf(!mahcExists)(
    "MAHC slide 2: hit-tests a text shape center and rebuilds its layout on resize",
    async () => {
      const measurer: TextMeasurer = {
        measure: (text, font) => text.length * font.fontSize * 0.5,
      };
      const doc = await EditableDocument.open(await loadMahcBytes(), {
        measurer,
      });
      const scene0 = await doc.scene(2);

      const titleNode = scene0.nodes.find((n) => n.id === "101");
      expect(titleNode?.kind).toBe("shape");
      const shape0 = titleNode as SceneShapeNode;
      expect(shape0.name).toContain("101");
      const text0 = shape0.text!;
      expect(
        text0.paragraphs
          .map((p) => p.runs.map((r) => r.text).join(""))
          .join(""),
      ).toBe("LITTLE PREACHER");

      // Known shape center hit returns that shape with local center coords.
      const centerX = shape0.transform.x + shape0.transform.width / 2;
      const centerY = shape0.transform.y + shape0.transform.height / 2;
      const hit = await doc.hitTest(2, centerX, centerY);
      expect(hit).toBeDefined();
      expect(hit!.node).toBe(shape0);
      expect(hit!.node.id).toBe("101");
      expect(hit!.path).toEqual([shape0]);
      expect(hit!.path[hit!.path.length - 1]).toBe(hit!.node);
      expectCloseTo(hit!.localX, shape0.transform.width / 2, 1e-6);
      expectCloseTo(hit!.localY, shape0.transform.height / 2, 1e-6);

      const layout0 = text0.layout;
      expect(layout0).toBeDefined();

      // Shrink the text box by 120 px: text layout is recomputed for the new width.
      const width0 = shape0.transform.width;
      const newWidth = width0 - 120;
      const scene1 = await doc.updateNodeTransform(2, "101", {
        width: newWidth,
      });
      const shape1 = findNode(scene1, "101") as SceneShapeNode;
      expect(shape1.transform.width).toBeCloseTo(newWidth, 3);
      const layout1 = shape1.text?.layout;
      expect(layout1).toBeDefined();
      expect(layout1).not.toBe(layout0);
      expect(layout1!.contentWidth).toBeCloseTo(
        layout0!.contentWidth - 120,
        2,
      );
      expect(layout1!.lines.length).toBeGreaterThan(0);

      // XML roundtrip: ext cx carries the new width; other fields preserved.
      const part = doc.presentation.slidePartNames[1]!;
      const root = parseXml(await doc.presentation.pkg.text(part));
      const nums = xfrmNumbers(shapeXfrm(root, "101")!);
      const ppemu = scene0.pixelsPerEmu;
      expect(nums.cx).toBe(Math.round(newWidth / ppemu));
      expect(nums.cy).toBe(Math.round(shape0.transform.height / ppemu));
      expect(nums.x).toBe(Math.round(shape0.transform.x / ppemu));
      expect(nums.y).toBe(Math.round(shape0.transform.y / ppemu));
      expect(nums.rot).toBe(0);
      expect(nums.flipH).toBe("0");
      expect(nums.flipV).toBe("0");

      // Reopen from saved bytes: the resized text shape persists and lays out.
      const saved = await doc.save();
      const reopened = await EditableDocument.open(saved, { measurer });
      const reopenedScene = await reopened.scene(2);
      const reopenedShape = findNode(reopenedScene, "101") as SceneShapeNode;
      expect(reopenedShape.transform.width).toBeCloseTo(newWidth, 3);
      expect(reopenedShape.text?.layout).toBeDefined();
      expect(reopenedShape.text!.layout!.contentWidth).toBeCloseTo(
        layout0!.contentWidth - 120,
        2,
      );
    },
  );

  test.skipIf(!mahcExists)(
    "MAHC slide 27: updates a table graphicFrame p:xfrm in place",
    async () => {
      const doc = await EditableDocument.open(await loadMahcBytes());
      const scene0 = await doc.scene(27);
      const table0 = scene0.nodes.find((n) => n.kind === "table");
      expect(table0).toBeDefined();
      expect(table0!.id).toBe("284");

      const newX = 70.5;
      const newY = 120.25;
      const scene1 = await doc.updateNodeTransform(27, "284", {
        x: newX,
        y: newY,
        rotation: 20,
        flipV: true,
        width: 900,
      });
      const updated = findNode(scene1, "284");
      expect(updated.kind).toBe("table");
      expect(updated.transform.x).toBeCloseTo(newX, 3);
      expect(updated.transform.y).toBeCloseTo(newY, 3);
      expect(updated.transform.rotation).toBeCloseTo(20, 5);
      expect(updated.transform.flipV).toBe(true);
      expect(updated.transform.flipH).toBe(false);

      const part = doc.presentation.slidePartNames[26]!;
      const root = parseXml(await doc.presentation.pkg.text(part));
      const frame = topLevelShape(root, "284")!;
      expect(frame.local).toBe("graphicFrame");
      // p:xfrm is a direct child of p:graphicFrame in schema order.
      const xfrm = shapeXfrm(root, "284")!;
      expect(xfrm.local).toBe("xfrm");
      expect(childNamed(frame, "xfrm")).toBe(xfrm);
      expect(
        xfrm.children
          .filter((c) => c.kind === "element")
          .map((c) => c.local),
      ).toEqual(["off", "ext"]);
      expect(attr(childNamed(xfrm, "off"), "x")).toBe(
        String(Math.round(newX * EMU_PER_PX)),
      );
      expect(attr(childNamed(xfrm, "off"), "y")).toBe(
        String(Math.round(newY * EMU_PER_PX)),
      );
      // Table scene size derives from tblGrid, but the written ext reflects the patch.
      expect(attr(childNamed(xfrm, "ext"), "cx")).toBe(
        String(Math.round(900 * EMU_PER_PX)),
      );
      expect(attr(xfrm, "rot")).toBe("1200000");
      expect(attr(xfrm, "flipV")).toBe("1");
      expect(attr(xfrm, "flipH")).toBe("0");
    },
  );

  test.skipIf(!mahcExists)(
    "MAHC slide 2 updateNodeTransform perf smoke",
    async () => {
      const doc = await EditableDocument.open(await loadMahcBytes());
      const scene = await doc.scene(2);
      const node = findNode(scene, "101");
      const startX = node.transform.x;
      const startY = node.transform.y;

      const t0 = performance.now();
      const updated = await doc.updateNodeTransform(2, "101", {
        x: startX + 12,
        y: startY + 8,
        rotation: 5,
      });
      const firstMs = performance.now() - t0;
      console.log(
        `[perf] MAHC slide 2 updateNodeTransform: ${firstMs.toFixed(2)} ms (budget 1000 ms)`,
      );
      expect(firstMs).toBeLessThan(1000);
      const moved = findNode(updated, "101");
      expect(moved.transform.x).toBeCloseTo(startX + 12, 2);
      expect(moved.transform.y).toBeCloseTo(startY + 8, 2);
      expect(moved.transform.rotation).toBeCloseTo(5, 5);

      // Second commit reuses the cached parsed XML root.
      const t1 = performance.now();
      const second = await doc.updateNodeTransform(2, "101", { x: startX });
      const secondMs = performance.now() - t1;
      console.log(
        `[perf] MAHC slide 2 second updateNodeTransform: ${secondMs.toFixed(2)} ms`,
      );
      expect(secondMs).toBeLessThan(1000);
      expect(findNode(second, "101").transform.x).toBeCloseTo(startX, 2);
      expect(doc.history().undoDepth).toBe(2);
    },
  );
});

