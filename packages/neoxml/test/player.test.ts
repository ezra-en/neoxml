import { describe, expect, test } from "bun:test";
import { AnimationPlayer } from "../src/animation/player.ts";
import { sampleSlideAt } from "../src/animation/sample.ts";
import type {
  AnimationTrack,
  SlideTimeline,
  TimelineStep,
} from "../src/animation/types.ts";
import type {
  SceneNode,
  SceneShapeNode,
  SceneTransform,
  SlideScene,
} from "../src/scene/types.ts";

let seq = 0;

function trk(
  nodeId: string,
  overrides: Partial<AnimationTrack> & { kind: AnimationTrack["kind"] },
): AnimationTrack {
  seq += 1;
  return {
    id: "t" + seq,
    nodeId,
    trigger: "auto",
    stepIndex: -1,
    startMs: 0,
    durationMs: 1000,
    ...overrides,
  } as AnimationTrack;
}

function tf(partial: Partial<SceneTransform> = {}): SceneTransform {
  return {
    x: 100,
    y: 50,
    width: 200,
    height: 100,
    rotation: 0,
    flipH: false,
    flipV: false,
    ...partial,
  };
}

const BLACK = { r: 0, g: 0, b: 0, a: 1 };

function makeShape(
  id: string,
  overrides: Partial<SceneShapeNode> = {},
): SceneShapeNode {
  return {
    id,
    name: id,
    kind: "shape",
    geometry: "rect",
    transform: tf(),
    opacity: 1,
    fill: { type: "solid", color: { ...BLACK } },
    ...overrides,
  };
}

function makeScene(nodes: SceneNode[], timeline?: SlideTimeline): SlideScene {
  const scene: SlideScene = {
    index: 1,
    width: 960,
    height: 540,
    pixelsPerEmu: 1 / 9525,
    background: {
      fill: { type: "solid", color: { r: 255, g: 255, b: 255, a: 1 } },
    },
    nodes,
    warnings: [],
  };
  if (timeline) scene.timeline = timeline;
  return scene;
}

function makeTimeline(
  tracks: AnimationTrack[],
  steps: TimelineStep[],
  durationMs: number,
): SlideTimeline {
  return {
    slideIndex: 1,
    hasAnimations: tracks.length > 0,
    durationMs,
    tracks,
    steps,
    warnings: [],
  };
}

function findNode(nodes: readonly SceneNode[], id: string): SceneNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.kind === "group") {
      const found = findNode(node.children, id);
      if (found) return found;
    }
  }
  return undefined;
}

function shapeOf(scene: SlideScene, id: string): SceneShapeNode {
  const found = findNode(scene.nodes, id);
  if (!found) throw new Error("missing node " + id);
  return found as SceneShapeNode;
}

/**
 * Synthetic parser-style timeline: auto (0..400) -> click (400..900)
 * -> click (900..1400), each step fading a different shape in.
 */
function mainScene(): { scene: SlideScene; timeline: SlideTimeline } {
  const tracks = [
    trk("s1", {
      kind: "fade",
      trigger: "auto",
      stepIndex: -1,
      startMs: 0,
      durationMs: 400,
    }),
    trk("s2", {
      kind: "fade",
      trigger: "click",
      stepIndex: 0,
      startMs: 400,
      durationMs: 500,
    }),
    trk("s3", {
      kind: "fade",
      trigger: "click",
      stepIndex: 1,
      startMs: 900,
      durationMs: 500,
    }),
  ];
  const steps: TimelineStep[] = [
    {
      index: -1,
      trigger: "auto",
      startMs: 0,
      durationMs: 400,
      trackIds: [tracks[0]!.id],
    },
    {
      index: 0,
      trigger: "click",
      startMs: 400,
      durationMs: 500,
      trackIds: [tracks[1]!.id],
    },
    {
      index: 1,
      trigger: "click",
      startMs: 900,
      durationMs: 500,
      trackIds: [tracks[2]!.id],
    },
  ];
  const timeline = makeTimeline(tracks, steps, 1400);
  const scene = makeScene(
    [makeShape("s1"), makeShape("s2"), makeShape("s3")],
    timeline,
  );
  return { scene, timeline };
}

/** Interactive timeline: auto 0..200 -> interactive "btnA" 200..500 -> interactive "btnB" 500..800. */
function interactiveScene(): { scene: SlideScene; timeline: SlideTimeline } {
  const tracks = [
    trk("s1", {
      kind: "fade",
      trigger: "auto",
      stepIndex: -1,
      startMs: 0,
      durationMs: 200,
    }),
    trk("s2", {
      kind: "fade",
      trigger: "interactive",
      stepIndex: 0,
      startMs: 200,
      durationMs: 300,
    }),
    trk("s3", {
      kind: "fade",
      trigger: "interactive",
      stepIndex: 1,
      startMs: 500,
      durationMs: 300,
    }),
  ];
  const steps: TimelineStep[] = [
    {
      index: -1,
      trigger: "auto",
      startMs: 0,
      durationMs: 200,
      trackIds: [tracks[0]!.id],
    },
    {
      index: 0,
      trigger: "interactive",
      triggerNodeId: "btnA",
      startMs: 200,
      durationMs: 300,
      trackIds: [tracks[1]!.id],
    },
    {
      index: 1,
      trigger: "interactive",
      triggerNodeId: "btnB",
      startMs: 500,
      durationMs: 300,
      trackIds: [tracks[2]!.id],
    },
  ];
  const timeline = makeTimeline(tracks, steps, 800);
  const scene = makeScene(
    [makeShape("s1"), makeShape("s2"), makeShape("s3")],
    timeline,
  );
  return { scene, timeline };
}

// ---------------------------------------------------------------------------
// No timeline / degenerate timelines
// ---------------------------------------------------------------------------

