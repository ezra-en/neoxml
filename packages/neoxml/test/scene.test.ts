import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Presentation } from "../src/index.ts";
import { SceneBuilder, buildSlideScene } from "../src/scene/build.ts";
import {
  parseHexColor,
  resolveColorElement,
} from "../src/scene/color.ts";
import type {
  Paint,
  RGBA,
  SceneNode,
  ScenePictureNode,
  SceneShapeNode,
  SceneText,
  SlideScene,
  TextMeasurer,
} from "../src/scene/types.ts";
import { parseXml, childNamed } from "../src/xml/parse.ts";

const EMU_PER_PX = 9525;

const simpleMeasurer: TextMeasurer = {
  measure: (text, font) => text.length * font.fontSize * 0.5,
};

function fixturePath(name: string): string {
  return join(import.meta.dir, "fixtures", name);
}

const MAHC_PATH = join(
  import.meta.dir,
  "../../../../16-slides-compat/MAHC Template (1).pptx",
);

async function openFixture(name: string): Promise<Presentation> {
  const bytes = new Uint8Array(await Bun.file(fixturePath(name)).arrayBuffer());
  return Presentation.open(bytes);
}

let mahcPromise: Promise<Presentation> | undefined;
function loadMahc(): Promise<Presentation> {
  if (!mahcPromise) {
    mahcPromise = (async () => {
      const bytes = new Uint8Array(
        await Bun.file(MAHC_PATH).arrayBuffer(),
      );
      return Presentation.open(bytes);
    })();
  }
  return mahcPromise;
}

interface MahcData {
  pres: Presentation;
  scenes: SlideScene[];
  buildMs: number;
}

let mahcDataPromise: Promise<MahcData> | undefined;
function loadMahcData(): Promise<MahcData> {
  if (!mahcDataPromise) {
    mahcDataPromise = (async () => {
      const pres = await loadMahc();
      const t0 = performance.now();
      const scenes = await new SceneBuilder(pres).buildAll();
      const buildMs = performance.now() - t0;
      return { pres, scenes, buildMs };
    })();
  }
  return mahcDataPromise;
}

function flattenNodes(nodes: readonly SceneNode[]): SceneNode[] {
  const out: SceneNode[] = [];
  const visit = (list: readonly SceneNode[]) => {
    for (const node of list) {
      out.push(node);
      if (node.kind === "group") visit(node.children);
    }
  };
  visit(nodes);
  return out;
}

function expectClose(actual: number, expected: number, tolerance = 0.05): void {
  expect(Number.isFinite(actual)).toBe(true);
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

function expectRGBA(
  actual: RGBA | undefined,
  expected: readonly [number, number, number, number?],
  tolerance = 0.5,
): void {
  expect(actual).toBeDefined();
  if (!actual) return;
  expect(Math.abs(actual.r - expected[0])).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.g - expected[1])).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.b - expected[2])).toBeLessThanOrEqual(tolerance);
  const alpha = expected[3] ?? 1;
  expect(Math.abs(actual.a - alpha)).toBeLessThanOrEqual(0.001);
}

function expectSolidPaint(
  paint: Paint | undefined,
  r: number,
  g: number,
  b: number,
  a = 1,
  tolerance = 0.5,
): void {
  expect(paint?.type).toBe("solid");
  if (paint?.type !== "solid") return;
  expectRGBA(paint.color, [r, g, b, a], tolerance);
}

function findShapeWithText(
  scene: SlideScene,
  needle: string,
): SceneShapeNode {
  const shapes = flattenNodes(scene.nodes).filter(
    (n): n is SceneShapeNode => n.kind === "shape" && n.text !== undefined,
  );
  const found = shapes.find((shape) =>
    shape.text!.paragraphs.some((p) =>
      p.runs.some((run) => run.text.includes(needle)),
    ),
  );
  if (!found) throw new Error(`No shape found containing text "${needle}"`);
  return found;
}

function checkFiniteTransform(
  transform: {
    x: number;
    y: number;
    width: number;
    height: number;
    rotation: number;
  },
  label: string,
): void {
  for (const key of ["x", "y", "width", "height", "rotation"] as const) {
    expect(Number.isFinite(transform[key]), `${label}.${key}`).toBe(true);
  }
  expect(transform.width, `${label}.width >= 0`).toBeGreaterThanOrEqual(0);
  expect(transform.height, `${label}.height >= 0`).toBeGreaterThanOrEqual(0);
}

