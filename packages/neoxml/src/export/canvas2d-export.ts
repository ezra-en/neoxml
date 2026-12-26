/**
 * Canvas2D export frame compositor (browser / worker; no Node imports).
 *
 * Renders one frame of an `ExportPlan` produced by `planExport`:
 * - Slide segments sample the scene at the frame's clamped local time with
 *   `sampleSlideAt`, then render it with `renderSlide` (with optional images).
 * - Morph transition segments sample the outgoing slide at its end and the
 *   incoming slide at time 0, blend them with `sampleMorphScene`, and render
 *   the resulting effective scene with `renderSlide`.
 * - Other transition segments pre-render the outgoing (at its end) and
 *   incoming (at time 0) effective scenes into scratch canvases and composite
 *   them with `renderTransition2D` at the frame's transition progress.
 *   Tier 1/2/3 effects that Canvas2D cannot render exactly automatically fall
 *   back to fade and surface `exact: false` + `warning` from the compositor.
 *
 * Scaling / clearing contract:
 * - Output is the logical rect `(0, 0, plan.width, plan.height)` in the
 *   caller's current coordinate space (an existing transform such as DPR
 *   scaling is preserved; it is never reset). Slides are stretched to fill the
 *   plan size exactly: `scaleX = plan.width / scene.width`,
 *   `scaleY = plan.height / scene.height` (no letterboxing).
 * - Each frame clears only the output rect first, clips drawing to it, and
 *   wraps all state changes in save/restore; the caller's alpha, transform,
 *   clip and composite state are restored on exit.
 * - Transition frames bypass `sampleSlideAt` for the incoming slide's start
 *   state only in the sense that time 0 is sampled explicitly; outgoing slides
 *   use their slide segment's duration as the end time.
 *
 * Scratch canvases:
 * - Transition calls create two scratch canvases per frame via
 *   `options.createCanvas(width, height)`, falling back to `OffscreenCanvas`
 *   and then `document.createElement("canvas")`. If none is available (or the
 *   returned canvas has no 2D context), the call throws an `Error`; pass a
 *   factory in non-DOM hosts.
 *
 * Invalid `frameIndex` values, invalid plan dimensions, or missing scenes
 * return `{ exact: false, warning }` without touching `ctx`.
 *
 * Importing this module touches no DOM globals (safe under Bun/Node); DOM /
 * canvas globals are only read inside `renderExportFrame` when needed.
 */

import { sampleSlideAt } from "../animation/sample.ts";
import {
  renderSlide,
  type ImageProvider,
} from "../render/canvas2d.ts";
import { renderTransition2D } from "../render/canvas2d-transition.ts";
import type { SlideScene } from "../scene/types.ts";
import {
  classifyTransition,
  describeTransition,
  normalizeTransitionKind,
} from "../transition/describe.ts";
import { sampleMorphScene } from "../transition/morph.ts";
import type {
  TransitionDescriptor,
  TransitionFrameSource,
  TransitionRenderResult,
  TransitionRequest,
} from "../transition/types.ts";
import { frameInfoAt, type ExportPlan } from "./plan.ts";

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type ScratchCanvas = HTMLCanvasElement | OffscreenCanvas;
export type ExportCanvasFactory = (width: number, height: number) => ScratchCanvas;

export interface ExportRendererOptions {
  /** Preloaded image provider (e.g. an `ImageStore`) passed to `renderSlide`. */
  images?: ImageProvider;
}

export interface ExportFrameRenderOptions extends ExportRendererOptions {
  /** Scratch canvas factory for non-morph transitions; default OffscreenCanvas / DOM canvas. */
  createCanvas?: ExportCanvasFactory;
}

export interface ExportRenderResult {
  /** True when the requested effect was rendered as requested (no fallback). */
  exact: boolean;
  warning?: string;
  /** Effect kind actually rendered (transition segments only). */
  usedKind?: string;
}

function isUsableSize(width: number, height: number): boolean {
  return (
    typeof width === "number" &&
    Number.isFinite(width) &&
    width > 0 &&
    typeof height === "number" &&
    Number.isFinite(height) &&
    height > 0
  );
}

/**
 * Renders `scene` into `ctx` stretched from the scene's px dimensions to
 * `targetWidth x targetHeight`, clearing and clipping to the target rect.
 * `ctx`'s incoming transform is preserved; all changes are save/restore'd.
 */
