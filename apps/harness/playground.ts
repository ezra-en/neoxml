// Interactive playground: animation timeline sampling + transition compositors.
import {
  AnimationPlayer,
  Presentation,
  SceneBuilder,
  classifyTransition,
  mediaAt,
  sampleMorphScene,
  type ActiveMediaCue,
  type PlayerState,
  type SlideMediaCue,
  type SlideScene,
  type SlideTimeline,
  type TransitionDescriptor,
  type TransitionFrameSource,
} from "../../packages/neoxml/src/index.ts";
import { DomMediaStore } from "../../packages/neoxml/src/media/dom.ts";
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
const animNextStepBtn = $<HTMLButtonElement>("anim-next-step");
const animNextBtn = $<HTMLButtonElement>("anim-next");
const animTriggerBtn = $<HTMLButtonElement>("anim-trigger");
const animRestartBtn = $<HTMLButtonElement>("anim-restart");
const animScrub = $<HTMLInputElement>("anim-scrub");
const animTimeLabel = $<HTMLSpanElement>("anim-time");
const animStatus = $<HTMLDivElement>("anim-status");
const animMeta = $<HTMLDivElement>("anim-meta");
const animSteps = $<HTMLDivElement>("anim-steps");
const animMuteBtn = $<HTMLButtonElement>("anim-mute");
const animMediaStatus = $<HTMLDivElement>("anim-media-status");
const animMediaList = $<HTMLDivElement>("anim-media");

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
const trMedia = $<HTMLDivElement>("tr-media");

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
// Animation player + media playback
// ---------------------------------------------------------------------------
let animScene: SlideScene | undefined;
let animPlayer: AnimationPlayer | undefined;
let animRaf = 0;
let animLast = 0;
let animToken = 0;

let animMedia: DomMediaStore | undefined;
let animMediaCues: readonly SlideMediaCue[] = [];
let animMediaPrepared = 0;
let animMediaFailed: { id: string; error: string }[] = [];
let animMediaPreparing = false;
let animMediaSyncError: string | undefined;
let animMediaStatusHtml = "";
let animMuted = false;
let animActiveMedia: ActiveMediaCue[] = [];
let animStepEls: HTMLElement[] = [];
interface AnimMediaItemEl {
  root: HTMLDivElement;
  stateEl: HTMLSpanElement;
  lastKey: string;
}
const animMediaItemEls = new Map<string, AnimMediaItemEl>();

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isAnimPlayable(player: AnimationPlayer | undefined): boolean {
  if (!player) return false;
  const timeline = player.timeline;
  if (!timeline || timeline.tracks.length === 0) return false;
  return player.state.durationMs > 0 || timeline.steps.length > 0;
}

function disposeAnimMedia(): void {
  if (animMedia) {
    try {
      animMedia.dispose();
    } catch {
      // Disposal must never break slide switching.
    }
    animMedia = undefined;
  }
  animMediaCues = [];
  animMediaPrepared = 0;
  animMediaFailed = [];
  animMediaPreparing = false;
  animMediaSyncError = undefined;
  animMediaStatusHtml = "";
  animActiveMedia = [];
  animMediaItemEls.clear();
  animMediaList.innerHTML = "";
}

function resetAnimTransport(): void {
  animPlayBtn.disabled = true;
  animNextStepBtn.hidden = true;
  animNextStepBtn.disabled = true;
  animNextBtn.disabled = true;
  animTriggerBtn.hidden = true;
  animTriggerBtn.disabled = true;
  animTriggerBtn.textContent = "Trigger";
  delete animTriggerBtn.dataset.nodeId;
  animRestartBtn.disabled = true;
  animScrub.disabled = true;
  animScrub.value = "0";
  animTimeLabel.textContent = "0.00 / 0.00s";
  animMuteBtn.disabled = true;
  animMuteBtn.textContent = animMuted ? "Unmute" : "Mute";
  animMuteBtn.setAttribute("aria-pressed", String(animMuted));
  animMeta.innerHTML = "";
  animSteps.innerHTML = "";
  animSteps.hidden = true;
  animStepEls = [];
}

function setAnimLoading(message: string): void {
  resetAnimTransport();
  disposeAnimMedia();
  animMediaStatusHtml = "";
  animStatus.dataset.status = "loading";
  animStatus.innerHTML = `<span class="pill">loading</span> <span>${escapeHtml(message)}</span>`;
  animMediaStatus.textContent = "Loading slide…";
}

