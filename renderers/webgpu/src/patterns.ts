// Deterministic test-card frames for exercising the WGSL transition effects
// without external images. Pure helpers plus a tiny WGSL pattern shader.

import { readFileSync } from "node:fs";
import { effect as createVgpuEffect, target } from "vgpu";
import type { Gpu, ShaderSource, Target } from "vgpu";
import { prepareShader } from "@vgpu/wgsl/prepare";

/** Two fixed patterns: "from" (warm quadrants) and "to" (cool quadrants). */
export type PatternMode = "from" | "to";

/** Default test-card size (both dimensions even, 16:9). */
export const DEFAULT_PATTERN_SIZE: readonly [number, number] = [64, 36];

/** The 8x8 px white orientation marker painted in the top-left corner. */
export const PATTERN_MARKER_SIZE = 8;

/** Raw WGSL for the deterministic pattern shader. */
export function loadPatternSource(): string {
  return readFileSync(new URL("./wgsl/pattern.wgsl", import.meta.url), "utf8");
}

let patternShader: ShaderSource | undefined;

/** Prepared pattern shader (cached). */
export function preparePatternShader(): ShaderSource {
  if (!patternShader) {
    patternShader = prepareShader(
      loadPatternSource(),
      "neoxml-renderer-webgpu/src/wgsl/pattern.wgsl",
    );
  }
  return patternShader;
}

/** Options for `createPatternTarget`. */
export interface PatternTargetOptions {
  readonly mode: PatternMode;
  readonly size?: readonly [number, number];
  readonly label?: string;
}

/**
 * Render a deterministic test-card pattern into a fresh offscreen target.
 * The caller owns the target (released when the gpu is disposed).
 */
export function createPatternTarget(
  gpu: Gpu,
  options: PatternTargetOptions,
): Target {
  const size = options.size ?? DEFAULT_PATTERN_SIZE;
  const out = target(gpu, { size, label: options.label ?? `pattern-${options.mode}` });
  const fx = createVgpuEffect(gpu, preparePatternShader(), {
    label: options.label ?? `pattern-${options.mode}`,
    set: {
      params: {
        mode: options.mode === "from" ? 0 : 1,
        size: [size[0], size[1]],
      },
    },
  });
  try {
    fx.draw(out);
  } finally {
    fx.dispose();
  }
  return out;
}
