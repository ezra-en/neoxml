import { type Relationship, OpcPackage, isRelationshipType } from "../opc/package.ts";
import {
  type XmlElement,
  attr,
  attrNS,
  childNamed,
  childrenNamed,
  parseXml,
  textContent,
} from "../xml/parse.ts";
import { parseOoxmlNumber, parseOoxmlOnOff } from "../xml/datatypes.ts";
import { preprocessMce } from "../xml/mce.ts";

export interface SlideSize {
  cx: number;
  cy: number;
}

export interface Vector2 {
  x: number;
  y: number;
}

export interface Size {
  cx: number;
  cy: number;
}

export interface Transform {
  /** Offset in EMU (English Metric Units: 914400 per inch). */
  x: number;
  y: number;
  /** Extent in EMU. */
  cx: number;
  cy: number;
  /** Clockwise rotation in degrees (OOXML stores 60000ths of a degree). */
  rotation: number;
  flipH: boolean;
  flipV: boolean;
}

export interface Placeholder {
  type?: string;
  idx?: number;
}

export type ElementKind = "shape" | "picture" | "table" | "group" | "connector" | "graphicFrame";

export interface SlideElement {
  id: string;
  name: string;
  kind: ElementKind;
  placeholder?: Placeholder;
  transform?: Transform;
  /** Group child coordinate space (`a:chOff` / `a:chExt` in EMU). */
  childSpace?: { offset: Vector2; extent: Size };
  /** Preset geometry name (e.g. "rect", "ellipse", "roundRect"). */
  geometry?: string;
  /** Flattened text of `p:txBody`; paragraphs joined with "\n". */
  text?: string;
  /** Solid fill as "#RRGGBB", "scheme:<name>" or "preset:<name>". */
  fill?: string;
  /** Resolved package part for `p:pic` (e.g. "ppt/media/image1.png"). */
  imagePart?: string;
  /** Table dimensions when kind === "table". */
  table?: { rows: number; cols: number };
  /** URI of `a:graphicData` for non-table graphic frames (charts, OLE, ...). */
  graphicUri?: string;
  /** Children for `p:grpSp`. */
  children?: SlideElement[];
}

export interface Slide {
  /** 1-based slide position in `p:sldIdLst`. */
  index: number;
  /** Package part name (e.g. "ppt/slides/slide1.xml"). */
  part: string;
  elements: SlideElement[];
  /** True when the slide root has `show="0"` / `show="false"`. */
  hidden: boolean;
}

const ELEMENT_LOCALS = new Set(["sp", "pic", "graphicFrame", "grpSp", "cxnSp"]);

function num(value: string | undefined): number | undefined {
  return parseOoxmlNumber(value);
}

function parseTransform(xfrm: XmlElement | undefined): Transform | undefined {
  if (!xfrm) return undefined;
  const off = childNamed(xfrm, "off");
  const ext = childNamed(xfrm, "ext");
  const rawRotation = num(attr(xfrm, "rot")) ?? 0;
  return {
    x: num(attr(off, "x")) ?? 0,
    y: num(attr(off, "y")) ?? 0,
    cx: num(attr(ext, "cx")) ?? 0,
    cy: num(attr(ext, "cy")) ?? 0,
    rotation: rawRotation / 60000,
    flipH: attr(xfrm, "flipH") === "1" || attr(xfrm, "flipH") === "true",
    flipV: attr(xfrm, "flipV") === "1" || attr(xfrm, "flipV") === "true",
  };
}

function parseChildSpace(xfrm: XmlElement | undefined) {
  if (!xfrm) return undefined;
  const chOff = childNamed(xfrm, "chOff");
  const chExt = childNamed(xfrm, "chExt");
  if (!chOff && !chExt) return undefined;
  return {
    offset: {
      x: num(attr(chOff, "x")) ?? 0,
      y: num(attr(chOff, "y")) ?? 0,
    },
    extent: {
      cx: num(attr(chExt, "cx")) ?? 0,
      cy: num(attr(chExt, "cy")) ?? 0,
    },
  };
}

function parsePlaceholder(nvPr: XmlElement | undefined): Placeholder | undefined {
  const ph = childNamed(nvPr, "ph");
  if (!ph) return undefined;
  const placeholder: Placeholder = {};
  const type = attr(ph, "type");
  if (type !== undefined) placeholder.type = type;
  const idx = num(attr(ph, "idx"));
  if (idx !== undefined) placeholder.idx = idx;
  return placeholder;
}

interface NonVisualInfo {
  id: string;
  name: string;
  placeholder?: Placeholder;
}

function parseNonVisual(container: XmlElement | undefined, containerLocal: string): NonVisualInfo {
  const nv = childNamed(container, containerLocal);
  const cNvPr = childNamed(nv, "cNvPr");
  return {
    id: attr(cNvPr, "id") ?? "",
    name: attr(cNvPr, "name") ?? "",
    placeholder: parsePlaceholder(childNamed(nv, "nvPr")),
  };
}