function renderAnimMeta(scene: SlideScene, durationMs: number): void {
  const timeline = scene.timeline;
  const parts: string[] = [];
  if (timeline && timeline.tracks.length > 0) {
    const steps = timeline.steps;
    parts.push(`<span class="pill">${timeline.tracks.length} tracks</span>`);
    parts.push(`<span class="pill">${steps.length} step${steps.length === 1 ? "" : "s"}</span>`);
    const auto = steps.filter((s) => s.trigger === "auto").length;
    const click = steps.filter((s) => s.trigger === "click").length;
    const interactive = steps.filter((s) => s.trigger === "interactive").length;
    const kinds: string[] = [];
    if (auto > 0) kinds.push(`${auto} auto`);
    if (click > 0) kinds.push(`${click} click`);
    if (interactive > 0) kinds.push(`${interactive} interactive`);
    if (kinds.length > 0) parts.push(`<span class="pill">${kinds.join(" · ")}</span>`);
    const triggers = [...new Set(
      steps
        .map((s) => s.triggerNodeId)
        .filter((id): id is string => id !== undefined && id.length > 0),
    )];
    if (triggers.length > 0) {
      const shown = triggers.slice(0, 4).map((id) => `<code>${escapeHtml(id)}</code>`).join(", ");
      parts.push(
        `<span class="pill ok">triggers: ${shown}${triggers.length > 4 ? ` +${triggers.length - 4}` : ""}</span>`,
      );
    }
    parts.push(`<span class="pill">${fmtDuration(durationMs)}</span>`);
    if (timeline.warnings.length > 0) {
      parts.push(`<span class="pill warn">${timeline.warnings.length} timeline warnings</span>`);
    }
  } else {
    parts.push('<span class="pill warn">no p:timing on this slide</span>');
  }
  if (scene.warnings.length > 0) {
    parts.push(`<span class="pill warn">${scene.warnings.length} scene warning(s)</span>`);
  }
  const cues = scene.media ?? [];
  if (cues.length > 0) {
    parts.push(`<span class="pill">${cues.length} media cue${cues.length === 1 ? "" : "s"}</span>`);
  }
  animMeta.innerHTML = parts.join(" ");
}

function renderStepList(timeline: SlideTimeline | undefined): void {
  animSteps.innerHTML = "";
  animStepEls = [];
  const steps = timeline?.steps ?? [];
  if (steps.length === 0) {
    animSteps.hidden = true;
    return;
  }
  animSteps.hidden = false;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step) continue;
    const row = document.createElement("div");
    row.className = "step-row";
    row.dataset.stepIndex = String(i);
    row.dataset.trigger = step.trigger;
    const endMs = step.startMs + step.durationMs;
    const section = [
      `<span class="step-idx">${i + 1}</span>`,
      `<span class="pill step-${escapeHtml(step.trigger)}">${escapeHtml(step.trigger)}</span>`,
      `<span class="step-range">${fmtMs(step.startMs)}–${fmtMs(endMs)}s</span>`,
      `<span class="step-extra">${step.trackIds.length} track${step.trackIds.length === 1 ? "" : "s"}</span>`,
    ];
    if (step.triggerNodeId) {
      section.push(
        `<span class="step-trigger">trigger <strong>${escapeHtml(step.triggerNodeId)}</strong></span>`,
      );
    }
    row.innerHTML = section.join(" ");
    animSteps.appendChild(row);
    animStepEls.push(row);
  }
}

function renderMediaList(cues: readonly SlideMediaCue[]): void {
  animMediaList.innerHTML = "";
  animMediaItemEls.clear();
  for (const cue of cues) {
    const root = document.createElement("div");
    root.className = "media-item";
    root.dataset.cueId = cue.id;
    root.dataset.kind = cue.kind;

    const kindPill = document.createElement("span");
    kindPill.className = `pill${cue.kind === "video" ? " ok" : ""}`;
    kindPill.textContent = cue.kind;

    const part = document.createElement("span");
    part.className = "media-part";
    part.title = `${cue.id} · ${cue.partName}`;
    const partName = document.createElement("span");
    partName.className = "media-name";
    partName.textContent = cue.partName;
    const meta = document.createElement("span");
    meta.className = "media-meta";
    const startText = cue.startMs !== undefined ? `${fmtMs(cue.startMs)}s` : "—";
    const durText = cue.durationMs !== undefined
      ? `${fmtMs(cue.durationMs)}s`
      : cue.loop === true
        ? "loop"
        : "—";
    meta.textContent = ` · start ${startText} · dur ${durText}${cue.loop === true ? " · loop" : ""}`;
    part.append(partName, meta);

    const stateEl = document.createElement("span");
    stateEl.className = "media-state";
    stateEl.textContent = "preparing";
    root.append(kindPill, part, stateEl);
    animMediaList.appendChild(root);
    animMediaItemEls.set(cue.id, {
      root,
      stateEl,
      lastKey: "preparing|false",
    });
  }
}

