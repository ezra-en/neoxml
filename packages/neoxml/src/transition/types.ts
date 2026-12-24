// Shared transition contracts (see docs/transitions.md).
// Tier definitions:
//   0 = 2D compositing / masks
//   1 = vector morph / affine
//   2 = 3D textured quads / projected geometry
//   3 = fragment / distortion shaders

import type { SceneTransition } from "../scene/types.ts";

export type TransitionTier = 0 | 1 | 2 | 3;

export interface TransitionDescriptor {
  /** Normalized lower-case effect local name: fade, push, wipe, morph, cube, ... */
  kind: string;
  tier: TransitionTier;
  speed?: string;
  durationMs?: number;
  direction?: string;
  /** e.g. morph option "byObject" | "byWord" | "byChar". */
  option?: string;
  /** Effect element attributes (debugging / calibration). */
  raw?: Record<string, string>;
}

export interface TransitionCapabilities {
  /** Highest tier this renderer implements precisely. */
  maxTier: TransitionTier;
  /** Optional allow-list of supported kinds; undefined = all kinds up to maxTier. */
  kinds?: readonly string[];
  /** Whether unsupported requests should be rendered with a fallback. */
  fallback?: boolean;
}

export interface TransitionFrameSource {
  width: number;
  height: number;
  /** Pre-rendered slide frame, preferred by GPU compositors. */
  image?: CanvasImageSource | OffscreenCanvas;
  /** Draw the frame into a 2D context when no raster image is available. */
  draw?: (
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  ) => void;
}

export interface TransitionRequest {
  effect: TransitionDescriptor;
  /** 0..1 */
  progress: number;
  width: number;
  height: number;
  from: TransitionFrameSource;
  to: TransitionFrameSource;
}

export interface TransitionRenderResult {
  /** True when the requested effect was rendered as requested. */
  exact: boolean;
  usedKind: string;
  warning?: string;
}

export interface MorphOptions {
  /** Cap on matched shape pairs (safety). */
  maxMatches?: number;
  /** Morph mode: "byObject" (default), "byWord", or "byChar". */
  option?: string;
}

export interface MorphResult {
  /** Effective scene for the given progress (inputs must not be mutated). */
  scene: import("../scene/types.ts").SlideScene;
  matched: number;
  fromOnly: number;
  toOnly: number;
  /** True when the whole transition fell back to crossfade. */
  fallback: boolean;
  warnings: string[];
}

export interface TransitionRenderOptions {
  capabilities?: TransitionCapabilities;
}
