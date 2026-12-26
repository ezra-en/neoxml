import { describe, expect, test } from "bun:test";
import { Presentation, SceneBuilder } from "../src/index.ts";
import {
  renderSlide,
  type Ctx2D,
  type ImageProvider,
  type ImageResource,
} from "../src/render/canvas2d.ts";
import { crc32, writeZip, type ZipWriteEntry } from "../src/opc/writer.ts";
import { collectImageParts } from "../src/render/images.ts";
import type {
  SceneConnectorNode,
  SceneShapeNode,
  SlideScene,
} from "../src/scene/types.ts";

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

const SP_TREE_STUB =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
  '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

const THEME_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  `<a:theme ${NS} name="Test"><a:themeElements>
    <a:clrScheme name="Test">
      <a:dk1><a:srgbClr val="000000"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="44546A"/></a:dk2>
      <a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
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
      <a:majorFont><a:latin typeface="Georgia"/></a:majorFont>
      <a:minorFont><a:latin typeface="Arial"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Test">
      <a:fillStyleLst/>
      <a:lnStyleLst/>
      <a:effectStyleLst/>
      <a:bgFillStyleLst/>
    </a:fmtScheme>
  </a:themeElements></a:theme>`;

const DEFAULT_MASTER_TXSTYLES = `
  <p:titleStyle><a:lvl1pPr><a:defRPr sz="4400"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle>
  <p:bodyStyle><a:lvl1pPr><a:defRPr sz="3200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr></p:bodyStyle>
  <p:otherStyle>
    <a:defPPr><a:defRPr lang="en-US"/></a:defPPr>
    <a:lvl1pPr><a:defRPr sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr>
  </p:otherStyle>`;

const DEFAULT_TEXT_STYLE = `
  <p:defaultTextStyle>
    <a:defPPr><a:defRPr lang="en-US"/></a:defPPr>
    <a:lvl1pPr><a:defRPr sz="2400"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="Times New Roman"/></a:defRPr></a:lvl1pPr>
  </p:defaultTextStyle>`;

interface SyntheticDeckOptions {
  slideBody: string;
  defaultTextStyle?: string;
  masterTxStyles?: string;
  slideRelsExtra?: string;
  extraParts?: Record<string, string | Uint8Array>;
}

