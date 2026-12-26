/**
 * Browser-side export session for the neoxml fixed-FPS video exporter.
 *
 * This module is bundled by Bun.build (target "browser") and served to a
 * headless Chromium page by export.ts. All neoxml work happens here:
 * - Presentation.open(deck bytes)
 * - SceneBuilder without a measurer for planning metadata (metaScenes)
 * - planExport(metaScenes, options) -> fixed-FPS timeline
 * - SceneBuilder with a Canvas2D text measurer for real render scenes,
 *   built lazily per slide and cached; images loaded lazily via ImageStore
 * - renderExportFrame(ctx, scenes, plan, frameIndex, { images, createCanvas })
 *   on a single canvas sized to plan.width x plan.height, returned as a PNG
 *   data URL.
 */
import {
  Presentation,
  planExport,
  frameInfoAt,
  type ExportFrameInfo,
  type ExportPlan,
  type ExportPlanOptions,
  type SlideScene,
} from "../../packages/neoxml/src/index.ts";
import { SceneBuilder } from "../../packages/neoxml/src/scene/build.ts";
import { renderExportFrame } from "../../packages/neoxml/src/export/canvas2d-export.ts";
import { ImageStore, type ImageLoadFailure } from "../../packages/neoxml/src/render/images.ts";
import { createCanvasTextMeasurer } from "../../packages/neoxml/src/layout/measure.ts";

export interface VideoExportInitOptions {
  deckUrl: string;
  fps: number;
  width: number;
  height: number;
  defaultSlideDurationMs: number;
  defaultTransitionDurationMs: number;
  includeTransitions?: boolean;
}

export interface VideoExportTimings {
  deckFetchMs: number;
  presentationOpenMs: number;
  metaScenesBuildMs: number;
  planMs: number;
  sceneBuildMs: number;
  imageLoadMs: number;
  frameRenderMs: number;
  pngEncodeMs: number;
}

export interface VideoExportStats {
  plan: ExportPlan;
  scenes: {
    slideCount: number;
    builtSlides: number[];
    imagesLoaded: number;
    imageFailures: Array<ImageLoadFailure & { slideIndex: number }>;
  };
  render: {
    framesRendered: number;
    nonExactFrames: number;
  };
  warnings: string[];
  timings: VideoExportTimings;
}

export interface VideoExportApi {
  init(options: VideoExportInitOptions): Promise<VideoExportStats>;
  renderFrame(frameIndex: number): Promise<string>;
  getStats(): VideoExportStats;
}

interface Session {
  presentation: Presentation;
  plan: ExportPlan;
  renderBuilder: SceneBuilder;
  images: ImageStore;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  scenes: Map<number, Promise<SlideScene>>;
  builtSlides: Set<number>;
  imageParts: Set<string>;
  imageFailures: Array<ImageLoadFailure & { slideIndex: number }>;
  warnings: Map<string, number>;
  framesRendered: number;
  nonExactFrames: number;
  timings: VideoExportTimings;
}

let session: Session | undefined;

