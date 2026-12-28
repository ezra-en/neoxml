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
  // COM fidelity pass 1: PowerPoint's Checker is a 3D checkerboard of tiles
  // flipping about alternating axes over black gaps, not a flat 2D mask.
  "checker",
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
// COM fidelity calibration (pass 1)
// ---------------------------------------------------------------------------

/**
 * Default transition durations for OOXML `p:transition/@spd` values when no
 * explicit `p14:dur` / `durationMs` is present.
 *
 * Calibrated from PowerPoint 16 COM `SlideShowTransition.Duration` in pass 3
 * (benchmarks/com-fidelity/REPORT-pass3.md §3): transitions without `p14:dur`
 * report exactly 1.0 s for `slow`, 0.75 s for `med`, and 0.5 s for `fast`
 * (verified on temporary decks with the effect element unchanged). The pass-1
 * estimates (800/500/250 ms) came from fitting active-progress windows, which
 * underestimate the full transition duration; observed motion windows for
 * `slow` (wipe 0.933 s, checker 0.933 s, push smoothstep fit 895 ms) are
 * consistent with the 1.0 s schedule once tails/sampling are included.
 *
 * Explicit finite `durationMs` always wins (including 0 / negative values,
 * which suppress the transition downstream); unknown or missing speeds leave
 * `durationMs` unset so callers (e.g. the export planner) can apply their own
 * fallback.
 *
 * Parser note: PowerPoint only honors `p14:dur` when the attribute is in the
 * official p14 namespace (`http://schemas.microsoft.com/office/powerpoint/2010/main`);
 * a wrong-namespace `dur` (as in the vendored animation.pptx fixture, which
 * uses `.../2007/7/12/main`) is ignored and PowerPoint falls back to `spd`.
 */
export const TRANSITION_SPEED_DURATIONS: Readonly<
  Record<"slow" | "med" | "fast", number>
> = Object.freeze({
  slow: 1000,
  med: 750,
  fast: 500,
});

/**
 * Maps an OOXML transition speed token to its calibrated default duration in
 * milliseconds. Trims, lower-cases, and accepts `med` / `medium`. Returns
 * `undefined` for missing or unknown tokens.
 */
export function resolveTransitionSpeedDurationMs(
  speed: unknown,
): number | undefined {
  if (typeof speed !== "string") return undefined;
  const token = speed.trim().toLowerCase();
  if (token === "slow") return TRANSITION_SPEED_DURATIONS.slow;
  if (token === "med" || token === "medium") {
    return TRANSITION_SPEED_DURATIONS.med;
  }
  if (token === "fast") return TRANSITION_SPEED_DURATIONS.fast;
  return undefined;
}

export type TransitionEasing = "smoothstep" | "linear";

/**
 * Easing curve applied to the linear time fraction for a transition kind.
 *
 * Calibrated from COM pass 1: PowerPoint's fade and push progress follow an
 * ease-in-out smoothstep curve (push smoothstep fit rms 0.010 vs linear 0.038;
 * fade smoothstep fit rms 0.013 vs linear 0.046). Wipe translates linearly
 * (linearity rms 4.5 px over the whole slide width), and cut is instantaneous;
 * all other kinds currently stay linear pending per-effect measurements.
 */
export function transitionEasing(kind: string): TransitionEasing {
  const normalized = normalizeTransitionKind(kind);
  return normalized === "fade" || normalized === "push"
    ? "smoothstep"
    : "linear";
}

/**
 * Maps a linear 0..1 timeline progress to the effect's calibrated eased
 * progress. Non-finite values clamp to 0 like the renderer; 0 and 1 are exact
 * fixed points. `smoothstep(p) = p²(3 − 2p)`.
 */
export function transitionEasedProgress(kind: string, progress: number): number {
  const p =
    typeof progress !== "number" || !Number.isFinite(progress)
      ? 0
      : progress <= 0
        ? 0
        : progress >= 1
          ? 1
          : progress;
  if (transitionEasing(kind) === "smoothstep") return p * p * (3 - 2 * p);
  return p;
}

