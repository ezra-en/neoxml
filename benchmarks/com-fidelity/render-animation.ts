// Animation + transition fidelity analysis for animation.pptx (2 slides):
//   slide 1 hold -> checker transition (declared spd=slow, p14:dur=2799) ->
//   slide 2 hold -> 2000 ms motion path (accel/decel 50%) -> end hold.
//
// Usage: bun run render-animation.ts [--fixture animation] [--recapture]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES, ROOT, type FixtureConfig } from "./fixtures.ts";
import { captureFixture, fixtureOutDir } from "./lib/capture.ts";
import { openDeckSession, renderAnimation, renderTransition, slideInfo } from "./lib/browser.ts";
import { compareRgba, decodePngDataUrl, type CompareMetrics, type DecodedPng } from "./lib/metrics.ts";
import {
  loadFrame,
  loadStatics,
  segmentReference,
  subMae,
  type ReferenceTimeline,
} from "./lib/video.ts";

function round(v: number, d = 4): number {
  const f = 10 ** d;
  return Math.round(v * f) / f;
}
function roundM(m: CompareMetrics) {
  return {
    mismatchRatio: round(m.mismatchRatio, 5),
    structuralRatio: round(m.structuralRatio, 5),
    mae: round(m.mae, 3),
    rmse: round(m.rmse, 3),
  };
}