function updateAnimMediaUi(playing: boolean): void {
  const activeById = new Map<string, ActiveMediaCue>();
  for (const entry of animActiveMedia) activeById.set(entry.cue.id, entry);
  const failedIds = new Set(animMediaFailed.map((f) => f.id));

  for (const cue of animMediaCues) {
    const item = animMediaItemEls.get(cue.id);
    if (!item) continue;
    const entry = activeById.get(cue.id);
    const failed = failedIds.has(cue.id);
    let label = "inactive";
    let activeClass = false;
    let playingClass = false;
    if (failed) {
      label = "failed";
    } else if (animMediaPreparing) {
      label = "preparing";
    } else if (entry) {
      activeClass = true;
      if (entry.playing) {
        playingClass = playing;
        label = playing ? "active · playing" : "active · paused";
      } else if (entry.ended) {
        label = "active · ended";
      } else {
        label = "active · held";
      }
    } else if (cue.startMs !== undefined) {
      label = "queued";
    } else if (!animMedia) {
      label = "not prepared";
    }
    const key = `${label}|${failed}|${activeClass}|${playingClass}`;
    if (key !== item.lastKey) {
      item.lastKey = key;
      item.stateEl.textContent = label;
      item.root.classList.toggle("active", activeClass && !failed);
      item.root.classList.toggle("playing", playingClass && !failed);
      item.root.classList.toggle("failed", failed);
    }
  }

  let html = "";
  if (animMediaCues.length === 0) {
    html = "No embedded media cues on this slide.";
  } else if (animMediaPreparing) {
    html =
      `<span class="pill">${animMediaCues.length} cue${animMediaCues.length === 1 ? "" : "s"}</span>` +
      `<span>preparing media…</span>`;
  } else {
    const parts: string[] = [];
    parts.push(`<span class="pill">${animMediaCues.length} cue${animMediaCues.length === 1 ? "" : "s"}</span>`);
    parts.push(`<span class="pill ok">${animMediaPrepared} prepared</span>`);
    if (animMediaFailed.length > 0) {
      parts.push(`<span class="pill warn">${animMediaFailed.length} failed</span>`);
    }
    parts.push(`<span class="pill">${animActiveMedia.length} active</span>`);
    if (!animMedia) parts.push('<span class="pill warn">no media store</span>');
    if (animMuted) parts.push('<span class="pill">muted</span>');
    const anyPlaying = animActiveMedia.some((entry) => entry.playing);
    if (anyPlaying) parts.push(playing ? "playing" : "paused");
    html = parts.join(" ");
    if (animMediaSyncError) {
      html += `<div class="media-fail">sync: ${escapeHtml(animMediaSyncError)}</div>`;
    }
    for (const failure of animMediaFailed) {
      html += `<div class="media-fail">${escapeHtml(failure.id)}: ${escapeHtml(failure.error)}</div>`;
    }
  }
  if (html !== animMediaStatusHtml) {
    animMediaStatusHtml = html;
    animMediaStatus.innerHTML = html;
  }
}

function syncAnimMedia(state: PlayerState): void {
  const playing = state.status === "playing";
  if (animMediaCues.length === 0) {
    animActiveMedia = [];
    updateAnimMediaUi(playing);
    return;
  }
  if (animMedia && !animMediaPreparing) {
    try {
      animActiveMedia = animMedia.sync(animMediaCues, state.timeMs, {
        playing,
        muted: animMuted,
      });
      animMediaSyncError = undefined;
    } catch (err) {
      animMediaSyncError = err instanceof Error ? err.message : String(err);
      animActiveMedia = mediaAt(animMediaCues, state.timeMs);
    }
  } else {
    animActiveMedia = mediaAt(animMediaCues, state.timeMs);
  }
  updateAnimMediaUi(playing);
}

