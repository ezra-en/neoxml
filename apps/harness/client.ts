import { EditableDocument } from "../../packages/neoxml/src/edit/document.ts";
import type { EditHistoryState, NodeTransformPatch } from "../../packages/neoxml/src/edit/document.ts";
import { Presentation } from "../../packages/neoxml/src/index.ts";
import { createCanvasTextMeasurer } from "../../packages/neoxml/src/layout/measure.ts";
import { renderSlide, type RenderStats } from "../../packages/neoxml/src/render/canvas2d.ts";
import { ImageStore, collectImageParts } from "../../packages/neoxml/src/render/images.ts";
import { SceneBuilder } from "../../packages/neoxml/src/scene/build.ts";
import type { SceneTransform, SlideScene } from "../../packages/neoxml/src/scene/types.ts";
import { CompareSlider } from "./compare-slider.ts";
import { EditorOverlay } from "./editor.ts";
import type { EditorSelectionInfo, ProxyRect } from "./editor.ts";

interface SlideMetrics {
  index: number;
  width: number;
  height: number;
  sceneMs: number;
  imageMs: number;
  renderMs: number;
  cacheHit: boolean;
  nodes: number;
  textLines: number;
  images: number;
  missingImages: string[];
  warnings: string[];
}

interface RenderAllSlideMetric {
  index: number;
  sceneMs: number;
  renderMs: number;
  totalMs: number;
  warnings: number;
}

interface RenderAllMetrics {
  slides: number;
  sceneTotalMs: number;
  imageLoadMs: number;
  renderTotalMs: number;
  totalMs: number;
  avgSceneMs: number;
  avgRenderMs: number;
  avgTotalMs: number;
  p95TotalMs: number;
  slidesPerSecond: number;
  imageParts: number;
  warnings: number;
  perSlide: RenderAllSlideMetric[];
}

interface HarnessMetrics {
  targetWidth: number;
  scale: number;
  fetchMs: number;
  fontsMs: number;
  openMs: number;
  slideCount: number;
  slideSize: { cx: number; cy: number };
  timeToFirstSlideMs: number;
  slides: SlideMetrics[];
}

interface EditApi {
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  selectAt(x: number, y: number): Promise<EditorSelectionInfo | null>;
  selectById(id: string): boolean;
  getSelection(): EditorSelectionInfo | null;
  moveSelected(dx: number, dy: number): Promise<void>;
  updateSelected(patch: NodeTransformPatch): Promise<void>;
  previewSelected(patch: NodeTransformPatch): void;
  undo(): Promise<boolean>;
  redo(): Promise<boolean>;
  getHistory(): EditHistoryState;
  isModified(index?: number): boolean;
  save(): Promise<{ bytes: number; ms: number }>;
  getNodeTransform(id: string): SceneTransform | null;
  getProxyRect(): ProxyRect | null;
  getLastPreviewMs(): number;
}

interface HarnessApi {
  ready: Promise<void>;
  deckInfo: {
    slideCount: number;
    slideSize: { cx: number; cy: number };
    targetWidth: number;
    scale: number;
  };
  metrics: HarnessMetrics;
  showSlide(index: number): Promise<SlideMetrics>;
  renderAll(): Promise<RenderAllMetrics>;
  getWarnings(index: number): Promise<string[]>;
  edit: EditApi;
  errors: string[];
}