function syntheticDeck(opts: SyntheticDeckOptions): Uint8Array {
  const files: Record<string, string | Uint8Array> = {
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
    "ppt/presentation.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation ${NS}>
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000" type="screen4x3"/>
  ${opts.defaultTextStyle ?? ""}
</p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
    "ppt/slides/slide1.xml":
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sld ${NS}><p:cSld><p:spTree>${SP_TREE_STUB}${opts.slideBody}</p:spTree></p:cSld></p:sld>`,
    "ppt/slides/_rels/slide1.xml.rels":
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
      `${opts.slideRelsExtra ?? ""}</Relationships>`,
    "ppt/slideLayouts/slideLayout1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout ${NS}><p:cSld name="Blank"><p:spTree>${SP_TREE_STUB}</p:spTree></p:cSld></p:sldLayout>`,
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels":
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    "ppt/slideMasters/slideMaster1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster ${NS}>
  <p:cSld><p:spTree>${SP_TREE_STUB}</p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:txStyles>${opts.masterTxStyles ?? DEFAULT_MASTER_TXSTYLES}</p:txStyles>
</p:sldMaster>`,
    "ppt/slideMasters/_rels/slideMaster1.xml.rels":
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`,
    "ppt/theme/theme1.xml": THEME_XML,
    ...opts.extraParts,
  };
  const encoder = new TextEncoder();
  const entries: ZipWriteEntry[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data =
      typeof content === "string" ? encoder.encode(content) : content;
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

async function buildScene(opts: SyntheticDeckOptions): Promise<SlideScene> {
  const pres = await Presentation.open(syntheticDeck(opts));
  return new SceneBuilder(pres).buildSlide(1);
}

function shapes(scene: SlideScene): SceneShapeNode[] {
  return scene.nodes.filter((n): n is SceneShapeNode => n.kind === "shape");
}

function connectors(scene: SlideScene): SceneConnectorNode[] {
  return scene.nodes.filter(
    (n): n is SceneConnectorNode => n.kind === "connector",
  );
}

function textBoxXml(
  id: string,
  name: string,
  rPrXml: string,
  text: string,
): string {
  return `<p:sp>
    <p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="476250"/></a:xfrm>
      <a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/>
    </p:spPr>
    <p:txBody><a:bodyPr wrap="none"/><a:lstStyle/>
      <a:p><a:r>${rPrXml}<a:t>${text}</a:t></a:r></a:p>
    </p:txBody>
  </p:sp>`;
}

function lineShapeXml(id: string, name: string, ln: string): string {
  return `<p:sp>
    <p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="952500" y="952500"/><a:ext cx="1905000" cy="0"/></a:xfrm>
      <a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:noFill/>
      <a:ln w="12700">${ln}</a:ln>
    </p:spPr>
    <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody>
  </p:sp>`;
}

function connectorXml(id: string, name: string, ln: string): string {
  return `<p:cxnSp>
    <p:nvCxnSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>
    <p:spPr>
      <a:xfrm><a:off x="952500" y="952500"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
      <a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom>
      <a:ln w="12700">${ln}</a:ln>
    </p:spPr>
  </p:cxnSp>`;
}

// ---------------------------------------------------------------------------
// Recording mock 2D context (minimal subset used by static rendering)
// ---------------------------------------------------------------------------

interface RecordedOp {
  op: string;
  args: unknown[];
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  globalAlpha: number;
  dash: number[];
}

class RecordingCtx {
  fillStyle: unknown = "#000000";
  strokeStyle: unknown = "#000000";
  font = "10px sans-serif";
  lineWidth = 1;
  globalAlpha = 1;
  textBaseline = "alphabetic";
  textAlign = "left";
  lineCap = "butt";
  lineJoin = "miter";
  calls: RecordedOp[] = [];
  #dash: number[] = [];
  #stack: Array<{
    fillStyle: unknown;
    strokeStyle: unknown;
    font: string;
    lineWidth: number;
    globalAlpha: number;
    textBaseline: string;
    textAlign: string;
    lineCap: string;
    lineJoin: string;
    dash: number[];
  }> = [];

  #record(op: string, args: unknown[]): void {
    this.calls.push({
      op,
      args,
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      lineWidth: this.lineWidth,
      globalAlpha: this.globalAlpha,
      dash: this.#dash.slice(),
    });
  }

  save(): void {
    this.#stack.push({
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      font: this.font,
      lineWidth: this.lineWidth,
      globalAlpha: this.globalAlpha,
      textBaseline: this.textBaseline,
      textAlign: this.textAlign,
      lineCap: this.lineCap,
      lineJoin: this.lineJoin,
      dash: this.#dash.slice(),
    });
    this.#record("save", []);
  }
  restore(): void {
    const state = this.#stack.pop();
    if (state) {
      this.fillStyle = state.fillStyle;
      this.strokeStyle = state.strokeStyle;
      this.font = state.font;
      this.lineWidth = state.lineWidth;
      this.globalAlpha = state.globalAlpha;
      this.textBaseline = state.textBaseline;
      this.textAlign = state.textAlign;
      this.lineCap = state.lineCap;
      this.lineJoin = state.lineJoin;
      this.#dash = state.dash;
    }
    this.#record("restore", []);
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.#record("clearRect", [x, y, w, h]);
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.#record("fillRect", [x, y, w, h]);
  }
  translate(x: number, y: number): void {
    this.#record("translate", [x, y]);
  }
  rotate(angle: number): void {
    this.#record("rotate", [angle]);
  }
  scale(x: number, y: number): void {
    this.#record("scale", [x, y]);
  }
  beginPath(): void {
    this.#record("beginPath", []);
  }
  closePath(): void {
    this.#record("closePath", []);
  }
  moveTo(x: number, y: number): void {
    this.#record("moveTo", [x, y]);
  }
  lineTo(x: number, y: number): void {
    this.#record("lineTo", [x, y]);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.#record("rect", [x, y, w, h]);
  }
  arc(...args: number[]): void {
    this.#record("arc", args);
  }
  arcTo(...args: number[]): void {
    this.#record("arcTo", args);
  }
  ellipse(...args: number[]): void {
    this.#record("ellipse", args);
  }
  bezierCurveTo(...args: number[]): void {
    this.#record("bezierCurveTo", args);
  }
  clip(): void {
    this.#record("clip", []);
  }
  fill(): void {
    this.#record("fill", []);
  }
  stroke(): void {
    this.#record("stroke", []);
  }
  fillText(text: string, x: number, y: number): void {
    this.#record("fillText", [text, x, y]);
  }
  setLineDash(segments: number[]): void {
    this.#dash = segments.slice();
    this.#record("setLineDash", [segments.slice()]);
  }
  drawImage(...args: unknown[]): void {
    this.#record("drawImage", args);
  }
}

function render(scene: SlideScene, images?: ImageProvider) {
  const ctx = new RecordingCtx();
  const stats = renderSlide(
    ctx as unknown as Ctx2D,
    scene,
    images ? { images } : undefined,
  );
  return { ctx, stats };
}

// ---------------------------------------------------------------------------
// 1. defaultTextStyle inheritance
// ---------------------------------------------------------------------------