describe("no timeline and empty timelines", () => {
  test("no timeline is ended with duration 0 and sample returns a clone", () => {
    const scene = makeScene([makeShape("s1")]);
    const player = new AnimationPlayer(scene);
    expect(player.timeline).toBeUndefined();
    expect(player.state).toEqual({
      status: "ended",
      timeMs: 0,
      durationMs: 0,
      stepIndex: -1,
      canAdvance: false,
      completed: true,
    });
    expect(player.state.stepKind).toBeUndefined();
    expect(player.state.triggerNodeId).toBeUndefined();

    const sampled = player.sample();
    expect(sampled).not.toBe(scene);
    expect(sampled).toEqual(scene);
    expect(sampled.nodes[0]).not.toBe(scene.nodes[0]);

    player.play();
    expect(player.state.status).toBe("ended");
    player.pause();
    player.toggle();
    expect(player.state.status).toBe("ended");
    player.tick(100);
    expect(player.state.timeMs).toBe(0);
    player.seek(500);
    expect(player.state.timeMs).toBe(0);
    expect(player.state.status).toBe("ended");
    expect(player.next()).toBe(false);
    expect(player.previous()).toBe(false);
    expect(player.trigger("s1")).toBe(false);
    player.restart();
    expect(player.state.status).toBe("ended");
    expect(player.state.completed).toBe(true);
  });

  test("timeline with empty tracks is treated as having nothing to play", () => {
    const timeline = makeTimeline([], [], 999);
    const scene = makeScene([makeShape("s1")], timeline);
    const player = new AnimationPlayer(scene);
    expect(player.timeline).toBe(timeline);
    expect(player.state).toEqual({
      status: "ended",
      timeMs: 0,
      durationMs: 0,
      stepIndex: -1,
      canAdvance: false,
      completed: true,
    });
    expect(player.sample()).toEqual(scene);
    player.play();
    expect(player.state.status).toBe("ended");
  });

  test("instant tracks with no steps and duration 0 are ended but sample at 0 applies them", () => {
    const timeline = makeTimeline(
      [trk("s1", { kind: "appear", startMs: 0, durationMs: 0 })],
      [],
      0,
    );
    const scene = makeScene([makeShape("s1", { opacity: 0 })], timeline);
    const player = new AnimationPlayer(scene);
    expect(player.state.status).toBe("ended");
    expect(player.state.durationMs).toBe(0);
    expect(player.state.stepIndex).toBe(-1);
    expect(player.state.canAdvance).toBe(false);
    expect(player.state.completed).toBe(true);
    // Ended sampler evaluates all tracks at t=0, so the instant appear applies.
    expect(shapeOf(player.sample(), "s1").opacity).toBe(1);
    expect(shapeOf(scene, "s1").opacity).toBe(0);
    player.play();
    expect(player.state.status).toBe("ended");
  });

  test("zero-duration click steps step through waiting -> ended at t=0", () => {
    const tracks = [
      trk("s1", {
        kind: "appear",
        trigger: "click",
        stepIndex: 0,
        startMs: 0,
        durationMs: 0,
      }),
      trk("s2", {
        kind: "appear",
        trigger: "click",
        stepIndex: 1,
        startMs: 0,
        durationMs: 0,
      }),
    ];
    const steps: TimelineStep[] = [
      {
        index: 0,
        trigger: "click",
        startMs: 0,
        durationMs: 0,
        trackIds: [tracks[0]!.id],
      },
      {
        index: 1,
        trigger: "click",
        startMs: 0,
        durationMs: 0,
        trackIds: [tracks[1]!.id],
      },
    ];
    const timeline = makeTimeline(tracks, steps, 0);
    const scene = makeScene(
      [makeShape("s1", { opacity: 0 }), makeShape("s2", { opacity: 0 })],
      timeline,
    );
    const player = new AnimationPlayer(scene);
    expect(player.state).toEqual({
      status: "paused",
      timeMs: 0,
      durationMs: 0,
      stepIndex: -1,
      canAdvance: true,
      completed: false,
    });
    // Before playback no step tracks apply.
    expect(shapeOf(player.sample(), "s1").opacity).toBe(0);
    expect(shapeOf(player.sample(), "s2").opacity).toBe(0);

    player.play();
    expect(player.state.status).toBe("waiting");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.stepKind).toBe("click");
    expect(player.state.canAdvance).toBe(true);
    expect(player.state.completed).toBe(false);
    expect(shapeOf(player.sample(), "s1").opacity).toBe(1);
    expect(shapeOf(player.sample(), "s2").opacity).toBe(0);

    player.tick(100);
    expect(player.state.status).toBe("waiting");
    expect(player.next()).toBe(true);
    expect(player.state.status).toBe("ended");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.stepKind).toBe("click");
    expect(player.state.completed).toBe(true);
    expect(player.state.canAdvance).toBe(false);
    expect(shapeOf(player.sample(), "s1").opacity).toBe(1);
    expect(shapeOf(player.sample(), "s2").opacity).toBe(1);
    expect(player.next()).toBe(false);
  });

  test("tracks without steps play continuously and derive duration from tracks", () => {
    const timeline = makeTimeline(
      [trk("s1", { kind: "fade", startMs: 0, durationMs: 500 })],
      [],
      0,
    );
    const scene = makeScene([makeShape("s1")], timeline);
    const player = new AnimationPlayer(scene);
    expect(player.state).toEqual({
      status: "paused",
      timeMs: 0,
      durationMs: 500,
      stepIndex: -1,
      canAdvance: false,
      completed: false,
    });
    expect(player.next()).toBe(false);
    expect(player.trigger("s1")).toBe(false);
    player.play();
    expect(player.state.status).toBe("playing");
    expect(player.state.stepIndex).toBe(-1);
    player.tick(250);
    expect(player.state.timeMs).toBe(250);
    expect(shapeOf(player.sample(), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(player.sample()).toEqual(sampleSlideAt(scene, 250));
    player.tick(250);
    expect(player.state.status).toBe("ended");
    expect(player.state.timeMs).toBe(500);
    expect(player.state.completed).toBe(true);
    expect(player.state.canAdvance).toBe(false);
    expect(shapeOf(player.sample(), "s1").opacity).toBeCloseTo(1, 10);
  });
});

// ---------------------------------------------------------------------------
// Default stopAtSteps playback
// ---------------------------------------------------------------------------