declare global {
  interface Window {
    __neoxmlHarness?: HarnessApi;
  }
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const canvas = $<HTMLCanvasElement>("slide-canvas");
const ctxOrNull = canvas.getContext("2d", { alpha: false });
if (!ctxOrNull) throw new Error("2D canvas context unavailable");
const ctx: CanvasRenderingContext2D = ctxOrNull;
const refImg = $<HTMLImageElement>("ref-img");
const stage = $<HTMLDivElement>("stage");
const slideNumInput = $<HTMLInputElement>("slide-num");
const slideTotal = $<HTMLSpanElement>("slide-total");
const hint = $<HTMLDivElement>("hint");
const compareReadout = $<HTMLSpanElement>("compare-readout");
const thumbnailRail = $<HTMLElement>("thumbnail-rail");
const thumbList = $<HTMLDivElement>("thumb-list");
const thumbToggle = $<HTMLButtonElement>("thumb-toggle");
const detailsPanel = $<HTMLElement>("details-panel");
const detailsToggle = $<HTMLButtonElement>("details-toggle");
const detailsClose = $<HTMLButtonElement>("details-close");

const compare = new CompareSlider(
  {
    root: $<HTMLDivElement>("compare-root"),
    before: $<HTMLDivElement>("compare-before"),
    after: $<HTMLDivElement>("compare-after"),
    handle: $<HTMLDivElement>("compare-handle"),
    labels: [
      $<HTMLDivElement>("compare-label-after"),
      $<HTMLDivElement>("compare-label-before"),
    ],
  },
  {
    defaultValue: 50,
    step: 1,
    onChange: (value) => {
      compareReadout.textContent = `Compare ${Math.round(value)}%`;
    },
  },
);
compare.setHasReference(false);
compareReadout.textContent = "Compare 50%";

const el = {
  dims: $<HTMLTableCellElement>("m-dims"),
  scene: $<HTMLTableCellElement>("m-scene"),
  images: $<HTMLTableCellElement>("m-images"),
  render: $<HTMLTableCellElement>("m-render"),
  nodes: $<HTMLTableCellElement>("m-nodes"),
  lines: $<HTMLTableCellElement>("m-lines"),
  imgstat: $<HTMLTableCellElement>("m-imgstat"),
  warnings: $<HTMLTableCellElement>("m-warnings"),
  open: $<HTMLTableCellElement>("m-open"),
  first: $<HTMLTableCellElement>("m-first"),
  selection: $<HTMLTableCellElement>("m-selection"),
  history: $<HTMLTableCellElement>("m-history"),
  warningsBox: $<HTMLDivElement>("warnings"),
  benchSummary: $<HTMLDivElement>("bench-summary"),
  perfOut: $<HTMLPreElement>("perf-out"),
};

let presentation: Presentation | undefined;
let editable: EditableDocument | undefined;
let editor: EditorOverlay | undefined;
let imageStore: ImageStore | undefined;
let measurer: ReturnType<typeof createCanvasTextMeasurer> | undefined;
let scale = 1;
let targetCanvasHeight: number | undefined;
let currentSlide = 1;
let activeScene: SlideScene | undefined;
let activeMetrics: SlideMetrics | undefined;
let lastPreviewMs = 0;
const sceneCache = new Map<number, SlideScene>();
const errors: string[] = [];

// Thumbnail rail state (lazily rendered via IntersectionObserver).
const thumbRendered = new Set<number>();
const thumbInflight = new Map<number, Promise<void>>();
let thumbObserver: IntersectionObserver | undefined;

const fmt = (ms: number) => (ms >= 100 ? `${ms.toFixed(1)} ms` : `${ms.toFixed(2)} ms`);
const round = (n: number, digits = 3) => Math.round(n * 10 ** digits) / 10 ** digits;

function countNodes(scene: SlideScene): number {
  return scene.nodes.length;
}

function loadFontStylesheet(): Promise<void> {
  return new Promise((resolveStyle) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/fonts/fonts.css";
    link.onload = () => resolveStyle();
    link.onerror = () => resolveStyle();
    document.head.append(link);
  });
}

async function loadAllFonts(): Promise<void> {
  try {
    await loadFontStylesheet();
    await document.fonts.ready;
    const faces = Array.from(document.fonts);
    await Promise.all(
      faces.map((face) => face.load().catch(() => undefined)),
    );
  } catch (err) {
    console.warn("[harness] font preload failed", err);
  }
}

function referenceName(index: number): string {
  return `MAHC Template (1)-${index}.png`;
}