function parseSolidFill(container: XmlElement | undefined): string | undefined {
  const solidFill = childNamed(container, "solidFill");
  if (!solidFill) return undefined;
  for (const child of solidFill.children) {
    if (child.kind !== "element") continue;
    switch (child.local) {
      case "srgbClr": {
        const val = attr(child, "val");
        return val ? `#${val.toUpperCase()}` : undefined;
      }
      case "schemeClr": {
        const val = attr(child, "val");
        return val ? `scheme:${val}` : undefined;
      }
      case "sysClr": {
        const lastClr = attr(child, "lastClr");
        return lastClr ? `#${lastClr.toUpperCase()}` : "system";
      }
      case "prstClr": {
        const val = attr(child, "val");
        return val ? `preset:${val}` : undefined;
      }
      default:
        continue;
    }
  }
  return undefined;
}

function parseText(txBody: XmlElement | undefined): string | undefined {
  if (!txBody) return undefined;
  const paragraphs = childrenNamed(txBody, "p");
  if (paragraphs.length === 0) return undefined;
  const lines: string[] = [];
  for (const paragraph of paragraphs) {
    let line = "";
    for (const node of paragraph.children) {
      if (node.kind !== "element") continue;
      if (node.local === "r" || node.local === "fld") {
        for (const t of childrenNamed(node, "t")) line += textContent(t);
      } else if (node.local === "br") {
        line += "\n";
      }
    }
    lines.push(line);
  }
  return lines.join("\n");
}

function parseSpTreeElement(
  el: XmlElement,
  relsById: Map<string, Relationship>,
  slidePart: string,
  pkg: OpcPackage,
): SlideElement | undefined {
  if (!ELEMENT_LOCALS.has(el.local)) return undefined;

  if (el.local === "sp") {
    const info = parseNonVisual(el, "nvSpPr");
    const spPr = childNamed(el, "spPr");
    const prstGeom = childNamed(spPr, "prstGeom");
    const element: SlideElement = {
      id: info.id,
      name: info.name,
      kind: "shape",
      transform: parseTransform(childNamed(spPr, "xfrm")),
      geometry: attr(prstGeom, "prst"),
      fill: parseSolidFill(spPr),
      text: parseText(childNamed(el, "txBody")),
    };
    if (info.placeholder) element.placeholder = info.placeholder;
    return element;
  }

  if (el.local === "pic") {
    const info = parseNonVisual(el, "nvPicPr");
    const spPr = childNamed(el, "spPr");
    const blipFill = childNamed(el, "blipFill");
    const blip = childNamed(blipFill, "blip");
    const relId = attrNS(blip, "embed");
    const rel = relId ? relsById.get(relId) : undefined;
    const imagePart =
      rel !== undefined
        ? (pkg.resolveTarget(slidePart, rel.target, rel.targetMode) ?? undefined)
        : undefined;
    const element: SlideElement = {
      id: info.id,
      name: info.name,
      kind: "picture",
      transform: parseTransform(childNamed(spPr, "xfrm")),
      imagePart,
    };
    if (info.placeholder) element.placeholder = info.placeholder;
    return element;
  }

  if (el.local === "graphicFrame") {
    const info = parseNonVisual(el, "nvGraphicFramePr");
    const graphicData = childNamed(childNamed(el, "graphic"), "graphicData");
    const graphicUri = attr(graphicData, "uri");
    const tbl = childNamed(graphicData, "tbl");
    const element: SlideElement = {
      id: info.id,
      name: info.name,
      kind: tbl ? "table" : "graphicFrame",
      transform: parseTransform(childNamed(el, "xfrm")),
      graphicUri,
    };
    if (info.placeholder) element.placeholder = info.placeholder;
    if (tbl) {
      const rows = childrenNamed(tbl, "tr");
      const firstRow = rows[0];
      element.table = {
        rows: rows.length,
        cols: firstRow ? childrenNamed(firstRow, "tc").length : 0,
      };
    }
    return element;
  }

  if (el.local === "grpSp") {
    const info = parseNonVisual(el, "nvGrpSpPr");
    const grpSpPr = childNamed(el, "grpSpPr");
    const xfrm = childNamed(grpSpPr, "xfrm");
    const children: SlideElement[] = [];
    for (const child of el.children) {
      if (child.kind !== "element") continue;
      const parsed = parseSpTreeElement(child, relsById, slidePart, pkg);
      if (parsed) children.push(parsed);
    }
    const element: SlideElement = {
      id: info.id,
      name: info.name,
      kind: "group",
      transform: parseTransform(xfrm),
      childSpace: parseChildSpace(xfrm),
      children,
    };
    if (info.placeholder) element.placeholder = info.placeholder;
    return element;
  }

  // cxnSp (connector)
  const info = parseNonVisual(el, "nvCxnSpPr");
  const spPr = childNamed(el, "spPr");
  const prstGeom = childNamed(spPr, "prstGeom");
  const element: SlideElement = {
    id: info.id,
    name: info.name,
    kind: "connector",
    transform: parseTransform(childNamed(spPr, "xfrm")),
    geometry: attr(prstGeom, "prst"),
    fill: parseSolidFill(spPr),
  };
  if (info.placeholder) element.placeholder = info.placeholder;
  return element;
}

