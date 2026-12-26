// Interactive playground: animation timeline sampling + transition compositors.
import {
  Presentation,
  SceneBuilder,
  classifyTransition,
  sampleMorphScene,
  sampleSlideAt,
  type SlideScene,
  type TransitionDescriptor,
  type TransitionFrameSource,
} from "../../packages/neoxml/src/index.ts";
import {
  ImageStore,
  createCanvasTextMeasurer,
  renderSlide,
  renderTransition2D,
} from "../../packages/neoxml/src/canvas2d.ts";
import {
  WEBGL2_TRANSITION_KINDS,
  createWebGL2TransitionRenderer,
  type WebGL2TransitionRenderer,
} from "../../packages/neoxml/src/transition/webgl2.ts";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const DECKS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "mouse-swift", label: "Mouse Swift — CC0 game (74 slides, triggers/audio)" },
  { id: "how-we-refactor", label: "How We Refactor — real deck (28 slides, animations)" },
  { id: "o09-performance", label: "O09 Performance — 11 slides" },
  { id: "transitions", label: "Transitions fixture — morph / fade / push / wipe" },
  { id: "photo-album", label: "Photo Album 3 — image heavy" },
  { id: "chart-picture-bg", label: "Chart picture background" },
];

const DURATION_MS = 1600;

const EFFECT_GROUPS: ReadonlyArray<{ label: string; kinds: readonly string[] }> = [
  {
    label: "Canvas2D · Tier 0",
    kinds: [
      "fade", "cut", "push", "wipe", "split", "cover", "uncover",
      "blinds", "checker", "randombar", "dissolve", "shape", "wheel",
    ],
  },
  {
    label: "WebGL2 · 3D / shader",
    kinds: ["cube", "flip", "doors", "window", "gallery", "rotate", "orbit", "ripple", "vortex"],
  },
  { label: "Vector", kinds: ["morph"] },
];

// DOM refs
const deckSelect = $<HTMLSelectElement>("deck-select");
const animSlideSelect = $<HTMLSelectElement>("anim-slide");
const animSpeedSelect = $<HTMLSelectElement>("anim-speed");
const animCanvas = $<HTMLCanvasElement>("anim-canvas");
const animMsg = $<HTMLDivElement>("anim-msg");
const animPlayBtn = $<HTMLButtonElement>("anim-play");
const animRestartBtn = $<HTMLButtonElement>("anim-restart");
const animScrub = $<HTMLInputElement>("anim-scrub");
const animTimeLabel = $<HTMLSpanElement>("anim-time");
const animMeta = $<HTMLDivElement>("anim-meta");

const trFromSelect = $<HTMLSelectElement>("tr-from");
const trToSelect = $<HTMLSelectElement>("tr-to");
const trEffectSelect = $<HTMLSelectElement>("tr-effect");
const trEngineSelect = $<HTMLSelectElement>("tr-engine");
const trDirSelect = $<HTMLSelectElement>("tr-dir");
const trCanvas2D = $<HTMLCanvasElement>("tr-canvas2d");
const trCanvasGL = $<HTMLCanvasElement>("tr-canvasgl");
const trMsg = $<HTMLDivElement>("tr-msg");
const trPlayBtn = $<HTMLButtonElement>("tr-play");
const trRestartBtn = $<HTMLButtonElement>("tr-restart");
const trScrub = $<HTMLInputElement>("tr-scrub");
const trTimeLabel = $<HTMLSpanElement>("tr-time");
const trStatus = $<HTMLDivElement>("tr-status");

// Text measurer for Canvas2D
const measureCanvas = document.createElement("canvas");
const measureCtx = measureCanvas.getContext("2d");
if (!measureCtx) throw new Error("2D canvas unavailable");
const measurer = createCanvasTextMeasurer(measureCtx);

interface LoadedDeck {
  presentation: Presentation;
  metaScenes: SlideScene[];
  renderBuilder: SceneBuilder;
  images: ImageStore;
}

let deck: LoadedDeck | null = null;
let loadToken = 0;
const sceneCache = new Map<number, Promise<SlideScene>>();

