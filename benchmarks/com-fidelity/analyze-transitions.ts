// Transition fidelity analysis for transitions.pptx:
//   - segments the PowerPoint COM reference video (30 fps grid) into holds and
//     motion runs using frame-to-frame differences
//   - fits per-frame progress against PowerPoint's own full-frame references to
//     measure observed durations, easing, direction and wipe softness
//   - renders our Canvas2D compositor / morph sampler at matched progress and
//     compares frames
//
// Usage: bun run analyze-transitions.ts [--fixture transitions] [--recapture]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES, ROOT, type FixtureConfig } from "./fixtures.ts";
import { captureFixture, fixtureOutDir } from "./lib/capture.ts";
import { openDeckSession, renderTransition, slideInfo } from "./lib/browser.ts";
import {
  compareRgba,
  decodePngDataUrl,
  flattenOver,
  opaqueCopy,
  type CompareMetrics,
} from "./lib/metrics.ts";
import {
  type CurvePoint,
  type LinearFit,
  type ReferenceTimeline,
  assignTransitions,
  fitFadeProgress,
  fitProgressCurve,
  fitPushUpProgress,
  loadFrame,
  loadStatics,
  meanRgb,
  morphAlphas,
  segmentReference,
  softWipeMae,
  summarizeWipeProfile,
  wipeAlphaProfile,
} from "./lib/video.ts";

interface OurFrameComparison {
  k: number;
  t: number;
  /** Reference frame's fitted progress (the target the renderer must show). */
  pFit: number;
  /** Raw timeline progress passed to the calibrated renderer to hit pFit. */
  pRawFit?: number;
  pTime: number;
  mismatchRatio: number;
  structuralRatio: number;
  mae: number;
  rmse: number;
  maeAtTimeProgress: number;
  mismatchAtTimeProgress: number;
  /** Fade only: RGB metrics after compositing our frame over white/black. */
  flattenWhite?: { mismatchRatio: number; mae: number };
  flattenBlack?: { mismatchRatio: number; mae: number };
  ourInfo?: Record<string, unknown>;
}

interface TransitionResult {
  fromSlide: number;
  toSlide: number;
  kind: string;
  declared: {
    kind: string;
    speed?: string;
    durationMs?: number;
    direction?: string;
    option?: string;
    raw?: Record<string, string>;
  } | null;
  observed: {
    windowStartK: number;
    windowEndK: number;
    windowStartSec: number;
    windowEndSec: number;
    windowDurationSec: number;
    [k: string]: unknown;
  };
  curve?: CurvePoint[];
  curveExtra?: Array<Record<string, number | null>>;
  ourComparisons: OurFrameComparison[];
  notes: string[];
}

function round(v: number, d = 4): number {
  const f = 10 ** d;
  return Math.round(v * f) / f;
}
function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
function smoothstep(u: number): number {
  const x = Math.max(0, Math.min(1, u));
  return x * x * (3 - 2 * x);
}
function toMetrics(m: CompareMetrics) {
  return { mismatchRatio: m.mismatchRatio, structuralRatio: m.structuralRatio, mae: m.mae, rmse: m.rmse };
}
function roundMetrics(m: { mismatchRatio: number; mae: number }): { mismatchRatio: number; mae: number } {
  return { mismatchRatio: round(m.mismatchRatio, 5), mae: round(m.mae, 3) };
}
// The calibrated renderer eases fade/push progress internally (smoothstep).
// To render our frame at the reference's fitted progress (pFit), pass the raw
// timeline progress whose eased value equals pFit; linear kinds pass through.
function rawProgressForEased(kind: string, eased: number): number {
  const y = Math.max(0, Math.min(1, eased));
  if (kind !== "fade" && kind !== "push") return y;
  return 0.5 - Math.sin(Math.asin(1 - 2 * y) / 3);
}

function pickNear(points: CurvePoint[], targets: number[]): Array<{ k: number; pFit: number; target: number }> {
  const out: Array<{ k: number; pFit: number; target: number }> = [];
  const used = new Set<number>();
  for (const target of targets) {
    let best: CurvePoint | undefined;
    let bestD = Number.POSITIVE_INFINITY;
    for (const pt of points) {
      if (pt.p <= 0 || pt.p >= 1) continue;
      const d = Math.abs(pt.p - target);
      if (d < bestD - 1e-9) {
        bestD = d;
        best = pt;
      }
    }
    if (best && !used.has(best.k)) {
      used.add(best.k);
      out.push({ k: best.k, target, pFit: best.p });
    }
  }
  return out;
}