let refRequest = 0;
function updateReference(index: number): void {
  const token = ++refRequest;
  refImg.removeAttribute("src");
  compare.setHasReference(false);
  const img = new Image();
  img.onload = () => {
    if (token !== refRequest) return;
    refImg.src = img.src;
    compare.setHasReference(true);
  };
  img.onerror = () => {
    if (token !== refRequest) return;
    refImg.removeAttribute("src");
    compare.setHasReference(false);
  };
  img.src = `/reference/${encodeURIComponent(referenceName(index))}`;
}

function syncEditModeUi(): void {
  const enabled = editor?.isEnabled() ?? false;
  stage.classList.toggle("edit-mode", enabled);
  compare.setEnabled(!enabled);
}

function thumbnailItem(index: number): HTMLButtonElement | null {
  return thumbList.querySelector<HTMLButtonElement>(`.thumb-item[data-slide="${index}"]`);
}

function updateActiveThumb(index: number, scroll = true): void {
  for (const item of thumbList.querySelectorAll<HTMLButtonElement>(".thumb-item")) {
    const n = Number(item.dataset.slide);
    if (n === index) {
      item.dataset.active = "";
      item.setAttribute("aria-current", "true");
      if (scroll) item.scrollIntoView({ block: "nearest" });
    } else {
      delete item.dataset.active;
      item.removeAttribute("aria-current");
    }
  }
}

async function renderThumb(index: number, force = false): Promise<void> {
  if (!editable || !imageStore) return;
  if (!force) {
    if (thumbRendered.has(index)) return;
    const inflight = thumbInflight.get(index);
    if (inflight) return inflight;
  }
  const item = thumbnailItem(index);
  if (!item) return;
  const preview = item.querySelector<HTMLDivElement>(".thumb-preview");
  const thumbCanvas = preview?.querySelector<HTMLCanvasElement>("canvas");
  if (!preview || !thumbCanvas) return;
  const task = (async () => {
    const scene = await editable!.scene(index);
    await imageStore!.load(collectImageParts(scene));
    const tctx = thumbCanvas.getContext("2d");
    if (!tctx) return;
    const tw = 160;
    const th = 90;
    if (thumbCanvas.width !== tw || thumbCanvas.height !== th) {
      thumbCanvas.width = tw;
      thumbCanvas.height = th;
    }
    tctx.save();
    tctx.clearRect(0, 0, tw, th);
    tctx.scale(tw / scene.width, th / scene.height);
    renderSlide(tctx, scene, { images: imageStore });
    tctx.restore();
    preview.removeAttribute("data-pending");
    thumbRendered.add(index);
  })()
    .catch((err) => {
      console.warn("[harness] thumbnail render failed", index, err);
    })
    .finally(() => {
      thumbInflight.delete(index);
    });
  thumbInflight.set(index, task);
  await task;
}

function refreshThumbnail(index: number): void {
  if (!thumbRendered.has(index)) return;
  thumbRendered.delete(index);
  void renderThumb(index, true);
}

function setupThumbnails(slideCount: number): void {
  thumbObserver?.disconnect();
  thumbRendered.clear();
  thumbInflight.clear();
  thumbList.replaceChildren();
  for (let n = 1; n <= slideCount; n++) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "thumb-item";
    btn.dataset.slide = String(n);
    btn.setAttribute("aria-label", `Slide ${n}`);
    const num = document.createElement("span");
    num.className = "thumb-num";
    num.textContent = String(n);
    const preview = document.createElement("div");
    preview.className = "thumb-preview";
    preview.dataset.pending = "";
    const tc = document.createElement("canvas");
    preview.append(tc);
    btn.append(num, preview);
    btn.addEventListener("click", () => {
      thumbnailRail.classList.remove("open");
      thumbToggle.setAttribute("aria-expanded", "false");
      void showSlide(n).catch(handleError);
    });
    thumbList.append(btn);
  }
  updateActiveThumb(currentSlide, false);
  if ("IntersectionObserver" in window) {
    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const target = entry.target as HTMLElement;
          const n = Number(target.dataset.slide);
          if (Number.isFinite(n)) void renderThumb(n);
        }
      },
      { root: thumbnailRail, rootMargin: "320px 0px" },
    );
    for (const item of thumbList.querySelectorAll(".thumb-item")) {
      thumbObserver.observe(item);
    }
  } else {
    for (let n = 1; n <= slideCount; n++) void renderThumb(n);
  }
}

