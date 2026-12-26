// Memory-conscious reference-video analysis helpers: frame loading, slide
// hold/transition segmentation, and per-effect progress fitting against
// PowerPoint's own static slide exports (so renderer differences cancel out).
import { join } from "node:path";
import { decodePng, type DecodedPng } from "./metrics.ts";
import type { CaptureJson } from "./capture.ts";

export type Rgb = readonly [number, number, number];

export function loadStatics(outDir: string, cap: CaptureJson): Map<number, DecodedPng> {
  const map = new Map<number, DecodedPng>();
  for (const f of cap.staticFrames ?? []) map.set(f.slide, decodePng(join(outDir, f.file)));
  return map;
}

export function framePath(outDir: string, cap: CaptureJson, k: number): string {
  const v = cap.video;
  if (!v) throw new Error("capture has no video");
  const rel = v.frames[k];
  if (!rel) throw new Error(`frame ${k} out of range (0..${v.frames.length - 1})`);
  return join(outDir, rel);
}

export function loadFrame(outDir: string, cap: CaptureJson, k: number): DecodedPng {
  return decodePng(framePath(outDir, cap, k));
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function round(v: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** MAE over RGB on a strided sub-grid (step=1 -> every pixel). */
export function subMae(a: DecodedPng, b: DecodedPng, step = 4): number {
  const W = a.width;
  const H = a.height;
  let sum = 0;
  let n = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const i = (y * W + x) * 4;
      sum +=
        Math.abs(a.data[i]! - b.data[i]!) +
        Math.abs(a.data[i + 1]! - b.data[i + 1]!) +
        Math.abs(a.data[i + 2]! - b.data[i + 2]!);
      n++;
    }
  }
  return n > 0 ? sum / (n * 3) : 0;
}

export function nearestSlide(
  frame: DecodedPng,
  statics: Map<number, DecodedPng>,
  step = 4,
): { slide: number; mae: number; all: Record<string, number> } {
  let bestSlide = -1;
  let bestMae = Number.POSITIVE_INFINITY;
  const all: Record<string, number> = {};
  for (const [slide, img] of statics) {
    const m = subMae(frame, img, step);
    all[String(slide)] = round(m, 3);
    if (m < bestMae) {
      bestMae = m;
      bestSlide = slide;
    }
  }
  return { slide: bestSlide, mae: bestMae, all };
}

export interface HoldSegment {
  /** Nearest static slide by MAE (appearance; identical-looking slides may alias). */
  nearestSlide: number;
  startK: number;
  endK: number;
  tStart: number;
  tEnd: number;
  minMae: number;
  maxMae: number;
}

export interface MotionRun {
  /** First frame that differs from the previous (hold) frame. */
  startK: number;
  /** Last frame that still differs from the following (hold) frame. */
  endK: number;
  /** First changed frame time minus half a frame. */
  tStart: number;
  /** Last changed frame time plus half a frame. */
  tEnd: number;
  durationSec: number;
  frameCount: number;
}

export interface TransitionWindow {
  fromSlide: number;
  toSlide: number;
  startK: number;
  endK: number;
  tStart: number;
  tEnd: number;
  durationSec: number;
}

export interface ReferenceTimeline {
  fps: number;
  frameCount: number;
  durationMs: number;
  motionThresholdMae: number;
  /** Non-moving runs (frames identical to the previous frame). */
  holds: HoldSegment[];
  /** Runs of changing frames (consecutive runs joined across non-slide gaps such as the morph white hold). */
  motionRuns: MotionRun[];
  /** Per-frame compact track: nearest static slide, its MAE, and frame-to-frame delta. */
  frames: Array<{ k: number; t: number; nearestSlide: number; nearestMae: number; deltaMae: number }>;
}

/**
 * Segments a reference video using frame-to-frame differences. PowerPoint
 * CreateVideo output has exact duplicate frames while a slide is held, so a
 * near-zero delta means "not moving"; consecutive motion runs are merged when
 * the non-moving gap between them does not look like a real static slide
 * (e.g. the white hold inside the 2 s morph transition).
 */
