/**
 * OOXML (PresentationML) -> SceneGraph builder.
 *
 * Resolves slide -> layout -> master -> theme inheritance, color maps, fills,
 * strokes, placeholder geometry/transform, text styles, tables, pictures,
 * connectors and groups into the renderer-agnostic scene graph.
 *
 * All parsed XML parts (slides, layouts, masters, themes) are cached per
 * SceneBuilder instance, and built scenes are cached per slide index.
 */
import type { Presentation } from "../model/presentation.ts";
import type { OpcPackage, Relationship } from "../opc/package.ts";
import {
  type XmlElement,
  type XmlNamespaceScope,
  attr,
  attrNS,
  attrWithNamespace,
  childNamed,
  childrenNamed,
  parseXml,
  textContent,
} from "../xml/parse.ts";
import { layoutText } from "../layout/text.ts";
import { parseSlideTimeline } from "../animation/parse.ts";
import type { SlideTimeline } from "../animation/types.ts";
import { extractMediaFromSlideParts } from "../media/media.ts";
import { parseChartXml } from "./chart.ts";
import type {
  GradientStop,
  ImageCrop,
  Insets,
  LineEndSize,
  LineEndStyle,
  LineEndType,
  Paint,
  RGBA,
  SceneBackground,
  SceneChartNode,
  SceneConnectorNode,
  SceneGroupNode,
  SceneHyperlink,
  SceneImage,
  SceneNode,
  ScenePictureNode,
  SceneShapeNode,
  SceneSlideAction,
  SceneTable,
  SceneTableCell,
  SceneTableNode,
  SceneText,
  SceneTimingEffect,
  SceneTimingStep,
  SceneTimingSummary,
  SceneTimingTrigger,
  SceneTransform,
  SceneTransition,
  SlideScene,
  StrokeStyle,
  TextAlign,
  TextAnchor,
  TextBullet,
  TextMeasurer,
  TextParagraph,
  TextRun,
} from "./types.ts";
import {
  BLACK,
  type ColorContext,
  DEFAULT_CLR_MAP,
  DEFAULT_THEME_COLORS,
  WHITE,
  findColorElement,
  resolveColorContainer,
  resolveColorElement,
  resolveSchemeColor,
} from "./color.ts";

const EMU_PER_PX = 9525;
const PT_TO_PX = 96 / 72;
const DEFAULT_INSET_X = 91440;
const DEFAULT_INSET_Y = 45720;
const CHART_GRAPHIC_URI =
  "http://schemas.openxmlformats.org/drawingml/2006/chart";
const DIAGRAM_URI = "http://schemas.openxmlformats.org/drawingml/2006/diagram";

