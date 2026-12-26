// Vector Morph transition sampler (Tier 1, renderer-agnostic).
//
// sampleMorphScene() is a pure function: it never mutates the input scenes and
// returns a brand-new SlideScene that is safe to JSON-serialize and hand to any
// scene renderer. See docs/transitions.md for the architecture.
//
// Matching (one-to-one, deterministic, capped by options.maxMatches, default
// 200; the cap is shared across matched groups and their children):
//   1. same non-empty node id (any kind; kind mismatches switch at midpoint);
//   2. same non-empty name + compatible kind (shape/connector/picture are
//      mutually compatible; table/chart/group only match their own kind);
//   3. heuristic: compatible/same visual kind with the same OOXML geometry and
//      either identical non-empty shape text (nearest transform wins) or a
//      near-identical transform (shapes without text, pictures with the same
//      image part, connectors).
// Unmatched nodes follow PowerPoint's sequential Morph schedule instead of a
// full-range crossfade (COM calibration, benchmarks/com-fidelity/REPORT.md
// §3.1; declared 2000 ms `spd=slow`, observed ~1.84–1.97 s):
//   - [0, fadeOutEnd=0.25]: from-nodes fade out underneath with smoothstep
//     (`opacity * (1 - smoothstep(p / 0.25))`), omitted once opacity hits 0.
//     Measured fade-out ≈0.42–0.48 s of ~1.9 s ≈ 0.23–0.25.
//   - (0.25, fadeInStart=0.49): hold gap (≈0.5 s measured); both unmatched sets
//     are omitted and only matched nodes/background remain.
//   - (fadeInStart=0.49, 1]: to-nodes fade in on top with a fast-start ease-out
//     quadratic (`opacity * (1 - (1 - r)^2)`, r = (p - 0.49) / 0.51), omitted
//     at/before 0.49. Measured fade-in onset ≈2.95 s normalizes to ≈0.48–0.49
//     and duration ≈0.9–1.0 s (0.51·1.9 s ≈ 0.97 s); the curve fits the COM
//     opacity samples at rms ≈0.017 when normalized to the ~1.9 s span.
// Exiting and entering nodes never overlap in time. Z-order of the output is:
// exiting from-only nodes (from z-order), then matched nodes (from z-order),
// then entering to-only nodes (to z-order).
//
// Matching and blending rules for matched nodes:
//   - progress is clamped to 0..1 (non-finite -> 0) and eased with smoothstep
//     (`t = p*p*(3-2p)`); continuous properties are lerped by eased t.
//     Matched interpolation (and background blending) stays full-range/eased:
//     the calibration fixture has only 3 matched nodes, too few to fit a
//     separate curve, so the existing smoothstep ease is kept unchanged.
//   - transform x/y/width/height/rotation, opacity: lerped. flipH/flipV switch
//     at progress >= 0.5 (eased >= 0.5). clipToBox, name, hyperlinks and other
//     discrete metadata also switch at midpoint (tie goes to the incoming side).
//   - solid->solid fills lerp RGBA; same-kind gradients with equal stop counts
//     lerp angle/center/radius/stops; mismatched paints switch at midpoint with
//     a warning. Stroke width/paint/dash (equal dash length) lerp; stroke
//     presence, cap/join and differing dash lengths switch at midpoint.
//   - identical shape geometry keeps geometry and lerps adjustments when both
//     have the same adjustment count; differing geometry switches at midpoint
//     with a warning.
//   - identical text content (same paragraphs/runs text) lerps run style
//     (fontSize, color, insets, numeric paragraph/layout geometry) where easy
//     and switches discrete style attributes at midpoint. Differing text
//     content snaps from->to at midpoint with a warning (a single SceneNode has
//     no per-glyph crossfade). byWord/byChar are approximated at shape level and
//     always emit a warning.
//   - pictures: same image part lerps crop/opacity; different parts switch at
//     midpoint with a warning. Tables/charts switch their content at midpoint
//     with a warning when they differ.
//   - groups recurse into children using the same matching/blending rules and
//     the shared match budget.
//   - backgrounds: solid->solid lerps; compatible gradients lerp; mismatched
//     paint types or images switch at midpoint with a warning.
// If both scenes have nodes but nothing matches, fallback=true and
// "morph: no matching nodes; crossfade fallback" is reported; the unmatched
// phase rules still produce a node-level sequential fade-out/hold/fade-in.

import type { MorphOptions, MorphResult } from "./types.ts";
import type {
  GradientStop,
  ImageCrop,
  LaidOutLine,
  LaidOutText,
  LaidOutTextRun,
  Paint,
  RGBA,
  SceneBackground,
  SceneChart,
  SceneChartNode,
  SceneConnectorNode,
  SceneGroupNode,
  SceneHyperlink,
  SceneImage,
  SceneNode,
  SceneNodeBase,
  SceneNodeKind,
  ScenePictureNode,
  SceneShapeNode,
  SceneTable,
  SceneTableNode,
  SceneText,
  SceneTransform,
  SceneTransition,
  SlideScene,
  StrokeStyle,
  TextParagraph,
  TextRun,
} from "../scene/types.ts";

export type MorphMode = "byObject" | "byWord" | "byChar";

/**
 * Extended options accepted by sampleMorphScene(). `option` overrides the
 * morph option read from the transition's raw attributes. The frozen
 * MorphOptions contract currently only declares maxMatches; callers can pass
 * { option: "byWord" } directly because this interface extends MorphOptions.
 */
export interface MorphSampleOptions extends MorphOptions {
  /** "byObject" (default) | "byWord" | "byChar" (case-insensitive). */
  option?: string;
}

export type MorphMatchVia = "id" | "name" | "heuristic";

export interface MorphNodeMatch {
  fromIndex: number;
  toIndex: number;
  via: MorphMatchVia;
}

export interface MorphMatchResult {
  matches: MorphNodeMatch[];
  fromOnly: number[];
  toOnly: number[];
  /** True when both lists are non-empty and no pair matched. */
  fallback: boolean;
}

const DEFAULT_MAX_MATCHES = 200;