export function segmentReference(
  outDir: string,
  cap: CaptureJson,
  statics: Map<number, DecodedPng>,
  motionThresholdMae = 0.1,
  step = 4,
): ReferenceTimeline {
  const v = cap.video;
  if (!v) throw new Error("capture has no video");
  const fps = v.fps;
  const n = v.frames.length;
  const frames: ReferenceTimeline["frames"] = [];
  let prev: DecodedPng | undefined;
  for (let k = 0; k < n; k++) {
    const frame = loadFrame(outDir, cap, k);
    const near = nearestSlide(frame, statics, step);
    const delta = prev ? subMae(frame, prev, step) : 0;
    frames.push({
      k,
      t: round(k / fps, 4),
      nearestSlide: near.slide,
      nearestMae: round(near.mae, 3),
      deltaMae: round(delta, 4),
    });
    prev = frame;
  }
  const isMoving = (k: number): boolean => k > 0 && frames[k]!.deltaMae > motionThresholdMae;

  // Raw runs of consecutive moving frames.
  const raw: Array<{ startK: number; endK: number }> = [];
  for (let k = 1; k < n; k++) {
    if (!isMoving(k)) continue;
    const last = raw[raw.length - 1];
    if (last && last.endK === k - 1) last.endK = k;
    else raw.push({ startK: k, endK: k });
  }
  // Merge runs across short gaps (<= 2 frames) or gaps that do not look like a
  // static slide hold (e.g. the white hold inside PowerPoint's morph).
  const holdStaticMae = 18;
  const merged: Array<{ startK: number; endK: number }> = [];
  for (const run of raw) {
    const last = merged[merged.length - 1];
    if (last) {
      const gs = last.endK + 1;
      const ge = run.startK - 1;
      let minGapMae = Number.POSITIVE_INFINITY;
      for (let k = gs; k <= ge; k++) minGapMae = Math.min(minGapMae, frames[k]!.nearestMae);
      const gapLen = ge - gs + 1;
      if (gapLen <= 2 || minGapMae > holdStaticMae) {
        last.endK = run.endK;
        continue;
      }
    }
    merged.push({ startK: run.startK, endK: run.endK });
  }
  // Drop H.264 noise blips: short, low-amplitude runs (observed <= 0.28 MAE,
  // 1-2 frames) while real transitions peak far higher / run far longer.
  const kept = merged.filter((run) => {
    const len = run.endK - run.startK + 1;
    let peak = 0;
    for (let k = run.startK; k <= run.endK; k++) peak = Math.max(peak, frames[k]!.deltaMae);
    return len >= 4 && peak >= 0.35;
  });
  const inRun = new Set<number>();
  for (const run of kept) for (let k = run.startK; k <= run.endK; k++) inRun.add(k);

  // Non-moving runs (frame-identical or noise-blip frames) become holds.
  const holds: HoldSegment[] = [];
  let k = 0;
  while (k < n) {
    if (inRun.has(k)) {
      k++;
      continue;
    }
    let j = k;
    while (j + 1 < n && !inRun.has(j + 1)) j++;
    // Frame 0 has delta 0; start holds at 0 if the run includes it.
    let minMae = Number.POSITIVE_INFINITY;
    let maxMae = 0;
    let nearest = -1;
    for (let f = k; f <= j; f++) {
      const fr = frames[f]!;
      minMae = Math.min(minMae, fr.nearestMae);
      maxMae = Math.max(maxMae, fr.nearestMae);
      if (nearest < 0) nearest = fr.nearestSlide;
    }
    holds.push({
      nearestSlide: nearest,
      startK: k,
      endK: j,
      tStart: round(k / fps, 4),
      tEnd: round((j + 1) / fps, 4),
      minMae: round(minMae, 3),
      maxMae: round(maxMae, 3),
    });
    k = j + 1;
  }
  const motionRuns: MotionRun[] = kept.map((r) => ({
    startK: r.startK,
    endK: r.endK,
    tStart: round((r.startK - 0.5) / fps, 4),
    tEnd: round((r.endK + 0.5) / fps, 4),
    durationSec: round((r.endK - r.startK + 1) / fps, 4),
    frameCount: r.endK - r.startK + 1,
  }));
  return {
    fps,
    frameCount: n,
    durationMs: v.durationMs,
    motionThresholdMae,
    holds,
    motionRuns,
    frames,
  };
}

