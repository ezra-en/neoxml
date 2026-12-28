import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  EditableDocument,
  MceMustUnderstandError,
  OpcPackage,
  Presentation,
  SceneBuilder,
  childrenNamed,
  crc32,
  flattenElements,
  isRelationshipType,
  mapOoxmlTextAnchor,
  openZip,
  parseContentTypesXml,
  parseOoxmlNumber,
  parseOoxmlOnOff,
  parseOoxmlPercent,
  parseXml,
  preprocessMce,
  relationshipTypeLocalName,
  resolveNamespacePrefix,
  writeZip,
  type XmlElement,
  type XmlNamespaceScope,
} from "../src/index.ts";
import { parseChartXml } from "../src/scene/chart.ts";
import { resolveColorElement } from "../src/scene/color.ts";

const SYNTHETIC = join(import.meta.dir, "../../../tools/conformance/fixtures/synthetic");
const fixtureBytes = (name: string) => new Uint8Array(readFileSync(join(SYNTHETIC, name)));

const STRICT_P = "http://purl.oclc.org/ooxml/presentationml/main";
const STRICT_A = "http://purl.oclc.org/ooxml/drawingml/main";
const STRICT_R = "http://purl.oclc.org/ooxml/officeDocument/relationships";
const TRANS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const TRANS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const TRANS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006";
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types";

function prefixOf(qname: string): string {
  const i = qname.indexOf(":");
  return i < 0 ? "" : qname.slice(0, i);
}

function assertNamespaceWellFormed(root: XmlElement): void {
  const visit = (el: XmlElement, parentScopes: XmlNamespaceScope): void => {
    const scopes = [...parentScopes, el.attrs];
    if (el.name.includes(":")) {
      const prefix = prefixOf(el.name);
      if (resolveNamespacePrefix(prefix, scopes) === undefined) {
        throw new Error("undeclared prefix on element " + el.name);
      }
    }
    for (const key of Object.keys(el.attrs)) {
      if (key === "xmlns" || key.startsWith("xmlns:")) continue;
      if (key.includes(":")) {
        const prefix = prefixOf(key);
        if (resolveNamespacePrefix(prefix, scopes) === undefined) {
          throw new Error("undeclared prefix on attribute " + key);
        }
      }
    }
    for (const child of el.children) {
      if (child.kind === "element") visit(child, scopes);
    }
  };
  visit(root, []);
}

function slideXmlWithShape(shapeXml: string, pPrefix: string, aPrefix: string): string {
  const p = pPrefix === "" ? "" : pPrefix + ":";
  const a = aPrefix === "" ? "" : aPrefix + ":";
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    "<" +
    p +
    'sld xmlns="' +
    STRICT_P +
    '" xmlns:' +
    aPrefix +
    '="' +
    STRICT_A +
    '" xmlns:r="' +
    STRICT_R +
    '">' +
    "<" +
    p +
    "cSld><" +
    p +
    "spTree><" +
    p +
    "nvGrpSpPr><" +
    p +
    'cNvPr id="1" name=""/><' +
    p +
    "cNvGrpSpPr/><" +
    p +
    "nvPr/></" +
    p +
    "nvGrpSpPr><" +
    p +
    "grpSpPr/>" +
    shapeXml +
    "</" +
    p +
    "spTree></" +
    p +
    "cSld><" +
    p +
    "clrMapOvr><" +
    a +
    "masterClrMapping/></" +
    p +
    "clrMapOvr></" +
    p +
    "sld>"
  );
}

