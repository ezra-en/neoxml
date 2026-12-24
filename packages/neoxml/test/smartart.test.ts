import { describe, expect, test } from "bun:test";
import {
  Presentation,
  crc32,
  writeZip,
  type ZipWriteEntry,
} from "../src/index.ts";
import { SceneBuilder, buildSlideScene } from "../src/scene/build.ts";
import type {
  Paint,
  RGBA,
  SceneGroupNode,
  SceneNode,
  ScenePictureNode,
  SlideScene,
} from "../src/scene/types.ts";

const EMU = 9525;

function makePackage(files: Record<string, string | Uint8Array>): Uint8Array {
  const encoder = new TextEncoder();
  const entries: ZipWriteEntry[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? encoder.encode(content) : content;
    entries.push({
      name,
      method: 0,
      crc32: crc32(data),
      uncompressedSize: data.byteLength,
      compressedData: data,
    });
  }
  return writeZip(entries);
}

// 1x1 transparent PNG.
const TINY_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEAQH/69j0GQAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;

const PRESENTATION_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`;

const PRESENTATION_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`;

const LAYOUT_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">
  <p:cSld name="Blank"><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
  </p:spTree></p:cSld>
</p:sldLayout>`;

const LAYOUT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`;

const MASTER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
  </p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles>
</p:sldMaster>`;

const MASTER_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`;

const THEME_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Test">
  <a:themeElements>
    <a:clrScheme name="Test">
      <a:dk1><a:srgbClr val="000000"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1F497D"/></a:dk2>
      <a:lt2><a:srgbClr val="EEECE1"/></a:lt2>
      <a:accent1><a:srgbClr val="4472C4"/></a:accent1>
      <a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
      <a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>
      <a:accent4><a:srgbClr val="FFC000"/></a:accent4>
      <a:accent5><a:srgbClr val="5B9BD5"/></a:accent5>
      <a:accent6><a:srgbClr val="70AD47"/></a:accent6>
      <a:hlink><a:srgbClr val="0563C1"/></a:hlink>
      <a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Test">
      <a:majorFont><a:latin typeface="Calibri"/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Test"><a:fillStyleLst/><a:lnStyleLst/><a:bgFillStyleLst/></a:fmtScheme>
  </a:themeElements>
</a:theme>`;

const SLIDE_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram">
  <p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="10" name="Before"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
    </p:sp>
    <p:graphicFrame>
      <p:nvGraphicFramePr><p:cNvPr id="4" name="Diagram 3"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
      <p:xfrm rot="900000" flipH="1"><a:off x="${100 * EMU}" y="${50 * EMU}"/><a:ext cx="${400 * EMU}" cy="${200 * EMU}"/></p:xfrm>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">
        <dgm:relIds r:dm="rId2" r:lo="rId3" r:qs="rId4" r:cs="rId5"/>
      </a:graphicData></a:graphic>
    </p:graphicFrame>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="11" name="After"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="${600 * EMU}" y="${500 * EMU}"/><a:ext cx="${100 * EMU}" cy="${50 * EMU}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

const SLIDE_RELS = (options: {
  drawingRelInSlide: boolean;
  omitDataRel: boolean;
}): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  ${
    options.omitDataRel
      ? ""
      : `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/>`
  }
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramLayout" Target="../diagrams/layout1.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramQuickStyle" Target="../diagrams/quickStyle1.xml"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramColors" Target="../diagrams/colors1.xml"/>
  ${
    options.drawingRelInSlide
      ? `<Relationship Id="rId6" Type="http://schemas.microsoft.com/office/2007/relationships/diagramDrawing" Target="../diagrams/drawing1.xml"/>`
      : ""
  }
</Relationships>`;

const DATA_XML = (withModelExt: boolean): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram">
  <dgm:ptLst/>
  <dgm:cxnLst/>
  <dgm:bg/>
  <dgm:whole/>
  ${
    withModelExt
      ? `<dgm:extLst><a:ext uri="http://schemas.microsoft.com/office/drawing/2008/diagram"><dsp:dataModelExt relId="rId6" minVer="http://schemas.openxmlformats.org/drawingml/2006/diagram"/></a:ext></dgm:extLst>`
      : ""
  }
</dgm:dataModel>`;

const DATA_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2007/relationships/diagramDrawing" Target="drawing1.xml"/>
  <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`;