function showMsg(el: HTMLDivElement, text: string): void {
  el.textContent = text;
  el.classList.remove("hidden");
}
function hideMsg(el: HTMLDivElement): void {
  el.classList.add("hidden");
}
function fmtMs(ms: number): string {
  return (ms / 1000).toFixed(2);
}
function fmtDuration(ms: number): string {
  if (ms >= 60000) return `${(ms / 60000).toFixed(1)} min`;
  return `${(ms / 1000).toFixed(2)}s`;
}

async function getScene(index: number): Promise<SlideScene> {
  if (!deck) throw new Error("No deck loaded");
  const existing = sceneCache.get(index);
  if (existing) return existing;
  const p = (async () => {
    const scene = await deck!.renderBuilder.buildSlide(index);
    await deck!.images.loadScene(scene);
    return scene;
  })();
  sceneCache.set(index, p);
  return p;
}

function setCanvasSize(canvas: HTMLCanvasElement, width: number, height: number): void {
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
}

function renderSceneToCanvas(scene: SlideScene, canvas: HTMLCanvasElement): HTMLCanvasElement {
  if (!deck) throw new Error("No deck loaded");
  setCanvasSize(canvas, scene.width, scene.height);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("2D canvas unavailable");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  renderSlide(ctx, scene, { images: deck.images });
  return canvas;
}

// ---------------------------------------------------------------------------
// Animation player
// ---------------------------------------------------------------------------
let animScene: SlideScene | undefined;
let animTime = 0;
let animMaxMs = 0;
let animPlaying = false;
let animRaf = 0;
let animLast = 0;
let animToken = 0;

function updateAnimUi(): void {
  animScrub.value = animMaxMs > 0 ? String(Math.round((animTime / animMaxMs) * 1000)) : "0";
  animTimeLabel.textContent = `${fmtMs(animTime)} / ${fmtMs(animMaxMs)}s`;
  animPlayBtn.textContent = animPlaying ? "Pause" : animTime >= animMaxMs && animMaxMs > 0 ? "Replay" : "Play";
}

function drawAnimFrame(): void {
  if (!deck || !animScene) return;
  const sampled = sampleSlideAt(animScene, animTime);
  setCanvasSize(animCanvas, animScene.width, animScene.height);
  const ctx = animCanvas.getContext("2d", { alpha: false });
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  renderSlide(ctx, sampled, { images: deck.images });
  hideMsg(animMsg);
}

function stopAnimLoop(): void {
  animPlaying = false;
  if (animRaf) cancelAnimationFrame(animRaf);
  animRaf = 0;
}

function stepAnim(now: number): void {
  if (!animPlaying) return;
  const dt = Math.min(100, now - animLast);
  animLast = now;
  const speed = Number(animSpeedSelect.value) || 1;
  animTime += dt * speed;
  if (animTime >= animMaxMs) {
    animTime = animMaxMs;
    stopAnimLoop();
    drawAnimFrame();
    updateAnimUi();
    return;
  }
  drawAnimFrame();
  updateAnimUi();
  animRaf = requestAnimationFrame(stepAnim);
}

function startAnim(): void {
  if (!animScene || animMaxMs <= 0) return;
  if (animTime >= animMaxMs) animTime = 0;
  animPlaying = true;
  animLast = performance.now();
  animRaf = requestAnimationFrame(stepAnim);
  updateAnimUi();
}

