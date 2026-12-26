// WGSL transition effects for the optional neoxml WebGPU renderer.
//
// This module is intentionally separate from `packages/neoxml` (zero runtime
// dependencies): it depends on `vgpu` and is only imported by hosts that opt
// in to WebGPU. Keep runtime helpers pure so tests can import the constants
// and math helpers without a GPU adapter.

import { readFileSync } from "node:fs";
import { effect as createVgpuEffect, sampler as createSampler } from "vgpu";
import type { Effect, Gpu, ShaderSource, Target, Texture } from "vgpu";
import { prepareShader } from "@vgpu/wgsl/prepare";

/** Transition effects ported from the WebGL2 transition pack to WGSL. */
export type EffectKind = "fade" | "push" | "wipe" | "ripple" | "vortex";

/** OOXML transition directions, normalized to single letters. */
export type Direction = "l" | "r" | "u" | "d";

/** Every supported effect kind, in stable order. */
export const EFFECT_KINDS: readonly EffectKind[] = [
  "fade",
  "push",
  "wipe",
  "ripple",
  "vortex",
];

/** PowerPoint's default transition direction. */
export const DEFAULT_DIRECTION: Direction = "l";

/** Texture input accepted by the effects: a render target or standalone texture. */
export type EffectTexture = Target | Texture;

/** Sampler handle returned by vgpu's `sampler()`. */
export type RendererSampler = ReturnType<typeof createSampler>;

/** Parameters describing one transition frame. */
export interface TransitionParams {
  readonly kind: EffectKind;
  /** Linear progress in 0..1 (values outside the range are clamped). */
  readonly progress: number;
  /** Motion direction; defaults to "l". */
  readonly direction?: Direction;
  /** Width / height used by the radial effects (ripple, vortex). */
  readonly aspect?: number;
}

/** Per-frame parameters for an effect bound via `createEffect`. */
export interface EffectFrameParams {
  readonly progress: number;
  readonly direction?: Direction;
  readonly aspect?: number;
}

/** Options for `createEffect`. */
export interface CreateEffectOptions {
  /** Outgoing slide (sampled as `fromTex`). */
  readonly from: EffectTexture;
  /** Incoming slide (sampled as `toTex`). */
  readonly to: EffectTexture;
  /** Motion direction; defaults to "l". */
  readonly direction?: Direction;
  /** Default aspect ratio for radial effects; defaults to the output target aspect. */
  readonly aspect?: number;
  /** Linear sampler override; defaults to a clamp-to-edge linear sampler. */
  readonly sampler?: RendererSampler;
  /** Pre-prepared shader override (e.g. from a bundler `.wgsl` import). */
  readonly shader?: ShaderSource;
  /** Debug label passed to vgpu. */
  readonly label?: string;
}

/** A reusable transition effect bound to a fixed pair of input textures. */
export interface TransitionEffect {
  readonly kind: EffectKind;
  /** The underlying vgpu effect (exposed for advanced frame/pass plumbing). */
  readonly effect: Effect;
  /** The prepared shader backing this effect. */
  readonly shader: ShaderSource;
  /**
   * Update uniforms and draw the transition into `out`.
   * Returns the clamped progress that was rendered.
   */
  render(
    progress: number,
    out: Target,
    overrides?: { direction?: Direction; aspect?: number },
  ): number;
  /**
   * Update uniforms without drawing (useful before encoding into a vgpu frame).
   * Returns the clamped progress that was written.
   */
  update(params: EffectFrameParams, out?: { size: readonly [number, number] }): number;
  /** Retire the underlying vgpu effect; borrowed inputs and the sampler stay alive. */
  dispose(): void;
}

/** Options for the one-shot `renderEffectFrame` helper. */
export interface RenderEffectFrameOptions extends CreateEffectOptions {
  readonly kind: EffectKind;
  readonly progress: number;
  readonly out: Target;
  readonly direction?: Direction;
}

/** True when `value` is a supported effect kind. */
export function isEffectKind(value: unknown): value is EffectKind {
  return typeof value === "string" && (EFFECT_KINDS as readonly string[]).includes(value);
}

/** Clamp transition progress to 0..1; non-finite values collapse to 0. */
export function clampProgress(progress: number): number {
  if (typeof progress !== "number" || !Number.isFinite(progress)) return 0;
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  return progress;
}

/**
 * Normalize a direction token to l/r/u/d. Accepts single letters and the
 * common word forms; unknown/missing values default to "l" (the same default
 * as the WebGL2 transition renderer).
 */