describe("P0-1 Strict datatype normalisation", () => {
  test("datatype helpers accept Strict % strings and Transitional integers", () => {
    expect(parseOoxmlPercent("50%")).toBe(0.5);
    expect(parseOoxmlPercent("150%")).toBe(1.5);
    expect(parseOoxmlPercent("-12.5%")).toBe(-0.125);
    expect(parseOoxmlPercent("50000")).toBe(0.5);
    expect(parseOoxmlPercent("150000")).toBe(1.5);
    expect(parseOoxmlPercent("bogus")).toBeUndefined();
    expect(parseOoxmlNumber(" 42 ")).toBe(42);
    expect(parseOoxmlNumber("Infinity")).toBeUndefined();
    expect(parseOoxmlOnOff("1")).toBe(true);
    expect(parseOoxmlOnOff("false")).toBe(false);
    expect(mapOoxmlTextAnchor("dist")).toBe("distributed");
    expect(mapOoxmlTextAnchor("just")).toBe("distributed");
    expect(mapOoxmlTextAnchor("ctr")).toBe("middle");
    expect(mapOoxmlTextAnchor("weird")).toBeUndefined();
  });

  test("strict-percent.pptx scene keeps gradient stops, distributed anchor and 1.5 line spacing", async () => {
    const pres = await Presentation.open(fixtureBytes("strict-percent.pptx"));
    const slide = await pres.slide(1);
    expect(slide.elements.length).toBe(1);
    const [scene] = await new SceneBuilder(pres).buildAll();
    expect(scene!.warnings).toEqual([]);
    const node = scene!.nodes[0]!;
    expect(node.kind).toBe("shape");
    if (node.kind !== "shape") return;
    expect(node.fill.type).toBe("linearGradient");
    if (node.fill.type === "linearGradient") {
      expect(node.fill.stops.map((s) => s.position)).toEqual([0, 0.5, 1]);
      expect(node.fill.stops.map((s) => s.color)).toEqual([
        { r: 0, g: 0, b: 0, a: 1 },
        { r: 255, g: 0, b: 0, a: 1 },
        { r: 255, g: 255, b: 255, a: 1 },
      ]);
    }
    expect(node.text?.anchor).toBe("distributed");
    expect(node.text?.paragraphs[0]?.lineSpacing).toEqual({
      type: "percent",
      value: 1.5,
    });
  });

  test("Strict colour transforms and percentage chart attributes normalise", () => {
    const ctx = {
      colors: { accent1: { r: 0, g: 0, b: 0, a: 1 } },
      clrMap: { accent1: "accent1" },
    };
    const el = parseXml(
      '<a:schemeClr xmlns:a="' + STRICT_A + '" val="accent1"><a:tint val="50%"/></a:schemeClr>',
    );
    expect(resolveColorElement(el, ctx)).toEqual({
      r: 128,
      g: 128,
      b: 128,
      a: 1,
    });
    const chart = parseChartXml(
      parseXml(
        '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="' +
          TRANS_A +
          '"><c:chart><c:plotArea><c:doughnutChart><c:holeSize val="60%"/>' +
          '<c:ser><c:val><c:numRef><c:numCache><c:ptCount val="1"/>' +
          '<c:pt idx="0"><c:v>10</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
          "</c:doughnutChart></c:plotArea></c:chart></c:chartSpace>",
      ),
      { colorCtx: ctx },
    );
    expect(chart?.type).toBe("doughnut");
    expect(chart?.holeSize).toBe(0.6);
  });
});

describe("P0-2/P0-3 prefix-aware editing", () => {
  test("strict-alt-prefix.pptx edit uses original Strict prefixes", async () => {
    const doc = await EditableDocument.open(fixtureBytes("strict-alt-prefix.pptx"));
    const scene = await doc.scene(1);
    await doc.translateNode(1, "2", 12, 0);
    const saved = await doc.save();
    const pkg = OpcPackage.open(saved);
    const xmlText = await pkg.text("ppt/slides/slide1.xml");
    expect(xmlText).not.toContain("<a:");
    expect(xmlText).not.toContain("<p:");
    expect(xmlText).toContain("<dml:xfrm");
    expect(xmlText).toContain("<dml:off");
    expect(xmlText).toContain("<dml:ext");
    assertNamespaceWellFormed(parseXml(xmlText));
    expect(xmlText).toContain(STRICT_P);
    const reopened = await Presentation.open(saved);
    const scene2 = await new SceneBuilder(reopened).buildSlide(1);
    expect(scene2.nodes[0]?.transform.x).toBeCloseTo(scene.nodes[0]!.transform.x + 12, 3);
  });

  test("editing default-namespace slide with no DrawingML prefix declares prefixes", async () => {
    const pkg = OpcPackage.open(fixtureBytes("hidden-slide.pptx"));
    const a = STRICT_A;
    const shape =
      '<sp><nvSpPr><cNvPr id="2" name="Body 1"/><cNvSpPr/><nvPr><ph type="body" idx="1"/></nvPr></nvSpPr>' +
      '<spPr/><txBody><a:bodyPr xmlns:a="' +
      a +
      '"/><a:lstStyle xmlns:a="' +
      a +
      '"/>' +
      '<a:p xmlns:a="' +
      a +
      '"><a:r><a:rPr lang="en-US"/><a:t>Hello</a:t></a:r></a:p></txBody></sp>';
    const xml = slideXmlWithShape(shape, "", "a");
    // root default namespace is Strict PML, shape uses unprefixed PML names.
    pkg.setPart("ppt/slides/slide1.xml", xml);
    const doc = await EditableDocument.open(await Presentation.open(pkg));
    await doc.translateNode(1, "2", 5, 3);
    const savedPkg = OpcPackage.open(await doc.save());
    const editedText = await savedPkg.text("ppt/slides/slide1.xml");
    assertNamespaceWellFormed(parseXml(editedText));
    expect(editedText).toContain(STRICT_A);
    expect(editedText).toContain("off");
    expect(editedText).toContain("ext");
  });

  test("editing Transitional slide with missing xmlns:a emits declaration", async () => {
    const pkg = OpcPackage.open(fixtureBytes("hidden-slide.pptx"));
    const xml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sld xmlns:p="' +
      TRANS_P +
      '" xmlns:r="' +
      TRANS_R +
      '">' +
      '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Body 1"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr/><p:txBody><a:bodyPr xmlns:a="' +
      TRANS_A +
      '"/><a:lstStyle xmlns:a="' +
      TRANS_A +
      '"/>' +
      '<a:p xmlns:a="' +
      TRANS_A +
      '"><a:r><a:rPr lang="en-US"/><a:t>Hello</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping xmlns:a="' +
      TRANS_A +
      '"/></p:clrMapOvr></p:sld>';
    pkg.setPart("ppt/slides/slide1.xml", xml);
    const doc = await EditableDocument.open(await Presentation.open(pkg));
    await doc.translateNode(1, "2", 1, 1);
    const savedPkg = OpcPackage.open(await doc.save());
    const editedText = await savedPkg.text("ppt/slides/slide1.xml");
    assertNamespaceWellFormed(parseXml(editedText));
    expect(editedText).toContain("xmlns:a");
    expect(editedText).toContain(TRANS_A);
  });
});

