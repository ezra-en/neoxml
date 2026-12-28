/**
 * neoxml open / model parse / scene build / round-trip / edit smoke scanner.
 * Dev-only; imports the library source through the workspace path so no
 * build step or dependency is added.
 */

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import {
  EditableDocument,
  OpcPackage,
  Presentation,
  SceneBuilder,
  flattenElements,
  openZip,
  parseXml,
} from "../../../packages/neoxml/src/index.ts";
import type { SceneNode, SlideScene } from "../../../packages/neoxml/src/index.ts";
import { validatePackageStructure } from "./structural.ts";

export const PRESENTATION_EXTS = new Set([".pptx", ".pptm", ".ppsx", ".ppsm", ".potx", ".potm"]);
export const WORD_EXTS = new Set([".docx", ".docm", ".dotx", ".dotm"]);
export const EXCEL_EXTS = new Set([".xlsx", ".xlsm", ".xltx", ".xltm", ".xlsb"]);

export interface NeoxmlSlideScan {
  index: number;
  part: string;
  nodes: number;
  warnings: string[];
  transition?: string;
  timelineTracks?: number;
  timelineSteps?: number;
  mediaCues?: number;
  chartNodes?: number;
  hidden?: boolean;
}

export interface NeoxmlScanResult {
  kind: "presentation" | "word" | "excel" | "other";
  openOk?: boolean;
  openError?: string;
  openStack?: string;
  slideCount?: number;
  hiddenSlides?: number[];
  parseOk?: boolean;
  parseError?: string;
  parseStack?: string;
  model?: {
    elements: number;
    kinds: Record<string, number>;
    picturesWithImagePart: number;
    tables: number;
    graphicFrames: number;
    shapesWithText: number;
  };
  sceneOk?: boolean;
  sceneError?: string;
  sceneStack?: string;
  scene?: {
    nodes: number;
    warnings: string[];
    uniqueWarnings: string[];
    slides: NeoxmlSlideScan[];
  };
  /** Small semantic observations used by synthetic fixture expectations. */
  semantics?: {
    modelHiddenSlides?: boolean[];
    sceneHidden?: boolean[];
    gradientStopPositions?: number[];
    textAnchor?: string;
    lineSpacingPercent?: number;
  };
  roundTrip?: RoundTripResult;
}

export interface RoundTripResult {
  rawSaveOk: boolean;
  rawSaveError?: string;
  savedBytes?: number;
  preserved?: boolean;
  mismatches?: string[];
  missing?: string[];
  extra?: string[];
  savedStructural?: { errors: number; warnings: number; rules: string[] };
  edit?: EditSmokeResult;
}

