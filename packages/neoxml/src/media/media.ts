/**
 * Renderer-agnostic embedded media extraction and playback planning.
 *
 * Extracts video/audio cues referenced by a slide (media shapes, media timing
 * nodes, and unbound media relationships), resolves package parts and content
 * types, and provides a pure scheduler (`mediaAt`) over the extracted cues.
 * No DOM APIs are used here.
 */
import type { Presentation } from "../model/presentation.ts";
import type { OpcPackage, Relationship } from "../opc/package.ts";
import {
  type XmlElement,
  attr,
  attrNS,
  childNamed,
  childrenNamed,
  parseXml,
} from "../xml/parse.ts";

export interface SlideMediaCue {
  /** Stable id, e.g. `media-shape-<shapeId>` or `media-rel-<relId>`. */
  id: string;
  /** Owning shape/node id (cNvPr/@id) when the cue came from a media shape. */
  nodeId?: string;
  kind: "video" | "audio";
  /** Resolved package media part name (e.g. "ppt/media/media1.mp4"). */
  partName: string;
  /** Content type from [Content_Types].xml (or extension fallback). */
  contentType?: string;
  /** Timing start in ms (undefined = untimed / poster-only). */
  startMs?: number;
  /**
   * Scheduled active duration in ms. Includes finite repeats / autoReverse and
   * trim-derived duration when present. For indefinite loops this is one pass
   * (or repeatDur when present).
   */
  durationMs?: number;
  /** True for indefinite repeat / loop. */
  loop?: boolean;
  /** Playback volume 0..1 when parsed from timing. */
  volume?: number;
  trimStartMs?: number;
  trimEndMs?: number;
  /** Poster image part for videos with a picture poster. */
  posterPart?: string;
  /** Slide relationship id used to resolve the media part. */
  relId?: string;
  /** Shape kind when the cue came from a media shape. */
  shapeKind?: string;
  /** Raw timing/media attributes kept for diagnostics. */
  raw?: Record<string, string>;
}

export interface MediaExtractionResult {
  cues: SlideMediaCue[];
  warnings: string[];
}

export interface ActiveMediaCue {
  cue: SlideMediaCue;
  /** Offset since cue start in ms (0..duration), excluding trimStartMs. */
  localTimeMs: number;
  playing: boolean;
  ended: boolean;
  volume: number;
}

export interface MediaAtOptions {
  /** Override looping for all cues (defaults to cue.loop). */
  loop?: boolean;
}

const MAX_TIMING_MS = 3_600_000;
const DEFAULT_VOLUME = 1;

interface ContentTypeMap {
  defaults: Map<string, string>;
  overrides: Map<string, string>;
}

const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
  avi: "video/x-msvideo",
  wmv: "video/x-ms-wmv",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  ogv: "video/ogg",
  mkv: "video/x-matroska",
  "3gp": "video/3gpp",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  flac: "audio/flac",
  wma: "audio/x-ms-wma",
  aif: "audio/aiff",
  aiff: "audio/aiff",
  mid: "audio/midi",
  midi: "audio/midi",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  webp: "image/webp",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  emf: "image/x-emf",
  wmf: "image/x-wmf",
};

const VIDEO_EXTENSIONS = new Set([
  "mp4",
  "m4v",
  "mov",
  "webm",
  "avi",
  "wmv",
  "mpg",
  "mpeg",
  "ogv",
  "mkv",
  "3gp",
]);
const AUDIO_EXTENSIONS = new Set([
  "mp3",
  "wav",
  "m4a",
  "aac",
  "ogg",
  "oga",
  "flac",
  "wma",
  "aif",
  "aiff",
  "mid",
  "midi",
]);

function partExtension(part: string): string | undefined {
  const slash = part.lastIndexOf("/");
  const base = slash >= 0 ? part.slice(slash + 1) : part;
  const dot = base.lastIndexOf(".");
  if (dot < 0 || dot === base.length - 1) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

function fallbackContentType(part: string): string | undefined {
  const ext = partExtension(part);
  return ext ? EXTENSION_CONTENT_TYPES[ext] : undefined;
}

function relTypeLocal(type: string): string {
  const slash = type.lastIndexOf("/");
  return (slash >= 0 ? type.slice(slash + 1) : type).trim().toLowerCase();
}

function parseOnOff(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (value === "1" || value === "true" || value === "on" || value === "yes") {
    return true;
  }
  if (value === "0" || value === "false" || value === "off" || value === "no") {
    return false;
  }
  return undefined;
}

function parseFiniteNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "indefinite") return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function roundMs(value: number): number {
  return Math.round(value);
}