export interface SceneBuildOptions {
  /** 1 = 96 dpi (1 px = 9525 EMU). All px values multiply by scale. Default 1. */
  scale?: number;
  /** When provided, SceneText.layout is populated via layoutText(). */
  measurer?: TextMeasurer;
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

interface ThemeData {
  colors: Record<string, RGBA>;
  majorFont: string;
  minorFont: string;
  /** Children of a:fillStyleLst, in order (index 0 = fillRef idx 1). */
  fillStyles: XmlElement[];
  /** Children of a:lnStyleLst, in order (index 0 = lnRef idx 1). */
  lineStyles: XmlElement[];
  /** Children of a:bgFillStyleLst, in order (index 0 = bgRef idx 1001). */
  bgFillStyles: XmlElement[];
}

const THEME_COLOR_KEYS = [
  "dk1",
  "lt1",
  "dk2",
  "lt2",
  "accent1",
  "accent2",
  "accent3",
  "accent4",
  "accent5",
  "accent6",
  "hlink",
  "folHlink",
] as const;

const DEFAULT_THEME: ThemeData = {
  colors: { ...DEFAULT_THEME_COLORS },
  majorFont: "Arial",
  minorFont: "Arial",
  fillStyles: [],
  lineStyles: [],
  bgFillStyles: [],
};

function elementChildren(el: XmlElement | undefined): XmlElement[] {
  const out: XmlElement[] = [];
  if (!el) return out;
  for (const child of el.children) {
    if (child.kind === "element") out.push(child);
  }
  return out;
}

function parseTheme(root: XmlElement): ThemeData {
  const themeElements = childNamed(root, "themeElements");
  const clrScheme = childNamed(themeElements, "clrScheme");
  const colors: Record<string, RGBA> = {};
  const emptyColorCtx: ColorContext = { colors: {}, clrMap: {} };
  for (const key of THEME_COLOR_KEYS) {
    const entry = childNamed(clrScheme, key);
    const colorEl = findColorElement(entry);
    const resolved = colorEl
      ? resolveColorElement(colorEl, emptyColorCtx)
      : undefined;
    const fallback = DEFAULT_THEME_COLORS[key] ?? BLACK;
    colors[key] = resolved ?? { ...fallback };
  }

  const fontScheme = childNamed(themeElements, "fontScheme");
  const majorFontEl = childNamed(fontScheme, "majorFont");
  const minorFontEl = childNamed(fontScheme, "minorFont");
  const majorLatin = attr(childNamed(majorFontEl, "latin"), "typeface")?.trim();
  const minorLatin = attr(childNamed(minorFontEl, "latin"), "typeface")?.trim();

  const fmtScheme = childNamed(themeElements, "fmtScheme");
  return {
    colors,
    majorFont: majorLatin ? majorLatin : "Arial",
    minorFont: minorLatin ? minorLatin : "Arial",
    fillStyles: elementChildren(childNamed(fmtScheme, "fillStyleLst")),
    lineStyles: elementChildren(childNamed(fmtScheme, "lnStyleLst")),
    bgFillStyles: elementChildren(childNamed(fmtScheme, "bgFillStyleLst")),
  };
}

// ---------------------------------------------------------------------------
// Part model (layout / master / slide placeholders)
// ---------------------------------------------------------------------------

interface RawXfrm {
  x: number;
  y: number;
  cx: number;
  cy: number;
  /** Degrees (already divided by 60000). */
  rot: number;
  flipH: boolean;
  flipV: boolean;
  chOffX: number;
  chOffY: number;
  chExtCx: number;
  chExtCy: number;
  hasOff: boolean;
  hasExt: boolean;
}

interface PlaceholderSpec {
  type?: string;
  idx?: number;
}

interface SpLike {
  spPr?: XmlElement;
  style?: XmlElement;
  txBody?: XmlElement;
  /** Complete transform (off + ext present) only. */
  xfrm?: RawXfrm;
}

interface PlaceholderInfo extends SpLike {
  ph: PlaceholderSpec;
}

interface PartData {
  part: string;
  root: XmlElement;
  placeholders: PlaceholderInfo[];
  bg?: XmlElement;
  /** Relationships of `part` (needed to resolve media on inherited shapes). */
  relsById: Map<string, Relationship>;
}

interface LayoutData extends PartData {
  masterPart?: string;
}

interface MasterData extends PartData {
  clrMap: Record<string, string>;
  titleStyle?: XmlElement;
  bodyStyle?: XmlElement;
  otherStyle?: XmlElement;
  themePart?: string;
}

interface PresentationInfo {
  defaultTextStyle?: XmlElement;
  themePart?: string;
}

interface CoordCtx {
  /** px per raw coordinate unit on X/Y. */
  unitX: number;
  unitY: number;
  offsetX: number;
  offsetY: number;
}

type DiagramDrawingInfo =
  | {
      ok: true;
      drawingPart: string;
      root: XmlElement;
      relsById: Map<string, Relationship>;
    }
  | { ok: false; error: string };

interface DiagramIdState {
  used: Set<string>;
  next: number;
}

interface SlideCtx {
  index: number;
  slidePart: string;
  relsById: Map<string, Relationship>;
  /** Diagram drawing parts resolved during async preload, keyed by dgm:relIds. */
  diagrams: Map<XmlElement, DiagramDrawingInfo>;
  theme: ThemeData;
  colorCtx: ColorContext;
  master?: MasterData;
  layout?: LayoutData;
  defaultTextStyle?: XmlElement;
  measurer?: TextMeasurer;
  scale: number;
  ppemu: number;
  pkg: OpcPackage;
  /** Lower-cased slide part name -> 1-based slide index. */
  slideIndexByPart: Map<string, number>;
  slideCount: number;
  loadXml: (part: string) => Promise<XmlElement>;
  warnings: string[];
  warningSet: Set<string>;
}

// ---------------------------------------------------------------------------
// Small XML/number helpers
// ---------------------------------------------------------------------------

function numAttr(
  el: XmlElement | undefined | null,
  name: string,
): number | undefined {
  if (!el) return undefined;
  const raw = attr(el, name);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

function parseOnOff(value: string | undefined): boolean {
  if (value === undefined) return false;
  return value === "1" || value === "true" || value === "on";
}

function boolAttr(el: XmlElement | undefined | null, name: string): boolean {
  return parseOnOff(attr(el, name));
}

function parseInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function warn(ctx: SlideCtx, message: string): void {
  const full = `slide ${ctx.index}: ${message}`;
  if (ctx.warningSet.has(full)) return;
  ctx.warningSet.add(full);
  ctx.warnings.push(full);
}

function zeroTransform(): SceneTransform {
  return {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    rotation: 0,
    flipH: false,
    flipV: false,
  };
}

function parseXfrm(el: XmlElement | undefined): RawXfrm | undefined {
  if (!el) return undefined;
  const off = childNamed(el, "off");
  const ext = childNamed(el, "ext");
  const chOff = childNamed(el, "chOff");
  const chExt = childNamed(el, "chExt");
  return {
    x: numAttr(off, "x") ?? 0,
    y: numAttr(off, "y") ?? 0,
    cx: numAttr(ext, "cx") ?? 0,
    cy: numAttr(ext, "cy") ?? 0,
    rot: (numAttr(el, "rot") ?? 0) / 60000,
    flipH: boolAttr(el, "flipH"),
    flipV: boolAttr(el, "flipV"),
    chOffX: numAttr(chOff, "x") ?? 0,
    chOffY: numAttr(chOff, "y") ?? 0,
    chExtCx: numAttr(chExt, "cx") ?? 0,
    chExtCy: numAttr(chExt, "cy") ?? 0,
    hasOff: off !== undefined,
    hasExt: ext !== undefined,
  };
}

function completeXfrm(raw: RawXfrm | undefined): RawXfrm | undefined {
  return raw && raw.hasOff && raw.hasExt ? raw : undefined;
}

function rawToSceneTransform(
  raw: RawXfrm,
  coord: CoordCtx,
): SceneTransform {
  return {
    x: raw.x * coord.unitX + coord.offsetX,
    y: raw.y * coord.unitY + coord.offsetY,
    width: raw.cx * coord.unitX,
    height: raw.cy * coord.unitY,
    rotation: raw.rot,
    flipH: raw.flipH,
    flipV: raw.flipV,
  };
}

// ---------------------------------------------------------------------------
// Non-visual info + placeholders
// ---------------------------------------------------------------------------

interface NonVisual {
  id: string;
  name: string;
  ph?: PlaceholderSpec;
  hyperlink?: SceneHyperlink;
  mouseOverHyperlink?: SceneHyperlink;
}

function readPlaceholderSpec(
  nv: XmlElement | undefined,
): PlaceholderSpec | undefined {
  const phEl = childNamed(childNamed(nv, "nvPr"), "ph");
  if (!phEl) return undefined;
  const spec: PlaceholderSpec = {};
  const type = attr(phEl, "type");
  if (type !== undefined) spec.type = type;
  const idx = numAttr(phEl, "idx");
  if (idx !== undefined) spec.idx = idx;
  return spec;
}

function readNonVisual(
  el: XmlElement,
  nvLocal: string,
  ctx: SlideCtx,
): NonVisual {
  const nv = childNamed(el, nvLocal);
  const cNvPr = childNamed(nv, "cNvPr");
  const ph = readPlaceholderSpec(nv);
  const info: NonVisual = {
    id: attr(cNvPr, "id") ?? "",
    name: attr(cNvPr, "name") ?? "",
  };
  if (ph) info.ph = ph;
  if (cNvPr) {
    const label = info.name || info.id || el.local;
    const hyperlink = parseHyperlink(
      childNamed(cNvPr, "hlinkClick"),
      ctx,
      label,
    );
    if (hyperlink) info.hyperlink = hyperlink;
    const hover = parseHyperlink(
      childNamed(cNvPr, "hlinkHover"),
      ctx,
      label,
    );
    if (hover) info.mouseOverHyperlink = hover;
  }
  return info;
}

function applyNonVisualLinks(node: SceneNode, nv: NonVisual): void {
  if (nv.hyperlink) node.hyperlink = nv.hyperlink;
  if (nv.mouseOverHyperlink) node.mouseOverHyperlink = nv.mouseOverHyperlink;
}

const TITLE_TYPES = new Set(["title", "ctrTitle"]);
const BODY_TYPES = new Set([
  "body",
  "subTitle",
  "obj",
  "tbl",
  "pic",
  "chart",
  "dgm",
  "media",
  "clipArt",
  "dt",
  "ftr",
  "sldNum",
  "hdr",
]);

function isTitleLike(type: string | undefined): boolean {
  return type !== undefined && TITLE_TYPES.has(type);
}

function isBodyLike(type: string | undefined): boolean {
  return type === undefined || BODY_TYPES.has(type);
}

function matchPlaceholder(
  list: readonly PlaceholderInfo[] | undefined,
  ph: PlaceholderSpec | undefined,
): PlaceholderInfo | undefined {
  if (!list || list.length === 0 || !ph) return undefined;
  const { type, idx } = ph;

  if (idx !== undefined) {
    let fallback: PlaceholderInfo | undefined;
    for (const candidate of list) {
      if (candidate.ph.idx !== idx) continue;
      if (type !== undefined && candidate.ph.type === type) return candidate;
      if (!fallback) fallback = candidate;
    }
    if (fallback) return fallback;
  }

  if (type !== undefined) {
    for (const candidate of list) {
      if (candidate.ph.type === type) return candidate;
    }
    if (isTitleLike(type)) {
      for (const candidate of list) {
        if (isTitleLike(candidate.ph.type)) return candidate;
      }
    } else if (isBodyLike(type)) {
      for (const candidate of list) {
        if (isBodyLike(candidate.ph.type)) return candidate;
      }
    }
    return undefined;
  }

  for (const candidate of list) {
    if (candidate.ph.type === undefined) return candidate;
  }
  for (const candidate of list) {
    if (isBodyLike(candidate.ph.type)) return candidate;
  }
  return undefined;
}

interface PhChain {
  layoutPh?: PlaceholderInfo;
  masterPh?: PlaceholderInfo;
}

function resolvePhChain(
  ph: PlaceholderSpec | undefined,
  layout: LayoutData | undefined,
  master: MasterData | undefined,
): PhChain {
  if (!ph) return {};
  const layoutPh = layout
    ? matchPlaceholder(layout.placeholders, ph)
    : undefined;
  const query: PlaceholderSpec = layoutPh
    ? {
        type: layoutPh.ph.type ?? ph.type,
        idx: layoutPh.ph.idx ?? ph.idx,
      }
    : ph;
  const masterPh = master
    ? matchPlaceholder(master.placeholders, query)
    : undefined;
  const result: PhChain = {};
  if (layoutPh) result.layoutPh = layoutPh;
  if (masterPh) result.masterPh = masterPh;
  return result;
}

function parsePartData(part: string, root: XmlElement): PartData {
  const cSld = childNamed(root, "cSld");
  const bg = childNamed(cSld, "bg");
  const spTree = childNamed(cSld, "spTree");
  const placeholders: PlaceholderInfo[] = [];
  if (spTree) {
    for (const child of spTree.children) {
      if (child.kind !== "element" || child.local !== "sp") continue;
      const nv = childNamed(child, "nvSpPr");
      const phEl = childNamed(childNamed(nv, "nvPr"), "ph");
      if (!phEl) continue;
      const ph: PlaceholderSpec = {};
      const type = attr(phEl, "type");
      if (type !== undefined) ph.type = type;
      const idx = numAttr(phEl, "idx");
      if (idx !== undefined) ph.idx = idx;
      const spPr = childNamed(child, "spPr");
      const info: PlaceholderInfo = {
        ph,
        spPr,
        style: childNamed(child, "style"),
        txBody: childNamed(child, "txBody"),
        xfrm: completeXfrm(parseXfrm(childNamed(spPr, "xfrm"))),
      };
      placeholders.push(info);
    }
  }
  return { part, root, placeholders, bg, relsById: new Map() };
}

function makeSpLike(sp: XmlElement): SpLike {
  const spPr = childNamed(sp, "spPr");
  return {
    spPr,
    style: childNamed(sp, "style"),
    txBody: childNamed(sp, "txBody"),
    xfrm: completeXfrm(parseXfrm(childNamed(spPr, "xfrm"))),
  };
}

function applyClrMapOverride(
  clrMap: Record<string, string>,
  root: XmlElement,
): void {
  const clrMapOvr = childNamed(root, "clrMapOvr");
  if (!clrMapOvr) return;
  const override = childNamed(clrMapOvr, "overrideClrMapping");
  if (!override) return;
  for (const [key, value] of Object.entries(override.attrs)) {
    if (value !== "") clrMap[key] = value;
  }
}

// ---------------------------------------------------------------------------
// Fill / gradient / stroke parsing
// ---------------------------------------------------------------------------

function parseGradientFill(
  gradEl: XmlElement,
  ctx: SlideCtx,
  placeholderColor?: RGBA,
  fallbackColor: RGBA = WHITE,
): Paint {
  const gsLst = childNamed(gradEl, "gsLst");
  const stops: GradientStop[] = [];
  for (const gs of childrenNamed(gsLst, "gs")) {
    const colorEl = findColorElement(gs);
    const color = resolveColorElement(colorEl, ctx.colorCtx, placeholderColor);
    if (!color) continue;
    let position = (numAttr(gs, "pos") ?? 0) / 100000;
    if (!Number.isFinite(position)) position = 0;
    position = Math.max(0, Math.min(1, position));
    stops.push({ position, color });
  }
  if (stops.length === 0) {
    return { type: "solid", color: { ...fallbackColor } };
  }
  stops.sort((a, b) => a.position - b.position);

  let angle = 0;
  const lin = childNamed(gradEl, "lin");
  const path = childNamed(gradEl, "path");
  if (lin) {
    angle = (numAttr(lin, "ang") ?? 0) / 60000;
  } else if (path) {
    const fillToRect = childNamed(path, "fillToRect");
    const pct = (name: string): number => {
      const raw = attr(fillToRect, name);
      if (raw === undefined) return 0.5;
      const trimmed = raw.trim();
      const parsed = trimmed.endsWith("%")
        ? Number.parseFloat(trimmed)
        : (Number.parseFloat(trimmed) / 100000) * 100;
      return Number.isFinite(parsed) ? parsed / 100 : 0.5;
    };
    const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
    const left = clamp01(pct("l"));
    const top = clamp01(pct("t"));
    const right = clamp01(pct("r"));
    const bottom = clamp01(pct("b"));
    // fillToRect describes the focus rectangle; l/t/r/b are insets from each
    // edge, so the focus center is the midpoint of the remaining rect.
    const cx = clamp01((left + (1 - right)) / 2);
    const cy = clamp01((top + (1 - bottom)) / 2);
    let maxDist = 0;
    for (const [px, py] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const) {
      const d = Math.hypot(cx - px, cy - py);
      if (d > maxDist) maxDist = d;
    }
    const radius = Math.max(0.0001, maxDist / (Math.SQRT2 / 2));
    const pathType = attr(path, "path");
    if (pathType && pathType !== "circle" && pathType !== "shape") {
      warn(ctx, `unsupported gradient path "${pathType}" (approximated as radial)`);
    }
    return { type: "radialGradient", cx, cy, radius, stops };
  }
  return { type: "linearGradient", angle, stops };
}

function paintFromFillElement(
  el: XmlElement | undefined,
  ctx: SlideCtx,
  placeholderColor: RGBA | undefined,
  warnUnsupported: boolean,
): Paint | undefined {
  if (!el) return undefined;
  switch (el.local) {
    case "noFill":
      return { type: "none" };
    case "solidFill": {
      const color = resolveColorContainer(el, ctx.colorCtx, placeholderColor);
      return color ? { type: "solid", color } : { type: "none" };
    }
    case "gradFill":
      return parseGradientFill(el, ctx, placeholderColor, WHITE);
    case "pattFill": {
      if (warnUnsupported) {
        warn(ctx, 'unsupported fill "pattFill" (approximated as solid)');
      }
      const fg = resolveColorContainer(
        childNamed(el, "fgClr"),
        ctx.colorCtx,
        placeholderColor,
      );
      return fg ? { type: "solid", color: fg } : { type: "none" };
    }
    case "blipFill": {
      if (warnUnsupported) {
        warn(ctx, 'unsupported fill "blipFill" on shape (using none)');
      }
      return { type: "none" };
    }
    default:
      return undefined;
  }
}

function paintFromFillChildren(
  container: XmlElement | undefined,
  ctx: SlideCtx,
  placeholderColor: RGBA | undefined,
  warnUnsupported: boolean,
): Paint | undefined {
  if (!container) return undefined;
  for (const name of [
    "noFill",
    "solidFill",
    "gradFill",
    "pattFill",
    "blipFill",
  ]) {
    const fillEl = childNamed(container, name);
    if (fillEl) {
      return paintFromFillElement(
        fillEl,
        ctx,
        placeholderColor,
        warnUnsupported,
      );
    }
  }
  return undefined;
}

function resolveFillRef(fillRef: XmlElement, ctx: SlideCtx): Paint | undefined {
  const idx = numAttr(fillRef, "idx") ?? 0;
  if (idx <= 0) return { type: "none" };
  const styleEl = ctx.theme.fillStyles[idx - 1];
  if (!styleEl) return { type: "none" };
  const phColor = resolveColorContainer(fillRef, ctx.colorCtx);
  return (
    paintFromFillElement(styleEl, ctx, phColor, false) ?? { type: "none" }
  );
}

interface ResolvedFill {
  fill: Paint;
  image?: SceneImage;
}

/**
 * Resolves a:blipFill on a shape into a SceneImage (stretch fill with
 * srcRect crop). Tiling and non-empty stretch fillRect insets are approximated
 * as a full-box stretch and reported as warnings.
 */
function parseShapeBlipFill(
  blipFill: XmlElement,
  ctx: SlideCtx,
): SceneImage | undefined {
  const blip = childNamed(blipFill, "blip");
  const relId = attrNS(blip, "embed") ?? attrNS(blip, "link");
  if (!blip || !relId) {
    warn(ctx, "shape blipFill has no image relationship (using none)");
    return undefined;
  }
  const rel = ctx.relsById.get(relId);
  if (!rel) {
    warn(
      ctx,
      `shape blipFill references missing relationship ${relId} (using none)`,
    );
    return undefined;
  }
  const part = ctx.pkg.resolveTarget(
    ctx.slidePart,
    rel.target,
    rel.targetMode,
  );
  if (!part) {
    warn(
      ctx,
      `shape blipFill has unresolved image target ${rel.target} (using none)`,
    );
    return undefined;
  }
  const image: SceneImage = { part };
  const crop = parseCrop(childNamed(blipFill, "srcRect"));
  if (crop) image.crop = crop;
  const alpha = parseImageAlpha(blip);
  if (alpha !== undefined) image.opacity = alpha;
  if (childNamed(blipFill, "tile")) {
    warn(ctx, 'shape blipFill "tile" fill approximated as stretch');
  }
  const stretch = childNamed(blipFill, "stretch");
  const fillRect = childNamed(stretch, "fillRect");
  if (fillRect) {
    const l = numAttr(fillRect, "l") ?? 0;
    const t = numAttr(fillRect, "t") ?? 0;
    const r = numAttr(fillRect, "r") ?? 0;
    const b = numAttr(fillRect, "b") ?? 0;
    if (l !== 0 || t !== 0 || r !== 0 || b !== 0) {
      warn(ctx, "shape blipFill fillRect insets approximated as stretch");
    }
  }
  return image;
}

function fillForChain(
  chain: readonly SpLike[],
  ctx: SlideCtx,
): ResolvedFill {
  for (const entry of chain) {
    if (entry.spPr) {
      const blipFill = childNamed(entry.spPr, "blipFill");
      if (blipFill) {
        const image = parseShapeBlipFill(blipFill, ctx);
        return { fill: { type: "none" }, image };
      }
      const explicit = paintFromFillChildren(
        entry.spPr,
        ctx,
        undefined,
        true,
      );
      if (explicit) return { fill: explicit };
    }
    if (entry.style) {
      const fillRef = childNamed(entry.style, "fillRef");
      if (fillRef) {
        const paint = resolveFillRef(fillRef, ctx);
        if (paint) return { fill: paint };
      }
    }
  }
  return { fill: { type: "none" } };
}

function dashPattern(preset: string, width: number): number[] | undefined {
  const w = width > 0 ? width : 1;
  switch (preset) {
    case "dot":
      return [w, 3 * w];
    case "dash":
      return [4 * w, 3 * w];
    case "lgDash":
      return [8 * w, 3 * w];
    case "dashDot":
      return [4 * w, 3 * w, w, 3 * w];
    case "lgDashDot":
      return [8 * w, 3 * w, w, 3 * w];
    case "lgDashDotDot":
      return [8 * w, 3 * w, w, 3 * w, w, 3 * w];
    case "sysDash":
      return [3 * w, w];
    case "sysDot":
      return [w, w];
    case "sysDashDot":
      return [3 * w, w, w, w];
    case "sysDashDotDot":
      return [3 * w, w, w, w, w, w];
    default:
      return undefined;
  }
}

const LINE_END_TYPES = new Set<LineEndType>([
  "triangle",
  "stealth",
  "diamond",
  "oval",
  "arrow",
]);

function parseLineEndSize(value: string | undefined): LineEndSize | undefined {
  switch (value) {
    case "sm":
    case "med":
    case "lg":
      return value;
    default:
      return undefined;
  }
}

function parseLineEnd(
  el: XmlElement | undefined,
  ctx: SlideCtx,
): LineEndStyle | undefined {
  if (!el) return undefined;
  const rawType = attr(el, "type");
  if (rawType === undefined || rawType === "" || rawType === "none") {
    return undefined;
  }
  if (!LINE_END_TYPES.has(rawType as LineEndType)) {
    warn(ctx, `unsupported line end type "${rawType}" (ignored)`);
    return undefined;
  }
  const end: LineEndStyle = { type: rawType as LineEndType };
  const width = parseLineEndSize(attr(el, "w"));
  if (width) end.width = width;
  const length = parseLineEndSize(attr(el, "len"));
  if (length) end.length = length;
  return end;
}

function parseLineStyle(
  ln: XmlElement,
  ctx: SlideCtx,
  placeholderColor?: RGBA,
): StrokeStyle | undefined {
  if (childNamed(ln, "noFill")) return undefined;

  let paint: Paint;
  const solidFill = childNamed(ln, "solidFill");
  const gradFill = childNamed(ln, "gradFill");
  const pattFill = childNamed(ln, "pattFill");
  if (solidFill) {
    const color = resolveColorContainer(ln, ctx.colorCtx, placeholderColor);
    paint = color ? { type: "solid", color } : { type: "none" };
  } else if (gradFill) {
    paint = parseGradientFill(
      gradFill,
      ctx,
      placeholderColor,
      placeholderColor ?? BLACK,
    );
  } else if (pattFill) {
    warn(ctx, 'unsupported fill "pattFill" on line (approximated as solid)');
    const fg =
      resolveColorContainer(
        childNamed(pattFill, "fgClr"),
        ctx.colorCtx,
        placeholderColor,
      ) ??
      placeholderColor ??
      BLACK;
    paint = { type: "solid", color: { ...fg } };
  } else {
    paint = {
      type: "solid",
      color: placeholderColor ? { ...placeholderColor } : { ...BLACK },
    };
  }

  if (paint.type === "none") return undefined;

  const wEmu = numAttr(ln, "w") ?? EMU_PER_PX;
  const width = Math.max(0, wEmu) * ctx.ppemu;
  const dashPreset = attr(childNamed(ln, "prstDash"), "val");
  const dash =
    dashPreset && dashPreset !== "solid"
      ? dashPattern(dashPreset, width)
      : undefined;

  let cap: StrokeStyle["cap"];
  const capAttr = attr(ln, "cap");
  if (capAttr === "rnd") cap = "round";
  else if (capAttr === "sq") cap = "square";
  else if (capAttr === "flat") cap = "butt";

  let join: StrokeStyle["join"];
  if (childNamed(ln, "round")) join = "round";
  else if (childNamed(ln, "bevel")) join = "bevel";
  else if (childNamed(ln, "miter")) join = "miter";

  const headEnd = parseLineEnd(childNamed(ln, "headEnd"), ctx);
  const tailEnd = parseLineEnd(childNamed(ln, "tailEnd"), ctx);

  const stroke: StrokeStyle = { paint, width };
  if (dash) stroke.dash = dash;
  if (cap) stroke.cap = cap;
  if (join) stroke.join = join;
  if (headEnd) stroke.headEnd = headEnd;
  if (tailEnd) stroke.tailEnd = tailEnd;
  return stroke;
}

function resolveLnRef(
  lnRef: XmlElement,
  ctx: SlideCtx,
): StrokeStyle | undefined {
  const idx = numAttr(lnRef, "idx") ?? 0;
  if (idx <= 0) return undefined;
  const styleEl = ctx.theme.lineStyles[idx - 1];
  if (!styleEl || styleEl.local !== "ln") return undefined;
  const phColor = resolveColorContainer(lnRef, ctx.colorCtx);
  return parseLineStyle(styleEl, ctx, phColor);
}

interface StrokeResult {
  stroke: StrokeStyle | undefined;
  specified: boolean;
}

function strokeForChain(
  chain: readonly SpLike[],
  ctx: SlideCtx,
): StrokeResult {
  for (const entry of chain) {
    if (entry.spPr) {
      const ln = childNamed(entry.spPr, "ln");
      if (ln) return { stroke: parseLineStyle(ln, ctx), specified: true };
    }
    if (entry.style) {
      const lnRef = childNamed(entry.style, "lnRef");
      if (lnRef) return { stroke: resolveLnRef(lnRef, ctx), specified: true };
    }
  }
  return { stroke: undefined, specified: false };
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

const KNOWN_GEOMETRIES = new Set([
  "rect",
  "roundRect",
  "ellipse",
  "straightConnector1",
  "line",
  "diamond",
  "triangle",
  "rtTriangle",
  "parallelogram",
  "trapezoid",
  "pentagon",
  "hexagon",
  "heptagon",
  "octagon",
  "decagon",
  "dodecagon",
  "plus",
  "rightArrow",
  "leftArrow",
  "upArrow",
  "downArrow",
  "leftRightArrow",
  "upDownArrow",
  "chevron",
  "homePlate",
  "star4",
  "star5",
  "star6",
  "star7",
  "star8",
  "heart",
  "cloud",
  "can",
  "cube",
  "arc",
  "chord",
  "pie",
  "wedgeRectCallout",
  "wedgeRoundRectCallout",
  "round1Rect",
  "round2SameRect",
  "round2DiagRect",
  "snip1Rect",
  "snip2SameRect",
  "snip2DiagRect",
  "snipRoundRect",
  "plaque",
  "tear",
  "frame",
  "halfFrame",
  "corner",
  "donut",
  "noSmoking",
  "blockArc",
  "circularArrow",
  "notchedRightArrow",
  "stripedRightArrow",
  "leftRightUpArrow",
  "quadArrow",
  "bentArrow",
  "uturnArrow",
  "curvedRightArrow",
  "curvedLeftArrow",
  "curvedUpArrow",
  "curvedDownArrow",
  "cloudCallout",
  "ellipseCallout",
  "callout1",
  "callout2",
  "callout3",
  "accentCallout1",
  "borderCallout1",
  "leftBrace",
  "rightBrace",
  "leftBracket",
  "rightBracket",
  "mathPlus",
  "mathMinus",
  "mathMultiply",
  "mathDivide",
  "mathEqual",
  "mathNotEqual",
  "flowChartProcess",
  "flowChartDecision",
  "flowChartTerminator",
  "flowChartAlternateProcess",
  "bevel",
  "foldedCorner",
  "smileyFace",
  "sun",
  "moon",
  "lightningBolt",
]);

interface GeometryInfo {
  geometry: string;
  adjustments?: number[];
}

function parseAdjustments(prstGeom: XmlElement): number[] | undefined {
  const avLst = childNamed(prstGeom, "avLst");
  if (!avLst) return undefined;
  const out: number[] = [];
  for (const gd of childrenNamed(avLst, "gd")) {
    const fmla = attr(gd, "fmla");
    if (!fmla) continue;
    const trimmed = fmla.trim();
    if (!trimmed.startsWith("val ")) continue;
    const n = Number(trimmed.slice(4).trim());
    if (Number.isFinite(n)) out.push(n / 100000);
  }
  return out.length > 0 ? out : undefined;
}

function resolveGeometry(
  chain: readonly SpLike[],
  defaultGeometry: string,
  ctx: SlideCtx,
): GeometryInfo {
  for (const entry of chain) {
    if (!entry.spPr) continue;
    const prstGeom = childNamed(entry.spPr, "prstGeom");
    if (prstGeom) {
      const name = attr(prstGeom, "prst") ?? defaultGeometry;
      if (!KNOWN_GEOMETRIES.has(name)) {
        warn(ctx, `unsupported geometry "${name}"`);
      }
      const adjustments = parseAdjustments(prstGeom);
      return adjustments
        ? { geometry: name, adjustments }
        : { geometry: name };
    }
    if (childNamed(entry.spPr, "custGeom")) {
      warn(ctx, 'unsupported geometry "custGeom"');
      return { geometry: "rect" };
    }
  }
  return { geometry: defaultGeometry };
}

function checkEffectLst(spPr: XmlElement | undefined, ctx: SlideCtx): void {
  if (!spPr) return;
  const effectLst = childNamed(spPr, "effectLst");
  if (!effectLst) return;
  for (const child of effectLst.children) {
    if (child.kind === "element") {
      warn(ctx, "unsupported effectLst (ignored)");
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Text resolution
// ---------------------------------------------------------------------------

interface RunProps {
  sz?: number;
  fontTypeface?: string;
  color?: RGBA;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  hyperlink?: SceneHyperlink;
}

function applyRunProps(
  target: RunProps,
  el: XmlElement | undefined,
  ctx: SlideCtx,
): void {
  if (!el) return;

  const sz = numAttr(el, "sz");
  if (sz !== undefined) target.sz = sz;

  const b = attr(el, "b");
  if (b !== undefined) target.bold = parseOnOff(b);
  const i = attr(el, "i");
  if (i !== undefined) target.italic = parseOnOff(i);
  const u = attr(el, "u");
  if (u !== undefined) target.underline = u !== "none";
  const strike = attr(el, "strike");
  if (strike !== undefined) target.strike = strike !== "noStrike";

  const solidFill = childNamed(el, "solidFill");
  if (solidFill) {
    const color = resolveColorContainer(el, ctx.colorCtx);
    if (color) target.color = color;
  }

  const latin = childNamed(el, "latin");
  if (latin) {
    const tf = attr(latin, "typeface");
    if (tf !== undefined && tf.trim() !== "") {
      target.fontTypeface = tf.trim();
    }
  }

  if (el.local === "rPr") {
    const hyperlink = parseHyperlink(
      childNamed(el, "hlinkClick"),
      ctx,
      "text run",
    );
    if (hyperlink) target.hyperlink = hyperlink;
  }
}

function resolveTypeface(typeface: string, theme: ThemeData): string {
  const trimmed = typeface.trim();
  if (trimmed.startsWith("+mj")) return theme.majorFont || "Arial";
  if (trimmed.startsWith("+mn")) return theme.minorFont || "Arial";
  return trimmed !== "" ? trimmed : theme.minorFont || "Arial";
}

function finalizeRun(
  text: string,
  props: RunProps,
  ctx: SlideCtx,
): TextRun {
  const rawSz = props.sz ?? 1800;
  let fontSize = (rawSz / 100) * PT_TO_PX * ctx.scale;
  if (!Number.isFinite(fontSize) || fontSize < 0) {
    fontSize = 18 * PT_TO_PX * ctx.scale;
  }
  const fontFamily = resolveTypeface(
    props.fontTypeface ?? "+mn-lt",
    ctx.theme,
  );
  const color = props.color ?? resolveSchemeColor("tx1", ctx.colorCtx);
  const run: TextRun = {
    text,
    fontSize,
    fontFamily,
    bold: props.bold ?? false,
    italic: props.italic ?? false,
    underline: props.underline ?? false,
    strike: props.strike ?? false,
    color,
  };
  if (props.hyperlink) run.hyperlink = props.hyperlink;
  return run;
}

function mapAlign(value: string): TextAlign | undefined {
  switch (value) {
    case "l":
      return "left";
    case "ctr":
      return "center";
    case "r":
      return "right";
    case "just":
    case "dist":
      return "justify";
    default:
      return undefined;
  }
}

function mapAnchor(value: string | undefined): TextAnchor {
  switch (value) {
    case "ctr":
      return "middle";
    case "b":
      return "bottom";
    case "t":
    case "just":
    case "dist":
    default:
      return "top";
  }
}

interface SpacingSpec {
  kind: "pts" | "pct";
  /** px when kind=pts, fraction of font size when kind=pct. */
  value: number;
}

function firstNumberAttr(
  elements: readonly XmlElement[],
  name: string,
): number | undefined {
  for (const el of elements) {
    const n = numAttr(el, name);
    if (n !== undefined) return n;
  }
  return undefined;
}

function resolveSpacingSpec(
  pPrList: readonly XmlElement[],
  local: "spcBef" | "spcAft",
  ctx: SlideCtx,
): SpacingSpec | undefined {
  for (const el of pPrList) {
    const spc = childNamed(el, local);
    if (!spc) continue;
    const pts = childNamed(spc, "spcPts");
    if (pts) {
      const val = numAttr(pts, "val");
      if (val !== undefined) {
        return {
          kind: "pts",
          value: (val / 100) * PT_TO_PX * ctx.scale,
        };
      }
    }
    const pct = childNamed(spc, "spcPct");
    if (pct) {
      const val = numAttr(pct, "val");
      if (val !== undefined) return { kind: "pct", value: val / 100000 };
    }
  }
  return undefined;
}

function resolveBullet(
  ctx: SlideCtx,
  pPrList: readonly XmlElement[],
): TextBullet | undefined {
  for (const el of pPrList) {
    if (childNamed(el, "buNone")) return undefined;

    const buChar = childNamed(el, "buChar");
    if (buChar) {
      const bullet: Extract<TextBullet, { type: "char" }> = {
        type: "char",
        char: attr(buChar, "char") ?? "•",
      };
      const buClr = childNamed(el, "buClr");
      if (buClr) {
        const color = resolveColorContainer(buClr, ctx.colorCtx);
        if (color) bullet.color = color;
      }
      const buFont = childNamed(el, "buFont");
      if (buFont) {
        const tf = attr(buFont, "typeface");
        if (tf !== undefined && tf.trim() !== "") {
          bullet.fontFamily = resolveTypeface(tf, ctx.theme);
        }
      }
      return bullet;
    }

    const buAutoNum = childNamed(el, "buAutoNum");
    if (buAutoNum) {
      return {
        type: "number",
        format: attr(buAutoNum, "type") ?? "arabicPeriod",
        startAt: parseInteger(attr(buAutoNum, "startAt")) ?? 1,
      };
    }

    if (childNamed(el, "buBlip")) {
      warn(ctx, 'unsupported bullet picture "buBlip" (ignored)');
      return undefined;
    }
  }
  return undefined;
}

function buildParagraph(
  ctx: SlideCtx,
  pEl: XmlElement,
  containers: readonly XmlElement[],
): TextParagraph {
  const ownPPr = childNamed(pEl, "pPr");

  const rawLevel = numAttr(ownPPr, "lvl") ?? 0;
  const level = Math.max(0, Math.min(8, Math.trunc(rawLevel)));
  const lvlName = `lvl${level + 1}pPr`;

  // Paragraph property resolution order: own pPr, then containers (most
  // specific first), each with lvlNpPr before defPPr.
  const pPrList: XmlElement[] = [];
  if (ownPPr) pPrList.push(ownPPr);
  for (const container of containers) {
    const lvlEl = childNamed(container, lvlName);
    if (lvlEl) pPrList.push(lvlEl);
    const defPPr = childNamed(container, "defPPr");
    if (defPPr) pPrList.push(defPPr);
  }

  let align: TextAlign = "left";
  for (const el of pPrList) {
    const a = attr(el, "algn");
    if (a === undefined) continue;
    const mapped = mapAlign(a);
    if (mapped) {
      align = mapped;
      break;
    }
  }

  const marginLeft = (firstNumberAttr(pPrList, "marL") ?? 0) * ctx.ppemu;
  const indent = (firstNumberAttr(pPrList, "indent") ?? 0) * ctx.ppemu;

  let lineSpacing: TextParagraph["lineSpacing"];
  for (const el of pPrList) {
    const lnSpc = childNamed(el, "lnSpc");
    if (!lnSpc) continue;
    const pct = childNamed(lnSpc, "spcPct");
    if (pct) {
      const val = numAttr(pct, "val");
      if (val !== undefined) {
        lineSpacing = { type: "percent", value: val / 100000 };
        break;
      }
    }
    const pts = childNamed(lnSpc, "spcPts");
    if (pts) {
      const val = numAttr(pts, "val");
      if (val !== undefined) {
        lineSpacing = {
          type: "points",
          value: (val / 100) * PT_TO_PX * ctx.scale,
        };
        break;
      }
    }
  }
  if (!lineSpacing) lineSpacing = { type: "percent", value: 1 };

  const beforeSpec = resolveSpacingSpec(pPrList, "spcBef", ctx);
  const afterSpec = resolveSpacingSpec(pPrList, "spcAft", ctx);
  const bullet = resolveBullet(ctx, pPrList);

  // Paragraph default run properties: apply from least specific container to
  // most specific, then own pPr/a:defRPr. Each actual run's rPr applies last.
  const baseProps: RunProps = {};
  for (let i = containers.length - 1; i >= 0; i--) {
    const container = containers[i]!;
    const defPPr = childNamed(container, "defPPr");
    if (defPPr) {
      applyRunProps(baseProps, childNamed(defPPr, "defRPr"), ctx);
    }
    const lvlEl = childNamed(container, lvlName);
    if (lvlEl) {
      applyRunProps(baseProps, childNamed(lvlEl, "defRPr"), ctx);
    }
  }
  if (ownPPr) applyRunProps(baseProps, childNamed(ownPPr, "defRPr"), ctx);

  const runs: TextRun[] = [];
  let previousProps: RunProps = baseProps;
  for (const node of pEl.children) {
    if (node.kind !== "element") continue;
    if (node.local === "r" || node.local === "fld") {
      const rPr = childNamed(node, "rPr");
      const tEl = childNamed(node, "t");
      const text = tEl ? textContent(tEl) : "";
      const props: RunProps = { ...baseProps };
      applyRunProps(props, rPr, ctx);
      runs.push(finalizeRun(text, props, ctx));
      previousProps = props;
    } else if (node.local === "br") {
      const props: RunProps = {
        ...(runs.length > 0 ? previousProps : baseProps),
      };
      applyRunProps(props, childNamed(node, "rPr"), ctx);
      runs.push(finalizeRun("\n", props, ctx));
      previousProps = props;
    }
  }
  if (runs.length === 0) {
    runs.push(finalizeRun("", baseProps, ctx));
  }
  // Empty paragraphs (including Google Slides' trailing "<a:t></a:t>"
  // paragraph mark) take their line-box formatting from a:endParaRPr, not
  // from inherited placeholder defaults. Without this, the blank line shifts
  // vertical centering (slides 6-10 were ~4px low).
  if (runs.every((run) => run.text.length === 0)) {
    const endParaRPr = childNamed(pEl, "endParaRPr");
    if (endParaRPr) {
      const endProps: RunProps = { ...baseProps };
      applyRunProps(endProps, endParaRPr, ctx);
      runs.length = 0;
      runs.push(finalizeRun("", endProps, ctx));
    }
  }

  let maxFontSize = 0;
  for (const run of runs) {
    if (run.fontSize > maxFontSize) maxFontSize = run.fontSize;
  }

  const spaceBefore = beforeSpec
    ? beforeSpec.kind === "pts"
      ? beforeSpec.value
      : beforeSpec.value * maxFontSize
    : 0;
  const spaceAfter = afterSpec
    ? afterSpec.kind === "pts"
      ? afterSpec.value
      : afterSpec.value * maxFontSize
    : 0;

  const paragraph: TextParagraph = {
    runs,
    align,
    level,
    marginLeft,
    indent,
    lineSpacing,
    spaceBefore,
    spaceAfter,
  };
  if (bullet) paragraph.bullet = bullet;
  return paragraph;
}

function buildParagraphs(
  ctx: SlideCtx,
  txBody: XmlElement,
  containers: readonly XmlElement[],
): TextParagraph[] {
  const paragraphs: TextParagraph[] = [];
  for (const pEl of childrenNamed(txBody, "p")) {
    paragraphs.push(buildParagraph(ctx, pEl, containers));
  }
  return paragraphs;
}

interface ResolvedBodyProps {
  left: number;
  top: number;
  right: number;
  bottom: number;
  anchor: TextAnchor;
  wrap: boolean;
  fontScale: number;
}

function resolveFontScale(bodyPrs: readonly XmlElement[]): number {
  for (const bodyPr of bodyPrs) {
    const norm = childNamed(bodyPr, "normAutofit");
    if (norm) {
      const val = numAttr(norm, "fontScale");
      if (val !== undefined && val > 0) return val / 100000;
      return 1;
    }
    if (childNamed(bodyPr, "spAutoFit") || childNamed(bodyPr, "noAutofit")) {
      return 1;
    }
  }
  return 1;
}

function resolveBodyProps(
  ctx: SlideCtx,
  chain: readonly (XmlElement | undefined)[],
): ResolvedBodyProps {
  const list: XmlElement[] = [];
  for (const el of chain) if (el) list.push(el);

  const emu = (name: string, fallback: number): number => {
    for (const bodyPr of list) {
      const v = numAttr(bodyPr, name);
      if (v !== undefined) return v;
    }
    return fallback;
  };

  let anchor: TextAnchor = "top";
  for (const bodyPr of list) {
    const a = attr(bodyPr, "anchor");
    if (a !== undefined) {
      anchor = mapAnchor(a);
      break;
    }
  }

  let wrap = true;
  for (const bodyPr of list) {
    const w = attr(bodyPr, "wrap");
    if (w !== undefined) {
      wrap = w !== "none";
      break;
    }
  }

  return {
    left: emu("lIns", DEFAULT_INSET_X) * ctx.ppemu,
    top: emu("tIns", DEFAULT_INSET_Y) * ctx.ppemu,
    right: emu("rIns", DEFAULT_INSET_X) * ctx.ppemu,
    bottom: emu("bIns", DEFAULT_INSET_Y) * ctx.ppemu,
    anchor,
    wrap,
    fontScale: resolveFontScale(list),
  };
}

function runLayout(
  ctx: SlideCtx,
  text: SceneText,
  contentWidth: number,
  contentHeight: number,
  fontScale: number,
): void {
  if (!ctx.measurer) return;
  if (
    !Number.isFinite(contentWidth) ||
    !Number.isFinite(contentHeight) ||
    contentWidth <= 0 ||
    contentHeight <= 0
  ) {
    return;
  }
  const fs =
    Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  try {
    text.layout = layoutText(
      text.paragraphs,
      contentWidth,
      contentHeight,
      ctx.measurer,
      { wrap: text.wrap, anchor: text.anchor, fontScale: fs, clipLines: false },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warn(ctx, `text layout failed: ${detail}`);
  }
}

interface ShapeTextSources {
  layoutPh?: PlaceholderInfo;
  masterPh?: PlaceholderInfo;
  masterStyle?: XmlElement;
  /** True when the shape is a placeholder (masterStyle is title/body). */
  placeholderStyle?: boolean;
}

function buildShapeText(
  ctx: SlideCtx,
  txBody: XmlElement,
  sources: ShapeTextSources,
  width: number,
  height: number,
): SceneText {
  const containers: XmlElement[] = [];
  const ownLstStyle = childNamed(txBody, "lstStyle");
  if (ownLstStyle) containers.push(ownLstStyle);
  const layoutLstStyle = childNamed(sources.layoutPh?.txBody, "lstStyle");
  if (layoutLstStyle) containers.push(layoutLstStyle);
  const masterLstStyle = childNamed(sources.masterPh?.txBody, "lstStyle");
  if (masterLstStyle) containers.push(masterLstStyle);
  // Precedence (highest first): own lstStyle, layout/master placeholder
  // lstStyle, then master txStyles vs presentation defaultTextStyle.
  // Placeholders inherit title/body styles above defaultTextStyle; for
  // non-placeholder shapes (text boxes) PowerPoint resolves
  // p:defaultTextStyle ahead of the master otherStyle (e.g. a deck whose
  // defaultTextStyle sets Times New Roman 24pt over the theme minor font).
  if (sources.placeholderStyle) {
    if (sources.masterStyle) containers.push(sources.masterStyle);
    if (ctx.defaultTextStyle) containers.push(ctx.defaultTextStyle);
  } else {
    if (ctx.defaultTextStyle) containers.push(ctx.defaultTextStyle);
    if (sources.masterStyle) containers.push(sources.masterStyle);
  }

  const paragraphs = buildParagraphs(ctx, txBody, containers);

  const bodyPrChain = [
    childNamed(txBody, "bodyPr"),
    childNamed(sources.layoutPh?.txBody, "bodyPr"),
    childNamed(sources.masterPh?.txBody, "bodyPr"),
  ];
  const body = resolveBodyProps(ctx, bodyPrChain);
  const insets: Insets = {
    left: body.left,
    top: body.top,
    right: body.right,
    bottom: body.bottom,
  };
  const text: SceneText = {
    paragraphs,
    insets,
    anchor: body.anchor,
    wrap: body.wrap,
  };
  runLayout(
    ctx,
    text,
    width - insets.left - insets.right,
    height - insets.top - insets.bottom,
    body.fontScale,
  );
  return text;
}

function buildCellText(
  ctx: SlideCtx,
  txBody: XmlElement,
  tcPr: XmlElement | undefined,
  rect: { width: number; height: number },
): SceneText {
  const emu = (name: string, fallback: number): number =>
    (numAttr(tcPr, name) ?? fallback) * ctx.ppemu;
  const insets: Insets = {
    left: emu("marL", DEFAULT_INSET_X),
    top: emu("marT", DEFAULT_INSET_Y),
    right: emu("marR", DEFAULT_INSET_X),
    bottom: emu("marB", DEFAULT_INSET_Y),
  };
  const anchor = mapAnchor(attr(tcPr, "anchor"));
  const bodyPr = childNamed(txBody, "bodyPr");
  const wrapAttr = attr(bodyPr, "wrap");
  const wrap = wrapAttr === undefined ? true : wrapAttr !== "none";
  const fontScale = bodyPr ? resolveFontScale([bodyPr]) : 1;

  const containers: XmlElement[] = [];
  const ownLstStyle = childNamed(txBody, "lstStyle");
  if (ownLstStyle) containers.push(ownLstStyle);
  // defaultTextStyle outranks master otherStyle for table cell text too.
  if (ctx.defaultTextStyle) containers.push(ctx.defaultTextStyle);
  if (ctx.master?.otherStyle) containers.push(ctx.master.otherStyle);

  const paragraphs = buildParagraphs(ctx, txBody, containers);
  const text: SceneText = { paragraphs, insets, anchor, wrap };
  runLayout(
    ctx,
    text,
    rect.width - insets.left - insets.right,
    rect.height - insets.top - insets.bottom,
    fontScale,
  );
  return text;
}

// ---------------------------------------------------------------------------
// Background
// ---------------------------------------------------------------------------

function parseCrop(srcRect: XmlElement | undefined): ImageCrop | undefined {
  if (!srcRect) return undefined;
  const l = numAttr(srcRect, "l") ?? 0;
  const t = numAttr(srcRect, "t") ?? 0;
  const r = numAttr(srcRect, "r") ?? 0;
  const b = numAttr(srcRect, "b") ?? 0;
  if (l === 0 && t === 0 && r === 0 && b === 0) return undefined;
  return {
    left: l / 100000,
    top: t / 100000,
    right: r / 100000,
    bottom: b / 100000,
  };
}

/** Parse `<a:alphaModFix amt="..."/>` on a blip (units 1/100000, default 100%). */
function parseImageAlpha(blip: XmlElement | undefined): number | undefined {
  if (!blip) return undefined;
  const mod = childNamed(blip, "alphaModFix");
  if (!mod) return undefined;
  const amt = numAttr(mod, "amt") ?? 100000;
  const opacity = Math.max(0, Math.min(1, amt / 100000));
  return opacity < 1 ? opacity : undefined;
}

function resolveBackground(
  root: XmlElement,
  ctx: SlideCtx,
): SceneBackground {
  let bg = childNamed(childNamed(root, "cSld"), "bg");
  if (!bg && ctx.layout) bg = ctx.layout.bg;
  if (!bg && ctx.master) bg = ctx.master.bg;
  const white: SceneBackground = {
    fill: { type: "solid", color: { ...WHITE } },
  };
  if (!bg) return white;

  const bgPr = childNamed(bg, "bgPr");
  if (bgPr) {
    for (const child of bgPr.children) {
      if (child.kind !== "element") continue;
      switch (child.local) {
        case "noFill":
          return { fill: { type: "none" } };
        case "solidFill": {
          const color = resolveColorContainer(child, ctx.colorCtx);
          return {
            fill: color
              ? { type: "solid", color }
              : { type: "solid", color: { ...WHITE } },
          };
        }
        case "gradFill":
          return {
            fill: parseGradientFill(child, ctx, undefined, WHITE),
          };
        case "blipFill": {
          const blip = childNamed(child, "blip");
          const relId = attrNS(blip, "embed") ?? attrNS(blip, "link");
          const rel = relId ? ctx.relsById.get(relId) : undefined;
          const part = rel
            ? ctx.pkg.resolveTarget(
                ctx.slidePart,
                rel.target,
                rel.targetMode,
              )
            : null;
          if (part) {
            const image: SceneImage = { part };
            const crop = parseCrop(childNamed(child, "srcRect"));
            if (crop) image.crop = crop;
            const alpha = parseImageAlpha(blip);
            if (alpha !== undefined) image.opacity = alpha;
            return { fill: { type: "none" }, image };
          }
          warn(
            ctx,
            "background image relationship not resolved (ignored)",
          );
          return { fill: { type: "none" } };
        }
        case "pattFill": {
          warn(
            ctx,
            'unsupported background fill "pattFill" (approximated as solid)',
          );
          const fg = resolveColorContainer(
            childNamed(child, "fgClr"),
            ctx.colorCtx,
          );
          return { fill: fg ? { type: "solid", color: fg } : { type: "none" } };
        }
        default:
          continue;
      }
    }
    return white;
  }

  const bgRef = childNamed(bg, "bgRef");
  if (bgRef) {
    const idx = numAttr(bgRef, "idx") ?? 0;
    const styleColor = resolveColorContainer(bgRef, ctx.colorCtx);
    const styles = ctx.theme.bgFillStyles;
    let styleEl: XmlElement | undefined;
    if (idx >= 1001) styleEl = styles[idx - 1001];
    if (!styleEl && idx >= 1) styleEl = styles[idx - 1];
    if (styleEl) {
      const paint = paintFromFillElement(styleEl, ctx, styleColor, true);
      if (paint) return { fill: paint };
    }
    if (styleColor) return { fill: { type: "solid", color: styleColor } };
    warn(ctx, `background bgRef ${idx} could not be resolved; using white`);
    return white;
  }

  return white;
}

// ---------------------------------------------------------------------------
// Interactions: hyperlinks, transitions, timing summary
// ---------------------------------------------------------------------------

function parsePpActionUri(action: string): {
  kind: "sldjump" | "showjump" | "other";
  jump?: string;
} {
  const trimmed = action.trim();
  const prefix = "ppaction://";
  if (
    trimmed.length < prefix.length ||
    trimmed.slice(0, prefix.length).toLowerCase() !== prefix
  ) {
    return { kind: "other" };
  }
  const body = trimmed.slice(prefix.length);
  const q = body.indexOf("?");
  const name = (q === -1 ? body : body.slice(0, q)).toLowerCase();
  const query = q === -1 ? "" : body.slice(q + 1);
  if (name === "hlinksldjump") return { kind: "sldjump" };
  if (name === "hlinkshowjump") {
    const jump = queryParam(query, "jump");
    return jump === undefined
      ? { kind: "showjump" }
      : { kind: "showjump", jump };
  }
  return { kind: "other" };
}

function queryParam(query: string, name: string): string | undefined {
  if (query === "") return undefined;
  for (const part of query.split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? "" : part.slice(eq + 1);
    let key = rawKey;
    let value = rawValue;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      value = decodeURIComponent(rawValue.replace(/\+/g, " "));
    } catch {
      // Keep raw values for malformed URI escapes.
    }
    if (key === name) return value;
  }
  return undefined;
}

function resolveShowJump(ctx: SlideCtx, jump: string): number | undefined {
  switch (jump.trim().toLowerCase()) {
    case "nextslide":
      return ctx.index + 1 <= ctx.slideCount ? ctx.index + 1 : undefined;
    case "previousslide":
      return ctx.index - 1 >= 1 ? ctx.index - 1 : undefined;
    case "firstslide":
      return ctx.slideCount > 0 ? 1 : undefined;
    case "lastslide":
      return ctx.slideCount > 0 ? ctx.slideCount : undefined;
    default:
      return undefined;
  }
}

function applyPpAction(
  target: SceneHyperlink,
  action: string,
  relId: string | undefined,
  ctx: SlideCtx,
  label: string,
): void {
  const parsed = parsePpActionUri(action);
  if (parsed.jump !== undefined) target.jump = parsed.jump;
  if (parsed.kind === "sldjump") {
    const rel = relId ? ctx.relsById.get(relId) : undefined;
    if (rel) {
      const external = rel.targetMode?.toLowerCase() === "external";
      const resolvedPart = external
        ? null
        : ctx.pkg.resolveTarget(ctx.slidePart, rel.target, rel.targetMode);
      const slideIndex = resolvedPart
        ? ctx.slideIndexByPart.get(resolvedPart.toLowerCase())
        : undefined;
      if (slideIndex !== undefined) {
        target.slideIndex = slideIndex;
      } else {
        warn(
          ctx,
          `hyperlink "${label}" slide jump target "${rel.target}" could not be resolved to a slide`,
        );
      }
    } else if (!relId) {
      warn(ctx, `hyperlink "${label}" slide jump has no relationship target`);
    }
  } else if (parsed.kind === "showjump" && parsed.jump !== undefined) {
    const index = resolveShowJump(ctx, parsed.jump);
    if (index !== undefined) target.slideIndex = index;
  }
}

function parseHyperlink(
  el: XmlElement | undefined,
  ctx: SlideCtx,
  label: string,
): SceneHyperlink | undefined {
  if (!el) return undefined;
  const link: SceneHyperlink = {};
  const relIdRaw = attrNS(el, "id");
  const relId =
    relIdRaw !== undefined && relIdRaw.trim() !== ""
      ? relIdRaw.trim()
      : undefined;
  const actionRaw = attr(el, "action");
  const action =
    actionRaw !== undefined && actionRaw.trim() !== ""
      ? actionRaw.trim()
      : undefined;
  const tooltip = attr(el, "tooltip");
  if (tooltip !== undefined && tooltip !== "") link.tooltip = tooltip;
  if (action !== undefined) link.action = action;
  if (relId !== undefined) {
    link.relId = relId;
    const rel = ctx.relsById.get(relId);
    if (!rel) {
      warn(ctx, `hyperlink "${label}" references missing relationship ${relId}`);
    } else {
      link.target = rel.target;
      const external = rel.targetMode?.toLowerCase() === "external";
      if (external) {
        link.url = rel.target;
      } else if (
        action === undefined &&
        rel.type.endsWith("/hyperlink") &&
        /^[a-z][a-z0-9+.-]*:/i.test(rel.target)
      ) {
        // Tolerate hyperlink relationships that omit TargetMode="External".
        link.url = rel.target;
      } else if (action === undefined && rel.type.endsWith("/slide")) {
        const resolved = ctx.pkg.resolveTarget(
          ctx.slidePart,
          rel.target,
          rel.targetMode,
        );
        const slideIndex = resolved
          ? ctx.slideIndexByPart.get(resolved.toLowerCase())
          : undefined;
        if (slideIndex !== undefined) link.slideIndex = slideIndex;
      }
    }
  }
  if (action !== undefined) {
    applyPpAction(link, action, relId, ctx, label);
  }
  if (
    link.url === undefined &&
    link.slideIndex === undefined &&
    link.action === undefined &&
    link.relId === undefined &&
    link.tooltip === undefined
  ) {
    return undefined;
  }
  return link;
}

/** Official PowerPoint 2010 extension namespace (p14). */
const P14_NAMESPACE =
  "http://schemas.microsoft.com/office/powerpoint/2010/main";

interface SlideTransitionMatch {
  el: XmlElement;
  /** xmlns declaration maps from the slide root down to `el` (inclusive). */
  namespaces: XmlNamespaceScope;
}

function findSlideTransition(
  root: XmlElement,
): SlideTransitionMatch | undefined {
  const direct = childNamed(root, "transition");
  if (direct) {
    return { el: direct, namespaces: [root.attrs, direct.attrs] };
  }
  for (const alt of childrenNamed(root, "AlternateContent")) {
    for (const choice of childrenNamed(alt, "Choice")) {
      const transition = childNamed(choice, "transition");
      if (transition) {
        return {
          el: transition,
          namespaces: [root.attrs, alt.attrs, choice.attrs, transition.attrs],
        };
      }
    }
    for (const fallback of childrenNamed(alt, "Fallback")) {
      const transition = childNamed(fallback, "transition");
      if (transition) {
        return {
          el: transition,
          namespaces: [root.attrs, alt.attrs, fallback.attrs, transition.attrs],
        };
      }
    }
  }
  return undefined;
}

const TRANSITION_NON_EFFECT_CHILDREN = new Set(["sndAc", "extLst"]);

function parseTransition(
  el: XmlElement,
  namespaces: XmlNamespaceScope = [el.attrs],
): SceneTransition {
  let effect: XmlElement | undefined;
  for (const child of elementChildren(el)) {
    if (TRANSITION_NON_EFFECT_CHILDREN.has(child.local)) continue;
    effect = child;
    break;
  }
  const transition: SceneTransition = {
    type: effect ? effect.local : "none",
  };
  const spd = attr(el, "spd")?.trim();
  if (spd) transition.speed = spd;
  const advClick = attr(el, "advClick");
  if (advClick !== undefined && advClick.trim() !== "") {
    transition.advanceOnClick = parseOnOff(advClick);
  }
  const advTm = numAttr(el, "advTm");
  if (advTm !== undefined && advTm >= 0) transition.advanceAfterMs = advTm;
  // PowerPoint only honors transition `dur` when the attribute's prefix
  // resolves to the official p14 namespace; wrong-namespace `dur` (as in the
  // vendored animation.pptx fixture) is ignored in favor of `spd`.
  const durRaw = attrWithNamespace(el, "dur", P14_NAMESPACE, namespaces);
  if (durRaw !== undefined) {
    const dur = Number(durRaw.trim());
    if (Number.isFinite(dur) && dur >= 0) transition.durationMs = dur;
  }
  if (effect) {
    const dir = attr(effect, "dir")?.trim() || attr(effect, "orient")?.trim();
    if (dir) transition.direction = dir;
    const raw: Record<string, string> = {};
    for (const [key, value] of Object.entries(effect.attrs)) raw[key] = value;
    if (Object.keys(raw).length > 0) transition.raw = raw;
  }
  return transition;
}

const TIMING_MAX_DEPTH = 48;
const TIMING_MAX_NODES = 10000;
const TIMING_MAX_BEHAVIOR_NODES = 400;

const TIMING_BEHAVIOR_LOCALS = new Set([
  "set",
  "anim",
  "animEffect",
  "animMotion",
  "animRot",
  "animScale",
  "animClr",
  "cmd",
  "audio",
  "video",
  "cMediaNode",
]);

const TIMING_SKIP_SUBTREES = new Set([
  "cBhvr",
  "stCondLst",
  "endCondLst",
  "tgtEl",
  "attrNameLst",
  "bldLst",
]);

interface TimingWalkState {
  truncated: boolean;
}

interface TimingCondition {
  indefinite: boolean;
  trigger?: SceneTimingTrigger;
  delayMs?: number;
  event?: string;
  targetNodeId?: string;
}

interface TimingMediaState {
  count: number;
  targets: string[];
}

interface TimingStats {
  motionPathCount: number;
}

interface ParsedTiming {
  summary: SceneTimingSummary;
  actions: SceneSlideAction[];
}

function collectTimingElements(
  root: XmlElement,
  predicate: (el: XmlElement) => boolean,
  state: TimingWalkState,
): XmlElement[] {
  const out: XmlElement[] = [];
  const stack: Array<{ el: XmlElement; depth: number }> = [
    { el: root, depth: 0 },
  ];
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    if (visited >= TIMING_MAX_NODES) {
      state.truncated = true;
      break;
    }
    visited++;
    if (item.depth > TIMING_MAX_DEPTH) {
      state.truncated = true;
      continue;
    }
    const el = item.el;
    if (predicate(el)) out.push(el);
    const children = el.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child && child.kind === "element") {
        stack.push({ el: child, depth: item.depth + 1 });
      }
    }
  }
  return out;
}

function directTimingBehaviors(cTn: XmlElement): XmlElement[] {
  const childTnLst = childNamed(cTn, "childTnLst");
  if (!childTnLst) return [];
  const out: XmlElement[] = [];
  for (const child of elementChildren(childTnLst)) {
    if (TIMING_BEHAVIOR_LOCALS.has(child.local)) out.push(child);
  }
  return out;
}

function timingBehaviors(cTn: XmlElement): XmlElement[] {
  const direct = directTimingBehaviors(cTn);
  if (direct.length > 0) return direct;
  const childTnLst = childNamed(cTn, "childTnLst");
  if (!childTnLst) return [];
  const out: XmlElement[] = [];
  const stack: Array<{ el: XmlElement; depth: number }> = [];
  const rootChildren = elementChildren(childTnLst);
  for (let i = rootChildren.length - 1; i >= 0; i--) {
    const child = rootChildren[i];
    if (child) stack.push({ el: child, depth: 1 });
  }
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    if (visited >= TIMING_MAX_BEHAVIOR_NODES) break;
    visited++;
    if (item.depth > 8) continue;
    const el = item.el;
    if (TIMING_BEHAVIOR_LOCALS.has(el.local)) {
      out.push(el);
      continue;
    }
    if (
      el.local === "cBhvr" ||
      el.local === "stCondLst" ||
      el.local === "endCondLst"
    ) {
      continue;
    }
    const children = elementChildren(el);
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) stack.push({ el: child, depth: item.depth + 1 });
    }
  }
  return out;
}