describe("stopAtSteps playback (auto -> click -> click)", () => {
  test("plays steps as chunks, waits at click boundaries and ends", () => {
    const { scene, timeline } = mainScene();
    const snapshot = JSON.stringify(scene);
    const player = new AnimationPlayer(scene);
    expect(player.timeline).toBe(timeline);

    // Initial paused state is before the first step (base scene).
    expect(player.state).toEqual({
      status: "paused",
      timeMs: 0,
      durationMs: 1400,
      stepIndex: -1,
      canAdvance: true,
      completed: false,
    });
    const initialSample = player.sample();
    expect(initialSample).toEqual(scene);
    expect(initialSample).not.toBe(scene);
    expect(shapeOf(initialSample, "s1").opacity).toBe(1);

    player.play();
    expect(player.state).toEqual({
      status: "playing",
      timeMs: 0,
      durationMs: 1400,
      stepIndex: 0,
      stepKind: "auto",
      canAdvance: true,
      completed: false,
    });

    // tick before boundary works and sample matches sampleSlideAt at timeMs.
    player.tick(200);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(200);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.stepKind).toBe("auto");
    const mid = player.sample();
    expect(shapeOf(mid, "s1").opacity).toBeCloseTo(0.5, 10);
    expect(shapeOf(mid, "s2").opacity).toBe(1);
    expect(mid).toEqual(sampleSlideAt(scene, 200, { maxStep: -1 }));
    expect(mid).toEqual(sampleSlideAt(scene, 200));

    // Auto step chains into click step 0 without waiting.
    player.tick(199);
    expect(player.state.timeMs).toBe(399);
    expect(player.state.status).toBe("playing");
    expect(player.state.stepIndex).toBe(0);
    player.tick(1);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(400);
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.stepKind).toBe("click");
    const clickStart = player.sample();
    expect(shapeOf(clickStart, "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(clickStart, "s2").opacity).toBe(0);
    expect(shapeOf(clickStart, "s3").opacity).toBe(1);
    expect(clickStart).toEqual(sampleSlideAt(scene, 400, { maxStep: 0 }));

    // Play through click step 0 to its end -> waiting.
    player.tick(499);
    expect(player.state.timeMs).toBe(899);
    expect(player.state.status).toBe("playing");
    player.tick(1);
    expect(player.state).toEqual({
      status: "waiting",
      timeMs: 900,
      durationMs: 1400,
      stepIndex: 1,
      stepKind: "click",
      canAdvance: true,
      completed: false,
    });
    // Waiting at the boundary must not preview the future click step's fade
    // (at t=900 without maxStep, s3 would be at progress 0 / opacity 0).
    const waitSample = player.sample();
    expect(shapeOf(waitSample, "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(waitSample, "s2").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(waitSample, "s3").opacity).toBe(1);
    expect(waitSample).toEqual(sampleSlideAt(scene, 900, { maxStep: 0 }));
    expect(shapeOf(sampleSlideAt(scene, 900), "s3").opacity).toBe(0);

    // tick is ignored while waiting.
    player.tick(100);
    expect(player.state.timeMs).toBe(900);
    expect(player.state.status).toBe("waiting");

    // next() advances and plays the final step.
    expect(player.next()).toBe(true);
    expect(player.state).toEqual({
      status: "playing",
      timeMs: 900,
      durationMs: 1400,
      stepIndex: 2,
      stepKind: "click",
      canAdvance: false,
      completed: false,
    });
    const finalStepStart = player.sample();
    expect(shapeOf(finalStepStart, "s3").opacity).toBe(0);
    expect(finalStepStart).toEqual(sampleSlideAt(scene, 900, { maxStep: 1 }));

    player.tick(250);
    expect(player.state.timeMs).toBe(1150);
    expect(player.state.status).toBe("playing");
    const late = player.sample();
    expect(shapeOf(late, "s3").opacity).toBeCloseTo(0.5, 10);
    expect(late).toEqual(sampleSlideAt(scene, 1150, { maxStep: 1 }));
    expect(late).toEqual(sampleSlideAt(scene, 1150));

    // No next step while playing the last step.
    expect(player.next()).toBe(false);
    expect(player.state.timeMs).toBe(1150);
    expect(player.state.status).toBe("playing");

    // Reaching the end of the last step -> ended.
    player.tick(250);
    expect(player.state).toEqual({
      status: "ended",
      timeMs: 1400,
      durationMs: 1400,
      stepIndex: 2,
      stepKind: "click",
      canAdvance: false,
      completed: true,
    });
    const finalSample = player.sample();
    expect(shapeOf(finalSample, "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(finalSample, "s2").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(finalSample, "s3").opacity).toBeCloseTo(1, 10);
    expect(finalSample).toEqual(sampleSlideAt(scene, 1400));

    // tick/next/trigger are inert at the end.
    player.tick(100);
    expect(player.state.timeMs).toBe(1400);
    expect(player.next()).toBe(false);
    expect(player.trigger("s3")).toBe(false);

    // play() from ended restarts from 0.
    player.play();
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.stepKind).toBe("auto");
    expect(player.state.completed).toBe(false);
    expect(player.state.canAdvance).toBe(true);
    expect(shapeOf(player.sample(), "s1").opacity).toBe(0);

    expect(JSON.stringify(scene)).toBe(snapshot);
  });

  test("pause, resume, toggle and state snapshots", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(200);
    player.pause();
    expect(player.state.status).toBe("paused");
    expect(player.state.timeMs).toBe(200);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.canAdvance).toBe(true);
    player.tick(500);
    expect(player.state.timeMs).toBe(200);

    player.play();
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(200);
    player.tick(50);
    expect(player.state.timeMs).toBe(250);

    player.toggle();
    expect(player.state.status).toBe("paused");
    player.toggle();
    expect(player.state.status).toBe("playing");
    player.tick(50);
    expect(player.state.timeMs).toBe(300);

    // Pausing while waiting or ended is a no-op; state is a fresh snapshot.
    player.pause();
    player.pause();
    expect(player.state.status).toBe("paused");
    const snapshot = player.state;
    snapshot.timeMs = 9999;
    snapshot.status = "ended";
    expect(player.state.timeMs).toBe(300);
    expect(player.state.status).toBe("paused");
  });

  test("large tick chains auto steps and stops at the first wait boundary", () => {
    const tracks = [
      trk("s1", { kind: "fade", stepIndex: -1, startMs: 0, durationMs: 300 }),
      trk("s2", { kind: "fade", stepIndex: 0, startMs: 300, durationMs: 300 }),
      trk("s3", { kind: "fade", stepIndex: 1, startMs: 600, durationMs: 400 }),
      trk("s4", { kind: "fade", stepIndex: 2, startMs: 1000, durationMs: 400 }),
    ];
    const steps: TimelineStep[] = [
      {
        index: -1,
        trigger: "auto",
        startMs: 0,
        durationMs: 300,
        trackIds: [tracks[0]!.id],
      },
      {
        index: 0,
        trigger: "auto",
        startMs: 300,
        durationMs: 300,
        trackIds: [tracks[1]!.id],
      },
      {
        index: 1,
        trigger: "click",
        startMs: 600,
        durationMs: 400,
        trackIds: [tracks[2]!.id],
      },
      {
        index: 2,
        trigger: "click",
        startMs: 1000,
        durationMs: 400,
        trackIds: [tracks[3]!.id],
      },
    ];
    const timeline = makeTimeline(tracks, steps, 1400);
    const scene = makeScene(
      [makeShape("s1"), makeShape("s2"), makeShape("s3"), makeShape("s4")],
      timeline,
    );
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(5000);
    expect(player.state).toEqual({
      status: "waiting",
      timeMs: 1000,
      durationMs: 1400,
      stepIndex: 2,
      stepKind: "click",
      canAdvance: true,
      completed: false,
    });
    const sampled = player.sample();
    expect(shapeOf(sampled, "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sampled, "s2").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(sampled, "s3").opacity).toBeCloseTo(1, 10);
    // Step 3 is excluded in the waiting state even though its fade starts at t=1000.
    expect(shapeOf(sampled, "s4").opacity).toBe(1);
    expect(sampled).toEqual(sampleSlideAt(scene, 1000, { maxStep: 1 }));

    // A huge tick that reaches the end of a final click step ends the timeline.
    const lastTracks = [
      trk("s1", { kind: "fade", stepIndex: -1, startMs: 0, durationMs: 200 }),
      trk("s2", { kind: "fade", stepIndex: 0, startMs: 200, durationMs: 300 }),
    ];
    const lastSteps: TimelineStep[] = [
      {
        index: -1,
        trigger: "auto",
        startMs: 0,
        durationMs: 200,
        trackIds: [lastTracks[0]!.id],
      },
      {
        index: 0,
        trigger: "click",
        startMs: 200,
        durationMs: 300,
        trackIds: [lastTracks[1]!.id],
      },
    ];
    const lastScene = makeScene(
      [makeShape("s1"), makeShape("s2")],
      makeTimeline(lastTracks, lastSteps, 500),
    );
    const lastPlayer = new AnimationPlayer(lastScene);
    lastPlayer.play();
    lastPlayer.tick(5000);
    expect(lastPlayer.state.status).toBe("ended");
    expect(lastPlayer.state.timeMs).toBe(500);
    expect(lastPlayer.state.stepIndex).toBe(1);
    expect(lastPlayer.state.completed).toBe(true);
  });

  test("a huge tick never crosses past the end of a click step", () => {
    const tracks = [
      trk("s1", {
        kind: "fade",
        trigger: "click",
        stepIndex: 0,
        startMs: 0,
        durationMs: 400,
      }),
      trk("s2", {
        kind: "fade",
        trigger: "click",
        stepIndex: 1,
        startMs: 400,
        durationMs: 400,
      }),
    ];
    const steps: TimelineStep[] = [
      {
        index: 0,
        trigger: "click",
        startMs: 0,
        durationMs: 400,
        trackIds: [tracks[0]!.id],
      },
      {
        index: 1,
        trigger: "click",
        startMs: 400,
        durationMs: 400,
        trackIds: [tracks[1]!.id],
      },
    ];
    const scene = makeScene(
      [makeShape("s1"), makeShape("s2")],
      makeTimeline(tracks, steps, 800),
    );
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(10000);
    expect(player.state.status).toBe("waiting");
    expect(player.state.timeMs).toBe(400);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.canAdvance).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Continuous autoplay mode
// ---------------------------------------------------------------------------

describe("stopAtSteps: false (autoplay / export)", () => {
  test("plays continuously across all steps and ends at durationMs", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene, { stopAtSteps: false });
    expect(player.state).toEqual({
      status: "paused",
      timeMs: 0,
      durationMs: 1400,
      stepIndex: -1,
      canAdvance: true,
      completed: false,
    });
    // Continuous sampling uses the full automatic schedule.
    expect(player.sample()).toEqual(sampleSlideAt(scene, 0));
    expect(shapeOf(player.sample(), "s1").opacity).toBe(0);

    player.play();
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.stepKind).toBe("auto");
    expect(player.state.canAdvance).toBe(true);

    player.tick(200);
    expect(player.state.timeMs).toBe(200);
    expect(player.state.stepIndex).toBe(0);
    expect(shapeOf(player.sample(), "s1").opacity).toBeCloseTo(0.5, 10);
    expect(player.sample()).toEqual(sampleSlideAt(scene, 200));

    // Crosses auto -> click0 -> click1 boundaries without waiting.
    player.tick(500);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(700);
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.stepKind).toBe("click");
    expect(shapeOf(player.sample(), "s2").opacity).toBeCloseTo(0.6, 10);
    expect(player.sample()).toEqual(sampleSlideAt(scene, 700));

    player.tick(200);
    expect(player.state.timeMs).toBe(900);
    expect(player.state.status).toBe("playing");
    expect(player.state.stepIndex).toBe(2);
    expect(player.state.stepKind).toBe("click");
    expect(player.state.canAdvance).toBe(false);
    expect(shapeOf(player.sample(), "s3").opacity).toBe(0);
    expect(player.sample()).toEqual(sampleSlideAt(scene, 900));

    player.tick(500);
    expect(player.state).toEqual({
      status: "ended",
      timeMs: 1400,
      durationMs: 1400,
      stepIndex: 2,
      stepKind: "click",
      canAdvance: false,
      completed: true,
    });
    expect(player.sample()).toEqual(sampleSlideAt(scene, 1400));
    expect(shapeOf(player.sample(), "s3").opacity).toBeCloseTo(1, 10);

    player.play();
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(0);
  });

  test("loop wraps continuously using elapsed time modulo duration", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene, {
      stopAtSteps: false,
      loop: true,
    });
    player.play();
    player.tick(1300);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(1300);
    expect(player.state.stepIndex).toBe(2);
    expect(player.state.completed).toBe(false);

    player.tick(300);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(200);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.completed).toBe(false);
    expect(shapeOf(player.sample(), "s1").opacity).toBeCloseTo(0.5, 10);

    // Landing exactly on the duration wraps to 0.
    player.tick(1200);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.completed).toBe(false);

    player.tick(5000);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(800);
    expect(player.state.stepIndex).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Loop in step mode
// ---------------------------------------------------------------------------

describe("loop with stopAtSteps", () => {
  test("loops auto -> final click without ending", () => {
    const tracks = [
      trk("s1", { kind: "fade", stepIndex: -1, startMs: 0, durationMs: 500 }),
      trk("s2", { kind: "fade", stepIndex: 0, startMs: 500, durationMs: 500 }),
    ];
    const steps: TimelineStep[] = [
      {
        index: -1,
        trigger: "auto",
        startMs: 0,
        durationMs: 500,
        trackIds: [tracks[0]!.id],
      },
      {
        index: 0,
        trigger: "click",
        startMs: 500,
        durationMs: 500,
        trackIds: [tracks[1]!.id],
      },
    ];
    const scene = makeScene(
      [makeShape("s1"), makeShape("s2")],
      makeTimeline(tracks, steps, 1000),
    );
    const player = new AnimationPlayer(scene, { loop: true });
    player.play();
    player.tick(600);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(600);
    expect(player.state.stepIndex).toBe(1);

    // Completing the last step wraps to time 0 and starts the auto step again.
    player.tick(400);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.stepKind).toBe("auto");
    expect(player.state.completed).toBe(false);

    player.tick(500);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(500);
    expect(player.state.stepIndex).toBe(1);
  });

  test("a loop still stops at click wait boundaries on each pass", () => {
    const tracks = [
      trk("s1", {
        kind: "fade",
        trigger: "click",
        stepIndex: 0,
        startMs: 0,
        durationMs: 400,
      }),
      trk("s2", {
        kind: "fade",
        trigger: "click",
        stepIndex: 1,
        startMs: 400,
        durationMs: 400,
      }),
    ];
    const steps: TimelineStep[] = [
      {
        index: 0,
        trigger: "click",
        startMs: 0,
        durationMs: 400,
        trackIds: [tracks[0]!.id],
      },
      {
        index: 1,
        trigger: "click",
        startMs: 400,
        durationMs: 400,
        trackIds: [tracks[1]!.id],
      },
    ];
    const scene = makeScene(
      [makeShape("s1"), makeShape("s2")],
      makeTimeline(tracks, steps, 800),
    );
    const player = new AnimationPlayer(scene, { loop: true });
    player.play();
    player.tick(1000);
    expect(player.state.status).toBe("waiting");
    expect(player.state.timeMs).toBe(400);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.canAdvance).toBe(true);
    expect(player.next()).toBe(true);
    expect(player.state.status).toBe("playing");
    expect(player.state.stepIndex).toBe(1);
    player.tick(400);
    // Wrapped to 0 and playing click0 again (not ended, not looped past its end).
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.completed).toBe(false);
    player.tick(400);
    expect(player.state.status).toBe("waiting");
    expect(player.state.timeMs).toBe(400);
    expect(player.state.stepIndex).toBe(0);
  });

  test("loop with a single click step wraps and keeps playing", () => {
    const tracks = [
      trk("s1", {
        kind: "fade",
        trigger: "click",
        stepIndex: 0,
        startMs: 0,
        durationMs: 200,
      }),
    ];
    const steps: TimelineStep[] = [
      {
        index: 0,
        trigger: "click",
        startMs: 0,
        durationMs: 200,
        trackIds: [tracks[0]!.id],
      },
    ];
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline(tracks, steps, 200),
    );
    const player = new AnimationPlayer(scene, { loop: true });
    player.play();
    player.tick(250);
    // 250ms = one full 200ms cycle + 50ms into the next pass.
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(50);
    expect(player.state.stepIndex).toBe(0);
    expect(shapeOf(player.sample(), "s1").opacity).toBeCloseTo(0.25, 10);
  });
});