export interface EditSmokeResult {
  attempted: boolean;
  skipped?: string;
  ok?: boolean;
  error?: string;
  slide?: number;
  nodeId?: string;
  part?: string;
  untouchedPreserved?: boolean;
  mismatchCount?: number;
  structuralFindings?: Array<{ severity: string; rule: string; part?: string; message: string }>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorStack(err: unknown): string | undefined {
  return err instanceof Error ? err.stack : undefined;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function checkRawPreserved(
  originalBytes: Uint8Array,
  savedBytes: Uint8Array,
  skipParts: ReadonlySet<string> = new Set(),
): { ok: boolean; mismatches: string[]; missing: string[]; extra: string[] } {
  const original = openZip(originalBytes);
  const saved = openZip(savedBytes);
  const mismatches: string[] = [];
  const missing: string[] = [];
  const extra: string[] = [];
  for (const entry of original.entries) {
    if (skipParts.has(entry.name)) continue;
    const next = saved.byName.get(entry.name);
    if (!next) {
      missing.push(entry.name);
      continue;
    }
    if (
      next.method !== entry.method ||
      next.crc32 !== entry.crc32 ||
      next.uncompressedSize !== entry.uncompressedSize ||
      !bytesEqual(original.compressedBytes(entry.name), saved.compressedBytes(entry.name))
    ) {
      mismatches.push(entry.name);
    }
  }
  for (const entry of saved.entries) {
    if (!original.byName.has(entry.name) && !skipParts.has(entry.name)) {
      extra.push(entry.name);
    }
  }
  return {
    ok: mismatches.length === 0 && missing.length === 0,
    mismatches,
    missing,
    extra,
  };
}

function countNodes(nodes: readonly SceneNode[]): {
  total: number;
  charts: number;
} {
  let total = 0;
  let charts = 0;
  for (const node of nodes) {
    total++;
    if (node.kind === "chart") charts++;
    const children = (node as { children?: unknown }).children;
    if (Array.isArray(children)) {
      const nested = countNodes(children as SceneNode[]);
      total += nested.total;
      charts += nested.charts;
    }
  }
  return { total, charts };
}

function uniqueWarnings(scenes: readonly SlideScene[]): string[] {
  const set = new Set<string>();
  for (const scene of scenes) {
    for (const w of scene.warnings) set.add(w.replace(/^slide \d+:\s*/, ""));
  }
  return [...set].sort();
}

export async function scanWithNeoxml(
  bytes: Uint8Array,
  path: string,
  options: { roundtrip?: boolean } = {},
): Promise<NeoxmlScanResult> {
  const ext = extname(path).toLowerCase();
  const kind: NeoxmlScanResult["kind"] = PRESENTATION_EXTS.has(ext)
    ? "presentation"
    : WORD_EXTS.has(ext)
      ? "word"
      : EXCEL_EXTS.has(ext)
        ? "excel"
        : "other";

  if (kind !== "presentation") {
    const result: NeoxmlScanResult = { kind };
    if (options.roundtrip) {
      result.roundTrip = await genericRoundTrip(bytes);
    }
    return result;
  }

  const result: NeoxmlScanResult = { kind };
  let presentation: Presentation;
  try {
    presentation = await Presentation.open(bytes);
    result.openOk = true;
  } catch (err) {
    result.openOk = false;
    result.openError = errorMessage(err);
    const stack = errorStack(err);
    if (stack) result.openStack = stack.split("\n").slice(0, 12).join("\n");
    return result;
  }
  result.slideCount = presentation.slideCount;

  // Hidden-slide metadata: p:sld/@show="0" on each slide part.
  const hiddenSlides: number[] = [];
  for (let i = 0; i < presentation.slideCount; i++) {
    const part = presentation.slidePartNames[i];
    if (!part) continue;
    try {
      const root = parseXml(await presentation.pkg.text(part));
      const show = root.attrs["show"];
      if (show === "0" || show === "false") hiddenSlides.push(i + 1);
    } catch {
      // Parse failures are surfaced by slides() below.
    }
  }
  result.hiddenSlides = hiddenSlides;

  let slides;
  try {
    slides = await presentation.slides();
    result.parseOk = true;
    // Prefer the model's hidden metadata when available.
    result.semantics = {
      modelHiddenSlides: slides.map((s) => s.hidden === true),
    };
    result.hiddenSlides = slides.filter((s) => s.hidden === true).map((s) => s.index);
  } catch (err) {
    result.parseOk = false;
    result.parseError = errorMessage(err);
    const stack = errorStack(err);
    if (stack) result.parseStack = stack.split("\n").slice(0, 12).join("\n");
    return result;
  }

  const kinds: Record<string, number> = {};
  let elements = 0;
  let picturesWithImagePart = 0;
  let tables = 0;
  let graphicFrames = 0;
  let shapesWithText = 0;
  for (const slide of slides) {
    for (const el of flattenElements(slide.elements)) {
      elements++;
      kinds[el.kind] = (kinds[el.kind] ?? 0) + 1;
      if (el.imagePart) picturesWithImagePart++;
      if (el.kind === "table") tables++;
      if (el.kind === "graphicFrame") graphicFrames++;
      if (el.text !== undefined && el.text !== "") shapesWithText++;
    }
  }
  result.model = {
    elements,
    kinds,
    picturesWithImagePart,
    tables,
    graphicFrames,
    shapesWithText,
  };

  let scenes: SlideScene[];
  try {
    const builder = new SceneBuilder(presentation);
    scenes = await builder.buildAll();
    result.sceneOk = true;
  } catch (err) {
    result.sceneOk = false;
    result.sceneError = errorMessage(err);
    const stack = errorStack(err);
    if (stack) result.sceneStack = stack.split("\n").slice(0, 12).join("\n");
    if (options.roundtrip) result.roundTrip = await roundTripPresentation(bytes, presentation);
    return result;
  }

  const slideScans: NeoxmlSlideScan[] = [];
  let totalNodes = 0;
  for (const scene of scenes) {
    const counted = countNodes(scene.nodes);
    totalNodes += counted.total;
    const timeline = scene.timeline;
    const scan: NeoxmlSlideScan = {
      index: scene.index,
      part: presentation.slidePartNames[scene.index - 1] ?? "",
      nodes: counted.total,
      warnings: scene.warnings,
    };
    if (counted.charts > 0) scan.chartNodes = counted.charts;
    if (scene.transition) scan.transition = scene.transition.type;
    if (timeline) {
      scan.timelineTracks = timeline.tracks.length;
      scan.timelineSteps = timeline.steps.length;
    }
    if (scene.media) scan.mediaCues = scene.media.length;
    if (scene.hidden === true || hiddenSlides.includes(scene.index)) {
      scan.hidden = true;
    }
    slideScans.push(scan);
  }
  result.scene = {
    nodes: totalNodes,
    warnings: scenes.flatMap((s) => s.warnings),
    uniqueWarnings: uniqueWarnings(scenes),
    slides: slideScans,
  };

  // Semantic observations (first gradient fill / first anchored text).
  const semantics = result.semantics ?? {};
  semantics.sceneHidden = scenes.map((s) => s.hidden === true);
  const allNodes = scenes.flatMap((s) => s.nodes);
  const findNode = (
    nodes: readonly SceneNode[],
    predicate: (node: SceneNode) => boolean,
  ): SceneNode | undefined => {
    for (const node of nodes) {
      if (predicate(node)) return node;
      const children = (node as { children?: unknown }).children;
      if (Array.isArray(children)) {
        const nested = findNode(children as SceneNode[], predicate);
        if (nested) return nested;
      }
    }
    return undefined;
  };
  const gradientNode = findNode(allNodes, (node) => {
    const fill = (node as { fill?: { type?: string; stops?: unknown } }).fill;
    return (
      (fill?.type === "linearGradient" || fill?.type === "radialGradient") &&
      Array.isArray(fill.stops)
    );
  });
  if (gradientNode) {
    const fill = (
      gradientNode as {
        fill: { stops: Array<{ position: number }> };
      }
    ).fill;
    semantics.gradientStopPositions = fill.stops.map((s) => s.position);
  }
  const textNode = findNode(allNodes, (node) => {
    const text = (node as { text?: unknown }).text;
    return Boolean(text && typeof text === "object");
  });
  if (textNode) {
    const text = (
      textNode as {
        text: {
          anchor?: string;
          paragraphs?: Array<{
            lineSpacing?: { type?: string; value?: number };
          }>;
        };
      }
    ).text;
    if (text.anchor !== undefined) semantics.textAnchor = text.anchor;
    const spacing = text.paragraphs?.[0]?.lineSpacing;
    if (spacing?.type === "percent" && typeof spacing.value === "number") {
      semantics.lineSpacingPercent = spacing.value;
    }
  }
  result.semantics = semantics;

  if (options.roundtrip) {
    result.roundTrip = await roundTripPresentation(bytes, presentation);
  }
  return result;
}

async function genericRoundTrip(bytes: Uint8Array): Promise<RoundTripResult> {
  try {
    const pkg = OpcPackage.open(bytes);
    const saved = await pkg.save();
    const check = checkRawPreserved(bytes, saved);
    const structural = await validatePackageStructure(saved);
    return {
      rawSaveOk: check.ok,
      savedBytes: saved.byteLength,
      preserved: check.ok,
      mismatches: check.mismatches.slice(0, 10),
      missing: check.missing.slice(0, 10),
      extra: check.extra.slice(0, 10),
      savedStructural: {
        errors: structural.counts.error,
        warnings: structural.counts.warning,
        rules: structural.findings
          .filter((f) => f.severity === "error")
          .map((f) => f.rule)
          .filter((v, i, a) => a.indexOf(v) === i)
          .slice(0, 20),
      },
    };
  } catch (err) {
    return { rawSaveOk: false, rawSaveError: errorMessage(err) };
  }
}

async function roundTripPresentation(
  bytes: Uint8Array,
  presentation: Presentation,
): Promise<RoundTripResult> {
  const out: RoundTripResult = { rawSaveOk: false };
  try {
    const saved = await presentation.save();
    out.savedBytes = saved.byteLength;
    const check = checkRawPreserved(bytes, saved);
    out.rawSaveOk = true;
    out.preserved = check.ok;
    out.mismatches = check.mismatches.slice(0, 10);
    out.missing = check.missing.slice(0, 10);
    out.extra = check.extra.slice(0, 10);
    const structural = await validatePackageStructure(saved);
    out.savedStructural = {
      errors: structural.counts.error,
      warnings: structural.counts.warning,
      rules: structural.findings
        .filter((f) => f.severity === "error")
        .map((f) => f.rule)
        .filter((v, i, a) => a.indexOf(v) === i)
        .slice(0, 20),
    };
  } catch (err) {
    out.rawSaveOk = false;
    out.rawSaveError = errorMessage(err);
  }

  // Edit smoke test: translate the first top-level shape on slide 1.
  try {
    const doc = await EditableDocument.open(presentation);
    const scene = await doc.scene(1);
    const slide = await presentation.slide(1);
    const editableElement = slide.elements.find(
      (el) => el.kind === "shape" && scene.nodes.some((node) => node.id === el.id),
    );
    if (!editableElement) {
      out.edit = { attempted: false, skipped: "no editable top-level shape on slide 1" };
      return out;
    }
    const edit: EditSmokeResult = {
      attempted: true,
      slide: 1,
      nodeId: editableElement.id,
      part: slide.part,
    };
    try {
      await doc.translateNode(1, editableElement.id, 12, 0);
      const editedBytes = await doc.save();
      const check = checkRawPreserved(bytes, editedBytes, new Set([slide.part]));
      edit.untouchedPreserved = check.ok;
      edit.mismatchCount = check.mismatches.length;
      const structural = await validatePackageStructure(editedBytes);
      edit.structuralFindings = structural.findings
        .filter((f) => f.severity === "error" || f.severity === "warning")
        .slice(0, 12);
      try {
        const reopened = await Presentation.open(editedBytes);
        edit.ok =
          check.ok &&
          reopened.slideCount === presentation.slideCount &&
          !edit.structuralFindings.some((f) => f.severity === "error");
      } catch (err) {
        edit.ok = false;
        edit.error = `reopen failed: ${errorMessage(err)}`;
      }
    } catch (err) {
      edit.ok = false;
      edit.error = errorMessage(err);
    }
    out.edit = edit;
  } catch (err) {
    out.edit = { attempted: false, skipped: errorMessage(err) };
  }
  return out;
}

export function readFileBytes(path: string): Uint8Array {
  return new Uint8Array(readFileSync(path));
}
