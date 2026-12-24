/**
 * PresentationML `p:timing` -> normalized SlideTimeline parser.
 *
 * Public entry point:
 *   parseSlideTimeline(root, options?) : SlideTimeline
 *
 * `root` may be either the slide's `p:timing` element or the slide root
 * (`p:sld`); for a slide root the direct `p:timing` child is used. When no
 * timing element exists an empty timeline (`hasAnimations: false`) is
 * returned. The parser never throws: malformed / absurd timing trees are
 * truncated, clamped and reported through `timeline.warnings` (deduped,
 * prefixed with `timeline: ` and capped).
 *
 * Semantics (see docs/transitions.md and animation/types.ts):
 * - `startMs` is absolute on the automatic playback schedule. Click groups
 *   (children of `mainSeq`) are chained sequentially: earlier group end ->
 *   next group start, so sampling by timeMs walks the whole slide like an
 *   exported video. `steps[]` records those boundaries.
 * - Tracks in automatically started groups before the first click become one
 *   step with index -1. Click groups get indices 0, 1, ... in playback order.
 * - `interactiveSeq` (onClick on a shape via tgtEl) becomes a step with
 *   trigger "interactive" and triggerNodeId; it is appended after the main
 *   schedule so its absolute times are still deterministic.
 * - `durationMs` on a track is the simple `dur` of the behavior. Repeat
 *   count, autoReverse (forward + reverse pass), repeatDur and accel/decel are
 *   preserved on the track; repeat/autoReverse expand the scheduled end time
 *   used to chain click groups. Indefinite repeats schedule as one pass (or
 *   repeatDur when present).
 * - Motion paths (`p:animMotion`) are normalized to slide-fraction offsets
 *   `dx,dy` relative to the node's base position. `pathEditMode="relative"`
 *   (the PowerPoint default) already uses that coordinate space. "fixed" /
 *   "absolute" paths cannot be converted to offsets without the scene node
 *   geometry, so their coordinates are kept as offsets with a warning.
 *   `M/L/C/Z` (and relative lowercase forms) are supported; cubic Beziers
 *   are sampled into 16 segments and keyframe times are distributed by
 *   cumulative arc length. Unsupported commands skip the track with a warning.
 * - Color values normalize to `[r, g, b, a]` (r/g/b 0..255, a 0..1); scheme /
 *   preset colors that need theme resolution become strings such as
 *   `"scheme:accent1"`.
 * - Scale `p:pt` values normalize 100000 (=100%) -> 1; rotation angles
 *   (1/60000 degree) normalize to degrees; accel/decel normalize to 0..1.
 */
import {
  type XmlElement,
  attr,
  childNamed,
  childrenNamed,
  textContent,
} from "../xml/parse.ts";
import type {
  AnimationKeyframe,
  AnimationTextBuild,
  AnimationTrack,
  AnimationTrigger,
  AnimationValue,
  MotionPathPoint,
  SlideTimeline,
  TimelineStep,
} from "./types.ts";

export interface ParseSlideTimelineOptions {
  /** 1-based slide index recorded on the returned timeline. Defaults to 1. */
  slideIndex?: number;
}

/** Output of the parser; equivalent to `parseSlideTimeline`. */
export function parseSlideTimeline(
  root: XmlElement,
  options: ParseSlideTimelineOptions = {},
): SlideTimeline {
  const slideIndex = options.slideIndex ?? 1;
  try {
    return parseSlideTimelineInternal(root, slideIndex);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      slideIndex,
      hasAnimations: false,
      durationMs: 0,
      tracks: [],
      steps: [],
      warnings: [`timeline: parser error (${message})`],
    };
  }
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

const MAX_DEPTH = 64;
const MAX_VISITED = 20000;
const MAX_TRACKS = 5000;
const MAX_KEYFRAMES = 1000;
const MAX_MOTION_POINTS = 2048;
const MAX_PATH_OPS = 4096;
const MAX_WARNINGS = 64;
/** Single dur / delay cap (1 hour). */
const MAX_DURATION_MS = 3_600_000;
/** Effective duration cap per track after repeats / autoReverse (10 minutes). */
const MAX_EFFECTIVE_TRACK_MS = 600_000;
/** Total automatic schedule cap (1 hour). */
const MAX_TIMELINE_MS = 3_600_000;
/** PowerPoint writes 9999000 for "repeat until end of slide". */
const REPEAT_UNTIL_END_SENTINEL = 9_999_000;
const CUBIC_SEGMENTS = 16;

const EFFECT_NODE_TYPES = new Set([
  "clickEffect",
  "withEffect",
  "afterEffect",
  "clickPar",
  "withGroup",
  "afterGroup",
]);

const CLICK_EVENTS = new Set([
  "onclick",
  "ondblclick",
  "onmouseover",
  "onmouseout",
  "onmousedown",
  "onmouseup",
  "click",
  "onnext",
  "onprev",
]);

const MASK_EFFECT_BASES = new Set([
  "wipe",
  "wheel",
  "blinds",
  "checkerboard",
  "diamond",
  "plus",
  "barn",
  "randombar",
  "strips",
  "wedge",
  "circle",
  "box",
  "dissolve",
]);

const COLOR_LOCALS = new Set([
  "srgbClr",
  "scrgbClr",
  "schemeClr",
  "prstClr",
  "sysClr",
]);

// ---------------------------------------------------------------------------
// Parser state
// ---------------------------------------------------------------------------

interface ParserState {
  warnings: string[];
  warningSet: Set<string>;
  warningsSuppressed: boolean;
  visited: Set<XmlElement>;
  visits: number;
  trackCount: number;
  nextTrackId: number;
  buildEntries: TextBuildEntry[];
}

function warn(state: ParserState, message: string): void {
  const full = message.startsWith("timeline: ")
    ? message
    : `timeline: ${message}`;
  if (state.warningSet.has(full)) return;
  if (state.warnings.length >= MAX_WARNINGS) {
    if (!state.warningsSuppressed) {
      state.warningsSuppressed = true;
      state.warnings[MAX_WARNINGS - 1] =
        "timeline: additional warnings suppressed";
    }
    return;
  }
  state.warningSet.add(full);
  state.warnings.push(full);
}

interface TextBuildEntry {
  spid?: string;
  grpId?: string;
  kind: string;
  paragraphStart?: number;
  paragraphEnd?: number;
}

interface CondEntry {
  delayIndefinite: boolean;
  delayMs?: number;
  evt?: string;
  targetNodeId?: string;
  tn?: string;
}

interface CondInfo {
  conds: CondEntry[];
  delayMs?: number;
  hasIndefinite: boolean;
  targetNodeId?: string;
}

interface ParsedTarget {
  nodeId?: string;
  paragraphStart?: number;
  paragraphEnd?: number;
  kind: "sp" | "sld" | "snd" | "ink" | "unknown" | "none";
}

interface InheritedTiming {
  accel?: number;
  decel?: number;
  autoReverse?: boolean;
  repeatCount?: number | "indefinite";
  repeatDurMs?: number;
  fill?: string;
  restart?: string;
}

interface EffectContext {
  preset?: NonNullable<AnimationTrack["preset"]>;
  trigger?: AnimationTrigger;
  grpId?: string;
  nodeType?: string;
  /** Effect-level cTn timing applied as defaults to behaviors inside it. */
  timing?: InheritedTiming;
}

interface PendingTrack {
  track: AnimationTrack;
  relativeStartMs: number;
  effectiveDurationMs: number;
}

interface StepDraft {
  index: number;
  trigger: "auto" | "click" | "interactive";
  triggerNodeId?: string;
  startMs: number;
  pending: PendingTrack[];
}

interface WalkEnv {
  state: ParserState;
  collector: PendingTrack[];
  offsetMs: number;
  depth: number;
  effect?: EffectContext;
  stepTrigger: "auto" | "click" | "interactive";
  skip?: Set<XmlElement>;
}