export async function analyzeAnimationFixture(cfg: FixtureConfig, opts: { recapture?: boolean }) {
  const cap = await captureFixture(cfg, { reuse: !opts.recapture, log: false });
  if (!cap.video) throw new Error("animation fixture requires a COM video capture");
  const outDir = fixtureOutDir(cfg.id);
  const fps = cap.video.fps;
  const statics = loadStatics(outDir, cap);
  console.log(`[animation] segmenting ${cap.video.frameCount} grid frames (${cap.video.durationMs} ms @ ${fps} fps) ...`);
  const timeline: ReferenceTimeline = segmentReference(outDir, cap, statics, 0.1, 4);
  console.log("[animation] holds:");
  for (const h of timeline.holds) {
    console.log(`  k=${h.startK}..${h.endK} t=${h.tStart.toFixed(3)}..${h.tEnd.toFixed(3)}s nearestStatic=${h.nearestSlide} mae=${h.minMae.toFixed(2)}..${h.maxMae.toFixed(2)}`);
  }
  console.log("[animation] motion runs:");
  for (const r of timeline.motionRuns) {
    console.log(`  k=${r.startK}..${r.endK} t~${r.tStart.toFixed(3)}..${r.tEnd.toFixed(3)}s (${r.durationSec.toFixed(3)}s, ${r.frameCount} frames)`);
  }
  const checkerRun = timeline.motionRuns[0];
  const animRun = timeline.motionRuns[1];
  if (!checkerRun || !animRun) throw new Error("expected two motion runs (checker + animation)");

  const session = await openDeckSession(cfg.deck);
  try {
    const info1 = await slideInfo(session, 1);
    const info2 = await slideInfo(session, 2);
    const checkerDeclared = info2.descriptor;
    console.log("[animation] slide 2 transition descriptor:", JSON.stringify(checkerDeclared));
    console.log("[animation] slide 2 timeline:", JSON.stringify({ durationMs: info2.timeline?.durationMs, steps: info2.timeline?.steps, tracks: info2.timeline?.tracks }));

    // --- A. slide 1 hold (no animation) ------------------------------------
    const slide1Hold: Array<Record<string, unknown>> = [];
    for (const k of [15, 45, 60]) {
      const t = k / fps;
      const ref = loadFrame(outDir, cap, k);
      const ours = await renderAnimation(session, 1, Math.max(0, t - 0.001) * 1000);
      const m = compareRgba(decodePngDataUrl(ours.png), ref, { threshold: 0.1, includeAA: false });
      slide1Hold.push({ k, t: round(t, 3), ...roundM(m) });
      console.log(`  slide1 hold k=${k} t=${t.toFixed(3)}: mismatch=${(m.mismatchRatio * 100).toFixed(2)}% MAE=${m.mae.toFixed(2)}`);
    }

    // --- B. slide 2 pre-animation state (our sample at local 0) -----------
    const preAnim: Array<Record<string, unknown>> = [];
    for (const k of [86, 88, 92]) {
      const t = k / fps;
      const ref = loadFrame(outDir, cap, k);
      const ours = await renderAnimation(session, 2, 0);
      const m = compareRgba(decodePngDataUrl(ours.png), ref, { threshold: 0.1, includeAA: false });
      preAnim.push({ k, t: round(t, 3), ...roundM(m) });
      console.log(`  slide2 pre-animation k=${k} t=${t.toFixed(3)}: mismatch=${(m.mismatchRatio * 100).toFixed(2)}% MAE=${m.mae.toFixed(2)}`);
    }

    // --- C. slide 2 end state (local 2000ms) --------------------------------
    const endState: Array<Record<string, unknown>> = [];
    for (const k of [149, 151, 152]) {
      const t = k / fps;
      const ref = loadFrame(outDir, cap, k);
      const ours = await renderAnimation(session, 2, 2000);
      const m = compareRgba(decodePngDataUrl(ours.png), ref, { threshold: 0.1, includeAA: false });
      endState.push({ k, t: round(t, 3), ...roundM(m) });
      console.log(`  slide2 end-state k=${k} t=${t.toFixed(3)}: mismatch=${(m.mismatchRatio * 100).toFixed(2)}% MAE=${m.mae.toFixed(2)}`);
    }

    // --- D. checker transition ---------------------------------------------
    // Our transition "to" frame is the pre-animation state (toTimeMs=0).
    const checkerWindow = {
      startK: checkerRun.startK,
      endK: checkerRun.endK,
      tStart: checkerRun.tStart,
      tEnd: checkerRun.tEnd,
      durationSec: checkerRun.durationSec,
    };
    const checkerCmp: Array<Record<string, unknown>> = [];
    const targets = [0.25, 0.5, 0.75];
    for (const target of targets) {
      const k = Math.round((checkerRun.tStart + target * (checkerRun.tEnd - checkerRun.tStart)) * fps);
      const ref = loadFrame(outDir, cap, k);
      const t = k / fps;
      const pTime = Math.max(0, Math.min(1, (t - checkerRun.tStart) / Math.max(1e-6, checkerRun.tEnd - checkerRun.tStart)));
      // Our renderer driven with timeline progress.
      const oursTime = await renderTransition(session, { mode: "canvas2d", from: 1, to: 2, kind: "checker", progress: pTime, toTimeMs: 0 });
      const mTime = compareRgba(decodePngDataUrl(oursTime.png), ref, { threshold: 0.1, includeAA: false });
      // Best-fit progress for our flat checker against the same frame.
      let best = { p: 0, mae: Number.POSITIVE_INFINITY, mismatchRatio: 1 };
      for (let i = 0; i <= 20; i++) {
        const p = i / 20;
        const cand = await renderTransition(session, { mode: "canvas2d", from: 1, to: 2, kind: "checker", progress: p, toTimeMs: 0 });
        const img = decodePngDataUrl(cand.png);
        const mae = subMae(img, ref, 3);
        if (mae < best.mae) {
          const mm = compareRgba(img, ref, { threshold: 0.1, includeAA: false });
          best = { p, mae, mismatchRatio: mm.mismatchRatio };
        }
      }
      checkerCmp.push({
        k, t: round(t, 3), target, pTime: round(pTime, 4),
        ...roundM(mTime),
        bestFit: { p: best.p, mae: round(best.mae, 3), mismatchRatio: round(best.mismatchRatio, 5) },
        declaredP14DurProgress: round(Math.max(0, Math.min(1, (t - checkerRun.tStart) / (checkerDeclared?.durationMs ? checkerDeclared.durationMs / 1000 : 2.799))), 4),
      });
      console.log(
        `  checker target=${target} k=${k} t=${t.toFixed(3)} pTime=${pTime.toFixed(3)}: ours-vs-ref mismatch=${(mTime.mismatchRatio * 100).toFixed(2)}% MAE=${mTime.mae.toFixed(2)} | best-fit over p: p=${best.p} MAE=${best.mae.toFixed(2)} mismatch=${(best.mismatchRatio * 100).toFixed(2)}%`,
      );
    }

    // --- E. motion path animation (2000 ms, accel/decel 50%) ---------------
    // Render our sampled frames on the 30 fps local grid 0..2100 ms.
    const localStepMs = 1000 / fps;
    const candidateLocal: number[] = [];
    for (let ms = 0; ms <= 2100 + 1e-6; ms += localStepMs) candidateLocal.push(Math.round(ms * 100) / 100);
    const candidates: Array<{ localMs: number; img: DecodedPng }> = [];
    for (const localMs of candidateLocal) {
      const ours = await renderAnimation(session, 2, localMs);
      candidates.push({ localMs, img: decodePngDataUrl(ours.png) });
    }
    console.log(`  rendered ${candidates.length} of our animation frames (local 0..2100 ms @ ${fps} fps)`);

    const kAnimStart = Math.max(0, animRun.startK - 1);
    const kAnimEnd = Math.min(timeline.frameCount - 1, animRun.endK);
    const fitRows: Array<Record<string, unknown>> = [];
    for (let k = kAnimStart; k <= kAnimEnd; k++) {
      const ref = loadFrame(outDir, cap, k);
      const t = k / fps;
      let bestIdx = 0;
      let bestMae = Number.POSITIVE_INFINITY;
      for (let i = 0; i < candidates.length; i++) {
        const mae = subMae(candidates[i]!.img, ref, 4);
        if (mae < bestMae) {
          bestMae = mae;
          bestIdx = i;
        }
      }
      const assumedLocalMs = Math.max(0, Math.min(2000, (t - 3.0) * 1000));
      const assumedIdx = Math.max(0, Math.min(candidates.length - 1, Math.round(assumedLocalMs / localStepMs)));
      const maeAtAssumed = subMae(candidates[assumedIdx]!.img, ref, 4);
      fitRows.push({
        k, t: round(t, 4),
        bestLocalMs: candidates[bestIdx]!.localMs,
        bestMae: round(bestMae, 3),
        assumedLocalMs: round(assumedLocalMs, 1),
        maeAtAssumed: round(maeAtAssumed, 3),
      });
    }
    // Linear regression bestLocalMs ~ a * tRef + b over the active animation frames (bestMae below a sanity cap).
    const active = fitRows.filter((r) => (r.bestMae as number) < 12 && (r.t as number) >= 3.0 && (r.t as number) <= 5.02);
    let reg = { slope: 1, intercept: 0, tStart: 3.0, rmsMs: 0 };
    if (active.length >= 5) {
      const xs = active.map((r) => r.t as number);
      const ys = active.map((r) => r.bestLocalMs as number);
      const n = xs.length;
      const sx = xs.reduce((a, b) => a + b, 0);
      const sy = ys.reduce((a, b) => a + b, 0);
      const sxx = xs.reduce((a, b) => a + b * b, 0);
      const sxy = xs.reduce((a, b, i) => a + b * ys[i]!, 0);
      const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
      const intercept = (sy - slope * sx) / n;
      const tStart = -intercept / slope; // bestLocalMs = 0 at t = tStart
      const rms = Math.sqrt(active.reduce((a, r) => a + ((r.bestLocalMs as number) - (intercept + slope * (r.t as number))) ** 2, 0) / n);
      reg = { slope: round(slope, 1), intercept: round(intercept, 1), tStart: round(tStart, 4), rmsMs: round(rms, 1) };
    }
    const bestMaeMedian = (() => {
      const s = active.map((r) => r.bestMae as number).sort((a, b) => a - b);
      return s.length ? round(s[Math.floor(s.length / 2)]!, 3) : null;
    })();
    console.log(
      `  animation timing fit: bestLocalMs = ${reg.slope} * t + ${reg.intercept} -> animation starts at t=${reg.tStart}s (${((reg.tStart - 3.0) * 1000).toFixed(0)} ms vs 3.000s model), duration scale=${(reg.slope / 1000).toFixed(3)}x, rms=${reg.rmsMs} ms, median best-fit MAE=${bestMaeMedian}`,
    );

    // Key-time frame comparisons at the keyframe grid (assumed start 3.0 s).
    const keyTimes = [3.25, 3.5, 3.75, 4.0, 4.25, 4.5, 4.75, 5.0];
    const animKeyFrames: Array<Record<string, unknown>> = [];
    for (const t of keyTimes) {
      const k = Math.round(t * fps);
      const ref = loadFrame(outDir, cap, k);
      const localMs = Math.max(0, Math.min(2000, (t - 3.0) * 1000));
      const ours = await renderAnimation(session, 2, localMs);
      const oursImg = decodePngDataUrl(ours.png);
      const m = compareRgba(oursImg, ref, { threshold: 0.1, includeAA: false });
      const row = fitRows.find((r) => r.k === k);
      animKeyFrames.push({
        k, t, localMs, ...roundM(m), expectedLocalMsAt30fps: round(localMs, 2),
        bestLocalMsFromRef: row?.bestLocalMs ?? null, bestMaeFromRef: row?.bestMae ?? null,
      });
      console.log(
        `  anim keyframe t=${t.toFixed(2)} local=${localMs}ms: mismatch=${(m.mismatchRatio * 100).toFixed(2)}% MAE=${m.mae.toFixed(2)} | ref best-fit local=${row?.bestLocalMs}ms MAE=${row?.bestMae}`,
      );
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
        width: cap.video.width, height: cap.video.height, fps: cap.video.fps,
        durationMs: cap.video.durationMs, frameCount: cap.video.frameCount,
        nativeFps: cap.video.native?.fps ?? null, nativeFrameCount: cap.video.native?.frameCount ?? null,
      },
      referenceTimeline: {
        motionThresholdMae: timeline.motionThresholdMae,
        holds: timeline.holds,
        motionRuns: timeline.motionRuns,
      },
      checker: {
        declared: checkerDeclared,
        observedWindow: checkerWindow,
        comparisons: checkerCmp,
      },
      animation: {
        declared: info2.timeline
          ? { durationMs: info2.timeline.durationMs, steps: info2.timeline.steps, tracks: info2.timeline.tracks }
          : null,
        observedMotionRun: animRun,
        timingFit: { ...reg, medianBestFitMae: bestMaeMedian, activeFrames: active.length, model: "bestLocalMs = slope * tRef + intercept; assumed start 3.000 s, duration 2000 ms" },
        fitRows,
        keyFrames: animKeyFrames,
      },
      slide1Hold,
      slide2PreAnimation: preAnim,
      slide2EndState: endState,
    };
    const resultsDir = join(ROOT, "benchmarks/com-fidelity/results");
    mkdirSync(resultsDir, { recursive: true });
    writeFileSync(join(resultsDir, "animation.json"), JSON.stringify(doc, null, 2) + "\n");
    console.log(`[animation] wrote ${join(resultsDir, "animation.json")}`);
  } finally {
    await session.close();
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let fixture = "animation";
  let recapture = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--fixture") fixture = argv[++i] ?? "animation";
    else if (a === "--recapture") recapture = true;
    else if (a === "--help" || a === "-h") {
      console.log("Usage: bun run render-animation.ts [--fixture animation] [--recapture]");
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
  await analyzeAnimationFixture(cfg, { recapture });
}