export function normalizeDirection(direction: string | undefined | null): Direction {
  if (typeof direction !== "string") return DEFAULT_DIRECTION;
  switch (direction.trim().toLowerCase()) {
    case "l":
    case "left":
    case "w":
    case "west":
      return "l";
    case "r":
    case "right":
    case "e":
    case "east":
      return "r";
    case "u":
    case "up":
    case "n":
    case "north":
      return "u";
    case "d":
    case "down":
    case "s":
    case "south":
      return "d";
    default:
      return DEFAULT_DIRECTION;
  }
}

/**
 * Motion vector for a direction in vgpu's top-origin UV space (y grows down):
 * l = (-1, 0), r = (1, 0), u = (0, -1), d = (0, 1).
 */
export function directionVector(direction: string | undefined | null): [number, number] {
  switch (normalizeDirection(direction)) {
    case "l":
      return [-1, 0];
    case "r":
      return [1, 0];
    case "u":
      return [0, -1];
    case "d":
      return [0, 1];
  }
}

/** Raw WGSL source for a transition effect (read from `src/wgsl/<kind>.wgsl`). */
export function loadEffectSource(kind: EffectKind): string {
  if (!isEffectKind(kind)) {
    throw new RangeError(
      `Unknown effect kind "${String(kind)}". Expected one of: ${EFFECT_KINDS.join(", ")}`,
    );
  }
  const url = new URL(`./wgsl/${kind}.wgsl`, import.meta.url);
  return readFileSync(url, "utf8");
}

const preparedCache = new Map<EffectKind, ShaderSource>();

/**
 * Reflect and prepare the WGSL for an effect. Results are cached per kind
 * because prepared shaders are immutable and parsing is the expensive step.
 */
export function prepareEffectShader(kind: EffectKind): ShaderSource {
  const cached = preparedCache.get(kind);
  if (cached) return cached;
  const prepared = prepareShader(
    loadEffectSource(kind),
    `neoxml-renderer-webgpu/src/wgsl/${kind}.wgsl`,
  );
  preparedCache.set(kind, prepared);
  return prepared;
}

/** Create the default clamp-to-edge linear sampler used by the effects. */
export function createLinearSampler(gpu: Gpu): RendererSampler {
  return createSampler(gpu, {
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  });
}

function aspectFor(
  explicit: number | undefined,
  out: { size: readonly [number, number] },
): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) return explicit;
  const [width, height] = out.size;
  return height > 0 ? width / height : 1;
}

/**
 * Bind a WGSL transition effect to a pair of input textures.
 * The inputs are borrowed: disposing the returned handle never destroys them.
 */
export function createEffect(
  gpu: Gpu,
  kind: EffectKind,
  options: CreateEffectOptions,
): TransitionEffect {
  if (!isEffectKind(kind)) {
    throw new RangeError(
      `Unknown effect kind "${String(kind)}". Expected one of: ${EFFECT_KINDS.join(", ")}`,
    );
  }
  const shader = options.shader ?? prepareEffectShader(kind);
  const sampler = options.sampler ?? createLinearSampler(gpu);
  const baseDirection = normalizeDirection(options.direction);
  const base = createVgpuEffect(gpu, shader, {
    label: options.label ?? `neoxml-transition-${kind}`,
    set: {
      params: {
        progress: 0,
        dir: directionVector(baseDirection),
        aspect: options.aspect ?? 1,
      },
      fromTex: options.from,
      toTex: options.to,
      samp: sampler,
    },
  });

  const update = (
    params: EffectFrameParams,
    out?: { size: readonly [number, number] },
  ): number => {
    const progress = clampProgress(params.progress);
    const direction = normalizeDirection(params.direction ?? baseDirection);
    const aspect = aspectFor(
      params.aspect ?? options.aspect,
      out ?? { size: [1, 1] },
    );
    base.set({
      params: {
        progress,
        dir: directionVector(direction),
        aspect,
      },
    });
    return progress;
  };

  return {
    kind,
    effect: base,
    shader,
    render(progress, out, overrides) {
      const clamped = update(
        {
          progress,
          direction: overrides?.direction,
          aspect: overrides?.aspect,
        },
        out,
      );
      base.draw(out);
      return clamped;
    },
    update,
    dispose() {
      base.dispose();
    },
  };
}

/**
 * One-shot helper: create an effect, draw one frame into `out`, retire it.
 * Returns the clamped progress that was rendered.
 */
export function renderEffectFrame(
  gpu: Gpu,
  options: RenderEffectFrameOptions,
): number {
  const fx = createEffect(gpu, options.kind, options);
  try {
    return fx.render(options.progress, options.out);
  } finally {
    fx.dispose();
  }
}
