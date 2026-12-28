/**
 * Scene graph contract for the 28-neoxml spike.
 *
 * The scene graph is the boundary between the document model (OOXML
 * inheritance/resolution, layout) and renderer backends. All geometry in a
 * SlideScene is in pixels at the requested scale (default: 96 dpi, i.e. 1 px =
 * 9525 EMU). Nothing in here refers to XML.
 */

import type { SlideTimeline } from "../animation/types.ts";
import type { SlideMediaCue } from "../media/media.ts";

export interface RGBA {
  /** 0..255 */
  r: number;
  /** 0..255 */
  g: number;
  /** 0..255 */
  b: number;
  /** 0..1 */
  a: number;
}

export interface GradientStop {
  /** 0..1 along the gradient */
  position: number;
  color: RGBA;
}

export type Paint =
  | { type: "none" }
  | { type: "solid"; color: RGBA }
  | { type: "linearGradient"; angle: number; stops: readonly GradientStop[] }
  | {
      type: "radialGradient";
      /** Focus center as a fraction of the box width/height (0..1). */
      cx: number;
      cy: number;
      /**
       * Radius as a fraction of half the box diagonal (1 = through the
       * farthest box corner from the center).
       */
      radius: number;
      stops: readonly GradientStop[];
    };

/** OOXML line-end decoration preset (a:headEnd / a:tailEnd type). */
export type LineEndType = "triangle" | "stealth" | "diamond" | "oval" | "arrow";

/** Relative arrowhead size preset (sm | med | lg); default med. */
export type LineEndSize = "sm" | "med" | "lg";

export interface LineEndStyle {
  type: LineEndType;
  /** Arrowhead width relative to line width; omitted means "med". */
  width?: LineEndSize;
  /** Arrowhead length relative to line width; omitted means "med". */
  length?: LineEndSize;
}

export interface StrokeStyle {
  paint: Paint;
  /** px */
  width: number;
  /** dash pattern in px */
  dash?: readonly number[];
  cap?: "butt" | "round" | "square";
  join?: "miter" | "round" | "bevel";
  /** Decoration at the start point of an open line/connector. */
  headEnd?: LineEndStyle;
  /** Decoration at the end point of an open line/connector. */
  tailEnd?: LineEndStyle;
}

export type TextAlign = "left" | "center" | "right" | "justify";
export type TextAnchor = "top" | "middle" | "bottom" | "distributed";

export interface FontSpec {
  /** px */
  fontSize: number;
  /** CSS font-family (single family or fallback list) */
  fontFamily: string;
  bold: boolean;
  italic: boolean;
}

export interface TextMeasurer {
  /** Advance width of `text` in px, using the given font. */
  measure(text: string, font: FontSpec): number;
  /**
   * Optional vertical font metrics in px. When absent, layout uses
   * ascender ~= 0.8 * fontSize and descender ~= 0.2 * fontSize.
   */
  metrics?(font: FontSpec): { ascent: number; descent: number };
}

export interface SceneHyperlink {
  /** External URL target when the link leaves the package. */
  url?: string;
  /** 1-based target slide index for internal slide jumps resolved in this presentation. */
  slideIndex?: number;
  /**
   * Raw action URI, e.g. "ppaction://hlinksldjump" or
   * "ppaction://hlinkshowjump?jump=nextslide".
   */
  action?: string;
  /** Tooltip text (`a:hlinkClick/@tooltip`). */
  tooltip?: string;
  /** Relationship id from `r:id`, when present. */
  relId?: string;
  /** Raw relationship target as written in the part's `.rels`, when present. */
  target?: string;
  /** Show-jump keyword parsed from `ppaction://hlinkshowjump?jump=...`. */
  jump?: string;
}

export interface TextRun {
  text: string;
  /** px (pt converted to px at 96 dpi and scaled) */
  fontSize: number;
  /** CSS font-family */
  fontFamily: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  color: RGBA;
  /** Run-level click hyperlink (`a:rPr/a:hlinkClick`). */
  hyperlink?: SceneHyperlink;
}

export type TextBullet =
  | { type: "char"; char: string; color?: RGBA; fontFamily?: string }
  | { type: "number"; format: string; startAt: number };