async function selectAnimSlide(index: number): Promise<void> {
  const token = ++animToken;
  stopAnimLoop();
  animScene = undefined;
  animTime = 0;
  animMaxMs = 0;
  animPlayBtn.disabled = true;
  animRestartBtn.disabled = true;
  animScrub.disabled = true;
  animMeta.textContent = "";
  showMsg(animMsg, `Building slide ${index}…`);
  try {
    const scene = await getScene(index);
    if (token !== animToken) return;
    animScene = scene;
    const tl = scene.timeline;
    const total = tl?.durationMs ?? 0;
    animMaxMs = Math.max(0, Math.min(total, 15000));
    animTime = 0;
    const parts: string[] = [];
    if (tl && tl.tracks.length > 0) {
      parts.push(`<span class="pill">${tl.tracks.length} tracks</span>`);
      parts.push(`<span class="pill">${tl.steps.length} click steps</span>`);
      parts.push(`<span class="pill">${tl.tracks.filter((t) => t.trigger === "click").length} click-triggered</span>`);
      if (tl.warnings.length > 0) parts.push(`<span class="pill warn">${tl.warnings.length} timeline warnings</span>`);
      if (total > 15000) parts.push(`<span class="pill">full ${fmtDuration(total)} · preview capped at 15s</span>`);
      animPlayBtn.disabled = animMaxMs <= 0;
      animRestartBtn.disabled = animMaxMs <= 0;
      animScrub.disabled = animMaxMs <= 0;
    } else {
      parts.push('<span class="pill warn">no p:timing on this slide</span>');
    }
    if (scene.warnings.length > 0) {
      parts.push(`<span class="pill warn">${scene.warnings.length} scene warning(s)</span>`);
    }
    animMeta.innerHTML = parts.join(" ");
    drawAnimFrame();
    updateAnimUi();
  } catch (err) {
    if (token !== animToken) return;
    showMsg(animMsg, `Could not build slide: ${err instanceof Error ? err.message : String(err)}`);
  }
}

animPlayBtn.addEventListener("click", () => {
  if (animPlaying) {
    stopAnimLoop();
    updateAnimUi();
  } else {
    startAnim();
  }
});
animRestartBtn.addEventListener("click", () => {
  stopAnimLoop();
  animTime = 0;
  drawAnimFrame();
  updateAnimUi();
});
animScrub.addEventListener("input", () => {
  if (!animScene || animMaxMs <= 0) return;
  animTime = (Number(animScrub.value) / 1000) * animMaxMs;
  animLast = performance.now();
  drawAnimFrame();
  updateAnimUi();
});
animSpeedSelect.addEventListener("change", () => {
  animLast = performance.now();
});

// ---------------------------------------------------------------------------
// Transition lab
// ---------------------------------------------------------------------------
interface TransitionState {
  fromIndex: number;
  toIndex: number;
  fromScene?: SlideScene;
  toScene?: SlideScene;
  fromCanvas?: HTMLCanvasElement;
  toCanvas?: HTMLCanvasElement;
  progress: number;
  playing: boolean;
  raf: number;
  last: number;
  token: number;
  gl?: WebGL2TransitionRenderer;
  glFailed?: string;
}

const trState: TransitionState = {
  fromIndex: 1,
  toIndex: 2,
  progress: 0,
  playing: true,
  raf: 0,
  last: 0,
  token: 0,
};

function frameSrc(canvas: HTMLCanvasElement): TransitionFrameSource {
  return { width: canvas.width, height: canvas.height, image: canvas };
}

function setTrStatus(html: string): void {
  trStatus.innerHTML = html;
}

function ensureGlRenderer(width: number, height: number): WebGL2TransitionRenderer | undefined {
  if (trState.glFailed) return undefined;
  if (!trState.gl) {
    try {
      setCanvasSize(trCanvasGL, width, height);
      trState.gl = createWebGL2TransitionRenderer(trCanvasGL);
    } catch (err) {
      trState.glFailed = err instanceof Error ? err.message : String(err);
      return undefined;
    }
  }
  return trState.gl;
}