function updateMetricsPanel(metrics: SlideMetrics): void {
  el.dims.textContent = `${metrics.width} × ${metrics.height}`;
  el.scene.textContent = fmt(metrics.sceneMs);
  el.images.textContent = fmt(metrics.imageMs);
  el.render.textContent = fmt(metrics.renderMs);
  el.nodes.textContent = String(metrics.nodes);
  el.lines.textContent = String(metrics.textLines);
  el.imgstat.textContent = `${metrics.images} / ${metrics.missingImages.length}`;
  el.warnings.textContent = String(metrics.warnings.length);
  el.warnings.className = metrics.warnings.length ? "bad" : "ok";

  el.warningsBox.replaceChildren(
    ...metrics.warnings.slice(0, 30).map((warning) => {
      const div = document.createElement("div");
      div.textContent = warning;
      return div;
    }),
  );
  if (metrics.warnings.length > 30) {
    const more = document.createElement("div");
    more.textContent = `… ${metrics.warnings.length - 30} more`;
    el.warningsBox.append(more);
  }

  const api = window.__neoxmlHarness;
  if (api) {
    el.open.textContent = `${fmt(api.metrics.openMs)} (${api.metrics.slideCount} slides)`;
    el.first.textContent = fmt(api.metrics.timeToFirstSlideMs);
  }
}

function updateSelectionPanel(): void {
  const sel = editor?.getSelection() ?? null;
  el.selection.textContent = sel
    ? `${sel.kind} #${sel.id} "${sel.name}"`
    : "–";
}

function refreshEditUi(): void {
  const enabled = editor?.isEnabled() ?? false;
  const editBtn = $<HTMLButtonElement>("mode-edit");
  editBtn.classList.toggle("active", enabled);
  editBtn.setAttribute("aria-pressed", String(enabled));
  const history: EditHistoryState =
    editable?.history() ?? { canUndo: false, canRedo: false, undoDepth: 0, redoDepth: 0 };
  $<HTMLButtonElement>("undo").disabled = !history.canUndo;
  $<HTMLButtonElement>("redo").disabled = !history.canRedo;
  $<HTMLButtonElement>("save").disabled = !editable;
  el.history.textContent = `undo ${history.undoDepth} / redo ${history.redoDepth}${editable?.isModified() ? " · modified" : ""}`;
  updateSelectionPanel();
}

function sizeCanvasForScene(scene: SlideScene): void {
  const width = Math.max(1, Math.round(scene.width));
  const height = Math.max(
    1,
    targetCanvasHeight !== undefined
      ? Math.round(targetCanvasHeight)
      : Math.round(scene.height),
  );
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
}

/**
 * Paint a scene onto the harness canvas. When a target height is supplied
 * (e.g. the reference PNG's 3000×1687), the scene is squeezed vertically by
 * the sub-pixel aspect difference so comparisons are native-resolution with
 * no reference downscaling.
 */
function paintScene(scene: SlideScene): RenderStats {
  if (!imageStore) throw new Error("Harness not initialised");
  sizeCanvasForScene(scene);
  ctx.save();
  if (scene.height > 0 && canvas.height !== scene.height) {
    ctx.scale(1, canvas.height / scene.height);
  }
  const stats = renderSlide(ctx, scene, { images: imageStore });
  ctx.restore();
  return stats;
}

function renderSceneNow(scene: SlideScene): RenderStats | undefined {
  if (!imageStore) return undefined;
  const r0 = performance.now();
  const stats = paintScene(scene);
  const renderMs = performance.now() - r0;
  const width = canvas.width;
  const height = canvas.height;
  if (activeMetrics) {
    activeMetrics = {
      ...activeMetrics,
      width,
      height,
      renderMs,
      nodes: countNodes(scene),
      textLines: stats.textLines,
      images: stats.images,
      missingImages: stats.missingImages,
      warnings: scene.warnings,
    };
    updateMetricsPanel(activeMetrics);
  }
  updateSelectionPanel();
  refreshEditUi();
  return stats;
}