/**
 * Normalized phase boundaries (progress 0..1) for unmatched-node fades in the
 * Morph transition, calibrated from desktop PowerPoint COM captures
 * (benchmarks/com-fidelity/REPORT.md §3.1) of a declared 2000 ms `spd=slow`
 * morph that actually measured ~1.84–1.97 s (≈1.9 s):
 *   - fade-out: smoothstep over [0, 0.25] ≈ 0.48 s of ~1.9 s (measured
 *     0.42–0.48 s; declared-time equivalent 0.50 s);
 *   - hold gap: (0.25, 0.49) ≈ 0.46 s (measured ~0.5 s);
 *   - fade-in: ease-out quadratic over (0.49, 1] ≈ 0.97 s (measured onset
 *     ≈2.95 s → normalized ≈0.48–0.49; measured duration ~0.9–1.0 s,
 *     fast-start; declared-time equivalent 1.02 s). The boundary is 0.49
 *     rather than 0.50 so progress 0.5 lies just inside the fade-in (matching
 *     the measured onset) instead of on its zero-opacity edge.
 * Matched nodes and the background keep the full-range smoothstep ease.
 */
export const MORPH_PHASE = {
  fadeOutEnd: 0.25,
  fadeInStart: 0.49,
  fadeInEnd: 1,
} as const;

const VISUAL_KINDS: ReadonlySet<SceneNodeKind> = new Set([
  "shape",
  "connector",
  "picture",
]);

const ORIGIN_CROP: ImageCrop = { left: 0, top: 0, right: 0, bottom: 0 };

interface MorphContext {
  eased: number;
  switched: boolean;
  /** Opacity multiplier for unmatched from-nodes at the current progress. */
  exitFactor: number;
  /** Opacity multiplier for unmatched to-nodes at the current progress. */
  enterFactor: number;
  mode: MorphMode;
  warnings: Set<string>;
  usedIds: Set<string>;
  budget: { remaining: number };
  counts: { matched: number; fromOnly: number; toOnly: number };
}

interface MatchAssignment {
  toIndex: number;
  via: MorphMatchVia;
}

interface NodeListMatch {
  assignments: Array<MatchAssignment | undefined>;
  toUsed: boolean[];
}

interface CommonNodeFields {
  id: string;
  name: string;
  transform: SceneTransform;
  opacity: number;
  clipToBox?: boolean;
  hyperlink?: SceneHyperlink;
  mouseOverHyperlink?: SceneHyperlink;
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item !== undefined) out[key] = cloneValue(item);
    }
    return out as unknown as T;
  }
  return value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao).filter((key) => ao[key] !== undefined);
  const bKeys = Object.keys(bo).filter((key) => bo[key] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bo, key)) return false;
    if (!deepEqual(ao[key], bo[key])) return false;
  }
  return true;
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

function lerp(a: number, b: number, t: number): number {
  if (t <= 0) return a;
  if (t >= 1) return b;
  return a + (b - a) * t;
}

function lerpColor(a: RGBA, b: RGBA, t: number): RGBA {
  if (t <= 0) return { ...a };
  if (t >= 1) return { ...b };
  return {
    r: clamp(lerp(a.r, b.r, t), 0, 255),
    g: clamp(lerp(a.g, b.g, t), 0, 255),
    b: clamp(lerp(a.b, b.b, t), 0, 255),
    a: clamp(lerp(a.a, b.a, t), 0, 1),
  };
}

function smoothstep(p: number): number {
  return p * p * (3 - 2 * p);
}

/**
 * Unmatched from-node opacity multiplier: smoothstep fade-out over the first
 * quarter of progress, then gone for the hold gap and the fade-in half.
 */
function unmatchedExitFactor(progress: number): number {
  if (progress <= 0) return 1;
  if (progress >= MORPH_PHASE.fadeOutEnd) return 0;
  return 1 - smoothstep(progress / MORPH_PHASE.fadeOutEnd);
}

/**
 * Unmatched to-node opacity multiplier: absent through the fade-out and hold
 * gap, then a fast-start ease-out quadratic fade-in over the latter half.
 */
function unmatchedEnterFactor(progress: number): number {
  if (progress <= MORPH_PHASE.fadeInStart) return 0;
  if (progress >= MORPH_PHASE.fadeInEnd) return 1;
  const span = MORPH_PHASE.fadeInEnd - MORPH_PHASE.fadeInStart;
  const local = (progress - MORPH_PHASE.fadeInStart) / span;
  const inverse = 1 - local;
  return 1 - inverse * inverse;
}

function addWarning(ctx: MorphContext, message: string): void {
  ctx.warnings.add(message);
}

function resolveMaxMatches(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_MATCHES;
  if (!Number.isFinite(value)) return DEFAULT_MAX_MATCHES;
  return Math.max(0, Math.floor(value));
}

function uniqueId(base: string, used: Set<string>): string {
  const cleanBase = base !== "" ? base : "node";
  if (!used.has(cleanBase)) {
    used.add(cleanBase);
    return cleanBase;
  }
  let suffix = 2;
  while (used.has(`${cleanBase}~${suffix}`)) suffix++;
  const candidate = `${cleanBase}~${suffix}`;
  used.add(candidate);
  return candidate;
}

function uniquifyClonedSubtree(node: SceneNode, ctx: MorphContext): void {
  node.id = uniqueId(node.id !== "" ? node.id : "node", ctx.usedIds);
  if (node.kind === "group") {
    for (const child of node.children) uniquifyClonedSubtree(child, ctx);
  }
}

// ---------------------------------------------------------------------------
// Option resolution
// ---------------------------------------------------------------------------

function readRawOption(transition: SceneTransition | undefined): string | undefined {
  const raw = transition?.raw;
  if (!raw) return undefined;
  const entries = Object.entries(raw);
  const priority = ["option", "p159:option", "p14:option", "morphoption"];
  for (const wanted of priority) {
    for (const [key, value] of entries) {
      if (key.toLowerCase() === wanted && typeof value === "string") return value;
    }
  }
  for (const [key, value] of entries) {
    if (key.toLowerCase().endsWith(":option") && typeof value === "string") return value;
  }
  return undefined;
}