const DRAWING_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`;

const DRAWING_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<dsp:drawing xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <dsp:spTree>
    <dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr>
    <dsp:grpSpPr/>
    <dsp:sp modelId="{11111111-1111-1111-1111-111111111111}">
      <dsp:nvSpPr><dsp:cNvPr id="101" name="Title Shape"/><dsp:cNvSpPr/></dsp:nvSpPr>
      <dsp:spPr>
        <a:xfrm><a:off x="${20 * EMU}" y="${10 * EMU}"/><a:ext cx="${120 * EMU}" cy="${40 * EMU}"/></a:xfrm>
        <a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 16667"/></a:avLst></a:prstGeom>
        <a:solidFill><a:schemeClr val="accent1"><a:alpha val="60000"/></a:schemeClr></a:solidFill>
        <a:ln w="12700"><a:solidFill><a:schemeClr val="lt1"/></a:solidFill><a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>
        <a:effectLst/>
      </dsp:spPr>
      <dsp:txBody>
        <a:bodyPr lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="ctr"/>
        <a:lstStyle/>
        <a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="2400" b="1"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:latin typeface="+mj-lt"/></a:rPr><a:t>Smart Title</a:t></a:r></a:p>
        <a:p><a:pPr algn="l"/><a:r><a:rPr lang="en-US" sz="1200" i="1"/><a:t>Second line</a:t></a:r></a:p>
      </dsp:txBody>
      <dsp:txXfrm><a:off x="${20 * EMU}" y="${10 * EMU}"/><a:ext cx="${120 * EMU}" cy="${40 * EMU}"/></dsp:txXfrm>
    </dsp:sp>
    <dsp:sp modelId="{22222222-2222-2222-2222-222222222222}">
      <dsp:nvSpPr><dsp:cNvPr id="102" name="Gradient Shape"/><dsp:cNvSpPr/></dsp:nvSpPr>
      <dsp:spPr>
        <a:xfrm><a:off x="${160 * EMU}" y="${20 * EMU}"/><a:ext cx="${80 * EMU}" cy="${80 * EMU}"/></a:xfrm>
        <a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>
        <a:gradFill>
          <a:gsLst>
            <a:gs pos="0"><a:srgbClr val="FF0000"><a:alpha val="80000"/></a:srgbClr></a:gs>
            <a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs>
          </a:gsLst>
          <a:lin ang="5400000" scaled="1"/>
        </a:gradFill>
      </dsp:spPr>
    </dsp:sp>
    <dsp:sp modelId="{33333333-3333-3333-3333-333333333333}">
      <dsp:nvSpPr><dsp:cNvPr id="103" name="Picture Shape"/><dsp:cNvSpPr/></dsp:nvSpPr>
      <dsp:spPr>
        <a:xfrm><a:off x="${250 * EMU}" y="${20 * EMU}"/><a:ext cx="${60 * EMU}" cy="${40 * EMU}"/></a:xfrm>
        <a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>
        <a:blipFill>
          <a:blip r:embed="rIdImg"><a:alphaModFix amt="50000"/></a:blip>
          <a:srcRect l="10000" r="20000"/>
        </a:blipFill>
        <a:ln w="19050"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:ln>
      </dsp:spPr>
    </dsp:sp>
    <dsp:sp modelId="{44444444-4444-4444-4444-444444444444}">
      <dsp:nvSpPr><dsp:cNvPr id="104" name="Offset Shape"/><dsp:cNvSpPr/></dsp:nvSpPr>
      <dsp:spPr>
        <a:xfrm><a:off x="${20 * EMU}" y="${120 * EMU}"/><a:ext cx="${100 * EMU}" cy="${50 * EMU}"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        <a:noFill/>
      </dsp:spPr>
      <dsp:txBody>
        <a:bodyPr anchor="t"/>
        <a:lstStyle/>
        <a:p><a:r><a:rPr lang="en-US" sz="1400"/><a:t>Offset label</a:t></a:r></a:p>
      </dsp:txBody>
      <dsp:txXfrm><a:off x="${30 * EMU}" y="${130 * EMU}"/><a:ext cx="${80 * EMU}" cy="${30 * EMU}"/></dsp:txXfrm>
    </dsp:sp>
    <dsp:grpSp>
      <dsp:nvGrpSpPr><dsp:cNvPr id="grp1" name="Inner Group"/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr>
      <dsp:grpSpPr>
        <a:xfrm>
          <a:off x="${200 * EMU}" y="${100 * EMU}"/><a:ext cx="${100 * EMU}" cy="${60 * EMU}"/>
          <a:chOff x="0" y="0"/><a:chExt cx="${200 * EMU}" cy="${120 * EMU}"/>
        </a:xfrm>
      </dsp:grpSpPr>
      <dsp:sp modelId="{55555555-5555-5555-5555-555555555555}">
        <dsp:nvSpPr><dsp:cNvPr id="7" name="Grouped Shape"/><dsp:cNvSpPr/></dsp:nvSpPr>
        <dsp:spPr>
          <a:xfrm><a:off x="${40 * EMU}" y="${20 * EMU}"/><a:ext cx="${80 * EMU}" cy="${40 * EMU}"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
          <a:solidFill><a:srgbClr val="112233"/></a:solidFill>
        </dsp:spPr>
        <dsp:txBody>
          <a:bodyPr anchor="ctr"/>
          <a:lstStyle/>
          <a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1000"/><a:t>Inside group</a:t></a:r></a:p>
        </dsp:txBody>
      </dsp:sp>
    </dsp:grpSp>
  </dsp:spTree>
</dsp:drawing>`;