async function loadContentTypes(
  pkg: OpcPackage,
  warn: (message: string) => void,
): Promise<ContentTypeMap> {
  const map: ContentTypeMap = {
    defaults: new Map(),
    overrides: new Map(),
  };
  const part = "[Content_Types].xml";
  if (!pkg.hasPart(part)) {
    return map;
  }
  try {
    const root = parseXml(await pkg.text(part));
    for (const child of root.children) {
      if (child.kind !== "element") continue;
      if (child.local === "Default") {
        const ext = attr(child, "Extension")?.trim().toLowerCase();
        const ct = attr(child, "ContentType")?.trim();
        if (ext && ct) map.defaults.set(ext, ct);
      } else if (child.local === "Override") {
        const partName = attr(child, "PartName")?.replace(/^\/+/, "").trim();
        const ct = attr(child, "ContentType")?.trim();
        if (partName && ct) map.overrides.set(partName.toLowerCase(), ct);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`media: [Content_Types].xml parse failed (${message}); using extension fallbacks`);
  }
  return map;
}

function contentTypeFor(
  part: string,
  map: ContentTypeMap,
): string | undefined {
  const override = map.overrides.get(part.toLowerCase());
  if (override) return override;
  const ext = partExtension(part);
  if (ext) {
    const fromDefault = map.defaults.get(ext);
    if (fromDefault) return fromDefault;
  }
  return fallbackContentType(part);
}

function inferKind(
  rel: Relationship | undefined,
  contentType: string | undefined,
): "video" | "audio" | undefined {
  const typeLocal = rel ? relTypeLocal(rel.type) : undefined;
  if (typeLocal === "video") return "video";
  if (typeLocal === "audio") return "audio";
  const ct = contentType?.trim().toLowerCase();
  if (ct) {
    if (ct.startsWith("video/")) return "video";
    if (ct.startsWith("audio/")) return "audio";
  }
  const part = rel?.target;
  const ext = part ? partExtension(part.replace(/\\/g, "/")) : undefined;
  if (ext) {
    if (VIDEO_EXTENSIONS.has(ext)) return "video";
    if (AUDIO_EXTENSIONS.has(ext)) return "audio";
  }
  return undefined;
}

function readTimingDelay(cTn: XmlElement | undefined): {
  delayMs?: number;
  hasIndefinite: boolean;
} {
  if (!cTn) return { hasIndefinite: false };
  const stCondLst = childNamed(cTn, "stCondLst");
  if (!stCondLst) return { hasIndefinite: false };
  let delayMs: number | undefined;
  let hasIndefinite = false;
  for (const cond of childrenNamed(stCondLst, "cond")) {
    const raw = attr(cond, "delay");
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed.toLowerCase() === "indefinite") {
      hasIndefinite = true;
      continue;
    }
    const n = Number(trimmed);
    if (Number.isFinite(n) && delayMs === undefined) {
      delayMs = Math.max(0, Math.min(MAX_TIMING_MS, n));
    }
  }
  return { delayMs, hasIndefinite };
}

function readScheduledStart(
  cTn: XmlElement | undefined,
  offsetMs: number,
): number | undefined {
  const info = readTimingDelay(cTn);
  if (info.delayMs !== undefined) {
    return roundMs(Math.min(MAX_TIMING_MS, offsetMs + info.delayMs));
  }
  if (!info.hasIndefinite && offsetMs > 0) {
    return roundMs(Math.min(MAX_TIMING_MS, offsetMs));
  }
  return undefined;
}

function mergeRawAttrs(
  raw: Record<string, string>,
  el: XmlElement | undefined,
): void {
  if (!el) return;
  for (const [key, value] of Object.entries(el.attrs)) {
    raw[key] = value;
  }
}

interface MediaTimingInfo {
  startMs?: number;
  durationMs?: number;
  loop?: boolean;
  volume?: number;
  trimStartMs?: number;
  trimEndMs?: number;
  raw?: Record<string, string>;
}

interface MediaTimingDescriptor extends MediaTimingInfo {
  shapeId?: string;
  sndRelId?: string;
  sndName?: string;
  local: string;
}

interface PlayFromCommand {
  nodeId: string;
  startMs?: number;
  durationMs?: number;
  command: string;
  raw?: Record<string, string>;
}