// ---------------------------------------------------------------------------
// Interactive steps
// ---------------------------------------------------------------------------

describe("interactive steps and triggers", () => {
  test("gates interactive steps before playing and matches triggerNodeId", () => {
    const { scene } = interactiveScene();
    const snapshot = JSON.stringify(scene);
    const player = new AnimationPlayer(scene);

    player.play();
    expect(player.state.status).toBe("playing");
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.stepKind).toBe("auto");
    player.tick(100);
    expect(player.state.timeMs).toBe(100);
    expect(shapeOf(player.sample(), "s1").opacity).toBeCloseTo(0.5, 10);

    // Reaching the interactive step waits BEFORE playing it.
    player.tick(100);
    expect(player.state).toEqual({
      status: "waiting",
      timeMs: 200,
      durationMs: 800,
      stepIndex: 1,
      stepKind: "interactive",
      triggerNodeId: "btnA",
      canAdvance: true,
      completed: false,
    });
    const waitingSample = player.sample();
    expect(shapeOf(waitingSample, "s1").opacity).toBeCloseTo(1, 10);
    // The pending interactive fade (starting at 200) is excluded.
    expect(shapeOf(waitingSample, "s2").opacity).toBe(1);
    expect(shapeOf(waitingSample, "s3").opacity).toBe(1);
    expect(waitingSample).toEqual(sampleSlideAt(scene, 200, { maxStep: -1 }));
    expect(shapeOf(sampleSlideAt(scene, 200, { maxStep: 0 }), "s2").opacity).toBe(0);

    // Wrong triggers do nothing.
    expect(player.trigger("btnB")).toBe(false);
    expect(player.trigger("missing")).toBe(false);
    expect(player.trigger("")).toBe(false);
    expect(player.state.status).toBe("waiting");
    expect(player.state.timeMs).toBe(200);
    expect(player.state.stepIndex).toBe(1);
    expect(player.trigger("btnA")).toBe(true);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(200);
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.stepKind).toBe("interactive");
    expect(player.state.triggerNodeId).toBeUndefined();
    expect(player.state.canAdvance).toBe(true);

    player.tick(150);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(350);
    expect(shapeOf(player.sample(), "s2").opacity).toBeCloseTo(0.5, 10);
    expect(player.sample()).toEqual(sampleSlideAt(scene, 350, { maxStep: 0 }));

    // Finishing the first interactive step gates the second one.
    player.tick(150);
    expect(player.state.status).toBe("waiting");
    expect(player.state.timeMs).toBe(500);
    expect(player.state.stepIndex).toBe(2);
    expect(player.state.stepKind).toBe("interactive");
    expect(player.state.triggerNodeId).toBe("btnB");
    expect(player.state.canAdvance).toBe(true);
    expect(player.state.completed).toBe(false);
    const secondWait = player.sample();
    expect(shapeOf(secondWait, "s2").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(secondWait, "s3").opacity).toBe(1);
    expect(secondWait).toEqual(sampleSlideAt(scene, 500, { maxStep: 0 }));

    // trigger() is only active while waiting.
    expect(player.trigger("btnB")).toBe(true);
    player.tick(100);
    expect(player.trigger("btnB")).toBe(false);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(600);

    // next() generically starts a pending interactive step too.
    expect(player.next()).toBe(false);
    expect(player.state.stepIndex).toBe(2);
    player.tick(100);
    expect(player.state.timeMs).toBe(700);
    player.tick(100);
    expect(player.state).toEqual({
      status: "ended",
      timeMs: 800,
      durationMs: 800,
      stepIndex: 2,
      stepKind: "interactive",
      canAdvance: false,
      completed: true,
    });
    const finalSample = player.sample();
    expect(shapeOf(finalSample, "s1").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(finalSample, "s2").opacity).toBeCloseTo(1, 10);
    expect(shapeOf(finalSample, "s3").opacity).toBeCloseTo(1, 10);
    expect(finalSample).toEqual(sampleSlideAt(scene, 800));
    expect(player.trigger("btnB")).toBe(false);
    expect(JSON.stringify(scene)).toBe(snapshot);
  });

  test("next() starts a pending interactive step", () => {
    const { scene } = interactiveScene();
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(200);
    expect(player.state.status).toBe("waiting");
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.triggerNodeId).toBe("btnA");

    expect(player.next()).toBe(true);
    expect(player.state.status).toBe("playing");
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.stepKind).toBe("interactive");
    expect(player.state.timeMs).toBe(200);

    player.tick(300);
    expect(player.state.status).toBe("waiting");
    expect(player.state.stepIndex).toBe(2);
    expect(player.state.triggerNodeId).toBe("btnB");
    expect(player.next()).toBe(true);
    expect(player.state.status).toBe("playing");
    expect(player.state.stepIndex).toBe(2);
    player.tick(300);
    expect(player.state.status).toBe("ended");
    expect(player.state.timeMs).toBe(800);
  });

  test("an interactive first step waits for its trigger at t=0", () => {
    const tracks = [
      trk("s1", {
        kind: "fade",
        trigger: "interactive",
        stepIndex: 0,
        startMs: 0,
        durationMs: 300,
      }),
    ];
    const steps: TimelineStep[] = [
      {
        index: 0,
        trigger: "interactive",
        triggerNodeId: "btn",
        startMs: 0,
        durationMs: 300,
        trackIds: [tracks[0]!.id],
      },
    ];
    const scene = makeScene(
      [makeShape("s1")],
      makeTimeline(tracks, steps, 300),
    );
    const player = new AnimationPlayer(scene);
    expect(player.state.status).toBe("paused");
    expect(player.state.stepIndex).toBe(-1);
    expect(player.state.canAdvance).toBe(true);

    player.play();
    expect(player.state).toEqual({
      status: "waiting",
      timeMs: 0,
      durationMs: 300,
      stepIndex: 0,
      stepKind: "interactive",
      triggerNodeId: "btn",
      canAdvance: true,
      completed: false,
    });
    // Pending first step is excluded: the shape stays at its base opacity.
    expect(shapeOf(player.sample(), "s1").opacity).toBe(1);
    expect(player.sample()).toEqual(sampleSlideAt(scene, 0, { maxStep: -1 }));
    expect(player.trigger("nope")).toBe(false);
    expect(player.trigger("btn")).toBe(true);
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(0);
    expect(shapeOf(player.sample(), "s1").opacity).toBe(0);
    player.tick(150);
    expect(shapeOf(player.sample(), "s1").opacity).toBeCloseTo(0.5, 10);
    player.tick(150);
    expect(player.state.status).toBe("ended");
    expect(player.state.timeMs).toBe(300);
    expect(shapeOf(player.sample(), "s1").opacity).toBeCloseTo(1, 10);
  });

  test("trigger matches the next click step's triggerNodeId while waiting", () => {
    const tracks = [
      trk("s1", {
        kind: "fade",
        trigger: "click",
        stepIndex: 0,
        startMs: 0,
        durationMs: 300,
      }),
      trk("s2", {
        kind: "fade",
        trigger: "click",
        stepIndex: 1,
        startMs: 300,
        durationMs: 300,
      }),
    ];
    const steps: TimelineStep[] = [
      {
        index: 0,
        trigger: "click",
        triggerNodeId: "btn1",
        startMs: 0,
        durationMs: 300,
        trackIds: [tracks[0]!.id],
      },
      {
        index: 1,
        trigger: "click",
        triggerNodeId: "btn2",
        startMs: 300,
        durationMs: 300,
        trackIds: [tracks[1]!.id],
      },
    ];
    const scene = makeScene(
      [makeShape("s1"), makeShape("s2")],
      makeTimeline(tracks, steps, 600),
    );
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(300);
    expect(player.state.status).toBe("waiting");
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.triggerNodeId).toBe("btn2");
    expect(player.trigger("btn1")).toBe(false);
    expect(player.trigger("btn2")).toBe(true);
    expect(player.state.status).toBe("playing");
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.timeMs).toBe(300);
    player.tick(300);
    expect(player.state.status).toBe("ended");
    expect(player.state.timeMs).toBe(600);
  });
});