function handleSceneChanged(
  scene: SlideScene,
  reason: "preview" | "commit" | "undo" | "redo",
): void {
  const t0 = performance.now();
  activeScene = scene;
  sceneCache.set(currentSlide, scene);
  renderSceneNow(scene);
  if (reason === "preview") lastPreviewMs = round(performance.now() - t0, 4);
  else refreshThumbnail(currentSlide);
  refreshEditUi();
}

async function showSlide(index: number): Promise<SlideMetrics> {
  if (!presentation || !editable || !imageStore || !measurer) {
    throw new Error("Harness not initialised");
  }
  const clamped = Math.min(Math.max(Math.trunc(index), 1), presentation.slideCount);
  currentSlide = clamped;
  slideNumInput.value = String(clamped);
  hint.className = "hint";
  hint.textContent = `Rendering slide ${clamped}…`;
  editor?.clearSelection();
  updateActiveThumb(clamped);

  const cacheHit = sceneCache.has(clamped);
  const s0 = performance.now();
  const scene = await editable.scene(clamped);
  const sceneMs = performance.now() - s0;
  sceneCache.set(clamped, scene);
  activeScene = scene;

  const parts = collectImageParts(scene);
  const i0 = performance.now();
  await imageStore.load(parts);
  const imageMs = performance.now() - i0;

  const r0 = performance.now();
  const stats: RenderStats = paintScene(scene);
  const renderMs = performance.now() - r0;
  const width = canvas.width;
  const height = canvas.height;

  updateReference(clamped);

  const metrics: SlideMetrics = {
    index: clamped,
    width,
    height,
    sceneMs,
    imageMs,
    renderMs,
    cacheHit,
    nodes: countNodes(scene),
    textLines: stats.textLines,
    images: stats.images,
    missingImages: stats.missingImages,
    warnings: scene.warnings,
  };
  activeMetrics = metrics;
  const api = window.__neoxmlHarness;
  if (api) api.metrics.slides.push(metrics);
  updateMetricsPanel(metrics);
  refreshEditUi();
  hint.textContent = `Slide ${clamped} of ${presentation.slideCount} — ${width}×${height} px, ${stats.textLines} text lines, ${fmt(renderMs)} render${editor?.isEnabled() ? " · EDIT MODE" : ""}`;
  return metrics;
}