describe("presentation defaultTextStyle precedence", () => {
  test("non-placeholder text box uses defaultTextStyle font/size over master otherStyle", async () => {
    const scene = await buildScene({
      defaultTextStyle: DEFAULT_TEXT_STYLE,
      slideBody:
        textBoxXml("2", "Text Box", '<a:rPr lang="en-US"/>', "Hello") +
        `<p:sp>
          <p:nvSpPr><p:cNvPr id="3" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
          <p:spPr>
            <a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="476250"/></a:xfrm>
            <a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/>
          </p:spPr>
          <p:txBody><a:bodyPr wrap="none"/><a:lstStyle/>
            <a:p><a:r><a:rPr lang="en-US"/><a:t>Title</a:t></a:r></a:p>
          </p:txBody>
        </p:sp>` +
        textBoxXml(
          "4",
          "Override",
          '<a:rPr lang="en-US" sz="1400"><a:latin typeface="Courier New"/></a:rPr>',
          "Override",
        ),
    });
    const all = shapes(scene);
    const hello = all.find((s) => s.name === "Text Box")!;
    const title = all.find((s) => s.name === "Title")!;
    const override = all.find((s) => s.name === "Override")!;

    const helloRun = hello.text!.paragraphs[0]!.runs[0]!;
    expect(helloRun.fontFamily).toBe("Times New Roman");
    expect(helloRun.fontSize).toBeCloseTo(32, 6); // 24pt at 96dpi
    expect(helloRun.color.r).toBe(0);
    expect(helloRun.color.g).toBe(0);
    expect(helloRun.color.b).toBe(0);

    // Placeholders still resolve master titleStyle ahead of defaultTextStyle.
    const titleRun = title.text!.paragraphs[0]!.runs[0]!;
    expect(titleRun.fontFamily).toBe("Georgia");
    expect(titleRun.fontSize).toBeCloseTo((44 * 96) / 72, 6);

    // Explicit run props override defaultTextStyle.
    const overrideRun = override.text!.paragraphs[0]!.runs[0]!;
    expect(overrideRun.fontFamily).toBe("Courier New");
    expect(overrideRun.fontSize).toBeCloseTo((14 * 96) / 72, 6);
  });
});

// ---------------------------------------------------------------------------
// 2. Line-end decorations (arrowheads)
// ---------------------------------------------------------------------------

describe("line arrowheads", () => {
  test("parses headEnd/tailEnd type, width and length onto strokes", async () => {
    const scene = await buildScene({
      slideBody:
        lineShapeXml(
          "2",
          "Line",
          '<a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:headEnd type="arrow" w="sm" len="lg"/><a:tailEnd type="triangle" w="med" len="med"/>',
        ) +
        lineShapeXml(
          "3",
          "NoneLine",
          '<a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:headEnd type="none" w="sm" len="sm"/><a:tailEnd/>',
        ) +
        connectorXml(
          "4",
          "Connector",
          '<a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:headEnd type="diamond"/><a:tailEnd type="stealth" w="lg" len="sm"/>',
        ),
    });
    const line = shapes(scene).find((s) => s.name === "Line")!;
    expect(line.stroke?.headEnd).toEqual({
      type: "arrow",
      width: "sm",
      length: "lg",
    });
    expect(line.stroke?.tailEnd).toEqual({
      type: "triangle",
      width: "med",
      length: "med",
    });

    const noneLine = shapes(scene).find((s) => s.name === "NoneLine")!;
    expect(noneLine.stroke?.headEnd).toBeUndefined();
    expect(noneLine.stroke?.tailEnd).toBeUndefined();

    const conn = connectors(scene)[0]!;
    expect(conn.stroke?.headEnd).toEqual({ type: "diamond" });
    expect(conn.stroke?.tailEnd).toEqual({
      type: "stealth",
      width: "lg",
      length: "sm",
    });
  });

  test("renders filled arrowheads after stroking lines/connectors", async () => {
    const scene = await buildScene({
      slideBody:
        lineShapeXml(
          "2",
          "Line",
          '<a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:headEnd type="triangle" w="med" len="med"/><a:tailEnd type="diamond" w="sm" len="lg"/>',
        ) +
        connectorXml(
          "3",
          "Connector",
          '<a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:headEnd type="oval" w="med" len="med"/><a:tailEnd type="arrow" w="med" len="med"/>',
        ),
    });
    const { ctx } = render(scene);
    const fills = ctx.calls.filter((c) => c.op === "fill");
    // Line: triangle + diamond (2 fills). Connector: oval (1 fill); arrow is
    // an open stroked head (no fill).
    expect(fills.length).toBe(3);
    for (const fill of fills) {
      expect(fill.fillStyle).toBe("rgba(0, 0, 0, 1)");
    }
    // Connector draws a second open-arrow stroke after its shaft stroke.
    const connectorStrokes = ctx.calls.filter((c) => c.op === "stroke");
    expect(connectorStrokes.length).toBeGreaterThanOrEqual(3);
  });
});

