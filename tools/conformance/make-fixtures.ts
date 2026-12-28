/**
 * Generates the tiny license-clean synthetic fixtures used by the conformance
 * harness to pin edge cases that public fixtures do not cover:
 *   - strict-alt-prefix.pptx : ISO Strict package that uses non-canonical XML
 *     prefixes (pml/dml) and a placeholder shape without its own xfrm.
 *   - hidden-slide.pptx      : two-slide Transitional deck whose second slide
 *     has show="0" (hidden metadata).
 * Both are deterministic (fixed ZIP timestamps).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateRaw, writeZip } from "../../packages/neoxml/src/index.ts";

const OUT_DIR = join(import.meta.dir, "fixtures", "synthetic");
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types";

interface Ns {
  p: string;
  a: string;
  r: string;
  rel: string;
}

const TRANS: Ns = {
  p: "http://schemas.openxmlformats.org/presentationml/2006/main",
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  rel: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
};

const STRICT: Ns = {
  p: "http://purl.oclc.org/ooxml/presentationml/main",
  a: "http://purl.oclc.org/ooxml/drawingml/main",
  r: "http://purl.oclc.org/ooxml/officeDocument/relationships",
  rel: "http://purl.oclc.org/ooxml/officeDocument/relationships",
};

function theme(ns: Ns): string {
  const accents = ["4F81BD", "C0504D", "9BBB59", "8064A2", "4BACC6", "F79646"];
  const accentXml = accents
    .map((c, i) => `<a:accent${i + 1}><a:srgbClr val="${c}"/></a:accent${i + 1}>`)
    .join("");
  const fills = `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>`;
  const ln = (w: number) =>
    `<a:ln w="${w}"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="${ns.a}" name="Office Theme"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>${accentXml}<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst>${fills}${fills}${fills}</a:fillStyleLst><a:lnStyleLst>${ln(9525)}${ln(19050)}${ln(28575)}</a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst>${fills}${fills}${fills}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}

function emptyTree(ns: Ns): string {
  void ns;
  return `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree>`;
}

function bodyPlaceholderXml(
  ns: Ns,
  opts: { xfrm?: string; prefix?: { p: string; a: string } } = {},
): string {
  const p = opts.prefix?.p ?? "p";
  const a = opts.prefix?.a ?? "a";
  const xfrm = opts.xfrm ?? "";
  return `<${p}:sp><${p}:nvSpPr><${p}:cNvPr id="2" name="Body 1"/><${p}:cNvSpPr/><${p}:nvPr><${p}:ph type="body" idx="1"/></${p}:nvPr></${p}:nvSpPr><${p}:spPr>${xfrm}<${a}:prstGeom prst="rect"><${a}:avLst/></${a}:prstGeom></${p}:spPr><${p}:txBody><${a}:bodyPr/><${a}:lstStyle/><${a}:p><${a}:r><${a}:rPr lang="en-US"/><${a}:t>Hello</${a}:t></${a}:r></${a}:p></${p}:txBody></${p}:sp>`;
}

function spTree(ns: Ns, withShape: boolean): string {
  return `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${withShape ? bodyPlaceholderXml(ns) : ""}</p:spTree>`;
}

function slideXml(ns: Ns, show: boolean): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="${ns.p}" xmlns:a="${ns.a}" xmlns:r="${ns.r}"${show ? "" : ' show="0"'}><p:cSld>${spTree(ns, true)}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function slideXmlAltPrefix(ns: Ns): string {
  // Strict namespaces with legal non-canonical prefixes (pml/dml) and no
  // p:/a: declarations at all. The placeholder has no xfrm of its own, so the
  // layout supplies its transform; editing must materialize a new transform.
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<pml:sld xmlns:pml="${ns.p}" xmlns:dml="${ns.a}" xmlns:rel="${ns.r}"><pml:cSld><pml:spTree><pml:nvGrpSpPr><pml:cNvPr id="1" name=""/><pml:cNvGrpSpPr/><pml:nvPr/></pml:nvGrpSpPr><pml:grpSpPr/>${bodyPlaceholderXml(ns, { prefix: { p: "pml", a: "dml" } })}</pml:spTree></pml:cSld><pml:clrMapOvr><dml:masterClrMapping/></pml:clrMapOvr></pml:sld>`;
}

function slideXmlStrictPercent(ns: Ns): string {
  // Strict percentages are strings with a trailing "%" per the Strict XSD
  // (ST_Percentage pattern "-?[0-9]+(\\.[0-9]+)?%"). The shape has an
  // explicit xfrm and a gradient with three stops at 0%/50%/100%.
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="${ns.p}" xmlns:a="${ns.a}" xmlns:r="${ns.r}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Gradient"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="1016000" y="1270000"/><a:ext cx="5080000" cy="2540000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:gradFill><a:gsLst><a:gs pos="0%"><a:srgbClr val="000000"/></a:gs><a:gs pos="50%"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100%"><a:srgbClr val="FFFFFF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill></p:spPr><p:txBody><a:bodyPr anchor="dist"/><a:lstStyle/><a:p><a:pPr><a:lnSpc><a:spcPct val="150%"/></a:lnSpc></a:pPr><a:r><a:rPr lang="en-US" sz="2400"/><a:t>Strict percent</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function slideXmlMceShape(ns: Ns): string {
  // MCE AlternateContent wrapping a whole shape inside p:spTree: both the
  // mc:Choice (p14) and mc:Fallback contain one identical body placeholder.
  const shape = bodyPlaceholderXml(ns);
  const mc = "http://schemas.openxmlformats.org/markup-compatibility/2006";
  const p14 = "http://schemas.microsoft.com/office/powerpoint/2010/main";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="${ns.p}" xmlns:a="${ns.a}" xmlns:r="${ns.r}" xmlns:mc="${mc}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><mc:AlternateContent><mc:Choice Requires="p14" xmlns:p14="${p14}">${shape}</mc:Choice><mc:Fallback>${shape}</mc:Fallback></mc:AlternateContent></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function layoutXml(ns: Ns): string {
  // Layout carries the matching body placeholder with an explicit transform.
  const xfrm =
    '<a:xfrm><a:off x="1016000" y="1270000"/><a:ext cx="10160000" cy="4572000"/></a:xfrm>';
  const layoutPlaceholder = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Body Placeholder 1"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:p="${ns.p}" xmlns:a="${ns.a}" xmlns:r="${ns.r}" type="tx" preserve="1"><p:cSld name="Body"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${layoutPlaceholder}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
}

function masterXml(ns: Ns): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:p="${ns.p}" xmlns:a="${ns.a}" xmlns:r="${ns.r}"><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>${emptyTree(ns)}</p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="2800"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`;
}

interface SlideSpec {
  part: string;
  xml: string;
}

function presentationXml(ns: Ns, slides: SlideSpec[]): string {
  const slideIds = slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="${ns.p}" xmlns:a="${ns.a}" xmlns:r="${ns.r}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slideIds}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`;
}

function rels(entries: Array<{ id: string; type: string; target: string }>): string {
  const body = entries
    .map((e) => `<Relationship Id="${e.id}" Type="${e.type}" Target="${e.target}"/>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${REL_NS}">${body}</Relationships>`;
}

function contentTypes(overrides: Array<[string, string]>): string {
  const ov = overrides
    .map(([part, ct]) => `<Override PartName="/${part}" ContentType="${ct}"/>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="${CT_NS}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${ov}</Types>`;
}

function baseParts(ns: Ns, slides: SlideSpec[]): Record<string, string> {
  const parts: Record<string, string> = {};
  parts["[Content_Types].xml"] = contentTypes([
    [
      "ppt/presentation.xml",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
    ],
    ...slides.map((s): [string, string] => [
      s.part,
      "application/vnd.openxmlformats-officedocument.presentationml.slide+xml",
    ]),
    [
      "ppt/slideLayouts/slideLayout1.xml",
      "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml",
    ],
    [
      "ppt/slideMasters/slideMaster1.xml",
      "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml",
    ],
    ["ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"],
  ]);
  parts["_rels/.rels"] = rels([
    { id: "rId1", type: `${ns.rel}/officeDocument`, target: "ppt/presentation.xml" },
  ]);
  parts["ppt/presentation.xml"] = presentationXml(ns, slides);
  parts["ppt/_rels/presentation.xml.rels"] = rels([
    { id: "rId1", type: `${ns.rel}/slideMaster`, target: "slideMasters/slideMaster1.xml" },
    ...slides.map((s, i) => ({
      id: `rId${i + 2}`,
      type: `${ns.rel}/slide`,
      target: s.part.replace(/^ppt\//, ""),
    })),
  ]);
  parts["ppt/slideLayouts/slideLayout1.xml"] = layoutXml(ns);
  parts["ppt/slideLayouts/_rels/slideLayout1.xml.rels"] = rels([
    { id: "rId1", type: `${ns.rel}/slideMaster`, target: "../slideMasters/slideMaster1.xml" },
  ]);
  parts["ppt/slideMasters/slideMaster1.xml"] = masterXml(ns);
  parts["ppt/slideMasters/_rels/slideMaster1.xml.rels"] = rels([
    { id: "rId1", type: `${ns.rel}/slideLayout`, target: "../slideLayouts/slideLayout1.xml" },
    { id: "rId2", type: `${ns.rel}/theme`, target: "../theme/theme1.xml" },
  ]);
  parts["ppt/theme/theme1.xml"] = theme(ns);
  for (const s of slides) {
    parts[s.part] = s.xml;
    const relPath = s.part.replace(/([^/]+)$/, "_rels/$1.rels");
    parts[relPath] = rels([
      { id: "rId1", type: `${ns.rel}/slideLayout`, target: "../slideLayouts/slideLayout1.xml" },
    ]);
  }
  return parts;
}

async function buildZip(parts: Record<string, string>): Promise<Uint8Array> {
  const entries = [];
  for (const [name, content] of Object.entries(parts)) {
    const data = new TextEncoder().encode(content);
    entries.push({
      name,
      method: 8,
      crc32: crc32(data),
      uncompressedSize: data.byteLength,
      compressedData: await deflateRaw(data),
      dosTime: 0,
      dosDate: 0x21,
    });
  }
  return writeZip(entries);
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  console.log("[make-fixtures] generating strict-alt-prefix.pptx");
  const strictParts = baseParts(STRICT, [
    { part: "ppt/slides/slide1.xml", xml: slideXmlAltPrefix(STRICT) },
  ]);
  writeFileSync(join(OUT_DIR, "strict-alt-prefix.pptx"), await buildZip(strictParts));
  console.log("[make-fixtures] generating strict-percent.pptx");
  const percentParts = baseParts(STRICT, [
    { part: "ppt/slides/slide1.xml", xml: slideXmlStrictPercent(STRICT) },
  ]);
  writeFileSync(join(OUT_DIR, "strict-percent.pptx"), await buildZip(percentParts));
  console.log("[make-fixtures] generating mce-shape.pptx");
  const mceParts = baseParts(TRANS, [
    { part: "ppt/slides/slide1.xml", xml: slideXmlMceShape(TRANS) },
  ]);
  writeFileSync(join(OUT_DIR, "mce-shape.pptx"), await buildZip(mceParts));
  console.log("[make-fixtures] generating hidden-slide.pptx");
  const hiddenParts = baseParts(TRANS, [
    { part: "ppt/slides/slide1.xml", xml: slideXml(TRANS, true) },
    { part: "ppt/slides/slide2.xml", xml: slideXml(TRANS, false) },
  ]);
  writeFileSync(join(OUT_DIR, "hidden-slide.pptx"), await buildZip(hiddenParts));
  console.log(`[make-fixtures] wrote fixtures to ${OUT_DIR}`);
}

await main();
