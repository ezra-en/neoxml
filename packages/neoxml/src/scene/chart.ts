/**
 * DrawingML ChartML -> SceneChart parser.
 *
 * Reads cached values (`c:numCache` / `c:strCache` / literal variants) from a
 * chart part; formulas are never evaluated. Unsupported or unreadable chart
 * features are reported through the optional `warn` callback and skipped or
 * approximated as documented below. Never throws on malformed XML trees.
 */
import { type XmlElement, attr, childNamed, childrenNamed, textContent } from "../xml/parse.ts";
import type { ColorContext } from "./color.ts";
import { parseOoxmlNumber, parseOoxmlPercent } from "../xml/datatypes.ts";
import { findColorElement, resolveColorContainer, resolveColorElement } from "./color.ts";
import type {
  RGBA,
  SceneChart,
  SceneChartDataLabels,
  SceneChartGrouping,
  SceneChartLegend,
  SceneChartLegendPosition,
  SceneChartSeries,
  SceneChartType,
} from "./types.ts";

export interface ChartParseOptions {
  colorCtx: ColorContext;
  /** Resolved chart palette (typically theme accents); copied into the scene. */
  palette?: readonly RGBA[];
  /** Non-fatal parse warnings (caller prefixes slide/chart context). */
  warn?: (message: string) => void;
}

const UNSUPPORTED_CHART_ELEMENTS = new Set([
  "radarChart",
  "bubbleChart",
  "surfaceChart",
  "surface3DChart",
  "stockChart",
]);

interface ChartKind {
  type: SceneChartType;
  defaultGrouping: SceneChartGrouping;
  is3D: boolean;
}

function classifyChartElement(local: string): ChartKind | undefined {
  switch (local) {
    case "barChart":
      return { type: "column", defaultGrouping: "clustered", is3D: false };
    case "bar3DChart":
      return { type: "column", defaultGrouping: "clustered", is3D: true };
    case "lineChart":
      return { type: "line", defaultGrouping: "standard", is3D: false };
    case "line3DChart":
      return { type: "line", defaultGrouping: "standard", is3D: true };
    case "areaChart":
      return { type: "area", defaultGrouping: "standard", is3D: false };
    case "area3DChart":
      return { type: "area", defaultGrouping: "standard", is3D: true };
    case "pieChart":
      return { type: "pie", defaultGrouping: "standard", is3D: false };
    case "pie3DChart":
      return { type: "pie", defaultGrouping: "standard", is3D: true };
    case "doughnutChart":
      return { type: "doughnut", defaultGrouping: "standard", is3D: false };
    case "ofPieChart":
      return { type: "pie", defaultGrouping: "standard", is3D: false };
    case "scatterChart":
      return { type: "scatter", defaultGrouping: "standard", is3D: false };
    default:
      return undefined;
  }
}

function numAttr(el: XmlElement | undefined | null, name: string): number | undefined {
  if (!el) return undefined;
  return parseOoxmlNumber(attr(el, name));
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (Number.isInteger(value)) return String(value);
  const rounded = Math.round(value * 1e6) / 1e6;
  return String(rounded);
}

function isTrueVal(el: XmlElement | undefined): boolean {
  if (!el) return false;
  const value = attr(el, "val");
  return value === "1" || value === "true" || value === "on";
}

// ---------------------------------------------------------------------------
// Cached data readers
// ---------------------------------------------------------------------------

function parseNumericContainer(container: XmlElement): Array<number | null> {
  const countRaw = numAttr(childNamed(container, "ptCount"), "val");
  const declared = countRaw !== undefined ? Math.max(0, Math.trunc(countRaw)) : 0;
  const pts = childrenNamed(container, "pt");
  const entries: Array<[number, number | null]> = [];
  let maxIdx = -1;
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i]!;
    const rawIdx = numAttr(pt, "idx");
    const idx = rawIdx !== undefined ? Math.max(0, Math.trunc(rawIdx)) : i;
    const vEl = childNamed(pt, "v");
    const text = vEl ? textContent(vEl).trim() : "";
    let value: number | null = null;
    if (text !== "") {
      const n = parseOoxmlNumber(text);
      if (n !== undefined) value = n;
    }
    entries.push([idx, value]);
    if (idx > maxIdx) maxIdx = idx;
  }
  const len = Math.max(declared, maxIdx + 1);
  if (len === 0) return [];
  const out = new Array<number | null>(len).fill(null);
  for (const [idx, value] of entries) {
    if (idx < len) out[idx] = value;
  }
  return out;
}