/**
 * Assigns motion runs to deck slides in presentation order: the i-th
 * transition enters slide i+2 from slide i+1 (slides advance sequentially).
 */
export function assignTransitions(timeline: ReferenceTimeline, slideCount: number): TransitionWindow[] {
  return timeline.motionRuns.map((r, i) => ({
    fromSlide: Math.min(slideCount, i + 1),
    toSlide: Math.min(slideCount, i + 2),
    startK: r.startK,
    endK: r.endK,
    tStart: r.tStart,
    tEnd: r.tEnd,
    durationSec: r.durationSec,
  }));
}

// ---------------------------------------------------------------------------
// Progress fitting helpers (PowerPoint static images as the model)
// ---------------------------------------------------------------------------

export interface CurvePoint {
  k: number;
  t: number;
  p: number;
}

export interface LinearFit {
  /** samples used (p in [pMin, pMax]) */
  n: number;
  /** s = slope (progress per second). */
  slopePerSec: number;
  /** p = intercept + slope * t. */
  intercept: number;
  /** Seconds for p 0 -> 1 from the linear fit. */
  durationSec: number;
  /** Time where fitted p = 0 and p = 1. */
  tAt0: number;
  tAt1: number;
  /** RMS of p residuals (0..1 scale). */
  rms: number;
  /** Quadratic coefficient of p(t) = a t^2 + b t + c (curvature; 0 = linear). */
  quadCoef: number;
  /** Duration-normalised curvature: quadCoef * duration^2 (0 linear; ±0.25 = parabolic). */
  curvatureNormalized: number;
}

export function fitProgressCurve(
  samples: CurvePoint[],
  pMin = 0.02,
  pMax = 0.98,
): LinearFit | undefined {
  const pts = samples.filter((s) => s.p >= pMin && s.p <= pMax);
  if (pts.length < 3) return undefined;
  // Center time for conditioning.
  const t0 = pts[0]!.t;
  const xs = pts.map((s) => s.t - t0);
  const ys = pts.map((s) => s.p);
  const n = pts.length;
  // Linear least squares.
  const sx = xs.reduce((a, b) => a + b, 0);
  const sy = ys.reduce((a, b) => a + b, 0);
  const sxx = xs.reduce((a, b) => a + b * b, 0);
  const sxy = xs.reduce((a, b, i) => a + b * ys[i]!, 0);
  const denom = n * sxx - sx * sx;
  const slope = denom !== 0 ? (n * sxy - sx * sy) / denom : 0;
  const inter = (sy - slope * sx) / n;
  let sse = 0;
  for (let i = 0; i < n; i++) {
    const r = ys[i]! - (inter + slope * xs[i]!);
    sse += r * r;
  }
  const rms = Math.sqrt(sse / n);
  // Quadratic least squares via normal equations (3x3) with Gaussian elimination.
  let quad = 0;
  {
    const s0 = n;
    const s1 = sx;
    const s2 = xs.reduce((a, b) => a + b * b, 0);
    const s3 = xs.reduce((a, b) => a + b * b * b, 0);
    const s4 = xs.reduce((a, b) => a + b * b * b * b, 0);
    const t0v = sy;
    const t1v = xs.reduce((a, b, i) => a + b * ys[i]!, 0);
    const t2v = xs.reduce((a, b, i) => a + b * b * ys[i]!, 0);
    const A = [
      [s0, s1, s2, t0v],
      [s1, s2, s3, t1v],
      [s2, s3, s4, t2v],
    ];
    for (let col = 0; col < 3; col++) {
      let piv = col;
      for (let r = col + 1; r < 3; r++) if (Math.abs(A[r]![col]!) > Math.abs(A[piv]![col]!)) piv = r;
      [A[col], A[piv]] = [A[piv]!, A[col]!];
      const pv = A[col]![col]!;
      if (Math.abs(pv) < 1e-12) break;
      for (let j = col; j < 4; j++) A[col]![j] = A[col]![j]! / pv;
      for (let r = 0; r < 3; r++) {
        if (r === col) continue;
        const f = A[r]![col]!;
        for (let j = col; j < 4; j++) A[r]![j] = A[r]![j]! - f * A[col]![j]!;
      }
    }
    quad = A[2]![3]!;
  }
  const pAt0 = -(inter) / slope + t0;
  const pAt1 = (1 - inter) / slope + t0;
  const durationSec = slope > 0 ? 1 / slope : Number.POSITIVE_INFINITY;
  return {
    n,
    slopePerSec: slope,
    intercept: inter,
    durationSec,
    tAt0: pAt0,
    tAt1: pAt1,
    rms,
    quadCoef: quad,
    curvatureNormalized: Number.isFinite(durationSec) ? quad * durationSec * durationSec : 0,
  };
}

