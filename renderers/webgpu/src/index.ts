// neoxml-renderer-webgpu: optional WebGPU (vgpu + WGSL) transition shaders
// and deterministic headless pixel-test helpers for neoxml.
//
// This is a separate, opt-in package. It is NOT imported by `neoxml` core,
// which stays free of runtime dependencies.

export {
  DEFAULT_DIRECTION,
  EFFECT_KINDS,
  clampProgress,
  createEffect,
  createLinearSampler,
  directionVector,
  isEffectKind,
  loadEffectSource,
  normalizeDirection,
  prepareEffectShader,
  renderEffectFrame,
} from "./effects.ts";
export type {
  CreateEffectOptions,
  Direction,
  EffectFrameParams,
  EffectKind,
  EffectTexture,
  RenderEffectFrameOptions,
  RendererSampler,
  TransitionEffect,
  TransitionParams,
} from "./effects.ts";
export {
  DEFAULT_PATTERN_SIZE,
  PATTERN_MARKER_SIZE,
  createPatternTarget,
  loadPatternSource,
  preparePatternShader,
} from "./patterns.ts";
export type { PatternMode, PatternTargetOptions } from "./patterns.ts";
