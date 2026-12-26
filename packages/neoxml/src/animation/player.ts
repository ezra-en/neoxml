/**
 * Pure, clock-injected animation playback controller for one SlideScene.
 *
 * The player owns no timer, DOM or wall clock: callers drive it with
 * `tick(deltaMs)` from requestAnimationFrame / a test loop, and read the
 * effective scene through `sample()`. The input scene and its timeline are
 * never mutated; `sample()` delegates to `sampleSlideAt`.
 *
 * Timeline model (see docs/transitions.md):
 * - `timeline.steps` are chained sequentially on the automatic schedule
 *   (parser: auto step index -1, then click/interactive steps 0..n-1;
 *   interactive steps are appended after the main schedule).
 * - `state.stepIndex` is the array index into `timeline.steps` of the
 *   current step, or -1 before the first step / without a timeline. Note this
 *   is the array position, not `TimelineStep.index` (which is -1 for auto).
 *
 * Playback semantics:
 * - Initial state is "paused" at timeMs 0 with stepIndex -1 (base scene);
 *   scenes without a usable timeline (no timeline, empty tracks, or zero
 *   duration with no steps) start and stay "ended" with durationMs 0.
 * - `stopAtSteps: true` (default): steps play in order as chunks. Auto
 *   steps chain automatically. Click steps play to their end, then the player
 *   stops at the step end in "waiting" (canAdvance true) until `next()` (or a
 *   matching `trigger(nodeId)`) starts the next step. Interactive steps are
 *   gated: when the schedule reaches an interactive step the player enters
 *   "waiting" BEFORE playing it, exposing that step's triggerNodeId; a
 *   matching `trigger(nodeId)` or generic `next()` starts it. Once an
 *   interactive step plays to its end it also waits at its end if another
 *   step follows. When no step remains the player becomes "ended".
 * - `stopAtSteps: false` (autoplay / export): time runs continuously from 0
 *   to durationMs across every step (interactive steps included) and then
 *   ends, or wraps when `loop` is true.
 * - `loop: true`: instead of ending, playback wraps to the start and keeps
 *   playing. In step mode a loop still stops at click/interactive wait
 *   boundaries on every pass.
 * - `play()` resumes from "paused", continues with the next step from
 *   "waiting" (equivalent to `next()`, including starting a pending
 *   interactive step), and restarts from time 0 when "ended". On a scene
 *   with no usable timeline it is a no-op.
 * - `next()` advances to / starts the next step (generically starting a
 *   pending interactive step too) and begins playing; from "playing" it skips
 *   the remainder of the current step. Returns false at the end, when no next
 *   step exists, or when there are no steps.
 * - `trigger(nodeId)` only acts in "waiting" and only if the node id matches
 *   the triggerNodeId the player is waiting on (the pending interactive step,
 *   or the next step when waiting after a click step); otherwise returns
 *   false and changes nothing. It returns true when it starts a step.
 * - `tick(deltaMs)` advances only while "playing". Non-finite, zero or
 *   negative deltas are ignored. Large deltas never jump past a wait boundary.
 * - `pause()` stops the clock (waiting/ended/paused are unchanged).
 * - `seek(ms)` ignores non-finite values, clamps to [0, durationMs], derives
 *   the step containing the target time, and enters "paused" (or "ended" at
 *   durationMs). `restart()` rewinds to the initial paused state at time 0.
 * - `previous()` steps back to the start of the current step when inside it,
 *   otherwise to the start of the previous step, and pauses. Returns false
 *   when there is nowhere to go back to.
 *
 * Sampling:
 * - `sample()` returns `sampleSlideAt(scene, timeMs, { maxRepeats, maxStep })`.
 *   In step mode, tracks of future steps are excluded via `maxStep` so that
 *   waiting at a boundary does not preview the next step's start state (for
 *   example an instant "appear"). At "ended", and in continuous mode,
 *   `maxStep` is omitted so every track at or before timeMs is evaluated.
 */

import type { SlideScene } from "../scene/types.ts";
import {
  DEFAULT_MAX_REPEATS,
  sampleSlideAt,
  sampleTimelineDuration,
  type SampleSlideOptions,
} from "./sample.ts";
import type { SlideTimeline, TimelineStep } from "./types.ts";

