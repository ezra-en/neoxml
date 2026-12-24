import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  OpcPackage,
  Presentation,
  SceneBuilder,
  buildSlideScene,
  type SceneShapeNode,
  type SlideScene,
} from "../src/index.ts";

function fixturePath(name: string): string {
  return join(import.meta.dir, "fixtures", name);
}

async function fixtureBytes(name: string): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(fixturePath(name)).arrayBuffer());
}

const SLIDE_HEADER =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">';

const SP_TREE_STUB =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
  '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

function makeSlideXml(body: string, tail = ""): string {
  return (
    SLIDE_HEADER +
    `<p:cSld><p:spTree>${SP_TREE_STUB}${body}</p:spTree></p:cSld>` +
    `${tail}</p:sld>`
  );
}

/** Opens transitions.pptx with slide 1 replaced by synthetic XML/rels. */
async function openSyntheticSlide(
  slideXml: string,
  relsXml?: string,
): Promise<Presentation> {
  const pkg = OpcPackage.open(await fixtureBytes("transitions.pptx"));
  pkg.setPart("ppt/slides/slide1.xml", slideXml);
  if (relsXml !== undefined) {
    pkg.setPart("ppt/slides/_rels/slide1.xml.rels", relsXml);
  }
  return Presentation.open(pkg);
}

function shapeXml(
  id: string,
  name: string,
  nvExtra: string,
  txBody = "",
): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}">${nvExtra}</p:cNvPr>` +
    '<p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    `${txBody}</p:sp>`
  );
}

const MAIN_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/docs?a=1&amp;b=2" TargetMode="External"/>' +
  '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slide2.xml"/>' +
  '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slide99.xml"/>' +
  "</Relationships>";

const TIMING_XML = `<p:timing><p:tnLst><p:par>
<p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>
<p:seq concurrent="1" nextAc="seek">
<p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>

<p:par><p:cTn id="3" fill="hold">
  <p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>
  <p:childTnLst><p:par><p:cTn id="4" fill="hold">
    <p:stCondLst><p:cond delay="0"/></p:stCondLst>
    <p:childTnLst><p:par><p:cTn id="5" presetID="10" presetClass="entr" presetSubtype="0" dur="750" fill="hold" nodeType="clickEffect">
      <p:stCondLst><p:cond delay="0"/></p:stCondLst>
      <p:childTnLst>
        <p:set><p:cBhvr><p:cTn id="6" dur="1" fill="hold"/>
          <p:tgtEl><p:spTgt spid="2"/></p:tgtEl>
          <p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst>
        </p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set>
        <p:animEffect transition="in" filter="fade"><p:cBhvr>
          <p:cTn id="7" dur="500"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl>
        </p:cBhvr></p:animEffect>
      </p:childTnLst>
    </p:cTn></p:par></p:childTnLst>
  </p:cTn></p:par></p:childTnLst>
</p:cTn></p:par>

<p:par><p:cTn id="8" fill="hold">
  <p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>
  <p:childTnLst><p:par><p:cTn id="9" fill="hold">
    <p:stCondLst><p:cond delay="0"/></p:stCondLst>
    <p:childTnLst><p:par><p:cTn id="10" presetID="0" presetClass="path" fill="hold" nodeType="clickEffect">
      <p:stCondLst><p:cond delay="0"/></p:stCondLst>
      <p:childTnLst><p:animMotion origin="layout" path="M 0 0 L 0.25 0 E">
        <p:cBhvr><p:cTn id="11" dur="1000"/>
          <p:tgtEl><p:spTgt spid="3"/></p:tgtEl></p:cBhvr>
      </p:animMotion></p:childTnLst>
    </p:cTn></p:par></p:childTnLst>
  </p:cTn></p:par></p:childTnLst>
</p:cTn></p:par>

<p:par><p:cTn id="12" fill="hold">
  <p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>
  <p:childTnLst><p:par><p:cTn id="13" fill="hold">
    <p:stCondLst><p:cond delay="0"/></p:stCondLst>
    <p:childTnLst><p:par><p:cTn id="14" presetID="0" presetClass="mediacall" fill="hold" nodeType="clickEffect">
      <p:stCondLst><p:cond delay="0"/></p:stCondLst>
      <p:childTnLst><p:audio isNarration="1"><p:cMediaNode vol="80000">
        <p:cTn id="15" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn>
        <p:tgtEl><p:spTgt spid="2"/></p:tgtEl>
      </p:cMediaNode></p:audio></p:childTnLst>
    </p:cTn></p:par></p:childTnLst>
  </p:cTn></p:par></p:childTnLst>
</p:cTn></p:par>

</p:childTnLst></p:cTn>
</p:seq>
<p:seq concurrent="1" nextAc="seek">
<p:cTn id="16" restart="whenNotActive" fill="hold" evtFilter="cancelBubble" nodeType="interactiveSeq">
  <p:stCondLst><p:cond evt="onClick" delay="0"><p:tgtEl><p:spTgt spid="4"/></p:tgtEl></p:cond></p:stCondLst>
  <p:childTnLst><p:par><p:cTn id="17" fill="hold">
    <p:stCondLst><p:cond delay="0"/></p:stCondLst>
    <p:childTnLst><p:par><p:cTn id="18" fill="hold">
      <p:stCondLst><p:cond delay="0"/></p:stCondLst>
      <p:childTnLst><p:par><p:cTn id="19" presetID="1" presetClass="verb" fill="hold" nodeType="clickEffect">
        <p:stCondLst><p:cond delay="0"/></p:stCondLst>
        <p:childTnLst><p:cmd type="verb" cmd="ppaction://hlinkshowjump?jump=nextslide">
          <p:cBhvr><p:cTn id="20" dur="1" fill="hold"/>
            <p:tgtEl><p:spTgt spid="4"/></p:tgtEl></p:cBhvr>
        </p:cmd></p:childTnLst>
      </p:cTn></p:par></p:childTnLst>
    </p:cTn></p:par></p:childTnLst>
  </p:cTn></p:par></p:childTnLst>
</p:cTn>
</p:seq>
</p:childTnLst></p:cTn>
</p:par></p:tnLst></p:timing>`;