function parseStringContainer(container: XmlElement, fallbackCount = 0): string[] {
  const countRaw = numAttr(childNamed(container, "ptCount"), "val");
  const declared = countRaw !== undefined ? Math.max(0, Math.trunc(countRaw)) : 0;
  const pts = childrenNamed(container, "pt");
  const entries: Array<[number, string]> = [];
  let maxIdx = -1;
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i]!;
    const rawIdx = numAttr(pt, "idx");
    const idx = rawIdx !== undefined ? Math.max(0, Math.trunc(rawIdx)) : i;
    const vEl = childNamed(pt, "v");
    const text = vEl ? textContent(vEl) : "";
    entries.push([idx, text]);
    if (idx > maxIdx) maxIdx = idx;
  }
  const len = Math.max(declared, fallbackCount, maxIdx + 1);
  if (len === 0) return [];
  const out = new Array<string>(len).fill("");
  for (const [idx, text] of entries) {
    if (idx < len) out[idx] = text;
  }
  return out;
}

function numericContainers(container: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  if (container.local === "numCache" || container.local === "numLit") {
    out.push(container);
    return out;
  }
  for (const child of container.children) {
    if (child.kind !== "element") continue;
    if (child.local === "numRef") {
      const cache = childNamed(child, "numCache");
      if (cache) out.push(cache);
      const lit = childNamed(child, "numLit");
      if (lit) out.push(lit);
    } else if (child.local === "numCache" || child.local === "numLit") {
      out.push(child);
    }
  }
  return out;
}

function parseNumericData(dataEl: XmlElement | undefined): Array<number | null> | undefined {
  if (!dataEl) return undefined;
  let firstEmpty: Array<number | null> | undefined;
  for (const container of numericContainers(dataEl)) {
    const values = parseNumericContainer(container);
    if (values.length > 0) return values;
    if (firstEmpty === undefined) firstEmpty = values;
  }
  return firstEmpty;
}

function stringContainers(container: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  if (container.local === "strCache" || container.local === "strLit") {
    out.push(container);
    return out;
  }
  for (const child of container.children) {
    if (child.kind !== "element") continue;
    if (child.local === "strRef") {
      const cache = childNamed(child, "strCache");
      if (cache) out.push(cache);
      const lit = childNamed(child, "strLit");
      if (lit) out.push(lit);
    } else if (child.local === "strCache" || child.local === "strLit") {
      out.push(child);
    }
  }
  return out;
}

function parseStringData(dataEl: XmlElement | undefined): string[] | undefined {
  if (!dataEl) return undefined;
  let firstEmpty: string[] | undefined;
  for (const container of stringContainers(dataEl)) {
    const values = parseStringContainer(container);
    if (values.length > 0) return values;
    if (firstEmpty === undefined) firstEmpty = values;
  }
  return firstEmpty;
}

function parseMultiLevelStrCache(
  cache: XmlElement | undefined,
): { labels: string[]; levels: string[][] } | undefined {
  if (!cache) return undefined;
  const countRaw = numAttr(childNamed(cache, "ptCount"), "val");
  const declared = countRaw !== undefined ? Math.max(0, Math.trunc(countRaw)) : 0;
  const levelEls = childrenNamed(cache, "lvl");
  const parsedLevels = levelEls.map((lvl) => parseStringContainer(lvl, declared));
  let maxLen = declared;
  for (const level of parsedLevels) {
    if (level.length > maxLen) maxLen = level.length;
  }
  if (maxLen === 0 || parsedLevels.length === 0) return undefined;
  const levels: string[][] = [];
  for (const level of parsedLevels) {
    const normalized = level.slice();
    while (normalized.length < maxLen) normalized.push("");
    levels.push(normalized);
  }
  const labels: string[] = [];
  for (let i = 0; i < maxLen; i++) {
    const parts: string[] = [];
    for (const level of levels) {
      const label = level[i] ?? "";
      if (label !== "") parts.push(label);
    }
    labels.push(parts.length > 0 ? parts.join(" / ") : String(i + 1));
  }
  return { labels, levels };
}