interface FixtureOptions {
  /** Where the diagramDrawing relationship lives. */
  drawingRel?: "slide" | "data" | "none";
  omitDataRel?: boolean;
  drawingXml?: string;
}

function smartArtPackage(options: FixtureOptions = {}): Uint8Array {
  const drawingRel = options.drawingRel ?? "slide";
  const files: Record<string, string | Uint8Array> = {
    "[Content_Types].xml": CONTENT_TYPES,
    "_rels/.rels": ROOT_RELS,
    "ppt/presentation.xml": PRESENTATION_XML,
    "ppt/_rels/presentation.xml.rels": PRESENTATION_RELS,
    "ppt/slides/slide1.xml": SLIDE_XML,
    "ppt/slides/_rels/slide1.xml.rels": SLIDE_RELS({
      drawingRelInSlide: drawingRel === "slide",
      omitDataRel: options.omitDataRel ?? false,
    }),
    "ppt/slideLayouts/slideLayout1.xml": LAYOUT_XML,
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": LAYOUT_RELS,
    "ppt/slideMasters/slideMaster1.xml": MASTER_XML,
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": MASTER_RELS,
    "ppt/theme/theme1.xml": THEME_XML,
    "ppt/diagrams/data1.xml": DATA_XML(drawingRel === "slide"),
    "ppt/media/image1.png": TINY_PNG,
  };
  if (drawingRel !== "none") {
    files["ppt/diagrams/drawing1.xml"] =
      options.drawingXml ?? DRAWING_XML;
    files["ppt/diagrams/_rels/drawing1.xml.rels"] = DRAWING_RELS;
  }
  if (drawingRel === "data") {
    files["ppt/diagrams/_rels/data1.xml.rels"] = DATA_RELS;
  }
  return makePackage(files);
}

async function buildSmartArtScene(
  options: FixtureOptions = {},
): Promise<SlideScene> {
  const pres = await Presentation.open(smartArtPackage(options));
  return buildSlideScene(pres, 1);
}

function flatten(nodes: readonly SceneNode[]): SceneNode[] {
  const out: SceneNode[] = [];
  const visit = (list: readonly SceneNode[]): void => {
    for (const node of list) {
      out.push(node);
      if (node.kind === "group") visit(node.children);
    }
  };
  visit(nodes);
  return out;
}

function expectRGBA(
  actual: RGBA | undefined,
  expected: readonly [number, number, number, number?],
  tolerance = 0.5,
): void {
  expect(actual).toBeDefined();
  if (!actual) return;
  expect(actual.r).toBeCloseTo(expected[0], 0);
  expect(actual.g).toBeCloseTo(expected[1], 0);
  expect(actual.b).toBeCloseTo(expected[2], 0);
  expect(actual.a).toBeCloseTo(expected[3] ?? 1, 3);
  expect(Math.abs(actual.r - expected[0])).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.g - expected[1])).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.b - expected[2])).toBeLessThanOrEqual(tolerance);
}