function updateAnimUi(): void {
  const player = animPlayer;
  if (!player || !animScene) {
    resetAnimTransport();
    return;
  }
  const state = player.state;
  const timeline = player.timeline;
  const stepsTotal = timeline?.steps.length ?? 0;
  const hasTracks = !!timeline && timeline.tracks.length > 0;
  const playable = isAnimPlayable(player);

  animPlayBtn.disabled = !playable;
  animPlayBtn.textContent =
    state.status === "playing" ? "Pause" : state.status === "ended" && playable ? "Replay" : "Play";
  animRestartBtn.disabled = !playable;
  animNextBtn.disabled = !state.canAdvance;
  animNextBtn.title = state.canAdvance
    ? "Advance to the next animation step"
    : "No further step to advance to";
  animScrub.disabled = state.durationMs <= 0;
  animScrub.value =
    state.durationMs > 0 ? String(Math.round((state.timeMs / state.durationMs) * 1000)) : "0";
  animTimeLabel.textContent = `${fmtMs(state.timeMs)} / ${fmtMs(state.durationMs)}s`;

  const waiting = state.status === "waiting";
  animNextStepBtn.hidden = !waiting;
  animNextStepBtn.disabled = !(waiting && state.canAdvance);
  animNextStepBtn.title = waiting
    ? "player.next() — start the next step"
    : "Only available while waiting at a step boundary";

  if (waiting && state.triggerNodeId) {
    animTriggerBtn.hidden = false;
    animTriggerBtn.disabled = false;
    animTriggerBtn.textContent = `Trigger ${state.triggerNodeId}`;
    animTriggerBtn.dataset.nodeId = state.triggerNodeId;
    animTriggerBtn.title = `player.trigger(${JSON.stringify(state.triggerNodeId)})`;
  } else {
    animTriggerBtn.hidden = true;
    animTriggerBtn.disabled = true;
    animTriggerBtn.textContent = "Trigger";
    delete animTriggerBtn.dataset.nodeId;
    animTriggerBtn.title = "";
  }

  animMuteBtn.disabled = animMediaCues.length === 0;
  animMuteBtn.textContent = animMuted ? "Unmute" : "Mute";
  animMuteBtn.setAttribute("aria-pressed", String(animMuted));
  animMuteBtn.title = animMuted ? "Media is muted" : "Mute media playback";

  const stepText = stepsTotal === 0
    ? hasTracks
      ? `0/0`
      : "—"
    : `${state.stepIndex >= 0 ? state.stepIndex + 1 : 0}/${stepsTotal}`;
  const kindText = state.stepKind ?? (hasTracks ? "none" : "no timeline");
  let statusHtml =
    `<span class="pill state-${escapeHtml(state.status)}" data-role="player-status">${escapeHtml(state.status)}</span>` +
    ` <span>t <strong>${fmtMs(state.timeMs)}s</strong> / ${fmtMs(state.durationMs)}s</span>` +
    ` <span>· step <strong>${stepText}</strong></span>` +
    ` <span>· kind <strong>${escapeHtml(kindText)}</strong></span>`;
  if (state.triggerNodeId) {
    statusHtml += ` <span>· trigger <strong>${escapeHtml(state.triggerNodeId)}</strong></span>`;
  }
  if (waiting) {
    statusHtml += state.triggerNodeId
      ? ' <span class="pill warn">waiting for trigger</span>'
      : ' <span class="pill warn">waiting · click Next step</span>';
  } else if (state.status === "ended") {
    statusHtml += ` <span class="pill">complete${playable ? " · Replay restarts" : ""}</span>`;
  } else if (!hasTracks) {
    statusHtml += ' <span class="pill warn">no timeline</span>';
  }
  if (animMediaFailed.length > 0) {
    statusHtml += ` <span class="pill warn">${animMediaFailed.length} media failed</span>`;
  }
  animStatus.dataset.status = state.status;
  animStatus.innerHTML = statusHtml;

  for (let i = 0; i < animStepEls.length; i++) {
    const row = animStepEls[i];
    if (!row) continue;
    row.classList.toggle("active", i === state.stepIndex);
    row.classList.toggle("waiting", waiting && i === state.stepIndex);
    row.classList.toggle(
      "done",
      state.status === "ended" || (state.stepIndex >= 0 && i < state.stepIndex),
    );
  }
}