function parseMediaTimingInfo(
  el: XmlElement,
  nodeEl: XmlElement,
  cTn: XmlElement | undefined,
  offsetMs: number,
): MediaTimingInfo {
  const info: MediaTimingInfo = {};

  const startMs = readScheduledStart(cTn, offsetMs);
  if (startMs !== undefined) info.startMs = startMs;

  const trimStart =
    parseFiniteNumber(attr(nodeEl, "trimStart")) ??
    parseFiniteNumber(attr(el, "trimStart")) ??
    parseFiniteNumber(attr(cTn, "trimStart")) ??
    parseFiniteNumber(attr(nodeEl, "trimStartMs")) ??
    parseFiniteNumber(attr(el, "trimStartMs"));
  const trimEnd =
    parseFiniteNumber(attr(nodeEl, "trimEnd")) ??
    parseFiniteNumber(attr(el, "trimEnd")) ??
    parseFiniteNumber(attr(cTn, "trimEnd")) ??
    parseFiniteNumber(attr(nodeEl, "trimEndMs")) ??
    parseFiniteNumber(attr(el, "trimEndMs"));
  if (trimStart !== undefined && trimStart >= 0) {
    info.trimStartMs = roundMs(Math.min(trimStart, MAX_TIMING_MS));
  }
  if (trimEnd !== undefined && trimEnd >= 0) {
    info.trimEndMs = roundMs(Math.min(trimEnd, MAX_TIMING_MS));
  }

  let baseDur = parseFiniteNumber(cTn ? attr(cTn, "dur") : undefined);
  if (baseDur !== undefined) {
    baseDur = Math.max(0, Math.min(MAX_TIMING_MS, baseDur));
  }
  if (
    baseDur === undefined &&
    info.trimStartMs !== undefined &&
    info.trimEndMs !== undefined &&
    info.trimEndMs >= info.trimStartMs
  ) {
    baseDur = info.trimEndMs - info.trimStartMs;
  }

  const repeatRaw = cTn ? attr(cTn, "repeatCount")?.trim() : undefined;
  let repeatCount: number | "indefinite" | undefined;
  if (repeatRaw !== undefined) {
    if (repeatRaw.toLowerCase() === "indefinite") {
      repeatCount = "indefinite";
    } else {
      const n = Number(repeatRaw);
      if (Number.isFinite(n) && n > 0) {
        repeatCount = n >= 9_999_000 ? "indefinite" : n;
      }
    }
  }
  const repeatDurRaw = cTn ? attr(cTn, "repeatDur")?.trim() : undefined;
  let repeatDurMs: number | undefined;
  if (repeatDurRaw !== undefined && repeatDurRaw.toLowerCase() !== "indefinite") {
    const n = Number(repeatDurRaw);
    if (Number.isFinite(n) && n >= 0) {
      repeatDurMs = Math.min(MAX_TIMING_MS, n);
    }
  }
  const autoReverse = parseOnOff(cTn ? attr(cTn, "autoRev") : undefined) === true;

  if (baseDur !== undefined) {
    const one = baseDur * (autoReverse ? 2 : 1);
    let total: number;
    if (repeatCount === "indefinite") {
      total = repeatDurMs ?? one;
    } else {
      const count =
        typeof repeatCount === "number" ? Math.max(1, repeatCount) : 1;
      total = one * count;
    }
    if (repeatDurMs !== undefined) total = Math.min(total, repeatDurMs);
    info.durationMs = roundMs(Math.min(MAX_TIMING_MS, total));
  } else if (repeatDurMs !== undefined) {
    info.durationMs = roundMs(repeatDurMs);
  }

  const loopAttr =
    parseOnOff(attr(nodeEl, "loop")) ??
    parseOnOff(attr(el, "loop")) ??
    parseOnOff(cTn ? attr(cTn, "loop") : undefined);
  if (repeatCount === "indefinite" || loopAttr === true) {
    info.loop = true;
  }

  const volRaw =
    attr(nodeEl, "vol") ?? attr(el, "vol") ?? (cTn ? attr(cTn, "vol") : undefined);
  if (volRaw !== undefined) {
    const n = Number(volRaw);
    if (Number.isFinite(n)) {
      info.volume = clamp01(n / 100000);
    }
  }
  const mute =
    parseOnOff(attr(nodeEl, "mute")) ?? parseOnOff(attr(el, "mute"));
  if (mute === true) info.volume = 0;
  else if (mute === false && info.volume === undefined) info.volume = 1;

  const raw: Record<string, string> = {};
  mergeRawAttrs(raw, el);
  if (nodeEl !== el) mergeRawAttrs(raw, nodeEl);
  mergeRawAttrs(raw, cTn);
  const tgtEl =
    childNamed(nodeEl, "tgtEl") ?? childNamed(el, "tgtEl");
  const spTgt = childNamed(tgtEl, "spTgt");
  const sndTgt = childNamed(tgtEl, "sndTgt");
  mergeRawAttrs(raw, spTgt);
  mergeRawAttrs(raw, sndTgt);
  if (Object.keys(raw).length > 0) info.raw = raw;

  return info;
}