function parseCategories(
  catEl: XmlElement | undefined,
): { labels: string[]; levels?: string[][] } | undefined {
  if (!catEl) return undefined;
  const mlRef = childNamed(catEl, "multiLvlStrRef");
  const mlCache =
    childNamed(mlRef, "multiLvlStrCache") ??
    (catEl.local === "multiLvlStrCache" ? catEl : childNamed(catEl, "multiLvlStrCache"));
  if (mlCache) {
    const multi = parseMultiLevelStrCache(mlCache);
    if (multi) return multi;
  }
  const strings = parseStringData(catEl);
  if (strings && strings.length > 0) return { labels: strings };
  const numbers = parseNumericData(catEl);
  if (numbers && numbers.length > 0) {
    return {
      labels: numbers.map((n) => (n === null ? "" : formatNumber(n))),
    };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Titles / legend / labels
// ---------------------------------------------------------------------------

function richText(rich: XmlElement): string | undefined {
  const paragraphs = childrenNamed(rich, "p");
  const lines: string[] = [];
  for (const p of paragraphs) {
    const parts: string[] = [];
    const stack: XmlElement[] = [p];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node !== p && node.local === "t") {
        parts.push(textContent(node));
        continue;
      }
      for (let i = node.children.length - 1; i >= 0; i--) {
        const child = node.children[i];
        if (child !== undefined && child.kind === "element") stack.push(child);
      }
    }
    const line = parts.join("").trim();
    if (line !== "") lines.push(line);
  }
  const joined = lines.join(" ").trim();
  return joined === "" ? undefined : joined;
}

function parseChartTitle(chartEl: XmlElement): string | undefined {
  const titleEl = childNamed(chartEl, "title");
  if (!titleEl) return undefined;
  const tx = childNamed(titleEl, "tx");
  if (!tx) return undefined;
  const rich = childNamed(tx, "rich");
  if (rich) {
    const text = richText(rich);
    if (text !== undefined) return text;
  }
  const strings = parseStringData(tx);
  if (strings) {
    const first = strings.find((value) => value.trim() !== "");
    if (first !== undefined) return first.trim();
  }
  const direct = childNamed(tx, "v");
  if (direct) {
    const text = textContent(direct).trim();
    if (text !== "") return text;
  }
  return undefined;
}

function parseLegend(chartEl: XmlElement): SceneChartLegend | undefined {
  const legendEl = childNamed(chartEl, "legend");
  if (!legendEl) return undefined;
  const raw = attr(childNamed(legendEl, "legendPos"), "val");
  let position: SceneChartLegendPosition = "right";
  switch (raw) {
    case "t":
      position = "top";
      break;
    case "b":
      position = "bottom";
      break;
    case "l":
      position = "left";
      break;
    case "r":
      position = "right";
      break;
    case "tr":
      position = "topRight";
      break;
    default:
      break;
  }
  return { position };
}

function parseDataLabels(el: XmlElement | undefined): SceneChartDataLabels | undefined {
  if (!el) return undefined;
  const labels: SceneChartDataLabels = {
    showValue: isTrueVal(childNamed(el, "showVal")),
    showCategoryName: isTrueVal(childNamed(el, "showCatName")),
    showSeriesName: isTrueVal(childNamed(el, "showSerName")),
    showPercent: isTrueVal(childNamed(el, "showPercent")),
  };
  if (
    !labels.showValue &&
    !labels.showCategoryName &&
    !labels.showSeriesName &&
    !labels.showPercent
  ) {
    return undefined;
  }
  return labels;
}

