// Browser-side render worker for the COM fidelity harness.
// Bundled by Bun.build (lib/browser.ts) and served to headless Chromium.
import {
  Presentation,
  SceneBuilder,
  classifyTransition,
  describeTransition,
  sampleMorphScene,
  sampleSlideAt,
  type MorphResult,
  type SceneTransition,
  type SlideScene,
  type SlideTimeline,
  type TransitionDescriptor,
  type TransitionFrameSource,
  type TransitionRenderResult,
} from "../../../packages/neoxml/src/index.ts";
import {
  ImageStore,
  createCanvasTextMeasurer,
  renderSlide,
  renderTransition2D,
  type RenderStats,
} from "../../../packages/neoxml/src/canvas2d.ts";

interface LoadedScene {
  scene: SlideScene;
  imageLoaded: string[];
  imageFailed: Array<{ part: string; error: string }>;
}

interface DeckState {
  presentation?: Presentation;
  builder?: SceneBuilder;
  images?: ImageStore;
  scenes: Map<number, Promise<LoadedScene>>;
  staticCanvases: Map<number, Promise<HTMLCanvasElement>>;
  measureCanvas?: HTMLCanvasElement;
  targetCanvas?: HTMLCanvasElement;
}

const state: DeckState = {
  scenes: new Map(),
  staticCanvases: new Map(),
};

function newCanvas(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

function ctx2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  // Transparent backing store so alpha-based compositing (fade) is exact; all
  // slides in the fixtures have opaque solid backgrounds so the PNG is opaque.
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) throw new Error("2D canvas context unavailable");
  return ctx;
}

function renderSceneToCanvas(scene: SlideScene, canvas: HTMLCanvasElement): RenderStats {
  if (canvas.width !== scene.width || canvas.height !== scene.height) {
    canvas.width = scene.width;
    canvas.height = scene.height;
  }
  const ctx = ctx2d(canvas);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  return renderSlide(ctx, scene, { images: state.images });
}

