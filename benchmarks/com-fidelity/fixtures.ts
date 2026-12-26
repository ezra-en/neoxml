// Fixture + capture configuration for the COM fidelity calibration pass.
// All paths are relative to the repository/worktree root.
export interface FixtureConfig {
  id: string;
  label: string;
  deck: string;
  /** Static export + our render pixel size (matches scene px size at 96 dpi). */
  width: number;
  height: number;
  static: boolean;
  video: boolean;
  fps: number;
  /** Exact-timestamp frames requested from the COM capture (video mode). */
  timesSec?: number[];
  /** Static slide subset (undefined = all slides). Video always renders all. */
  slides?: number[];
  notes: string;
  /** Set when PowerPoint COM cannot capture this deck on this machine. */
  disabledReason?: string;
}

export const FIXTURES: Record<string, FixtureConfig> = {
  animation: {
    id: "animation",
    label: "Open XML SDK animation.pptx (2 slides, 4:3)",
    deck: "benchmarks/fixtures/vendored/openxml-sdk/animation.pptx",
    width: 960,
    height: 720,
    static: true,
    video: true,
    fps: 30,
    timesSec: [
      0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3, 3.25,
      3.5, 3.75, 4, 4.25, 4.5, 4.75, 5,
    ],
    notes:
      "Slide 2: checker transition (spd=slow, p14:dur=2799) + 2000ms motion path (accel/decel 50%) clickEffect.",
  },
  transitions: {
    id: "transitions",
    label: "neoxml transitions.pptx (5 slides, 16:9: morph/fade/push/wipe)",
    deck: "packages/neoxml/test/fixtures/transitions.pptx",
    width: 1280,
    height: 720,
    static: true,
    video: true,
    fps: 30,
    timesSec: [
      0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8,
      8.5, 9, 9.5, 10, 10.5, 11, 11.5, 12, 12.5, 13, 13.5, 14, 14.5,
    ],
    notes:
      "Slide 2: morph slow p14:dur=2000 byObject. Slide 3: fade med p14:dur=700. Slide 4: push dir=u spd=slow (no p14:dur). Slide 5: wipe spd=slow (no p14:dur, no dir).",
  },
  "o09-performance": {
    id: "o09-performance",
    label: "Open XML SDK o09-performance.pptx (11 slides, 4:3)",
    deck: "benchmarks/fixtures/vendored/openxml-sdk/o09-performance.pptx",
    width: 960,
    height: 720,
    static: true,
    video: false,
    fps: 30,
    notes:
      "Contains custGeom, OLE graphic frames and a WMF picture; static-only in this pass.",
  },
  "how-we-refactor": {
    id: "how-we-refactor",
    label: "Apache POI how-we-refactor.pptx (28 slides, 4:3)",
    deck: "benchmarks/fixtures/vendored/poi/how-we-refactor.pptx",
    width: 960,
    height: 720,
    static: false,
    video: false,
    fps: 30,
    notes: "Real 28-slide deck: text heavy, 69 pictures, fade transitions, animation timing.",
    disabledReason:
      "PowerPoint 16 build 20326 COM Presentations.Open fails with HRESULT 0x80CB4204 even for the original file (tried via export.ts AND a direct COM open); no COM reference can be captured on this machine.",
  },
};

import { resolve } from "node:path";
export const ROOT = resolve(import.meta.dir, "../..");