function parseGrouping(chartTypeEl: XmlElement, fallback: SceneChartGrouping): SceneChartGrouping {
  const raw = attr(childNamed(chartTypeEl, "grouping"), "val");
  switch (raw) {
    case "clustered":
      return "clustered";
    case "stacked":
      return "stacked";
    case "percentStacked":
      return "percentStacked";
    case "standard":
      return "standard";
    default:
      return fallback;
  }
}

function parseSeriesName(ser: XmlElement, index: number): string {
  const tx = childNamed(ser, "tx");
  if (tx) {
    const direct = childNamed(tx, "v");
    if (direct) {
      const text = textContent(direct).trim();
      if (text !== "") return text;
    }
    const strings = parseStringData(tx);
    if (strings) {
      const first = strings.find((value) => value.trim() !== "");
      if (first !== undefined) return first.trim();
    }
  }
  return `Series ${index + 1}`;
}

function parseSeriesColor(ser: XmlElement, colorCtx: ColorContext): RGBA | undefined {
  const spPr = childNamed(ser, "spPr");
  if (!spPr) return undefined;
  const ln = childNamed(spPr, "ln");
  if (ln) {
    const lineColor = resolveColorContainer(ln, colorCtx);
    if (lineColor) return lineColor;
  }
  const direct = resolveColorContainer(spPr, colorCtx);
  if (direct) return direct;
  const gradFill = childNamed(spPr, "gradFill");
  if (gradFill) {
    const gsLst = childNamed(gradFill, "gsLst");
    for (const gs of childrenNamed(gsLst, "gs")) {
      const colorEl = findColorElement(gs);
      const color = resolveColorElement(colorEl, colorCtx);
      if (color) return color;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Public parser
// ---------------------------------------------------------------------------

export function parseChartXml(
  root: XmlElement,
  options: ChartParseOptions,
  part = "",
): SceneChart | undefined {
  const warn = options.warn ?? (() => {});
  const chartEl = root.local === "chart" ? root : childNamed(root, "chart");
  if (!chartEl) {
    warn("chart part has no c:chart element (skipped)");
    return undefined;
  }
  const plotArea = childNamed(chartEl, "plotArea");
  if (!plotArea) {
    warn("chart has no plotArea (skipped)");
    return undefined;
  }

  interface Candidate {
    el: XmlElement;
    kind: ChartKind;
  }
  const candidates: Candidate[] = [];
  let chartElementCount = 0;
  for (const child of plotArea.children) {
    if (child.kind !== "element") continue;
    const kind = classifyChartElement(child.local);
    if (kind) {
      chartElementCount++;
      candidates.push({ el: child, kind });
    } else if (UNSUPPORTED_CHART_ELEMENTS.has(child.local)) {
      chartElementCount++;
      warn(`unsupported chart type "${child.local}" (skipped)`);
    }
  }
  if (chartElementCount === 0) {
    warn("chart has no supported plot type (skipped)");
    return undefined;
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length > 1) {
    warn(`combo chart contains multiple chart types; rendering only "${candidates[0]!.el.local}"`);
  }

  const { el: chartTypeEl, kind } = candidates[0]!;
  if (kind.is3D) {
    warn(`3D chart "${chartTypeEl.local}" rendered as a 2D approximation`);
  }
  if (chartTypeEl.local === "ofPieChart") {
    warn('"ofPieChart" rendered as a pie approximation');
  }

  let type: SceneChartType = kind.type;
  if (chartTypeEl.local === "barChart" || chartTypeEl.local === "bar3DChart") {
    const dir = attr(childNamed(chartTypeEl, "barDir"), "val");
    type = dir === "bar" ? "bar" : "column";
  }
  let grouping = parseGrouping(chartTypeEl, kind.defaultGrouping);
  if (type === "pie" || type === "doughnut" || type === "scatter") {
    grouping = "standard";
  }

  const rawSeries = childrenNamed(chartTypeEl, "ser");
  if (rawSeries.length === 0) {
    warn("chart has no series (skipped)");
    return undefined;
  }

  const colorCtx = options.colorCtx;
  const series: SceneChartSeries[] = [];
  let categoryLevels: string[][] | undefined;
  for (let index = 0; index < rawSeries.length; index++) {
    const ser = rawSeries[index]!;
    const name = parseSeriesName(ser, index);
    let values: Array<number | null> = [];
    let categories: string[] | undefined;
    let levels: string[][] | undefined;
    if (type === "scatter") {
      const xValues = parseNumericData(childNamed(ser, "xVal")) ?? [];
      const yValues = parseNumericData(childNamed(ser, "yVal")) ?? [];
      values = yValues;
      if (xValues.length > 0) {
        categories = xValues.map((value) => (value === null ? "" : formatNumber(value)));
      }
    } else {
      const catInfo = parseCategories(childNamed(ser, "cat"));
      if (catInfo) {
        categories = catInfo.labels;
        if (catInfo.levels) levels = catInfo.levels;
      }
      values = parseNumericData(childNamed(ser, "val")) ?? [];
    }
    if (values.length === 0) {
      warn(`series "${name}" has no cached values (skipped)`);
      continue;
    }
    const entry: SceneChartSeries = { name, values };
    if (categories !== undefined && categories.length > 0) {
      entry.categories = categories;
    }
    const color = parseSeriesColor(ser, colorCtx);
    if (color) entry.color = color;
    series.push(entry);
    if (categoryLevels === undefined && levels && levels.length > 0) {
      categoryLevels = levels;
    }
  }
  if (series.length === 0) {
    warn("chart has no cached series values (skipped)");
    return undefined;
  }

  let maxLen = 0;
  let longest: string[] | undefined;
  for (const entry of series) {
    if (entry.values.length > maxLen) maxLen = entry.values.length;
    if (entry.categories && entry.categories.length > 0) {
      if (!longest || entry.categories.length > longest.length) {
        longest = entry.categories;
      }
      if (entry.categories.length > maxLen) maxLen = entry.categories.length;
    }
  }
  const categories = new Array<string>(maxLen);
  for (let i = 0; i < maxLen; i++) {
    const label = longest?.[i];
    categories[i] = label !== undefined ? label : String(i + 1);
  }
  if (categoryLevels) {
    categoryLevels = categoryLevels.map((level) => {
      const out = level.slice(0, maxLen);
      while (out.length < maxLen) out.push("");
      return out;
    });
  }

  const chart: SceneChart = {
    part,
    type,
    grouping,
    categories,
    series,
  };

  const title = parseChartTitle(chartEl);
  if (title !== undefined) chart.title = title;

  if (categoryLevels && categoryLevels.length > 0) {
    chart.categoryLevels = categoryLevels;
  }

  if (options.palette && options.palette.length > 0) {
    chart.palette = options.palette.map((color) => ({ ...color }));
  }

  const legend = parseLegend(chartEl);
  if (legend) chart.legend = legend;

  let dataLabels = parseDataLabels(childNamed(chartTypeEl, "dLbls"));
  if (!dataLabels) {
    for (const ser of rawSeries) {
      const parsed = parseDataLabels(childNamed(ser, "dLbls"));
      if (parsed) {
        dataLabels = parsed;
        break;
      }
    }
  }
  if (dataLabels) chart.dataLabels = dataLabels;

  if (type === "pie" || type === "doughnut") {
    const angle = numAttr(childNamed(chartTypeEl, "firstSliceAng"), "val");
    if (angle !== undefined) chart.firstSliceAngle = angle;
  }
  if (type === "doughnut") {
    const holeRaw = attr(childNamed(chartTypeEl, "holeSize"), "val");
    if (holeRaw !== undefined) {
      // Transitional uses 10..90 (percent as integer); Strict may use "50%".
      const trimmed = holeRaw.trim();
      const hole = trimmed.endsWith("%")
        ? parseOoxmlPercent(trimmed)
        : (() => {
            const n = parseOoxmlNumber(trimmed);
            return n === undefined ? undefined : n / 100;
          })();
      if (hole !== undefined && Number.isFinite(hole)) {
        chart.holeSize = Math.max(0, Math.min(1, hole));
      }
    }
  }

  return chart;
}