async function init(): Promise<{
  slideCount: number;
  slideSize: { cx: number; cy: number } | null;
  userAgent: string;
}> {
  await document.fonts.ready;
  const response = await fetch("/deck.pptx");
  if (!response.ok) throw new Error("deck fetch failed: " + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const presentation = await Presentation.open(bytes);
  state.measureCanvas = newCanvas(1, 1);
  const measurer = createCanvasTextMeasurer(ctx2d(state.measureCanvas));
  state.builder = new SceneBuilder(presentation, { scale: 1, measurer });
  state.images = new ImageStore(presentation.pkg);
  state.presentation = presentation;
  state.scenes.clear();
  state.staticCanvases.clear();
  state.targetCanvas = newCanvas(
    Math.max(1, Math.round((presentation.slideSize.cx * 96) / 9525)),
    Math.max(1, Math.round((presentation.slideSize.cy * 96) / 9525)),
  );
  return {
    slideCount: presentation.slideCount,
    slideSize: presentation.slideSize ?? null,
    userAgent: navigator.userAgent,
  };
}

function ensureScene(index: number): Promise<LoadedScene> {
  const cached = state.scenes.get(index);
  if (cached) return cached;
  const pending = (async (): Promise<LoadedScene> => {
    if (!state.builder || !state.images) throw new Error("deck not initialized");
    const scene = await state.builder.buildSlide(index);
    const imageResult = await state.images.loadScene(scene);
    return {
      scene,
      imageLoaded: imageResult.loaded,
      imageFailed: imageResult.failed,
    };
  })();
  state.scenes.set(index, pending);
  return pending;
}

async function ensureFrameCanvas(index: number, timeMs?: number): Promise<HTMLCanvasElement> {
  const key = timeMs === undefined ? index : `${index}@${timeMs}` as unknown as number;
  const cached = state.staticCanvases.get(key);
  if (cached) return cached;
  const pending = (async () => {
    const { scene } = await ensureScene(index);
    const effective = timeMs === undefined ? scene : sampleSlideAt(scene, timeMs);
    const canvas = newCanvas(scene.width, scene.height);
    renderSceneToCanvas(effective, canvas);
    return canvas;
  })();
  state.staticCanvases.set(key, pending);
  return pending;
}

function describeTimeline(tl: SlideTimeline | undefined): unknown {
  if (!tl) return null;
  return {
    hasAnimations: tl.hasAnimations,
    durationMs: tl.durationMs,
    steps: tl.steps,
    warnings: tl.warnings,
    tracks: tl.tracks.map((t) => ({
      id: t.id,
      nodeId: t.nodeId,
      kind: t.kind,
      effect: t.effect ?? null,
      direction: t.direction ?? null,
      trigger: t.trigger,
      stepIndex: t.stepIndex,
      startMs: t.startMs,
      durationMs: t.durationMs,
      delayMs: t.delayMs ?? null,
      accel: t.accel ?? null,
      decel: t.decel ?? null,
      autoReverse: t.autoReverse ?? false,
      repeatCount: t.repeatCount ?? null,
      fill: t.fill ?? null,
      attrName: t.attrName ?? null,
      textBuild: t.textBuild ?? null,
    })),
  };
}

function statsSummary(stats: RenderStats) {
  return {
    nodes: stats.nodes,
    textLines: stats.textLines,
    images: stats.images,
    missingImages: stats.missingImages,
    durationMs: Math.round(stats.durationMs * 100) / 100,
  };
}

interface CachedSceneInfo {
  width: number;
  height: number;
}
const sceneSizes = new Map<number, CachedSceneInfo>();

async function slideInfo(index: number) {
  const { scene, imageLoaded, imageFailed } = await ensureScene(index);
  sceneSizes.set(index, { width: scene.width, height: scene.height });
  const firstRunFonts = new Set<string>();
  const visit = (nodes: readonly any[]): void => {
    for (const n of nodes) {
      if (n.text?.paragraphs) {
        for (const p of n.text.paragraphs) {
          for (const r of p.runs ?? []) {
            const fam = r.font?.fontFamily;
            if (typeof fam === "string" && fam) firstRunFonts.add(fam);
          }
        }
      }
      if (n.kind === "group" && Array.isArray(n.children)) visit(n.children);
    }
  };
  visit(scene.nodes);
  return {
    index,
    width: scene.width,
    height: scene.height,
    backgroundFill: scene.background?.fill?.type ?? "none",
    transition: scene.transition ?? null,
    descriptor: describeTransition(scene.transition) ?? null,
    timeline: describeTimeline(scene.timeline),
    nodeCount: scene.nodes.length,
    warnings: scene.warnings,
    imageLoaded,
    imageFailed,
    fonts: [...firstRunFonts],
  };
}

async function staticFrame(index: number) {
  const { scene, imageFailed } = await ensureScene(index);
  const canvas = newCanvas(scene.width, scene.height);
  const stats = renderSceneToCanvas(scene, canvas);
  return {
    png: canvas.toDataURL("image/png"),
    width: scene.width,
    height: scene.height,
    renderMs: stats.durationMs,
    stats: statsSummary(stats),
    warnings: scene.warnings,
    imageFailed,
  };
}

async function animationFrame(index: number, timeMs: number) {
  const { scene } = await ensureScene(index);
  const sampled = sampleSlideAt(scene, timeMs);
  const canvas = newCanvas(scene.width, scene.height);
  const stats = renderSceneToCanvas(sampled, canvas);
  return {
    png: canvas.toDataURL("image/png"),
    width: sampled.width,
    height: sampled.height,
    renderMs: stats.durationMs,
    stats: statsSummary(stats),
    warnings: sampled.warnings.filter((w) => w.startsWith("sampler:")),
  };
}

interface TransitionArgs {
  mode: "morph" | "canvas2d";
  from: number;
  to: number;
  progress: number;
  kind?: string;
  dir?: string;
  durationMs?: number;
  /** Sample the from/to slide at these timeline times instead of static. */
  fromTimeMs?: number;
  toTimeMs?: number;
  /** Probe: composite on an opaque (alpha:false) cleared canvas instead. */
  opaqueBackdrop?: boolean;
}

async function transitionFrame(args: TransitionArgs) {
  const from = await ensureScene(args.from);
  const to = await ensureScene(args.to);
  const width = from.scene.width;
  const height = from.scene.height;
  const canvas = state.targetCanvas ?? newCanvas(width, height);
  const progress = Math.max(0, Math.min(1, args.progress));

  if (args.mode === "morph") {
    const morphTransition: SceneTransition =
      to.scene.transition && (to.scene.transition.type === "morph" || to.scene.transition.type === "p159:morph")
        ? to.scene.transition
        : { type: "morph", raw: { option: "byObject" } };
    const result: MorphResult = sampleMorphScene(from.scene, to.scene, morphTransition, progress);
    const stats = renderSceneToCanvas(result.scene, canvas);
    return {
      png: canvas.toDataURL("image/png"),
      width,
      height,
      matched: result.matched,
      fromOnly: result.fromOnly,
      toOnly: result.toOnly,
      fallback: result.fallback,
      warnings: result.warnings,
      renderMs: stats.durationMs,
    };
  }

  const kind = args.kind ?? "fade";
  const raw: Record<string, string> = {};
  if (args.dir) raw.dir = args.dir;
  const effect: TransitionDescriptor = {
    kind,
    tier: classifyTransition(kind),
    ...(args.dir ? { direction: args.dir } : {}),
    ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
    ...(Object.keys(raw).length ? { raw } : {}),
  };
  const fromCanvas = await ensureFrameCanvas(args.from, args.fromTimeMs);
  const toCanvas = await ensureFrameCanvas(args.to, args.toTimeMs);
  const fromSource: TransitionFrameSource = { width, height, image: fromCanvas };
  const toSource: TransitionFrameSource = { width, height, image: toCanvas };
  const target = args.opaqueBackdrop ? newCanvas(width, height) : canvas;
  if (target.width !== width || target.height !== height) {
    target.width = width;
    target.height = height;
  }
  const ctx = args.opaqueBackdrop
    ? (target.getContext("2d", { alpha: false }) as CanvasRenderingContext2D)
    : ctx2d(target);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, width, height);
  const result: TransitionRenderResult = renderTransition2D(ctx, {
    effect,
    progress,
    width,
    height,
    from: fromSource,
    to: toSource,
  });
  return {
    png: target.toDataURL("image/png"),
    width,
    height,
    exact: result.exact,
    usedKind: result.usedKind,
    warning: result.warning ?? null,
  };
}

const api = {
  init,
  slideInfo,
  staticFrame,
  animationFrame,
  transitionFrame,
};
(globalThis as any).__comFidelity = api;
(globalThis as any).__comFidelityReady = true;
export type ComFidelityApi = typeof api;
