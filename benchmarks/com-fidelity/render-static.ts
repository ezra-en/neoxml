// Static fidelity pass: render each slide with our Canvas2D renderer in
// headless Chromium and compare it to PowerPoint's Slide.Export PNG at the
// exact same pixel size (960x720 for 4:3 decks, 1280x720 for 16:9).
//
// Usage: bun run render-static.ts [--fixture id|all] [--recapture] [--threshold 0.1]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES, ROOT, type FixtureConfig } from "./fixtures.ts";
import { captureFixture, fixtureOutDir } from "./lib/capture.ts";
import { openDeckSession, renderStatic, slideInfo } from "./lib/browser.ts";
import { compareRgba, decodePng, decodePngDataUrl, type CompareMetrics } from "./lib/metrics.ts";

export interface StaticSlideRow {
  slide: number;
  width: number;
  height: number;
  transition: string | null;
  transitionDescriptor: {
    kind: string;
    tier: number;
    speed?: string;
    durationMs?: number;
    direction?: string;
    option?: string;
    raw?: Record<string, string>;
  } | null;
  mismatchPixels: number;
  mismatchRatio: number;
  structuralPixels: number;
  structuralRatio: number;
  mae: number;
  maeNorm: number;
  rmse: number;
  maxAbsDiff: number;
  changedRatio: number;
  renderMs: number;
  ourBytes: number;
  comBytes: number;
  nodeCount: number;
  textLines: number;
  missingImages: string[];
  imageFailed: string[];
  warnings: string[];
}

export interface StaticFixtureResult {
  fixture: string;
  label: string;
  deck: string;
  deckSha256: string;
  slideSizePt: { widthPt: number; heightPt: number };
  width: number;
  height: number;
  capturedAt: string;
  analyzedAt: string;
  powerpoint: { version: string; build: string };
  chromiumVersion: string;
  chromiumExecutable: string;
  threshold: number;
  includeAA: boolean;
  slides: StaticSlideRow[];
  summary: {
    slides: number;
    meanMismatchRatio: number;
    medianMismatchRatio: number;
    maxMismatchRatio: number;
    maxMismatchSlide: number;
    meanStructuralRatio: number;
    maxStructuralRatio: number;
    maxStructuralSlide: number;
    meanMae: number;
    maxMae: number;
    maxMaeSlide: number;
    slidesOver5pct: number;
    slidesOver20pct: number;
  };
}

function mean(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}
function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function summarize(rows: StaticSlideRow[]): StaticFixtureResult["summary"] {
  const worst = (key: "mismatchRatio" | "structuralRatio" | "mae") => {
    let best = rows[0];
    for (const r of rows) if (best === undefined || r[key] > best[key]) best = r;
    return best;
  };
  const wm = worst("mismatchRatio");
  const ws = worst("structuralRatio");
  const wmae = worst("mae");
  return {
    slides: rows.length,
    meanMismatchRatio: mean(rows.map((r) => r.mismatchRatio)),
    medianMismatchRatio: median(rows.map((r) => r.mismatchRatio)),
    maxMismatchRatio: wm?.mismatchRatio ?? 0,
    maxMismatchSlide: wm?.slide ?? 0,
    meanStructuralRatio: mean(rows.map((r) => r.structuralRatio)),
    maxStructuralRatio: ws?.structuralRatio ?? 0,
    maxStructuralSlide: ws?.slide ?? 0,
    meanMae: mean(rows.map((r) => r.mae)),
    maxMae: wmae?.mae ?? 0,
    maxMaeSlide: wmae?.slide ?? 0,
    slidesOver5pct: rows.filter((r) => r.mismatchRatio > 0.05).length,
    slidesOver20pct: rows.filter((r) => r.mismatchRatio > 0.2).length,
  };
}

const fmtPct = (v: number, digits = 2) => (v * 100).toFixed(digits) + "%";