function isTimingEffectNode(cTn: XmlElement): boolean {
  const nodeType = attr(cTn, "nodeType")?.trim();
  if (
    nodeType === "tmRoot" ||
    nodeType === "mainSeq" ||
    nodeType === "interactiveSeq"
  ) {
    return false;
  }
  if (attr(cTn, "presetClass") !== undefined) return true;
  if (
    nodeType === "clickEffect" ||
    nodeType === "withEffect" ||
    nodeType === "afterEffect"
  ) {
    return true;
  }
  return directTimingBehaviors(cTn).length > 0;
}

function collectTimingEffects(
  root: XmlElement,
  state: TimingWalkState,
): XmlElement[] {
  const out: XmlElement[] = [];
  const stack: Array<{ el: XmlElement; depth: number }> = [
    { el: root, depth: 0 },
  ];
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    if (visited >= TIMING_MAX_NODES) {
      state.truncated = true;
      break;
    }
    visited++;
    if (item.depth > TIMING_MAX_DEPTH) {
      state.truncated = true;
      continue;
    }
    const el = item.el;
    if (el.local === "cTn" && isTimingEffectNode(el)) {
      out.push(el);
      continue;
    }
    if (TIMING_SKIP_SUBTREES.has(el.local)) continue;
    const children = el.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child && child.kind === "element") {
        stack.push({ el: child, depth: item.depth + 1 });
      }
    }
  }
  return out;
}