function addWarning(s: Session, message: string): void {
  const text = message.trim();
  if (text === "") return;
  s.warnings.set(text, (s.warnings.get(text) ?? 0) + 1);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundedTimings(t: VideoExportTimings): VideoExportTimings {
  return {
    deckFetchMs: round1(t.deckFetchMs),
    presentationOpenMs: round1(t.presentationOpenMs),
    metaScenesBuildMs: round1(t.metaScenesBuildMs),
    planMs: round1(t.planMs),
    sceneBuildMs: round1(t.sceneBuildMs),
    imageLoadMs: round1(t.imageLoadMs),
    frameRenderMs: round1(t.frameRenderMs),
    pngEncodeMs: round1(t.pngEncodeMs),
  };
}

function formatWarnings(s: Session): string[] {
  const out: string[] = [];
  for (const [message, count] of s.warnings) {
    out.push(count > 1 ? `${message} (x${count})` : message);
  }
  return out;
}

function getScene(s: Session, slideIndex: number): Promise<SlideScene> {
  let pending = s.scenes.get(slideIndex);
  if (pending === undefined) {
    pending = (async (): Promise<SlideScene> => {
      const buildStart = performance.now();
      const scene = await s.renderBuilder.buildSlide(slideIndex);
      s.timings.sceneBuildMs += performance.now() - buildStart;
      s.builtSlides.add(slideIndex);

      const loadStart = performance.now();
      const loaded = await s.images.loadScene(scene);
      s.timings.imageLoadMs += performance.now() - loadStart;
      for (const part of loaded.loaded) s.imageParts.add(part);
      for (const failure of loaded.failed) {
        s.imageFailures.push({
          slideIndex,
          part: failure.part,
          error: failure.error,
        });
      }
      for (const warning of scene.warnings) addWarning(s, warning);
      return scene;
    })();
    s.scenes.set(slideIndex, pending);
  }
  return pending;
}

function getStats(): VideoExportStats {
  if (session === undefined) throw new Error("export session is not initialized");
  const s = session;
  return {
    plan: s.plan,
    scenes: {
      slideCount: s.presentation.slideCount,
      builtSlides: [...s.builtSlides].sort((a, b) => a - b),
      imagesLoaded: s.imageParts.size,
      imageFailures: [...s.imageFailures],
    },
    render: {
      framesRendered: s.framesRendered,
      nonExactFrames: s.nonExactFrames,
    },
    warnings: formatWarnings(s),
    timings: roundedTimings(s.timings),
  };
}

async function init(options: VideoExportInitOptions): Promise<VideoExportStats> {
  session = undefined;
  const timings: VideoExportTimings = {
    deckFetchMs: 0,
    presentationOpenMs: 0,
    metaScenesBuildMs: 0,
    planMs: 0,
    sceneBuildMs: 0,
    imageLoadMs: 0,
    frameRenderMs: 0,
    pngEncodeMs: 0,
  };

  const fetchStart = performance.now();
  const res = await fetch(options.deckUrl, { cache: "no-store" });
  if (!res.ok) throw new Error(`export: failed to fetch deck (${res.status} ${res.statusText})`);
  const buffer = await res.arrayBuffer();
  timings.deckFetchMs = performance.now() - fetchStart;

  const openStart = performance.now();
  const presentation = await Presentation.open(new Uint8Array(buffer));
  timings.presentationOpenMs = performance.now() - openStart;
  if (presentation.slideCount === 0) throw new Error("export: deck has no slides");

  // Metadata scenes (no text measurer) are enough for the timeline planner.
  const metaStart = performance.now();
  const metaScenes = await new SceneBuilder(presentation).buildAll();
  timings.metaScenesBuildMs = performance.now() - metaStart;

  const planStart = performance.now();
  const planOptions: ExportPlanOptions = {
    fps: options.fps,
    width: options.width,
    height: options.height,
    defaultSlideDurationMs: options.defaultSlideDurationMs,
    defaultTransitionDurationMs: options.defaultTransitionDurationMs,
  };
  if (options.includeTransitions === false) planOptions.includeTransitions = false;
  const plan = planExport(metaScenes, planOptions);
  timings.planMs = performance.now() - planStart;
  if (plan.totalFrames <= 0) throw new Error("export: plan contains no frames");
  if (!Number.isInteger(plan.width) || !Number.isInteger(plan.height) || plan.width <= 0 || plan.height <= 0) {
    throw new Error(`export: invalid plan size ${String(plan.width)}x${String(plan.height)}`);
  }

  // Canvas for actual frame rendering, sized to the plan output.
  const canvas = document.createElement("canvas");
  canvas.id = "export-canvas";
  canvas.width = plan.width;
  canvas.height = plan.height;
  const stage = document.getElementById("stage") ?? document.body;
  stage.append(canvas);
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("export: 2D canvas context unavailable");

  // Text measurer backed by a separate 2D canvas context.
  const measureCanvas = document.createElement("canvas");
  measureCanvas.width = 8;
  measureCanvas.height = 8;
  const measureCtx = measureCanvas.getContext("2d");
  if (measureCtx === null) throw new Error("export: measurement canvas context unavailable");
  const measurer = createCanvasTextMeasurer(measureCtx);

  session = {
    presentation,
    plan,
    renderBuilder: new SceneBuilder(presentation, { measurer }),
    images: new ImageStore(presentation.pkg),
    canvas,
    ctx,
    scenes: new Map(),
    builtSlides: new Set(),
    imageParts: new Set(),
    imageFailures: [],
    warnings: new Map(),
    framesRendered: 0,
    nonExactFrames: 0,
    timings,
  };
  return getStats();
}

async function renderFrame(frameIndex: number): Promise<string> {
  const s = session;
  if (s === undefined) throw new Error("export: renderFrame called before init");
  if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= s.plan.totalFrames) {
    throw new RangeError(
      `export: frameIndex ${String(frameIndex)} is outside [0, ${s.plan.totalFrames})`,
    );
  }
  const info: ExportFrameInfo | undefined = frameInfoAt(s.plan, frameIndex);
  if (info === undefined) throw new Error(`export: no frame info for frame ${frameIndex}`);

  // Only the slide(s) visible on this frame need full text layout + images.
  const needed: number[] = [];
  const from = info.kind === "transition" ? info.fromSlideIndex : undefined;
  if (typeof from === "number") needed.push(from);
  if (!needed.includes(info.slideIndex)) needed.push(info.slideIndex);

  const scenes: SlideScene[] = [];
  for (const slideIndex of needed) {
    scenes[slideIndex - 1] = await getScene(s, slideIndex);
  }

  const renderStart = performance.now();
  const result = renderExportFrame(s.ctx, scenes, s.plan, frameIndex, {
    images: s.images,
    createCanvas: (width: number, height: number): HTMLCanvasElement => {
      const scratch = document.createElement("canvas");
      scratch.width = width;
      scratch.height = height;
      return scratch;
    },
  });
  s.timings.frameRenderMs += performance.now() - renderStart;
  s.framesRendered++;

  if (result.warning !== undefined) {
    // Warnings prefixed "renderExportFrame:" are invalid requests (missing
    // scenes, bad indices), not graceful transition fallbacks: fail loudly.
    if (result.warning.startsWith("renderExportFrame:")) throw new Error(result.warning);
    addWarning(s, result.warning);
  }
  if (!result.exact) s.nonExactFrames++;

  const encodeStart = performance.now();
  const dataUrl = s.canvas.toDataURL("image/png");
  s.timings.pngEncodeMs += performance.now() - encodeStart;
  return dataUrl;
}

const api: VideoExportApi = { init, renderFrame, getStats };

declare global {
  interface Window {
    __neoxmlExport?: VideoExportApi;
  }
}

window.__neoxmlExport = api;