/** Least-squares crossfade progress: frame ≈ (1-p)*old + p*new (RGB, strided). */
export function fitFadeProgress(
  frame: DecodedPng,
  oldImg: DecodedPng,
  newImg: DecodedPng,
  step = 3,
): { p: number; residualMae: number } {
  const W = frame.width;
  const H = frame.height;
  let num = 0;
  let den = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const i = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const o = oldImg.data[i + c]!;
        const d = newImg.data[i + c]! - o;
        num += (frame.data[i + c]! - o) * d;
        den += d * d;
      }
    }
  }
  const p = den > 0 ? clamp01(num / den) : 0;
  return { p, residualMae: expectedBlendMae(frame, oldImg, newImg, p, step) };
}

export function expectedBlendMae(
  frame: DecodedPng,
  oldImg: DecodedPng,
  newImg: DecodedPng,
  p: number,
  step = 3,
): number {
  const W = frame.width;
  const H = frame.height;
  let sum = 0;
  let n = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const i = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const exp = oldImg.data[i + c]! * (1 - p) + newImg.data[i + c]! * p;
        sum += Math.abs(frame.data[i + c]! - exp);
      }
      n += 3;
    }
  }
  return n > 0 ? sum / n : 0;
}

/** Expected frame of a vertical push-up (new slide enters from bottom). */
function pushUpMae(
  frame: DecodedPng,
  oldImg: DecodedPng,
  newImg: DecodedPng,
  p: number,
  step = 4,
): number {
  const W = frame.width;
  const H = frame.height;
  const off = p * H; // old slide shifted up by off; new slide occupies [H - off, H)
  const boundary = H - off;
  let sum = 0;
  let n = 0;
  for (let y = 1; y < H - 1; y += step) {
    const fromOld = y < boundary;
    for (let x = 0; x < W; x += step) {
      const i = (y * W + x) * 4;
      const src = fromOld ? oldImg : newImg;
      const ey = fromOld ? y + off : y - boundary;
      // Bilinear sample in y for sub-pixel offsets.
      const y0 = Math.floor(ey);
      const fy = ey - y0;
      const ya = Math.min(H - 1, Math.max(0, y0));
      const yb = Math.min(H - 1, Math.max(0, y0 + 1));
      const ia = (ya * W + x) * 4;
      const ib = (yb * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const exp = src.data[ia + c]! * (1 - fy) + src.data[ib + c]! * fy;
        sum += Math.abs(frame.data[i + c]! - exp);
      }
      n += 3;
    }
  }
  return n > 0 ? sum / n : 0;
}