export interface TextParagraph {
  runs: TextRun[];
  align: TextAlign;
  level: number;
  /** px */
  marginLeft: number;
  /** px (first-line indent; negative = hanging indent) */
  indent: number;
  /**
   * Resolved line spacing. percent: multiplier where 1 = 100% (OOXML
   * spcPct 100000); points: already converted to px.
   */
  lineSpacing?: { type: "percent"; value: number } | { type: "points"; value: number };
  /** px */
  spaceBefore: number;
  /** px */
  spaceAfter: number;
  bullet?: TextBullet;
}

export interface LaidOutTextRun {
  text: string;
  /** left, relative to the text content box (box minus insets) */
  x: number;
  width: number;
  /** alphabetic baseline, relative to the text content box top */
  baselineY: number;
  style: TextRun;
}

export interface LaidOutLine {
  runs: LaidOutTextRun[];
  /** line left, relative to the text content box */
  x: number;
  /** line top, relative to the text content box top (includes vertical anchor offset) */
  y: number;
  width: number;
  height: number;
  /** alphabetic baseline, relative to the text content box top */
  baselineY: number;
  paragraphIndex: number;
  bullet?: {
    text: string;
    /** left, relative to the text content box */
    x: number;
    /** alphabetic baseline, relative to the text content box top */
    baselineY: number;
    style: TextRun;
  };
}

export interface LaidOutText {
  lines: LaidOutLine[];
  /** actual laid out text height (before vertical anchor offset) */
  totalHeight: number;
  contentWidth: number;
  contentHeight: number;
  overflow: boolean;
  /** 1 unless shrink-to-fit was applied by the caller/layout */
  fontScale: number;
}

export interface TextLayoutOptions {
  wrap?: boolean;
  anchor?: TextAnchor;
  /** pre-applied shrink factor, default 1 */
  fontScale?: number;
  /** defaults to true (do not emit lines past contentHeight) */
  clipLines?: boolean;
}