function expectSolid(
  paint: Paint | undefined,
  expected: readonly [number, number, number, number?],
): void {
  expect(paint?.type).toBe("solid");
  if (paint?.type !== "solid") return;
  expectRGBA(paint.color, expected);
}

function childByName(
  group: SceneGroupNode,
  name: string,
): SceneNode | undefined {
  return group.children.find((child) => child.name === name);
}

describe("SmartArt diagram drawing", () => {
  test("renders dsp:drawing shapes, text, fills, picture fills, groups and z-order", async () => {
    const scene = await buildSmartArtScene();
    expect(scene.warnings).toEqual([]);
    expect(scene.nodes.map((n) => n.name)).toEqual([
      "Before",
      "Diagram 3",
      "After",
    ]);
    expect(scene.nodes.map((n) => n.kind)).toEqual([
      "shape",
      "group",
      "shape",
    ]);

    const group = scene.nodes[1];
    if (!group || group.kind !== "group") throw new Error("missing group");
    expect(group.id).toBe("4");
    expect(group.transform.x).toBeCloseTo(100, 4);
    expect(group.transform.y).toBeCloseTo(50, 4);
    expect(group.transform.width).toBeCloseTo(400, 4);
    expect(group.transform.height).toBeCloseTo(200, 4);
    expect(group.transform.rotation).toBeCloseTo(15, 4);
    expect(group.transform.flipH).toBe(true);
    expect(group.transform.flipV).toBe(false);

    expect(group.children.length).toBe(6);
    expect(group.children.map((n) => n.name)).toEqual([
      "Title Shape",
      "Gradient Shape",
      "Picture Shape",
      "Offset Shape",
      "Offset Shape Text",
      "Inner Group",
    ]);

    // Shape 1: roundRect, theme accent1 fill with alpha, theme lt1 stroke,
    // two paragraphs of text with run formatting.
    const title = group.children[0];
    if (!title || title.kind !== "shape") throw new Error("missing title");
    expect(title.geometry).toBe("roundRect");
    expect(title.adjustments?.[0]).toBeCloseTo(16667 / 100000, 6);
    expect(title.transform.x).toBeCloseTo(20, 4);
    expect(title.transform.y).toBeCloseTo(10, 4);
    expect(title.transform.width).toBeCloseTo(120, 4);
    expect(title.transform.height).toBeCloseTo(40, 4);
    expectSolid(title.fill, [0x44, 0x72, 0xc4, 0.6]);
    expect(title.stroke).toBeDefined();
    expect(title.stroke!.width).toBeCloseTo(12700 / EMU, 4);
    expect(title.stroke!.join).toBe("miter");
    expectSolid(title.stroke!.paint, [255, 255, 255, 1]);

    const titleText = title.text;
    expect(titleText).toBeDefined();
    expect(titleText!.anchor).toBe("middle");
    expect(titleText!.wrap).toBe(true);
    expect(titleText!.insets.left).toBeCloseTo(91440 / EMU, 4);
    expect(titleText!.insets.top).toBeCloseTo(45720 / EMU, 4);
    expect(titleText!.paragraphs.length).toBe(2);

    const para0 = titleText!.paragraphs[0]!;
    expect(para0.align).toBe("center");
    expect(para0.runs.length).toBe(1);
    const run0 = para0.runs[0]!;
    expect(run0.text).toBe("Smart Title");
    expect(run0.fontSize).toBeCloseTo(32, 4);
    expect(run0.fontFamily).toBe("Calibri");
    expect(run0.bold).toBe(true);
    expect(run0.italic).toBe(false);
    expectRGBA(run0.color, [255, 0, 0, 1]);

    const para1 = titleText!.paragraphs[1]!;
    expect(para1.align).toBe("left");
    const run1 = para1.runs[0]!;
    expect(run1.text).toBe("Second line");
    expect(run1.fontSize).toBeCloseTo(16, 4);
    expect(run1.bold).toBe(false);
    expect(run1.italic).toBe(true);
    expectRGBA(run1.color, [0, 0, 0, 1]);

    // Shape 2: ellipse with a linear gradient (two stops + per-stop alpha).
    const gradient = group.children[1];
    if (!gradient || gradient.kind !== "shape")
      throw new Error("missing gradient");
    expect(gradient.geometry).toBe("ellipse");
    expect(gradient.transform.x).toBeCloseTo(160, 4);
    expect(gradient.transform.y).toBeCloseTo(20, 4);
    expect(gradient.stroke).toBeUndefined();
    expect(gradient.text).toBeUndefined();
    expect(gradient.fill.type).toBe("linearGradient");
    if (gradient.fill.type !== "linearGradient")
      throw new Error("expected gradient");
    expect(gradient.fill.angle).toBeCloseTo(90, 4);
    expect(gradient.fill.stops.length).toBe(2);
    expect(gradient.fill.stops[0]!.position).toBeCloseTo(0, 6);
    expectRGBA(gradient.fill.stops[0]!.color, [255, 0, 0, 0.8]);
    expect(gradient.fill.stops[1]!.position).toBeCloseTo(1, 6);
    expectRGBA(gradient.fill.stops[1]!.color, [0, 0, 255, 1]);

    // Shape 3: picture fill on an ellipse with drawing-part image rel, crop,
    // alphaModFix and stroke.
    const picture = group.children[2];
    if (!picture || picture.kind !== "picture")
      throw new Error("missing picture");
    const picNode: ScenePictureNode = picture;
    expect(picNode.geometry).toBe("ellipse");
    expect(picNode.transform.x).toBeCloseTo(250, 4);
    expect(picNode.transform.y).toBeCloseTo(20, 4);
    expect(picNode.transform.width).toBeCloseTo(60, 4);
    expect(picNode.transform.height).toBeCloseTo(40, 4);
    expect(picNode.image.part).toBe("ppt/media/image1.png");
    expect(picNode.image.opacity).toBeCloseTo(0.5, 6);
    expect(picNode.image.crop).toBeDefined();
    expect(picNode.image.crop!.left).toBeCloseTo(0.1, 6);
    expect(picNode.image.crop!.top).toBeCloseTo(0, 6);
    expect(picNode.image.crop!.right).toBeCloseTo(0.2, 6);
    expect(picNode.image.crop!.bottom).toBeCloseTo(0, 6);
    expect(picNode.stroke).toBeDefined();
    expect(picNode.stroke!.width).toBeCloseTo(19050 / EMU, 4);
    expectSolid(picNode.stroke!.paint, [0, 255, 0, 1]);

    // Shape 4: dsp:txXfrm differs from spPr/xfrm, so text is emitted as a
    // positioned sibling after the shape instead of inside its box.
    const offsetShape = group.children[3];
    if (!offsetShape || offsetShape.kind !== "shape")
      throw new Error("missing offset shape");
    expect(offsetShape.geometry).toBe("rect");
    expect(offsetShape.fill).toEqual({ type: "none" });
    expect(offsetShape.text).toBeUndefined();
    expect(offsetShape.transform.x).toBeCloseTo(20, 4);
    expect(offsetShape.transform.y).toBeCloseTo(120, 4);

    const offsetText = group.children[4];
    if (!offsetText || offsetText.kind !== "shape")
      throw new Error("missing offset text");
    expect(offsetText.name).toBe("Offset Shape Text");
    expect(offsetText.fill).toEqual({ type: "none" });
    expect(offsetText.stroke).toBeUndefined();
    expect(offsetText.transform.x).toBeCloseTo(30, 4);
    expect(offsetText.transform.y).toBeCloseTo(130, 4);
    expect(offsetText.transform.width).toBeCloseTo(80, 4);
    expect(offsetText.transform.height).toBeCloseTo(30, 4);
    const offsetRun = offsetText.text!.paragraphs[0]!.runs[0]!;
    expect(offsetRun.text).toBe("Offset label");
    expect(offsetRun.fontSize).toBeCloseTo((14 * 96) / 72, 4);

    // Nested dsp:grpSp: child space 200x120 px mapped into 100x60 px box.
    const inner = group.children[5];
    if (!inner || inner.kind !== "group")
      throw new Error("missing inner group");
    expect(inner.id).toBe("grp1");
    expect(inner.transform.x).toBeCloseTo(200, 4);
    expect(inner.transform.y).toBeCloseTo(100, 4);
    expect(inner.transform.width).toBeCloseTo(100, 4);
    expect(inner.transform.height).toBeCloseTo(60, 4);
    expect(inner.children.length).toBe(1);
    const grouped = inner.children[0];
    if (!grouped || grouped.kind !== "shape")
      throw new Error("missing grouped shape");
    expect(grouped.id).toBe("7");
    expect(grouped.transform.x).toBeCloseTo(20, 4);
    expect(grouped.transform.y).toBeCloseTo(10, 4);
    expect(grouped.transform.width).toBeCloseTo(40, 4);
    expect(grouped.transform.height).toBeCloseTo(20, 4);
    expectSolid(grouped.fill, [0x11, 0x22, 0x33, 1]);
    const groupedRun = grouped.text!.paragraphs[0]!.runs[0]!;
    expect(groupedRun.text).toBe("Inside group");
    expect(groupedRun.fontSize).toBeCloseTo((10 * 96) / 72, 4);

    // All nodes share unique ids and finite transforms; scale doubles metrics.
    const all = flatten(scene.nodes);
    const ids = all.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const node of all) {
      expect(Number.isFinite(node.transform.x)).toBe(true);
      expect(Number.isFinite(node.transform.y)).toBe(true);
    }

    const pres = await Presentation.open(smartArtPackage());
    const builder = new SceneBuilder(pres, { scale: 2 });
    const builderScaled = await builder.buildSlide(1);
    expect(builderScaled.width).toBeCloseTo(scene.width * 2, 4);
    const scaledGroup = builderScaled.nodes[1];
    if (!scaledGroup || scaledGroup.kind !== "group")
      throw new Error("missing scaled group");
    expect(scaledGroup.transform.x).toBeCloseTo(200, 4);
    expect(scaledGroup.transform.width).toBeCloseTo(800, 4);
    expect(scaledGroup.children[0]!.transform.width).toBeCloseTo(240, 4);
    expect(await builder.buildSlide(1)).toBe(builderScaled);
  });

  test("finds the drawing part through the diagram data part's relationships", async () => {
    const scene = await buildSmartArtScene({ drawingRel: "data" });
    expect(scene.warnings).toEqual([]);
    const group = scene.nodes[1];
    if (!group || group.kind !== "group") throw new Error("missing group");
    expect(group.children.map((n) => n.name)).toEqual([
      "Title Shape",
      "Gradient Shape",
      "Picture Shape",
      "Offset Shape",
      "Offset Shape Text",
      "Inner Group",
    ]);
    const picture = childByName(group, "Picture Shape");
    if (!picture || picture.kind !== "picture")
      throw new Error("missing picture");
    expect(picture.image.part).toBe("ppt/media/image1.png");
    const title = childByName(group, "Title Shape");
    if (!title || title.kind !== "shape") throw new Error("missing title");
    expect(title.text!.paragraphs[0]!.runs[0]!.text).toBe("Smart Title");
  });

  test("missing drawing relationship warns once and keeps other slide nodes", async () => {
    const scene = await buildSmartArtScene({ drawingRel: "none" });
    expect(scene.nodes.map((n) => n.name)).toEqual(["Before", "After"]);
    expect(scene.nodes.every((n) => n.kind === "shape")).toBe(true);
    expect(scene.warnings.length).toBe(1);
    const warning = scene.warnings[0]!;
    expect(warning.startsWith("slide 1: ")).toBe(true);
    expect(warning).toContain("SmartArt");
    expect(warning).toContain("diagram drawing relationship not found");
    expect(scene.nodes.some((n) => n.kind === "group")).toBe(false);
  });

  test("malformed drawing part warns without throwing", async () => {
    const scene = await buildSmartArtScene({
      drawingXml: "<dsp:drawing",
    });
    expect(scene.nodes.map((n) => n.name)).toEqual(["Before", "After"]);
    expect(scene.warnings.length).toBe(1);
    const warning = scene.warnings[0]!;
    expect(warning).toContain("SmartArt");
    expect(warning).toContain("diagram drawing part");
    expect(warning).toContain("could not be parsed");
  });

  test("missing diagram data relationship warns without throwing", async () => {
    const scene = await buildSmartArtScene({ omitDataRel: true });
    expect(scene.nodes.map((n) => n.name)).toEqual(["Before", "After"]);
    expect(scene.warnings.length).toBe(1);
    const warning = scene.warnings[0]!;
    expect(warning).toContain("SmartArt");
    expect(warning).toContain('diagram data relationship "rId2" not found');
  });
});