function checkTextFinite(text: SceneText, label: string): void {
  for (const [i, paragraph] of text.paragraphs.entries()) {
    expect(paragraph.runs.length).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(paragraph.marginLeft)).toBe(true);
    expect(Number.isFinite(paragraph.indent)).toBe(true);
    expect(Number.isFinite(paragraph.spaceBefore)).toBe(true);
    expect(Number.isFinite(paragraph.spaceAfter)).toBe(true);
    if (paragraph.lineSpacing) {
      expect(Number.isFinite(paragraph.lineSpacing.value)).toBe(true);
    }
    for (const [j, run] of paragraph.runs.entries()) {
      expect(
        Number.isFinite(run.fontSize),
        `${label} p${i} r${j} fontSize`,
      ).toBe(true);
      expect(run.fontSize).toBeGreaterThanOrEqual(0);
      expect(run.fontFamily.length).toBeGreaterThan(0);
      expectRGBA(run.color, [run.color.r, run.color.g, run.color.b, run.color.a]);
    }
  }
  const { insets } = text;
  for (const key of ["left", "top", "right", "bottom"] as const) {
    expect(Number.isFinite(insets[key])).toBe(true);
  }
  if (text.layout) {
    expect(Number.isFinite(text.layout.totalHeight)).toBe(true);
    for (const line of text.layout.lines) {
      expect(Number.isFinite(line.x)).toBe(true);
      expect(Number.isFinite(line.y)).toBe(true);
      expect(Number.isFinite(line.width)).toBe(true);
      expect(Number.isFinite(line.height)).toBe(true);
      for (const run of line.runs) {
        expect(Number.isFinite(run.x)).toBe(true);
        expect(Number.isFinite(run.width)).toBe(true);
        expect(Number.isFinite(run.baselineY)).toBe(true);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Color helpers
// ---------------------------------------------------------------------------

describe("color resolution", () => {
  test("parses hex, resolves scheme colors and applies transforms", () => {
    expect(parseHexColor("01283D")).toEqual({ r: 1, g: 40, b: 61, a: 1 });
    expect(parseHexColor("#FFFFFF")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseHexColor("nope")).toBeUndefined();

    const ctx = {
      colors: {
        dk1: { r: 1, g: 40, b: 61, a: 1 },
        lt1: { r: 255, g: 255, b: 255, a: 1 },
      },
      clrMap: { tx1: "dk1", bg1: "lt1" },
    };

    const scheme = parseXml(
      '<a:solidFill><a:schemeClr val="tx1"/></a:solidFill>',
    );
    const schemeEl = childNamed(scheme, "schemeClr");
    expect(resolveColorElement(schemeEl, ctx)).toEqual({
      r: 1,
      g: 40,
      b: 61,
      a: 1,
    });

    const lum = parseXml(
      '<a:srgbClr val="000000"><a:lumOff val="50000"/></a:srgbClr>',
    );
    expectRGBA(resolveColorElement(lum, ctx), [128, 128, 128, 1], 1);

    const shade = parseXml(
      '<a:srgbClr val="FF0000"><a:shade val="50000"/></a:srgbClr>',
    );
    expectRGBA(resolveColorElement(shade, ctx), [128, 0, 0, 1], 1);

    const tint = parseXml(
      '<a:srgbClr val="000000"><a:tint val="50000"/></a:srgbClr>',
    );
    expectRGBA(resolveColorElement(tint, ctx), [128, 128, 128, 1], 1);

    const alpha = parseXml(
      '<a:srgbClr val="FFFFFF"><a:alpha val="50000"/></a:srgbClr>',
    );
    expectRGBA(resolveColorElement(alpha, ctx), [255, 255, 255, 0.5], 1);

    const sys = parseXml('<a:sysClr val="window" lastClr="FFB500"/>');
    expectRGBA(resolveColorElement(sys, ctx), [255, 181, 0, 1], 0.01);
  });
});

// ---------------------------------------------------------------------------
// transitions.pptx
// ---------------------------------------------------------------------------

describe("SceneBuilder on transitions.pptx", () => {
  test("slide 1: inherited placeholder transforms, text styles, groups and theme fills", async () => {
    const pres = await openFixture("transitions.pptx");
    const scene = await buildSlideScene(pres, 1);

    expect(scene.index).toBe(1);
    expectClose(scene.width, 1280, 0.001);
    expectClose(scene.height, 720, 0.001);
    expectClose(scene.pixelsPerEmu, 1 / EMU_PER_PX, 1e-12);
    expectSolidPaint(scene.background.fill, 255, 255, 255, 1);
    expect(scene.background.image).toBeUndefined();
    expect(scene.warnings).toEqual([]);

    const title = scene.nodes.find((n) => n.name === "Title 1");
    expect(title?.kind).toBe("shape");
    if (!title || title.kind !== "shape") throw new Error("missing title");
    expectClose(title.transform.x, 1524000 / EMU_PER_PX, 0.01); // 160
    expectClose(title.transform.y, 1122363 / EMU_PER_PX, 0.01);
    expectClose(title.transform.width, 9144000 / EMU_PER_PX, 0.01); // 960
    expectClose(title.transform.height, 2387600 / EMU_PER_PX, 0.01);
    expect(title.transform.rotation).toBe(0);
    expect(title.transform.flipH).toBe(false);
    expect(title.transform.flipV).toBe(false);
    expect(title.fill).toEqual({ type: "none" });
    expect(title.text).toBeDefined();
    const titleText = title.text!;
    const titlePara = titleText.paragraphs[0]!;
    expect(titlePara.align).toBe("center");
    expect(titlePara.runs.length).toBeGreaterThanOrEqual(1);
    expect(titlePara.runs[0]!.text).toBe("");
    expectClose(titlePara.runs[0]!.fontSize, 60 * (96 / 72), 0.01); // 80px
    expect(titlePara.runs[0]!.fontFamily).toBe("Aptos Display");
    expect(titlePara.runs[0]!.color).toEqual({ r: 0, g: 0, b: 0, a: 1 });
    expect(titlePara.lineSpacing).toEqual({ type: "percent", value: 0.9 });
    expect(titleText.anchor).toBe("bottom");
    expect(titleText.wrap).toBe(true);
    expectClose(titleText.insets.left, 9.6, 0.001);
    expectClose(titleText.insets.top, 4.8, 0.001);
    expectClose(titleText.insets.right, 9.6, 0.001);
    expectClose(titleText.insets.bottom, 4.8, 0.001);
    expect(title.clipToBox).toBeUndefined();

    const subtitle = scene.nodes.find((n) => n.name === "Subtitle 2");
    expect(subtitle?.kind).toBe("shape");
    if (!subtitle || subtitle.kind !== "shape")
      throw new Error("missing subtitle");
    expectClose(subtitle.transform.x, 1524000 / EMU_PER_PX, 0.01);
    expectClose(subtitle.transform.y, 3602038 / EMU_PER_PX, 0.01);
    expectClose(subtitle.transform.width, 9144000 / EMU_PER_PX, 0.01);
    expectClose(subtitle.transform.height, 1655762 / EMU_PER_PX, 0.01);
    const subtitlePara = subtitle.text!.paragraphs[0]!;
    expect(subtitlePara.align).toBe("center");
    expect(subtitlePara.marginLeft).toBe(0);
    expect(subtitlePara.indent).toBe(0);
    expect(subtitlePara.bullet).toBeUndefined();
    expectClose(subtitlePara.runs[0]!.fontSize, 24 * (96 / 72), 0.01); // 32px
    expect(subtitlePara.runs[0]!.fontFamily).toBe("Aptos");
    expectClose(subtitlePara.spaceBefore, 10 * (96 / 72), 0.01);
    expect(subtitle.text!.anchor).toBe("top");

    const groups = scene.nodes.filter((n) => n.kind === "group");
    expect(groups.length).toBe(6);
    for (const [i, group] of groups.entries()) {
      if (group.kind !== "group") continue;
      expect(group.transform.width).toBeCloseTo(1280, 5);
      expect(group.transform.height).toBeCloseTo(128, 5);
      expectClose(group.transform.y, i * 128, 0.01);
      expect(group.children.length).toBe(10);
      for (const child of group.children) {
        expect(child.kind).toBe("shape");
        checkFiniteTransform(child.transform, `${group.name}/${child.name}`);
        // Children were remapped from the group's child space (11867740 x
        // 1186774 EMU) into its 1280 x 128 px local box.
        expectClose(child.transform.width, 128, 0.01);
        expectClose(child.transform.height, 128, 0.01);
        expect(child.transform.x).toBeGreaterThanOrEqual(-0.01);
        expect(child.transform.y).toBeGreaterThanOrEqual(-0.01);
        expect(
          child.transform.x + child.transform.width,
        ).toBeLessThanOrEqual(1280.01);
        expect(
          child.transform.y + child.transform.height,
        ).toBeLessThanOrEqual(128.01);
        if (child.kind === "shape") {
          expect(child.fill.type).toBe("solid");
        }
      }
    }

    const group13 = groups[0]!;
    if (group13.kind !== "group") throw new Error("expected group");
    expect(group13.name).toBe("Group 13");
    expect(group13.transform.x).toBeCloseTo(0, 5);
    expect(group13.transform.y).toBeCloseTo(0, 5);
    expectClose(group13.children[0]!.transform.x, 0, 0.01);
    expectClose(group13.children[1]!.transform.x, 128, 0.01);
    expectClose(group13.children[9]!.transform.x, 1152, 0.01);
    expect(groups[1]!.transform.flipH).toBe(true);

    const rect3 = group13.children[0]!;
    const rect4 = group13.children[1]!;
    if (rect3.kind !== "shape" || rect4.kind !== "shape")
      throw new Error("expected shapes in group");
    // p:style/a:fillRef idx=1 -> theme fillStyleLst[0] (solidFill phClr) with
    // fillRef color substitution: accent1 for Rectangle 3, lt1 for Rectangle 4.
    expectSolidPaint(rect3.fill, 0x15, 0x60, 0x82); // accent1 = 156082
    expectSolidPaint(rect4.fill, 255, 255, 255); // lt1 (sysClr lastClr)
    expect(rect3.stroke).toBeDefined();
    expect(rect3.stroke!.width).toBeCloseTo(2, 5); // lnStyleLst[1] w=19050
    expect(rect3.stroke!.cap).toBe("butt");
    expect(rect3.stroke!.join).toBe("miter");
    // lnRef shade 15000 applied to accent1.
    expectSolidPaint(rect3.stroke!.paint, 0x15 * 0.15, 0x60 * 0.15, 0x82 * 0.15, 1, 1);
    expect(rect3.text).toBeDefined();
  });

  test("builds all 5 slides without throwing; warnings array exists", async () => {
    const pres = await openFixture("transitions.pptx");
    const scenes = await new SceneBuilder(pres).buildAll();
    expect(scenes.length).toBe(5);
    for (const [i, scene] of scenes.entries()) {
      expect(scene.index).toBe(i + 1);
      expectClose(scene.width, 1280, 0.001);
      expectClose(scene.height, 720, 0.001);
      expect(Array.isArray(scene.warnings)).toBe(true);
      expect(scene.nodes.length).toBeGreaterThan(0);
      for (const node of flattenNodes(scene.nodes)) {
        expect(node.opacity).toBe(1);
        checkFiniteTransform(node.transform, `transitions ${scene.index}/${node.name}`);
        if (node.kind === "shape" && node.text) {
          checkTextFinite(node.text, `transitions ${scene.index}/${node.name}`);
        }
      }
    }
    expect(scenes[1]!.nodes.length).toBe(62);
    expect(scenes[1]!.nodes.every((n) => n.kind === "shape")).toBe(true);
  });

  test("caches scenes per index, rejects bad indexes, and honors scale", async () => {
    const pres = await openFixture("transitions.pptx");
    const builder = new SceneBuilder(pres);
    const p1 = builder.buildSlide(1);
    expect(builder.buildSlide(1)).toBe(p1);
    const scene1 = await p1;
    expect(await builder.buildSlide(1)).toBe(scene1);
    expect((await builder.buildAll())[0]).toBe(scene1);
    await expect(builder.buildSlide(0)).rejects.toBeInstanceOf(RangeError);
    await expect(builder.buildSlide(6)).rejects.toBeInstanceOf(RangeError);
    await expect(builder.buildSlide(1.5)).rejects.toBeInstanceOf(RangeError);

    const scaled = await buildSlideScene(pres, 1, { scale: 2 });
    expectClose(scaled.width, 2560, 0.001);
    expectClose(scaled.height, 1440, 0.001);
    expectClose(scaled.pixelsPerEmu, 2 / EMU_PER_PX, 1e-12);
    const scaledTitle = scaled.nodes.find((n) => n.name === "Title 1");
    expect(scaledTitle?.kind).toBe("shape");
    if (scaledTitle && scaledTitle.kind === "shape") {
      expectClose(scaledTitle.transform.x, 320, 0.01);
      expectClose(scaledTitle.transform.y, (1122363 / EMU_PER_PX) * 2, 0.02);
      expectClose(scaledTitle.text!.paragraphs[0]!.runs[0]!.fontSize, 160, 0.02);
      expectClose(scaledTitle.text!.insets.left, 19.2, 0.001);
    }
  });
});

// ---------------------------------------------------------------------------
// MAHC Template (1).pptx
// ---------------------------------------------------------------------------

const mahcExists = await Bun.file(MAHC_PATH).exists();

describe("SceneBuilder on MAHC Template", () => {
  test.skipIf(!mahcExists)(
    "builds all 76 slides: counts, media parts, finite transforms, warnings summary",
    async () => {
      const { scenes } = await loadMahcData();
      expect(scenes.length).toBe(76);

      const counts: Record<string, number> = {
        shape: 0,
        picture: 0,
        table: 0,
        connector: 0,
        group: 0,
      };
      let totalWarnings = 0;

      for (const [i, scene] of scenes.entries()) {
        expect(scene.index).toBe(i + 1);
        expectClose(scene.width, 960, 0.001);
        expectClose(scene.height, 540, 0.001);
        expect(scene.background).toBeDefined();
        expect(Array.isArray(scene.warnings)).toBe(true);
        totalWarnings += scene.warnings.length;
        for (const warning of scene.warnings) {
          expect(warning.startsWith(`slide ${scene.index}: `)).toBe(true);
        }

        for (const node of flattenNodes(scene.nodes)) {
          counts[node.kind] = (counts[node.kind] ?? 0) + 1;
          expect(node.opacity).toBe(1);
          checkFiniteTransform(node.transform, `MAHC ${scene.index}/${node.name}`);
          if (node.kind === "picture") {
            expect(node.image.part.startsWith("ppt/media/")).toBe(true);
            expect(node.image.part.length).toBeGreaterThan("ppt/media/".length);
          } else if (node.kind === "shape" && node.text) {
            checkTextFinite(node.text, `MAHC ${scene.index}/${node.name}`);
          } else if (node.kind === "table") {
            expect(node.table.columnWidths.length).toBe(node.table.cols);
            expect(node.table.rowHeights.length).toBe(node.table.rows);
            for (const cell of node.table.cells) {
              expect(Number.isFinite(cell.rect.x)).toBe(true);
              expect(Number.isFinite(cell.rect.y)).toBe(true);
              expect(Number.isFinite(cell.rect.width)).toBe(true);
              expect(Number.isFinite(cell.rect.height)).toBe(true);
              expect(cell.rect.width).toBeGreaterThanOrEqual(0);
              expect(cell.rect.height).toBeGreaterThanOrEqual(0);
              if (cell.text) {
                checkTextFinite(
                  cell.text,
                  `MAHC ${scene.index}/${node.name} cell ${cell.row},${cell.col}`,
                );
              }
            }
          }
        }
      }

      // Slide-own nodes: 157 shapes, 47 pictures, 5 tables, 1 connector.
      // Plus inherited artwork: 1 master logo picture on every slide (+76
      // pictures) and 1 non-placeholder artwork shape on layout2 (+39 shapes).
      expect(counts).toEqual({
        shape: 196,
        picture: 123,
        table: 5,
        connector: 1,
        group: 0,
      });
      // Known non-fatal fidelity warnings (gradient approximations,
      // unsupported effects). Empty effectLst elements are no-ops.
      expect(totalWarnings).toBeLessThanOrEqual(10);
      const warningSummary: Record<string, number> = {};
      for (const scene of scenes) {
        for (const w of scene.warnings) {
          const key = w.replace(/^slide \d+: /, "");
          warningSummary[key] = (warningSummary[key] ?? 0) + 1;
        }
      }
      console.log(
        `[MAHC] 76 slides, ${totalWarnings} warning(s): ${JSON.stringify(warningSummary)}`,
      );
    },
  );

  test.skipIf(!mahcExists)(
    "slide 2: background, fills, theme colors and text run resolution",
    async () => {
      const { pres } = await loadMahcData();
      const builder = new SceneBuilder(pres, { measurer: simpleMeasurer });
      const scene = await builder.buildSlide(2);

      expectSolidPaint(scene.background.fill, 92, 216, 255); // srgbClr 5CD8FF
      expect(scene.warnings).toEqual([]);

      const shapes = scene.nodes.filter(
        (n): n is SceneShapeNode => n.kind === "shape",
      );
      expect(shapes.length).toBe(5);

      // Ellipse with noFill and lt2 stroke (theme lt2 = FFB500).
      const ellipse = shapes.find((s) => s.geometry === "ellipse" && s.fill.type === "none");
      expect(ellipse).toBeDefined();
      expectSolidPaint(ellipse!.stroke?.paint, 255, 181, 0); // lt2 = FFB500
      expectClose(ellipse!.stroke!.width, 38100 / EMU_PER_PX, 0.001); // 4px
      expect(ellipse!.stroke!.cap).toBe("butt");
      expect(ellipse!.stroke!.join).toBe("round");

      // Ellipse filled with lt2.
      const filledEllipse = shapes.find(
        (s) => s.geometry === "ellipse" && s.fill.type === "solid",
      );
      expect(filledEllipse).toBeDefined();
      expectSolidPaint(filledEllipse!.fill, 255, 181, 0);

      // "LITTLE PREACHER" white rect with dk2 text.
      const little = findShapeWithText(scene, "LITTLE PREACHER");
      expect(little.id).toBe("101");
      expectClose(little.transform.x, 392850 / EMU_PER_PX, 0.01);
      expectClose(little.transform.y, 1973000 / EMU_PER_PX, 0.01);
      expectClose(little.transform.width, 8358300 / EMU_PER_PX, 0.01);
      expectClose(little.transform.height, 845400 / EMU_PER_PX, 0.01);
      expectSolidPaint(little.fill, 255, 255, 255); // scheme lt1 -> theme lt1
      const littlePara = little.text!.paragraphs[0]!;
      expect(littlePara.align).toBe("center");
      const littleRun = littlePara.runs[0]!;
      expect(littleRun.text).toBe("LITTLE PREACHER");
      expect(littleRun.fontSize).toBeCloseTo(80, 5); // sz=6000 -> 60pt -> 80px
      expect(littleRun.fontFamily).toBe("Fraunces ExtraBold");
      expect(littleRun.bold).toBe(false);
      expectRGBA(littleRun.color, [0, 145, 255]); // scheme dk2 = 0091FF
      expect(little.text!.anchor).toBe("middle");
      expect(little.text!.wrap).toBe(true);
      expect(little.clipToBox).toBeUndefined();

      // "Alysha" dark dk1 rect with lt1 text.
      const alysha = findShapeWithText(scene, "Alysha");
      expectSolidPaint(alysha.fill, 1, 40, 61); // dk1 = 01283D
      const alyshaRun = alysha.text!.paragraphs[0]!.runs[0]!;
      expect(alyshaRun.text).toBe("Alysha");
      expectClose(alyshaRun.fontSize, 19 * (96 / 72), 0.01); // 25.333px
      expect(alyshaRun.fontFamily).toBe("Fraunces");
      expectRGBA(alyshaRun.color, [255, 255, 255]);

      // Rotated picture on slide 2 (the first picture in the scene is the
      // inherited master logo, which is not rotated).
      const picture = scene.nodes.find(
        (n): n is ScenePictureNode =>
          n.kind === "picture" && n.image.part === "ppt/media/image13.png",
      );
      expect(picture).toBeDefined();
      expect(picture!.image.part.startsWith("ppt/media/")).toBe(true);
      expect(picture!.transform.rotation).toBeCloseTo(620311 / 60000, 4);
      expect(picture!.transform.rotation).toBeGreaterThan(10);
    },
  );

  test.skipIf(!mahcExists)(
    "slides 2 and 3: measurer populates layout with lines and runs inside content",
    async () => {
      const { pres } = await loadMahcData();
      const builder = new SceneBuilder(pres, { measurer: simpleMeasurer });
      const slide2 = await builder.buildSlide(2);
      const slide3 = await builder.buildSlide(3);

      for (const scene of [slide2, slide3]) {
        const shapesWithText = flattenNodes(scene.nodes).filter(
          (n): n is SceneShapeNode => n.kind === "shape" && n.text !== undefined,
        );
        expect(shapesWithText.length).toBe(scene.index === 2 ? 5 : 1);
        for (const shape of shapesWithText) {
          const text = shape.text!;
          expect(text.layout).toBeDefined();
          const layout = text.layout!;
          expect(layout.lines.length).toBeGreaterThanOrEqual(1);
          expect(layout.overflow === true || layout.overflow === false).toBe(true);
          expectClose(layout.contentWidth, Math.max(0, shape.transform.width - text.insets.left - text.insets.right), 0.01);
          expectClose(layout.contentHeight, Math.max(0, shape.transform.height - text.insets.top - text.insets.bottom), 0.01);
          const contentWidth = Math.max(
            0,
            shape.transform.width - text.insets.left - text.insets.right,
          );
          for (const line of layout.lines) {
            expect(Number.isFinite(line.x)).toBe(true);
            expect(Number.isFinite(line.y)).toBe(true);
            expect(line.height).toBeGreaterThanOrEqual(0);
            for (const run of line.runs) {
              expect(Number.isFinite(run.x)).toBe(true);
              expect(Number.isFinite(run.width)).toBe(true);
              expect(Number.isFinite(run.baselineY)).toBe(true);
              if (run.width > 0) {
                expect(run.x).toBeGreaterThanOrEqual(-0.01);
                expect(run.x + run.width).toBeLessThanOrEqual(contentWidth + 0.01);
              }
            }
          }
        }
      }

      const little = findShapeWithText(slide2, "LITTLE PREACHER");
      const littleLayout = little.text!.layout!;
      expect(littleLayout.lines.length).toBeGreaterThanOrEqual(1);
      const littleLineRuns = littleLayout.lines.flatMap((l) => l.runs);
      expect(littleLineRuns.length).toBeGreaterThanOrEqual(1);
      expect(littleLineRuns[0]!.text).toBe("LITTLE PREACHER");
      expect(littleLineRuns[0]!.style.fontSize).toBeCloseTo(80, 5);
      expect(littleLineRuns[0]!.style.fontFamily).toBe("Fraunces ExtraBold");

      const title3 = findShapeWithText(slide3, "Sin in the Camp");
      const title3Layout = title3.text!.layout!;
      expect(title3Layout.lines.length).toBeGreaterThanOrEqual(1);
      const title3Runs = title3Layout.lines.flatMap((l) => l.runs);
      expect(title3Runs.length).toBeGreaterThanOrEqual(1);
      expect(title3Runs[0]!.text).toContain("Sin in the Camp");
    },
  );

  test.skipIf(!mahcExists)(
    "slides 3 and 31: placeholder/master/layout text style inheritance",
    async () => {
      const { pres } = await loadMahcData();
      const builder = new SceneBuilder(pres);
      const slide3 = await builder.buildSlide(3);
      const title3 = findShapeWithText(slide3, "Sin in the Camp");
      expectClose(title3.transform.x, -341388 / EMU_PER_PX, 0.01);
      expectClose(title3.transform.y, -280351 / EMU_PER_PX, 0.01);
      expectClose(title3.transform.width, 6626400 / EMU_PER_PX, 0.01);
      expectClose(title3.transform.height, 1279800 / EMU_PER_PX, 0.01);
      const run3 = title3.text!.paragraphs[0]!.runs[0]!;
      expect(run3.fontFamily).toBe("Lora"); // explicit rPr latin
      expect(run3.bold).toBe(true); // inherited from master title placeholder style
      expect(run3.italic).toBe(false);
      expectClose(run3.fontSize, 52 * (96 / 72), 0.01); // layout1 ctrTitle sz=5200
      expectRGBA(run3.color, [1, 40, 61]); // inherited dk1
      expect(title3.text!.paragraphs[0]!.align).toBe("center");
      expect(title3.text!.anchor).toBe("bottom");

      // Slide 31 uses layout2: bg inherited from layout; ctrTitle placeholder
      // inherits color FFD100 from layout2 lstStyle, bold/font from master
      // title placeholder, and its own sz=3209.
      const slide31 = await builder.buildSlide(31);
      expectSolidPaint(slide31.background.fill, 1, 40, 61); // layout2 bg dk1
      const title31 = findShapeWithText(
        slide31,
        "569 - Pass Me Not, O Gentle Saviour",
      );
      const run31 = title31.text!.paragraphs[0]!.runs[0]!;
      expectClose(run31.fontSize, (3209 / 100) * (96 / 72), 0.01);
      expect(run31.fontFamily).toBe("Montserrat");
      expect(run31.bold).toBe(true);
      expectRGBA(run31.color, [255, 209, 0]); // layout2 defRPr FFD100
      expect(title31.text!.anchor).toBe("bottom");
      expect(title31.fill).toEqual({ type: "none" });
    },
  );

  test.skipIf(!mahcExists)(
    "negative edge cases: hyphen wrap + justified gap + no text clipping (slides 5/6)",
    async () => {
      const { pres } = await loadMahcData();
      const builder = new SceneBuilder(pres, { measurer: simpleMeasurer });

      const slide5 = await builder.buildSlide(5);
      const shape5 = findShapeWithText(slide5, "Joshua 7:2-3");
      expect(shape5.clipToBox).toBeUndefined();
      expect(shape5.text!.anchor).toBe("middle");
      expect(shape5.text!.wrap).toBe(true);
      const lines5 = shape5.text!.layout!.lines;
      expect(lines5.length).toBe(2);
      expect(lines5.map((l) => l.runs.map((r) => r.text).join("").trim())).toEqual([
        "Joshua 7:2-",
        "3",
      ]);
      // The "3" line must be laid out (not dropped) and text overflows the
      // 43.46px-tall box symmetrically (middle anchor, negative y).
      expect(shape5.text!.layout!.overflow).toBe(true);
      expect(lines5[0]!.y).toBeLessThan(0);
      expect(lines5[1]!.runs.map((r) => r.text).join("")).toContain("3");

      const slide6 = await builder.buildSlide(6);
      const body6 = findShapeWithText(slide6, "So there went up thither");
      expect(body6.clipToBox).toBeUndefined();
      expect(body6.text!.anchor).toBe("middle");
      expect(body6.text!.layout!.lines.length).toBeGreaterThanOrEqual(3);
    },
  );

  test.skipIf(!mahcExists)(
    "slide 61: alphaModFix maps to SceneImage.opacity (0.49 / 0.65)",
    async () => {
      const { pres } = await loadMahcData();
      const scene = await new SceneBuilder(pres).buildSlide(61);
      const pictures = scene.nodes.filter(
        (n): n is ScenePictureNode => n.kind === "picture",
      );
      const bible = pictures.find((p) => p.image.part === "ppt/media/image52.png");
      const notes = pictures.find((p) => p.image.part === "ppt/media/image51.png");
      const logo = pictures.find((p) => p.image.part === "ppt/media/image1.png");
      expect(bible?.image.opacity).toBeCloseTo(0.49, 6);
      expect(notes?.image.opacity).toBeCloseTo(0.65, 6);
      expect(logo?.image.opacity).toBeUndefined();
    },
  );

  test.skipIf(!mahcExists)(
    "slide 27: table grid scaling, cells, borders, text and picture crop",
    async () => {
      const { pres } = await loadMahcData();
      const builder = new SceneBuilder(pres, { measurer: simpleMeasurer });
      const scene = await builder.buildSlide(27);

      const tableNode = scene.nodes.find((n) => n.kind === "table");
      expect(tableNode).toBeDefined();
      if (!tableNode || tableNode.kind !== "table")
        throw new Error("missing table");
      expectClose(tableNode.transform.x, 546000 / EMU_PER_PX, 0.01);
      expectClose(tableNode.transform.y, 1105900 / EMU_PER_PX, 0.01);
      // Tables are laid out from the table grid, not the nominal 3000000 EMU
      // xfrm extent: grid width 8052000 EMU, grid height 2864000 EMU.
      expectClose(tableNode.transform.width, 8052000 / EMU_PER_PX, 0.01);
      expectClose(tableNode.transform.height, 2864000 / EMU_PER_PX, 0.01);

      const table = tableNode.table;
      expect(table.rows).toBe(5);
      expect(table.cols).toBe(2);
      expect(table.columnWidths.length).toBe(2);
      expect(table.rowHeights.length).toBe(5);
      const colSum = table.columnWidths.reduce((a, b) => a + b, 0);
      const rowSum = table.rowHeights.reduce((a, b) => a + b, 0);
      expectClose(colSum, 8052000 / EMU_PER_PX, 0.01);
      expectClose(rowSum, 2864000 / EMU_PER_PX, 0.01);
      // Grid columns 5813700:2238300 used at their native EMU widths; rows
      // are 5 equal heights (572800 EMU each).
      expectClose(table.columnWidths[0]!, 5813700 / EMU_PER_PX, 0.01);
      expectClose(table.columnWidths[1]!, 2238300 / EMU_PER_PX, 0.01);
      for (const h of table.rowHeights) {
        expectClose(h, 572800 / EMU_PER_PX, 0.01);
      }

      expect(table.cells.length).toBe(10);
      const cell00 = table.cells.find((c) => c.row === 0 && c.col === 0)!;
      const cell11 = table.cells.find((c) => c.row === 1 && c.col === 1)!;
      expect(cell00).toBeDefined();
      expect(cell11).toBeDefined();
      expect(cell00.colSpan).toBe(1);
      expect(cell00.rowSpan).toBe(1);
      expectClose(cell00.rect.x, 0, 0.01);
      expectClose(cell00.rect.y, 0, 0.01);
      expectClose(cell00.rect.width, table.columnWidths[0]!, 0.01);
      expectClose(cell00.rect.height, table.rowHeights[0]!, 0.01);
      expectClose(cell11.rect.x, table.columnWidths[0]!, 0.01);
      expectClose(cell11.rect.y, table.rowHeights[0]!, 0.01);

      for (const cell of table.cells) {
        expect(cell.rect.x).toBeGreaterThanOrEqual(-0.01);
        expect(cell.rect.y).toBeGreaterThanOrEqual(-0.01);
        expect(cell.rect.x + cell.rect.width).toBeLessThanOrEqual(
          tableNode.transform.width + 0.01,
        );
        expect(cell.rect.y + cell.rect.height).toBeLessThanOrEqual(
          tableNode.transform.height + 0.01,
        );
        expect(cell.text).toBeDefined();
        expect(cell.text!.paragraphs.length).toBeGreaterThanOrEqual(1);
        const firstRun = cell.text!.paragraphs[0]!.runs[0]!;
        expect(firstRun.text.trim().length).toBeGreaterThan(0);
        expect(cell.text!.layout).toBeDefined();
        expect(cell.text!.layout!.lines.length).toBeGreaterThanOrEqual(1);
      }

      expectSolidPaint(cell00.fill, 255, 224, 147); // srgbClr FFE093
      expect(cell00.borders).toBeDefined();
      for (const side of ["top", "right", "bottom", "left"] as const) {
        const border = cell00.borders![side];
        expect(border).toBeDefined();
        expectClose(border!.width, 1, 0.001);
        expect(border!.cap).toBe("butt");
        expect(border!.join).toBe("round");
        expectSolidPaint(border!.paint, 50, 88, 79); // accent5 = 32584F
      }

      const text00 = cell00.text!;
      expect(text00.anchor).toBe("top");
      expectClose(text00.insets.left, 91425 / EMU_PER_PX, 0.001);
      expectClose(text00.insets.right, 91425 / EMU_PER_PX, 0.001);
      expectClose(text00.insets.top, 91425 / EMU_PER_PX, 0.001);
      expectClose(text00.insets.bottom, 91425 / EMU_PER_PX, 0.001);
      const para00 = text00.paragraphs[0]!;
      expect(para00.align).toBe("left");
      expect(para00.runs[0]!.text).toBe("Tithe");
      expectClose(para00.runs[0]!.fontSize, 24, 0.01); // sz=1800 -> 18pt -> 24px
      expect(para00.runs[0]!.fontFamily).toBe("Montserrat Medium");
      expectRGBA(para00.runs[0]!.color, [50, 88, 79]);

      const cellTexts = table.cells.map((c) => c.text!.paragraphs[0]!.runs[0]!.text);
      expect(cellTexts).toContain("RM3,099.44");
      expect(cellTexts).toContain("Total Mission Funds");
      expect(cellTexts).toContain("RM3,218.89");

      const picture = scene.nodes.find(
        (n): n is ScenePictureNode =>
          n.kind === "picture" && n.name === "Google Shape;285;p47",
      );
      expect(picture).toBeDefined();
      expect(picture!.name).toBe("Google Shape;285;p47");
      expect(picture!.image.part).toBe("ppt/media/image38.jpg");
      expect(picture!.image.crop).toBeDefined();
      expectClose(picture!.image.crop!.left, 0, 1e-9);
      expectClose(picture!.image.crop!.top, 0, 1e-9);
      expectClose(picture!.image.crop!.right, 0.38279, 1e-6);
      expectClose(picture!.image.crop!.bottom, 0.82641, 1e-6);
    },
  );

  test.skipIf(!mahcExists)(
    "backgrounds: slide 2 solid, slide 13 dark dk1, slide 65 gradient, slide 23 image",
    async () => {
      const { scenes } = await loadMahcData();

      expectSolidPaint(scenes[1]!.background.fill, 92, 216, 255);
      expectSolidPaint(scenes[12]!.background.fill, 1, 40, 61);

      const firstNonWhite = scenes.find(
        (s) =>
          s.background.fill.type === "solid" &&
          !(
            s.background.fill.color.r === 255 &&
            s.background.fill.color.g === 255 &&
            s.background.fill.color.b === 255 &&
            s.background.fill.color.a === 1
          ),
      );
      expect(firstNonWhite?.index).toBe(2);

      const bg65 = scenes[64]!.background;
      expect(bg65.fill.type).toBe("linearGradient");
      if (bg65.fill.type === "linearGradient") {
        expectClose(bg65.fill.angle, 16200038 / 60000, 0.01); // 270.0006 deg
        expectClose(bg65.fill.angle, 270, 0.01);
        expect(bg65.fill.stops.length).toBe(3);
        expectClose(bg65.fill.stops[0]!.position, 0, 1e-9);
        expectClose(bg65.fill.stops[1]!.position, 0.09, 1e-9);
        expectClose(bg65.fill.stops[2]!.position, 1, 1e-9);
        expectRGBA(bg65.fill.stops[0]!.color, [255, 255, 255]);
        expectRGBA(bg65.fill.stops[2]!.color, [92, 216, 255]);
      }

      const bg23 = scenes[22]!.background;
      expect(bg23.fill).toEqual({ type: "none" });
      expect(bg23.image).toBeDefined();
      expect(bg23.image!.part.startsWith("ppt/media/")).toBe(true);

      // Slides 74-76 also use schemeClr dk1 backgrounds.
      expectSolidPaint(scenes[73]!.background.fill, 1, 40, 61);
    },
  );

  test.skipIf(!mahcExists)(
    "slide 26: connector stroke, rounded-rect adjustments and accent5 background",
    async () => {
      const { pres } = await loadMahcData();
      const scene = await new SceneBuilder(pres).buildSlide(26);
      expectSolidPaint(scene.background.fill, 50, 88, 79); // accent5 = 32584F

      const connectors = scene.nodes.filter((n) => n.kind === "connector");
      expect(connectors.length).toBe(1);
      const connector = connectors[0]!;
      if (connector.kind !== "connector") throw new Error("expected connector");
      expect(connector.geometry).toBe("straightConnector1");
      expectClose(connector.transform.x, 628850 / EMU_PER_PX, 0.01);
      expectClose(connector.transform.y, 1409700 / EMU_PER_PX, 0.01);
      expectClose(connector.transform.width, 6396900 / EMU_PER_PX, 0.01);
      expectClose(connector.transform.height, 0, 0.01);
      expect(connector.stroke).toBeDefined();
      expectClose(connector.stroke!.width, 1, 0.001);
      expect(connector.stroke!.cap).toBe("butt");
      expect(connector.stroke!.join).toBe("round");
      expectSolidPaint(connector.stroke!.paint, 224, 207, 114); // E0CF72

      const roundRect = scene.nodes.find(
        (n): n is SceneShapeNode =>
          n.kind === "shape" && n.geometry === "roundRect",
      );
      expect(roundRect).toBeDefined();
      expect(roundRect!.adjustments).toBeDefined();
      expect(roundRect!.adjustments!.length).toBe(1);
      expectClose(roundRect!.adjustments![0]!, 7266 / 100000, 1e-6);
      expectSolidPaint(roundRect!.fill, 224, 207, 114); // srgbClr E0CF72
    },
  );

  test.skipIf(!mahcExists)(
    "performance: buildAll on MAHC is well under the 2s budget",
    async () => {
      const { pres, buildMs } = await loadMahcData();
      const t0 = performance.now();
      const scenes = await new SceneBuilder(pres).buildAll();
      const elapsed = performance.now() - t0;
      expect(scenes.length).toBe(76);
      expect(elapsed).toBeLessThan(2000);
      console.log(
        `[perf] MAHC buildAll (no measurer, 76 slides): first=${buildMs.toFixed(2)}ms, fresh=${elapsed.toFixed(2)}ms`,
      );
    },
  );
});