export type PlayerStatus = "paused" | "playing" | "ended" | "waiting";

export type PlayerStepKind = "auto" | "click" | "interactive";

export interface AnimationPlayerOptions {
  /**
   * Default true: stop at the end of each click/interactive step and wait for
   * next()/trigger(), gating interactive steps until triggered. False plays
   * the whole automatic schedule continuously (autoplay / export).
   */
  stopAtSteps?: boolean;
  /** Default false: wrap back to start after finishing all steps. */
  loop?: boolean;
  /** Cap for indefinite repeats passed to the sampler. Default 8. */
  maxRepeats?: number;
}

export interface PlayerState {
  status: PlayerStatus;
  timeMs: number;
  durationMs: number;
  /** Array index into timeline.steps, or -1 before the first step / no timeline. */
  stepIndex: number;
  /** Trigger kind of the current step, when there is one. */
  stepKind?: PlayerStepKind;
  /** Node id accepted by trigger() in the current waiting state, if any. */
  triggerNodeId?: string;
  /** Whether next() would advance/start a step right now. */
  canAdvance: boolean;
  /** True once the timeline reached its end (or there is nothing to play). */
  completed: boolean;
}

interface PlayerStep {
  /** TimelineStep.index (parser step number: -1 auto, 0.. click/interactive). */
  scheduleIndex: number;
  trigger: PlayerStepKind;
  triggerNodeId?: string;
  startMs: number;
  endMs: number;
}

const MAX_STEP_ITERATIONS = 10000;

