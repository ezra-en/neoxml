/**
 * Renderer-agnostic transition descriptor + tier classifier.
 *
 * See docs/transitions.md:
 *   Tier 0 = 2D compositing / masks (Canvas2D)
 *   Tier 1 = vector / affine (morph, flip, pan, reveal, zoom)
 *   Tier 2 = 3D textured quads / projected geometry (cube, doors, ...)
 *   Tier 3 = fragment / distortion shaders (ripple, vortex, ...)
 *
 * Pure data helpers: no DOM / canvas dependencies so every renderer (Canvas2D,
 * WebGL2, native, export pipeline) can share the same classification.
 */

import type { SceneTransition } from "../scene/types.ts";
import type { TransitionDescriptor, TransitionTier } from "./types.ts";

// ---------------------------------------------------------------------------
// Canonical kind sets
// ---------------------------------------------------------------------------

/**
 * Tier 0: 2D compositing / masks. Names are normalized (see
 * `normalizeTransitionKind`). Unknown names are also treated as Tier 0 by
 * `classifyTransition` so 2D compositors can fall back to fade with a warning.
 */
export const TIER0_KINDS: ReadonlySet<string> = new Set([
  // Core 2D effects required by the Canvas2D compositor.
  "cut",
  "fade",
  "push",
  "wipe",
  "split",
  "cover",
  "uncover",
  "randombar",
  "blinds",
  "checker",
  "dissolve",
  "shape",
  "wheel",
  // Shape-family presets (expanding masks).
  "circle",
  "diamond",
  "plus",
  "wedge",
  // Additional OOXML 2D masks / overlays (not all implemented by Canvas2D).
  "comb",
  "strips",
  "newsflash",
  "pull",
  "random",
  "flash",
]);

/** Tier 1: vector morph / affine transforms. */
export const TIER1_KINDS: ReadonlySet<string> = new Set([
  "morph",
  "flip",
  "pan",
  "reveal",
  "zoom",
]);

/** Tier 2: 3D textured quads / projected geometry. */
export const TIER2_KINDS: ReadonlySet<string> = new Set([
  "cube",
  "rotate",
  "orbit",
  "gallery",
  "conveyor",
  "ferriswheel",
  "doors",
  "window",
  "prism",
  "switch",
  "airplane",
  "origami",
  "prestige",
]);

/** Tier 3: fragment shaders / distortion. */
export const TIER3_KINDS: ReadonlySet<string> = new Set([
  "ripple",
  "honeycomb",
  "vortex",
  "glitter",
  "shred",
  "fracture",
  "crush",
  "peeloff",
  "pagecurl",
  "drape",
  "curtains",
  "wind",
  "fallover",
  "flythrough",
]);

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

/**
 * Aliases (already lower-cased and separator-stripped) mapped to the canonical
 * OOXML local name used by the tier sets.
 */
const KIND_ALIASES: Readonly<Record<string, string>> = {
  crossfade: "fade",
  crossdissolve: "dissolve",
  checkerboard: "checker",
  checkerboards: "checker",
  randombars: "randombar",
  randbar: "randombar",
  ferris: "ferriswheel",
  ferriswheels: "ferriswheel",
  conveyorbelt: "conveyor",
  pull: "uncover",
  fadedzoom: "zoom",
  fadezoom: "zoom",
  box: "cube",
  rotation: "rotate",
  oval: "circle",
  ellipse: "circle",
  cross: "plus",
  curtain: "curtains",
  peel: "peeloff",
  fly: "flythrough",
};

/**
 * Normalizes an effect local name: strips namespace / Clark-notation
 * qualifiers (`p14:ripple`, `p159:morph`, `{ns}name`), lower-cases, removes
 * whitespace / hyphens / underscores and resolves common aliases.
 *
 * Examples:
 *   "p159:morph"     -> "morph"
 *   "P14:FerrisWheel" -> "ferriswheel"
 *   "randomBars"     -> "randombar"
 *   "checkerboard"   -> "checker"
 *   "  Cross-Fade "  -> "fade"
 */
export function normalizeTransitionKind(type: string): string {
  if (typeof type !== "string") return "";
  let value = type.trim();
  if (value === "") return "";

  // Clark notation: {namespace}localName.
  const brace = value.lastIndexOf("}");
  if (brace !== -1) value = value.slice(brace + 1);
  // Qualified name: prefix:localName (last colon wins so URLs are safe).
  const colon = value.lastIndexOf(":");
  if (colon !== -1) value = value.slice(colon + 1);

  value = value.toLowerCase().replace(/[\s_-]+/g, "");
  if (value === "") return "";
  return KIND_ALIASES[value] ?? value;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * Maps any OOXML transition effect name to its renderer tier.
 *
 * Unknown or empty names conservatively return Tier 0 (2D fallback): callers
 * that render an unknown kind should fall back to fade and surface a warning
 * (the Canvas2D compositor does this automatically).
 */
export function classifyTransition(kind: string): TransitionTier {
  const normalized = normalizeTransitionKind(kind);
  if (TIER3_KINDS.has(normalized)) return 3;
  if (TIER2_KINDS.has(normalized)) return 2;
  if (TIER1_KINDS.has(normalized)) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Descriptor extraction
// ---------------------------------------------------------------------------

/**
 * Reads an attribute from an effect's `raw` bag, accepting both unqualified
 * (`dir`) and namespace-qualified (`p14:dir`) keys. Empty/whitespace values
 * are ignored. Returns the first match in argument order.
 */
export function rawAttribute(
  raw: Record<string, string> | undefined,
  ...names: string[]
): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  for (const name of names) {
    const value = raw[name];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  const wanted = names.map((name) => name.toLowerCase());
  for (const key of Object.keys(raw)) {
    const colon = key.lastIndexOf(":");
    const local = (colon === -1 ? key : key.slice(colon + 1)).toLowerCase();
    if (!wanted.includes(local)) continue;
    const value = raw[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

/**
 * Builds a `TransitionDescriptor` from scene transition metadata.
 *
 * Returns `undefined` when there is no transition, the type is empty, or the
 * type is `none` (a `p:transition` element with no effect child).
 */
export function describeTransition(
  transition: SceneTransition | undefined,
): TransitionDescriptor | undefined {
  if (!transition || typeof transition !== "object") return undefined;
  const type = typeof transition.type === "string" ? transition.type : "";
  const kind = normalizeTransitionKind(type);
  if (kind === "" || kind === "none") return undefined;

  const raw: Record<string, string> | undefined =
    transition.raw && typeof transition.raw === "object"
      ? { ...transition.raw }
      : undefined;

  const descriptor: TransitionDescriptor = {
    kind,
    tier: classifyTransition(kind),
  };
  if (typeof transition.speed === "string" && transition.speed.trim() !== "") {
    descriptor.speed = transition.speed.trim();
  }
  if (
    typeof transition.durationMs === "number" &&
    Number.isFinite(transition.durationMs)
  ) {
    descriptor.durationMs = transition.durationMs;
  }
  const direction =
    (typeof transition.direction === "string" &&
    transition.direction.trim() !== ""
      ? transition.direction.trim()
      : undefined) ?? rawAttribute(raw, "dir", "orient", "direction");
  if (direction !== undefined && direction !== "") {
    descriptor.direction = direction;
  }
  const option = rawAttribute(raw, "option", "opt");
  if (option !== undefined) descriptor.option = option;
  if (raw && Object.keys(raw).length > 0) descriptor.raw = raw;
  return descriptor;
}
