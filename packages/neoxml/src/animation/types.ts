// Shared animation timeline contract (see docs/transitions.md).
// The timeline parser owns this file; sampler/player code must treat additions as optional.

export type AnimationTrigger =
  | "click"
  | "withPrevious"
  | "afterPrevious"
  | "auto"
  | "interactive"
  | (string & {});

export type AnimationKind =
  | "appear"
  | "disappear"
  | "fade"
  | "wipe"
  | "slide"
  | "motion"
  | "scale"
  | "rotate"
  | "color"
  | "set"
  | "attr"
  | "command"
  | "media"
  | "unknown"
  | (string & {});

/** JSON-serializable animation value (number, color tuple/string, {x,y}, ...). */
export type AnimationValue =
  | number
  | string
  | boolean
  | null
  | readonly number[]
  | { readonly [key: string]: number | string | boolean | null };

export interface AnimationKeyframe {
  /** Track-local time in ms, normally 0..durationMs. */
  timeMs: number;
  value: AnimationValue;
  /** Optional OOXML time-node formula string (e.g. "#ppt_x", "1-#ppt_x"). */
  formula?: string;
}

export interface MotionPathPoint {
  /** Track-local time in ms. */
  timeMs: number;
  /** Offset from the node's base position in slide fractions (1 = slide width/height). */
  dx: number;
  dy: number;
  formula?: string;
}

export interface AnimationTextBuild {
  /** OOXML build scope: all / p / word / letter / graphic / diagram / chart ... */
  kind: string;
  groupId?: string;
  /** Optional 0-based paragraph range when a track targets specific paragraphs. */
  paragraphStart?: number;
  paragraphEnd?: number;
}

/** One normalized animation track targeting a scene node. */
export interface AnimationTrack {
  id: string;
  /** Target scene node id (matches SceneNode.id / cNvPr id). */
  nodeId: string;
  kind: AnimationKind;
  trigger: AnimationTrigger;
  /**
   * Click group index on the automatic playback schedule:
   * -1 = automatic / slide-start group, >= 0 = click-step groups in order.
   */
  stepIndex: number;
  /** Absolute start time on the automatic playback schedule, in ms. */
  startMs: number;
  /**
   * Simple (single-pass) active duration from p:cTn/@dur (excluding delay),
   * in ms. Repeats / autoReverse expand the scheduled end time on the
   * timeline but do not change this value.
   */
  durationMs: number;
  /** Delay folded into startMs by the parser; kept for diagnostics. */
  delayMs?: number;
  /** 0..1 fraction of the duration spent accelerating/decelerating. */
  accel?: number;
  decel?: number;
  autoReverse?: boolean;
  /** Finite repeat count; "indefinite" is capped by the sampler. */
  repeatCount?: number | "indefinite";
  repeatDurMs?: number;
  /** OOXML cTn/@fill: hold / freeze / remove ... */
  fill?: string;
  /** OOXML cTn/@restart ("never" | "whenNotActive" | "always"), diagnostics. */
  restart?: string;
  /** For attr/anim/set/color tracks: e.g. "ppt_x", "style.opacity", "fillcolor". */
  attrName?: string;
  /** For animEffect: e.g. "fade", "wipe(up)", "slide(fromLeft)", "wheel". */
  effect?: string;
  direction?: string;
  /** Enter/exit visibility target for appear/disappear/fade. */
  targetVisible?: boolean;
  /** For set/attr/anim: simple from/to when no explicit keyframes exist. */
  from?: AnimationValue;
  to?: AnimationValue;
  /**
   * Relative "by" value (animScale fraction points, animRot degrees,
   * animClr color).
   */
  by?: AnimationValue;
  /** Generic value keyframes (timeMs is track-local). */
  keyframes?: AnimationKeyframe[];
  /** Motion path offsets for kind === "motion". */
  motionPath?: MotionPathPoint[];
  textBuild?: AnimationTextBuild;
  /** For command tracks (p:cmd). */
  command?: string;
  /** OOXML preset info for diagnostics/fallbacks. */
  preset?: {
    class?: string;
    id?: number;
    subtype?: number;
    nodeType?: string;
  };
  /** Shared sequence/group id. */
  groupId?: string;
  /** Unparsed raw attributes (debugging / future fidelity passes). */
  raw?: Record<string, string>;
}

export interface TimelineStep {
  /** -1 = automatic slide-start group; >= 0 = click/interactive steps in order. */
  index: number;
  trigger: "auto" | "click" | "interactive";
  triggerNodeId?: string;
  /** Absolute start time on the automatic playback schedule, in ms. */
  startMs: number;
  durationMs: number;
  trackIds: string[];
}

/** Parsed, normalized animation timeline for one slide. */
export interface SlideTimeline {
  slideIndex: number;
  hasAnimations: boolean;
  /** Total automatic playback duration in ms when determinable. */
  durationMs: number;
  tracks: AnimationTrack[];
  /** Click-group boundaries in automatic playback order (may be empty). */
  steps: TimelineStep[];
  warnings: string[];
}