describe("P0-4 general MCE preprocessing", () => {
  test("mce-shape.pptx yields model element and scene node from MCE shape", async () => {
    const pres = await Presentation.open(fixtureBytes("mce-shape.pptx"));
    const slides = await pres.slides();
    const elements = flattenElements(slides[0]!.elements);
    expect(elements.length).toBe(1);
    expect(elements[0]!.id).toBe("2");
    expect(elements[0]!.text).toBe("Hello");
    const [scene] = await new SceneBuilder(pres).buildAll();
    expect(scene!.nodes.length).toBe(1);
    expect(scene!.nodes[0]!.kind).toBe("shape");
    expect(scene!.warnings).toEqual([]);
  });

  test("unknown Choice falls back; nested MCE and Ignorable are handled", () => {
    const xml =
      '<p:sld xmlns:p="' +
      TRANS_P +
      '" xmlns:a="' +
      TRANS_A +
      '" xmlns:mc="' +
      MC_NS +
      '" xmlns:unk="urn:unknown" mc:Ignorable="unk">' +
      '<p:cSld><p:spTree><unk:sp><p:cNvPr id="99" name="ignored"/></unk:sp>' +
      '<mc:AlternateContent><mc:Choice Requires="missing" xmlns:missing="urn:x">' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Choice"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></p:spPr></p:sp>' +
      '</mc:Choice><mc:Fallback><mc:AlternateContent><mc:Choice Requires="ok" xmlns:ok="' +
      STRICT_P +
      '">' +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Fallback"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><mc:AlternateContent><mc:Choice Requires="ok2" xmlns:ok2="' +
      STRICT_A +
      '">' +
      '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></mc:Choice>' +
      '<mc:Fallback><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></mc:Fallback>' +
      "</mc:AlternateContent></p:spPr></p:sp></mc:Choice><mc:Fallback>" +
      '<p:sp><p:nvSpPr><p:cNvPr id="4" name="DeepFallback"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/></p:sp>' +
      "</mc:Fallback></mc:AlternateContent></mc:Fallback></mc:AlternateContent>" +
      "</p:spTree></p:cSld></p:sld>";
    const root = preprocessMce(parseXml(xml));
    const spTree = childrenNamed(childrenNamed(root, "cSld")[0]!, "spTree")[0]!;
    const shapes = childrenNamed(spTree, "sp");
    expect(shapes.length).toBe(1);
    const nv = childrenNamed(shapes[0]!, "nvSpPr")[0]!;
    expect(childrenNamed(nv, "cNvPr")[0]!.attrs["name"]).toBe("Fallback");
    const spPr = childrenNamed(shapes[0]!, "spPr")[0]!;
    expect(childrenNamed(childrenNamed(spPr, "solidFill")[0]!, "srgbClr")[0]!.attrs["val"]).toBe(
      "00FF00",
    );
  });

  test("mc:MustUnderstand unknown required namespace throws", () => {
    const xml =
      '<root xmlns:mc="' + MC_NS + '" xmlns:u="urn:unknown" mc:MustUnderstand="u"><a/></root>';
    expect(() => preprocessMce(parseXml(xml))).toThrow(MceMustUnderstandError);
  });

  test("editing MCE-wrapped shape keeps AlternateContent XML", async () => {
    const doc = await EditableDocument.open(fixtureBytes("mce-shape.pptx"));
    await doc.translateNode(1, "2", 10, 0);
    const saved = await doc.save();
    const pkg = OpcPackage.open(saved);
    const slideXml = await pkg.text("ppt/slides/slide1.xml");
    expect(slideXml).toContain("AlternateContent");
    expect(slideXml).toContain("Choice");
    expect(slideXml).toContain("Fallback");
    assertNamespaceWellFormed(parseXml(slideXml));
    const reopened = await Presentation.open(saved);
    const [scene] = await new SceneBuilder(reopened).buildAll();
    expect(scene!.nodes.length).toBe(1);
  });
});