function findTimingSpid(el: XmlElement): string | undefined {
  const own = attr(el, "spid")?.trim();
  if (own) return own;
  const stack: Array<{ el: XmlElement; depth: number }> = [];
  const rootChildren = elementChildren(el);
  for (let i = rootChildren.length - 1; i >= 0; i--) {
    const child = rootChildren[i];
    if (child) stack.push({ el: child, depth: 1 });
  }
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    if (visited >= TIMING_MAX_BEHAVIOR_NODES) break;
    visited++;
    if (item.depth > 10) continue;
    if (item.el.local === "spTgt") {
      const spid = attr(item.el, "spid")?.trim();
      if (spid) return spid;
    }
    const children = elementChildren(item.el);
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) stack.push({ el: child, depth: item.depth + 1 });
    }
  }
  return undefined;
}

function findFirstCtn(el: XmlElement): XmlElement | undefined {
  const stack: Array<{ el: XmlElement; depth: number }> = [
    { el, depth: 0 },
  ];
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    if (visited >= 256) break;
    visited++;
    if (item.depth > 6) continue;
    if (item.el.local === "cTn") return item.el;
    const children = elementChildren(item.el);
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) stack.push({ el: child, depth: item.depth + 1 });
    }
  }
  return undefined;
}

function readTimingCondition(cTn: XmlElement): TimingCondition {
  const condition: TimingCondition = { indefinite: false };
  const stCondLst = childNamed(cTn, "stCondLst");
  for (const cond of childrenNamed(stCondLst, "cond")) {
    const evt = attr(cond, "evt")?.trim();
    if (evt && condition.event === undefined) condition.event = evt;
    const delayRaw = attr(cond, "delay")?.trim();
    if (delayRaw !== undefined) {
      if (delayRaw === "indefinite") {
        condition.indefinite = true;
      } else if (condition.delayMs === undefined) {
        const delay = Number(delayRaw);
        if (Number.isFinite(delay) && delay >= 0) condition.delayMs = delay;
      }
    }
    if (condition.targetNodeId === undefined) {
      const target = childNamed(childNamed(cond, "tgtEl"), "spTgt");
      const spid = attr(target, "spid")?.trim();
      if (spid) condition.targetNodeId = spid;
    }
  }
  return condition;
}