function normalizeMaxRepeats(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : DEFAULT_MAX_REPEATS;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function sanitizeSteps(raw: unknown): PlayerStep[] {
  if (!Array.isArray(raw)) return [];
  const out: PlayerStep[] = [];
  for (let i = 0; i < raw.length; i++) {
    const source = raw[i] as Partial<TimelineStep> | null | undefined;
    if (!source || typeof source !== "object") continue;
    const startMs = finiteNonNegative(source.startMs);
    const durationMs = finiteNonNegative(source.durationMs);
    const scheduleIndex =
      typeof source.index === "number" && Number.isFinite(source.index)
        ? source.index
        : i;
    const trigger: PlayerStepKind =
      source.trigger === "auto"
        ? "auto"
        : source.trigger === "interactive"
          ? "interactive"
          : "click";
    const triggerNodeId =
      typeof source.triggerNodeId === "string" && source.triggerNodeId.length > 0
        ? source.triggerNodeId
        : undefined;
    const step: PlayerStep = {
      scheduleIndex,
      trigger,
      startMs,
      endMs: startMs + durationMs,
    };
    if (triggerNodeId !== undefined) step.triggerNodeId = triggerNodeId;
    out.push(step);
  }
  return out;
}

export class AnimationPlayer {
  readonly timeline: SlideTimeline | undefined;

  private readonly scene: SlideScene;
  private readonly steps: PlayerStep[];
  private readonly stopAtSteps: boolean;
  private readonly loop: boolean;
  private readonly maxRepeats: number;
  private readonly durationMs: number;
  /** For step i: highest TimelineStep.index strictly before it (or i's - 1). */
  private readonly maxStepBefore: number[];

  private status: PlayerStatus;
  private timeMs: number;
  /** Array index into steps, -1 before the first step. */
  private current: number;
  /** True while waiting for an interactive step to be triggered (not started). */
  private pendingInteractive: boolean;

  constructor(scene: SlideScene, options: AnimationPlayerOptions = {}) {
    this.scene = scene;
    const opts = options ?? {};
    this.stopAtSteps = opts.stopAtSteps !== false;
    this.loop = opts.loop === true;
    this.maxRepeats = normalizeMaxRepeats(opts.maxRepeats);

    const timeline = scene?.timeline;
    this.timeline = timeline;
    const hasTracks =
      !!timeline &&
      Array.isArray(timeline.tracks) &&
      timeline.tracks.length > 0;

    if (hasTracks && timeline) {
      this.steps = sanitizeSteps(timeline.steps);
      let duration = sampleTimelineDuration(scene, {
        maxRepeats: this.maxRepeats,
      });
      if (!Number.isFinite(duration) || duration < 0) duration = 0;
      for (const step of this.steps) {
        if (step.endMs > duration) duration = step.endMs;
      }
      this.durationMs = duration > 0 ? duration : 0;
    } else {
      this.steps = [];
      this.durationMs = 0;
    }

    let running: number | undefined;
    this.maxStepBefore = this.steps.map((step) => {
      const before =
        running === undefined ? step.scheduleIndex - 1 : running;
      running =
        running === undefined
          ? step.scheduleIndex
          : Math.max(running, step.scheduleIndex);
      return before;
    });

    this.status = "paused";
    this.timeMs = 0;
    this.current = -1;
    this.pendingInteractive = false;
    this.resetToStart();
  }

  /** True when there is something to play (steps or positive duration). */
  private get playable(): boolean {
    return this.durationMs > 0 || this.steps.length > 0;
  }

  get state(): PlayerState {
    const step =
      this.current >= 0 && this.current < this.steps.length
        ? this.steps[this.current]
        : undefined;
    const state: PlayerState = {
      status: this.status,
      timeMs: this.timeMs,
      durationMs: this.durationMs,
      stepIndex: this.current,
      canAdvance: this.canAdvance(),
      completed: this.status === "ended",
    };
    if (step) state.stepKind = step.trigger;
    const triggerNodeId = this.waitingTriggerNodeId();
    if (triggerNodeId !== undefined) state.triggerNodeId = triggerNodeId;
    return state;
  }

  /** Start / resume playback. No-op without a usable timeline. */
  play(): void {
    if (!this.playable) return;
    if (this.status === "playing") return;
    if (this.status === "waiting") {
      const target = this.pendingInteractive
        ? this.current
        : this.current + 1;
      if (target >= 0 && target < this.steps.length) {
        this.startStep(target);
      } else {
        this.finish();
      }
      return;
    }
    if (this.status === "ended") this.resetToStart();
    this.status = "playing";
    this.advancePlaying(0);
  }

  /** Pause playback; no-op when not playing. */
  pause(): void {
    if (this.status === "playing") this.status = "paused";
  }

  /** Pause if playing, otherwise play(). */
  toggle(): void {
    if (this.status === "playing") this.pause();
    else this.play();
  }

  /**
   * Advance the injected clock by deltaMs. Only advances while "playing";
   * non-finite, zero or negative values are ignored.
   */
  tick(deltaMs: number): void {
    if (this.status !== "playing" || !this.playable) return;
    if (
      typeof deltaMs !== "number" ||
      !Number.isFinite(deltaMs) ||
      deltaMs <= 0
    ) {
      return;
    }
    this.advancePlaying(deltaMs);
  }

  /**
   * Jump to an absolute time (clamped to [0, durationMs]), pause there (or
   * end at durationMs), and derive the step containing that time. Non-finite
   * values are ignored.
   */
  seek(timeMs: number): void {
    if (typeof timeMs !== "number" || !Number.isFinite(timeMs)) return;
    if (!this.playable) {
      this.timeMs = 0;
      return;
    }
    const clamped = Math.min(Math.max(timeMs, 0), this.durationMs);
    this.timeMs = clamped;
    this.pendingInteractive = false;
    if (this.steps.length === 0) {
      this.current = -1;
      this.status = clamped >= this.durationMs ? "ended" : "paused";
      return;
    }
    if (this.durationMs === 0) {
      // Zero-duration step timelines live entirely at t=0.
      this.current = 0;
      this.status = "paused";
      return;
    }
    if (clamped >= this.durationMs) {
      this.current = this.steps.length - 1;
      this.status = "ended";
      return;
    }
    this.current = this.deriveStepIndex(clamped);
    this.status = "paused";
  }

  /** Rewind to the initial paused state at time 0 (does not start playing). */
  restart(): void {
    this.resetToStart();
  }

  /**
   * Advance to / start the next step (generically starting a pending
   * interactive step too). While playing, skips the rest of the current step.
   * Returns true when a step was started, false otherwise.
   */
  next(): boolean {
    if (!this.playable || this.steps.length === 0) return false;
    if (this.status === "ended") return false;
    if (this.status === "waiting") {
      const target = this.pendingInteractive ? this.current : this.current + 1;
      if (target < 0 || target >= this.steps.length) return false;
      return this.startStep(target);
    }
    const target = this.current < 0 ? 0 : this.current + 1;
    if (target < 0 || target >= this.steps.length) return false;
    return this.startStep(target);
  }

  /**
   * Trigger the waiting step when nodeId matches the triggerNodeId the player
   * is waiting on. Returns true if it started a step, false otherwise
   * (including any non-waiting state or wrong node id).
   */
  trigger(nodeId: string): boolean {
    if (typeof nodeId !== "string" || nodeId.length === 0) return false;
    if (this.status !== "waiting" || !this.playable) return false;
    if (this.steps.length === 0) return false;
    if (this.pendingInteractive) {
      if (this.current < 0 || this.current >= this.steps.length) return false;
      if (this.steps[this.current]?.triggerNodeId !== nodeId) return false;
      return this.startStep(this.current);
    }
    const target = this.current + 1;
    if (target >= this.steps.length) return false;
    if (this.steps[target]?.triggerNodeId !== nodeId) return false;
    return this.startStep(target);
  }

  /**
   * Go back to the start of the current step (if inside it) or the start of
   * the previous step, and pause. Returns false when already at the beginning
   * or without steps.
   */
  previous(): boolean {
    if (!this.playable || this.steps.length === 0) return false;
    if (this.current < 0) {
      if (this.timeMs > 0) {
        this.timeMs = 0;
        this.pendingInteractive = false;
        this.status = "paused";
        return true;
      }
      return false;
    }
    const step = this.steps[this.current] as PlayerStep;
    const target = this.timeMs > step.startMs ? this.current : this.current - 1;
    if (target < 0) return false;
    const targetStep = this.steps[target] as PlayerStep;
    this.current = target;
    this.pendingInteractive = false;
    this.timeMs = targetStep.startMs;
    this.status = "paused";
    return true;
  }

  /**
   * Effective scene at the current time. Future steps are excluded in step
   * mode via maxStep; never mutates the input scene and is JSON-safe.
   */
  sample(): SlideScene {
    const options: SampleSlideOptions = { maxRepeats: this.maxRepeats };
    const maxStep = this.sampleMaxStep();
    if (maxStep !== undefined) options.maxStep = maxStep;
    return sampleSlideAt(this.scene, this.timeMs, options);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private resetToStart(): void {
    this.timeMs = 0;
    this.current = -1;
    this.pendingInteractive = false;
    this.status = this.playable ? "paused" : "ended";
  }

  private finish(): void {
    this.pendingInteractive = false;
    this.status = "ended";
    if (this.steps.length > 0) this.current = this.steps.length - 1;
  }

  private startStep(index: number): boolean {
    if (index < 0 || index >= this.steps.length) return false;
    const step = this.steps[index] as PlayerStep;
    this.current = index;
    this.pendingInteractive = false;
    if (this.timeMs < step.startMs) this.timeMs = step.startMs;
    this.status = "playing";
    this.advancePlaying(0);
    return true;
  }

  private canAdvance(): boolean {
    if (!this.playable || this.status === "ended") return false;
    if (this.steps.length === 0) return false;
    if (this.pendingInteractive) {
      return this.current >= 0 && this.current < this.steps.length;
    }
    if (this.current < 0) return true;
    return this.current + 1 < this.steps.length;
  }

  private waitingTriggerNodeId(): string | undefined {
    if (this.status !== "waiting" || this.steps.length === 0) return undefined;
    if (this.pendingInteractive) {
      return this.current >= 0 && this.current < this.steps.length
        ? this.steps[this.current]?.triggerNodeId
        : undefined;
    }
    const next = this.current + 1;
    return next < this.steps.length
      ? this.steps[next]?.triggerNodeId
      : undefined;
  }

  private sampleMaxStep(): number | undefined {
    if (
      !this.stopAtSteps ||
      this.steps.length === 0 ||
      this.status === "ended"
    ) {
      return undefined;
    }
    if (this.current < 0) {
      return this.maxStepBefore[0];
    }
    if (this.pendingInteractive) {
      return this.maxStepBefore[this.current];
    }
    return this.steps[this.current]?.scheduleIndex;
  }

  private deriveStepIndex(timeMs: number): number {
    let index = -1;
    for (let i = 0; i < this.steps.length; i++) {
      const step = this.steps[i] as PlayerStep;
      if (step.startMs <= timeMs) index = i;
    }
    return index;
  }

  private advancePlaying(deltaMs: number): void {
    if (this.stopAtSteps && this.steps.length > 0) {
      this.tickWithSteps(deltaMs);
    } else {
      this.tickContinuous(deltaMs);
    }
  }

  /** stopAtSteps: false (or no steps): time flows continuously 0..duration. */
  private tickContinuous(deltaMs: number): void {
    const duration = this.durationMs;
    if (!(duration > 0)) {
      this.timeMs = 0;
      this.finish();
      return;
    }
    const raw = this.timeMs + deltaMs;
    const target = Number.isFinite(raw) ? raw : Number.POSITIVE_INFINITY;
    if (target >= duration) {
      if (this.loop) {
        const wrapped = Number.isFinite(target) ? target % duration : 0;
        this.timeMs = wrapped;
        this.status = "playing";
      } else {
        this.timeMs = duration;
        this.finish();
      }
    } else {
      this.timeMs = target;
    }
    this.current = this.deriveStepIndex(this.timeMs);
  }

  /**
   * stopAtSteps: true with steps. Consumes delta across auto steps and stops at
   * the end of click/interactive steps (or before interactive steps), never
   * crossing a wait boundary in one call.
   */
  private tickWithSteps(deltaMs: number): void {
    let remaining = deltaMs;
    let iterations = 0;

    while (iterations < MAX_STEP_ITERATIONS) {
      iterations += 1;

      if (this.current < 0) {
        const first = this.steps[0] as PlayerStep;
        if (first.startMs > this.timeMs) {
          const until = first.startMs - this.timeMs;
          if (remaining < until) {
            this.timeMs += remaining;
            return;
          }
          remaining -= until;
          this.timeMs = first.startMs;
        }
        if (first.trigger === "interactive") {
          this.current = 0;
          this.pendingInteractive = true;
          this.status = "waiting";
          return;
        }
        this.current = 0;
      }

      const index = this.current;
      const step = this.steps[index] as PlayerStep;

      // Advance to the end of the current step.
      if (this.timeMs < step.endMs) {
        const need = step.endMs - this.timeMs;
        if (remaining < need) {
          this.timeMs += remaining;
          return;
        }
        remaining -= need;
        this.timeMs = step.endMs;
      }

      const nextIndex = index + 1;
      if (nextIndex < this.steps.length) {
        const next = this.steps[nextIndex] as PlayerStep;
        if (step.trigger !== "auto") {
          // Click / interactive step finished: wait for the user to advance.
          if (next.trigger === "interactive") {
            // Wait for the interactive step to be triggered, without starting it.
            if (next.startMs > this.timeMs) this.timeMs = next.startMs;
            this.current = nextIndex;
            this.pendingInteractive = true;
            this.status = "waiting";
            return;
          }
          this.current = index;
          this.status = "waiting";
          return;
        }
        // Auto step finished: chain into the next step.
        if (next.startMs > this.timeMs) {
          const gap = next.startMs - this.timeMs;
          if (remaining < gap) {
            this.timeMs += remaining;
            return;
          }
          remaining -= gap;
          this.timeMs = next.startMs;
        }
        if (next.trigger === "interactive") {
          if (next.startMs > this.timeMs) this.timeMs = next.startMs;
          this.current = nextIndex;
          this.pendingInteractive = true;
          this.status = "waiting";
          return;
        }
        this.current = nextIndex;
        continue;
      }

      // Last step finished: respect any trailing timeline duration.
      const completionAt = Math.max(this.timeMs, this.durationMs);
      if (this.timeMs < completionAt) {
        const need = completionAt - this.timeMs;
        if (remaining < need) {
          this.timeMs += remaining;
          return;
        }
        remaining -= need;
        this.timeMs = completionAt;
      }

      if (this.loop && completionAt > 0) {
        const last = this.steps[this.steps.length - 1] as PlayerStep;
        const loopable =
          last.trigger !== "interactive" &&
          this.steps.slice(0, -1).every((s) => s.trigger === "auto");
        if (loopable) remaining = remaining % completionAt;
        this.timeMs = 0;
        this.current = -1;
        this.pendingInteractive = false;
        this.status = "playing";
        continue;
      }

      this.finish();
      return;
    }

    // Defensive: unreachable for well-formed timelines.
    this.finish();
  }
}