function drawTransitionFrame(): void {
  if (!deck || !trState.fromScene || !trState.toScene || !trState.fromCanvas || !trState.toCanvas) return;
  const fromScene = trState.fromScene;
  const toScene = trState.toScene;
  const width = fromScene.width;
  const height = fromScene.height;
  const kind = trEffectSelect.value;
  const dir = trDirSelect.value;
  const progress = trState.progress;

  if (kind === "morph") {
    trCanvasGL.classList.add("hidden");
    trCanvas2D.classList.remove("hidden");
    setCanvasSize(trCanvas2D, width, height);
    const ctx = trCanvas2D.getContext("2d", { alpha: false });
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const res = sampleMorphScene(fromScene, toScene, { type: "morph", raw: { option: "byObject" } }, progress);
    renderSlide(ctx, res.scene, { images: deck.images });
    hideMsg(trMsg);
    const warn = res.warnings.length > 0 ? ` · <span class="pill warn">${res.warnings[0]}</span>` : "";
    setTrStatus(
      `<strong>morph</strong> via vector sampler · progress ${(progress * 100).toFixed(0)}% · matched ${res.matched}, exiting ${res.fromOnly}, entering ${res.toOnly}${res.fallback ? " · crossfade fallback" : ""}${warn}`,
    );
    return;
  }

  const effect: TransitionDescriptor = {
    kind,
    tier: classifyTransition(kind),
    direction: dir,
    durationMs: DURATION_MS,
    raw: { dir },
  };
  const requestedEngine = trEngineSelect.value;
  const glSupports = (WEBGL2_TRANSITION_KINDS as readonly string[]).includes(kind);
  const engine = requestedEngine === "auto" ? (glSupports ? "webgl2" : "canvas2d") : requestedEngine;

  if (engine === "webgl2") {
    const gl = ensureGlRenderer(width, height);
    if (gl) {
      trCanvas2D.classList.add("hidden");
      trCanvasGL.classList.remove("hidden");
      try {
        const result = gl.render({
          effect,
          progress,
          width,
          height,
          from: frameSrc(trState.fromCanvas),
          to: frameSrc(trState.toCanvas),
        });
        hideMsg(trMsg);
        const warn = result.warning
          ? ` · <span class="pill warn">${result.warning}</span>`
          : "";
        setTrStatus(
          `<strong>${kind}</strong> via <strong>WebGL2</strong> · ${result.exact ? '<span class="pill ok">exact shader</span>' : `fallback → ${result.usedKind}`}${warn}`,
        );
        return;
      } catch (err) {
        trState.glFailed = err instanceof Error ? err.message : String(err);
        trState.gl?.dispose();
        trState.gl = undefined;
      }
    }
    // fall through to Canvas2D
  }

  trCanvasGL.classList.add("hidden");
  trCanvas2D.classList.remove("hidden");
  setCanvasSize(trCanvas2D, width, height);
  const ctx = trCanvas2D.getContext("2d", { alpha: false });
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const result = renderTransition2D(ctx, {
    effect,
    progress,
    width,
    height,
    from: frameSrc(trState.fromCanvas),
    to: frameSrc(trState.toCanvas),
  });
  hideMsg(trMsg);
  const engineNote = requestedEngine === "webgl2" && trState.glFailed
    ? ` · WebGL2 unavailable (${trState.glFailed})`
    : "";
  const warn = result.warning ? ` · <span class="pill warn">${result.warning}</span>` : "";
  setTrStatus(
    `<strong>${kind}</strong> via <strong>Canvas2D</strong> · ${result.exact ? '<span class="pill ok">exact geometry</span>' : `fallback → ${result.usedKind}`}${warn}${engineNote}`,
  );
}

function updateTrUi(): void {
  trScrub.value = String(Math.round(trState.progress * 1000));
  trTimeLabel.textContent = `${fmtMs(trState.progress * DURATION_MS)} / ${fmtMs(DURATION_MS)}s`;
  trPlayBtn.textContent = trState.playing ? "Pause" : "Play";
}

function stopTrLoop(): void {
  trState.playing = false;
  if (trState.raf) cancelAnimationFrame(trState.raf);
  trState.raf = 0;
  updateTrUi();
}

function stepTr(now: number): void {
  if (!trState.playing) return;
  const dt = Math.min(100, now - trState.last);
  trState.last = now;
  trState.progress += dt / DURATION_MS;
  if (trState.progress >= 1) trState.progress -= 1;
  drawTransitionFrame();
  updateTrUi();
  trState.raf = requestAnimationFrame(stepTr);
}