function triggerFromNodeType(
  nodeType: string | undefined,
): SceneTimingTrigger | undefined {
  switch (nodeType) {
    case "clickEffect":
    case "clickPar":
      return "click";
    case "withEffect":
    case "withGroup":
      return "withPrevious";
    case "afterEffect":
    case "afterGroup":
      return "afterPrevious";
    default:
      return undefined;
  }
}

function deriveTrigger(
  cTn: XmlElement,
  condition: TimingCondition,
  fallback?: SceneTimingTrigger,
): SceneTimingTrigger | undefined {
  const nodeType = attr(cTn, "nodeType")?.trim();
  const fromType = triggerFromNodeType(nodeType);
  if (fromType !== undefined) return fromType;
  if (condition.indefinite) return "click";
  if (condition.event !== undefined) {
    const event = condition.event.toLowerCase();
    if (
      event === "onclick" ||
      event === "ondblclick" ||
      event === "onnext" ||
      event === "onprev" ||
      event === "onmouseover" ||
      event === "onmouseout"
    ) {
      return "click";
    }
    if (event === "onbegin" || event === "onend") return "afterPrevious";
    return condition.event;
  }
  if (condition.delayMs !== undefined && condition.delayMs > 0) return "auto";
  return fallback;
}

function parseTimingEffect(
  cTn: XmlElement,
  fallbackTrigger: SceneTimingTrigger,
  stepEvent: string | undefined,
  ctx: SlideCtx,
  actions: SceneSlideAction[],
  media: TimingMediaState,
  stats: TimingStats,
): SceneTimingEffect {
  const behaviors = timingBehaviors(cTn);
  const behaviorLocals: string[] = [];
  let targetNodeId: string | undefined;
  let motionPath: string | undefined;
  let filter: string | undefined;
  let command: string | undefined;
  let hasMotion = false;
  let hasMedia = false;
  const actionStart = actions.length;

  for (const behavior of behaviors) {
    const local = behavior.local;
    behaviorLocals.push(local);
    const spid = findTimingSpid(behavior);
    if (targetNodeId === undefined && spid !== undefined) {
      targetNodeId = spid;
    }
    if (local === "animMotion") {
      hasMotion = true;
      const path = attr(behavior, "path")?.trim();
      if (motionPath === undefined && path) motionPath = path;
    } else if (local === "animEffect") {
      const value = attr(behavior, "filter")?.trim();
      if (filter === undefined && value) filter = value;
    } else if (local === "cmd") {
      const cmdText = attr(behavior, "cmd")?.trim();
      if (command === undefined && cmdText) command = cmdText;
      if (cmdText) {
        const action: SceneSlideAction = { action: cmdText };
        if (spid !== undefined) action.targetNodeId = spid;
        const commandType = attr(behavior, "type")?.trim();
        if (commandType) action.commandType = commandType;
        if (stepEvent !== undefined) action.event = stepEvent;
        applyPpAction(action, cmdText, undefined, ctx, "timing command");
        actions.push(action);
      }
    } else if (
      local === "audio" ||
      local === "video" ||
      local === "cMediaNode"
    ) {
      hasMedia = true;
      media.count++;
      if (spid !== undefined && !media.targets.includes(spid)) {
        media.targets.push(spid);
      }
    }
  }

  const condition = readTimingCondition(cTn);
  const trigger =
    deriveTrigger(cTn, condition, fallbackTrigger) ?? fallbackTrigger;
  const presetClassRaw = attr(cTn, "presetClass")?.trim();
  const presetClass =
    presetClassRaw !== undefined && presetClassRaw !== ""
      ? presetClassRaw
      : undefined;
  const kind =
    presetClass ??
    (hasMotion
      ? "path"
      : hasMedia
        ? "media"
        : command !== undefined
          ? "verb"
          : (behaviorLocals[0] ?? "effect"));

  const effect: SceneTimingEffect = {
    kind,
    trigger,
    behaviors: behaviorLocals,
  };
  if (targetNodeId !== undefined) effect.targetNodeId = targetNodeId;
  if (presetClass !== undefined) effect.presetClass = presetClass;
  const presetId = parseInteger(attr(cTn, "presetID"));
  if (presetId !== undefined) effect.presetId = presetId;
  const presetSubtype = parseInteger(attr(cTn, "presetSubtype"));
  if (presetSubtype !== undefined) effect.presetSubtype = presetSubtype;
  const duration = numAttr(cTn, "dur");
  if (duration !== undefined && duration >= 0) effect.durationMs = duration;
  if (condition.delayMs !== undefined) effect.delayMs = condition.delayMs;
  if (motionPath !== undefined) effect.motionPath = motionPath;
  if (filter !== undefined) effect.filter = filter;
  if (command !== undefined) effect.command = command;

  if (presetClass === "path" || hasMotion) stats.motionPathCount++;
  for (let i = actionStart; i < actions.length; i++) {
    const action = actions[i]!;
    if (action.targetNodeId === undefined && targetNodeId !== undefined) {
      action.targetNodeId = targetNodeId;
    }
    if (action.event === undefined) {
      const event = condition.event ?? stepEvent;
      if (event !== undefined) action.event = event;
    }
  }
  return effect;
}

function parseSlideTiming(ctx: SlideCtx, timingEl: XmlElement): ParsedTiming {
  const walkState: TimingWalkState = { truncated: false };
  const allCtns = collectTimingElements(
    timingEl,
    (el) => el.local === "cTn",
    walkState,
  );
  const sequences = allCtns.filter((el) => {
    const nodeType = attr(el, "nodeType")?.trim();
    return nodeType === "mainSeq" || nodeType === "interactiveSeq";
  });

  const actions: SceneSlideAction[] = [];
  const media: TimingMediaState = { count: 0, targets: [] };
  const stats: TimingStats = { motionPathCount: 0 };
  const steps: SceneTimingStep[] = [];
  const seenEffects = new Set<XmlElement>();

  for (const seqCtn of sequences) {
    const nodeType = attr(seqCtn, "nodeType")?.trim();
    const sequence = nodeType === "mainSeq" ? "main" : "interactive";
    const seqCond = readTimingCondition(seqCtn);
    const seqTrigger = deriveTrigger(seqCtn, seqCond) ?? "auto";
    const childTnLst = childNamed(seqCtn, "childTnLst");
    for (const stepEl of elementChildren(childTnLst)) {
      const wrapperCtn = findFirstCtn(stepEl);
      const wrapperCond: TimingCondition = wrapperCtn
        ? readTimingCondition(wrapperCtn)
        : { indefinite: false };
      let wrapperTrigger = wrapperCtn
        ? deriveTrigger(wrapperCtn, wrapperCond)
        : undefined;
      if (wrapperTrigger === undefined && sequence === "interactive") {
        wrapperTrigger = seqTrigger;
      }
      const effectCtns = collectTimingEffects(stepEl, walkState);
      if (effectCtns.length === 0) continue;
      const fallback =
        wrapperTrigger ??
        (sequence === "interactive" ? seqTrigger : undefined) ??
        "auto";
      const stepEvent = wrapperCond.event ?? seqCond.event;
      const effects: SceneTimingEffect[] = [];
      for (const effectCtn of effectCtns) {
        if (seenEffects.has(effectCtn)) continue;
        seenEffects.add(effectCtn);
        effects.push(
          parseTimingEffect(
            effectCtn,
            fallback,
            stepEvent,
            ctx,
            actions,
            media,
            stats,
          ),
        );
      }
      if (effects.length === 0) continue;
      const stepTrigger =
        wrapperTrigger ??
        effects[0]?.trigger ??
        (sequence === "interactive" ? seqTrigger : "auto");
      const step: SceneTimingStep = {
        trigger: stepTrigger,
        effects,
        sequence,
      };
      if (wrapperCond.delayMs !== undefined) {
        step.delayMs = wrapperCond.delayMs;
      }
      const triggerNodeId = wrapperCond.targetNodeId ?? seqCond.targetNodeId;
      if (triggerNodeId !== undefined) step.triggerNodeId = triggerNodeId;
      if (stepEvent !== undefined) step.event = stepEvent;
      steps.push(step);
    }
  }

  // Effects outside a main/interactive sequence (malformed or exotic timing
  // trees) are still captured as standalone steps.
  for (const effectCtn of collectTimingEffects(timingEl, walkState)) {
    if (seenEffects.has(effectCtn)) continue;
    seenEffects.add(effectCtn);
    const effect = parseTimingEffect(
      effectCtn,
      "auto",
      undefined,
      ctx,
      actions,
      media,
      stats,
    );
    steps.push({
      trigger: effect.trigger ?? "auto",
      effects: [effect],
      sequence: "unknown",
    });
  }

  const summary: SceneTimingSummary = {
    nodeCount: allCtns.length,
    effectCount: steps.reduce((count, step) => count + step.effects.length, 0),
    clickCount: steps.filter((step) => step.trigger === "click").length,
    motionPathCount: stats.motionPathCount,
    audioVideoCount: media.count,
    audioVideoTargets: media.targets,
    steps,
  };
  if (walkState.truncated) {
    summary.truncated = true;
    warn(ctx, "timing tree truncated (too deep or too large)");
  }
  return { summary, actions };
}

// ---------------------------------------------------------------------------
// Shape / picture / connector / table / group builders
// ---------------------------------------------------------------------------