/** Fits push-up progress p in 0..1 by coarse-to-fine MAE minimization. */
export function fitPushUpProgress(
  frame: DecodedPng,
  oldImg: DecodedPng,
  newImg: DecodedPng,
  coarse = 0.01,
  fine = 0.002,
): { p: number; residualMae: number } {
  let bestP = 0;
  let bestMae = Number.POSITIVE_INFINITY;
  for (let p = 0; p <= 1.0001; p += coarse) {
    const m = pushUpMae(frame, oldImg, newImg, Math.min(1, p), 6);
    if (m < bestMae) {
      bestMae = m;
      bestP = Math.min(1, p);
    }
  }
  const lo = Math.max(0, bestP - coarse);
  const hi = Math.min(1, bestP + coarse);
  for (let p = lo; p <= hi + 1e-9; p += fine) {
    const m = pushUpMae(frame, oldImg, newImg, Math.min(1, p), 4);
    if (m < bestMae) {
      bestMae = m;
      bestP = Math.min(1, p);
    }
  }
  return { p: bestP, residualMae: bestMae };
}

/**
 * Per-column blend-alpha profile α(x) for a horizontal wipe:
 * frame(x,y) ≈ (1-α)*old(x,y) + α*new(x,y), solved by least squares over rows.
 */
export function wipeAlphaProfile(
  frame: DecodedPng,
  oldImg: DecodedPng,
  newImg: DecodedPng,
  stepY = 3,
): number[] {
  const W = frame.width;
  const H = frame.height;
  const alpha = new Array<number>(W).fill(0);
  for (let x = 0; x < W; x++) {
    let num = 0;
    let den = 0;
    for (let y = 0; y < H; y += stepY) {
      const i = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const o = oldImg.data[i + c]!;
        const d = newImg.data[i + c]! - o;
        num += (frame.data[i + c]! - o) * d;
        den += d * d;
      }
    }
    alpha[x] = den >= 300 ? clamp01(num / den) : 0; // low-contrast columns stay 0
  }
  return alpha;
}

export interface WipeProfileSummary {
  /** First x where smoothed alpha >= 0.1 (soft edge start), -1 if not present. */
  x10: number;
  /** x where smoothed alpha crosses 0.5, -1 if not present. */
  x50: number;
  /** First x where smoothed alpha >= 0.9 (nearly fully revealed), -1 if not present. */
  x90: number;
  /** feather90_10 = x90 - x10 when both edges are on-screen. */
  featherPx: number;
  /** 50% point progress when revealing from the right (p = 1 - x50/W). */
  pMid: number;
}

/**
 * Robust wipe profile summary: median filter (removes checker grid-line
 * spikes) then box blur, then 10/50/90% crossings. alpha is expected to be
 * normalised against reference full-frame colors so plateaus sit at 0 and 1.
 */
export function summarizeWipeProfile(alpha: number[]): WipeProfileSummary {
  const W = alpha.length;
  const med = new Array<number>(W);
  const half = 10;
  for (let i = 0; i < W; i++) {
    const arr: number[] = [];
    for (let d = -half; d <= half; d++) arr.push(alpha[Math.min(W - 1, Math.max(0, i + d))]!);
    arr.sort((a, b) => a - b);
    med[i] = arr[half]!;
  }
  const sm = new Array<number>(W);
  for (let i = 0; i < W; i++) {
    let s = 0;
    let n = 0;
    for (let d = -half; d <= half; d++) {
      const j = i + d;
      if (j < 0 || j >= W) continue;
      s += med[j]!;
      n++;
    }
    sm[i] = s / n;
  }
  let x10 = -1;
  let x50 = -1;
  let x90 = -1;
  for (let x = 0; x < W; x++) {
    if (x10 < 0 && sm[x]! >= 0.1) x10 = x;
    if (x50 < 0 && sm[x]! >= 0.5) x50 = x;
    if (x90 < 0 && sm[x]! >= 0.9) x90 = x;
  }
  const featherPx = x10 >= 0 && x90 >= 0 ? x90 - x10 : -1;
  return { x10, x50, x90, featherPx, pMid: x50 >= 0 ? 1 - x50 / W : -1 };
}