function resolveMorphMode(
  transition: SceneTransition | undefined,
  options: MorphOptions | undefined,
  warn: (message: string) => void,
): MorphMode {
  const extended = options as MorphSampleOptions | undefined;
  let rawValue: string | undefined;
  if (extended !== undefined && typeof extended.option === "string") {
    rawValue = extended.option;
  }
  if (rawValue === undefined) rawValue = readRawOption(transition);
  if (rawValue === undefined) return "byObject";
  const normalized = rawValue.trim().toLowerCase().replace(/[\s_-]/g, "");
  if (normalized === "" || normalized === "byobject" || normalized === "object") {
    return "byObject";
  }
  if (normalized === "byword" || normalized === "word") return "byWord";
  if (
    normalized === "bychar" ||
    normalized === "bycharacter" ||
    normalized === "char" ||
    normalized === "character"
  ) {
    return "byChar";
  }
  warn(`morph: unknown option "${rawValue}"; using byObject`);
  return "byObject";
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function compatibleKind(a: SceneNodeKind, b: SceneNodeKind): boolean {
  if (a === b) return true;
  return VISUAL_KINDS.has(a) && VISUAL_KINDS.has(b);
}

function geometryNameOf(node: SceneNode): string | undefined {
  if (node.kind === "shape" || node.kind === "connector" || node.kind === "picture") {
    return node.geometry;
  }
  return undefined;
}

function textContentKey(node: SceneNode): string | undefined {
  if (node.kind !== "shape" || node.text === undefined) return undefined;
  let combined = "";
  for (const paragraph of node.text.paragraphs) {
    for (const run of paragraph.runs) combined += run.text;
  }
  return combined.trim().length > 0 ? combined : undefined;
}

function heuristicScore(a: SceneNode, b: SceneNode): number | undefined {
  if (a.kind !== b.kind) return undefined;
  if (a.kind !== "shape" && a.kind !== "connector" && a.kind !== "picture") {
    return undefined;
  }
  const ga = geometryNameOf(a);
  const gb = geometryNameOf(b);
  if (ga === undefined || gb === undefined || ga !== gb) return undefined;
  const ta = a.transform;
  const tb = b.transform;
  const maxDim = Math.max(
    Math.abs(ta.width),
    Math.abs(ta.height),
    Math.abs(tb.width),
    Math.abs(tb.height),
    1,
  );
  const cdx = ta.x + ta.width / 2 - (tb.x + tb.width / 2);
  const cdy = ta.y + ta.height / 2 - (tb.y + tb.height / 2);
  const centerDist = Math.hypot(cdx, cdy) / maxDim;
  const sizeDiff =
    Math.abs(ta.width - tb.width) / maxDim + Math.abs(ta.height - tb.height) / maxDim;
  const nearTol = 0.02 * maxDim;
  const nearTransform =
    Math.abs(ta.x - tb.x) <= nearTol &&
    Math.abs(ta.y - tb.y) <= nearTol &&
    Math.abs(ta.width - tb.width) <= nearTol &&
    Math.abs(ta.height - tb.height) <= nearTol;

  if (a.kind === "shape" && b.kind === "shape") {
    const textA = textContentKey(a);
    const textB = textContentKey(b);
    if (textA !== undefined && textB !== undefined) {
      if (textA !== textB) return undefined;
      return centerDist + sizeDiff;
    }
    if (textA !== undefined || textB !== undefined) return undefined;
    return nearTransform ? centerDist + sizeDiff : undefined;
  }
  if (a.kind === "picture" && b.kind === "picture") {
    if (a.image.part !== b.image.part) return undefined;
    return nearTransform ? centerDist + sizeDiff : undefined;
  }
  // connectors
  return nearTransform ? centerDist + sizeDiff : undefined;
}

function matchNodeList(
  fromNodes: readonly SceneNode[],
  toNodes: readonly SceneNode[],
  budget: { remaining: number },
): NodeListMatch {
  const fromCount = fromNodes.length;
  const toCount = toNodes.length;
  const assignments: Array<MatchAssignment | undefined> = new Array(fromCount).fill(
    undefined,
  );
  const toUsed: boolean[] = new Array(toCount).fill(false);

  const commit = (fi: number, ti: number, via: MorphMatchVia): void => {
    assignments[fi] = { toIndex: ti, via };
    toUsed[ti] = true;
    budget.remaining -= 1;
  };

  // Pass 1: same non-empty id (regardless of kind; blend switches kind at midpoint).
  const toById = new Map<string, number[]>();
  for (let ti = 0; ti < toCount; ti++) {
    const id = toNodes[ti]!.id;
    if (id === "") continue;
    const list = toById.get(id);
    if (list) list.push(ti);
    else toById.set(id, [ti]);
  }
  for (let fi = 0; fi < fromCount && budget.remaining > 0; fi++) {
    const id = fromNodes[fi]!.id;
    if (id === "") continue;
    const candidates = toById.get(id);
    if (!candidates) continue;
    for (const ti of candidates) {
      if (toUsed[ti]) continue;
      commit(fi, ti, "id");
      break;
    }
  }

  // Pass 2: same non-empty name + compatible kind.
  const toByName = new Map<string, number[]>();
  for (let ti = 0; ti < toCount; ti++) {
    const name = toNodes[ti]!.name;
    if (name.trim() === "") continue;
    const list = toByName.get(name);
    if (list) list.push(ti);
    else toByName.set(name, [ti]);
  }
  for (let fi = 0; fi < fromCount && budget.remaining > 0; fi++) {
    if (assignments[fi]) continue;
    const fromNode = fromNodes[fi]!;
    if (fromNode.name.trim() === "") continue;
    const candidates = toByName.get(fromNode.name);
    if (!candidates) continue;
    for (const ti of candidates) {
      if (toUsed[ti]) continue;
      if (!compatibleKind(fromNode.kind, toNodes[ti]!.kind)) continue;
      commit(fi, ti, "name");
      break;
    }
  }

  // Pass 3: deterministic greedy heuristic by score, then fromIndex, toIndex.
  if (budget.remaining > 0) {
    const candidates: Array<{ fi: number; ti: number; score: number }> = [];
    for (let fi = 0; fi < fromCount; fi++) {
      if (assignments[fi]) continue;
      const fromNode = fromNodes[fi]!;
      for (let ti = 0; ti < toCount; ti++) {
        if (toUsed[ti]) continue;
        const score = heuristicScore(fromNode, toNodes[ti]!);
        if (score !== undefined && Number.isFinite(score)) {
          candidates.push({ fi, ti, score });
        }
      }
    }
    candidates.sort(
      (x, y) => x.score - y.score || x.fi - y.fi || x.ti - y.ti,
    );
    for (const candidate of candidates) {
      if (budget.remaining <= 0) break;
      if (assignments[candidate.fi] || toUsed[candidate.ti]) continue;
      commit(candidate.fi, candidate.ti, "heuristic");
    }
  }

  return { assignments, toUsed };
}

/**
 * Matches one sibling list of nodes (no group recursion) and reports how each
 * pair was chosen. Useful for diagnostics and tests. Respects maxMatches.
 */
export function matchMorphNodes(
  fromNodes: readonly SceneNode[],
  toNodes: readonly SceneNode[],
  options?: MorphOptions,
): MorphMatchResult {
  const budget = { remaining: resolveMaxMatches(options?.maxMatches) };
  const { assignments, toUsed } = matchNodeList(fromNodes, toNodes, budget);
  const matches: MorphNodeMatch[] = [];
  const fromOnly: number[] = [];
  for (let fi = 0; fi < fromNodes.length; fi++) {
    const assignment = assignments[fi];
    if (assignment) {
      matches.push({ fromIndex: fi, toIndex: assignment.toIndex, via: assignment.via });
    } else {
      fromOnly.push(fi);
    }
  }
  const toOnly: number[] = [];
  for (let ti = 0; ti < toNodes.length; ti++) {
    if (!toUsed[ti]) toOnly.push(ti);
  }
  return {
    matches,
    fromOnly,
    toOnly,
    fallback: matches.length === 0 && fromNodes.length > 0 && toNodes.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Paint / stroke / text / image blending
// ---------------------------------------------------------------------------

function paintBlendCompatible(a: Paint, b: Paint): boolean {
  if (a.type === "none" && b.type === "none") return true;
  if (a.type === "solid" && b.type === "solid") return true;
  if (a.type === "linearGradient" && b.type === "linearGradient") {
    return a.stops.length === b.stops.length;
  }
  if (a.type === "radialGradient" && b.type === "radialGradient") {
    return a.stops.length === b.stops.length;
  }
  return false;
}

function blendStops(
  a: readonly GradientStop[],
  b: readonly GradientStop[],
  t: number,
): GradientStop[] {
  return a.map((stopA, index) => {
    const stopB = b[index]!;
    return {
      position: lerp(stopA.position, stopB.position, t),
      color: lerpColor(stopA.color, stopB.color, t),
    };
  });
}

function blendPaint(
  a: Paint,
  b: Paint,
  t: number,
  switched: boolean,
  ctx: MorphContext,
): Paint {
  if (!paintBlendCompatible(a, b)) {
    addWarning(ctx, "morph: paint types or gradient stops differ; switching at midpoint");
    return cloneValue(switched ? b : a);
  }
  if (t <= 0) return cloneValue(a);
  if (t >= 1) return cloneValue(b);
  if (a.type === "none") return { type: "none" };
  if (a.type === "solid") {
    if (b.type !== "solid") return cloneValue(switched ? b : a);
    return { type: "solid", color: lerpColor(a.color, b.color, t) };
  }
  if (a.type === "linearGradient") {
    if (b.type !== "linearGradient") return cloneValue(switched ? b : a);
    return {
      type: "linearGradient",
      angle: lerp(a.angle, b.angle, t),
      stops: blendStops(a.stops, b.stops, t),
    };
  }
  if (b.type !== "radialGradient") return cloneValue(switched ? b : a);
  return {
    type: "radialGradient",
    cx: lerp(a.cx, b.cx, t),
    cy: lerp(a.cy, b.cy, t),
    radius: lerp(a.radius, b.radius, t),
    stops: blendStops(a.stops, b.stops, t),
  };
}

function blendOptionalPaint(
  a: Paint | undefined,
  b: Paint | undefined,
  t: number,
  switched: boolean,
  ctx: MorphContext,
): Paint | undefined {
  if (a === undefined && b === undefined) return undefined;
  if (a === undefined) {
    if (t <= 0) return undefined;
    if (t >= 1) return cloneValue(b);
    return switched ? cloneValue(b) : undefined;
  }
  if (b === undefined) {
    if (t <= 0) return cloneValue(a);
    if (t >= 1) return undefined;
    return switched ? undefined : cloneValue(a);
  }
  return blendPaint(a, b, t, switched, ctx);
}

function blendOptionalStroke(
  a: StrokeStyle | undefined,
  b: StrokeStyle | undefined,
  t: number,
  switched: boolean,
  ctx: MorphContext,
): StrokeStyle | undefined {
  if (a === undefined && b === undefined) return undefined;
  if (a === undefined) {
    if (t <= 0) return undefined;
    if (t >= 1) return cloneValue(b);
    return switched ? cloneValue(b) : undefined;
  }
  if (b === undefined) {
    if (t <= 0) return cloneValue(a);
    if (t >= 1) return undefined;
    return switched ? undefined : cloneValue(a);
  }
  if (t <= 0) return cloneValue(a);
  if (t >= 1) return cloneValue(b);

  const paint = blendPaint(a.paint, b.paint, t, switched, ctx);
  const width = lerp(a.width, b.width, t);
  let dash: readonly number[] | undefined;
  if (a.dash !== undefined && b.dash !== undefined && a.dash.length === b.dash.length) {
    dash = a.dash.map((value, index) => lerp(value, b.dash![index]!, t));
  } else if (a.dash !== undefined && b.dash === undefined) {
    dash = switched ? undefined : [...a.dash];
  } else if (a.dash === undefined && b.dash !== undefined) {
    dash = switched ? [...b.dash] : undefined;
  } else if (a.dash !== undefined && b.dash !== undefined) {
    dash = switched ? [...b.dash] : [...a.dash];
  }
  const cap = switched ? b.cap : a.cap;
  const join = switched ? b.join : a.join;
  return {
    paint,
    width,
    ...(dash !== undefined ? { dash } : {}),
    ...(cap !== undefined ? { cap } : {}),
    ...(join !== undefined ? { join } : {}),
  };
}

function blendTransform(
  a: SceneTransform,
  b: SceneTransform,
  t: number,
  switched: boolean,
): SceneTransform {
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    width: lerp(a.width, b.width, t),
    height: lerp(a.height, b.height, t),
    rotation: lerp(a.rotation, b.rotation, t),
    flipH: switched ? b.flipH : a.flipH,
    flipV: switched ? b.flipV : a.flipV,
  };
}

// --- text ------------------------------------------------------------------

function textContentEquivalent(
  a: SceneText | undefined,
  b: SceneText | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.paragraphs.length !== b.paragraphs.length) return false;
  for (let pi = 0; pi < a.paragraphs.length; pi++) {
    const pa = a.paragraphs[pi]!;
    const pb = b.paragraphs[pi]!;
    if (pa.runs.length !== pb.runs.length) return false;
    for (let ri = 0; ri < pa.runs.length; ri++) {
      if (pa.runs[ri]!.text !== pb.runs[ri]!.text) return false;
    }
  }
  return true;
}

function layoutsCompatible(a: LaidOutText, b: LaidOutText): boolean {
  if (a.lines.length !== b.lines.length) return false;
  for (let li = 0; li < a.lines.length; li++) {
    const la = a.lines[li]!;
    const lb = b.lines[li]!;
    if (la.runs.length !== lb.runs.length) return false;
    for (let ri = 0; ri < la.runs.length; ri++) {
      if (la.runs[ri]!.text !== lb.runs[ri]!.text) return false;
    }
  }
  return true;
}

function blendRun(a: TextRun, b: TextRun, t: number, switched: boolean): TextRun {
  const hyperlink = switched ? b.hyperlink : a.hyperlink;
  return {
    text: a.text,
    fontSize: lerp(a.fontSize, b.fontSize, t),
    fontFamily: switched ? b.fontFamily : a.fontFamily,
    bold: switched ? b.bold : a.bold,
    italic: switched ? b.italic : a.italic,
    underline: switched ? b.underline : a.underline,
    strike: switched ? b.strike : a.strike,
    color: lerpColor(a.color, b.color, t),
    ...(hyperlink !== undefined ? { hyperlink: cloneValue(hyperlink) } : {}),
  };
}

function blendLaidOutRun(
  a: LaidOutTextRun,
  b: LaidOutTextRun,
  t: number,
  switched: boolean,
): LaidOutTextRun {
  return {
    text: a.text,
    x: lerp(a.x, b.x, t),
    width: lerp(a.width, b.width, t),
    baselineY: lerp(a.baselineY, b.baselineY, t),
    style: blendRun(a.style, b.style, t, switched),
  };
}

function blendLine(
  a: LaidOutLine,
  b: LaidOutLine,
  t: number,
  switched: boolean,
): LaidOutLine {
  const runs = a.runs.map((runA, index) =>
    blendLaidOutRun(runA, b.runs[index]!, t, switched),
  );
  let bullet: LaidOutLine["bullet"];
  if (a.bullet !== undefined && b.bullet !== undefined && a.bullet.text === b.bullet.text) {
    bullet = {
      text: a.bullet.text,
      x: lerp(a.bullet.x, b.bullet.x, t),
      baselineY: lerp(a.bullet.baselineY, b.bullet.baselineY, t),
      style: blendRun(a.bullet.style, b.bullet.style, t, switched),
    };
  } else {
    const chosenBullet = switched ? b.bullet : a.bullet;
    bullet = chosenBullet !== undefined ? cloneValue(chosenBullet) : undefined;
  }
  return {
    runs,
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    width: lerp(a.width, b.width, t),
    height: lerp(a.height, b.height, t),
    baselineY: lerp(a.baselineY, b.baselineY, t),
    paragraphIndex: switched ? b.paragraphIndex : a.paragraphIndex,
    ...(bullet !== undefined ? { bullet } : {}),
  };
}

function blendLayout(
  a: LaidOutText,
  b: LaidOutText,
  t: number,
  switched: boolean,
): LaidOutText {
  return {
    lines: a.lines.map((lineA, index) => blendLine(lineA, b.lines[index]!, t, switched)),
    totalHeight: lerp(a.totalHeight, b.totalHeight, t),
    contentWidth: lerp(a.contentWidth, b.contentWidth, t),
    contentHeight: lerp(a.contentHeight, b.contentHeight, t),
    overflow: switched ? b.overflow : a.overflow,
    fontScale: lerp(a.fontScale, b.fontScale, t),
  };
}

function blendLineSpacing(
  a: TextParagraph["lineSpacing"],
  b: TextParagraph["lineSpacing"],
  t: number,
  switched: boolean,
): TextParagraph["lineSpacing"] {
  if (a !== undefined && b !== undefined && a.type === b.type) {
    if (a.type === "percent" && b.type === "percent") {
      return { type: "percent", value: lerp(a.value, b.value, t) };
    }
    if (a.type === "points" && b.type === "points") {
      return { type: "points", value: lerp(a.value, b.value, t) };
    }
  }
  const chosen = switched ? b : a;
  return chosen !== undefined ? cloneValue(chosen) : undefined;
}

function blendParagraph(
  a: TextParagraph,
  b: TextParagraph,
  t: number,
  switched: boolean,
): TextParagraph {
  const runs = a.runs.map((runA, index) => blendRun(runA, b.runs[index]!, t, switched));
  const lineSpacing = blendLineSpacing(a.lineSpacing, b.lineSpacing, t, switched);
  const bullet = switched ? b.bullet : a.bullet;
  return {
    runs,
    align: switched ? b.align : a.align,
    level: switched ? b.level : a.level,
    marginLeft: lerp(a.marginLeft, b.marginLeft, t),
    indent: lerp(a.indent, b.indent, t),
    ...(lineSpacing !== undefined ? { lineSpacing } : {}),
    spaceBefore: lerp(a.spaceBefore, b.spaceBefore, t),
    spaceAfter: lerp(a.spaceAfter, b.spaceAfter, t),
    ...(bullet !== undefined ? { bullet: cloneValue(bullet) } : {}),
  };
}

function blendSameStructureText(
  a: SceneText,
  b: SceneText,
  t: number,
  switched: boolean,
): SceneText {
  const paragraphs = a.paragraphs.map((paraA, index) =>
    blendParagraph(paraA, b.paragraphs[index]!, t, switched),
  );
  const insets = {
    left: lerp(a.insets.left, b.insets.left, t),
    top: lerp(a.insets.top, b.insets.top, t),
    right: lerp(a.insets.right, b.insets.right, t),
    bottom: lerp(a.insets.bottom, b.insets.bottom, t),
  };
  let layout: LaidOutText | undefined;
  if (a.layout !== undefined && b.layout !== undefined) {
    layout = layoutsCompatible(a.layout, b.layout)
      ? blendLayout(a.layout, b.layout, t, switched)
      : cloneValue(switched ? b.layout : a.layout);
  } else if (a.layout !== undefined || b.layout !== undefined) {
    const chosenLayout = switched ? b.layout : a.layout;
    layout = chosenLayout !== undefined ? cloneValue(chosenLayout) : undefined;
  }
  return {
    paragraphs,
    insets,
    anchor: switched ? b.anchor : a.anchor,
    wrap: switched ? b.wrap : a.wrap,
    ...(layout !== undefined ? { layout } : {}),
  };
}

function blendOptionalText(
  a: SceneText | undefined,
  b: SceneText | undefined,
  t: number,
  switched: boolean,
  ctx: MorphContext,
): SceneText | undefined {
  if (a === undefined && b === undefined) return undefined;
  const equivalent = textContentEquivalent(a, b);
  if (!equivalent) {
    addWarning(ctx, "morph: text content differs between matched nodes; switching at midpoint");
  }
  if (t <= 0) return a !== undefined ? cloneValue(a) : undefined;
  if (t >= 1) return b !== undefined ? cloneValue(b) : undefined;
  if (a === undefined) return switched ? cloneValue(b) : undefined;
  if (b === undefined) return switched ? undefined : cloneValue(a);
  if (!equivalent) return cloneValue(switched ? b : a);
  return blendSameStructureText(a, b, t, switched);
}

// --- images ----------------------------------------------------------------

function blendSamePartImage(a: SceneImage, b: SceneImage, t: number): SceneImage {
  const hasCrop = a.crop !== undefined || b.crop !== undefined;
  let crop: ImageCrop | undefined;
  if (hasCrop) {
    const cropA = a.crop ?? ORIGIN_CROP;
    const cropB = b.crop ?? ORIGIN_CROP;
    crop = {
      left: lerp(cropA.left, cropB.left, t),
      top: lerp(cropA.top, cropB.top, t),
      right: lerp(cropA.right, cropB.right, t),
      bottom: lerp(cropA.bottom, cropB.bottom, t),
    };
  }
  const hasOpacity = a.opacity !== undefined || b.opacity !== undefined;
  const opacity = hasOpacity
    ? clamp(lerp(a.opacity ?? 1, b.opacity ?? 1, t), 0, 1)
    : undefined;
  return {
    part: a.part,
    ...(crop !== undefined ? { crop } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
  };
}

function blendImage(
  a: SceneImage,
  b: SceneImage,
  t: number,
  switched: boolean,
  ctx: MorphContext,
): SceneImage {
  if (a.part !== b.part) {
    addWarning(ctx, "morph: image part differs; switching at midpoint");
    return cloneValue(switched ? b : a);
  }
  if (t <= 0) return cloneValue(a);
  if (t >= 1) return cloneValue(b);
  return blendSamePartImage(a, b, t);
}

// ---------------------------------------------------------------------------
// Background
// ---------------------------------------------------------------------------

function backgroundImagesCompatible(
  a: SceneImage | undefined,
  b: SceneImage | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.part === b.part;
}

function blendBackground(
  a: SceneBackground,
  b: SceneBackground,
  t: number,
  switched: boolean,
  ctx: MorphContext,
): SceneBackground {
  const fillCompatible = paintBlendCompatible(a.fill, b.fill);
  if (!fillCompatible) {
    addWarning(ctx, "morph: background paint differs; switching at midpoint");
  }
  const imageCompatible = backgroundImagesCompatible(a.image, b.image);
  if (!imageCompatible) {
    addWarning(ctx, "morph: background image differs; switching at midpoint");
  }
  if (t <= 0) return cloneValue(a);
  if (t >= 1) return cloneValue(b);

  const fill = fillCompatible
    ? blendPaint(a.fill, b.fill, t, switched, ctx)
    : cloneValue(switched ? b.fill : a.fill);
  let image: SceneImage | undefined;
  if (a.image === undefined && b.image === undefined) {
    image = undefined;
  } else if (a.image !== undefined && b.image !== undefined && imageCompatible) {
    image = blendSamePartImage(a.image, b.image, t);
  } else {
    const chosenImage = switched ? b.image : a.image;
    image = chosenImage !== undefined ? cloneValue(chosenImage) : undefined;
  }
  return {
    fill,
    ...(image !== undefined ? { image } : {}),
  };
}

// ---------------------------------------------------------------------------
// Node morphing
// ---------------------------------------------------------------------------

function morphCommonFields(
  a: SceneNode,
  b: SceneNode,
  ctx: MorphContext,
): CommonNodeFields {
  const switched = ctx.switched;
  const baseId = a.id !== "" ? a.id : b.id !== "" ? b.id : "node";
  const clip = switched ? b.clipToBox : a.clipToBox;
  const hyperlink = switched ? b.hyperlink : a.hyperlink;
  const mouseOver = switched ? b.mouseOverHyperlink : a.mouseOverHyperlink;
  return {
    id: uniqueId(baseId, ctx.usedIds),
    name: switched ? b.name : a.name,
    transform: blendTransform(a.transform, b.transform, ctx.eased, switched),
    opacity: clamp(lerp(a.opacity, b.opacity, ctx.eased), 0, 1),
    ...(clip !== undefined ? { clipToBox: clip } : {}),
    ...(hyperlink !== undefined ? { hyperlink: cloneValue(hyperlink) } : {}),
    ...(mouseOver !== undefined ? { mouseOverHyperlink: cloneValue(mouseOver) } : {}),
  };
}

function blendShapeNode(
  a: SceneShapeNode,
  b: SceneShapeNode,
  ctx: MorphContext,
  common: CommonNodeFields,
): SceneShapeNode {
  const t = ctx.eased;
  const switched = ctx.switched;
  const sameGeometry = a.geometry === b.geometry;
  let geometry: string;
  if (sameGeometry) {
    geometry = a.geometry;
  } else {
    addWarning(ctx, "morph: shape geometry differs; switching at midpoint");
    geometry = switched ? b.geometry : a.geometry;
  }
  let adjustments: number[] | undefined;
  if (
    sameGeometry &&
    a.adjustments !== undefined &&
    b.adjustments !== undefined &&
    a.adjustments.length === b.adjustments.length
  ) {
    if (t <= 0) adjustments = [...a.adjustments];
    else if (t >= 1) adjustments = [...b.adjustments];
    else {
      adjustments = a.adjustments.map((value, index) =>
        lerp(value, b.adjustments![index]!, t),
      );
    }
  } else {
    const chosen = switched ? b.adjustments : a.adjustments;
    adjustments = chosen !== undefined ? [...chosen] : undefined;
  }
  const fill = blendPaint(a.fill, b.fill, t, switched, ctx);
  const stroke = blendOptionalStroke(a.stroke, b.stroke, t, switched, ctx);
  const text = blendOptionalText(a.text, b.text, t, switched, ctx);
  return {
    ...common,
    kind: "shape",
    geometry,
    fill,
    ...(adjustments !== undefined ? { adjustments } : {}),
    ...(stroke !== undefined ? { stroke } : {}),
    ...(text !== undefined ? { text } : {}),
  };
}

function blendConnectorNode(
  a: SceneConnectorNode,
  b: SceneConnectorNode,
  ctx: MorphContext,
  common: CommonNodeFields,
): SceneConnectorNode {
  let geometry: string;
  if (a.geometry === b.geometry) {
    geometry = a.geometry;
  } else {
    addWarning(ctx, "morph: connector geometry differs; switching at midpoint");
    geometry = ctx.switched ? b.geometry : a.geometry;
  }
  const stroke = blendOptionalStroke(a.stroke, b.stroke, ctx.eased, ctx.switched, ctx);
  return {
    ...common,
    kind: "connector",
    geometry,
    ...(stroke !== undefined ? { stroke } : {}),
  };
}

function blendPictureNode(
  a: ScenePictureNode,
  b: ScenePictureNode,
  ctx: MorphContext,
  common: CommonNodeFields,
): ScenePictureNode {
  let geometry: string;
  if (a.geometry === b.geometry) {
    geometry = a.geometry;
  } else {
    addWarning(ctx, "morph: picture geometry differs; switching at midpoint");
    geometry = ctx.switched ? b.geometry : a.geometry;
  }
  const image = blendImage(a.image, b.image, ctx.eased, ctx.switched, ctx);
  const fill = blendOptionalPaint(a.fill, b.fill, ctx.eased, ctx.switched, ctx);
  const stroke = blendOptionalStroke(a.stroke, b.stroke, ctx.eased, ctx.switched, ctx);
  return {
    ...common,
    kind: "picture",
    geometry,
    image,
    ...(fill !== undefined ? { fill } : {}),
    ...(stroke !== undefined ? { stroke } : {}),
  };
}

function blendTableNode(
  a: SceneTableNode,
  b: SceneTableNode,
  ctx: MorphContext,
  common: CommonNodeFields,
): SceneTableNode {
  const same = deepEqual(a.table, b.table);
  let table: SceneTable;
  if (same) {
    table = cloneValue(a.table);
  } else {
    addWarning(ctx, "morph: table content differs; switching at midpoint");
    table = cloneValue(ctx.switched ? b.table : a.table);
  }
  return { ...common, kind: "table", table };
}

function blendChartNode(
  a: SceneChartNode,
  b: SceneChartNode,
  ctx: MorphContext,
  common: CommonNodeFields,
): SceneChartNode {
  const same = deepEqual(a.chart, b.chart);
  let chart: SceneChart;
  if (same) {
    chart = cloneValue(a.chart);
  } else {
    addWarning(ctx, "morph: chart content differs; switching at midpoint");
    chart = cloneValue(ctx.switched ? b.chart : a.chart);
  }
  return { ...common, kind: "chart", chart };
}

function blendGroupNode(
  a: SceneGroupNode,
  b: SceneGroupNode,
  ctx: MorphContext,
  common: CommonNodeFields,
): SceneGroupNode {
  const children = morphNodeList(a.children, b.children, ctx);
  return { ...common, kind: "group", children };
}

function morphMatchedNode(a: SceneNode, b: SceneNode, ctx: MorphContext): SceneNode {
  const common = morphCommonFields(a, b, ctx);
  if (a.kind !== b.kind) {
    addWarning(ctx, "morph: matched nodes differ in kind; switching at midpoint");
    const chosen = ctx.switched ? b : a;
    const copy = cloneValue(chosen);
    copy.id = common.id;
    copy.name = common.name;
    copy.transform = common.transform;
    copy.opacity = common.opacity;
    if (copy.kind === "group") {
      for (const child of copy.children) uniquifyClonedSubtree(child, ctx);
    }
    return copy;
  }
  switch (a.kind) {
    case "shape":
      return blendShapeNode(a, b as SceneShapeNode, ctx, common);
    case "connector":
      return blendConnectorNode(a, b as SceneConnectorNode, ctx, common);
    case "picture":
      return blendPictureNode(a, b as ScenePictureNode, ctx, common);
    case "table":
      return blendTableNode(a, b as SceneTableNode, ctx, common);
    case "chart":
      return blendChartNode(a, b as SceneChartNode, ctx, common);
    case "group":
      return blendGroupNode(a, b as SceneGroupNode, ctx, common);
  }
}

function cloneFaded(
  node: SceneNode,
  factor: number,
  ctx: MorphContext,
): SceneNode | undefined {
  const opacity = clamp(node.opacity * factor, 0, 1);
  if (!(opacity > 0)) return undefined;
  const copy = cloneValue(node);
  copy.opacity = opacity;
  uniquifyClonedSubtree(copy, ctx);
  return copy;
}

function morphNodeList(
  fromNodes: readonly SceneNode[],
  toNodes: readonly SceneNode[],
  ctx: MorphContext,
): SceneNode[] {
  const { assignments, toUsed } = matchNodeList(fromNodes, toNodes, ctx.budget);
  const fromOnly: number[] = [];
  for (let fi = 0; fi < fromNodes.length; fi++) {
    if (!assignments[fi]) fromOnly.push(fi);
  }
  const toOnly: number[] = [];
  for (let ti = 0; ti < toNodes.length; ti++) {
    if (!toUsed[ti]) toOnly.push(ti);
  }
  ctx.counts.fromOnly += fromOnly.length;
  ctx.counts.toOnly += toOnly.length;

  const out: SceneNode[] = [];
  // Exiting nodes below matched/entering nodes (first-quarter fade-out).
  const exitFactor = ctx.exitFactor;
  for (const fi of fromOnly) {
    const faded = cloneFaded(fromNodes[fi]!, exitFactor, ctx);
    if (faded !== undefined) out.push(faded);
  }
  // Matched nodes in from z-order.
  for (let fi = 0; fi < fromNodes.length; fi++) {
    const assignment = assignments[fi];
    if (!assignment) continue;
    ctx.counts.matched += 1;
    out.push(morphMatchedNode(fromNodes[fi]!, toNodes[assignment.toIndex]!, ctx));
  }
  // Entering nodes above everything else in to z-order (second-half fade-in).
  const enterFactor = ctx.enterFactor;
  for (const ti of toOnly) {
    const faded = cloneFaded(toNodes[ti]!, enterFactor, ctx);
    if (faded !== undefined) out.push(faded);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public sampler
// ---------------------------------------------------------------------------

/**
 * Samples the Morph transition between two slide scenes at `progress` (0..1).
 * Pure/deterministic: inputs are never mutated, and the returned scene is a
 * fresh JSON-serializable SlideScene.
 *
 * Unmatched nodes follow PowerPoint's sequential schedule (see MORPH_PHASE):
 * outgoing-only nodes smoothly fade out in the first quarter, a hold gap
 * follows, then incoming-only nodes ease out into view over the latter half
 * (starting at progress 0.49).
 * Matched nodes and the background interpolate over the full 0..1 range with
 * smoothstep easing. Endpoints are exact: progress 0 is the from scene and
 * progress 1 is the to scene.
 *
 * Overload 1 accepts MorphSampleOptions (frozen MorphOptions + optional
 * `option`); overload 2 is the frozen MorphOptions contract signature.
 */
export function sampleMorphScene(
  fromScene: SlideScene,
  toScene: SlideScene,
  transition: SceneTransition | undefined,
  progress: number,
  options?: MorphSampleOptions,
): MorphResult;
export function sampleMorphScene(
  fromScene: SlideScene,
  toScene: SlideScene,
  transition: SceneTransition | undefined,
  progress: number,
  options?: MorphOptions,
): MorphResult;
export function sampleMorphScene(
  fromScene: SlideScene,
  toScene: SlideScene,
  transition: SceneTransition | undefined,
  progress: number,
  options?: MorphOptions,
): MorphResult {
  const warnings = new Set<string>();
  const mode = resolveMorphMode(transition, options, (message) => warnings.add(message));
  const clampedProgress = Number.isFinite(progress) ? clamp(progress, 0, 1) : 0;
  const eased = smoothstep(clampedProgress);
  const switched = eased >= 0.5;
  const budget = { remaining: resolveMaxMatches(options?.maxMatches) };
  const ctx: MorphContext = {
    eased,
    switched,
    exitFactor: unmatchedExitFactor(clampedProgress),
    enterFactor: unmatchedEnterFactor(clampedProgress),
    mode,
    warnings,
    usedIds: new Set<string>(),
    budget,
    counts: { matched: 0, fromOnly: 0, toOnly: 0 },
  };
  if (mode !== "byObject") {
    addWarning(
      ctx,
      `morph: ${mode} is approximated at shape level (no per-word or per-character interpolation)`,
    );
  }

  const nodes = morphNodeList(fromScene.nodes, toScene.nodes, ctx);
  const background = blendBackground(
    fromScene.background,
    toScene.background,
    eased,
    switched,
    ctx,
  );

  const matched = ctx.counts.matched;
  const fromOnly = ctx.counts.fromOnly;
  const toOnly = ctx.counts.toOnly;
  const fallback =
    matched === 0 && fromScene.nodes.length > 0 && toScene.nodes.length > 0;
  if (fallback) {
    addWarning(ctx, "morph: no matching nodes; crossfade fallback");
  }

  const warningList = [...warnings];
  const sceneWarnings: string[] = [];
  for (const source of [fromScene.warnings, toScene.warnings, warningList]) {
    for (const warning of source) {
      if (!sceneWarnings.includes(warning)) sceneWarnings.push(warning);
    }
  }

  const scene: SlideScene = {
    index: fromScene.index,
    width: fromScene.width,
    height: fromScene.height,
    pixelsPerEmu: fromScene.pixelsPerEmu,
    background,
    nodes,
    warnings: sceneWarnings,
  };

  return { scene, matched, fromOnly, toOnly, fallback, warnings: warningList };
}