export interface Insets {
  /** px */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface SceneText {
  paragraphs: TextParagraph[];
  /** px */
  insets: Insets;
  anchor: TextAnchor;
  wrap: boolean;
  /** Filled by the scene builder when a TextMeasurer was provided. */
  layout?: LaidOutText;
}

export interface ImageCrop {
  /** Fractions (0..1) cropped from each edge of the source image. */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface SceneImage {
  /** Package part name, e.g. "ppt/media/image1.png" */
  part: string;
  crop?: ImageCrop;
  /**
   * Image-only opacity from `<a:alphaModFix amt="..."/>` (0..1). Applied to
   * the image layer only (picture fill/stroke/other text unaffected).
   */
  opacity?: number;
}

export interface SceneTransform {
  /** px, top-left before rotation/flip */
  x: number;
  y: number;
  /** px */
  width: number;
  height: number;
  /** clockwise degrees */
  rotation: number;
  flipH: boolean;
  flipV: boolean;
}

export type SceneNodeKind = "shape" | "connector" | "picture" | "table" | "chart" | "group";

export interface SceneNodeBase {
  id: string;
  name: string;
  kind: SceneNodeKind;
  /**
   * Top-level nodes: slide px coordinates. Nodes inside a group: coordinates
   * in the parent group's local box (0..width, 0..height).
   */
  transform: SceneTransform;
  /** 0..1 */
  opacity: number;
  /** Clip drawing to the node's own box (e.g. text boxes). */
  clipToBox?: boolean;
  /** Click hyperlink / action (`a:hlinkClick` on the node's `p:cNvPr`). */
  hyperlink?: SceneHyperlink;
  /** Hover hyperlink / action (`a:hlinkHover` on the node's `p:cNvPr`). */
  mouseOverHyperlink?: SceneHyperlink;
}

export interface SceneShapeNode extends SceneNodeBase {
  kind: "shape";
  /** OOXML preset name: "rect", "roundRect", "ellipse", ... */
  geometry: string;
  /** OOXML adjustment values normalized by 100000 (e.g. roundRect adj -> 0.16667). */
  adjustments?: number[];
  fill: Paint;
  stroke?: StrokeStyle;
  /** Image fill from a:blipFill in the shape properties, drawn clipped to the geometry. */
  imageFill?: SceneImage;
  text?: SceneText;
}

export interface SceneConnectorNode extends SceneNodeBase {
  kind: "connector";
  geometry: string;
  stroke?: StrokeStyle;
}

export interface ScenePictureNode extends SceneNodeBase {
  kind: "picture";
  geometry: string;
  image: SceneImage;
  fill?: Paint;
  stroke?: StrokeStyle;
}

export interface SceneTableCell {
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
  /** Table-local px box. */
  rect: { x: number; y: number; width: number; height: number };
  fill: Paint;
  borders?: {
    top?: StrokeStyle;
    right?: StrokeStyle;
    bottom?: StrokeStyle;
    left?: StrokeStyle;
  };
  text?: SceneText;
}

export interface SceneTable {
  rows: number;
  cols: number;
  columnWidths: number[];
  rowHeights: number[];
  cells: SceneTableCell[];
}

export interface SceneTableNode extends SceneNodeBase {
  kind: "table";
  table: SceneTable;
}

export type SceneChartType = "bar" | "column" | "line" | "area" | "pie" | "doughnut" | "scatter";

export type SceneChartGrouping = "clustered" | "stacked" | "percentStacked" | "standard";

export type SceneChartLegendPosition = "top" | "right" | "bottom" | "left" | "topRight";

export interface SceneChartLegend {
  position: SceneChartLegendPosition;
}

export interface SceneChartDataLabels {
  showValue: boolean;
  showCategoryName: boolean;
  showSeriesName: boolean;
  showPercent: boolean;
}

export interface SceneChartSeries {
  name: string;
  /** Cached numeric values aligned with the categories; null for missing cells. */
  values: Array<number | null>;
  /** Per-series category labels when present (flattened for multi-level). */
  categories?: string[];
  /** Explicit series color when the chart specifies one; else palette order. */
  color?: RGBA;
}

export interface SceneChart {
  /** Chart part name, e.g. "ppt/charts/chart1.xml". */
  part: string;
  type: SceneChartType;
  grouping: SceneChartGrouping;
  title?: string;
  /** Shared category labels; padded to the longest series/category count. */
  categories: string[];
  /** Multi-level category labels (one array per level) when present. */
  categoryLevels?: string[][];
  series: SceneChartSeries[];
  /** Resolved chart color palette (theme accents), used in series order. */
  palette?: RGBA[];
  /** Present only when the chart has a visible legend. */
  legend?: SceneChartLegend;
  dataLabels?: SceneChartDataLabels;
  /** Pie/doughnut start angle in degrees (c:firstSliceAng). */
  firstSliceAngle?: number;
  /** Doughnut hole size as a fraction of the radius (0..1). */
  holeSize?: number;
}

export interface SceneChartNode extends SceneNodeBase {
  kind: "chart";
  chart: SceneChart;
}

export interface SceneGroupNode extends SceneNodeBase {
  kind: "group";
  children: SceneNode[];
}

export type SceneNode =
  | SceneShapeNode
  | SceneConnectorNode
  | ScenePictureNode
  | SceneTableNode
  | SceneChartNode
  | SceneGroupNode;

export interface SceneBackground {
  fill: Paint;
  image?: SceneImage;
}

export interface SceneTransition {
  /**
   * Transition effect local name: "fade", "push", "wipe", "morph", "cut", ...
   * or "none" when `p:transition` has no effect child.
   */
  type: string;
  /** OOXML `spd` attribute ("slow" | "med" | "fast"). */
  speed?: string;
  /**
   * OOXML `advClick` attribute. Absent means PowerPoint's default (advance on
   * click).
   */
  advanceOnClick?: boolean;
  /** OOXML `advTm` advance-after time in ms. */
  advanceAfterMs?: number;
  /** Extended transition duration (`p14:dur`) in ms when present. */
  durationMs?: number;
  /** Effect direction/orientation from `dir` or `orient`, when present. */
  direction?: string;
  /** Attributes of the effect element (or transition element if no effect). */
  raw?: Record<string, string>;
}

/** Timing trigger normalized to PowerPoint's common values. */
export type SceneTimingTrigger =
  | "click"
  | "withPrevious"
  | "afterPrevious"
  | "auto"
  | (string & {});

export interface SceneTimingEffect {
  /**
   * Effect class: presetClass ("entr", "exit", "emph", "path", "verb",
   * "media") when present, otherwise derived from its behavior elements.
   */
  kind: string;
  /** Target shape id (`p:spTgt/@spid`) when known. */
  targetNodeId?: string;
  /** Trigger of this effect within its step. */
  trigger?: SceneTimingTrigger;
  /** OOXML `presetClass` attribute when present. */
  presetClass?: string;
  /** OOXML `presetID` attribute when present. */
  presetId?: number;
  /** OOXML `presetSubtype` attribute when present. */
  presetSubtype?: number;
  /** Local names of behavior elements (animEffect, set, animMotion, cmd, ...). */
  behaviors: string[];
  /** Effect duration in ms (`dur` attribute), when numeric. */
  durationMs?: number;
  /** Start delay in ms (`stCondLst/cond/@delay`), when numeric. */
  delayMs?: number;
  /** SVG-like motion path from `p:animMotion/@path`, when present. */
  motionPath?: string;
  /** Filter from `p:animEffect/@filter` (e.g. "fade", "wipe(up)"). */
  filter?: string;
  /** Command URI from `p:cmd/@cmd`, when present. */
  command?: string;
}

export interface SceneTimingStep {
  /** Primary trigger of the step ("click", "withPrevious", "afterPrevious", "auto", ...). */
  trigger: SceneTimingTrigger;
  effects: SceneTimingEffect[];
  /** Step start delay in ms, when numeric. */
  delayMs?: number;
  /** Target shape id for interactive/shape-scoped triggers, when known. */
  triggerNodeId?: string;
  /** Trigger event name from the timing condition (e.g. "onClick"). */
  event?: string;
  /** "main", "interactive", or another raw `nodeType`; "unknown" if unclassified. */
  sequence?: string;
}

/** Compact, renderer-agnostic summary of `p:timing` animation metadata. */
export interface SceneTimingSummary {
  /** Total `p:cTn` timing nodes encountered. */
  nodeCount: number;
  /** Total animation effects across all steps. */
  effectCount: number;
  /** Number of steps whose primary trigger is "click". */
  clickCount: number;
  /** Number of effects with a motion path (`animMotion` or presetClass "path"). */
  motionPathCount: number;
  /** Number of audio/video timing behavior elements found. */
  audioVideoCount: number;
  /** Unique target shape ids for audio/video timing elements, in order. */
  audioVideoTargets: string[];
  /** Top-level steps/sequences in document order. */
  steps: SceneTimingStep[];
  /** True when traversal hit the depth/node budget and results are partial. */
  truncated?: boolean;
}

export interface SceneSlideAction extends SceneHyperlink {
  action: string;
  /** Target shape node id for shape-scoped/interactive timing commands. */
  targetNodeId?: string;
  /** Trigger event name from the timing condition (e.g. "onClick"). */
  event?: string;
  /** OOXML command type attribute (e.g. "verb", "call"). */
  commandType?: string;
}

export interface SlideScene {
  /** 1-based slide index. */
  index: number;
  /** True when the slide is marked hidden (`p:sld/@show="0"|"false"`). */
  hidden?: boolean;
  /** px at the build scale. */
  width: number;
  height: number;
  pixelsPerEmu: number;
  background: SceneBackground;
  /** z-order, bottom to top. */
  nodes: SceneNode[];
  /** Slide transition metadata (`p:transition`); not rendered statically. */
  transition?: SceneTransition;
  /** Compact animation summary from `p:timing`; not rendered statically. */
  timing?: SceneTimingSummary;
  /** Full normalized animation timeline from `p:timing` (see animation/parse.ts). */
  timeline?: SlideTimeline;
  /** Slide-level actions collected from timing commands (`p:cmd`). */
  actions?: SceneSlideAction[];
  /** Embedded video/audio media cues resolved from media shapes/rels/timing. */
  media?: SlideMediaCue[];
  /** Non-fatal fidelity warnings (unsupported features encountered). */
  warnings: string[];
}