async function renderAll(): Promise<RenderAllMetrics> {
  if (!presentation || !imageStore || !measurer) {
    throw new Error("Harness not initialised");
  }
  hint.textContent = "Benchmarking scene build + canvas render for every slide…";
  const fresh = new SceneBuilder(presentation, { scale, measurer });

  const scenesOut: SlideScene[] = [];
  const sceneTimes: number[] = [];
  const sceneLoopStart = performance.now();
  for (let i = 1; i <= presentation.slideCount; i++) {
    const s0 = performance.now();
    const scene = await fresh.buildSlide(i);
    sceneTimes.push(performance.now() - s0);
    scenesOut.push(scene);
  }
  const sceneTotalMs = performance.now() - sceneLoopStart;

  const allParts = new Set<string>();
  for (const scene of scenesOut) {
    for (const part of collectImageParts(scene)) allParts.add(part);
  }
  const i0 = performance.now();
  await imageStore.load([...allParts]);
  const imageLoadMs = performance.now() - i0;

  const renderTimes: number[] = [];
  const perSlide: RenderAllSlideMetric[] = [];
  let warningCount = 0;
  const renderLoopStart = performance.now();
  for (let i = 0; i < scenesOut.length; i++) {
    const scene = scenesOut[i]!;
    const r0 = performance.now();
    paintScene(scene);
    const renderMs = performance.now() - r0;
    renderTimes.push(renderMs);
    warningCount += scene.warnings.length;
    perSlide.push({
      index: scene.index,
      sceneMs: round(sceneTimes[i]!, 4),
      renderMs: round(renderMs, 4),
      totalMs: round(sceneTimes[i]! + renderMs, 4),
      warnings: scene.warnings.length,
    });
  }
  const renderTotalMs = performance.now() - renderLoopStart;

  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const totals = perSlide.map((row) => row.totalMs).sort((a, b) => a - b);
  const p95TotalMs = totals[Math.min(totals.length - 1, Math.floor(totals.length * 0.95))] ?? 0;
  const slides = scenesOut.length;
  const avgSceneMs = sum(sceneTimes) / slides;
  const avgRenderMs = sum(renderTimes) / slides;
  const avgTotalMs = (sceneTotalMs + renderTotalMs) / slides;
  const result: RenderAllMetrics = {
    slides,
    sceneTotalMs: round(sceneTotalMs, 3),
    imageLoadMs: round(imageLoadMs, 3),
    renderTotalMs: round(renderTotalMs, 3),
    totalMs: round(sceneTotalMs + renderTotalMs, 3),
    avgSceneMs: round(avgSceneMs, 4),
    avgRenderMs: round(avgRenderMs, 4),
    avgTotalMs: round(avgTotalMs, 4),
    p95TotalMs: round(p95TotalMs, 4),
    slidesPerSecond: round((slides * 1000) / (sceneTotalMs + renderTotalMs), 1),
    imageParts: allParts.size,
    warnings: warningCount,
    perSlide,
  };

  el.benchSummary.innerHTML = "";
  el.benchSummary.className = "hint";
  el.benchSummary.textContent =
    `${slides} slides: scene ${result.sceneTotalMs} ms + render ${result.renderTotalMs} ms = ${result.totalMs} ms ` +
    `(${result.slidesPerSecond} slides/s, avg ${result.avgTotalMs.toFixed(2)} ms/slide, p95 ${result.p95TotalMs.toFixed(2)} ms). ` +
    `Images: ${result.imageParts} parts loaded in ${result.imageLoadMs} ms. Warnings: ${result.warnings}.`;
  el.perfOut.textContent = JSON.stringify(result, null, 2);

  // Restore the currently selected slide on the canvas.
  await showSlide(currentSlide);
  hint.textContent = `Benchmark complete — ${slides} slides, ${result.totalMs} ms scene+render (${result.slidesPerSecond} slides/s)`;
  return result;
}