function startTrLoop(): void {
  if (!trState.fromScene || !trState.toScene) return;
  if (trState.raf) cancelAnimationFrame(trState.raf);
  trState.playing = true;
  trState.last = performance.now();
  trState.raf = requestAnimationFrame(stepTr);
  updateTrUi();
}

function setSelectOptions(select: HTMLSelectElement, items: ReadonlyArray<{ value: string; label: string }>, selected?: string): void {
  select.innerHTML = "";
  for (const item of items) {
    const opt = document.createElement("option");
    opt.value = item.value;
    opt.textContent = item.label;
    select.appendChild(opt);
  }
  if (selected !== undefined && items.some((i) => i.value === selected)) select.value = selected;
}

async function refreshTransitionScenes(startPlaying = true): Promise<void> {
  if (!deck) return;
  const token = ++trState.token;
  stopTrLoop();
  trPlayBtn.disabled = true;
  trRestartBtn.disabled = true;
  trScrub.disabled = true;
  showMsg(trMsg, `Building slides ${trState.fromIndex} → ${trState.toIndex}…`);
  try {
    const [fromScene, toScene] = await Promise.all([
      getScene(trState.fromIndex),
      getScene(trState.toIndex),
    ]);
    if (token !== trState.token) return;
    trState.fromScene = fromScene;
    trState.toScene = toScene;
    if (trState.gl) {
      trState.gl.dispose();
      trState.gl = undefined;
    }
    trState.glFailed = undefined;
    trState.fromCanvas = renderSceneToCanvas(fromScene, document.createElement("canvas"));
    trState.toCanvas = renderSceneToCanvas(toScene, document.createElement("canvas"));
    setCanvasSize(trCanvas2D, fromScene.width, fromScene.height);
    setCanvasSize(trCanvasGL, fromScene.width, fromScene.height);
    trPlayBtn.disabled = false;
    trRestartBtn.disabled = false;
    trScrub.disabled = false;
    hideMsg(trMsg);
    drawTransitionFrame();
    updateTrUi();
    if (startPlaying) startTrLoop();
  } catch (err) {
    if (token !== trState.token) return;
    showMsg(trMsg, `Could not build transition: ${err instanceof Error ? err.message : String(err)}`);
  }
}

trPlayBtn.addEventListener("click", () => {
  if (trState.playing) stopTrLoop();
  else startTrLoop();
});
trRestartBtn.addEventListener("click", () => {
  trState.progress = 0;
  trState.last = performance.now();
  drawTransitionFrame();
  updateTrUi();
});
trScrub.addEventListener("input", () => {
  trState.progress = Number(trScrub.value) / 1000;
  trState.last = performance.now();
  drawTransitionFrame();
  updateTrUi();
});
trEffectSelect.addEventListener("change", () => {
  drawTransitionFrame();
});
trEngineSelect.addEventListener("change", () => {
  drawTransitionFrame();
});
trDirSelect.addEventListener("change", () => {
  drawTransitionFrame();
});
trFromSelect.addEventListener("change", () => {
  trState.fromIndex = Number(trFromSelect.value) || 1;
  void refreshTransitionScenes(true);
});
trToSelect.addEventListener("change", () => {
  trState.toIndex = Number(trToSelect.value) || 2;
  void refreshTransitionScenes(true);
});

// ---------------------------------------------------------------------------
// Deck loading
// ---------------------------------------------------------------------------
function initStaticControls(): void {
  setSelectOptions(deckSelect, DECKS.map((d) => ({ value: d.id, label: d.label })), "mouse-swift");
  trEffectSelect.innerHTML = "";
  for (const group of EFFECT_GROUPS) {
    const og = document.createElement("optgroup");
    og.label = group.label;
    for (const kind of group.kinds) {
      const opt = document.createElement("option");
      opt.value = kind;
      opt.textContent = kind;
      og.appendChild(opt);
    }
    trEffectSelect.appendChild(og);
  }
  trEffectSelect.value = "fade";
}