function buildShape(
  sp: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
): SceneShapeNode {
  const nv = readNonVisual(sp, "nvSpPr", ctx);
  const own = makeSpLike(sp);
  const { layoutPh, masterPh } = resolvePhChain(nv.ph, ctx.layout, ctx.master);
  const chain: SpLike[] = [own];
  if (layoutPh) chain.push(layoutPh);
  if (masterPh) chain.push(masterPh);

  const raw = own.xfrm ?? layoutPh?.xfrm ?? masterPh?.xfrm;
  const transform = raw ? rawToSceneTransform(raw, coord) : zeroTransform();

  checkEffectLst(own.spPr, ctx);
  const geometry = resolveGeometry(chain, "rect", ctx);
  const resolvedFill = fillForChain(chain, ctx);
  const fill = resolvedFill.fill;
  const strokeResult = strokeForChain(chain, ctx);

  let text: SceneText | undefined;
  if (own.txBody) {
    let masterStyle: XmlElement | undefined = ctx.master?.otherStyle;
    if (nv.ph) {
      const type =
        nv.ph.type ?? layoutPh?.ph.type ?? masterPh?.ph.type;
      masterStyle = isTitleLike(type)
        ? ctx.master?.titleStyle
        : ctx.master?.bodyStyle;
    }
    text = buildShapeText(
      ctx,
      own.txBody,
      {
        layoutPh,
        masterPh,
        masterStyle,
        placeholderStyle: nv.ph !== undefined,
      },
      transform.width,
      transform.height,
    );
  }

  const node: SceneShapeNode = {
    id: nv.id,
    name: nv.name,
    kind: "shape",
    transform,
    opacity: 1,
    geometry: geometry.geometry,
    fill,
  };
  if (resolvedFill.image) node.imageFill = resolvedFill.image;
  if (geometry.adjustments) node.adjustments = geometry.adjustments;
  if (strokeResult.stroke) node.stroke = strokeResult.stroke;
  if (text) {
    // Text overflows its box visibly in PresentationML (PowerPoint / Google
    // Slides do not clip shape text to the txBody box), so do not set
    // clipToBox here.
    node.text = text;
  }
  applyNonVisualLinks(node, nv);
  return node;
}

function buildPicture(
  pic: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
): ScenePictureNode {
  const nv = readNonVisual(pic, "nvPicPr", ctx);
  const spPr = childNamed(pic, "spPr");
  const ownXfrm = completeXfrm(parseXfrm(childNamed(spPr, "xfrm")));
  const { layoutPh, masterPh } = resolvePhChain(nv.ph, ctx.layout, ctx.master);
  const raw = ownXfrm ?? layoutPh?.xfrm ?? masterPh?.xfrm;
  const transform = raw ? rawToSceneTransform(raw, coord) : zeroTransform();

  checkEffectLst(spPr, ctx);

  const own: SpLike = {
    spPr,
    style: childNamed(pic, "style"),
    xfrm: ownXfrm,
  };
  const chain: SpLike[] = [own];
  if (layoutPh) chain.push(layoutPh);
  if (masterPh) chain.push(masterPh);
  const geometry = resolveGeometry(chain, "rect", ctx);

  const blipFill = childNamed(pic, "blipFill");
  const blip = childNamed(blipFill, "blip");
  const relId = attrNS(blip, "embed") ?? attrNS(blip, "link");
  let part = "";
  const label = nv.name || nv.id;
  if (!blip) {
    warn(ctx, `picture "${label}" has no blip`);
  } else if (!relId) {
    warn(ctx, `picture "${label}" has no image relationship`);
  } else {
    const rel = ctx.relsById.get(relId);
    if (!rel) {
      warn(
        ctx,
        `picture "${label}" references missing relationship ${relId}`,
      );
    } else {
      const resolved = ctx.pkg.resolveTarget(
        ctx.slidePart,
        rel.target,
        rel.targetMode,
      );
      if (resolved) part = resolved;
      else {
        warn(
          ctx,
          `picture "${label}" has unresolved image target ${rel.target}`,
        );
      }
    }
  }

  const image: SceneImage = { part };
  const crop = parseCrop(childNamed(blipFill, "srcRect"));
  if (crop) image.crop = crop;
  const alpha = parseImageAlpha(blip);
  if (alpha !== undefined) image.opacity = alpha;

  const explicitFill = spPr
    ? paintFromFillChildren(spPr, ctx, undefined, true)
    : undefined;
  const strokeResult = strokeForChain(chain, ctx);

  const node: ScenePictureNode = {
    id: nv.id,
    name: nv.name,
    kind: "picture",
    transform,
    opacity: 1,
    geometry: geometry.geometry,
    image,
  };
  if (explicitFill && explicitFill.type !== "none") node.fill = explicitFill;
  if (strokeResult.stroke) node.stroke = strokeResult.stroke;
  applyNonVisualLinks(node, nv);
  return node;
}

function buildConnector(
  el: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
): SceneConnectorNode {
  const nv = readNonVisual(el, "nvCxnSpPr", ctx);
  const own = makeSpLike(el);
  const { layoutPh, masterPh } = resolvePhChain(nv.ph, ctx.layout, ctx.master);
  const chain: SpLike[] = [own];
  if (layoutPh) chain.push(layoutPh);
  if (masterPh) chain.push(masterPh);

  const raw = own.xfrm ?? layoutPh?.xfrm ?? masterPh?.xfrm;
  const transform = raw ? rawToSceneTransform(raw, coord) : zeroTransform();

  checkEffectLst(own.spPr, ctx);
  const geometry = resolveGeometry(chain, "straightConnector1", ctx);
  const strokeResult = strokeForChain(chain, ctx);
  let stroke = strokeResult.stroke;
  if (!strokeResult.specified) {
    stroke = {
      paint: { type: "solid", color: { ...BLACK } },
      width: EMU_PER_PX * ctx.ppemu,
    };
  }

  const node: SceneConnectorNode = {
    id: nv.id,
    name: nv.name,
    kind: "connector",
    transform,
    opacity: 1,
    geometry: geometry.geometry,
  };
  if (stroke) node.stroke = stroke;
  applyNonVisualLinks(node, nv);
  return node;
}

function isTrueAttr(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

const CHART_PALETTE_KEYS = [
  "accent1",
  "accent2",
  "accent3",
  "accent4",
  "accent5",
  "accent6",
  "dk2",
  "lt2",
] as const;

function chartPalette(colors: Record<string, RGBA>): RGBA[] {
  const out: RGBA[] = [];
  for (const key of CHART_PALETTE_KEYS) {
    const color = colors[key];
    if (color) out.push({ ...color });
  }
  return out;
}

// ---------------------------------------------------------------------------
// SmartArt / DrawingML diagrams
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const newline = raw.indexOf("\n");
  return newline >= 0 ? raw.slice(0, newline) : raw;
}

function relsToMap(
  rels: readonly Relationship[],
): Map<string, Relationship> {
  const map = new Map<string, Relationship>();
  for (const rel of rels) map.set(rel.id, rel);
  return map;
}

function isDiagramDrawingRel(rel: Relationship): boolean {
  return rel.type.toLowerCase().endsWith("/diagramdrawing");
}

function collectDescendants(root: XmlElement, local: string): XmlElement[] {
  const out: XmlElement[] = [];
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const el = stack.pop();
    if (!el) continue;
    if (el !== root && el.local === local) out.push(el);
    for (let i = el.children.length - 1; i >= 0; i--) {
      const child = el.children[i];
      if (child && child.kind === "element") stack.push(child);
    }
  }
  return out;
}

function findDescendant(root: XmlElement, local: string): XmlElement | undefined {
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const el = stack.pop();
    if (!el) continue;
    if (el !== root && el.local === local) return el;
    for (let i = el.children.length - 1; i >= 0; i--) {
      const child = el.children[i];
      if (child && child.kind === "element") stack.push(child);
    }
  }
  return undefined;
}

function allocDiagramId(
  state: DiagramIdState,
  preferred: string,
  fallback: string,
): string {
  const base =
    preferred !== ""
      ? preferred
      : `${fallback !== "" ? fallback : "node"}-${state.next++}`;
  let id = base;
  let suffix = 2;
  while (state.used.has(id)) {
    id = `${base}-${suffix}`;
    suffix++;
  }
  state.used.add(id);
  return id;
}

function txBodyHasText(txBody: XmlElement): boolean {
  const stack: XmlElement[] = [txBody];
  while (stack.length > 0) {
    const el = stack.pop();
    if (!el) continue;
    for (const child of el.children) {
      if (child.kind === "text") {
        if (child.text.trim() !== "") return true;
      } else if (child.local === "br") {
        return true;
      } else {
        stack.push(child);
      }
    }
  }
  return false;
}

/**
 * Returns the text transform (dsp:txXfrm) when it describes a different box
 * than the shape's own spPr/xfrm. Equal boxes keep text attached to the shape
 * so it inherits the shape transform (including rotation/flip).
 */
function differentTxXfrm(
  txRaw: RawXfrm | undefined,
  shapeRaw: RawXfrm | undefined,
): RawXfrm | undefined {
  if (!txRaw) return undefined;
  if (!shapeRaw) return txRaw;
  const same =
    Math.abs(txRaw.x - shapeRaw.x) < 0.01 &&
    Math.abs(txRaw.y - shapeRaw.y) < 0.01 &&
    Math.abs(txRaw.cx - shapeRaw.cx) < 0.01 &&
    Math.abs(txRaw.cy - shapeRaw.cy) < 0.01;
  return same ? undefined : txRaw;
}

interface DiagramTextOwner {
  id: string;
  name: string;
}

function buildDiagramTextNode(
  owner: DiagramTextOwner,
  txBody: XmlElement,
  txRaw: RawXfrm,
  ctx: SlideCtx,
  coord: CoordCtx,
  state: DiagramIdState,
): SceneShapeNode | undefined {
  if (!txBodyHasText(txBody)) return undefined;
  const transform = rawToSceneTransform(txRaw, coord);
  const text = buildShapeText(
    ctx,
    txBody,
    {},
    transform.width,
    transform.height,
  );
  const baseName = owner.name !== "" ? owner.name : owner.id;
  return {
    id: allocDiagramId(state, `${owner.id}-text`, "smartart-text"),
    name: baseName !== "" ? `${baseName} Text` : "",
    kind: "shape",
    transform,
    opacity: 1,
    geometry: "rect",
    fill: { type: "none" },
    text,
  };
}

function buildDiagramPictureShape(
  sp: XmlElement,
  spPr: XmlElement | undefined,
  blipFill: XmlElement,
  txBody: XmlElement | undefined,
  ctx: SlideCtx,
  coord: CoordCtx,
  state: DiagramIdState,
): SceneNode[] | undefined {
  const nv = readNonVisual(sp, "nvSpPr", ctx);
  const label = nv.name || nv.id || "shape";
  const raw = completeXfrm(parseXfrm(childNamed(spPr, "xfrm")));
  const transform = raw ? rawToSceneTransform(raw, coord) : zeroTransform();
  if (!raw) {
    warn(ctx, `SmartArt shape "${label}" has no complete xfrm`);
  }

  const blip = childNamed(blipFill, "blip");
  if (!blip) {
    warn(ctx, `SmartArt picture "${label}" has no blip (rendered as shape)`);
    return undefined;
  }
  const relId = attrNS(blip, "embed") ?? attrNS(blip, "link");
  if (!relId) {
    warn(
      ctx,
      `SmartArt picture "${label}" has no image relationship (rendered as shape)`,
    );
    return undefined;
  }
  const rel = ctx.relsById.get(relId);
  if (!rel) {
    warn(
      ctx,
      `SmartArt picture "${label}" references missing relationship ${relId} (rendered as shape)`,
    );
    return undefined;
  }
  const resolved = ctx.pkg.resolveTarget(
    ctx.slidePart,
    rel.target,
    rel.targetMode,
  );
  if (!resolved) {
    warn(
      ctx,
      `SmartArt picture "${label}" has unresolved image target ${rel.target} (rendered as shape)`,
    );
    return undefined;
  }

  const own: SpLike = { spPr, style: childNamed(sp, "style") };
  const geometry = resolveGeometry([own], "rect", ctx);
  const strokeResult = strokeForChain([own], ctx);

  const image: SceneImage = { part: resolved };
  const crop = parseCrop(childNamed(blipFill, "srcRect"));
  if (crop) image.crop = crop;
  const alpha = parseImageAlpha(blip);
  if (alpha !== undefined) image.opacity = alpha;

  const node: ScenePictureNode = {
    id: allocDiagramId(state, nv.id, "smartart-picture"),
    name: nv.name,
    kind: "picture",
    transform,
    opacity: 1,
    geometry: geometry.geometry,
    image,
  };
  if (strokeResult.stroke) node.stroke = strokeResult.stroke;

  const out: SceneNode[] = [node];
  const txRaw = differentTxXfrm(
    completeXfrm(parseXfrm(childNamed(sp, "txXfrm"))),
    raw,
  );
  const textRaw = txRaw ?? raw;
  if (txBody && textRaw) {
    const textNode = buildDiagramTextNode(
      node,
      txBody,
      textRaw,
      ctx,
      coord,
      state,
    );
    if (textNode) out.push(textNode);
  }
  return out;
}

function buildDiagramShape(
  sp: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
  state: DiagramIdState,
): SceneNode[] {
  const spPr = childNamed(sp, "spPr");
  const blipFill = childNamed(spPr, "blipFill");
  const txBody = childNamed(sp, "txBody");
  if (blipFill) {
    const picture = buildDiagramPictureShape(
      sp,
      spPr,
      blipFill,
      txBody,
      ctx,
      coord,
      state,
    );
    if (picture) return picture;
  }

  const shape = buildShape(sp, ctx, coord);
  shape.id = allocDiagramId(state, shape.id, "smartart-shape");
  const out: SceneNode[] = [shape];

  const ownRaw = completeXfrm(parseXfrm(childNamed(spPr, "xfrm")));
  const txRaw = differentTxXfrm(
    completeXfrm(parseXfrm(childNamed(sp, "txXfrm"))),
    ownRaw,
  );
  if (txRaw && txBody && txBodyHasText(txBody)) {
    shape.text = undefined;
    const textNode = buildDiagramTextNode(
      shape,
      txBody,
      txRaw,
      ctx,
      coord,
      state,
    );
    if (textNode) out.push(textNode);
  }
  return out;
}

function buildDiagramChildren(
  container: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
  state: DiagramIdState,
): SceneNode[] {
  const out: SceneNode[] = [];
  for (const child of container.children) {
    if (child.kind !== "element") continue;
    switch (child.local) {
      case "nvGrpSpPr":
      case "grpSpPr":
        continue;
      case "sp": {
        for (const node of buildDiagramShape(child, ctx, coord, state)) {
          out.push(node);
        }
        break;
      }
      case "grpSp": {
        out.push(buildDiagramGroup(child, ctx, coord, state));
        break;
      }
      case "pic": {
        const pic = buildPicture(child, ctx, coord);
        pic.id = allocDiagramId(state, pic.id, "smartart-picture");
        out.push(pic);
        break;
      }
      case "cxnSp": {
        const cxn = buildConnector(child, ctx, coord);
        cxn.id = allocDiagramId(state, cxn.id, "smartart-connector");
        out.push(cxn);
        break;
      }
      default:
        warn(
          ctx,
          `unsupported SmartArt drawing element "${child.local}" (skipped)`,
        );
        break;
    }
  }
  return out;
}

function buildDiagramGroup(
  el: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
  state: DiagramIdState,
): SceneGroupNode {
  const nv = readNonVisual(el, "nvGrpSpPr", ctx);
  const grpSpPr = childNamed(el, "grpSpPr");
  const raw = completeXfrm(parseXfrm(childNamed(grpSpPr, "xfrm")));
  if (!raw) {
    warn(ctx, `SmartArt group "${nv.name || nv.id}" has no complete xfrm`);
  }
  const transform = raw ? rawToSceneTransform(raw, coord) : zeroTransform();

  let childCoord: CoordCtx;
  if (raw) {
    const ratioX = raw.chExtCx !== 0 ? raw.cx / raw.chExtCx : 1;
    const ratioY = raw.chExtCy !== 0 ? raw.cy / raw.chExtCy : 1;
    const unitX = ratioX * coord.unitX;
    const unitY = ratioY * coord.unitY;
    childCoord = {
      unitX,
      unitY,
      offsetX: -raw.chOffX * unitX,
      offsetY: -raw.chOffY * unitY,
    };
  } else {
    childCoord = coord;
  }

  return {
    id: allocDiagramId(state, nv.id, "smartart-group"),
    name: nv.name,
    kind: "group",
    transform,
    opacity: 1,
    children: buildDiagramChildren(el, ctx, childCoord, state),
  };
}