interface BehaviorTiming {
  delayMs: number;
  delayPresent: boolean;
  durationMs: number;
  effectiveDurationMs: number;
  repeatCount?: number | "indefinite";
  repeatDurMs?: number;
  autoReverse?: boolean;
  accel?: number;
  decel?: number;
  fill?: string;
  restart?: string;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function elementChildren(el: XmlElement | undefined): XmlElement[] {
  const out: XmlElement[] = [];
  if (!el) return out;
  for (const child of el.children) {
    if (child.kind === "element") out.push(child);
  }
  return out;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function trimmedAttr(el: XmlElement | undefined, name: string): string | undefined {
  const raw = attr(el, name)?.trim();
  return raw !== undefined && raw !== "" ? raw : undefined;
}

function finiteNumberAttr(el: XmlElement | undefined, name: string): number | undefined {
  const raw = trimmedAttr(el, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function integerAttr(el: XmlElement | undefined, name: string): number | undefined {
  const raw = trimmedAttr(el, name);
  if (raw === undefined) return undefined;
  if (!/^[-+]?\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

function parseOnOff(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "on") return true;
  if (v === "0" || v === "false" || v === "off") return false;
  return undefined;
}

function clampNumber(
  value: number,
  min: number,
  max: number,
  state: ParserState,
  label: string,
): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) {
    warn(state, `${label} clamped to ${min}`);
    return min;
  }
  if (value > max) {
    warn(state, `${label} clamped to ${max} ms`);
    return max;
  }
  return value;
}

function findDescendant(
  el: XmlElement,
  local: string,
  maxDepth: number,
): XmlElement | undefined {
  const stack: Array<{ el: XmlElement; depth: number }> = [{ el, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    if (visited++ > 128) break;
    if (item.depth > 0 && item.el.local === local) return item.el;
    if (item.depth >= maxDepth) continue;
    const kids = elementChildren(item.el);
    for (let i = kids.length - 1; i >= 0; i--) {
      const child = kids[i];
      if (child) stack.push({ el: child, depth: item.depth + 1 });
    }
  }
  return undefined;
}

function parseParagraphRange(pRg: XmlElement | undefined): {
  start?: number;
  end?: number;
} {
  const out: { start?: number; end?: number } = {};
  if (!pRg) return out;
  const st = integerAttr(pRg, "st");
  const end = integerAttr(pRg, "end");
  if (st !== undefined && st >= 0) out.start = st;
  if (end !== undefined && end >= 0) out.end = end;
  return out;
}

// ---------------------------------------------------------------------------
// Conditions / targets / build list
// ---------------------------------------------------------------------------

function readCondInfo(cTn: XmlElement | undefined, listName: string): CondInfo {
  const conds: CondEntry[] = [];
  const list = childNamed(cTn, listName);
  for (const cond of childrenNamed(list, "cond")) {
    const evtRaw = trimmedAttr(cond, "evt");
    const evt = evtRaw !== undefined ? evtRaw.toLowerCase() : undefined;
    const delayRaw = trimmedAttr(cond, "delay");
    const entry: CondEntry = { delayIndefinite: false, evt };
    if (delayRaw === "indefinite") {
      entry.delayIndefinite = true;
    } else if (delayRaw !== undefined) {
      const n = Number(delayRaw);
      if (Number.isFinite(n)) entry.delayMs = Math.max(0, n);
      else entry.delayMs = 0;
    } else if (evt === undefined) {
      // Missing delay with no event means "wait indefinitely".
      entry.delayIndefinite = true;
    } else {
      entry.delayMs = 0;
    }
    const tgtEl = childNamed(cond, "tgtEl");
    if (tgtEl) {
      const target = parseTarget(tgtEl);
      if (target.nodeId !== undefined) entry.targetNodeId = target.nodeId;
    }
    const tnVal = trimmedAttr(childNamed(cond, "tn"), "val");
    if (tnVal !== undefined) entry.tn = tnVal;
    conds.push(entry);
  }
  const info: CondInfo = { conds, hasIndefinite: false };
  for (const cond of conds) {
    if (cond.delayIndefinite) info.hasIndefinite = true;
    if (cond.delayMs !== undefined) {
      if (info.delayMs === undefined || cond.delayMs < info.delayMs) {
        info.delayMs = cond.delayMs;
      }
    }
    if (info.targetNodeId === undefined && cond.targetNodeId !== undefined) {
      info.targetNodeId = cond.targetNodeId;
    }
  }
  return info;
}

function parseTarget(tgtEl: XmlElement | undefined): ParsedTarget {
  if (!tgtEl) return { kind: "none" };
  for (const child of elementChildren(tgtEl)) {
    if (child.local === "spTgt") {
      const out: ParsedTarget = { kind: "sp" };
      const spid = trimmedAttr(child, "spid");
      if (spid !== undefined) out.nodeId = spid;
      const pRg = findDescendant(child, "pRg", 4);
      const range = parseParagraphRange(pRg);
      if (range.start !== undefined) out.paragraphStart = range.start;
      if (range.end !== undefined) out.paragraphEnd = range.end;
      return out;
    }
    if (child.local === "sldTgt") return { kind: "sld" };
    if (child.local === "sndTgt") return { kind: "snd" };
    if (child.local === "inkTgt") return { kind: "ink" };
  }
  return { kind: "unknown" };
}

function mapBuildKind(build: string | undefined): string {
  if (build === undefined) return "all";
  const lower = build.trim().toLowerCase();
  switch (lower) {
    case "":
    case "whole":
    case "all":
    case "allatonce":
      return "all";
    case "p":
    case "para":
    case "paragraph":
      return "p";
    case "word":
    case "byword":
      return "word";
    case "letter":
    case "byletter":
    case "char":
      return "letter";
    case "cust":
    case "custom":
      return "custom";
    default:
      return lower;
  }
}

function parseBuildList(bldLst: XmlElement, state: ParserState): void {
  for (const el of elementChildren(bldLst)) {
    const local = el.local;
    if (local === "bldAsOne") {
      const spid = trimmedAttr(el, "spid");
      if (spid !== undefined) {
        state.buildEntries.push({ spid, kind: "all", grpId: trimmedAttr(el, "grpId") });
      } else if (state.buildEntries.length > 0) {
        const last = state.buildEntries[state.buildEntries.length - 1];
        if (last) last.kind = "all";
      }
      continue;
    }
    let kind: string;
    if (local === "bldP") {
      kind = childNamed(el, "bldAsOne")
        ? "all"
        : mapBuildKind(trimmedAttr(el, "build"));
    } else if (local === "bldGraphic") {
      kind = "graphic";
    } else if (local === "bldDgm") {
      kind = "diagram";
    } else if (local === "bldChart" || local === "bldOleChart") {
      kind = "chart";
    } else if (local === "bldTitle") {
      kind = "title";
    } else if (local.startsWith("bld")) {
      kind = local.slice(3).toLowerCase() || "all";
    } else {
      continue;
    }
    const entry: TextBuildEntry = { kind };
    const spid = trimmedAttr(el, "spid");
    if (spid !== undefined) entry.spid = spid;
    const grpId = trimmedAttr(el, "grpId");
    if (grpId !== undefined) entry.grpId = grpId;
    const pRg = findDescendant(el, "pRg", 3);
    const range = parseParagraphRange(pRg);
    if (range.start !== undefined) entry.paragraphStart = range.start;
    if (range.end !== undefined) entry.paragraphEnd = range.end;
    state.buildEntries.push(entry);
  }
}

function findBuildEntry(
  state: ParserState,
  spid: string,
  grpId: string | undefined,
): TextBuildEntry | undefined {
  const matches = state.buildEntries.filter((e) => e.spid === spid);
  if (matches.length === 0) return undefined;
  if (grpId !== undefined) {
    const exact = matches.find((e) => e.grpId === grpId);
    if (exact) return exact;
  }
  const zero = matches.find((e) => e.grpId === undefined || e.grpId === "0");
  return zero ?? matches[0];
}

// ---------------------------------------------------------------------------
// Trigger / effect context
// ---------------------------------------------------------------------------

function triggerFromNodeType(
  nodeType: string | undefined,
): AnimationTrigger | undefined {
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

function mergeEffect(
  parent: EffectContext | undefined,
  cTn: XmlElement | undefined,
): EffectContext | undefined {
  if (!cTn) return parent;
  const nodeType = trimmedAttr(cTn, "nodeType");
  const presetClass = trimmedAttr(cTn, "presetClass");
  const presetIdRaw = trimmedAttr(cTn, "presetID");
  const presetSubtypeRaw = trimmedAttr(cTn, "presetSubtype");
  const grpId = trimmedAttr(cTn, "grpId");
  const hasPreset =
    presetClass !== undefined ||
    presetIdRaw !== undefined ||
    presetSubtypeRaw !== undefined;
  const isEffect =
    (nodeType !== undefined && EFFECT_NODE_TYPES.has(nodeType)) || hasPreset;
  if (!isEffect) {
    if (grpId !== undefined && grpId !== parent?.grpId) {
      return { ...(parent ?? {}), grpId };
    }
    return parent;
  }
  const preset: NonNullable<AnimationTrack["preset"]> = {};
  const cls = presetClass ?? parent?.preset?.class;
  if (cls !== undefined) preset.class = cls;
  const id = integerAttr(cTn, "presetID") ?? parent?.preset?.id;
  if (id !== undefined) preset.id = id;
  const subtype =
    integerAttr(cTn, "presetSubtype") ?? parent?.preset?.subtype;
  if (subtype !== undefined) preset.subtype = subtype;
  const nt = nodeType ?? parent?.preset?.nodeType;
  if (nt !== undefined) preset.nodeType = nt;
  return {
    preset,
    trigger: triggerFromNodeType(nodeType) ?? parent?.trigger,
    grpId: grpId ?? parent?.grpId,
    nodeType: nodeType ?? parent?.nodeType,
    timing: readInheritedTiming(cTn, parent?.timing),
  };
}

/**
 * Effect wrappers (`p:cTn nodeType="withEffect" repeatCount="..."`) carry
 * repeat / autoRev / accel / decel / fill / restart for the whole effect,
 * while the individual behavior `p:cBhvr/p:cTn` only carries dur/delay.
 * These are inherited by behaviors that do not override them.
 */
function readInheritedTiming(
  cTn: XmlElement,
  parent: InheritedTiming | undefined,
): InheritedTiming | undefined {
  const t: InheritedTiming = { ...(parent ?? {}) };
  const accelRaw = trimmedAttr(cTn, "accel");
  if (accelRaw !== undefined) {
    const n = Number(accelRaw);
    if (Number.isFinite(n)) t.accel = Math.max(0, Math.min(1, n / 100000));
  }
  const decelRaw = trimmedAttr(cTn, "decel");
  if (decelRaw !== undefined) {
    const n = Number(decelRaw);
    if (Number.isFinite(n)) t.decel = Math.max(0, Math.min(1, n / 100000));
  }
  const repeatRaw = trimmedAttr(cTn, "repeatCount");
  if (repeatRaw !== undefined) {
    if (repeatRaw === "indefinite") {
      t.repeatCount = "indefinite";
    } else {
      const n = Number(repeatRaw);
      if (Number.isFinite(n) && n > 0) {
        t.repeatCount = n >= REPEAT_UNTIL_END_SENTINEL ? "indefinite" : n;
      }
    }
  }
  const repeatDurRaw = trimmedAttr(cTn, "repeatDur");
  if (repeatDurRaw !== undefined && repeatDurRaw !== "indefinite") {
    const n = Number(repeatDurRaw);
    if (Number.isFinite(n) && n >= 0) {
      t.repeatDurMs = Math.min(n, MAX_DURATION_MS);
    }
  }
  const autoRevRaw = trimmedAttr(cTn, "autoRev");
  if (autoRevRaw !== undefined) {
    const on = parseOnOff(autoRevRaw);
    if (on !== undefined) t.autoReverse = on;
  }
  const fill = trimmedAttr(cTn, "fill");
  if (fill !== undefined) t.fill = fill;
  const restart = trimmedAttr(cTn, "restart");
  if (restart !== undefined) t.restart = restart;
  return Object.keys(t).length > 0 ? t : undefined;
}

function resolveTrackTrigger(
  effect: EffectContext | undefined,
  stepTrigger: "auto" | "click" | "interactive",
): AnimationTrigger {
  if (stepTrigger === "interactive") return "interactive";
  if (effect?.trigger !== undefined) return effect.trigger;
  return stepTrigger === "click" ? "click" : "auto";
}

function isEffectElement(el: XmlElement): boolean {
  if (el.local !== "par" && el.local !== "seq" && el.local !== "excl") {
    return false;
  }
  const cTn = childNamed(el, "cTn");
  if (!cTn) return false;
  const nodeType = trimmedAttr(cTn, "nodeType");
  if (nodeType !== undefined && EFFECT_NODE_TYPES.has(nodeType)) return true;
  return (
    trimmedAttr(cTn, "presetClass") !== undefined ||
    trimmedAttr(cTn, "presetID") !== undefined
  );
}

function classifyMainStep(el: XmlElement): "auto" | "click" | "interactive" {
  const cTn = childNamed(el, "cTn");
  if (!cTn) return "auto";
  const nodeType = trimmedAttr(cTn, "nodeType");
  if (nodeType === "interactiveSeq") return "interactive";
  if (nodeType === "clickPar" || nodeType === "clickEffect") return "click";
  if (
    nodeType === "withGroup" ||
    nodeType === "withEffect" ||
    nodeType === "afterGroup" ||
    nodeType === "afterEffect"
  ) {
    return "auto";
  }
  const info = readCondInfo(cTn, "stCondLst");
  if (
    info.conds.some(
      (c) => c.evt !== undefined && CLICK_EVENTS.has(c.evt),
    )
  ) {
    return "click";
  }
  if (!info.hasIndefinite) return "auto";
  if (info.conds.some((c) => !c.delayIndefinite)) return "auto";
  return "click";
}

function stepTriggerNodeId(el: XmlElement): string | undefined {
  const cTn = childNamed(el, "cTn");
  if (!cTn) return undefined;
  const info = readCondInfo(cTn, "stCondLst");
  for (const cond of info.conds) {
    if (
      cond.evt !== undefined &&
      CLICK_EVENTS.has(cond.evt) &&
      cond.targetNodeId !== undefined
    ) {
      return cond.targetNodeId;
    }
  }
  return info.targetNodeId;
}

// ---------------------------------------------------------------------------
// Behavior timing / values / colors
// ---------------------------------------------------------------------------

function readBehaviorTiming(
  cTn: XmlElement | undefined,
  state: ParserState,
  label: string,
  inherited?: InheritedTiming,
): BehaviorTiming {
  let delayMs = 0;
  let delayPresent = false;
  let durationMs = 0;
  let repeatCount: number | "indefinite" | undefined;
  let repeatDurMs: number | undefined;
  let autoReverse: boolean | undefined;
  let accel: number | undefined;
  let decel: number | undefined;
  let fill: string | undefined;
  let restart: string | undefined;

  if (cTn) {
    const info = readCondInfo(cTn, "stCondLst");
    if (info.delayMs !== undefined) {
      delayPresent = true;
      delayMs = clampNumber(
        info.delayMs,
        0,
        MAX_DURATION_MS,
        state,
        `${label} delay`,
      );
    }
    const durRaw = trimmedAttr(cTn, "dur");
    if (durRaw !== undefined) {
      if (durRaw === "indefinite") {
        durationMs = 0;
      } else {
        const n = Number(durRaw);
        if (Number.isFinite(n) && n >= 0) {
          durationMs = clampNumber(
            n,
            0,
            MAX_DURATION_MS,
            state,
            `${label} dur`,
          );
        } else {
          warn(state, `invalid dur "${durRaw}" on ${label}`);
        }
      }
    } else {
      const endInfo = readCondInfo(cTn, "endCondLst");
      if (endInfo.delayMs !== undefined && endInfo.delayMs > 0) {
        durationMs = clampNumber(
          endInfo.delayMs,
          0,
          MAX_DURATION_MS,
          state,
          `${label} end delay`,
        );
      }
    }

    const repeatRaw = trimmedAttr(cTn, "repeatCount");
    if (repeatRaw !== undefined) {
      if (repeatRaw === "indefinite") {
        repeatCount = "indefinite";
      } else {
        const n = Number(repeatRaw);
        if (Number.isFinite(n) && n > 0) {
          repeatCount = n >= REPEAT_UNTIL_END_SENTINEL ? "indefinite" : n;
        } else {
          warn(state, `invalid repeatCount "${repeatRaw}" on ${label}`);
        }
      }
    } else if (inherited?.repeatCount !== undefined) {
      repeatCount = inherited.repeatCount;
    }
    const repeatDurRaw = trimmedAttr(cTn, "repeatDur");
    if (repeatDurRaw !== undefined && repeatDurRaw !== "indefinite") {
      const n = Number(repeatDurRaw);
      if (Number.isFinite(n) && n >= 0) {
        repeatDurMs = clampNumber(
          n,
          0,
          MAX_DURATION_MS,
          state,
          `${label} repeatDur`,
        );
      } else {
        warn(state, `invalid repeatDur "${repeatDurRaw}" on ${label}`);
      }
    } else if (inherited?.repeatDurMs !== undefined) {
      repeatDurMs = inherited.repeatDurMs;
    }
    const autoRevRaw = trimmedAttr(cTn, "autoRev");
    if (autoRevRaw !== undefined) {
      const on = parseOnOff(autoRevRaw);
      if (on !== undefined) autoReverse = on;
    } else if (inherited?.autoReverse !== undefined) {
      autoReverse = inherited.autoReverse;
    }
    accel =
      parseFixedFraction(trimmedAttr(cTn, "accel"), state, label) ??
      inherited?.accel;
    decel =
      parseFixedFraction(trimmedAttr(cTn, "decel"), state, label) ??
      inherited?.decel;
    fill = trimmedAttr(cTn, "fill") ?? inherited?.fill;
    restart = trimmedAttr(cTn, "restart") ?? inherited?.restart;
  } else if (inherited) {
    repeatCount = inherited.repeatCount;
    repeatDurMs = inherited.repeatDurMs;
    autoReverse = inherited.autoReverse;
    accel = inherited.accel;
    decel = inherited.decel;
    fill = inherited.fill;
    restart = inherited.restart;
  }

  const effectiveDurationMs = computeEffectiveDuration(
    durationMs,
    repeatCount,
    repeatDurMs,
    autoReverse,
    state,
  );
  const timing: BehaviorTiming = {
    delayMs,
    delayPresent,
    durationMs,
    effectiveDurationMs,
  };
  if (repeatCount !== undefined) timing.repeatCount = repeatCount;
  if (repeatDurMs !== undefined) timing.repeatDurMs = repeatDurMs;
  if (autoReverse !== undefined) timing.autoReverse = autoReverse;
  if (accel !== undefined) timing.accel = accel;
  if (decel !== undefined) timing.decel = decel;
  if (fill !== undefined) timing.fill = fill;
  if (restart !== undefined) timing.restart = restart;
  return timing;
}

function parseFixedFraction(
  raw: string | undefined,
  state: ParserState,
  label: string,
): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    warn(state, `invalid percentage "${raw}" on ${label}`);
    return undefined;
  }
  const f = n / 100000;
  if (f < 0 || f > 1) {
    warn(state, `percentage "${raw}" clamped to 0..1 on ${label}`);
    return Math.max(0, Math.min(1, f));
  }
  return f;
}

function computeEffectiveDuration(
  durationMs: number,
  repeatCount: number | "indefinite" | undefined,
  repeatDurMs: number | undefined,
  autoReverse: boolean | undefined,
  state: ParserState,
): number {
  if (durationMs <= 0) return 0;
  const one = durationMs * (autoReverse === true ? 2 : 1);
  let total: number;
  if (repeatCount === "indefinite") {
    total = repeatDurMs !== undefined ? repeatDurMs : one;
  } else {
    const count = repeatCount === undefined ? 1 : Math.max(0, repeatCount);
    total = one * count;
  }
  if (repeatDurMs !== undefined) total = Math.min(total, repeatDurMs);
  if (!Number.isFinite(total)) total = MAX_EFFECTIVE_TRACK_MS;
  if (total > MAX_EFFECTIVE_TRACK_MS) {
    warn(
      state,
      `effective duration clamped to ${MAX_EFFECTIVE_TRACK_MS} ms`,
    );
    total = MAX_EFFECTIVE_TRACK_MS;
  }
  return Math.max(0, total);
}

function applyTimingFields(
  track: AnimationTrack,
  timing: BehaviorTiming,
): void {
  if (timing.delayPresent || timing.delayMs > 0) {
    track.delayMs = roundMs(timing.delayMs);
  }
  if (timing.accel !== undefined) track.accel = timing.accel;
  if (timing.decel !== undefined) track.decel = timing.decel;
  if (timing.autoReverse !== undefined) track.autoReverse = timing.autoReverse;
  if (timing.repeatCount !== undefined) track.repeatCount = timing.repeatCount;
  if (timing.repeatDurMs !== undefined) track.repeatDurMs = timing.repeatDurMs;
  if (timing.fill !== undefined) track.fill = timing.fill;
  if (timing.restart !== undefined) track.restart = timing.restart;
}

function parseTypedValue(container: XmlElement | undefined): AnimationValue | undefined {
  if (!container) return undefined;
  const child = elementChildren(container)[0];
  if (!child) return undefined;
  switch (child.local) {
    case "strVal": {
      const val = attr(child, "val");
      return val ?? "";
    }
    case "fltVal": {
      const val = trimmedAttr(child, "val");
      if (val === undefined) return undefined;
      const n = Number(val);
      return Number.isFinite(n) ? n : undefined;
    }
    case "intVal": {
      const val = trimmedAttr(child, "val");
      if (val === undefined) return undefined;
      const n = Number(val);
      return Number.isFinite(n) ? Math.trunc(n) : undefined;
    }
    case "boolVal": {
      const raw = trimmedAttr(child, "val");
      if (raw === undefined) return undefined;
      const lower = raw.toLowerCase();
      if (lower === "1" || lower === "true") return true;
      if (lower === "0" || lower === "false") return false;
      return undefined;
    }
    case "clrVal":
      return parseColorFrom(child);
    case "pt":
      return parsePointPercent(child);
    default:
      if (COLOR_LOCALS.has(child.local)) return parseColorElement(child);
      return undefined;
  }
}

function parseTavLst(
  tavLst: XmlElement | undefined,
  durationMs: number,
  state: ParserState,
): AnimationKeyframe[] {
  if (!tavLst) return [];
  const out: AnimationKeyframe[] = [];
  for (const tav of childrenNamed(tavLst, "tav")) {
    if (out.length >= MAX_KEYFRAMES) {
      warn(state, "animation keyframes truncated");
      break;
    }
    const tmRaw = trimmedAttr(tav, "tm");
    if (tmRaw === undefined) {
      warn(state, "p:tav is missing tm");
      continue;
    }
    if (tmRaw.toLowerCase() === "indefinite") {
      warn(state, 'p:tav tm="indefinite" ignored');
      continue;
    }
    const tm = Number(tmRaw);
    if (!Number.isFinite(tm)) {
      warn(state, `invalid p:tav tm "${tmRaw}"`);
      continue;
    }
    let clamped = tm;
    if (clamped < 0) clamped = 0;
    if (clamped > 100000) clamped = 100000;
    if (clamped !== tm) warn(state, "p:tav tm clamped to 0..100000");
    const value = parseTypedValue(childNamed(tav, "val"));
    if (value === undefined) {
      warn(state, "p:tav has an unsupported value");
      continue;
    }
    const kf: AnimationKeyframe = {
      timeMs: roundMs((clamped / 100000) * durationMs),
      value,
    };
    if (typeof value === "string" && /ppt_[a-z]/i.test(value)) {
      kf.formula = value;
    }
    out.push(kf);
  }
  out.sort((a, b) => a.timeMs - b.timeMs);
  return out;
}

function parseAlpha(el: XmlElement): number | undefined {
  const alpha = childNamed(el, "alpha");
  const val = finiteNumberAttr(alpha, "val");
  if (val === undefined) return undefined;
  return Math.max(0, Math.min(1, val / 100000));
}

function parseSrgbHex(
  hex: string,
  alpha = 1,
): [number, number, number, number] | undefined {
  const h = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(h)) {
    return [
      Number.parseInt(h.slice(0, 2), 16),
      Number.parseInt(h.slice(2, 4), 16),
      Number.parseInt(h.slice(4, 6), 16),
      alpha,
    ];
  }
  if (/^[0-9a-fA-F]{3}$/.test(h)) {
    const r = h.charAt(0);
    const g = h.charAt(1);
    const b = h.charAt(2);
    return [
      Number.parseInt(r + r, 16),
      Number.parseInt(g + g, 16),
      Number.parseInt(b + b, 16),
      alpha,
    ];
  }
  return undefined;
}

function parseColorElement(el: XmlElement): AnimationValue | undefined {
  switch (el.local) {
    case "srgbClr": {
      const val = trimmedAttr(el, "val");
      if (val === undefined) return undefined;
      return parseSrgbHex(val, parseAlpha(el) ?? 1);
    }
    case "scrgbClr": {
      const r = finiteNumberAttr(el, "r");
      const g = finiteNumberAttr(el, "g");
      const b = finiteNumberAttr(el, "b");
      if (r === undefined || g === undefined || b === undefined) {
        return undefined;
      }
      const toByte = (v: number): number =>
        Math.max(0, Math.min(255, Math.round((v / 100000) * 255)));
      return [toByte(r), toByte(g), toByte(b), parseAlpha(el) ?? 1];
    }
    case "schemeClr": {
      const val = trimmedAttr(el, "val");
      return val === undefined ? undefined : `scheme:${val}`;
    }
    case "prstClr": {
      const val = trimmedAttr(el, "val");
      return val === undefined ? undefined : `preset:${val}`;
    }
    case "sysClr": {
      const last = trimmedAttr(el, "lastClr");
      if (last !== undefined) {
        const parsed = parseSrgbHex(last, parseAlpha(el) ?? 1);
        if (parsed) return parsed;
      }
      const val = trimmedAttr(el, "val");
      return val === undefined ? undefined : `system:${val}`;
    }
    default:
      return undefined;
  }
}

function parseColorFrom(container: XmlElement | undefined): AnimationValue | undefined {
  if (!container) return undefined;
  const child = elementChildren(container)[0];
  if (!child) return undefined;
  if (COLOR_LOCALS.has(child.local)) return parseColorElement(child);
  return undefined;
}

/** p:animScale / p:pt values are 100000-based percentages -> fractions. */
function parsePointPercent(el: XmlElement | undefined): AnimationValue | undefined {
  if (!el) return undefined;
  let pt: XmlElement | undefined = el;
  if (trimmedAttr(el, "x") === undefined || trimmedAttr(el, "y") === undefined) {
    pt = childNamed(el, "pt");
  }
  if (!pt) return undefined;
  const x = finiteNumberAttr(pt, "x");
  const y = finiteNumberAttr(pt, "y");
  if (x === undefined || y === undefined) return undefined;
  return { x: x / 100000, y: y / 100000 };
}

/** ST_Angle is 1/60000 degree. */
function parseAngleAttr(
  el: XmlElement,
  name: string,
  state: ParserState,
): AnimationValue | undefined {
  const n = finiteNumberAttr(el, name);
  if (n === undefined) {
    if (trimmedAttr(el, name) !== undefined) {
      warn(state, `invalid angle "${attr(el, name)}" on p:animRot`);
    }
    return undefined;
  }
  return n / 60000;
}

// ---------------------------------------------------------------------------
// Motion paths
// ---------------------------------------------------------------------------

type PathOp =
  | { type: "M"; x: number; y: number }
  | { type: "L"; x: number; y: number }
  | {
      type: "C";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      x: number;
      y: number;
    }
  | { type: "Z" };

function tokenizePath(path: string): string[] | undefined {
  const leftovers = path.replace(/[a-zA-Z0-9.,+\-\s]/g, "");
  if (leftovers !== "") return undefined;
  const matches = path.match(
    /[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g,
  );
  return matches ?? [];
}

function parsePathOps(
  tokens: string[],
  state: ParserState,
): PathOp[] | undefined {
  const ops: PathOp[] = [];
  let i = 0;
  let cmd: string | undefined;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  while (i < tokens.length) {
    const tok = tokens[i] ?? "";
    if (/^[a-zA-Z]$/.test(tok)) {
      cmd = tok;
      i++;
    } else if (cmd === undefined) {
      warn(state, "animMotion path must start with a command");
      return undefined;
    }
    if (cmd === undefined) continue;
    const upper = cmd.toUpperCase();
    // PowerPoint appends "E" as an end-of-path marker (e.g. "M 0 0 L .25 0 E").
    if (upper === "E") break;
    if (upper === "Z") {
      ops.push({ type: "Z" });
      cx = sx;
      cy = sy;
      cmd = undefined;
      continue;
    }
    if (upper !== "M" && upper !== "L" && upper !== "C") {
      warn(state, `unsupported animMotion path command "${cmd}"`);
      return undefined;
    }
    const arity = upper === "C" ? 6 : 2;
    if (i + arity > tokens.length) {
      warn(state, "animMotion path has missing coordinates");
      return undefined;
    }
    const nums: number[] = [];
    for (let k = 0; k < arity; k++) {
      const t = tokens[i + k] ?? "";
      if (/^[a-zA-Z]$/.test(t)) {
        warn(state, "animMotion path has missing coordinates");
        return undefined;
      }
      const n = Number(t);
      if (!Number.isFinite(n)) {
        warn(state, `invalid animMotion path number "${t}"`);
        return undefined;
      }
      nums.push(n);
    }
    i += arity;
    const rel = cmd === cmd.toLowerCase();
    if (upper === "M") {
      const x = (nums[0] ?? 0) + (rel ? cx : 0);
      const y = (nums[1] ?? 0) + (rel ? cy : 0);
      ops.push({ type: "M", x, y });
      cx = x;
      cy = y;
      sx = x;
      sy = y;
      cmd = rel ? "l" : "L";
    } else if (upper === "L") {
      const x = (nums[0] ?? 0) + (rel ? cx : 0);
      const y = (nums[1] ?? 0) + (rel ? cy : 0);
      ops.push({ type: "L", x, y });
      cx = x;
      cy = y;
    } else {
      let n0 = nums[0] ?? 0;
      let n1 = nums[1] ?? 0;
      let n2 = nums[2] ?? 0;
      let n3 = nums[3] ?? 0;
      let n4 = nums[4] ?? 0;
      let n5 = nums[5] ?? 0;
      if (rel) {
        n0 += cx;
        n1 += cy;
        n2 += cx;
        n3 += cy;
        n4 += cx;
        n5 += cy;
      }
      ops.push({ type: "C", x1: n0, y1: n1, x2: n2, y2: n3, x: n4, y: n5 });
      cx = n4;
      cy = n5;
    }
    if (ops.length > MAX_PATH_OPS) {
      warn(state, "animMotion path truncated (too many segments)");
      break;
    }
  }
  return ops;
}

function samplePath(
  ops: PathOp[],
  state: ParserState,
): Array<{ x: number; y: number }> | undefined {
  const samples: Array<{ x: number; y: number }> = [];
  let truncated = false;
  const pushSample = (x: number, y: number): void => {
    const last = samples[samples.length - 1];
    if (
      last &&
      Math.abs(last.x - x) < 1e-12 &&
      Math.abs(last.y - y) < 1e-12
    ) {
      return;
    }
    if (samples.length >= MAX_MOTION_POINTS) {
      if (!truncated) {
        truncated = true;
        warn(state, "animMotion path truncated (sample limit)");
      }
      return;
    }
    samples.push({ x, y });
  };
  let curX = 0;
  let curY = 0;
  let subX = 0;
  let subY = 0;
  for (const op of ops) {
    if (op.type === "M") {
      curX = op.x;
      curY = op.y;
      subX = op.x;
      subY = op.y;
      pushSample(curX, curY);
    } else if (op.type === "L") {
      curX = op.x;
      curY = op.y;
      pushSample(curX, curY);
    } else if (op.type === "C") {
      const x0 = curX;
      const y0 = curY;
      for (let k = 1; k <= CUBIC_SEGMENTS; k++) {
        const t = k / CUBIC_SEGMENTS;
        const mt = 1 - t;
        const mt2 = mt * mt;
        const t2 = t * t;
        const px =
          mt2 * mt * x0 +
          3 * mt2 * t * op.x1 +
          3 * mt * t2 * op.x2 +
          t2 * t * op.x;
        const py =
          mt2 * mt * y0 +
          3 * mt2 * t * op.y1 +
          3 * mt * t2 * op.y2 +
          t2 * t * op.y;
        pushSample(px, py);
      }
      curX = op.x;
      curY = op.y;
    } else {
      curX = subX;
      curY = subY;
      pushSample(curX, curY);
    }
  }
  if (samples.length === 0) return undefined;
  return samples;
}

function buildMotionPath(
  el: XmlElement,
  durationMs: number,
  state: ParserState,
): MotionPathPoint[] | undefined {
  const pathRaw = attr(el, "path");
  if (pathRaw === undefined || pathRaw.trim() === "") {
    warn(state, "animMotion has no path; track skipped");
    return undefined;
  }
  const mode = trimmedAttr(el, "pathEditMode");
  if (mode !== undefined && mode !== "relative") {
    warn(state, `animMotion pathEditMode "${mode}" treated as relative offsets`);
  }
  const tokens = tokenizePath(pathRaw);
  if (tokens === undefined) {
    warn(state, "animMotion path contains unsupported characters; track skipped");
    return undefined;
  }
  if (tokens.length === 0) {
    warn(state, "animMotion path is empty; track skipped");
    return undefined;
  }
  const ops = parsePathOps(tokens, state);
  if (ops === undefined) return undefined;
  const samples = samplePath(ops, state);
  if (samples === undefined) {
    warn(state, "animMotion path produced no points; track skipped");
    return undefined;
  }
  const cumulative: number[] = [0];
  for (let k = 1; k < samples.length; k++) {
    const a = samples[k - 1];
    const b = samples[k];
    const prev = cumulative[k - 1] ?? 0;
    if (!a || !b) {
      cumulative.push(prev);
      continue;
    }
    cumulative.push(prev + Math.hypot(b.x - a.x, b.y - a.y));
  }
  const total = cumulative[cumulative.length - 1] ?? 0;
  const duration = Math.max(0, durationMs);
  const points: MotionPathPoint[] = [];
  for (let k = 0; k < samples.length; k++) {
    const sample = samples[k];
    if (!sample) continue;
    let frac: number;
    if (total > 0) {
      frac = (cumulative[k] ?? 0) / total;
    } else {
      frac = samples.length > 1 ? k / (samples.length - 1) : 0;
    }
    points.push({
      timeMs: roundMs(frac * duration),
      dx: sample.x,
      dy: sample.y,
    });
  }
  const lastPoint = points[points.length - 1];
  if (lastPoint && total > 0) lastPoint.timeMs = roundMs(duration);
  return points;
}

// ---------------------------------------------------------------------------
// Behavior parsing
// ---------------------------------------------------------------------------

function classifyAnimEffect(
  filter: string | undefined,
  state: ParserState,
): { kind: string; direction?: string } {
  if (filter === undefined) {
    warn(state, "p:animEffect has no filter");
    return { kind: "unknown" };
  }
  const open = filter.indexOf("(");
  const base = (open === -1 ? filter : filter.slice(0, open))
    .trim()
    .toLowerCase();
  let direction: string | undefined;
  if (open !== -1) {
    const close = filter.lastIndexOf(")");
    direction = (
      close > open ? filter.slice(open + 1, close) : filter.slice(open + 1)
    ).trim();
    if (direction === "") direction = undefined;
  }
  if (base === "fade") return { kind: "fade", direction };
  if (
    base === "slide" ||
    base === "crawl" ||
    base === "peek" ||
    base === "stretch"
  ) {
    return { kind: "slide", direction };
  }
  if (MASK_EFFECT_BASES.has(base)) return { kind: "wipe", direction };
  warn(state, `unsupported animEffect filter "${filter}"`);
  return { kind: "unknown", direction };
}

function readAttrNames(cBhvr: XmlElement | undefined): string[] {
  const out: string[] = [];
  const lst = childNamed(cBhvr, "attrNameLst");
  for (const nameEl of childrenNamed(lst, "attrName")) {
    const text = textContent(nameEl).trim();
    if (text !== "") out.push(text);
  }
  return out;
}

function applyTextBuildAndGroup(
  track: AnimationTrack,
  target: ParsedTarget,
  effect: EffectContext | undefined,
  state: ParserState,
): void {
  const spid = target.nodeId;
  const effectGroup = effect?.grpId;
  const entry =
    spid !== undefined ? findBuildEntry(state, spid, effectGroup) : undefined;
  const groupId = effectGroup ?? entry?.grpId;
  if (groupId !== undefined) track.groupId = groupId;
  const hasTargetRange =
    target.paragraphStart !== undefined || target.paragraphEnd !== undefined;
  if (!entry && !hasTargetRange) return;
  const paragraphStart = target.paragraphStart ?? entry?.paragraphStart;
  const paragraphEnd = target.paragraphEnd ?? entry?.paragraphEnd;
  const textBuild: AnimationTextBuild = { kind: entry?.kind ?? "p" };
  if (groupId !== undefined) textBuild.groupId = groupId;
  if (paragraphStart !== undefined) textBuild.paragraphStart = paragraphStart;
  if (paragraphEnd !== undefined) textBuild.paragraphEnd = paragraphEnd;
  track.textBuild = textBuild;
}

function interpretBehavior(el: XmlElement, env: WalkEnv): number {
  const state = env.state;
  if (state.trackCount >= MAX_TRACKS) {
    warn(state, "timing tree truncated (track limit)");
    return 0;
  }
  const cBhvr = childNamed(el, "cBhvr");
  const cTn = childNamed(cBhvr, "cTn") ?? childNamed(el, "cTn");
  if (!cBhvr) warn(state, `p:${el.local} has no p:cBhvr`);
  const effect = mergeEffect(env.effect, cTn);
  const timing = readBehaviorTiming(
    cTn,
    state,
    `p:${el.local}`,
    effect?.timing,
  );
  const target = parseTarget(childNamed(cBhvr, "tgtEl"));
  const attrNames = readAttrNames(cBhvr);
  const trigger = resolveTrackTrigger(effect, env.stepTrigger);
  const track: AnimationTrack = {
    id: "",
    nodeId: target.nodeId ?? "",
    kind: "unknown",
    trigger,
    stepIndex: -1,
    startMs: 0,
    durationMs: timing.durationMs,
  };
  applyTimingFields(track, timing);
  if (attrNames.length > 0) track.attrName = attrNames.join(",");
  if (effect?.preset && Object.keys(effect.preset).length > 0) {
    track.preset = { ...effect.preset };
  }
  const raw: Record<string, string> = { ...el.attrs };

  switch (el.local) {
    case "set": {
      track.kind = "set";
      const to = parseTypedValue(childNamed(el, "to"));
      if (to !== undefined) {
        track.to = to;
        if (track.attrName === "style.visibility" && typeof to === "string") {
          const lower = to.toLowerCase();
          if (lower === "visible") track.targetVisible = true;
          else if (lower === "hidden") track.targetVisible = false;
        }
      }
      break;
    }
    case "anim": {
      track.kind = "attr";
      const keyframes = parseTavLst(
        childNamed(el, "tavLst"),
        timing.durationMs,
        state,
      );
      if (keyframes.length > 0) {
        track.keyframes = keyframes;
      } else {
        const from = parseTypedValue(childNamed(el, "from"));
        if (from !== undefined) track.from = from;
        const to = parseTypedValue(childNamed(el, "to"));
        if (to !== undefined) track.to = to;
      }
      break;
    }
    case "animEffect": {
      const filter = trimmedAttr(el, "filter");
      const transition = trimmedAttr(el, "transition")?.toLowerCase();
      if (filter !== undefined) track.effect = filter;
      const cls = classifyAnimEffect(filter, state);
      track.kind = cls.kind;
      if (cls.direction !== undefined) track.direction = cls.direction;
      if (transition === "in") track.targetVisible = true;
      else if (transition === "out") track.targetVisible = false;
      else if (effect?.preset?.class === "entr") track.targetVisible = true;
      else if (effect?.preset?.class === "exit") track.targetVisible = false;
      break;
    }
    case "animMotion": {
      track.kind = "motion";
      const points = buildMotionPath(el, timing.durationMs, state);
      if (points === undefined) return 0;
      track.motionPath = points;
      break;
    }
    case "animScale": {
      track.kind = "scale";
      const from = parsePointPercent(childNamed(el, "from"));
      if (from !== undefined) track.from = from;
      const to = parsePointPercent(childNamed(el, "to"));
      if (to !== undefined) track.to = to;
      const by = parsePointPercent(childNamed(el, "by"));
      if (by !== undefined) track.by = by;
      break;
    }
    case "animRot": {
      track.kind = "rotate";
      const from = parseAngleAttr(el, "from", state);
      if (from !== undefined) track.from = from;
      const to = parseAngleAttr(el, "to", state);
      if (to !== undefined) track.to = to;
      const by = parseAngleAttr(el, "by", state);
      if (by !== undefined) track.by = by;
      break;
    }
    case "animClr": {
      track.kind = "color";
      const dir = trimmedAttr(el, "dir");
      if (dir !== undefined) track.direction = dir;
      const from = parseColorFrom(childNamed(el, "from"));
      if (from !== undefined) track.from = from;
      const to = parseColorFrom(childNamed(el, "to"));
      if (to !== undefined) track.to = to;
      const by = parseColorFrom(childNamed(el, "by"));
      if (by !== undefined) track.by = by;
      const keyframes = parseTavLst(
        childNamed(el, "tavLst"),
        timing.durationMs,
        state,
      );
      if (keyframes.length > 0) track.keyframes = keyframes;
      break;
    }
    case "cmd": {
      track.kind = "command";
      const cmd = trimmedAttr(el, "cmd");
      if (cmd !== undefined) track.command = cmd;
      break;
    }
    default:
      track.kind = "unknown";
      break;
  }

  if (Object.keys(raw).length > 0) track.raw = raw;
  applyTextBuildAndGroup(track, target, effect, state);

  track.id = `t${state.nextTrackId++}`;
  state.trackCount++;
  const relativeStartMs = env.offsetMs + timing.delayMs;
  env.collector.push({
    track,
    relativeStartMs,
    effectiveDurationMs: timing.effectiveDurationMs,
  });
  return timing.delayMs + timing.effectiveDurationMs;
}

function interpretMedia(el: XmlElement, env: WalkEnv): number {
  const state = env.state;
  if (state.trackCount >= MAX_TRACKS) {
    warn(state, "timing tree truncated (track limit)");
    return 0;
  }
  const nodeEl =
    el.local === "cMediaNode"
      ? el
      : (childNamed(el, "cMediaNode") ?? el);
  const cTn = childNamed(nodeEl, "cTn") ?? childNamed(el, "cTn");
  const effect = mergeEffect(env.effect, cTn);
  const timing = readBehaviorTiming(
    cTn,
    state,
    `p:${el.local}`,
    effect?.timing,
  );
  const tgtEl = childNamed(nodeEl, "tgtEl") ?? childNamed(el, "tgtEl");
  const target = parseTarget(tgtEl);
  const trigger = resolveTrackTrigger(effect, env.stepTrigger);
  const track: AnimationTrack = {
    id: "",
    nodeId: target.nodeId ?? "",
    kind: "media",
    trigger,
    stepIndex: -1,
    startMs: 0,
    durationMs: timing.durationMs,
  };
  applyTimingFields(track, timing);
  if (effect?.preset && Object.keys(effect.preset).length > 0) {
    track.preset = { ...effect.preset };
  }
  const raw: Record<string, string> = {};
  const mergeAttrs = (src: XmlElement | undefined): void => {
    if (!src) return;
    for (const [key, value] of Object.entries(src.attrs)) raw[key] = value;
  };
  mergeAttrs(el);
  if (nodeEl !== el) mergeAttrs(nodeEl);
  for (const child of elementChildren(tgtEl)) {
    if (child.local === "sndTgt") mergeAttrs(child);
  }
  if (Object.keys(raw).length > 0) track.raw = raw;
  track.id = `t${state.nextTrackId++}`;
  state.trackCount++;
  env.collector.push({
    track,
    relativeStartMs: env.offsetMs + timing.delayMs,
    effectiveDurationMs: timing.effectiveDurationMs,
  });
  return timing.delayMs + timing.effectiveDurationMs;
}

// ---------------------------------------------------------------------------
// Tree interpretation
// ---------------------------------------------------------------------------

function interpretSubTnLst(sub: XmlElement, env: WalkEnv): void {
  for (const child of elementChildren(sub)) {
    interpretNode(child, env);
  }
}

function interpretNode(el: XmlElement, env: WalkEnv): number {
  if (env.skip?.has(el)) return 0;
  const state = env.state;
  if (env.depth > MAX_DEPTH) {
    warn(state, "timing tree truncated (depth limit)");
    return 0;
  }
  if (state.visits >= MAX_VISITED) {
    warn(state, "timing tree truncated (node limit)");
    return 0;
  }
  if (state.visited.has(el)) return 0;
  state.visited.add(el);
  state.visits++;

  switch (el.local) {
    case "par":
    case "excl":
      return interpretPar(el, env);
    case "seq":
      return interpretSeq(el, env);
    case "childTnLst":
    case "tnLst":
      return interpretParallel(elementChildren(el), env);
    case "set":
    case "anim":
    case "animEffect":
    case "animMotion":
    case "animScale":
    case "animRot":
    case "animClr":
    case "cmd":
      return interpretBehavior(el, env);
    case "audio":
    case "video":
    case "cMediaNode":
      return interpretMedia(el, env);
    case "bldLst":
    case "extLst":
    case "cTn":
    case "cBhvr":
    case "stCondLst":
    case "endCondLst":
    case "prevCondLst":
    case "nextCondLst":
    case "endSync":
    case "iterate":
    case "subTnLst":
    case "tgtEl":
    case "cond":
    case "tn":
    case "rtn":
      return 0;
    default: {
      const looksLikeBehavior = elementChildren(el).some(
        (c) => c.local === "cBhvr" || c.local === "cTn",
      );
      warn(
        state,
        looksLikeBehavior
          ? `unsupported behavior p:${el.local}`
          : `unsupported timing element p:${el.local}`,
      );
      return 0;
    }
  }
}

function interpretPar(el: XmlElement, env: WalkEnv): number {
  const cTn = childNamed(el, "cTn");
  const cond = readCondInfo(cTn, "stCondLst");
  const delay = cond.delayMs ?? 0;
  const childEnv: WalkEnv = {
    ...env,
    offsetMs: env.offsetMs + delay,
    depth: env.depth + 1,
    effect: mergeEffect(env.effect, cTn),
  };
  const childList =
    childNamed(cTn, "childTnLst") ?? childNamed(el, "childTnLst");
  const dur = childList
    ? interpretParallel(elementChildren(childList), childEnv)
    : 0;
  const sub = childNamed(cTn, "subTnLst") ?? childNamed(el, "subTnLst");
  if (sub) interpretSubTnLst(sub, childEnv);
  return delay + dur;
}

function interpretSeq(el: XmlElement, env: WalkEnv): number {
  const cTn = childNamed(el, "cTn");
  const cond = readCondInfo(cTn, "stCondLst");
  const delay = cond.delayMs ?? 0;
  const childEnv: WalkEnv = {
    ...env,
    offsetMs: env.offsetMs + delay,
    depth: env.depth + 1,
    effect: mergeEffect(env.effect, cTn),
  };
  const childList =
    childNamed(cTn, "childTnLst") ?? childNamed(el, "childTnLst");
  let cursor = 0;
  if (childList) {
    for (const child of elementChildren(childList)) {
      if (env.skip?.has(child)) continue;
      const d = interpretNode(child, {
        ...childEnv,
        offsetMs: childEnv.offsetMs + cursor,
      });
      cursor += d;
    }
  }
  const sub = childNamed(cTn, "subTnLst") ?? childNamed(el, "subTnLst");
  if (sub) interpretSubTnLst(sub, childEnv);
  return delay + cursor;
}

function interpretParallel(children: XmlElement[], env: WalkEnv): number {
  let maxEnd = env.offsetMs;
  let prevStart: number | undefined;
  let prevEnd: number | undefined;
  for (const child of children) {
    if (env.skip?.has(child)) continue;
    const effectNode = isEffectElement(child);
    let start = env.offsetMs;
    if (effectNode) {
      const cTn = childNamed(child, "cTn");
      const nodeType = trimmedAttr(cTn, "nodeType");
      const info = readCondInfo(cTn, "stCondLst");
      const explicitDelay = info.delayMs ?? 0;
      const indefiniteOnly = info.hasIndefinite && info.delayMs === undefined;
      if (
        nodeType === "afterEffect" &&
        explicitDelay === 0 &&
        !indefiniteOnly &&
        prevEnd !== undefined
      ) {
        start = prevEnd;
      } else if (
        nodeType === "withEffect" &&
        explicitDelay === 0 &&
        !indefiniteOnly &&
        prevStart !== undefined
      ) {
        start = prevStart;
      }
    }
    const dur = interpretNode(child, { ...env, offsetMs: start });
    const end = start + dur;
    if (end > maxEnd) maxEnd = end;
    if (effectNode) {
      prevStart = start;
      prevEnd = end;
    }
  }
  return Math.max(0, maxEnd - env.offsetMs);
}

// ---------------------------------------------------------------------------
// Top-level orchestration
// ---------------------------------------------------------------------------

function resolveTimingElement(root: XmlElement): XmlElement | undefined {
  if (root.local === "timing") return root;
  return childNamed(root, "timing");
}

interface SeqRef {
  el: XmlElement;
  cTn: XmlElement;
}

function findTimingSequences(
  tnLst: XmlElement,
  state: ParserState,
): { main: SeqRef[]; interactive: SeqRef[] } {
  const main: SeqRef[] = [];
  const interactive: SeqRef[] = [];
  const stack: Array<{ el: XmlElement; depth: number }> = [
    { el: tnLst, depth: 0 },
  ];
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    if (item.depth > MAX_DEPTH * 2 || visited >= MAX_VISITED) {
      warn(state, "timing tree truncated (depth/node limit)");
      break;
    }
    visited++;
    const el = item.el;
    if (el.local === "seq" || el.local === "par") {
      const cTn = childNamed(el, "cTn");
      const nodeType = trimmedAttr(cTn, "nodeType");
      if (cTn && nodeType === "mainSeq") main.push({ el, cTn });
      else if (cTn && nodeType === "interactiveSeq") {
        interactive.push({ el, cTn });
      }
    }
    const kids = elementChildren(el);
    for (let i = kids.length - 1; i >= 0; i--) {
      const child = kids[i];
      if (child) stack.push({ el: child, depth: item.depth + 1 });
    }
  }
  return { main, interactive };
}

function stepDuration(pending: PendingTrack[]): number {
  let max = 0;
  for (const p of pending) {
    const end = p.relativeStartMs + p.effectiveDurationMs;
    if (end > max) max = end;
  }
  return max;
}

function emptyTimeline(slideIndex: number, warnings: string[] = []): SlideTimeline {
  return {
    slideIndex,
    hasAnimations: false,
    durationMs: 0,
    tracks: [],
    steps: [],
    warnings,
  };
}

function parseSlideTimelineInternal(
  root: XmlElement,
  slideIndex: number,
): SlideTimeline {
  const state: ParserState = {
    warnings: [],
    warningSet: new Set(),
    warningsSuppressed: false,
    visited: new Set(),
    visits: 0,
    trackCount: 0,
    nextTrackId: 0,
    buildEntries: [],
  };

  const timingEl = resolveTimingElement(root);
  if (!timingEl) return emptyTimeline(slideIndex);

  const bldLst = childNamed(timingEl, "bldLst");
  if (bldLst) parseBuildList(bldLst, state);

  const tnLst = childNamed(timingEl, "tnLst");
  if (!tnLst) {
    const unexpected = elementChildren(timingEl).filter(
      (c) => c.local !== "bldLst" && c.local !== "extLst",
    );
    if (unexpected.length > 0) {
      warn(
        state,
        `timing element has no tnLst (ignored p:${unexpected[0]?.local})`,
      );
    }
    return emptyTimeline(slideIndex, state.warnings);
  }

  const seqs = findTimingSequences(tnLst, state);
  const skip = new Set<XmlElement>();
  for (const ref of seqs.main) skip.add(ref.el);
  for (const ref of seqs.interactive) skip.add(ref.el);

  const steps: StepDraft[] = [];
  const autoTracks: PendingTrack[] = [];
  let nextIndex = 0;
  let cursor = 0;
  let anyClick = false;
  let scheduleClamped = false;
  const advanceCursor = (value: number): number => {
    if (!Number.isFinite(value) || value < 0) return cursor;
    if (value > MAX_TIMELINE_MS) {
      if (!scheduleClamped) {
        scheduleClamped = true;
        warn(state, `timeline schedule clamped to ${MAX_TIMELINE_MS} ms`);
      }
      return MAX_TIMELINE_MS;
    }
    return value;
  };

  // Main sequence click/auto groups, chained sequentially.
  for (const ref of seqs.main) {
    const childList =
      childNamed(ref.cTn, "childTnLst") ?? childNamed(ref.el, "childTnLst");
    if (!childList) continue;
    for (const groupEl of elementChildren(childList)) {
      const trigger = classifyMainStep(groupEl);
      const triggerNodeId =
        trigger === "click" ? stepTriggerNodeId(groupEl) : undefined;
      const collector: PendingTrack[] = [];
      const env: WalkEnv = {
        state,
        collector,
        offsetMs: 0,
        depth: 0,
        stepTrigger: trigger,
        skip,
      };
      interpretNode(groupEl, env);
      if (collector.length === 0) continue;
      const duration = stepDuration(collector);
      if (trigger === "auto" && !anyClick) {
        for (const pending of collector) {
          autoTracks.push({
            ...pending,
            relativeStartMs: cursor + pending.relativeStartMs,
          });
        }
        cursor = advanceCursor(cursor + duration);
      } else {
        if (trigger === "click") anyClick = true;
        const step: StepDraft = {
          index: nextIndex++,
          trigger,
          startMs: cursor,
          pending: collector,
        };
        if (triggerNodeId !== undefined) step.triggerNodeId = triggerNodeId;
        steps.push(step);
        cursor = advanceCursor(cursor + duration);
      }
    }
  }

  // Interactive sequences: appended after the main schedule as deterministic
  // shape-triggered steps.
  for (const ref of seqs.interactive) {
    const info = readCondInfo(ref.cTn, "stCondLst");
    let triggerNodeId: string | undefined;
    for (const cond of info.conds) {
      if (
        cond.evt !== undefined &&
        CLICK_EVENTS.has(cond.evt) &&
        cond.targetNodeId !== undefined
      ) {
        triggerNodeId = cond.targetNodeId;
        break;
      }
    }
    if (triggerNodeId === undefined) triggerNodeId = info.targetNodeId;
    const collector: PendingTrack[] = [];
    const env: WalkEnv = {
      state,
      collector,
      offsetMs: info.delayMs ?? 0,
      depth: 0,
      stepTrigger: "interactive",
      skip,
    };
    const childList =
      childNamed(ref.cTn, "childTnLst") ?? childNamed(ref.el, "childTnLst");
    if (childList) {
      interpretParallel(elementChildren(childList), env);
    }
    const sub = childNamed(ref.cTn, "subTnLst") ?? childNamed(ref.el, "subTnLst");
    if (sub) interpretSubTnLst(sub, env);
    if (collector.length === 0) continue;
    const duration = stepDuration(collector);
    const step: StepDraft = {
      index: nextIndex++,
      trigger: "interactive",
      startMs: cursor,
      pending: collector,
    };
    if (triggerNodeId !== undefined) step.triggerNodeId = triggerNodeId;
    steps.push(step);
    cursor = advanceCursor(cursor + duration);
  }

  // Leftover timing content outside main/interactive sequences: root-level
  // media nodes, slide narration, and exotic/malformed trees.
  const leftoverCollector: PendingTrack[] = [];
  const leftoverEnv: WalkEnv = {
    state,
    collector: leftoverCollector,
    offsetMs: 0,
    depth: 0,
    stepTrigger: "auto",
    skip,
  };
  interpretNode(tnLst, leftoverEnv);
  for (const pending of leftoverCollector) autoTracks.push(pending);

  if (autoTracks.length > 0) {
    steps.unshift({
      index: -1,
      trigger: "auto",
      startMs: 0,
      pending: autoTracks,
    });
  }

  // Finalize absolute times, steps and tracks.
  const finalSteps: TimelineStep[] = [];
  const tracks: AnimationTrack[] = [];
  let maxEnd = 0;
  let timelineClamped = false;
  for (const draft of steps) {
    const trackIds: string[] = [];
    let durationMs = 0;
    const stepStart = Math.max(0, Math.min(draft.startMs, MAX_TIMELINE_MS));
    for (const pending of draft.pending) {
      let absStart = stepStart + pending.relativeStartMs;
      if (!Number.isFinite(absStart) || absStart < 0) absStart = 0;
      if (absStart > MAX_TIMELINE_MS) {
        absStart = MAX_TIMELINE_MS;
        if (!timelineClamped) {
          timelineClamped = true;
          warn(state, `timeline duration clamped to ${MAX_TIMELINE_MS} ms`);
        }
      }
      pending.track.startMs = roundMs(absStart);
      pending.track.stepIndex = draft.index;
      trackIds.push(pending.track.id);
      tracks.push(pending.track);
      const end = pending.track.startMs + pending.effectiveDurationMs;
      if (end - stepStart > durationMs) durationMs = end - stepStart;
      if (end > maxEnd) maxEnd = end;
    }
    const step: TimelineStep = {
      index: draft.index,
      trigger: draft.trigger,
      startMs: roundMs(stepStart),
      durationMs: roundMs(Math.max(0, durationMs)),
      trackIds,
    };
    if (draft.triggerNodeId !== undefined) {
      step.triggerNodeId = draft.triggerNodeId;
    }
    finalSteps.push(step);
  }
  if (maxEnd > MAX_TIMELINE_MS) {
    if (!timelineClamped) {
      timelineClamped = true;
      warn(state, `timeline duration clamped to ${MAX_TIMELINE_MS} ms`);
    }
    maxEnd = MAX_TIMELINE_MS;
  }
  return {
    slideIndex,
    hasAnimations: tracks.length > 0,
    durationMs: tracks.length > 0 ? roundMs(maxEnd) : 0,
    tracks,
    steps: tracks.length > 0 ? finalSteps : [],
    warnings: state.warnings,
  };
}