export async function runStaticFixture(
  cfg: FixtureConfig,
  opts: { recapture?: boolean; threshold?: number; includeAA?: boolean } = {},
): Promise<StaticFixtureResult> {
  const cap = await captureFixture(cfg, { reuse: !opts.recapture, log: false });
  if (!cap.staticFrames || cap.staticFrames.length === 0) {
    throw new Error(`no static frames captured for ${cfg.id}`);
  }
  const outDir = fixtureOutDir(cfg.id);
  const oursDir = join(outDir, "ours", "static");
  mkdirSync(oursDir, { recursive: true });
  const threshold = opts.threshold ?? 0.1;
  const includeAA = opts.includeAA ?? false;

  const session = await openDeckSession(cfg.deck);
  const rows: StaticSlideRow[] = [];
  try {
    for (const frame of [...cap.staticFrames].sort((a, b) => a.slide - b.slide)) {
      const info = await slideInfo(session, frame.slide);
      const ours = await renderStatic(session, frame.slide);
      const oursPng = Buffer.from(ours.png.split(",")[1]!, "base64");
      const oursPath = join(oursDir, `slide-${String(frame.slide).padStart(3, "0")}.png`);
      writeFileSync(oursPath, oursPng);
      const refPath = join(outDir, frame.file);
      const a = decodePngDataUrl(ours.png);
      const b = decodePng(readFileSync(refPath));
      let metrics: CompareMetrics;
      try {
        metrics = compareRgba(a, b, { threshold, includeAA });
      } catch (err) {
        // Dimension mismatch should not happen (we export at scene px size).
        throw new Error(`slide ${frame.slide}: ${(err as Error).message}`);
      }
      rows.push({
        slide: frame.slide,
        width: frame.width,
        height: frame.height,
        transition: info.transition?.type ?? null,
        transitionDescriptor: info.descriptor ?? null,
        mismatchPixels: metrics.mismatchPixels,
        mismatchRatio: metrics.mismatchRatio,
        structuralPixels: metrics.structuralPixels,
        structuralRatio: metrics.structuralRatio,
        mae: metrics.mae,
        maeNorm: metrics.maeNorm,
        rmse: metrics.rmse,
        maxAbsDiff: metrics.maxAbsDiff,
        changedRatio: metrics.changedRatio,
        renderMs: ours.stats?.durationMs ?? ours.renderMs,
        ourBytes: oursPng.length,
        comBytes: frame.bytes,
        nodeCount: info.nodeCount,
        textLines: ours.stats?.textLines ?? 0,
        missingImages: ours.stats?.missingImages ?? [],
        imageFailed: (info.imageFailed ?? []).map((f: any) => f.part),
        warnings: (info.warnings ?? []).slice(0, 6),
      });
      const noteParts: string[] = [];
      if (info.transition?.type) noteParts.push("transition=" + info.transition.type);
      if ((ours.stats?.missingImages ?? []).length) noteParts.push("missing=" + ours.stats.missingImages.join(","));
      if ((info.imageFailed ?? []).length) noteParts.push("imgFailed=" + info.imageFailed.map((f: any) => f.part).join(","));
      console.log(
        `[static:${cfg.id}] slide ${String(frame.slide).padStart(2)} mismatch=${fmtPct(metrics.mismatchRatio)} structural=${fmtPct(metrics.structuralRatio)} MAE=${metrics.mae.toFixed(2)} RMSE=${metrics.rmse.toFixed(2)} changed=${fmtPct(metrics.changedRatio)} ${noteParts.join(" ")}`,
      );
    }
  } finally {
    await session.close();
  }

  const result: StaticFixtureResult = {
    fixture: cfg.id,
    label: cfg.label,
    deck: cfg.deck,
    deckSha256: cap.deck.sha256,
    slideSizePt: cap.slideSize,
    width: cfg.width,
    height: cfg.height,
    capturedAt: cap.capturedAt,
    analyzedAt: new Date().toISOString(),
    powerpoint: { version: cap.powerpoint.version, build: cap.powerpoint.build },
    chromiumVersion: session.chromiumVersion,
    chromiumExecutable: session.executablePath,
    threshold,
    includeAA,
    slides: rows,
    summary: summarize(rows),
  };
  const resultsDir = join(ROOT, "benchmarks/com-fidelity/results");
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(join(resultsDir, `static-${cfg.id}.json`), JSON.stringify(result, null, 2) + "\n");
  const s = result.summary;
  console.log(
    `[static:${cfg.id}] SUMMARY slides=${s.slides} meanMismatch=${fmtPct(s.meanMismatchRatio)} median=${fmtPct(s.medianMismatchRatio)} worst=${fmtPct(s.maxMismatchRatio)} (slide ${s.maxMismatchSlide}) meanStructural=${fmtPct(s.meanStructuralRatio)} worstStructural=${fmtPct(s.maxStructuralRatio)} (slide ${s.maxStructuralSlide}) meanMAE=${s.meanMae.toFixed(2)} worstMAE=${s.maxMae.toFixed(2)} (slide ${s.maxMaeSlide}) >5%=${s.slidesOver5pct} >20%=${s.slidesOver20pct}`,
  );
  return result;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let fixture = "all";
  let recapture = false;
  let threshold = 0.1;
  let includeAA = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--fixture") fixture = argv[++i] ?? "all";
    else if (a === "--recapture") recapture = true;
    else if (a === "--threshold") threshold = Number(argv[++i] ?? "0.1");
    else if (a === "--include-aa") includeAA = true;
    else if (a === "--help" || a === "-h") {
      console.log("Usage: bun run render-static.ts [--fixture id|all] [--recapture] [--threshold 0.1] [--include-aa]");
      process.exit(0);
    } else {
      console.error("Unknown argument: " + a);
      process.exit(2);
    }
  }
  const ids =
    fixture === "all"
      ? Object.keys(FIXTURES).filter((id) => FIXTURES[id]!.static && !FIXTURES[id]!.disabledReason)
      : [fixture];
  for (const id of ids) {
    const cfg = FIXTURES[id];
    if (!cfg) {
      console.error("Unknown fixture: " + id);
      process.exit(2);
    }
    await runStaticFixture(cfg, { recapture, threshold, includeAA });
  }
}