function renderSceneToTarget(
  ctx: Ctx2D,
  scene: SlideScene,
  targetWidth: number,
  targetHeight: number,
  images: ImageProvider | undefined,
): void {
  const sceneWidth =
    typeof scene.width === "number" && Number.isFinite(scene.width) && scene.width > 0
      ? scene.width
      : targetWidth;
  const sceneHeight =
    typeof scene.height === "number" && Number.isFinite(scene.height) && scene.height > 0
      ? scene.height
      : targetHeight;
  const scaleX = sceneWidth > 0 ? targetWidth / sceneWidth : 1;
  const scaleY = sceneHeight > 0 ? targetHeight / sceneHeight : 1;
  ctx.save();
  try {
    ctx.clearRect(0, 0, targetWidth, targetHeight);
    ctx.beginPath();
    ctx.rect(0, 0, targetWidth, targetHeight);
    ctx.clip();
    if (scaleX !== 1 || scaleY !== 1) {
      ctx.scale(scaleX, scaleY);
    }
    renderSlide(ctx, scene, { clear: false, images });
  } finally {
    ctx.restore();
  }
}

/** Outgoing slide end time in the plan (falls back to the scene timeline duration). */
function outgoingEndTimeMs(plan: ExportPlan, slideIndex: number, scene: SlideScene): number {
  for (const segment of plan.segments) {
    if (segment.kind === "slide" && segment.slideIndex === slideIndex) {
      return segment.durationMs;
    }
  }
  const timelineDuration = scene.timeline?.durationMs;
  return typeof timelineDuration === "number" &&
    Number.isFinite(timelineDuration) &&
    timelineDuration > 0
    ? timelineDuration
    : 0;
}

function createScratchCanvas(
  width: number,
  height: number,
  factory: ExportCanvasFactory | undefined,
): ScratchCanvas {
  if (typeof factory === "function") {
    return factory(width, height);
  }
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new Error(
    "renderExportFrame: transition rendering needs a scratch canvas, but no canvas factory is available (pass options.createCanvas or run in a browser/worker)",
  );
}

function scratchContext2D(canvas: ScratchCanvas): Ctx2D {
  const getContext =
    canvas !== null && typeof canvas === "object"
      ? (canvas as { getContext?: (contextId: string) => unknown }).getContext
      : undefined;
  const ctx = typeof getContext === "function" ? getContext.call(canvas, "2d") : null;
  if (ctx === null || ctx === undefined) {
    throw new Error("renderExportFrame: scratch canvas did not provide a 2D context");
  }
  return ctx as Ctx2D;
}

function preRenderFrameSource(
  scene: SlideScene,
  targetWidth: number,
  targetHeight: number,
  images: ImageProvider | undefined,
  factory: ExportCanvasFactory | undefined,
): TransitionFrameSource {
  const canvas = createScratchCanvas(targetWidth, targetHeight, factory);
  const scratchCtx = scratchContext2D(canvas);
  renderSceneToTarget(scratchCtx, scene, targetWidth, targetHeight, images);
  return {
    width: targetWidth,
    height: targetHeight,
    image: canvas as CanvasImageSource | OffscreenCanvas,
  };
}

function resolveTransitionDescriptor(
  segmentKind: string | undefined,
  sceneTransition: SlideScene["transition"],
): { descriptor: TransitionDescriptor | undefined; transitionForMorph: SlideScene["transition"] } {
  const described = describeTransition(sceneTransition);
  const normalizedPlanKind =
    typeof segmentKind === "string" ? normalizeTransitionKind(segmentKind) : "";

  if (described !== undefined) {
    if (normalizedPlanKind !== "" && normalizedPlanKind !== described.kind) {
      return {
        descriptor: {
          ...described,
          kind: normalizedPlanKind,
          tier: classifyTransition(normalizedPlanKind),
        },
        transitionForMorph: sceneTransition,
      };
    }
    return { descriptor: described, transitionForMorph: sceneTransition };
  }
  if (normalizedPlanKind !== "") {
    return {
      descriptor: {
        kind: normalizedPlanKind,
        tier: classifyTransition(normalizedPlanKind),
      },
      // No scene transition metadata to pass through (e.g. manual plan).
      transitionForMorph: undefined,
    };
  }
  return { descriptor: undefined, transitionForMorph: undefined };
}