/**
 * In-memory PresentationML document backed by an OPC package.
 *
 * Slide parts are parsed lazily and cached per index; media parts are never
 * decoded unless asked for directly via `pkg.bytes(part)`.
 */
export class Presentation {
  readonly pkg: OpcPackage;
  readonly presentationPart: string;
  readonly slideSize: SlideSize;
  readonly slidePartNames: readonly string[];

  private readonly relsById: Map<string, Relationship>;
  private readonly slideCache = new Map<number, Promise<Slide>>();

  private constructor(
    pkg: OpcPackage,
    presentationPart: string,
    slideSize: SlideSize,
    slidePartNames: readonly string[],
    relsById: Map<string, Relationship>,
  ) {
    this.pkg = pkg;
    this.presentationPart = presentationPart;
    this.slideSize = slideSize;
    this.slidePartNames = slidePartNames;
    this.relsById = relsById;
  }

  static async open(input: Uint8Array | Blob | OpcPackage): Promise<Presentation> {
    const pkg =
      input instanceof OpcPackage
        ? input
        : input instanceof Uint8Array
          ? OpcPackage.open(input)
          : await OpcPackage.fromBlob(input);

    const rootRels = await pkg.rels("");
    const officeRel = rootRels.find((rel) => isRelationshipType(rel.type, "officeDocument"));
    if (!officeRel) {
      throw new Error("Not a PresentationML package: missing officeDocument relationship");
    }
    const presentationPart = pkg.resolveTarget("", officeRel.target, officeRel.targetMode);
    if (!presentationPart) {
      throw new Error(`Invalid officeDocument target: ${officeRel.target}`);
    }

    const root = preprocessMce(parseXml(await pkg.text(presentationPart)));
    const sldSz = childNamed(root, "sldSz");
    const slideSize: SlideSize = {
      cx: num(attr(sldSz, "cx")) ?? 12192000,
      cy: num(attr(sldSz, "cy")) ?? 6858000,
    };

    const rels = await pkg.rels(presentationPart);
    const relsById = new Map<string, Relationship>();
    for (const rel of rels) relsById.set(rel.id, rel);

    const sldIdLst = childNamed(root, "sldIdLst");
    const slidePartNames: string[] = [];
    for (const sldId of childrenNamed(sldIdLst, "sldId")) {
      const relId = attrNS(sldId, "id");
      if (!relId) {
        throw new Error(`p:sldId id=${attr(sldId, "id") ?? "?"} has no relationship id`);
      }
      const rel = relsById.get(relId);
      if (!rel) {
        throw new Error(`Slide relationship ${relId} not found in ${presentationPart}`);
      }
      const part = pkg.resolveTarget(presentationPart, rel.target, rel.targetMode);
      if (!part) {
        throw new Error(`Could not resolve slide target ${rel.target}`);
      }
      slidePartNames.push(part);
    }

    return new Presentation(pkg, presentationPart, slideSize, slidePartNames, relsById);
  }

  get slideCount(): number {
    return this.slidePartNames.length;
  }

  /** Parse and return slide `index` (1-based). Results are cached. */
  slide(index: number): Promise<Slide> {
    if (!Number.isInteger(index) || index < 1 || index > this.slidePartNames.length) {
      return Promise.reject(
        new RangeError(`Slide index ${index} out of range 1..${this.slidePartNames.length}`),
      );
    }
    let cached = this.slideCache.get(index);
    if (!cached) {
      cached = this.parseSlide(index, this.slidePartNames[index - 1]!);
      this.slideCache.set(index, cached);
    }
    return cached;
  }

  /** Parse all slides (in parallel; each parse is independent). */
  slides(): Promise<Slide[]> {
    const result: Promise<Slide>[] = [];
    for (let i = 1; i <= this.slidePartNames.length; i++) {
      result.push(this.slide(i));
    }
    return Promise.all(result);
  }

  save(): Promise<Uint8Array> {
    return this.pkg.save();
  }

  private async parseSlide(index: number, part: string): Promise<Slide> {
    const root = preprocessMce(parseXml(await this.pkg.text(part)));
    const show = parseOoxmlOnOff(attr(root, "show"));
    const hidden = show === false;
    const spTree = childNamed(childNamed(root, "cSld"), "spTree");
    const elements: SlideElement[] = [];
    if (spTree) {
      const rels = await this.pkg.rels(part);
      const relsById = new Map<string, Relationship>();
      for (const rel of rels) relsById.set(rel.id, rel);
      for (const node of spTree.children) {
        if (node.kind !== "element") continue;
        const parsed = parseSpTreeElement(node, relsById, part, this.pkg);
        if (parsed) elements.push(parsed);
      }
    }
    return { index, part, elements, hidden };
  }
}

/** Depth-first flattening of slide elements (group children included). */
export function flattenElements(elements: readonly SlideElement[]): SlideElement[] {
  const out: SlideElement[] = [];
  const visit = (list: readonly SlideElement[]) => {
    for (const el of list) {
      out.push(el);
      if (el.children) visit(el.children);
    }
  };
  visit(elements);
  return out;
}