function buildSmartArtFrame(
  el: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
  relIds: XmlElement | undefined,
): SceneGroupNode | undefined {
  const nv = readNonVisual(el, "nvGraphicFramePr", ctx);
  const label = nv.name || nv.id || "SmartArt";
  if (!relIds) {
    warn(
      ctx,
      `SmartArt graphicFrame "${label}" is missing dgm:relIds (skipped)`,
    );
    return undefined;
  }
  const info = ctx.diagrams.get(relIds);
  if (!info) {
    warn(
      ctx,
      `SmartArt graphicFrame "${label}" drawing was not resolved (skipped)`,
    );
    return undefined;
  }
  if (!info.ok) {
    warn(ctx, `SmartArt "${label}": ${info.error} (skipped)`);
    return undefined;
  }
  const spTree = childNamed(info.root, "spTree");
  if (!spTree) {
    warn(ctx, `SmartArt "${label}": drawing has no spTree (skipped)`);
    return undefined;
  }

  const raw = completeXfrm(parseXfrm(childNamed(el, "xfrm")));
  if (!raw) {
    warn(ctx, `SmartArt "${label}": graphicFrame has no complete xfrm`);
  }
  const transform = raw ? rawToSceneTransform(raw, coord) : zeroTransform();

  const diagCtx: SlideCtx = {
    ...ctx,
    slidePart: info.drawingPart,
    relsById: info.relsById,
    layout: undefined,
    master: undefined,
  };
  // Drawing shapes use the graphicFrame's local coordinate space (origin at
  // the frame's top-left, in EMU at the same scale as the slide).
  const childCoord: CoordCtx = {
    unitX: coord.unitX,
    unitY: coord.unitY,
    offsetX: 0,
    offsetY: 0,
  };
  const state: DiagramIdState = { used: new Set<string>(), next: 1 };
  const id = allocDiagramId(state, nv.id, "smartart-frame");
  const children = buildDiagramChildren(spTree, diagCtx, childCoord, state);

  return {
    id,
    name: nv.name,
    kind: "group",
    transform,
    opacity: 1,
    children,
  };
}

async function buildChartFrame(
  el: XmlElement,
  nv: NonVisual,
  chartRef: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
): Promise<SceneChartNode | undefined> {
  const raw = completeXfrm(parseXfrm(childNamed(el, "xfrm")));
  const transform = raw ? rawToSceneTransform(raw, coord) : zeroTransform();
  const label = nv.name || nv.id || "chart";

  const relId = attrNS(chartRef, "id");
  if (!relId) {
    warn(ctx, `chart "${label}" has no relationship id (skipped)`);
    return undefined;
  }
  const rel = ctx.relsById.get(relId);
  if (!rel) {
    warn(
      ctx,
      `chart "${label}" references missing relationship ${relId} (skipped)`,
    );
    return undefined;
  }
  const part = ctx.pkg.resolveTarget(
    ctx.slidePart,
    rel.target,
    rel.targetMode,
  );
  if (!part) {
    warn(
      ctx,
      `chart "${label}" has unresolved target ${rel.target} (skipped)`,
    );
    return undefined;
  }
  if (!ctx.pkg.hasPart(part)) {
    warn(ctx, `chart "${label}" part not found (${part}) (skipped)`);
    return undefined;
  }

  let root: XmlElement;
  try {
    root = await ctx.loadXml(part);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(ctx, `chart "${label}" could not be parsed (${part}): ${detail}`);
    return undefined;
  }

  const chart = parseChartXml(
    root,
    {
      colorCtx: ctx.colorCtx,
      palette: chartPalette(ctx.theme.colors),
      warn: (message) => warn(ctx, `chart "${label}": ${message}`),
    },
    part,
  );
  if (!chart) return undefined;

  return {
    id: nv.id,
    name: nv.name,
    kind: "chart",
    transform,
    opacity: 1,
    chart,
  };
}

async function buildGraphicFrame(
  el: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
): Promise<SceneNode | undefined> {
  const nv = readNonVisual(el, "nvGraphicFramePr", ctx);
  const graphic = childNamed(el, "graphic");
  const graphicData = childNamed(graphic, "graphicData");
  const uri = attr(graphicData, "uri");
  const tbl = childNamed(graphicData, "tbl");
  if (!tbl) {
    const chartRef = childNamed(graphicData, "chart");
    const isChartUri =
      uri === undefined ||
      uri === CHART_GRAPHIC_URI ||
      uri.endsWith("/chart");
    if (chartRef && isChartUri) {
      return await buildChartFrame(el, nv, chartRef, ctx, coord);
    }
    const relIds = childNamed(graphicData, "relIds");
    if (relIds || uri === DIAGRAM_URI) {
      return buildSmartArtFrame(el, ctx, coord, relIds);
    }
    warn(ctx, `unsupported graphicFrame ${uri ?? "unknown"}`);
    return undefined;
  }

  const raw = completeXfrm(parseXfrm(childNamed(el, "xfrm")));

  const tblGrid = childNamed(tbl, "tblGrid");
  const gridColEls = childrenNamed(tblGrid, "gridCol");
  const rowEls = childrenNamed(tbl, "tr");

  let colWeights = gridColEls.map((g) =>
    Math.max(0, numAttr(g, "w") ?? 0),
  );
  const rowWeights = rowEls.map((tr) => Math.max(0, numAttr(tr, "h") ?? 0));

  if (colWeights.length === 0) {
    let maxCols = 0;
    for (const tr of rowEls) {
      const n = childrenNamed(tr, "tc").length;
      if (n > maxCols) maxCols = n;
    }
    colWeights = new Array<number>(maxCols).fill(0);
  }

  const colCount = colWeights.length;
  const rowCount = rowEls.length;
  const sumCols = colWeights.reduce((a, b) => a + b, 0);
  const sumRows = rowWeights.reduce((a, b) => a + b, 0);

  const targetW = sumCols > 0 ? sumCols : raw && raw.cx > 0 ? raw.cx : 0;
  const targetH = sumRows > 0 ? sumRows : raw && raw.cy > 0 ? raw.cy : 0;

  // PowerPoint / Google Slides lay tables out from the table grid (gridCol
  // widths and tr heights), not from the graphicFrame xfrm extent. The xfrm
  // supplies the anchor position and rotation; its cx/cy is frequently stale
  // or nominal (e.g. MAHC slide 27: xfrm 3000000×3000000 EMU vs grid
  // 8052000×2864000 EMU). Scale grid tracks by the coordinate unit only.
  const transform: SceneTransform = raw
    ? {
        ...rawToSceneTransform(raw, coord),
        width: targetW * coord.unitX,
        height: targetH * coord.unitY,
      }
    : {
        x: coord.offsetX,
        y: coord.offsetY,
        width: targetW * coord.unitX,
        height: targetH * coord.unitY,
        rotation: 0,
        flipH: false,
        flipV: false,
      };

  const totalWidthPx = targetW * coord.unitX;
  const totalHeightPx = targetH * coord.unitY;

  const colWidthsPx: number[] = [];
  if (colCount > 0) {
    if (sumCols > 0) {
      for (const w of colWeights) {
        colWidthsPx.push(w * coord.unitX);
      }
    } else {
      const each = totalWidthPx / colCount;
      for (let i = 0; i < colCount; i++) colWidthsPx.push(each);
    }
  }
  const rowHeightsPx: number[] = [];
  if (rowCount > 0) {
    if (sumRows > 0) {
      for (const h of rowWeights) {
        rowHeightsPx.push(h * coord.unitY);
      }
    } else {
      const each = totalHeightPx / rowCount;
      for (let i = 0; i < rowCount; i++) rowHeightsPx.push(each);
    }
  }

  const colX = new Array<number>(colCount + 1).fill(0);
  for (let i = 0; i < colCount; i++) {
    colX[i + 1] = (colX[i] ?? 0) + (colWidthsPx[i] ?? 0);
  }

  /** Build every cell (fills, borders, text layout) for the given row heights. */
  const buildCells = (heights: readonly number[]): SceneTableCell[] => {
    const rowY = new Array<number>(rowCount + 1).fill(0);
    for (let i = 0; i < rowCount; i++) {
      rowY[i + 1] = (rowY[i] ?? 0) + (heights[i] ?? 0);
    }
    const out: SceneTableCell[] = [];
    for (let r = 0; r < rowCount; r++) {
      const tr = rowEls[r]!;
      const tcs = childrenNamed(tr, "tc");
      let hasHMerge = false;
      for (const tc of tcs) {
        if (isTrueAttr(attr(tc, "hMerge"))) {
          hasHMerge = true;
          break;
        }
      }
      let cursor = 0;
      for (let i = 0; i < tcs.length; i++) {
        const tc = tcs[i]!;
        const hMerge = isTrueAttr(attr(tc, "hMerge"));
        const vMerge = isTrueAttr(attr(tc, "vMerge"));
        const gridSpan = Math.max(1, parseInteger(attr(tc, "gridSpan")) ?? 1);
        const rowSpan = Math.max(1, parseInteger(attr(tc, "rowSpan")) ?? 1);

        let col: number;
        if (hasHMerge) {
          col = i;
        } else {
          col = cursor;
          cursor += vMerge ? 1 : gridSpan;
        }
        if (hMerge || vMerge) continue;
        if (col >= colCount) continue;

        const colSpan = Math.min(gridSpan, colCount - col);
        const actualRowSpan = Math.min(rowSpan, rowCount - r);
        const x0 = colX[col] ?? 0;
        const y0 = rowY[r] ?? 0;
        const x1 = colX[col + colSpan] ?? x0;
        const y1 = rowY[r + actualRowSpan] ?? y0;
        const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };

        const tcPr = childNamed(tc, "tcPr");
        let fill: Paint = { type: "none" };
        if (tcPr) {
          const parsedFill = paintFromFillChildren(tcPr, ctx, undefined, true);
          if (parsedFill) fill = parsedFill;
        }

        const borderMap: Array<
          ["left" | "right" | "top" | "bottom", string]
        > = [
          ["left", "lnL"],
          ["right", "lnR"],
          ["top", "lnT"],
          ["bottom", "lnB"],
        ];
        const borders: NonNullable<SceneTableCell["borders"]> = {};
        let hasBorder = false;
        if (tcPr) {
          for (const [key, local] of borderMap) {
            const ln = childNamed(tcPr, local);
            if (!ln) continue;
            const parsed = parseLineStyle(ln, ctx);
            if (parsed) {
              borders[key] = parsed;
              hasBorder = true;
            }
          }
        }

        const txBody = childNamed(tc, "txBody");
        let text: SceneText | undefined;
        if (txBody) text = buildCellText(ctx, txBody, tcPr, rect);

        const cell: SceneTableCell = {
          row: r,
          col,
          rowSpan: actualRowSpan,
          colSpan,
          rect,
          fill,
        };
        if (hasBorder) cell.borders = borders;
        if (text) cell.text = text;
        out.push(cell);
      }
    }
    return out;
  };

  let cells = buildCells(rowHeightsPx);

  // A table row's declared h is a minimum: PowerPoint grows rows when the
  // cell's text (wrapped at the column width, plus cell margins) needs more
  // vertical space than the declared grid height. Without this, text-heavy
  // tables (e.g. MAHC slides 27–29) end up shorter than the reference.
  if (ctx.measurer) {
    let grew = false;
    const ordered = [...cells].sort(
      (a, b) => a.rowSpan - b.rowSpan || a.row - b.row,
    );
    for (const cell of ordered) {
      const layout = cell.text?.layout;
      if (!cell.text || !layout) continue;
      const needed =
        cell.text.insets.top + layout.totalHeight + cell.text.insets.bottom;
      let spanTotal = 0;
      for (let r = cell.row; r < cell.row + cell.rowSpan && r < rowCount; r++) {
        spanTotal += rowHeightsPx[r] ?? 0;
      }
      const deficit = needed - spanTotal;
      if (deficit > 0.01) {
        const share = deficit / cell.rowSpan;
        for (let r = cell.row; r < cell.row + cell.rowSpan && r < rowCount; r++) {
          rowHeightsPx[r] = (rowHeightsPx[r] ?? 0) + share;
        }
        grew = true;
      }
    }
    if (grew) {
      cells = buildCells(rowHeightsPx);
      const grownHeight = rowHeightsPx.reduce((a, b) => a + b, 0);
      transform.height = grownHeight;
    }
  }

  const table: SceneTable = {
    rows: rowCount,
    cols: colCount,
    columnWidths: colWidthsPx,
    rowHeights: rowHeightsPx,
    cells,
  };

  const node: SceneTableNode = {
    id: nv.id,
    name: nv.name,
    kind: "table",
    transform,
    opacity: 1,
    table,
  };
  applyNonVisualLinks(node, nv);
  return node;
}

async function buildGroup(
  el: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
): Promise<SceneGroupNode> {
  const nv = readNonVisual(el, "nvGrpSpPr", ctx);
  const grpSpPr = childNamed(el, "grpSpPr");
  const raw = completeXfrm(parseXfrm(childNamed(grpSpPr, "xfrm")));
  const transform = raw ? rawToSceneTransform(raw, coord) : zeroTransform();

  let childCoord: CoordCtx;
  if (raw) {
    const ratioX = raw.chExtCx !== 0 ? raw.cx / raw.chExtCx : 1;
    const ratioY = raw.chExtCy !== 0 ? raw.cy / raw.chExtCy : 1;
    const unitX = ratioX * coord.unitX;
    const unitY = ratioY * coord.unitY;
    childCoord = {
      unitX,
      unitY,
      offsetX: -raw.chOffX * unitX,
      offsetY: -raw.chOffY * unitY,
    };
  } else {
    childCoord = coord;
  }

  const children: SceneNode[] = [];
  for (const child of el.children) {
    if (child.kind !== "element") continue;
    if (child.local === "nvGrpSpPr" || child.local === "grpSpPr") continue;
    const node = await buildChild(child, ctx, childCoord);
    if (node) children.push(node);
  }

  const node: SceneGroupNode = {
    id: nv.id,
    name: nv.name,
    kind: "group",
    transform,
    opacity: 1,
    children,
  };
  applyNonVisualLinks(node, nv);
  return node;
}

async function buildChild(
  el: XmlElement,
  ctx: SlideCtx,
  coord: CoordCtx,
): Promise<SceneNode | undefined> {
  switch (el.local) {
    case "sp":
      return buildShape(el, ctx, coord);
    case "pic":
      return buildPicture(el, ctx, coord);
    case "cxnSp":
      return buildConnector(el, ctx, coord);
    case "graphicFrame":
      return await buildGraphicFrame(el, ctx, coord);
    case "grpSp":
      return await buildGroup(el, ctx, coord);
    default:
      return undefined;
  }
}

const NV_CONTAINER_BY_LOCAL: Record<string, string> = {
  sp: "nvSpPr",
  pic: "nvPicPr",
  cxnSp: "nvCxnSpPr",
  graphicFrame: "nvGraphicFramePr",
  grpSp: "nvGrpSpPr",
};

/**
 * Non-placeholder shapes on a master/layout are real artwork (logos, rules,
 * background panels) that PowerPoint renders beneath the slide's own shapes.
 * Placeholder definitions on those parts are style templates, not shapes.
 */