/**
 * Residual MAE of a synthetic "soft linear-ramp wipe" model (revealing from
 * the right): alpha(x) = clamp((x - x0) / feather), frame = old*(1-a) + new*a.
 */
export function softWipeMae(
  frame: DecodedPng,
  oldFull: DecodedPng,
  newFull: DecodedPng,
  x0: number,
  feather: number,
  step = 3,
): number {
  const W = frame.width;
  const H = frame.height;
  let sum = 0;
  let n = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      let a = (x - x0) / feather;
      a = a < 0 ? 0 : a > 1 ? 1 : a;
      const i = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const exp = oldFull.data[i + c]! * (1 - a) + newFull.data[i + c]! * a;
        sum += Math.abs(frame.data[i + c]! - exp);
      }
      n += 3;
    }
  }
  return n > 0 ? sum / n : 0;
}

/**
 * Morph alpha estimators for an inverse-checkerboard swap, using the video's
 * OWN full-state frames (oldFull = hold frame of old slide, newFull = hold
 * frame of new slide) so H.264 color shifts cancel out. aOut = mean opacity of
 * cells that are non-background in oldFull; aIn = mean opacity of cells that
 * are background in oldFull and non-background in newFull (white bg assumed).
 */
export function morphAlphas(
  frame: DecodedPng,
  oldFull: DecodedPng,
  newFull: DecodedPng,
  step = 3,
  tol = 24,
): { aOut: number; aIn: number; nOut: number; nIn: number } {
  const W = frame.width;
  const H = frame.height;
  const bg = 255;
  const isBg = (img: DecodedPng, i: number): boolean =>
    img.data[i]! >= bg - tol && img.data[i + 1]! >= bg - tol && img.data[i + 2]! >= bg - tol;
  const isFill = (img: DecodedPng, i: number): boolean => {
    // Saturated checker fill: clearly different from white, not just a grid line.
    const d = 255 - Math.min(img.data[i]!, img.data[i + 1]!, img.data[i + 2]!);
    return d >= 70 && !isBg(img, i);
  };
  let numOut = 0;
  let denOut = 0;
  let nOut = 0;
  let numIn = 0;
  let denIn = 0;
  let nIn = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const i = (y * W + x) * 4;
      if (isFill(oldFull, i)) {
        for (let c = 0; c < 3; c++) {
          const full = oldFull.data[i + c]!;
          const d = bg - full;
          if (Math.abs(d) < 30) continue;
          numOut += (bg - frame.data[i + c]!) * d;
          denOut += d * d;
        }
        nOut++;
      } else if (isBg(oldFull, i) && isFill(newFull, i)) {
        for (let c = 0; c < 3; c++) {
          const full = newFull.data[i + c]!;
          const d = bg - full;
          if (Math.abs(d) < 30) continue;
          numIn += (bg - frame.data[i + c]!) * d;
          denIn += d * d;
        }
        nIn++;
      }
    }
  }
  return {
    aOut: denOut > 0 ? clamp01(numOut / denOut) : 0,
    aIn: denIn > 0 ? clamp01(numIn / denIn) : 0,
    nOut,
    nIn,
  };
}

export function meanRgb(img: DecodedPng, step = 4): { r: number; g: number; b: number; a: number; luma: number } {
  const W = img.width;
  const H = img.height;
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  let n = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const i = (y * W + x) * 4;
      r += img.data[i]!;
      g += img.data[i + 1]!;
      b += img.data[i + 2]!;
      a += img.data[i + 3]!;
      n++;
    }
  }
  r /= n;
  g /= n;
  b /= n;
  a /= n;
  return { r, g, b, a, luma: 0.2126 * r + 0.7152 * g + 0.0722 * b };
}