function drawAnimFrame(): void {
  if (!deck || !animScene || !animPlayer) return;
  const sampled = animPlayer.sample();
  setCanvasSize(animCanvas, animScene.width, animScene.height);
  const ctx = animCanvas.getContext("2d", { alpha: false });
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  renderSlide(ctx, sampled, { images: deck.images });
  hideMsg(animMsg);
  syncAnimMedia(animPlayer.state);
}

function stopAnimLoop(): void {
  if (animRaf) cancelAnimationFrame(animRaf);
  animRaf = 0;
}

function stepAnim(now: number): void {
  animRaf = 0;
  const player = animPlayer;
  if (!player) return;
  const dt = Math.max(0, Math.min(100, now - animLast));
  animLast = now;
  const speed = Number(animSpeedSelect.value) || 1;
  player.tick(dt * speed);
  drawAnimFrame();
  updateAnimUi();
  if (animPlayer === player && player.state.status === "playing") {
    animRaf = requestAnimationFrame(stepAnim);
  }
}

function driveAnim(action: () => void): void {
  const player = animPlayer;
  if (!player) return;
  action();
  if (animPlayer !== player) return;
  if (player.state.status === "playing") {
    if (!animRaf) {
      animLast = performance.now();
      animRaf = requestAnimationFrame(stepAnim);
    }
  } else {
    stopAnimLoop();
  }
  drawAnimFrame();
  updateAnimUi();
}

async function selectAnimSlide(index: number): Promise<void> {
  const token = ++animToken;
  stopAnimLoop();
  animPlayer = undefined;
  animScene = undefined;
  setAnimLoading(`Building slide ${index}…`);
  showMsg(animMsg, `Building slide ${index}…`);
  try {
    const scene = await getScene(index);
    if (token !== animToken) return;
    animScene = scene;
    const player = new AnimationPlayer(scene, { stopAtSteps: true });
    animPlayer = player;
    const timeline = scene.timeline;
    const hasTracks = !!timeline && timeline.tracks.length > 0;
    renderAnimMeta(scene, player.state.durationMs);
    renderStepList(hasTracks ? timeline : undefined);

    const cues = scene.media ?? [];
    animMediaCues = cues;
    if (cues.length > 0 && deck) {
      let store: DomMediaStore | undefined;
      try {
        store = new DomMediaStore(deck.presentation.pkg);
      } catch (err) {
        animMediaFailed = cues.map((cue) => ({
          id: cue.id,
          error: err instanceof Error ? err.message : String(err),
        }));
        renderMediaList(cues);
      }
      if (store) {
        animMedia = store;
        animMediaPreparing = true;
        animMediaStatusHtml = "";
        renderMediaList(cues);
        updateAnimMediaUi(false);
        try {
          const result = await store.prepare(cues);
          if (token !== animToken) {
            if (animMedia === store) disposeAnimMedia();
            else store.dispose();
            return;
          }
          animMediaPrepared = result.prepared;
          animMediaFailed = result.failed;
        } catch (err) {
          if (token !== animToken) {
            if (animMedia === store) disposeAnimMedia();
            else store.dispose();
            return;
          }
          animMediaFailed = cues.map((cue) => ({
            id: cue.id,
            error: err instanceof Error ? err.message : String(err),
          }));
        }
        animMediaPreparing = false;
        animMediaStatusHtml = "";
      }
    }
    if (token !== animToken) return;
    if (animMediaCues.length === 0) {
      renderMediaList([]);
    }
    drawAnimFrame();
    updateAnimUi();
  } catch (err) {
    if (token !== animToken) return;
    const message = err instanceof Error ? err.message : String(err);
    showMsg(animMsg, `Could not build slide: ${message}`);
    animStatus.dataset.status = "error";
    animStatus.innerHTML = `<span class="pill warn">error</span> <span>${escapeHtml(message)}</span>`;
    animMediaStatus.textContent = "Slide failed to load.";
  }
}