async function buildPartArtwork(
  part: PartData,
  ctx: SlideCtx,
): Promise<SceneNode[]> {
  const spTree = childNamed(childNamed(part.root, "cSld"), "spTree");
  if (!spTree) return [];
  const partCtx: SlideCtx = {
    ...ctx,
    slidePart: part.part,
    relsById: part.relsById,
  };
  const coord: CoordCtx = {
    unitX: ctx.ppemu,
    unitY: ctx.ppemu,
    offsetX: 0,
    offsetY: 0,
  };
  const nodes: SceneNode[] = [];
  for (const child of spTree.children) {
    if (child.kind !== "element") continue;
    if (child.local === "nvGrpSpPr" || child.local === "grpSpPr") continue;
    const nvContainer = NV_CONTAINER_BY_LOCAL[child.local];
    if (nvContainer) {
      const nv = childNamed(child, nvContainer);
      const ph = childNamed(childNamed(nv, "nvPr"), "ph");
      if (ph) continue;
    }
    const node = await buildChild(child, partCtx, coord);
    if (node) nodes.push(node);
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// SceneBuilder
// ---------------------------------------------------------------------------

export class SceneBuilder {
  private readonly presentation: Presentation;
  private readonly pkg: OpcPackage;
  private readonly scale: number;
  private readonly ppemu: number;
  private readonly measurer: TextMeasurer | undefined;
  private readonly slideIndexByPart: Map<string, number>;

  private readonly slideCache = new Map<number, Promise<SlideScene>>();
  private readonly xmlCache = new Map<string, Promise<XmlElement>>();
  private readonly themeCache = new Map<string, Promise<ThemeData>>();
  private readonly layoutCache = new Map<string, Promise<LayoutData>>();
  private readonly masterCache = new Map<string, Promise<MasterData>>();
  private readonly diagramDrawingCache = new Map<
    XmlElement,
    DiagramDrawingInfo
  >();
  private presInfoPromise: Promise<PresentationInfo> | undefined;

  constructor(presentation: Presentation, options: SceneBuildOptions = {}) {
    this.presentation = presentation;
    this.pkg = presentation.pkg;
    const scale = options.scale ?? 1;
    this.scale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    this.ppemu = this.scale / EMU_PER_PX;
    this.measurer = options.measurer;
    this.slideIndexByPart = new Map();
    for (const [i, name] of presentation.slidePartNames.entries()) {
      this.slideIndexByPart.set(name.toLowerCase(), i + 1);
    }
  }

  /** Builds slide `index` (1-based). Results are cached per index. */
  buildSlide(index: number): Promise<SlideScene> {
    if (
      !Number.isInteger(index) ||
      index < 1 ||
      index > this.presentation.slideCount
    ) {
      return Promise.reject(
        new RangeError(
          `Slide index ${index} out of range 1..${this.presentation.slideCount}`,
        ),
      );
    }
    let cached = this.slideCache.get(index);
    if (!cached) {
      cached = this.buildSlideInternal(index);
      this.slideCache.set(index, cached);
    }
    return cached;
  }

  /**
   * Drops the cached scene promise for slide `index` (1-based) and the cached
   * parsed XML root for its slide part, so the next `buildSlide(index)`
   * re-reads the part text from the package and rebuilds from scratch.
   */
  invalidateSlide(index: number): void {
    this.slideCache.delete(index);
    const part = this.presentation.slidePartNames[index - 1];
    if (part !== undefined) this.xmlCache.delete(part);
  }

  /** Builds all slides in order (1..slideCount). */
  async buildAll(): Promise<SlideScene[]> {
    const out: SlideScene[] = [];
    const count = this.presentation.slideCount;
    for (let i = 1; i <= count; i++) {
      out.push(await this.buildSlide(i));
    }
    return out;
  }

  private loadXml(part: string): Promise<XmlElement> {
    let p = this.xmlCache.get(part);
    if (!p) {
      p = this.pkg.text(part).then((text) => parseXml(text));
      this.xmlCache.set(part, p);
    }
    return p;
  }

  /**
   * Resolves the pre-rendered DrawingML diagram drawing part for every
   * SmartArt graphicFrame in `root` (slide, layout or master artwork) before
   * the synchronous scene build runs. Failures are captured on the cache entry
   * and surfaced as warnings when the frame is built.
   */
  private async preloadDiagrams(
    root: XmlElement,
    part: string,
    relsById: Map<string, Relationship>,
  ): Promise<void> {
    const assignedSourceDrawingRels = new Set<string>();
    for (const frame of collectDescendants(root, "graphicFrame")) {
      const graphicData = childNamed(
        childNamed(frame, "graphic"),
        "graphicData",
      );
      const relIds = childNamed(graphicData, "relIds");
      if (!relIds || this.diagramDrawingCache.has(relIds)) continue;
      this.diagramDrawingCache.set(
        relIds,
        await this.resolveDiagramDrawing(
          relIds,
          part,
          relsById,
          assignedSourceDrawingRels,
        ),
      );
    }
  }

  private async resolveDiagramDrawing(
    relIds: XmlElement,
    sourcePart: string,
    relsById: Map<string, Relationship>,
    assignedSourceDrawingRels: Set<string>,
  ): Promise<DiagramDrawingInfo> {
    const dmId = attrNS(relIds, "dm");
    if (!dmId) {
      return {
        ok: false,
        error: "dgm:relIds is missing the r:dm relationship id",
      };
    }
    const dmRel = relsById.get(dmId);
    if (!dmRel) {
      return {
        ok: false,
        error: `diagram data relationship "${dmId}" not found`,
      };
    }
    const dataPart = this.pkg.resolveTarget(
      sourcePart,
      dmRel.target,
      dmRel.targetMode,
    );
    if (!dataPart || !this.pkg.hasPart(dataPart)) {
      return {
        ok: false,
        error: `diagram data part not found ("${dmRel.target}")`,
      };
    }

    let dataRels: Map<string, Relationship>;
    try {
      dataRels = relsToMap(await this.pkg.rels(dataPart));
    } catch (err) {
      return {
        ok: false,
        error: `diagram data relationships of "${dataPart}" could not be read: ${errorMessage(err)}`,
      };
    }

    let drawingRel: Relationship | undefined;
    let drawingSource = sourcePart;

    // Newer packages put the diagramDrawing relationship on the data part.
    for (const rel of dataRels.values()) {
      if (!isDiagramDrawingRel(rel)) continue;
      drawingRel = rel;
      drawingSource = dataPart;
      break;
    }

    if (!drawingRel) {
      // Older packages keep it on the slide/layout/master and reference it
      // through dsp:dataModelExt/@relId in the data part's extension list.
      let dataRoot: XmlElement;
      try {
        dataRoot = await this.loadXml(dataPart);
      } catch (err) {
        return {
          ok: false,
          error: `diagram data part "${dataPart}" could not be parsed: ${errorMessage(err)}`,
        };
      }
      const modelExt = findDescendant(dataRoot, "dataModelExt");
      const extRelId = attr(modelExt, "relId");
      if (extRelId !== undefined && extRelId !== "") {
        const fromData = dataRels.get(extRelId);
        if (fromData) {
          drawingRel = fromData;
          drawingSource = dataPart;
        } else {
          const fromSource = relsById.get(extRelId);
          if (fromSource) {
            drawingRel = fromSource;
            drawingSource = sourcePart;
          }
        }
      }
      if (!drawingRel) {
        for (const rel of relsById.values()) {
          if (!isDiagramDrawingRel(rel)) continue;
          const key = `${sourcePart}\u0000${rel.id}`;
          if (assignedSourceDrawingRels.has(key)) continue;
          assignedSourceDrawingRels.add(key);
          drawingRel = rel;
          drawingSource = sourcePart;
          break;
        }
      }
    }

    if (!drawingRel) {
      return {
        ok: false,
        error: `diagram drawing relationship not found for "${dataPart}"`,
      };
    }
    const drawingPart = this.pkg.resolveTarget(
      drawingSource,
      drawingRel.target,
      drawingRel.targetMode,
    );
    if (!drawingPart || !this.pkg.hasPart(drawingPart)) {
      return {
        ok: false,
        error: `diagram drawing part not found ("${drawingRel.target}")`,
      };
    }

    let drawingRoot: XmlElement;
    try {
      drawingRoot = await this.loadXml(drawingPart);
    } catch (err) {
      return {
        ok: false,
        error: `diagram drawing part "${drawingPart}" could not be parsed: ${errorMessage(err)}`,
      };
    }

    let drawingRels: Map<string, Relationship>;
    try {
      drawingRels = relsToMap(await this.pkg.rels(drawingPart));
    } catch {
      drawingRels = new Map();
    }

    return {
      ok: true,
      drawingPart,
      root: drawingRoot,
      relsById: drawingRels,
    };
  }

  private loadTheme(part: string): Promise<ThemeData> {
    let p = this.themeCache.get(part);
    if (!p) {
      p = this.loadXml(part).then(parseTheme);
      this.themeCache.set(part, p);
    }
    return p;
  }

  private loadLayout(part: string): Promise<LayoutData> {
    let p = this.layoutCache.get(part);
    if (!p) {
      p = (async (): Promise<LayoutData> => {
        const root = await this.loadXml(part);
        const base = parsePartData(part, root);
        const rels = await this.pkg.rels(part);
        const relsById = new Map<string, Relationship>();
        for (const rel of rels) relsById.set(rel.id, rel);
        base.relsById = relsById;
        await this.preloadDiagrams(root, part, relsById);
        const masterRel = rels.find((r) => r.type.endsWith("/slideMaster"));
        let masterPart: string | undefined;
        if (masterRel) {
          const resolved = this.pkg.resolveTarget(
            part,
            masterRel.target,
            masterRel.targetMode,
          );
          if (resolved) masterPart = resolved;
        }
        return masterPart ? { ...base, masterPart } : base;
      })();
      this.layoutCache.set(part, p);
    }
    return p;
  }

  private loadMaster(part: string): Promise<MasterData> {
    let p = this.masterCache.get(part);
    if (!p) {
      p = (async (): Promise<MasterData> => {
        const root = await this.loadXml(part);
        const base = parsePartData(part, root);
        const rels = await this.pkg.rels(part);
        const relsById = new Map<string, Relationship>();
        for (const rel of rels) relsById.set(rel.id, rel);
        base.relsById = relsById;
        await this.preloadDiagrams(root, part, relsById);
        const clrMap: Record<string, string> = { ...DEFAULT_CLR_MAP };
        const clrMapEl = childNamed(root, "clrMap");
        if (clrMapEl) {
          for (const [key, value] of Object.entries(clrMapEl.attrs)) {
            if (value !== "") clrMap[key] = value;
          }
        }
        const txStyles = childNamed(root, "txStyles");
        const themeRel = rels.find((r) => r.type.endsWith("/theme"));
        let themePart: string | undefined;
        if (themeRel) {
          const resolved = this.pkg.resolveTarget(
            part,
            themeRel.target,
            themeRel.targetMode,
          );
          if (resolved) themePart = resolved;
        }
        const master: MasterData = {
          ...base,
          clrMap,
          titleStyle: childNamed(txStyles, "titleStyle"),
          bodyStyle: childNamed(txStyles, "bodyStyle"),
          otherStyle: childNamed(txStyles, "otherStyle"),
        };
        if (themePart) master.themePart = themePart;
        return master;
      })();
      this.masterCache.set(part, p);
    }
    return p;
  }

  private loadPresentationInfo(): Promise<PresentationInfo> {
    if (!this.presInfoPromise) {
      this.presInfoPromise = (async (): Promise<PresentationInfo> => {
        const presPart = this.presentation.presentationPart;
        const root = await this.loadXml(presPart);
        const rels = await this.pkg.rels(presPart);
        const themeRel = rels.find((r) => r.type.endsWith("/theme"));
        let themePart: string | undefined;
        if (themeRel) {
          const resolved = this.pkg.resolveTarget(
            presPart,
            themeRel.target,
            themeRel.targetMode,
          );
          if (resolved) themePart = resolved;
        }
        const info: PresentationInfo = {
          defaultTextStyle: childNamed(root, "defaultTextStyle"),
        };
        if (themePart) info.themePart = themePart;
        return info;
      })();
    }
    return this.presInfoPromise;
  }

  private async buildSlideInternal(index: number): Promise<SlideScene> {
    const part = this.presentation.slidePartNames[index - 1];
    if (!part) {
      throw new RangeError(`Slide index ${index} out of range`);
    }

    const warnings: string[] = [];
    const warningSet = new Set<string>();
    const localWarn = (message: string): void => {
      const full = `slide ${index}: ${message}`;
      if (warningSet.has(full)) return;
      warningSet.add(full);
      warnings.push(full);
    };

    const root = await this.loadXml(part);
    const rels = await this.pkg.rels(part);
    const relsById = new Map<string, Relationship>();
    for (const rel of rels) relsById.set(rel.id, rel);
    await this.preloadDiagrams(root, part, relsById);

    // Slide -> layout.
    const layoutRel = rels.find((r) => r.type.endsWith("/slideLayout"));
    let layout: LayoutData | undefined;
    if (layoutRel) {
      const target = this.pkg.resolveTarget(
        part,
        layoutRel.target,
        layoutRel.targetMode,
      );
      if (target && this.pkg.hasPart(target)) {
        layout = await this.loadLayout(target);
      } else {
        localWarn(`slide layout part not found (${layoutRel.target})`);
      }
    } else {
      localWarn("missing slideLayout relationship");
    }

    // Layout -> master.
    let master: MasterData | undefined;
    if (layout) {
      if (layout.masterPart) {
        if (this.pkg.hasPart(layout.masterPart)) {
          master = await this.loadMaster(layout.masterPart);
        } else {
          localWarn(`slide master part not found (${layout.masterPart})`);
        }
      } else {
        localWarn("missing slideMaster relationship");
      }
    }

    // Master -> theme, presentation fallback.
    const presInfo = await this.loadPresentationInfo();
    const themePart = master?.themePart ?? presInfo.themePart;
    let theme: ThemeData = DEFAULT_THEME;
    if (themePart) {
      if (this.pkg.hasPart(themePart)) {
        theme = await this.loadTheme(themePart);
      } else {
        localWarn(`theme part not found (${themePart}); using default theme`);
      }
    } else {
      localWarn("missing theme relationship; using default theme");
    }

    // Effective color map: master clrMap, then layout override, then slide.
    const clrMap: Record<string, string> = { ...DEFAULT_CLR_MAP };
    if (master) {
      for (const [key, value] of Object.entries(master.clrMap)) {
        clrMap[key] = value;
      }
    }
    if (layout) applyClrMapOverride(clrMap, layout.root);
    applyClrMapOverride(clrMap, root);

    const ctx: SlideCtx = {
      index,
      slidePart: part,
      relsById,
      diagrams: this.diagramDrawingCache,
      theme,
      colorCtx: { colors: theme.colors, clrMap },
      master,
      layout,
      defaultTextStyle: presInfo.defaultTextStyle,
      measurer: this.measurer,
      scale: this.scale,
      ppemu: this.ppemu,
      pkg: this.pkg,
      slideIndexByPart: this.slideIndexByPart,
      slideCount: this.presentation.slideCount,
      loadXml: (part) => this.loadXml(part),
      warnings,
      warningSet,
    };

    const transitionMatch = findSlideTransition(root);
    const transition = transitionMatch
      ? parseTransition(transitionMatch.el, transitionMatch.namespaces)
      : undefined;

    let timing: SceneTimingSummary | undefined;
    let timeline: SlideTimeline | undefined;
    let actions: SceneSlideAction[] = [];
    const timingEl = childNamed(root, "timing");
    if (timingEl) {
      warn(ctx, "timing/animation present (not rendered)");
      const parsed = parseSlideTiming(ctx, timingEl);
      timing = parsed.summary;
      actions = parsed.actions;
      timeline = parseSlideTimeline(timingEl, { slideIndex: index });
    }

    const background = resolveBackground(root, ctx);

    const nodes: SceneNode[] = [];
    // Master and layout artwork (non-placeholder shapes) sits beneath the
    // slide's own shapes, in master → layout → slide paint order.
    if (master) nodes.push(...(await buildPartArtwork(master, ctx)));
    if (layout) nodes.push(...(await buildPartArtwork(layout, ctx)));
    const spTree = childNamed(childNamed(root, "cSld"), "spTree");
    if (spTree) {
      const coord: CoordCtx = {
        unitX: this.ppemu,
        unitY: this.ppemu,
        offsetX: 0,
        offsetY: 0,
      };
      for (const child of spTree.children) {
        if (child.kind !== "element") continue;
        if (child.local === "nvGrpSpPr" || child.local === "grpSpPr") continue;
        const node = await buildChild(child, ctx, coord);
        if (node) nodes.push(node);
      }
    }

    const scene: SlideScene = {
      index,
      width: this.presentation.slideSize.cx * this.ppemu,
      height: this.presentation.slideSize.cy * this.ppemu,
      pixelsPerEmu: this.ppemu,
      background,
      nodes,
      warnings,
    };
    if (transition) scene.transition = transition;
    if (timing) scene.timing = timing;
    if (timeline) scene.timeline = timeline;
    if (actions.length > 0) scene.actions = actions;
    const mediaCues = await extractMediaFromSlideParts(
      root,
      part,
      relsById,
      this.pkg,
      localWarn,
    );
    if (mediaCues.length > 0) scene.media = mediaCues;
    return scene;
  }
}

export function buildSlideScene(
  presentation: Presentation,
  index: number,
  options?: SceneBuildOptions,
): Promise<SlideScene> {
  return new SceneBuilder(presentation, options).buildSlide(index);
}