function mainSyntheticSlide(): string {
  const linkShape = shapeXml(
    "2",
    "Link Shape",
    '<a:hlinkClick r:id="rId2" tooltip="Open docs"/>' +
      '<a:hlinkHover r:id="rId3" action="ppaction://hlinksldjump" tooltip="Hover jump"/>',
    '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r>' +
      '<a:rPr lang="en-US"><a:hlinkClick r:id="rId2" tooltip="Run link"/></a:rPr>' +
      "<a:t>Go</a:t></a:r></a:p></p:txBody>",
  );
  const jumpShape = shapeXml(
    "3",
    "Jump Shape",
    '<a:hlinkClick r:id="rId3" action="ppaction://hlinksldjump" tooltip="Go to slide 2"/>',
  );
  const nextShape = shapeXml(
    "4",
    "Next Shape",
    '<a:hlinkClick action="ppaction://hlinkshowjump?jump=nextslide" tooltip="Next"/>',
  );
  const firstShape = shapeXml(
    "5",
    "First Shape",
    '<a:hlinkClick action="ppaction://hlinkshowjump?jump=firstslide"/>',
  );
  const endShape = shapeXml(
    "6",
    "End Show Shape",
    '<a:hlinkClick action="ppaction://hlinkshowjump?jump=endshow"/>',
  );
  const badRelShape = shapeXml(
    "7",
    "Bad Rel Shape",
    '<a:hlinkClick r:id="rId99" action="ppaction://hlinksldjump"/>',
  );
  const brokenJumpShape = shapeXml(
    "8",
    "Broken Jump Shape",
    '<a:hlinkClick r:id="rId4" action="ppaction://hlinksldjump"/>',
  );
  const body =
    linkShape +
    jumpShape +
    nextShape +
    firstShape +
    endShape +
    badRelShape +
    brokenJumpShape;
  const tail =
    '<p:transition spd="slow" advClick="0" advTm="3000"><p:push dir="l"/></p:transition>' +
    TIMING_XML;
  return makeSlideXml(body, tail);
}

function findShape(scene: SlideScene, name: string): SceneShapeNode {
  const node = scene.nodes.find((n) => n.name === name);
  if (!node || node.kind !== "shape") {
    throw new Error(`Missing shape "${name}"`);
  }
  return node;
}