// ---------------------------------------------------------------------------
// 3. Shape blipFill image fills
// ---------------------------------------------------------------------------

describe("shape blipFill image fills", () => {
  const shapeBlipXml = `<p:sp>
    <p:nvSpPr><p:cNvPr id="2" name="Filled Shape"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
      <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
      <a:blipFill dpi="0" rotWithShape="0">
        <a:blip r:embed="rId2"><a:alphaModFix amt="50000"/></a:blip>
        <a:srcRect l="10000" t="20000" r="30000" b="40000"/>
        <a:stretch><a:fillRect/></a:stretch>
      </a:blipFill>
      <a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>
    </p:spPr>
    <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody>
  </p:sp>`;

  const IMAGE_REL =
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>';

  test("builder resolves stretch blipFill to imageFill with crop and opacity", async () => {
    const scene = await buildScene({
      slideBody: shapeBlipXml,
      slideRelsExtra: IMAGE_REL,
      extraParts: { "ppt/media/image1.png": new Uint8Array([1, 2, 3, 4]) },
    });
    const shape = shapes(scene)[0]!;
    expect(shape.fill).toEqual({ type: "none" });
    expect(shape.imageFill?.part).toBe("ppt/media/image1.png");
    expect(shape.imageFill?.crop).toEqual({
      left: 0.1,
      top: 0.2,
      right: 0.3,
      bottom: 0.4,
    });
    expect(shape.imageFill?.opacity).toBeCloseTo(0.5, 6);
    expect(scene.warnings.filter((w) => w.includes("blipFill"))).toEqual([]);
    // ImageStore/collectImageParts must include shape image fills.
    expect(collectImageParts(scene)).toContain("ppt/media/image1.png");
  });

  test("renders the image fill clipped to the shape before stroke", async () => {
    const scene = await buildScene({
      slideBody: shapeBlipXml,
      slideRelsExtra: IMAGE_REL,
      extraParts: { "ppt/media/image1.png": new Uint8Array([1, 2, 3, 4]) },
    });
    const source = {} as CanvasImageSource;
    const resource: ImageResource = { source, width: 100, height: 80 };
    const images: ImageProvider = {
      get: (part) => (part === "ppt/media/image1.png" ? resource : undefined),
    };
    const { ctx, stats } = render(scene, images);
    expect(stats.images).toBe(1);
    expect(stats.missingImages).toEqual([]);
    const ops = ctx.calls.map((c) => c.op);
    const clipIndex = ops.indexOf("clip");
    const drawIndex = ops.indexOf("drawImage");
    const strokeIndex = ops.indexOf("stroke");
    expect(clipIndex).toBeGreaterThanOrEqual(0);
    expect(drawIndex).toBeGreaterThan(clipIndex);
    expect(strokeIndex).toBeGreaterThan(drawIndex);
    const draw = ctx.calls[drawIndex]!;
    expect(draw.args[0]).toBe(source);
    // Crop 100x80: left 10, top 16, sw 60, sh 32; destination 200x100 px.
    const expectedArgs = [10, 16, 60, 32, 0, 0, 200, 100];
    const actualArgs = draw.args.slice(1) as number[];
    expect(actualArgs.length).toBe(expectedArgs.length);
    for (let i = 0; i < expectedArgs.length; i++) {
      expect(actualArgs[i]).toBeCloseTo(expectedArgs[i]!, 6);
    }
    expect(draw.globalAlpha).toBeCloseTo(0.5, 6);
  });

  test("missing shape image fill is recorded, not drawn", async () => {
    const scene = await buildScene({
      slideBody: shapeBlipXml,
      slideRelsExtra: IMAGE_REL,
      extraParts: { "ppt/media/image1.png": new Uint8Array([1, 2, 3, 4]) },
    });
    const { ctx, stats } = render(scene);
    expect(stats.images).toBe(0);
    expect(stats.missingImages).toEqual(["ppt/media/image1.png"]);
    expect(ctx.calls.some((c) => c.op === "drawImage")).toBe(false);
    // The shape outline is still stroked.
    expect(ctx.calls.some((c) => c.op === "stroke")).toBe(true);
  });

  test("tile blipFill warns and falls back to a stretched fill", async () => {
    const tileXml = shapeBlipXml.replace(
      '<a:stretch><a:fillRect/></a:stretch>',
      '<a:tile tx="0" ty="0" sx="100000" sy="100000"/>',
    );
    const scene = await buildScene({
      slideBody: tileXml,
      slideRelsExtra: IMAGE_REL,
      extraParts: { "ppt/media/image1.png": new Uint8Array([1, 2, 3, 4]) },
    });
    const shape = shapes(scene)[0]!;
    expect(shape.imageFill?.part).toBe("ppt/media/image1.png");
    expect(scene.warnings.some((w) => w.includes("tile"))).toBe(true);
  });
});