// ---------------------------------------------------------------------------
// seek / restart / previous / invalid inputs
// ---------------------------------------------------------------------------

describe("seek, restart, previous and invalid inputs", () => {
  test("seek clamps, derives steps, pauses, and resumes correctly", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(100);
    const before = player.state;
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      player.seek(bad);
      expect(player.state).toEqual(before);
    }

    player.seek(-100);
    expect(player.state).toEqual({
      status: "paused",
      timeMs: 0,
      durationMs: 1400,
      stepIndex: 0,
      stepKind: "auto",
      canAdvance: true,
      completed: false,
    });
    expect(shapeOf(player.sample(), "s1").opacity).toBe(0);

    player.seek(700);
    expect(player.state).toEqual({
      status: "paused",
      timeMs: 700,
      durationMs: 1400,
      stepIndex: 1,
      stepKind: "click",
      canAdvance: true,
      completed: false,
    });
    const sampled = player.sample();
    expect(shapeOf(sampled, "s2").opacity).toBeCloseTo(0.6, 10);
    expect(sampled).toEqual(sampleSlideAt(scene, 700, { maxStep: 0 }));

    // Playing from a seeked position resumes within the step and still waits.
    player.play();
    expect(player.state.status).toBe("playing");
    expect(player.state.timeMs).toBe(700);
    expect(player.state.stepIndex).toBe(1);
    player.tick(200);
    expect(player.state.status).toBe("waiting");
    expect(player.state.timeMs).toBe(900);
    expect(player.state.stepIndex).toBe(1);

    // Seeking to a step boundary selects the step starting there.
    player.seek(900);
    expect(player.state).toEqual({
      status: "paused",
      timeMs: 900,
      durationMs: 1400,
      stepIndex: 2,
      stepKind: "click",
      canAdvance: false,
      completed: false,
    });
    expect(shapeOf(player.sample(), "s3").opacity).toBe(0);
    player.play();
    player.tick(500);
    expect(player.state.status).toBe("ended");
    expect(player.state.timeMs).toBe(1400);

    // Seeking beyond the end clamps to duration and ends.
    player.seek(999999);
    expect(player.state).toEqual({
      status: "ended",
      timeMs: 1400,
      durationMs: 1400,
      stepIndex: 2,
      stepKind: "click",
      canAdvance: false,
      completed: true,
    });
    expect(shapeOf(player.sample(), "s3").opacity).toBeCloseTo(1, 10);
    player.seek(1400);
    expect(player.state.status).toBe("ended");
    player.seek(1399);
    expect(player.state.status).toBe("paused");
    expect(player.state.timeMs).toBe(1399);
  });

  test("seek in continuous mode keeps step index derived from time", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene, { stopAtSteps: false });
    player.seek(500);
    expect(player.state.status).toBe("paused");
    expect(player.state.timeMs).toBe(500);
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.stepKind).toBe("click");
    expect(player.sample()).toEqual(sampleSlideAt(scene, 500));
    expect(shapeOf(player.sample(), "s2").opacity).toBeCloseTo(0.2, 10);

    player.seek(900);
    expect(player.state.stepIndex).toBe(2);
    expect(player.state.status).toBe("paused");
    expect(shapeOf(player.sample(), "s3").opacity).toBe(0);
    player.play();
    player.tick(500);
    expect(player.state.status).toBe("ended");
    player.seek(0);
    expect(player.state.status).toBe("paused");
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.completed).toBe(false);
  });

  test("restart rewinds to the initial paused state", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(1000);
    expect(player.state.status).toBe("waiting");
    player.restart();
    expect(player.state).toEqual({
      status: "paused",
      timeMs: 0,
      durationMs: 1400,
      stepIndex: -1,
      canAdvance: true,
      completed: false,
    });
    expect(player.sample()).toEqual(scene);

    // restart while playing also stops.
    player.play();
    player.tick(120);
    expect(player.state.status).toBe("playing");
    player.restart();
    expect(player.state.status).toBe("paused");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(-1);
    player.play();
    player.tick(50);
    expect(player.state.timeMs).toBe(50);
    expect(player.state.stepIndex).toBe(0);
  });

  test("previous steps back through click/auto boundaries and pauses", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(1000);
    expect(player.state.status).toBe("waiting");
    expect(player.state.timeMs).toBe(900);
    expect(player.state.stepIndex).toBe(1);

    // Inside click step 0 (ended at 900, started at 400) -> its start.
    expect(player.previous()).toBe(true);
    expect(player.state.status).toBe("paused");
    expect(player.state.timeMs).toBe(400);
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.stepKind).toBe("click");
    expect(player.state.canAdvance).toBe(true);
    expect(player.sample()).toEqual(sampleSlideAt(scene, 400, { maxStep: 0 }));

    // At the start of click step 0 -> start of the auto step.
    expect(player.previous()).toBe(true);
    expect(player.state.status).toBe("paused");
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(0);
    expect(player.state.stepKind).toBe("auto");

    // At the start of the first step -> false, state unchanged.
    const unchanged = player.state;
    expect(player.previous()).toBe(false);
    expect(player.state).toEqual(unchanged);

    // Offset elapsed within the current step: previous goes to that step's start.
    player.seek(200);
    expect(player.state.stepIndex).toBe(0);
    player.seek(750);
    expect(player.state.stepIndex).toBe(1);
    expect(player.previous()).toBe(true);
    expect(player.state.timeMs).toBe(400);
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.status).toBe("paused");

    // From ended, previous returns to the start of the last step.
    player.seek(1400);
    expect(player.state.status).toBe("ended");
    expect(player.previous()).toBe(true);
    expect(player.state.status).toBe("paused");
    expect(player.state.timeMs).toBe(900);
    expect(player.state.stepIndex).toBe(2);
    expect(player.state.completed).toBe(false);
  });

  test("previous works in continuous mode and without steps returns false", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene, { stopAtSteps: false });
    player.play();
    player.tick(1000);
    expect(player.state.stepIndex).toBe(2);
    expect(player.previous()).toBe(true);
    expect(player.state.status).toBe("paused");
    expect(player.state.timeMs).toBe(900);
    expect(player.state.stepIndex).toBe(2);
    expect(player.previous()).toBe(true);
    expect(player.state.timeMs).toBe(400);
    expect(player.state.stepIndex).toBe(1);
    expect(player.previous()).toBe(true);
    expect(player.state.timeMs).toBe(0);
    expect(player.state.stepIndex).toBe(0);
    expect(player.previous()).toBe(false);

    const noStepsScene = makeScene(
      [makeShape("s1")],
      makeTimeline(
        [trk("s1", { kind: "fade", startMs: 0, durationMs: 500 })],
        [],
        500,
      ),
    );
    const noSteps = new AnimationPlayer(noStepsScene);
    noSteps.play();
    noSteps.tick(200);
    noSteps.seek(100);
    expect(noSteps.previous()).toBe(false);
    expect(noSteps.state.timeMs).toBe(100);
  });

  test("invalid tick deltas are ignored while playing", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(100);
    expect(player.state.timeMs).toBe(100);
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -50,
      0,
    ]) {
      player.tick(bad);
      expect(player.state.status).toBe("playing");
      expect(player.state.timeMs).toBe(100);
      expect(player.state.stepIndex).toBe(0);
    }
    player.tick(25);
    expect(player.state.timeMs).toBe(125);

    // Invalid tick while paused/waiting/ended is also harmless.
    player.pause();
    player.tick(100);
    expect(player.state.timeMs).toBe(125);
  });

  test("skip via next() while playing jumps to the next step and plays", () => {
    const { scene } = mainScene();
    const player = new AnimationPlayer(scene);
    player.play();
    player.tick(100);
    expect(player.state.stepIndex).toBe(0);
    expect(player.next()).toBe(true);
    expect(player.state.status).toBe("playing");
    expect(player.state.stepIndex).toBe(1);
    expect(player.state.stepKind).toBe("click");
    expect(player.state.timeMs).toBe(400);
    player.tick(500);
    expect(player.state.status).toBe("waiting");
    expect(player.state.timeMs).toBe(900);
    expect(player.state.stepIndex).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Immutability and JSON safety
// ---------------------------------------------------------------------------

describe("immutability and JSON-safe sample", () => {
  test("operations never mutate the source scene/timeline and sample is JSON-safe", () => {
    const { scene, timeline } = mainScene();
    const sceneSnapshot = JSON.stringify(scene);
    const timelineSnapshot = JSON.stringify(timeline);
    const player = new AnimationPlayer(scene);

    const sampled = player.sample();
    expect(JSON.parse(JSON.stringify(sampled))).toEqual(sampled);
    expect(() => JSON.stringify(player.state)).not.toThrow();
    expect(JSON.parse(JSON.stringify(player.state))).toEqual(player.state);

    const firstNode = sampled.nodes[0] as SceneShapeNode;
    firstNode.opacity = 0.123;
    expect((scene.nodes[0] as SceneShapeNode).opacity).toBe(1);
    expect((player.sample().nodes[0] as SceneShapeNode).opacity).toBe(1);
    sampled.nodes.pop();
    expect(scene.nodes.length).toBe(3);
    expect(player.sample().nodes.length).toBe(3);

    player.play();
    player.tick(250);
    JSON.stringify(player.sample());
    player.tick(500);
    JSON.stringify(player.sample());
    player.pause();
    JSON.stringify(player.sample());
    player.seek(1000);
    JSON.stringify(player.sample());
    player.play();
    player.tick(500);
    JSON.stringify(player.sample());
    player.previous();
    player.seek(100);
    JSON.stringify(player.sample());
    player.restart();
    JSON.stringify(player.sample());

    player.play();
    player.tick(200);
    const mid = player.sample();
    expect(mid).toEqual(sampleSlideAt(scene, 200, { maxStep: -1 }));
    expect(JSON.parse(JSON.stringify(mid))).toEqual(mid);
    expect(mid.timeline).toEqual(timeline);
    expect(mid.timeline).not.toBe(timeline);

    expect(JSON.stringify(scene)).toBe(sceneSnapshot);
    expect(JSON.stringify(timeline)).toBe(timelineSnapshot);
  });

  test("maxRepeats option is forwarded to the sampler", () => {
    const timeline = makeTimeline(
      [
        trk("s1", {
          kind: "fade",
          repeatCount: "indefinite",
          startMs: 0,
          durationMs: 100,
        }),
      ],
      [],
      0,
    );
    const scene = makeScene([makeShape("s1")], timeline);
    const player = new AnimationPlayer(scene, { maxRepeats: 2 });
    expect(player.state.durationMs).toBe(200);
    player.play();
    player.tick(100);
    const sampled = player.sample();
    expect(sampled).toEqual(sampleSlideAt(scene, 100, { maxRepeats: 2 }));
    // At 100ms the second (and final, capped) iteration is starting.
    expect(shapeOf(sampled, "s1").opacity).toBeGreaterThanOrEqual(0);
    player.tick(100);
    expect(player.state.status).toBe("ended");
    expect(player.state.timeMs).toBe(200);
  });
});