animPlayBtn.addEventListener("click", () => {
  driveAnim(() => {
    const player = animPlayer;
    if (!player) return;
    if (player.state.status === "playing") player.pause();
    else player.play();
  });
});
animNextStepBtn.addEventListener("click", () => {
  driveAnim(() => {
    animPlayer?.next();
  });
});
animNextBtn.addEventListener("click", () => {
  driveAnim(() => {
    animPlayer?.next();
  });
});
animTriggerBtn.addEventListener("click", () => {
  driveAnim(() => {
    const player = animPlayer;
    if (!player) return;
    const nodeId = player.state.triggerNodeId;
    if (nodeId) player.trigger(nodeId);
  });
});
animRestartBtn.addEventListener("click", () => {
  driveAnim(() => {
    animPlayer?.restart();
  });
});
animScrub.addEventListener("input", () => {
  driveAnim(() => {
    const player = animPlayer;
    if (!player) return;
    const duration = player.state.durationMs;
    if (duration <= 0) return;
    const fraction = Math.max(0, Math.min(1, Number(animScrub.value) / 1000));
    player.seek(fraction * duration);
  });
});
animMuteBtn.addEventListener("click", () => {
  animMuted = !animMuted;
  if (animPlayer) {
    syncAnimMedia(animPlayer.state);
    updateAnimUi();
  } else {
    animMuteBtn.textContent = animMuted ? "Unmute" : "Mute";
    animMuteBtn.setAttribute("aria-pressed", String(animMuted));
  }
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

function renderTransitionMedia(from: SlideScene, to: SlideScene): void {
  const rows: string[] = [];
  const add = (label: string, scene: SlideScene): void => {
    const cues = scene.media ?? [];
    if (cues.length === 0) return;
    const items = cues.map((cue) => {
      const timing = [
        cue.startMs !== undefined ? `start ${fmtMs(cue.startMs)}s` : "untimed",
        cue.durationMs !== undefined ? `dur ${fmtMs(cue.durationMs)}s` : undefined,
      ].filter((part): part is string => part !== undefined).join(" · ");
      return `${escapeHtml(cue.kind)} <code>${escapeHtml(cue.partName)}</code> · ${timing}`;
    }).join(" · ");
    rows.push(
      `<div class="tr-media-row"><span class="pill">${label} · slide ${scene.index}</span> <span>${items}</span></div>`,
    );
  };
  add("from", from);
  add("to", to);
  if (rows.length === 0) {
    trMedia.innerHTML =
      '<span class="media-title">Media</span> <span>No embedded media cues on these slides (listing only; playback lives in the Animation panel).</span>';
    return;
  }
  trMedia.innerHTML =
    '<span class="media-title">Media cues</span>' +
    rows.join("") +
    '<div class="tr-media-row"><span>Listing only — media playback is driven from the Animation panel.</span></div>';
}

async function refreshTransitionScenes(startPlaying = true): Promise<void> {
  if (!deck) return;
  const token = ++trState.token;
  stopTrLoop();
  trPlayBtn.disabled = true;
  trRestartBtn.disabled = true;
  trScrub.disabled = true;
  trMedia.innerHTML = '<span class="media-title">Media</span> <span>Building slides…</span>';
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
    renderTransitionMedia(fromScene, toScene);
    hideMsg(trMsg);
    drawTransitionFrame();
    updateTrUi();
    if (startPlaying) startTrLoop();
  } catch (err) {
    if (token !== trState.token) return;
    trMedia.innerHTML = '<span class="media-title">Media</span> <span>Unavailable (slide build failed).</span>';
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
  animToken++;
  animPlayer = undefined;
  animScene = undefined;
  setAnimLoading("Loading deck…");
  trState.fromScene = undefined;
  trState.toScene = undefined;
  trState.token++;
  if (trState.gl) {
    trState.gl.dispose();
    trState.gl = undefined;
  }
  trState.glFailed = undefined;
  trMedia.innerHTML = "";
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
    const message = err instanceof Error ? err.message : String(err);
    showMsg(animMsg, `Failed to load deck: ${message}`);
    showMsg(trMsg, `Failed to load deck: ${message}`);
    animStatus.dataset.status = "error";
    animStatus.innerHTML = `<span class="pill warn">error</span> <span>Failed to load deck: ${escapeHtml(message)}</span>`;
    animMediaStatus.textContent = "Deck failed to load.";
    trMedia.innerHTML = '<span class="media-title">Media</span> <span>Deck failed to load.</span>';
    setTrStatus(`<span class="pill warn">${escapeHtml(message)}</span>`);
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
