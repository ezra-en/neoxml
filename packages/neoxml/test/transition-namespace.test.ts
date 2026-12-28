import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  OpcPackage,
  Presentation,
  SceneBuilder,
  buildSlideScene,
  describeTransition,
} from "../src/index.ts";

const OFFICIAL_P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main";
const WRONG_P14 = "http://schemas.microsoft.com/office/powerpoint/2007/7/12/main";
const ANIMATION_FIXTURE = join(
  import.meta.dir,
  "../../../benchmarks/fixtures/vendored/openxml-sdk/animation.pptx",
);

async function animationBytes(): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(ANIMATION_FIXTURE).arrayBuffer());
}

async function fixtureBytes(name: string): Promise<Uint8Array> {
  return new Uint8Array(
    await Bun.file(join(import.meta.dir, "fixtures", name)).arrayBuffer(),
  );
}

const SLIDE_HEADER =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

const SP_TREE_STUB =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
  '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

/** Builds slide 1 XML with extra xmlns bindings on the root <p:sld> element. */
function makeSlideXml(rootExtraNs: string, body: string, tail: string): string {
  return (
    SLIDE_HEADER +
    rootExtraNs +
    `><p:cSld><p:spTree>${SP_TREE_STUB}${body}</p:spTree></p:cSld>${tail}</p:sld>`
  );
}

async function openSyntheticSlide(
  slideXml: string,
): Promise<Presentation> {
  const pkg = OpcPackage.open(await fixtureBytes("transitions.pptx"));
  pkg.setPart("ppt/slides/slide1.xml", slideXml);
  return Presentation.open(pkg);
}

describe("transition dur namespace awareness", () => {
  test("animation.pptx keeps durationMs unset for wrong-namespace p14:dur", async () => {
    const pres = await Presentation.open(await animationBytes());
    const scenes = await new SceneBuilder(pres).buildAll();

    expect(scenes.length).toBe(2);
    expect(scenes[1]?.transition).toEqual({
      type: "checker",
      speed: "slow",
    });
    expect(scenes[1]?.transition?.durationMs).toBeUndefined();
    // describeTransition falls back to the calibrated slow default (1000 ms).
    expect(describeTransition(scenes[1]?.transition)).toMatchObject({
      kind: "checker",
      speed: "slow",
      durationMs: 1000,
    });
  });

  test("animation.pptx patched to the official p14 namespace parses dur 2799", async () => {
    const pkg = OpcPackage.open(await animationBytes());
    const original = await pkg.text("ppt/slides/slide2.xml");
    expect(original).toContain(WRONG_P14);
    const patched = original.replaceAll(WRONG_P14, OFFICIAL_P14);
    expect(patched).toContain(OFFICIAL_P14);
    pkg.setPart("ppt/slides/slide2.xml", patched);

    const pres = await Presentation.open(pkg);
    const scenes = await new SceneBuilder(pres).buildAll();

    expect(scenes[1]?.transition).toEqual({
      type: "checker",
      speed: "slow",
      durationMs: 2799,
    });
    expect(describeTransition(scenes[1]?.transition)?.durationMs).toBe(2799);
  });

  test("alternate prefix bound to the official p14 URI is honored", async () => {
    const xml = makeSlideXml(
      ` xmlns:ppt14="${OFFICIAL_P14}"`,
      "",
      '<p:transition spd="slow" ppt14:dur="1234"><p:fade/></p:transition>',
    );
    const pres = await openSyntheticSlide(xml);
    const scene = await buildSlideScene(pres, 1);

    expect(scene.transition).toEqual({
      type: "fade",
      speed: "slow",
      durationMs: 1234,
    });
  });

  test("prefix bound to the official URI on the transition overrides an outer wrong binding", async () => {
    const xml = makeSlideXml(
      ` xmlns:q="${WRONG_P14}"`,
      "",
      `<p:transition spd="slow" xmlns:q="${OFFICIAL_P14}" q:dur="777"><p:push/></p:transition>`,
    );
    const pres = await openSyntheticSlide(xml);
    const scene = await buildSlideScene(pres, 1);

    expect(scene.transition).toEqual({
      type: "push",
      speed: "slow",
      durationMs: 777,
    });
  });

  test("prefix in the wrong namespace is ignored", async () => {
    const xml = makeSlideXml(
      ` xmlns:p14="${WRONG_P14}" xmlns:x="http://example.com/not-p14"`,
      "",
      '<p:transition spd="slow" p14:dur="2799" x:dur="999"><p:checker/></p:transition>',
    );
    const pres = await openSyntheticSlide(xml);
    const scene = await buildSlideScene(pres, 1);

    expect(scene.transition).toEqual({
      type: "checker",
      speed: "slow",
    });
    expect(scene.transition?.durationMs).toBeUndefined();
    expect(describeTransition(scene.transition)?.durationMs).toBe(1000);
  });

  test("unprefixed dur is ignored, including alongside an official default namespace", async () => {
    const xml = makeSlideXml(
      ` xmlns="${OFFICIAL_P14}"`,
      "",
      '<p:transition spd="fast" dur="500"><p:wipe/></p:transition>',
    );
    const pres = await openSyntheticSlide(xml);
    const scene = await buildSlideScene(pres, 1);

    expect(scene.transition).toEqual({
      type: "wipe",
      speed: "fast",
    });
    expect(scene.transition?.durationMs).toBeUndefined();
    expect(describeTransition(scene.transition)?.durationMs).toBe(500);
  });

  test("inner wrong-namespace shadowing hides an outer official binding", async () => {
    const xml = makeSlideXml(
      ` xmlns:q="${OFFICIAL_P14}"`,
      "",
      `<p:transition spd="med" xmlns:q="${WRONG_P14}" q:dur="888"><p:fade/></p:transition>`,
    );
    const pres = await openSyntheticSlide(xml);
    const scene = await buildSlideScene(pres, 1);

    expect(scene.transition).toEqual({
      type: "fade",
      speed: "med",
    });
    expect(scene.transition?.durationMs).toBeUndefined();
    expect(describeTransition(scene.transition)?.durationMs).toBe(750);
  });

  test("transitions.pptx official p14:dur values still parse", async () => {
    const pres = await Presentation.open(await fixtureBytes("transitions.pptx"));
    const scenes = await new SceneBuilder(pres).buildAll();

    expect(scenes[1]?.transition).toEqual({
      type: "morph",
      speed: "slow",
      durationMs: 2000,
      raw: { option: "byObject" },
    });
    expect(scenes[2]?.transition).toEqual({
      type: "fade",
      speed: "med",
      durationMs: 700,
    });
  });
});