async function loadDeck(id: string): Promise<void> {
  const token = ++loadToken;
  stopAnimLoop();
  stopTrLoop();
  animScene = undefined;
  animToken++;
  trState.fromScene = undefined;
  trState.toScene = undefined;
  trState.token++;
  if (trState.gl) {
    trState.gl.dispose();
    trState.gl = undefined;
  }
  trState.glFailed = undefined;
  sceneCache.clear();
  deck = null;
  deckSelect.disabled = true;
  showMsg(animMsg, "Loading deck…");
  showMsg(trMsg, "Loading deck…");
  try {
    const res = await fetch(`/play/deck/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`Deck fetch failed (${res.status})`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const presentation = await Presentation.open(bytes);
    if (token !== loadToken) return;
    const metaScenes = await new SceneBuilder(presentation).buildAll();
    if (token !== loadToken) return;
    const renderBuilder = new SceneBuilder(presentation, { scale: 1, measurer });
    const images = new ImageStore(presentation.pkg);
    deck = { presentation, metaScenes, renderBuilder, images };

    // Animation slide choices
    const animated = metaScenes
      .map((s, i) => ({ index: i + 1, tracks: s.timeline?.tracks.length ?? 0 }))
      .filter((x) => x.tracks > 0);
    const animChoices = animated.length > 0 ? animated : [{ index: 1, tracks: 0 }];
    setSelectOptions(
      animSlideSelect,
      animChoices.map((x) => ({
        value: String(x.index),
        label: x.tracks > 0 ? `Slide ${x.index} · ${x.tracks} track${x.tracks === 1 ? "" : "s"}` : `Slide ${x.index} · no timing`,
      })),
    );
    animSlideSelect.disabled = false;

    // Transition slide choices
    const trChoices = metaScenes.map((s, i) => ({
      value: String(i + 1),
      label: `Slide ${i + 1}${s.transition ? ` · ${s.transition.type}` : ""}`,
    }));
    setSelectOptions(trFromSelect, trChoices);
    setSelectOptions(trToSelect, trChoices);
    let fromIdx = 1;
    let toIdx = Math.min(2, presentation.slideCount);
    let presetEffect: string | undefined;
    for (let i = 1; i < metaScenes.length; i++) {
      const t = metaScenes[i]?.transition;
      if (t) {
        fromIdx = i;
        toIdx = i + 1;
        if (t.type !== "none") presetEffect = t.type;
        break;
      }
    }
    if (presentation.slideCount < 2) {
      fromIdx = 1;
      toIdx = 1;
    }
    trFromSelect.value = String(fromIdx);
    trToSelect.value = String(toIdx);
    trState.fromIndex = fromIdx;
    trState.toIndex = toIdx;
    trState.progress = 0;
    trState.playing = true;
    if (presetEffect && [...trEffectSelect.options].some((o) => o.value === presetEffect)) {
      trEffectSelect.value = presetEffect;
      if (presetEffect === "morph") trDirSelect.value = "l";
    } else if (!presetEffect) {
      // no explicit transition in deck — default to a WebGL2 effect for show
      trEffectSelect.value = "cube";
    }
    deckSelect.disabled = false;

    const firstAnim = animChoices[0]?.index ?? 1;
    animSlideSelect.value = String(firstAnim);
    void selectAnimSlide(firstAnim);
    void refreshTransitionScenes(true);
  } catch (err) {
    if (token !== loadToken) return;
    showMsg(animMsg, `Failed to load deck: ${err instanceof Error ? err.message : String(err)}`);
    showMsg(trMsg, `Failed to load deck: ${err instanceof Error ? err.message : String(err)}`);
    setTrStatus(`<span class="pill warn">${err instanceof Error ? err.message : String(err)}</span>`);
    deckSelect.disabled = false;
  }
}

animSlideSelect.addEventListener("change", () => {
  void selectAnimSlide(Number(animSlideSelect.value) || 1);
});
deckSelect.addEventListener("change", () => {
  void loadDeck(deckSelect.value);
});

initStaticControls();
void loadDeck(deckSelect.value);