async function saveEditedCopy(download: boolean): Promise<{ bytes: number; ms: number }> {
  if (!editable) throw new Error("Harness not initialised");
  const t0 = performance.now();
  const bytes = await editable.save();
  const ms = performance.now() - t0;
  if (download && typeof URL !== "undefined" && typeof document !== "undefined") {
    const blob = new Blob([bytes as unknown as BlobPart], {
      type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "neoxml-edited.pptx";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  hint.textContent = `Saved .pptx (${bytes.length} bytes) in ${fmt(ms)}${editable.isModified() ? " — modified" : ""}`;
  return { bytes: bytes.length, ms: round(ms, 3) };
}

async function init(): Promise<void> {
  const startedAt = performance.now();
  const params = new URLSearchParams(location.search);
  const targetWidth = Number(params.get("width") ?? 1280);
  const heightParam = params.get("height");
  targetCanvasHeight = heightParam ? Number(heightParam) : undefined;

  const fontsStart = performance.now();
  await loadAllFonts();
  const fontsMs = performance.now() - fontsStart;

  const f0 = performance.now();
  const res = await fetch("/deck.pptx");
  if (!res.ok) throw new Error(`Failed to fetch deck: HTTP ${res.status}`);
  const buffer = await res.arrayBuffer();
  const fetchMs = performance.now() - f0;

  const o0 = performance.now();
  const deck = await Presentation.open(new Uint8Array(buffer));
  const openMs = performance.now() - o0;

  const naturalWidth = deck.slideSize.cx / 9525;
  scale = targetWidth / naturalWidth;

  const measureCanvas = document.createElement("canvas");
  const measureCtx = measureCanvas.getContext("2d");
  if (!measureCtx) throw new Error("Measurement canvas unavailable");
  measurer = createCanvasTextMeasurer(measureCtx);
  editable = await EditableDocument.open(deck, { scale, measurer });
  imageStore = new ImageStore(deck.pkg);
  presentation = deck;

  editor = new EditorOverlay(
    {
      getDocument: () => editable,
      getScene: () => activeScene,
      getSlideIndex: () => currentSlide,
      onSceneChanged: (scene, reason) => handleSceneChanged(scene, reason),
      onStatus: (message) => {
        hint.className = "hint";
        hint.textContent = message;
      },
    },
    stage,
    canvas,
  );

  slideTotal.textContent = String(deck.slideCount);
  slideNumInput.max = String(deck.slideCount);

  const editApi: EditApi = {
    setEnabled(enabled: boolean): void {
      editor?.setEnabled(enabled);
      syncEditModeUi();
      refreshEditUi();
      if (activeMetrics) {
        hint.textContent = editor?.isEnabled()
          ? "Edit mode: click a shape to select; drag / resize / rotate handles; Ctrl+Z undo"
          : `Slide ${currentSlide} of ${presentation!.slideCount}`;
      }
    },
    isEnabled: () => editor?.isEnabled() ?? false,
    async selectAt(x: number, y: number) {
      const sel = await editor!.selectAt(x, y);
      updateSelectionPanel();
      return sel;
    },
    selectById(id: string): boolean {
      const ok = editor?.selectById(id) ?? false;
      updateSelectionPanel();
      return ok;
    },
    getSelection: () => editor?.getSelection() ?? null,
    async moveSelected(dx: number, dy: number): Promise<void> {
      await editor!.moveSelected(dx, dy);
      refreshEditUi();
    },
    async updateSelected(patch: NodeTransformPatch): Promise<void> {
      await editor!.updateSelected(patch);
      refreshEditUi();
    },
    previewSelected(patch: NodeTransformPatch): void {
      editor?.previewSelected(patch);
    },
    async undo(): Promise<boolean> {
      const ok = (await editor?.undo()) ?? false;
      refreshEditUi();
      return ok;
    },
    async redo(): Promise<boolean> {
      const ok = (await editor?.redo()) ?? false;
      refreshEditUi();
      return ok;
    },
    getHistory: () =>
      editable?.history() ?? { canUndo: false, canRedo: false, undoDepth: 0, redoDepth: 0 },
    isModified: (index?: number) => editable?.isModified(index) ?? false,
    save: () => saveEditedCopy(false),
    getNodeTransform(id: string): SceneTransform | null {
      const node = activeScene?.nodes.find((n) => n.id === id);
      return node ? { ...node.transform } : null;
    },
    getProxyRect: () => editor?.getProxyRect() ?? null,
    getLastPreviewMs: () => lastPreviewMs,
  };

  const api: HarnessApi = {
    ready: readyPromise,
    deckInfo: {
      slideCount: deck.slideCount,
      slideSize: deck.slideSize,
      targetWidth,
      scale,
    },
    metrics: {
      targetWidth,
      scale,
      fetchMs: round(fetchMs, 3),
      fontsMs: round(fontsMs, 3),
      openMs: round(openMs, 3),
      slideCount: deck.slideCount,
      slideSize: deck.slideSize,
      timeToFirstSlideMs: 0,
      slides: [],
    },
    showSlide,
    renderAll,
    async getWarnings(index: number): Promise<string[]> {
      const scene = await editable!.scene(index);
      sceneCache.set(index, scene);
      return scene.warnings;
    },
    edit: editApi,
    errors,
  };
  window.__neoxmlHarness = api;

  const requestedSlide = Number(params.get("slide") ?? "1");
  await showSlide(Number.isFinite(requestedSlide) ? requestedSlide : 1);
  setupThumbnails(deck.slideCount);
  updateActiveThumb(currentSlide, false);
  syncEditModeUi();
  refreshEditUi();
  api.metrics.timeToFirstSlideMs = round(performance.now() - startedAt, 3);
  el.first.textContent = fmt(api.metrics.timeToFirstSlideMs);
}

let resolveReady: () => void = () => {};
let rejectReady: (reason: unknown) => void = () => {};
const readyPromise = new Promise<void>((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
});

const earlyApi = { ready: readyPromise, errors } as HarnessApi;
window.__neoxmlHarness = earlyApi;

// UI wiring
$<HTMLButtonElement>("prev").addEventListener("click", () => {
  void showSlide(currentSlide - 1).catch(handleError);
});
$<HTMLButtonElement>("next").addEventListener("click", () => {
  void showSlide(currentSlide + 1).catch(handleError);
});
slideNumInput.addEventListener("change", () => {
  void showSlide(Number(slideNumInput.value)).catch(handleError);
});
// Details inspector toggle + mobile thumbnail rail
function setDetailsOpen(open: boolean): void {
  detailsPanel.classList.toggle("open", open);
  detailsToggle.setAttribute("aria-expanded", String(open));
  detailsToggle.classList.toggle("active", open);
}
detailsToggle.addEventListener("click", () => {
  setDetailsOpen(!detailsPanel.classList.contains("open"));
});
detailsClose.addEventListener("click", () => setDetailsOpen(false));

thumbToggle.addEventListener("click", () => {
  const open = !thumbnailRail.classList.contains("open");
  thumbnailRail.classList.toggle("open", open);
  thumbToggle.setAttribute("aria-expanded", String(open));
});

thumbList.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement | null;
  const item = target?.closest<HTMLButtonElement>(".thumb-item");
  if (!item || !presentation) return;
  const current = Number(item.dataset.slide);
  if (!Number.isFinite(current)) return;
  let next: number | null = null;
  if (event.key === "ArrowDown") next = current + 1;
  else if (event.key === "ArrowUp") next = current - 1;
  else if (event.key === "Home") next = 1;
  else if (event.key === "End") next = presentation.slideCount;
  if (next === null) return;
  event.preventDefault();
  const clamped = Math.min(Math.max(next, 1), presentation.slideCount);
  void showSlide(clamped).catch(handleError);
  thumbnailItem(clamped)?.focus({ preventScroll: true });
});

window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (detailsPanel.classList.contains("open")) {
    setDetailsOpen(false);
    return;
  }
  if (thumbnailRail.classList.contains("open")) {
    thumbnailRail.classList.remove("open");
    thumbToggle.setAttribute("aria-expanded", "false");
  }
});