describe("P0-5 hidden slides", () => {
  test("model and scene expose hidden state and preserve show=0", async () => {
    const bytes = fixtureBytes("hidden-slide.pptx");
    const pres = await Presentation.open(bytes);
    const slides = await pres.slides();
    expect(slides.map((s) => s.hidden)).toEqual([false, true]);
    expect(slides[1]!.elements.length).toBe(1);
    const scenes = await new SceneBuilder(pres).buildAll();
    expect(scenes.map((s) => s.hidden)).toEqual([false, true]);

    const savedPkg = OpcPackage.open(await pres.save());
    expect(await savedPkg.text("ppt/slides/slide2.xml")).toContain('show="0"');

    const doc = await EditableDocument.open(bytes);
    await doc.translateNode(2, "2", 4, 0);
    const editedPkg = OpcPackage.open(await doc.save());
    expect(await editedPkg.text("ppt/slides/slide2.xml")).toContain('show="0"');
    const reopened = await Presentation.open(editedPkg);
    expect((await reopened.slide(2)).hidden).toBe(true);
  });
});

describe("P0-6 OPC / ZIP hardening", () => {
  test("prefixed root rels and prefixed [Content_Types].xml work", async () => {
    const pkg = OpcPackage.open(fixtureBytes("hidden-slide.pptx"));
    const rootRels = await pkg.rels("");
    pkg.setPart(
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8"?><ns0:Relationships xmlns:ns0="' +
        REL_NS +
        '">' +
        rootRels
          .map(
            (r) =>
              '<ns0:Relationship Id="' +
              r.id +
              '" Type="' +
              r.type +
              '" Target="' +
              r.target +
              '"/>',
          )
          .join("") +
        "</ns0:Relationships>",
    );
    const oldCt = await pkg.text("[Content_Types].xml");
    const prefixedCt = oldCt
      .replace(/<Types\b/g, "<ns0:Types")
      .replace(/<\/Types>/g, "</ns0:Types>")
      .replace(/<(Default|Override)\b/g, "<ns0:$1")
      .replace(/<ns0:Types xmlns="([^"]*)"/, '<ns0:Types xmlns:ns0="$1"');
    pkg.setPart("[Content_Types].xml", prefixedCt);
    expect((await pkg.contentTypes()).overrides.size).toBeGreaterThan(0);
    expect((await pkg.rels("")).length).toBe(rootRels.length);
    const pres = await Presentation.open(pkg);
    expect(pres.slideCount).toBe(2);
  });

  test("vibexcel-hanoi.xlsx prefixed rels/content types parse when corpus exists", async () => {
    const path = join(
      import.meta.dir,
      "../../../benchmarks/fixtures/vendored/mit-excel/vibexcel-hanoi.xlsx",
    );
    if (!existsSync(path)) return;
    const pkg = OpcPackage.open(new Uint8Array(readFileSync(path)));
    expect((await pkg.rels("")).length).toBe(3);
    expect((await pkg.contentTypes()).overrides.size).toBeGreaterThan(0);
    expect(
      parseContentTypesXml(await pkg.text("[Content_Types].xml")).overrides.size,
    ).toBeGreaterThan(0);
  });

  test("case-insensitive lookup, percent targets and relationship namespaces", async () => {
    const pkg = OpcPackage.open(fixtureBytes("hidden-slide.pptx"));
    expect(pkg.hasPart("PPT/SLIDES/SLIDE1.XML")).toBe(true);
    expect(await pkg.text("PPT/SLIDES/SLIDE1.XML")).toContain("<p:sld");
    pkg.setPart("ppt/media/My Image.png", new Uint8Array([1, 2, 3]));
    expect(pkg.resolveTarget("ppt/slides/slide1.xml", "../media/My%20Image.png")).toBe(
      "ppt/media/My Image.png",
    );
    expect(pkg.resolveTarget("ppt/slides/slide1.xml", "../media/my%20image.PNG")).toBe(
      "ppt/media/My Image.png",
    );
    expect(pkg.resolveTarget("ppt/slides/slide1.xml", "../../%2e%2e/outside.xml")).toBeNull();
    expect(isRelationshipType(STRICT_R + "/officeDocument", "officeDocument")).toBe(true);
    expect(isRelationshipType(TRANS_R + "/officeDocument", "officeDocument")).toBe(true);
    expect(relationshipTypeLocalName(STRICT_R + "/slide")).toBe("slide");
    expect(isRelationshipType("http://example.com/officeDocument", "officeDocument")).toBe(false);
    expect(isRelationshipType("http://x/slide", "slide")).toBe(false);
  });

  test("case-insensitive setPart updates canonical part; invalid names rejected", async () => {
    const pkg = OpcPackage.open(fixtureBytes("hidden-slide.pptx"));
    const original = await pkg.text("ppt/slides/slide1.xml");
    pkg.setPart("PPT/SLIDES/SLIDE1.XML", original);
    expect(pkg.partNames().filter((n) => n.toLowerCase() === "ppt/slides/slide1.xml").length).toBe(
      1,
    );
    expect(pkg.partNames()).toContain("ppt/slides/slide1.xml");
    expect(() => pkg.setPart("bad/../name.xml", "x")).toThrow(/Invalid OPC part name/);
  });

  test("duplicate and case-colliding archive entries rejected on open", () => {
    const data = new TextEncoder().encode("x");
    const make = (names: string[]) =>
      writeZip(
        names.map((name) => ({
          name,
          method: 0,
          crc32: crc32(data),
          uncompressedSize: data.byteLength,
          compressedData: data,
        })),
      );
    expect(() => OpcPackage.open(make(["a.xml", "a.xml"]))).toThrow(/duplicate/i);
    expect(() => OpcPackage.open(make(["ppt/a.xml", "ppt/A.xml"]))).toThrow(/case/i);
  });

  test("content types maintenance adds missing override on save", async () => {
    const pkg = OpcPackage.open(fixtureBytes("hidden-slide.pptx"));
    pkg.setPart("ppt/media/mystery.zzz", new Uint8Array([9, 9]));
    const reopened = OpcPackage.open(await pkg.save());
    expect(await reopened.contentTypeForPart("ppt/media/mystery.zzz")).toBe(
      "application/octet-stream",
    );
    expect((await reopened.contentTypes()).overrides.has("ppt/media/mystery.zzz")).toBe(true);
  });

  test("writeZip clears data-descriptor flag and zip read verifies CRC", async () => {
    const data = new TextEncoder().encode("hello crc");
    const bytes = writeZip([
      {
        name: "a.bin",
        method: 0,
        flags: 0x0008 | 0x0800,
        crc32: crc32(data),
        uncompressedSize: data.byteLength,
        compressedData: data,
      },
    ]);
    const zip = openZip(bytes);
    const entry = zip.byName.get("a.bin")!;
    expect(entry.flags & 0x0008).toBe(0);
    expect(await zip.read("a.bin")).toEqual(data);
    const corrupt = bytes.slice();
    const dataOffset = entry.localHeaderOffset + 30 + "a.bin".length;
    corrupt[dataOffset] = (corrupt[dataOffset]! ^ 0xff) & 0xff;
    const corruptZip = openZip(corrupt);
    await expect(corruptZip.read("a.bin")).rejects.toThrow(/CRC-32 mismatch/);
  });

  test("save preserves unchanged content types and untouched parts", async () => {
    const original = fixtureBytes("hidden-slide.pptx");
    const pkg = OpcPackage.open(original);
    pkg.setPart("ppt/new.xml", "<new/>");
    const saved = await pkg.save();
    const beforeZip = openZip(original);
    const afterZip = openZip(saved);
    expect(afterZip.compressedBytes("[Content_Types].xml")).toEqual(
      beforeZip.compressedBytes("[Content_Types].xml"),
    );
    expect(afterZip.compressedBytes("ppt/slides/slide1.xml")).toEqual(
      beforeZip.compressedBytes("ppt/slides/slide1.xml"),
    );
  });
});