/**
 * Renders frame `frameIndex` of `plan` into `ctx`.
 *
 * Frame and plan metadata are looked up from `plan`; scenes are indexed by
 * the plan's 1-based `slideIndex` / `fromSlideIndex` into `scenes`. Returns
 * `exact: false` plus a `warning` for out-of-range/invalid requests, missing
 * scenes, or Canvas2D transition fallbacks; scratch-canvas failures throw.
 */
export function renderExportFrame(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  scenes: readonly SlideScene[],
  plan: ExportPlan,
  frameIndex: number,
  options?: ExportFrameRenderOptions,
): ExportRenderResult {
  const info = frameInfoAt(plan, frameIndex);
  if (info === undefined) {
    return {
      exact: false,
      warning: `renderExportFrame: frameIndex ${String(frameIndex)} is outside the plan frame range [0, ${plan?.totalFrames ?? 0})`,
    };
  }
  if (!isUsableSize(plan.width, plan.height)) {
    return {
      exact: false,
      warning: `renderExportFrame: plan width/height must be positive finite numbers (got ${String(plan.width)}x${String(plan.height)})`,
    };
  }
  if (!ctx || typeof ctx.save !== "function") {
    return { exact: false, warning: "renderExportFrame: a 2D canvas context is required" };
  }

  const sceneList: readonly SlideScene[] = Array.isArray(scenes) ? scenes : [];
  const opts: ExportFrameRenderOptions =
    options !== null && typeof options === "object" ? options : {};
  const images = opts.images;
  const incomingScene = sceneList[info.slideIndex - 1];
  if (incomingScene === undefined) {
    return {
      exact: false,
      warning: `renderExportFrame: scene for slide ${info.slideIndex} is missing`,
    };
  }

  if (info.kind === "slide") {
    const effective = sampleSlideAt(incomingScene, info.localTimeMs);
    renderSceneToTarget(ctx, effective, plan.width, plan.height, images);
    return { exact: true };
  }

  const segment = plan.segments[info.segmentIndex];
  const outgoingIndex = segment?.fromSlideIndex ?? info.fromSlideIndex;
  if (typeof outgoingIndex !== "number" || !Number.isInteger(outgoingIndex) || outgoingIndex < 1) {
    return {
      exact: false,
      warning: `renderExportFrame: transition segment ${info.segmentIndex} has no valid outgoing slide index`,
    };
  }
  const outgoingScene = sceneList[outgoingIndex - 1];
  if (outgoingScene === undefined) {
    return {
      exact: false,
      warning: `renderExportFrame: outgoing scene for slide ${outgoingIndex} is missing`,
    };
  }

  const { descriptor, transitionForMorph } = resolveTransitionDescriptor(
    segment?.transitionKind,
    incomingScene.transition,
  );
  if (descriptor === undefined) {
    return {
      exact: false,
      warning: `renderExportFrame: transition segment ${info.segmentIndex} has no transition descriptor`,
    };
  }

  const outgoingEndMs = outgoingEndTimeMs(plan, outgoingIndex, outgoingScene);
  const effectiveFrom = sampleSlideAt(outgoingScene, outgoingEndMs);
  const effectiveTo = sampleSlideAt(incomingScene, 0);

  if (descriptor.kind === "morph") {
    const morph = sampleMorphScene(
      effectiveFrom,
      effectiveTo,
      transitionForMorph,
      info.progress,
    );
    renderSceneToTarget(ctx, morph.scene, plan.width, plan.height, images);
    const warning = morph.warnings.length > 0 ? morph.warnings.join("; ") : undefined;
    return {
      exact: !morph.fallback,
      usedKind: "morph",
      ...(warning !== undefined ? { warning } : {}),
    };
  }

  const fromSource = preRenderFrameSource(
    effectiveFrom,
    plan.width,
    plan.height,
    images,
    opts.createCanvas,
  );
  const toSource = preRenderFrameSource(
    effectiveTo,
    plan.width,
    plan.height,
    images,
    opts.createCanvas,
  );
  const request: TransitionRequest = {
    effect: descriptor,
    progress: info.progress,
    width: plan.width,
    height: plan.height,
    from: fromSource,
    to: toSource,
  };

  let result: TransitionRenderResult;
  ctx.save();
  try {
    ctx.clearRect(0, 0, plan.width, plan.height);
    ctx.beginPath();
    ctx.rect(0, 0, plan.width, plan.height);
    ctx.clip();
    result = renderTransition2D(ctx, request);
  } finally {
    ctx.restore();
  }
  return result;
}