describe("slide interactions metadata", () => {
  test("captures transition, timing summary, hyperlinks and actions", async () => {
    const pres = await openSyntheticSlide(mainSyntheticSlide(), MAIN_RELS);
    const scene = await buildSlideScene(pres, 1);

    expect(scene.transition).toEqual({
      type: "push",
      speed: "slow",
      advanceOnClick: false,
      advanceAfterMs: 3000,
      direction: "l",
      raw: { dir: "l" },
    });

    const timing = scene.timing;
    expect(timing).toBeDefined();
    if (!timing) return;
    expect(timing.nodeCount).toBe(20);
    expect(timing.effectCount).toBe(4);
    expect(timing.clickCount).toBe(4);
    expect(timing.motionPathCount).toBe(1);
    expect(timing.audioVideoCount).toBe(1);
    expect(timing.audioVideoTargets).toEqual(["2"]);
    expect(timing.truncated).toBeUndefined();

    expect(timing.steps.length).toBe(4);
    const [step1, step2, step3, step4] = timing.steps;
    expect(step1).toEqual({
      trigger: "click",
      sequence: "main",
      effects: [
        {
          kind: "entr",
          targetNodeId: "2",
          trigger: "click",
          presetClass: "entr",
          presetId: 10,
          presetSubtype: 0,
          behaviors: ["set", "animEffect"],
          durationMs: 750,
          delayMs: 0,
          filter: "fade",
        },
      ],
    });
    expect(step2?.trigger).toBe("click");
    expect(step2?.sequence).toBe("main");
    expect(step2?.effects).toEqual([
      {
        kind: "path",
        targetNodeId: "3",
        trigger: "click",
        presetClass: "path",
        presetId: 0,
        behaviors: ["animMotion"],
        delayMs: 0,
        motionPath: "M 0 0 L 0.25 0 E",
      },
    ]);
    expect(step3?.trigger).toBe("click");
    expect(step3?.effects).toEqual([
      {
        kind: "mediacall",
        targetNodeId: "2",
        trigger: "click",
        presetClass: "mediacall",
        presetId: 0,
        behaviors: ["audio"],
        delayMs: 0,
      },
    ]);
    expect(step4).toEqual({
      trigger: "click",
      sequence: "interactive",
      delayMs: 0,
      triggerNodeId: "4",
      event: "onClick",
      effects: [
        {
          kind: "verb",
          targetNodeId: "4",
          trigger: "click",
          presetClass: "verb",
          presetId: 1,
          behaviors: ["cmd"],
          delayMs: 0,
          command: "ppaction://hlinkshowjump?jump=nextslide",
        },
      ],
    });

    expect(scene.actions).toEqual([
      {
        action: "ppaction://hlinkshowjump?jump=nextslide",
        targetNodeId: "4",
        commandType: "verb",
        event: "onClick",
        jump: "nextslide",
        slideIndex: 2,
      },
    ]);

    // External hyperlink with tooltip and a hover slide jump.
    const link = findShape(scene, "Link Shape");
    expect(link.hyperlink).toEqual({
      url: "https://example.com/docs?a=1&b=2",
      tooltip: "Open docs",
      relId: "rId2",
      target: "https://example.com/docs?a=1&b=2",
    });
    expect(link.mouseOverHyperlink).toEqual({
      action: "ppaction://hlinksldjump",
      tooltip: "Hover jump",
      relId: "rId3",
      target: "slide2.xml",
      slideIndex: 2,
    });
    // Run-level text hyperlink.
    const run = link.text?.paragraphs[0]?.runs[0];
    expect(run?.text).toBe("Go");
    expect(run?.hyperlink).toEqual({
      url: "https://example.com/docs?a=1&b=2",
      tooltip: "Run link",
      relId: "rId2",
      target: "https://example.com/docs?a=1&b=2",
    });

    // Slide jump via a slide relationship resolved to 1-based slide index.
    const jump = findShape(scene, "Jump Shape");
    expect(jump.hyperlink).toEqual({
      action: "ppaction://hlinksldjump",
      tooltip: "Go to slide 2",
      relId: "rId3",
      target: "slide2.xml",
      slideIndex: 2,
    });
    expect(jump.mouseOverHyperlink).toBeUndefined();

    // Show-jump actions.
    const next = findShape(scene, "Next Shape");
    expect(next.hyperlink).toEqual({
      action: "ppaction://hlinkshowjump?jump=nextslide",
      tooltip: "Next",
      jump: "nextslide",
      slideIndex: 2,
    });
    const first = findShape(scene, "First Shape");
    expect(first.hyperlink).toEqual({
      action: "ppaction://hlinkshowjump?jump=firstslide",
      jump: "firstslide",
      slideIndex: 1,
    });
    const endShow = findShape(scene, "End Show Shape");
    expect(endShow.hyperlink).toEqual({
      action: "ppaction://hlinkshowjump?jump=endshow",
      jump: "endshow",
    });

    // Unresolved targets keep raw ids/targets and warn instead of throwing.
    const badRel = findShape(scene, "Bad Rel Shape");
    expect(badRel.hyperlink).toEqual({
      action: "ppaction://hlinksldjump",
      relId: "rId99",
    });
    const brokenJump = findShape(scene, "Broken Jump Shape");
    expect(brokenJump.hyperlink).toEqual({
      action: "ppaction://hlinksldjump",
      relId: "rId4",
      target: "slide99.xml",
    });

    expect(
      scene.warnings.some((w) =>
        w.includes('hyperlink "Bad Rel Shape" references missing relationship rId99'),
      ),
    ).toBe(true);
    expect(
      scene.warnings.some((w) =>
        w.includes('hyperlink "Broken Jump Shape" slide jump target "slide99.xml" could not be resolved to a slide'),
      ),
    ).toBe(true);
    expect(
      scene.warnings.some((w) =>
        w.includes("timing/animation present (not rendered)"),
      ),
    ).toBe(true);
    expect(scene.warnings.length).toBe(3);
  });

  test("reads transitions from transitions.pptx including AlternateContent choice", async () => {
    const pres = await Presentation.open(await fixtureBytes("transitions.pptx"));
    const scenes = await new SceneBuilder(pres).buildAll();

    expect(scenes[0]?.transition).toBeUndefined();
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
    expect(scenes[3]?.transition).toEqual({
      type: "push",
      speed: "slow",
      direction: "u",
      raw: { dir: "u" },
    });
    expect(scenes[4]?.transition).toEqual({
      type: "wipe",
      speed: "slow",
    });
    for (const scene of scenes) {
      expect(scene.timing).toBeUndefined();
      expect(scene.actions).toBeUndefined();
    }
  });

  test("tolerates empty transition and timing elements", async () => {
    const pres = await openSyntheticSlide(
      makeSlideXml("", "<p:transition/><p:timing/>"),
    );
    const scene = await buildSlideScene(pres, 1);

    expect(scene.transition).toEqual({ type: "none" });
    expect(scene.timing).toEqual({
      nodeCount: 0,
      effectCount: 0,
      clickCount: 0,
      motionPathCount: 0,
      audioVideoCount: 0,
      audioVideoTargets: [],
      steps: [],
    });
    expect(scene.actions).toBeUndefined();
    expect(
      scene.warnings.some((w) =>
        w.includes("timing/animation present (not rendered)"),
      ),
    ).toBe(true);
    expect(scene.nodes.length).toBe(0);
  });

  test("tolerates malformed transition/timing values and unexpected nesting", async () => {
    const timing =
      '<p:timing><p:bogus/>' +
      '<p:tnLst><p:par><p:cTn id="1" nodeType="tmRoot"><p:childTnLst>' +
      '<p:par><p:cTn id="2" presetClass="entr" presetID="abc" dur="notanumber">' +
      "<p:childTnLst><p:anim><p:cBhvr><p:cTn id=\"3\"/>"
      + '<p:tgtEl><p:spTgt spid="999"/></p:tgtEl></p:cBhvr></p:anim></p:childTnLst>' +
      "</p:cTn></p:par></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>";
    const pres = await openSyntheticSlide(
      makeSlideXml("", `<p:transition advTm="nope" advClick=""><p:fade/></p:transition>${timing}`),
    );
    const scene = await buildSlideScene(pres, 1);

    expect(scene.transition).toEqual({ type: "fade" });
    const summary = scene.timing;
    expect(summary).toBeDefined();
    if (!summary) return;
    expect(summary.nodeCount).toBe(3);
    expect(summary.effectCount).toBe(1);
    expect(summary.clickCount).toBe(0);
    expect(summary.steps.length).toBe(1);
    expect(summary.steps[0]?.sequence).toBe("unknown");
    expect(summary.steps[0]?.trigger).toBe("auto");
    expect(summary.steps[0]?.effects[0]).toEqual({
      kind: "entr",
      targetNodeId: "999",
      trigger: "auto",
      presetClass: "entr",
      behaviors: ["anim"],
    });
    expect(summary.steps[0]?.effects[0]?.delayMs).toBeUndefined();
    expect(summary.steps[0]?.effects[0]?.presetId).toBeUndefined();
    expect(summary.steps[0]?.effects[0]?.durationMs).toBeUndefined();
  });

  test("caps pathologically deep timing trees and warns", async () => {
    let nested = "";
    for (let i = 0; i < 70; i++) {
      nested += `<p:par><p:cTn id="${i + 2}"><p:childTnLst>`;
    }
    nested +=
      '<p:anim><p:cBhvr><p:cTn id="500"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:anim>';
    for (let i = 0; i < 70; i++) {
      nested += "</p:childTnLst></p:cTn></p:par>";
    }
    const timing = `<p:timing><p:tnLst><p:par><p:cTn id="1" nodeType="tmRoot"><p:childTnLst>${nested}</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`;
    const pres = await openSyntheticSlide(makeSlideXml("", timing));
    const scene = await buildSlideScene(pres, 1);

    expect(scene.timing?.truncated).toBe(true);
    expect(
      scene.warnings.some((w) => w.includes("timing tree truncated")),
    ).toBe(true);
  });
});