function refRelId(el: XmlElement): string | undefined {
  const raw = attrNS(el, "link") ?? attrNS(el, "embed");
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

interface ShapeMediaRef {
  local: string;
  relId?: string;
  kind?: "video" | "audio";
  priority: number;
  attrs: Record<string, string>;
}

function collectShapeMediaRefs(nvPr: XmlElement): ShapeMediaRef[] {
  const out: ShapeMediaRef[] = [];
  const visit = (el: XmlElement, depth: number): void => {
    if (depth > 24) return;
    for (const child of el.children) {
      if (child.kind !== "element") continue;
      switch (child.local) {
        case "videoFile":
        case "quickTimeFile": {
          out.push({
            local: child.local,
            relId: refRelId(child),
            kind: "video",
            priority: 1,
            attrs: { ...child.attrs },
          });
          break;
        }
        case "audioFile":
        case "wavAudioFile": {
          out.push({
            local: child.local,
            relId: refRelId(child),
            kind: "audio",
            priority: 1,
            attrs: { ...child.attrs },
          });
          break;
        }
        case "media": {
          out.push({
            local: child.local,
            relId: refRelId(child),
            priority: 2,
            attrs: { ...child.attrs },
          });
          break;
        }
        default:
          visit(child, depth + 1);
          break;
      }
    }
  };
  visit(nvPr, 0);
  // Kind-specific refs beat the generic p14:media fallback; keep document order
  // within each tier (Array.prototype.sort is stable).
  out.sort((a, b) => a.priority - b.priority);
  return out;
}

function hasShapeMediaRefs(nvPr: XmlElement): boolean {
  const stack: Array<{ el: XmlElement; depth: number }> = [{ el: nvPr, depth: 0 }];
  while (stack.length > 0) {
    const entry = stack.pop();
    if (!entry || entry.depth > 24) continue;
    for (const child of entry.el.children) {
      if (child.kind !== "element") continue;
      const local = child.local;
      if (
        local === "videoFile" ||
        local === "audioFile" ||
        local === "quickTimeFile" ||
        local === "wavAudioFile" ||
        local === "media"
      ) {
        return true;
      }
      stack.push({ el: child, depth: entry.depth + 1 });
    }
  }
  return false;
}

interface MediaShapeElement {
  shape: XmlElement;
  nvPr: XmlElement;
  cNvPr?: XmlElement;
  shapeKind: string;
}

function collectMediaShapeElements(root: XmlElement): MediaShapeElement[] {
  const out: MediaShapeElement[] = [];
  const spTree = childNamed(childNamed(root, "cSld"), "spTree");
  if (!spTree) return out;
  const visit = (el: XmlElement): void => {
    for (const child of el.children) {
      if (child.kind !== "element") continue;
      if (child.local === "pic" || child.local === "sp") {
        const nv =
          child.local === "pic"
            ? childNamed(child, "nvPicPr")
            : childNamed(child, "nvSpPr");
        const nvPr = childNamed(nv, "nvPr");
        if (nv && nvPr && hasShapeMediaRefs(nvPr)) {
          out.push({
            shape: child,
            nvPr,
            cNvPr: childNamed(nv, "cNvPr"),
            shapeKind: child.local === "pic" ? "picture" : "shape",
          });
        }
      } else if (child.local === "grpSp") {
        visit(child);
      }
    }
  };
  visit(spTree);
  return out;
}

interface ExtractionState {
  cues: SlideMediaCue[];
  warnings: string[];
  warningSet: Set<string>;
  usedCueIds: Set<string>;
  usedRelIds: Set<string>;
  shapeCueByNodeId: Map<string, SlideMediaCue>;
  contentTypes: ContentTypeMap;
  relsById: Map<string, Relationship>;
  pkg: OpcPackage;
  slidePart: string;
  sink?: (message: string) => void;
}

function addWarning(state: ExtractionState, message: string): void {
  if (state.warningSet.has(message)) return;
  state.warningSet.add(message);
  state.warnings.push(message);
  state.sink?.(message);
}

function uniqueCueId(state: ExtractionState, base: string): string {
  if (!state.usedCueIds.has(base)) {
    state.usedCueIds.add(base);
    return base;
  }
  let n = 2;
  while (state.usedCueIds.has(`${base}-${n}`)) n++;
  const id = `${base}-${n}`;
  state.usedCueIds.add(id);
  return id;
}

function resolveMediaRel(
  state: ExtractionState,
  relId: string,
  label: string,
): { rel: Relationship; partName: string; contentType?: string } | null {
  const rel = state.relsById.get(relId);
  if (!rel) {
    addWarning(state, `media: relationship "${relId}" not found for ${label}`);
    return null;
  }
  if (rel.targetMode?.toLowerCase() === "external") {
    addWarning(
      state,
      `media: relationship "${relId}" for ${label} is external ("${rel.target}") and cannot be packaged`,
    );
    return null;
  }
  const partName = state.pkg.resolveTarget(
    state.slidePart,
    rel.target,
    rel.targetMode,
  );
  if (!partName) {
    addWarning(
      state,
      `media: relationship "${relId}" for ${label} has an invalid target ("${rel.target}")`,
    );
    return null;
  }
  if (!state.pkg.hasPart(partName)) {
    addWarning(
      state,
      `media: part "${partName}" from relationship "${relId}" for ${label} is missing`,
    );
    return null;
  }
  return {
    rel,
    partName,
    contentType: contentTypeFor(partName, state.contentTypes),
  };
}

function resolvePoster(
  state: ExtractionState,
  shape: XmlElement,
  label: string,
): string | undefined {
  const blipFill = childNamed(shape, "blipFill");
  const blip = childNamed(blipFill, "blip");
  const relId = attrNS(blip, "embed") ?? attrNS(blip, "link");
  const trimmed = relId?.trim();
  if (!trimmed) return undefined;
  const rel = state.relsById.get(trimmed);
  if (!rel) {
    addWarning(
      state,
      `media: poster relationship "${trimmed}" not found for ${label}`,
    );
    return undefined;
  }
  if (rel.targetMode?.toLowerCase() === "external") {
    addWarning(
      state,
      `media: poster relationship "${trimmed}" for ${label} is external and skipped`,
    );
    return undefined;
  }
  const part = state.pkg.resolveTarget(
    state.slidePart,
    rel.target,
    rel.targetMode,
  );
  if (!part || !state.pkg.hasPart(part)) {
    addWarning(
      state,
      `media: poster part for ${label} from relationship "${trimmed}" is missing`,
    );
    return undefined;
  }
  const typeLocal = relTypeLocal(rel.type);
  const ct = contentTypeFor(part, state.contentTypes)?.toLowerCase() ?? "";
  if (typeLocal && typeLocal !== "image" && !ct.startsWith("image/")) {
    // Not an image relationship; do not treat arbitrary media as a poster.
    return undefined;
  }
  return part;
}

function applyTimingToCue(
  cue: SlideMediaCue,
  timing: MediaTimingInfo,
): void {
  if (cue.startMs === undefined && timing.startMs !== undefined) {
    cue.startMs = timing.startMs;
  }
  if (cue.durationMs === undefined && timing.durationMs !== undefined) {
    cue.durationMs = timing.durationMs;
  }
  if (timing.loop === true) cue.loop = true;
  if (cue.volume === undefined && timing.volume !== undefined) {
    cue.volume = timing.volume;
  }
  if (cue.trimStartMs === undefined && timing.trimStartMs !== undefined) {
    cue.trimStartMs = timing.trimStartMs;
  }
  if (cue.trimEndMs === undefined && timing.trimEndMs !== undefined) {
    cue.trimEndMs = timing.trimEndMs;
  }
  if (timing.raw) {
    cue.raw = { ...(cue.raw ?? {}), ...timing.raw };
  }
}

function scanTiming(
  timingRoot: XmlElement,
  onDescriptor: (descriptor: MediaTimingDescriptor) => void,
  onCommand: (command: PlayFromCommand) => void,
): void {
  const visit = (el: XmlElement, offsetMs: number): void => {
    const local = el.local;
    if (
      local === "video" ||
      local === "audio" ||
      local === "media" ||
      local === "cMediaNode"
    ) {
      const nodeEl = local === "cMediaNode" ? el : (childNamed(el, "cMediaNode") ?? el);
      const cTn =
        childNamed(nodeEl, "cTn") ?? childNamed(el, "cTn");
      const tgtEl =
        childNamed(nodeEl, "tgtEl") ?? childNamed(el, "tgtEl");
      const spTgt = childNamed(tgtEl, "spTgt");
      const sndTgt = childNamed(tgtEl, "sndTgt");
      const shapeId = attr(spTgt, "spid")?.trim();
      const sndRelId =
        (attrNS(sndTgt, "embed") ?? attrNS(sndTgt, "link"))?.trim();
      const sndName = attr(sndTgt, "name")?.trim();
      const timing = parseMediaTimingInfo(el, nodeEl, cTn, offsetMs);
      onDescriptor({
        ...timing,
        shapeId: shapeId ? shapeId : undefined,
        sndRelId: sndRelId ? sndRelId : undefined,
        sndName: sndName ? sndName : undefined,
        local,
      });
      return;
    }
    if (local === "cmd") {
      const cmd = attr(el, "cmd")?.trim() ?? "";
      if (/^playFrom\s*\(/i.test(cmd)) {
        const cBhvr = childNamed(el, "cBhvr");
        const cTn =
          childNamed(cBhvr, "cTn") ?? childNamed(el, "cTn");
        const tgtEl =
          childNamed(cBhvr, "tgtEl") ?? childNamed(el, "tgtEl");
        const spTgt = childNamed(tgtEl, "spTgt");
        const nodeId = attr(spTgt, "spid")?.trim();
        if (nodeId) {
          const info = readTimingDelay(cTn);
          const startOffset =
            info.delayMs !== undefined
              ? offsetMs + info.delayMs
              : offsetMs;
          const dur = parseFiniteNumber(cTn ? attr(cTn, "dur") : undefined);
          const command: PlayFromCommand = {
            nodeId,
            command: cmd,
          };
          command.startMs = roundMs(
            Math.max(0, Math.min(MAX_TIMING_MS, startOffset)),
          );
          if (dur !== undefined && dur >= 0) {
            command.durationMs = roundMs(Math.min(MAX_TIMING_MS, dur));
          }
          const raw: Record<string, string> = {};
          mergeRawAttrs(raw, el);
          if (Object.keys(raw).length > 0) command.raw = raw;
          onCommand(command);
        }
      }
      return;
    }
    if (local === "cTn") {
      const info = readTimingDelay(el);
      const next =
        info.delayMs !== undefined
          ? Math.min(MAX_TIMING_MS, offsetMs + info.delayMs)
          : offsetMs;
      for (const child of el.children) {
        if (
          child.kind === "element" &&
          (child.local === "childTnLst" || child.local === "subTnLst")
        ) {
          visit(child, next);
        }
      }
      return;
    }

    const directCTn = childNamed(el, "cTn");
    if (directCTn) {
      const info = readTimingDelay(directCTn);
      const next =
        info.delayMs !== undefined
          ? Math.min(MAX_TIMING_MS, offsetMs + info.delayMs)
          : offsetMs;
      for (const child of directCTn.children) {
        if (
          child.kind === "element" &&
          (child.local === "childTnLst" || child.local === "subTnLst")
        ) {
          visit(child, next);
        }
      }
      return;
    }

    for (const child of el.children) {
      if (child.kind === "element") visit(child, offsetMs);
    }
  };
  visit(timingRoot, 0);
}

function containsMediaTimingElement(timingRoot: XmlElement): boolean {
  const stack: XmlElement[] = [timingRoot];
  while (stack.length > 0) {
    const el = stack.pop();
    if (!el) continue;
    if (
      el.local === "video" ||
      el.local === "audio" ||
      el.local === "media" ||
      el.local === "cMediaNode"
    ) {
      return true;
    }
    for (const child of el.children) {
      if (child.kind === "element") stack.push(child);
    }
  }
  return false;
}

/** @internal Shared with SceneBuilder to reuse already-parsed slide XML/rels. */
export async function extractMediaFromSlideParts(
  root: XmlElement,
  slidePart: string,
  relsById: Map<string, Relationship>,
  pkg: OpcPackage,
  warn: (message: string) => void,
): Promise<SlideMediaCue[]> {
  const shapes = collectMediaShapeElements(root);
  const timingRoot =
    childNamed(root, "timing") ??
    childNamed(childNamed(root, "cSld"), "timing");
  const hasTimingMedia =
    timingRoot !== undefined && containsMediaTimingElement(timingRoot);
  let hasMediaRel = false;
  for (const rel of relsById.values()) {
    const local = relTypeLocal(rel.type);
    if (local === "video" || local === "audio" || local === "media") {
      hasMediaRel = true;
      break;
    }
  }
  if (shapes.length === 0 && !hasTimingMedia && !hasMediaRel) {
    return [];
  }

  const state: ExtractionState = {
    cues: [],
    warnings: [],
    warningSet: new Set(),
    usedCueIds: new Set(),
    usedRelIds: new Set(),
    shapeCueByNodeId: new Map(),
    contentTypes: { defaults: new Map(), overrides: new Map() },
    relsById,
    pkg,
    slidePart,
    sink: warn,
  };
  state.contentTypes = await loadContentTypes(pkg, (m) => addWarning(state, m));
  const report = (message: string): void => addWarning(state, message);

  let shapeCounter = 0;
  for (const entry of shapes) {
    const shapeIdRaw = attr(entry.cNvPr, "id")?.trim();
    const shapeId = shapeIdRaw && shapeIdRaw !== "" ? shapeIdRaw : undefined;
    const label = shapeId ? `shape "${shapeId}"` : "media shape";
    const refs = collectShapeMediaRefs(entry.nvPr);
    for (const ref of refs) {
      if (ref.relId) state.usedRelIds.add(ref.relId);
    }

    let chosen:
      | {
          ref: ShapeMediaRef;
          rel: Relationship;
          relId: string;
          partName: string;
          contentType?: string;
          kind: "video" | "audio";
        }
      | undefined;
    for (const ref of refs) {
      if (!ref.relId) {
        report(`media: ${label} media reference ${ref.local} has no relationship id`);
        continue;
      }
      const resolved = resolveMediaRel(
        state,
        ref.relId,
        `${ref.local} on ${label}`,
      );
      if (!resolved) continue;
      const kind =
        ref.kind ?? inferKind(resolved.rel, resolved.contentType);
      if (!kind) {
        report(
          `media: relationship "${ref.relId}" on ${label} has no recognisable video/audio type`,
        );
        continue;
      }
      chosen = {
        ref,
        rel: resolved.rel,
        relId: ref.relId,
        partName: resolved.partName,
        contentType: resolved.contentType,
        kind,
      };
      break;
    }
    if (!chosen) continue;

    const labelForId = shapeId ?? String(++shapeCounter);
    const id = uniqueCueId(
      state,
      shapeId ? `media-shape-${shapeId}` : `media-shape-${chosen.relId}-${labelForId}`,
    );
    const cue: SlideMediaCue = {
      id,
      kind: chosen.kind,
      partName: chosen.partName,
      relId: chosen.relId,
      shapeKind: entry.shapeKind,
    };
    if (shapeId) cue.nodeId = shapeId;
    if (chosen.contentType) cue.contentType = chosen.contentType;
    if (chosen.kind === "video") {
      const posterPart = resolvePoster(state, entry.shape, label);
      if (posterPart) cue.posterPart = posterPart;
    }
    state.cues.push(cue);
    state.usedCueIds.add(id);
    if (shapeId) state.shapeCueByNodeId.set(shapeId, cue);
  }

  const descriptors: MediaTimingDescriptor[] = [];
  const commands: PlayFromCommand[] = [];
  if (timingRoot) {
    scanTiming(
      timingRoot,
      (d) => descriptors.push(d),
      (c) => commands.push(c),
    );
  }

  for (const desc of descriptors) {
    if (desc.shapeId) {
      const cue = state.shapeCueByNodeId.get(desc.shapeId);
      if (!cue) continue;
      applyTimingToCue(cue, desc);
      continue;
    }
    if (desc.sndRelId) {
      state.usedRelIds.add(desc.sndRelId);
      const resolved = resolveMediaRel(
        state,
        desc.sndRelId,
        `sndTgt${desc.sndName ? ` "${desc.sndName}"` : ""}`,
      );
      if (!resolved) continue;
      const existing = state.cues.find(
        (cue) => cue.partName === resolved.partName,
      );
      if (existing) {
        applyTimingToCue(existing, desc);
        continue;
      }
      let kind: "video" | "audio" | undefined =
        desc.local === "audio" ? "audio" : desc.local === "video" ? "video" : undefined;
      kind = kind ?? inferKind(resolved.rel, resolved.contentType);
      if (!kind) {
        report(
          `media: cannot determine video/audio kind for sndTgt relationship "${desc.sndRelId}"`,
        );
        continue;
      }
      const id = uniqueCueId(state, `media-rel-${desc.sndRelId}`);
      const cue: SlideMediaCue = {
        id,
        kind,
        partName: resolved.partName,
        relId: desc.sndRelId,
      };
      if (resolved.contentType) cue.contentType = resolved.contentType;
      applyTimingToCue(cue, desc);
      state.cues.push(cue);
      continue;
    }
    // A timing media node with no target: ignore quietly unless it looks like
    // a standalone cMediaNode with no usable target.
    if (desc.local !== "cMediaNode") {
      // p:video/p:audio with no spTgt/sndTgt: no part can be resolved.
    }
  }

  for (const command of commands) {
    const cue = state.shapeCueByNodeId.get(command.nodeId);
    if (!cue) continue;
    if (cue.startMs === undefined && command.startMs !== undefined) {
      cue.startMs = command.startMs;
    }
    if (
      cue.durationMs === undefined &&
      command.durationMs !== undefined &&
      command.durationMs > 1
    ) {
      // PowerPoint writes dur="1" on playFrom() media calls as a placeholder;
      // larger durations (e.g. embedded video clip length) are real timings.
      cue.durationMs = command.durationMs;
    }
    if (command.raw) {
      const raw = { ...(command.raw ?? {}) };
      cue.raw = { ...(cue.raw ?? {}), ...raw };
    }
  }

  // Unbound slide media relationships (not referenced by a shape or timing).
  for (const rel of state.relsById.values()) {
    if (state.usedRelIds.has(rel.id)) continue;
    const typeLocal = relTypeLocal(rel.type);
    if (typeLocal !== "video" && typeLocal !== "audio" && typeLocal !== "media") {
      continue;
    }
    state.usedRelIds.add(rel.id);
    const resolved = resolveMediaRel(
      state,
      rel.id,
      `unbound ${typeLocal} relationship`,
    );
    if (!resolved) continue;
    if (state.cues.some((cue) => cue.partName === resolved.partName)) {
      continue;
    }
    const kind =
      (typeLocal === "video" || typeLocal === "audio" ? typeLocal : undefined) ??
      inferKind(resolved.rel, resolved.contentType);
    if (!kind) {
      report(
        `media: cannot determine video/audio kind for relationship "${rel.id}"`,
      );
      continue;
    }
    const id = uniqueCueId(state, `media-rel-${rel.id}`);
    const cue: SlideMediaCue = {
      id,
      kind,
      partName: resolved.partName,
      relId: rel.id,
    };
    if (resolved.contentType) cue.contentType = resolved.contentType;
    state.cues.push(cue);
  }

  return state.cues;
}

export async function extractSlideMedia(
  presentation: Presentation,
  slideIndex: number,
): Promise<MediaExtractionResult> {
  const warnings: string[] = [];
  const cues: SlideMediaCue[] = [];
  if (
    !Number.isInteger(slideIndex) ||
    slideIndex < 1 ||
    slideIndex > presentation.slideCount
  ) {
    return {
      cues,
      warnings: [
        `media: slide index ${slideIndex} out of range 1..${presentation.slideCount}`,
      ],
    };
  }
  const slidePart = presentation.slidePartNames[slideIndex - 1];
  if (!slidePart) {
    return {
      cues,
      warnings: [`media: slide ${slideIndex} has no part`],
    };
  }
  const warningSet = new Set<string>();
  const pushWarning = (message: string): void => {
    if (warningSet.has(message)) return;
    warningSet.add(message);
    warnings.push(`slide ${slideIndex}: ${message}`);
  };
  try {
    const root = parseXml(await presentation.pkg.text(slidePart));
    const rels = await presentation.pkg.rels(slidePart);
    const relsById = new Map<string, Relationship>();
    for (const rel of rels) relsById.set(rel.id, rel);
    const extracted = await extractMediaFromSlideParts(
      root,
      slidePart,
      relsById,
      presentation.pkg,
      (message) => pushWarning(message),
    );
    cues.push(...extracted);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    pushWarning(`media extraction failed (${message})`);
  }
  return { cues, warnings };
}

function effectiveDurationMs(cue: SlideMediaCue): number | undefined {
  if (cue.durationMs !== undefined && Number.isFinite(cue.durationMs)) {
    return Math.max(0, cue.durationMs);
  }
  if (
    cue.trimStartMs !== undefined &&
    cue.trimEndMs !== undefined &&
    Number.isFinite(cue.trimStartMs) &&
    Number.isFinite(cue.trimEndMs)
  ) {
    return Math.max(0, cue.trimEndMs - cue.trimStartMs);
  }
  return undefined;
}

/**
 * Pure playback scheduler: returns the cues active at `timeMs`.
 *
 * Semantics:
 * - Untimed cues (no startMs and no duration) are always active in a static
 *   poster state (`playing: false`, `localTimeMs: 0`).
 * - Timed cues appear at startMs. They play for durationMs (or trim-derived
 *   duration) and loop with modulo when `options.loop ?? cue.loop` is true.
 * - Non-looping cues remain in the result at/after their end with
 *   `playing: false`, `ended: true` and `localTimeMs` clamped to duration, so
 *   renderers can hold the last frame/poster. Before startMs they are omitted.
 * - Negative/NaN time clamps to 0; durations clamp to >= 0; localTimeMs is
 *   always clamped to [0, duration]. `localTimeMs` excludes trimStartMs.
 */
export function mediaAt(
  cues: readonly SlideMediaCue[],
  timeMs: number,
  options: MediaAtOptions = {},
): ActiveMediaCue[] {
  const t =
    typeof timeMs === "number" && Number.isFinite(timeMs)
      ? Math.max(0, timeMs)
      : 0;
  const active: ActiveMediaCue[] = [];
  for (const cue of cues) {
    const volume = clamp01(cue.volume ?? DEFAULT_VOLUME);
    const loop = options.loop ?? cue.loop === true;
    const timed = cue.startMs !== undefined;
    const duration = effectiveDurationMs(cue);

    if (!timed && duration === undefined) {
      active.push({
        cue,
        localTimeMs: 0,
        playing: false,
        ended: false,
        volume,
      });
      continue;
    }

    const rawStart = cue.startMs ?? 0;
    const start = Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
    if (t < start) continue;
    const elapsed = t - start;

    if (duration === undefined) {
      active.push({
        cue,
        localTimeMs: elapsed,
        playing: true,
        ended: false,
        volume,
      });
      continue;
    }
    if (duration === 0) {
      active.push({
        cue,
        localTimeMs: 0,
        playing: false,
        ended: true,
        volume,
      });
      continue;
    }
    if (loop) {
      const local = elapsed % duration;
      active.push({
        cue,
        localTimeMs: Math.max(0, Math.min(duration, local)),
        playing: true,
        ended: false,
        volume,
      });
      continue;
    }
    if (elapsed >= duration) {
      active.push({
        cue,
        localTimeMs: duration,
        playing: false,
        ended: true,
        volume,
      });
      continue;
    }
    active.push({
      cue,
      localTimeMs: Math.max(0, Math.min(duration, elapsed)),
      playing: true,
      ended: false,
      volume,
    });
  }
  return active;
}