/**
 * Wipe soft-edge calibration: full linear alpha ramp width as a fraction of
 * the travel-axis slide dimension (width for l/r, height for u/d).
 *
 * COM pass 1 measured a 10–90% feather of 606.5 px on a 1280 px slide
 * (47.4% of width) and a full linear ramp of ≈758 px (59.2% of width); for a
 * linear ramp 10–90% spans 0.8 of the full width, so 0.59 × 0.8 = 47.2%.
 */
export const WIPE_FEATHER_FULL_WIDTH_RATIO = 0.59;

/**
 * Empirical gamma of PowerPoint's mid-fade blend space from COM pass 1
 * (predicted to reduce linear-sRGB blend residual MAE from 19–27 to ≈10–12,
 * though not to zero; H.264 chroma shifts also contaminate the measurement).
 *
 * Canvas2D applies this transfer per pixel in `drawFade` whenever offscreen
 * 2D surfaces / `getImageData` are available (browser canvas or
 * OffscreenCanvas), using `fadeGammaBlendChannel`-equivalent channel math. On
 * minimal/mock contexts or when readback fails it falls back to the opaque
 * linear sRGB crossfade. Pass 3 measured fade mid-frame mismatch dropping from
 * 49.6/55.9/45.2% to 48.3/3.1/1.5% and MAE 27.2/28.3/24.4 to 18.5/19.0/18.0
 * (benchmarks/com-fidelity/REPORT-pass3.md §2).
 */
export const FADE_BLEND_GAMMA = 1.6;

/**
 * Separable per-channel gamma-aware crossfade for unit (0..1) sRGB-encoded
 * channel values. `gamma = 1` matches a linear sRGB crossfade; the default
 * `FADE_BLEND_GAMMA` (~1.6) approximates PowerPoint's observed fade blend.
 * Inputs/outputs are clamped to 0..1; endpoints are exact.
 */
export function fadeGammaBlendChannel(
  from: number,
  to: number,
  progress: number,
  gamma: number = FADE_BLEND_GAMMA,
): number {
  const clamp01 = (value: number): number =>
    typeof value === "number" && Number.isFinite(value)
      ? value <= 0
        ? 0
        : value >= 1
          ? 1
          : value
      : 0;
  const f = clamp01(from);
  const t = clamp01(to);
  const p = clamp01(progress);
  if (p <= 0) return f;
  if (p >= 1) return t;
  const g =
    typeof gamma === "number" && Number.isFinite(gamma) && gamma > 0
      ? gamma
      : 1;
  if (g === 1) return (1 - p) * f + p * t;
  return Math.pow(
    (1 - p) * Math.pow(f, g) + p * Math.pow(t, g),
    1 / g,
  );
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
  // Explicit duration (`p14:dur` parsed into SceneTransition.durationMs, or a
  // raw `dur` attribute when callers build transitions by hand) always wins.
  // Slide XML parsing must only populate durationMs from the official p14
  // namespace; PowerPoint ignores `dur` in other namespaces (pass 3 finding).
  let explicitDuration: number | undefined;
  if (
    typeof transition.durationMs === "number" &&
    Number.isFinite(transition.durationMs)
  ) {
    explicitDuration = transition.durationMs;
  } else {
    const rawDur = rawAttribute(raw, "dur");
    if (rawDur !== undefined) {
      const parsed = Number(rawDur.trim());
      if (Number.isFinite(parsed)) explicitDuration = parsed;
    }
  }
  if (explicitDuration !== undefined) {
    descriptor.durationMs = explicitDuration;
  } else {
    // Speed default calibration only fills in when no explicit duration was
    // declared; unknown/missing speeds stay undefined for caller fallbacks.
    const speedDurationMs = resolveTransitionSpeedDurationMs(descriptor.speed);
    if (speedDurationMs !== undefined) descriptor.durationMs = speedDurationMs;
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