$<HTMLButtonElement>("mode-edit").addEventListener("click", () => {
  const next = !(editor?.isEnabled() ?? false);
  editor?.setEnabled(next);
  syncEditModeUi();
  refreshEditUi();
  if (activeMetrics && presentation) {
    hint.textContent = next
      ? "Edit mode: click a shape to select; drag / resize / rotate handles; Ctrl+Z undo"
      : `Slide ${currentSlide} of ${presentation.slideCount}`;
  }
});
$<HTMLButtonElement>("undo").addEventListener("click", () => {
  void (editor?.undo() ?? Promise.resolve(false))
    .then(() => refreshEditUi())
    .catch(handleError);
});
$<HTMLButtonElement>("redo").addEventListener("click", () => {
  void (editor?.redo() ?? Promise.resolve(false))
    .then(() => refreshEditUi())
    .catch(handleError);
});
$<HTMLButtonElement>("save").addEventListener("click", () => {
  const btn = $<HTMLButtonElement>("save");
  btn.disabled = true;
  void saveEditedCopy(true)
    .catch(handleError)
    .finally(() => refreshEditUi());
});
$<HTMLButtonElement>("render-all").addEventListener("click", () => {
  const btn = $<HTMLButtonElement>("render-all");
  btn.disabled = true;
  void renderAll()
    .catch(handleError)
    .finally(() => {
      btn.disabled = false;
    });
});

function handleError(err: unknown): void {
  const message = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
  errors.push(message);
  console.error("[harness]", err);
  hint.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
  hint.className = "hint bad";
}

init().then(
  () => resolveReady(),
  (err) => {
    handleError(err);
    rejectReady(err);
  },
);