function roundFit(fit: LinearFit | undefined) {
  if (!fit) return undefined;
  return {
    n: fit.n,
    slopePerSec: round(fit.slopePerSec, 5),
    intercept: round(fit.intercept, 5),
    durationSec: round(fit.durationSec, 4),
    tAt0: round(fit.tAt0, 4),
    tAt1: round(fit.tAt1, 4),
    rms: round(fit.rms, 5),
    quadCoef: round(fit.quadCoef, 5),
    curvatureNormalized: round(fit.curvatureNormalized, 4),
  };
}

export async function analyzeTransitionsFixture(
  cfg: FixtureConfig,
  opts: { recapture?: boolean },
): Promise<Record<string, unknown>> {
  const cap = await captureFixture(cfg, { reuse: !opts.recapture, log: false });
  if (!cap.video) throw new Error("transitions fixture requires a COM video capture");
  const outDir = fixtureOutDir(cfg.id);
  const statics = loadStatics(outDir, cap);
  const fps = cap.video.fps;
  console.log(`[transitions] segmenting ${cap.video.frameCount} grid frames (${cap.video.durationMs} ms @ ${fps} fps) ...`);
  const timeline: ReferenceTimeline = segmentReference(outDir, cap, statics, 0.1, 4);
  console.log("[transitions] non-moving runs (identical frames = holds):");
  for (const h of timeline.holds) {
    console.log(
      `  k=${h.startK}..${h.endK} t=${h.tStart.toFixed(3)}..${h.tEnd.toFixed(3)}s (${(h.tEnd - h.tStart).toFixed(3)}s) nearestStatic=${h.nearestSlide} mae=${h.minMae.toFixed(2)}..${h.maxMae.toFixed(2)}`,
    );
  }
  const windows = assignTransitions(timeline, statics.size);
  console.log("[transitions] motion runs assigned in deck order:");
  for (const w of windows) {
    console.log(
      `  slide ${w.fromSlide}->${w.toSlide}: k=${w.startK}..${w.endK} t~${w.tStart.toFixed(3)}..${w.tEnd.toFixed(3)}s (${w.durationSec.toFixed(3)}s)`,
    );
  }

  const session = await openDeckSession(cfg.deck);
  const slideInfos = new Map<number, any>();
  for (const slide of [...statics.keys()].sort((a, b) => a - b)) {
    slideInfos.set(slide, await slideInfo(session, slide));
  }

  const results: TransitionResult[] = [];
  try {
    for (const w of windows) {
      const fromImg = statics.get(w.fromSlide)!;
      const toImg = statics.get(w.toSlide)!;
      const info = slideInfos.get(w.toSlide);
      const desc = info?.descriptor ?? null;
      const kind = String(desc?.kind ?? "none");
      const declared = desc
        ? {
            kind: desc.kind,
            ...(desc.speed ? { speed: desc.speed } : {}),
            ...(desc.durationMs !== undefined ? { durationMs: desc.durationMs } : {}),
            ...(desc.direction ? { direction: desc.direction } : {}),
            ...(desc.option ? { option: desc.option } : {}),
            ...(desc.raw ? { raw: desc.raw } : {}),
          }
        : null;
      console.log(`\n[transitions] === slide ${w.fromSlide}->${w.toSlide}: declared ${kind} ${JSON.stringify(declared)} ===`);

      const kFrom = Math.max(0, w.startK - 2);
      const kTo = Math.min(timeline.frameCount - 1, w.endK + 2);
      const result: TransitionResult = {
        fromSlide: w.fromSlide,
        toSlide: w.toSlide,
        kind,
        declared,
        observed: {
          windowStartK: w.startK,
          windowEndK: w.endK,
          windowStartSec: w.tStart,
          windowEndSec: w.tEnd,
          windowDurationSec: w.durationSec,
        },
        ourComparisons: [],
        notes: [],
      };

      if (kind === "morph") {
        // Reference full-state frames from adjacent holds (self-calibrated colors).
        const oldFull = loadFrame(outDir, cap, Math.max(0, w.startK - 2));
        const newFull = loadFrame(outDir, cap, Math.min(timeline.frameCount - 1, w.endK + 2));
        const curveExtra: Array<Record<string, number | null>> = [];
        for (let k = kFrom; k <= kTo; k++) {
          const frame = loadFrame(outDir, cap, k);
          const a = morphAlphas(frame, oldFull, newFull, 3);
          curveExtra.push({ k, t: round(k / fps, 4), aOut: round(a.aOut, 4), aIn: round(a.aIn, 4) });
        }
        result.curveExtra = curveExtra;
        const fadeOutFrames = curveExtra.filter((c) => (c.aOut as number) > 0.02 && (c.aOut as number) < 0.98 && (c.aIn as number) < 0.02);
        const whiteFrames = curveExtra.filter((c) => (c.aIn as number) <= 0.02 && (c.aOut as number) <= 0.1);
        const fadeInFrames = curveExtra.filter((c) => (c.aIn as number) > 0.02 && (c.aIn as number) < 0.99);
        const outPts = fadeOutFrames.map((c) => ({ k: c.k as number, t: c.t as number, p: 1 - (c.aOut as number) }));
        const inPts = fadeInFrames.map((c) => ({ k: c.k as number, t: c.t as number, p: c.aIn as number }));
        const outFit = fitProgressCurve(outPts, 0, 1);
        const inFit = fitProgressCurve(inPts, 0, 1);
        const fitSmoothstep = (pts: CurvePoint[], t0Guess: number, dLo: number, dHi: number) => {
          let best = { t0: t0Guess, dur: 1, rms: Number.POSITIVE_INFINITY };
          for (let t0 = t0Guess - 0.15; t0 <= t0Guess + 0.15; t0 += 0.005) {
            for (let d = dLo; d <= dHi; d += 0.005) {
              let sse = 0;
              for (const c of pts) sse += (c.p - smoothstep((c.t - t0) / d)) ** 2;
              const rms = Math.sqrt(sse / Math.max(1, pts.length));
              if (rms < best.rms) best = { t0: round(t0, 3), dur: round(d, 3), rms: round(rms, 5) };
            }
          }
          return best;
        };
        const outSmooth = outPts.length >= 3 ? fitSmoothstep(outPts, outPts[0]!.t, 0.25, 0.9) : undefined;
        // Fade-in: constrain the start to just before the first non-zero sample
        // (the unconstrained search drifts into the white-hold gap).
        let inSmooth: { t0: number; dur: number; rms: number } | undefined;
        if (inPts.length >= 3) {
          let best = { t0: inPts[0]!.t, dur: 1, rms: Number.POSITIVE_INFINITY };
          for (let t0 = inPts[0]!.t - 0.12; t0 <= inPts[0]!.t + 0.04; t0 += 0.01) {
            for (let d = 0.7; d <= 1.3; d += 0.01) {
              let sse = 0;
              for (const c of inPts) sse += (c.p - smoothstep((c.t - t0) / d)) ** 2;
              const rms = Math.sqrt(sse / Math.max(1, inPts.length));
              if (rms < best.rms) best = { t0: round(t0, 3), dur: round(d, 3), rms: round(rms, 5) };
            }
          }
          inSmooth = best;
        }
        const fadeOutStart = fadeOutFrames[0] ? { t: fadeOutFrames[0]!.t, aOut: fadeOutFrames[0]!.aOut } : null;
        const fadeOutEnd = fadeOutFrames[fadeOutFrames.length - 1] ? { t: fadeOutFrames[fadeOutFrames.length - 1]!.t, aOut: fadeOutFrames[fadeOutFrames.length - 1]!.aOut } : null;
        const whiteStart = whiteFrames[0]?.t ?? null;
        const whiteEnd = whiteFrames[whiteFrames.length - 1] ? round((whiteFrames[whiteFrames.length - 1]!.t as number) + 1 / fps, 4) : null;
        const fadeInStart = fadeInFrames[0] ? { t: fadeInFrames[0]!.t, aIn: fadeInFrames[0]!.aIn } : null;
        const fadeInEnd = fadeInFrames[fadeInFrames.length - 1] ? { t: round((fadeInFrames[fadeInFrames.length - 1]!.t as number) + 1 / fps, 4), aIn: fadeInFrames[fadeInFrames.length - 1]!.aIn } : null;
        result.observed.fadeOut = { firstActive: fadeOutStart, lastActive: fadeOutEnd, linearFit: roundFit(outFit), smoothstepFit: outSmooth };
        result.observed.whiteHold = { startSec: whiteStart, endSec: whiteEnd };
        result.observed.fadeIn = { firstActive: fadeInStart, lastActive: fadeInEnd, linearFit: roundFit(inFit), smoothstepFit: inSmooth };
        const t0 = outSmooth ? outSmooth.t0 : outFit ? outFit.tAt0 : w.tStart;
        const fadeInEndT = inPts.length ? inPts[inPts.length - 1]!.t + 1 / fps : w.tEnd;
        const t1 = round(fadeInEndT, 4);
        const dur = Math.max(0.001, t1 - t0);
        result.observed.effectiveStartSec = round(t0, 4);
        result.observed.effectiveEndSec = round(t1, 4);
        result.observed.effectiveDurationMs = Math.round(dur * 1000);
        result.notes.push(
          "PowerPoint morph fades unmatched old shapes out to the background, holds an all-background gap, then fades unmatched new shapes in (sequential). Our calibrated sampleMorphScene follows that sequential schedule (exit smoothstep 0-25%, hold, enter ease-out from 49-100%).",
        );
        // Our morph frames at timeline progress.
        for (const frac of [0.1, 0.25, 0.5, 0.75, 0.9]) {
          const k = Math.min(timeline.frameCount - 1, Math.max(0, Math.round((t0 + frac * dur) * fps)));
          const t = k / fps;
          const pTime = Math.max(0, Math.min(1, (t - t0) / dur));
          const ours = await renderTransition(session, { mode: "morph", from: w.fromSlide, to: w.toSlide, progress: pTime });
          const oursImg = decodePngDataUrl(ours.png);
          const ref = loadFrame(outDir, cap, k);
          const m = compareRgba(oursImg, ref, { threshold: 0.1, includeAA: false });
          result.ourComparisons.push({
            k, t: round(t, 4), pFit: round(pTime, 4), pTime: round(pTime, 4),
            ...toMetrics(m),
            maeAtTimeProgress: m.mae,
            mismatchAtTimeProgress: m.mismatchRatio,
            ourInfo: { matched: ours.matched, fromOnly: ours.fromOnly, toOnly: ours.toOnly, fallback: ours.fallback, warnings: ours.warnings },
          });
          console.log(`  ours morph p=${pTime.toFixed(3)} k=${k} t=${t.toFixed(3)}: mismatch=${(m.mismatchRatio * 100).toFixed(2)}% MAE=${m.mae.toFixed(2)} (matched=${ours.matched} fromOnly=${ours.fromOnly} toOnly=${ours.toOnly})`);
        }
        // Our own alpha curves from our rendered frames (full = our static renders).
        const ourAlphas: Array<Record<string, number>> = [];
        for (const p of [0.1, 0.25, 0.5, 0.75, 0.9]) {
          const ours = await renderTransition(session, { mode: "morph", from: w.fromSlide, to: w.toSlide, progress: p });
          const a = morphAlphas(decodePngDataUrl(ours.png), fromImg, toImg, 3);
          ourAlphas.push({ p, aOut: round(a.aOut, 4), aIn: round(a.aIn, 4) });
        }
        result.observed.ourMorphAlphas = ourAlphas;
        console.log("  PPT morph alphas (t:aOut/aIn):", curveExtra.filter((c, i) => i % 3 === 0).map((c) => `${c.t}:${c.aOut}/${c.aIn}`).join(" "));
        console.log("  ours morph alphas @p:", JSON.stringify(ourAlphas));
      } else if (kind === "fade" || kind === "push" || kind === "wipe") {
        const extras: Array<Record<string, number | null>> = [];
        const curve: CurvePoint[] = [];
        if (kind === "fade" || kind === "push") {
          for (let k = kFrom; k <= kTo; k++) {
            const frame = loadFrame(outDir, cap, k);
            const t = k / fps;
            if (kind === "fade") {
              const fit = fitFadeProgress(frame, fromImg, toImg, 3);
              extras.push({ k, t: round(t, 4), pRaw: round(fit.p, 4), residualMae: round(fit.residualMae, 3) });
              curve.push({ k, t: round(t, 4), p: fit.p });
            } else {
              const fit = fitPushUpProgress(frame, fromImg, toImg);
              extras.push({ k, t: round(t, 4), pRaw: round(fit.p, 4), residualMae: round(fit.residualMae, 3) });
              curve.push({ k, t: round(t, 4), p: fit.p });
            }
          }
          if (kind === "fade") {
            // Color shifts in H.264 make raw p plateau slightly away from 0/1;
            // normalize using the first two / last two frames of the window.
            const first = extras.slice(0, 3).map((e) => e.pRaw as number);
            const last = extras.slice(-3).map((e) => e.pRaw as number);
            const pBase = median(first);
            const pEnd = median(last);
            for (let i = 0; i < extras.length; i++) {
              const raw = extras[i]!.pRaw as number;
              const norm = Math.max(0, Math.min(1, (raw - pBase) / Math.max(1e-6, pEnd - pBase)));
              extras[i]!.pNorm = round(norm, 4);
              curve[i]!.p = norm;
            }
            result.observed.pBase = round(pBase, 4);
            result.observed.pEnd = round(pEnd, 4);
            // Smoothstep model fit (ease-in-out) on normalized progress.
            const active = curve.filter((c) => c.p > 0.01 && c.p < 0.99);
            let bestS = { t0: 6.08, dur: 0.7, rms: Number.POSITIVE_INFINITY };
            const linFit = fitProgressCurve(curve, 0.02, 0.98);
            const t0c = linFit ? linFit.tAt0 : w.tStart;
            for (let t0 = t0c - 0.12; t0 <= t0c + 0.12; t0 += 0.01) {
              for (let d = 0.45; d <= 1.0; d += 0.01) {
                let sse = 0;
                for (const c of active) sse += (c.p - smoothstep((c.t - t0) / d)) ** 2;
                const rms = Math.sqrt(sse / Math.max(1, active.length));
                if (rms < bestS.rms) bestS = { t0: round(t0, 3), dur: round(d, 3), rms: round(rms, 5) };
              }
            }
            result.observed.smoothstepFit = bestS;
            const declaredSec = typeof desc?.durationMs === "number" ? desc.durationMs / 1000 : undefined;
            if (declaredSec) {
              let bestD = { t0: t0c, dur: declaredSec, rms: Number.POSITIVE_INFINITY };
              for (let t0 = t0c - 0.25; t0 <= t0c + 0.25; t0 += 0.005) {
                let sse = 0;
                for (const c of active) sse += (c.p - smoothstep((c.t - t0) / declaredSec)) ** 2;
                const rms = Math.sqrt(sse / Math.max(1, active.length));
                if (rms < bestD.rms) bestD = { t0: round(t0, 3), dur: declaredSec, rms: round(rms, 5) };
              }
              result.observed.smoothstepAtDeclaredMs = bestD;
            }
          }
          const activePts = curve.filter((c) => c.p > 0.02 && c.p < 0.98);
          const fit = fitProgressCurve(curve, 0.02, 0.98);
          let smooth: { t0: number; dur: number; rms: number } | undefined;
          if (activePts.length >= 4) {
            const winDur = Math.max(0.2, w.durationSec);
            smooth = { t0: activePts[0]!.t, dur: winDur, rms: Number.POSITIVE_INFINITY };
            for (let t0 = activePts[0]!.t - 0.2; t0 <= activePts[0]!.t + 0.25; t0 += 0.005) {
              for (let d = winDur * 0.6; d <= winDur * 1.6; d += 0.005) {
                let sse = 0;
                for (const c of activePts) sse += (c.p - smoothstep((c.t - t0) / d)) ** 2;
                const rms = Math.sqrt(sse / activePts.length);
                if (rms < smooth.rms) smooth = { t0: round(t0, 3), dur: round(d, 3), rms: round(rms, 5) };
              }
            }
          }
          const firstMove = activePts[0];
          const lastMove = activePts[activePts.length - 1];
          result.observed.firstMotionK = firstMove?.k ?? null;
          result.observed.lastMotionK = lastMove?.k ?? null;
          result.observed.fit = roundFit(fit);
          result.observed.smoothstepFit = smooth ?? result.observed.smoothstepFit;
          const useSmooth = smooth && fit && smooth.rms < fit.rms;
          if (useSmooth && smooth) {
            result.observed.effectiveStartSec = round(smooth.t0, 4);
            result.observed.effectiveEndSec = round(smooth.t0 + smooth.dur, 4);
            result.observed.effectiveDurationMs = Math.round(smooth.dur * 1000);
            result.observed.effectiveCurve = "smoothstep";
          } else if (fit) {
            result.observed.effectiveStartSec = round(fit.tAt0, 4);
            result.observed.effectiveEndSec = round(fit.tAt1, 4);
            result.observed.effectiveDurationMs = Math.round(fit.durationSec * 1000);
            result.observed.effectiveCurve = "linear";
          }
          console.log(
            `  ${kind}: active ${firstMove?.k}..${lastMove?.k} (${firstMove?.t}..${lastMove?.t}s) linearFit=${JSON.stringify(result.observed.fit)} smoothstepFit=${JSON.stringify(result.observed.smoothstepFit)} effective=${result.observed.effectiveCurve}/${result.observed.effectiveDurationMs}ms` + (result.observed.smoothstepAtDeclaredMs ? ` atDeclaredMs=${JSON.stringify(result.observed.smoothstepAtDeclaredMs)}` : ""),
          );
          const t0 = (result.observed.effectiveStartSec as number) ?? w.tStart;
          const t1 = (result.observed.effectiveEndSec as number) ?? w.tEnd;
          const dur = Math.max(0.001, t1 - t0);
          const picks = pickNear(curve, [0.25, 0.5, 0.75]);
          for (const pick of picks) {
            const t = pick.k / fps;
            const pTime = Math.max(0, Math.min(1, (t - t0) / dur));
            const pRawFit = rawProgressForEased(kind, pick.pFit);
            const oursFit = await renderTransition(session, {
              mode: "canvas2d", from: w.fromSlide, to: w.toSlide, progress: pRawFit,
              kind, ...(desc?.direction ? { dir: desc.direction } : {}), ...(desc?.durationMs !== undefined ? { durationMs: desc.durationMs } : {}),
            });
            const oursImg = decodePngDataUrl(oursFit.png);
            const ref = loadFrame(outDir, cap, pick.k);
            const mFit = compareRgba(oursImg, ref, { threshold: 0.1, includeAA: false });
            let mTime = mFit;
            if (Math.abs(pTime - pick.pFit) > 0.004) {
              const oursTime = await renderTransition(session, {
                mode: "canvas2d", from: w.fromSlide, to: w.toSlide, progress: pTime,
                kind, ...(desc?.direction ? { dir: desc.direction } : {}), ...(desc?.durationMs !== undefined ? { durationMs: desc.durationMs } : {}),
              });
              mTime = compareRgba(decodePngDataUrl(oursTime.png), ref, { threshold: 0.1, includeAA: false });
            }
            const row: OurFrameComparison = {
              k: pick.k, t: round(t, 4), pFit: round(pick.pFit, 4), pRawFit: round(pRawFit, 4), pTime: round(pTime, 4),
              ...toMetrics(mFit),
              maeAtTimeProgress: round(mTime.mae, 3),
              mismatchAtTimeProgress: round(mTime.mismatchRatio, 5),
              ourInfo: { exact: oursFit.exact, usedKind: oursFit.usedKind, warning: oursFit.warning },
            };
            if (kind === "fade") {
              const refOpaque = opaqueCopy(ref);
              const mW = compareRgba(opaqueCopy(flattenOver(oursImg, [255, 255, 255])), refOpaque, { threshold: 0.1, includeAA: false });
              const mB = compareRgba(opaqueCopy(flattenOver(oursImg, [0, 0, 0])), refOpaque, { threshold: 0.1, includeAA: false });
              row.flattenWhite = roundMetrics(mW);
              row.flattenBlack = roundMetrics(mB);
            }
            result.ourComparisons.push(row);
            console.log(
              `  ours ${kind} target=${pick.target} k=${pick.k} t=${t.toFixed(3)} pFit=${pick.pFit.toFixed(3)} pRawFit=${pRawFit.toFixed(3)} pTime=${pTime.toFixed(3)}: RGBA mismatch=${(mFit.mismatchRatio * 100).toFixed(2)}% MAE=${mFit.mae.toFixed(2)} | pTime MAE=${mTime.mae.toFixed(2)}` +
                (row.flattenWhite ? ` | flattenWhite MAE=${row.flattenWhite.mae.toFixed(2)} flattenBlack MAE=${row.flattenBlack!.mae.toFixed(2)}` : ""),
            );
          }
          if (kind === "fade") {
            const probe: Array<Record<string, number>> = [];
            for (const p of [0.25, 0.5, 0.75]) {
              const tr = await renderTransition(session, { mode: "canvas2d", from: w.fromSlide, to: w.toSlide, progress: p, kind: "fade" });
              const op = await renderTransition(session, { mode: "canvas2d", from: w.fromSlide, to: w.toSlide, progress: p, kind: "fade", opaqueBackdrop: true });
              const tImg = decodePngDataUrl(tr.png);
              const oImg = decodePngDataUrl(op.png);
              const lumaT = meanRgb(tImg).luma;
              const lumaO = meanRgb(oImg).luma;
              const alphaMin = (() => { let m = 255; for (let o = 3; o < tImg.data.length; o += 4) m = Math.min(m, tImg.data[o]!); return m; })();
              probe.push({
                p, meanLumaAlphaTrue: round(lumaT, 2), meanLumaAlphaFalse: round(lumaO, 2),
                lumaRatio: round(lumaO / Math.max(1e-6, lumaT), 4),
                minAlphaChannel: alphaMin,
              });
            }
            result.observed.fadeCompositingProbe = probe;
            console.log("  fade compositing probe:", JSON.stringify(probe));
          }
        } else {
          // Wipe: normalised soft-edge profile against adjacent hold frames.
          const oldFull = loadFrame(outDir, cap, Math.max(0, w.startK - 2));
          const newFull = loadFrame(outDir, cap, Math.min(timeline.frameCount - 1, w.endK + 2));
          const W = fromImg.width;
          for (let k = kFrom; k <= kTo; k++) {
            const frame = loadFrame(outDir, cap, k);
            const t = k / fps;
            const alpha = wipeAlphaProfile(frame, oldFull, newFull, 3);
            const s = summarizeWipeProfile(alpha);
            extras.push({
              k, t: round(t, 4), pRaw: round(s.pMid, 4), x10: s.x10, x50: s.x50, x90: s.x90,
              featherPx: s.featherPx,
            });
          }
          // Velocity of the 50% point from frames where it is well inside the slide.
          const vPts = extras.filter((e) => (e.x50 as number) >= 18 && (e.x50 as number) <= W - 18);
          let slope = 0;
          let intercept = 0;
          if (vPts.length >= 3) {
            const tRef = vPts[0]!.t as number;
            const xs = vPts.map((e) => (e.t as number) - tRef);
            const ys = vPts.map((e) => e.x50 as number);
            const n = xs.length;
            const sx = xs.reduce((a, b) => a + b, 0);
            const sy = ys.reduce((a, b) => a + b, 0);
            const sxx = xs.reduce((a, b) => a + b * b, 0);
            const sxy = xs.reduce((a, b, i) => a + b * ys[i]!, 0);
            slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
            intercept = (sy - slope * sx) / n - slope * tRef; // x50(t) = intercept + slope*t
          }
          const feathers = extras.map((e) => e.featherPx as number).filter((f) => f > 100);
          const F = median(feathers); // 10-90% width
          const rampW = F / 0.8; // linear ramp full width
          const v = -slope; // px/s, moving left
          const tCenterAtW = v > 0 ? (intercept - W) / v : Number.NaN;
          // Ramp starts entering when its LEFT edge (center - rampW/2) = W; ends when RIGHT edge (center + rampW/2) = 0.
          // center(t) = W - v*(t - tCenterAtW) => enter: center = W + rampW/2 => t0 = tCenterAtW - (rampW/2)/v; end: center = -rampW/2 => t1 = tCenterAtW + (W + rampW/2)/v
          const tStartModel = tCenterAtW - rampW / 2 / v;
          const tEndModel = tCenterAtW + (W + rampW / 2) / v;
          const D = tEndModel - tStartModel;
          for (let i = 0; i < extras.length; i++) {
            const t = extras[i]!.t as number;
            curve.push({ k: extras[i]!.k as number, t, p: Math.max(0, Math.min(1, (t - tStartModel) / D)) });
          }
          result.observed.wipeModel = {
            direction: "reveal from right edge toward left (OOXML dir=l)",
            x50VelocityPxPerSec: round(v, 1),
            feather10to90Px: F,
            featherFraction: round(F / W, 4),
            rampWidthPx: round(rampW, 1),
            durationMs: Math.round(D * 1000),
            tStartModel: round(tStartModel, 4),
            tEndModel: round(tEndModel, 4),
            linearityRmsPx: vPts.length >= 3 ? round(Math.sqrt(vPts.reduce((a, e) => a + ((e.x50 as number) - (intercept + slope * (e.t as number))) ** 2, 0) / vPts.length), 2) : null,
          };
          result.observed.effectiveStartSec = round(tStartModel, 4);
          result.observed.effectiveEndSec = round(tEndModel, 4);
          result.observed.effectiveDurationMs = Math.round(D * 1000);
          console.log(`  wipe model: ${JSON.stringify(result.observed.wipeModel)}`);
          const active = curve.filter((c) => c.p > 0.05 && c.p < 0.95);
          console.log(`  wipe p(t) model samples: ${active.map((c) => c.t.toFixed(3) + ":" + c.p.toFixed(3)).join(" ")}`);
          result.notes.push(
            "PowerPoint wipe has a wide linear-gradient soft edge (feather) translating across the slide; our calibrated drawWipe uses a 59%-width linear-gradient ramp. Synthetic soft-ramp model MAE quantifies the remaining geometry residual against the reference's own hold frames; the direct ours-vs-video MAE also includes H.264 color bias.",
          );
          const picks = pickNear(curve, [0.25, 0.5, 0.75]);
          for (const pick of picks) {
            const t = pick.k / fps;
            const pTime = pick.pFit;
            const ours = await renderTransition(session, {
              mode: "canvas2d", from: w.fromSlide, to: w.toSlide, progress: pTime, kind: "wipe",
              ...(desc?.direction ? { dir: desc.direction } : {}),
            });
            const oursImg = decodePngDataUrl(ours.png);
            const ref = loadFrame(outDir, cap, pick.k);
            const m = compareRgba(oursImg, ref, { threshold: 0.1, includeAA: false });
            const ex = extras.find((e) => e.k === pick.k);
            let modelMae: number | undefined;
            if (ex && (ex.x50 as number) >= 0 && F > 100) {
              const x0 = (ex.x50 as number) - rampW / 2;
              modelMae = round(softWipeMae(ref, oldFull, newFull, x0, rampW, 3), 3);
            }
            result.ourComparisons.push({
              k: pick.k, t: round(t, 4), pFit: round(pTime, 4), pTime: round(pTime, 4),
              ...toMetrics(m),
              maeAtTimeProgress: m.mae,
              mismatchAtTimeProgress: m.mismatchRatio,
              ourInfo: { exact: ours.exact, usedKind: ours.usedKind, warning: ours.warning, softWipeModelMae: modelMae, refX50: ex?.x50 ?? null, refFeatherPx: ex?.featherPx ?? null },
            });
            console.log(
              `  ours wipe p=${pTime.toFixed(3)} k=${pick.k} t=${t.toFixed(3)}: soft-wipe mismatch=${(m.mismatchRatio * 100).toFixed(2)}% MAE=${m.mae.toFixed(2)} | synthetic soft-ramp model MAE=${modelMae}`,
            );
          }
          // Validate the soft-edge model over the active frames (no rendering).
          const modelMaes: number[] = [];
          for (const e of extras) {
            const k = e.k as number;
            const t = e.t as number;
            const p = Math.max(0, Math.min(1, (t - tStartModel) / D));
            if (p < 0.05 || p > 0.95) continue;
            const xCenter = W - v * (t - tCenterAtW);
            const frame = loadFrame(outDir, cap, k);
            modelMaes.push(softWipeMae(frame, oldFull, newFull, xCenter - rampW / 2, rampW, 4));
          }
          result.observed.wipeModel.softRampModelMae = round(median(modelMaes), 3);
          result.observed.wipeModel.softRampModelMaeFrames = modelMaes.length;
        }
        result.curve = curve;
        result.curveExtra = extras;
      } else {
        result.notes.push(`No analyzer implemented for kind "${kind}" in this pass.`);
      }
      results.push(result);
    }
  } finally {
    await session.close();
  }

  const doc = {
    fixture: cfg.id,
    label: cfg.label,
    deck: cfg.deck,
    deckSha256: cap.deck.sha256,
    capturedAt: cap.capturedAt,
    analyzedAt: new Date().toISOString(),
    powerpoint: { version: cap.powerpoint.version, build: cap.powerpoint.build },
    chromiumVersion: session.chromiumVersion,
    chromiumExecutable: session.executablePath,
    video: {
      width: cap.video.width,
      height: cap.video.height,
      fps: cap.video.fps,
      durationMs: cap.video.durationMs,
      frameCount: cap.video.frameCount,
      nativeFps: cap.video.native?.fps ?? null,
      nativeFrameCount: cap.video.native?.frameCount ?? null,
    },
    referenceTimeline: {
      motionThresholdMae: timeline.motionThresholdMae,
      holds: timeline.holds,
      motionRuns: timeline.motionRuns,
      windows,
    },
    transitions: results,
  };
  const resultsDir = join(ROOT, "benchmarks/com-fidelity/results");
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(join(resultsDir, "transitions.json"), JSON.stringify(doc, null, 2) + "\n");
  console.log(`[transitions] wrote ${join(resultsDir, "transitions.json")}`);
  return doc;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let fixture = "transitions";
  let recapture = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--fixture") fixture = argv[++i] ?? "transitions";
    else if (a === "--recapture") recapture = true;
    else if (a === "--help" || a === "-h") {
      console.log("Usage: bun run analyze-transitions.ts [--fixture transitions] [--recapture]");
      process.exit(0);
    } else {
      console.error("Unknown argument: " + a);
      process.exit(2);
    }
  }
  const cfg = FIXTURES[fixture];
  if (!cfg) {
    console.error("Unknown fixture: " + fixture);
    process.exit(2);
  }
  await analyzeTransitionsFixture(cfg, { recapture });
}
