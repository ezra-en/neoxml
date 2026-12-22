// Visual fidelity + browser perf scoreboard for the 28-neoxml harness.
// Fidelity is compared at the reference PNG's native resolution (3000x1687)
// with NO reference downscaling. Reports both:
//   - strict: pixelmatch threshold 0.12, includeAA false
//   - structural: strict-mismatched pixels that have NO reference pixel within
//     a 1px neighborhood that is color-close (max channel delta <= 36).
//     Everything else is AA / subpixel / glyph-rasterization noise.
// Usage: bun run harness/visual-test.ts [--slides 1-20] [--all-diffs] [--out path]
//        [--size 3000x1687] [--threshold 0.12] [--skip-perf]
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import { startServer } from "./server.ts";

interface Args {
  deck?: string;
  refDir?: string;
  out: string;
  slides?: Set<number>;
  allDiffs: boolean;
  threshold: number;
  port: number;
  skipPerf: boolean;
  size?: { width: number; height: number };
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    out: join(import.meta.dir, "report.json"),
    allDiffs: false,
    threshold: 0.12,
    port: 4871,
    skipPerf: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--deck") args.deck = argv[++i];
    else if (a === "--ref-dir") args.refDir = argv[++i];
    else if (a === "--out") args.out = argv[++i] ?? args.out;
    else if (a === "--threshold") args.threshold = Number(argv[++i] ?? args.threshold);
    else if (a === "--port") args.port = Number(argv[++i] ?? args.port);
    else if (a === "--all-diffs") args.allDiffs = true;
    else if (a === "--skip-perf") args.skipPerf = true;
    else if (a === "--size") {
      const [w, h] = (argv[++i] ?? "").split("x").map(Number);
      if (!w || !h) throw new Error("--size expects WxH, e.g. 3000x1687");
      args.size = { width: w, height: h };
    } else if (a === "--slides") {
      const spec = argv[++i] ?? "";
      const set = new Set<number>();
      for (const part of spec.split(",")) {
        const [startStr, endStr] = part.split("-");
        const start = Number(startStr);
        const end = endStr === undefined ? start : Number(endStr);
        if (Number.isFinite(start) && Number.isFinite(end)) {
          for (let n = start; n <= end; n++) set.add(n);
        }
      }
      args.slides = set;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: bun run harness/visual-test.ts [--slides 1-20] [--all-diffs] [--out path] [--deck path] [--ref-dir path] [--size WxH] [--threshold n] [--skip-perf]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

interface SlideReport {
  index: number;
  compared: boolean;
  reference?: string;
  /** Strict pixelmatch mismatch ratio (threshold 0.12, AA ignored by pixelmatch). */
  mismatchRatio?: number;
  mismatchPixels?: number;
  /** Mismatch ratio after allowing ±1px neighbor color-close matching. */
  aaTolerantRatio?: number;
  /** Mismatch pixels with no color-close reference pixel within ±1px. */
  structuralPixels?: number;
  structuralRatio?: number;
  totalPixels?: number;
  width: number;
  height: number;
  sceneMs: number;
  renderMs: number;
  nodes: number;
  textLines: number;
  missingImages: string[];
  warningCount: number;
  warnings: string[];
}

const fmt = (n: number, digits = 3) => n.toFixed(digits);
const mean = (values: number[]) =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
const percentile = (values: number[], p: number) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
};

const args = parseArgs(process.argv.slice(2));
const refDir = resolve(
  args.refDir ??
    join(import.meta.dir, "../../../16-slides-compat/7-visual-harness/public/reference-slides"),
);

// Map slide number -> reference PNG filename and detect native dimensions.
const refByNumber = new Map<number, string>();
const refDims = new Map<string, number>();
if (existsSync(refDir)) {
  for (const file of readdirSync(refDir)) {
    const match = /-(\d+)\.png$/.exec(file);
    if (!match) continue;
    refByNumber.set(Number(match[1]), file);
    const png = PNG.sync.read(readFileSync(join(refDir, file)));
    const key = `${png.width}x${png.height}`;
    refDims.set(key, (refDims.get(key) ?? 0) + 1);
  }
}
const nativeDims = refDims.size === 1
  ? (() => {
      const [w, h] = [...refDims.keys()][0]!.split("x").map(Number);
      return { width: w!, height: h! };
    })()
  : undefined;
const compareDims = args.size ?? nativeDims ?? { width: 1280, height: 720 };
console.log(
  `[visual] reference dims: ${[...refDims.entries()].map(([k, v]) => `${k}×${v}`).join(", ") || "none"}; comparing at ${compareDims.width}×${compareDims.height}${args.size ? " (override)" : " (native)"}`,
);

const server = startServer({
  port: args.port,
  ...(args.deck ? { deckPath: args.deck } : {}),
  refDir,
});
const baseUrl = `http://localhost:${server.port}`;
console.log(`[visual] server ${baseUrl}; refs ${refByNumber.size} from ${refDir}`);

async function launchChromium() {
  const envExe = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (envExe && existsSync(envExe)) {
    return chromium.launch({ headless: true, executablePath: envExe });
  }
  try {
    return await chromium.launch({ headless: true });
  } catch (err) {
    // Reuse a previously downloaded Playwright headless shell if the pinned
    // revision isn't installed locally.
    const cacheRoot = join(process.env.LOCALAPPDATA ?? "", "ms-playwright");
    if (existsSync(cacheRoot)) {
      const dirs = readdirSync(cacheRoot)
        .filter((d) => d.startsWith("chromium_headless_shell-"))
        .sort()
        .reverse();
      for (const dir of dirs) {
        const exe = join(cacheRoot, dir, "chrome-headless-shell-win64", "chrome-headless-shell.exe");
        if (existsSync(exe)) {
          console.log(`[visual] using existing chromium: ${exe}`);
          return chromium.launch({ headless: true, executablePath: exe });
        }
      }
    }
    throw err;
  }
}

/**
 * Count strict-mismatched pixels that have no color-close reference pixel in
 * their 3x3 neighborhood. The remainder are AA / subpixel / rasterization
 * differences. Uses the pixelmatch diffMask to know exactly which pixels
 * mismatched.
 */
function structuralMismatch(
  ours: Uint8Array,
  ref: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
): { structuralPixels: number; maskedPixels: number } {
  const TOL = 36;
  let structural = 0;
  let masked = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (mask[o + 3] === 0) continue;
      masked++;
      const or = ours[o]!;
      const og = ours[o + 1]!;
      const ob = ours[o + 2]!;
      let close = false;
      for (let dy = -1; dy <= 1 && !close; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const r = (yy * width + xx) * 4;
          if (
            Math.abs(ref[r]! - or) <= TOL &&
            Math.abs(ref[r + 1]! - og) <= TOL &&
            Math.abs(ref[r + 2]! - ob) <= TOL
          ) {
            close = true;
            break;
          }
        }
      }
      if (!close) structural++;
    }
  }
  return { structuralPixels: structural, maskedPixels: masked };
}

const browser = await launchChromium();
let exitCode = 0;
try {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 950 },
    deviceScaleFactor: 1,
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => {
    pageErrors.push(String(err));
    console.error("[browser error]", err);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") console.error("[browser console]", msg.text());
  });

  // Native-resolution comparison page (no downscaling of the reference).
  const compareUrl = `${baseUrl}/?width=${compareDims.width}&height=${compareDims.height}`;
  await page.goto(compareUrl, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => window.__neoxmlHarness!.ready);
  const deckInfo = await page.evaluate(() => window.__neoxmlHarness!.deckInfo);
  console.log(
    `[visual] deck: ${deckInfo.slideCount} slides, ${deckInfo.slideSize.cx}x${deckInfo.slideSize.cy} EMU; compare canvas ${compareDims.width}×${compareDims.height}`,
  );

  const slideNumbers: number[] = [];
  for (let n = 1; n <= deckInfo.slideCount; n++) {
    if (!args.slides || args.slides.has(n)) slideNumbers.push(n);
  }

  const reports: SlideReport[] = [];
  const diffBuffers = new Map<number, Buffer>();
  const oursBuffers = new Map<number, Buffer>();

  for (const n of slideNumbers) {
    const perf = await page.evaluate(
      (slide) => window.__neoxmlHarness!.showSlide(slide),
      n,
    );
    const oursDataUrl = await page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="slide-canvas"]');
      return canvas ? canvas.toDataURL("image/png") : null;
    });

    let mismatchRatio: number | undefined;
    let mismatchPixels: number | undefined;
    let aaTolerantPixels: number | undefined;
    let aaTolerantRatio: number | undefined;
    let structuralPixels: number | undefined;
    let structuralRatio: number | undefined;
    let totalPixels: number | undefined;
    let reference: string | undefined;
    const refFile = refByNumber.get(n);

    if (oursDataUrl && refFile) {
      reference = refFile;
      const oursPng = PNG.sync.read(Buffer.from(oursDataUrl.split(",")[1]!, "base64"));
      let refPng = PNG.sync.read(readFileSync(join(refDir, refFile)));

      if (oursPng.width !== refPng.width || oursPng.height !== refPng.height) {
        // Only when comparing at a non-native --size: resize reference in browser.
        const refDataUrl = await page.evaluate(
          async ({ url, width, height }) => {
            try {
              const response = await fetch(url);
              if (!response.ok) return null;
              const bitmap = await createImageBitmap(await response.blob());
              const offscreen = new OffscreenCanvas(width, height);
              const g = offscreen.getContext("2d");
              if (!g) return null;
              g.imageSmoothingEnabled = true;
              g.imageSmoothingQuality = "high";
              g.drawImage(bitmap, 0, 0, width, height);
              bitmap.close();
              const blob = await offscreen.convertToBlob({ type: "image/png" });
              return await new Promise<string>((resolveData, rejectData) => {
                const reader = new FileReader();
                reader.onload = () => resolveData(String(reader.result));
                reader.onerror = () => rejectData(reader.error);
                reader.readAsDataURL(blob);
              });
            } catch {
              return null;
            }
          },
          {
            url: `/reference/${encodeURIComponent(refFile)}`,
            width: oursPng.width,
            height: oursPng.height,
          },
        );
        if (refDataUrl) {
          refPng = PNG.sync.read(Buffer.from(refDataUrl.split(",")[1]!, "base64"));
        }
      }

      if (oursPng.width === refPng.width && oursPng.height === refPng.height) {
        const width = oursPng.width;
        const height = oursPng.height;
        totalPixels = width * height;

        // Mask pass: exact set of strict-mismatched pixels.
        const mask = new PNG({ width, height });
        mismatchPixels = pixelmatch(
          oursPng.data,
          refPng.data,
          mask.data,
          width,
          height,
          { threshold: args.threshold, includeAA: false, diffMask: true },
        );
        mismatchRatio = mismatchPixels / totalPixels;

        const { structuralPixels: sp, maskedPixels } = structuralMismatch(
          oursPng.data,
          refPng.data,
          mask.data,
          width,
          height,
        );
        structuralPixels = sp;
        structuralRatio = sp / totalPixels;
        aaTolerantPixels = Math.max(0, (mismatchPixels ?? maskedPixels) - sp);
        aaTolerantRatio = aaTolerantPixels / totalPixels;

        // Visible diff: faded reference backdrop + red strict-mismatch mask.
        const diff = new PNG({ width, height });
        for (let i = 0; i < width * height; i++) {
          const o = i * 4;
          if (mask.data[o + 3]! > 0) {
            diff.data[o] = 255;
            diff.data[o + 1] = 0;
            diff.data[o + 2] = 0;
            diff.data[o + 3] = 255;
          } else {
            diff.data[o] = 255 - Math.round((255 - refPng.data[o]!) * 0.2);
            diff.data[o + 1] = 255 - Math.round((255 - refPng.data[o + 1]!) * 0.2);
            diff.data[o + 2] = 255 - Math.round((255 - refPng.data[o + 2]!) * 0.2);
            diff.data[o + 3] = 255;
          }
        }
        diffBuffers.set(n, PNG.sync.write(diff));
        oursBuffers.set(n, PNG.sync.write(oursPng));
      }
    }

    const report: SlideReport = {
      index: n,
      compared: mismatchRatio !== undefined,
      ...(reference ? { reference } : {}),
      ...(mismatchRatio !== undefined
        ? {
            mismatchRatio,
            mismatchPixels,
            aaTolerantRatio,
            structuralPixels,
            structuralRatio,
            totalPixels,
          }
        : {}),
      width: perf.width,
      height: perf.height,
      sceneMs: perf.sceneMs,
      renderMs: perf.renderMs,
      nodes: perf.nodes,
      textLines: perf.textLines,
      missingImages: perf.missingImages,
      warningCount: perf.warnings.length,
      warnings: perf.warnings,
    };
    reports.push(report);

    const strictText =
      mismatchRatio !== undefined ? `${(mismatchRatio * 100).toFixed(2)}%` : "no ref";
    const structText =
      structuralRatio !== undefined ? `${(structuralRatio * 100).toFixed(2)}%` : "–";
    const aaText =
      aaTolerantRatio !== undefined ? `${(aaTolerantRatio * 100).toFixed(2)}%` : "–";
    console.log(
      `[visual] slide ${n}: strict ${strictText} | structural ${structText} | aa-tolerant ${aaText} | scene ${fmt(perf.sceneMs, 2)}ms render ${fmt(perf.renderMs, 2)}ms | lines ${perf.textLines} warnings ${perf.warnings.length}`,
    );
  }

  const errors = await page.evaluate(() => window.__neoxmlHarness!.errors);
  // Close the 3000x1687 comparison page before benchmarking at 1280x720 so
  // the perf page gets a clean process/GPU-memory state.
  await page.close();

  // Perf benchmark on a fresh 1280x720 page so numbers stay comparable.
  let perfAll: unknown = null;
  let harnessMetrics: Record<string, unknown> = {};
  {
    const perfPage = await browser.newPage({
      viewport: { width: 1400, height: 950 },
      deviceScaleFactor: 1,
    });
    perfPage.on("pageerror", (err) => {
      pageErrors.push(String(err));
      console.error("[browser error]", err);
    });
    await perfPage.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await perfPage.evaluate(() => window.__neoxmlHarness!.ready);
    if (!args.skipPerf) {
      console.log("[perf] benchmarking all slides in a fresh SceneBuilder (1280×720)…");
      perfAll = await perfPage.evaluate(() => window.__neoxmlHarness!.renderAll());
      console.log("[perf] done");
    }
    harnessMetrics = await perfPage.evaluate(() => {
      const m = window.__neoxmlHarness!.metrics;
      return {
        targetWidth: m.targetWidth,
        scale: m.scale,
        fetchMs: m.fetchMs,
        fontsMs: m.fontsMs,
        openMs: m.openMs,
        timeToFirstSlideMs: m.timeToFirstSlideMs,
        slideCount: m.slideCount,
        slideSize: m.slideSize,
      };
    });
    await perfPage.close();
  }
  const allErrors = [...pageErrors, ...errors];
  if (allErrors.length) {
    console.error("[visual] errors:", allErrors);
    exitCode = 1;
  }

  const compared = reports.filter((r) => r.compared && r.mismatchRatio !== undefined);
  const ratios = compared.map((r) => r.mismatchRatio!);
  const structuralRatios = compared.map((r) => r.structuralRatio ?? 0);
  const worst = [...compared].sort((a, b) => b.mismatchRatio! - a.mismatchRatio!).slice(0, 12);
  const worstStructural = [...compared]
    .sort((a, b) => (b.structuralRatio ?? 0) - (a.structuralRatio ?? 0))
    .slice(0, 12);
  const best = [...compared].sort((a, b) => a.mismatchRatio! - b.mismatchRatio!).slice(0, 6);
  const thresholds = [0.005, 0.01, 0.02, 0.03, 0.05, 0.1, 0.2];
  const below = Object.fromEntries(
    thresholds.map((t) => [`below_${(t * 100).toFixed(1)}pct`, ratios.filter((r) => r < t).length]),
  );
  const structuralBelow = Object.fromEntries(
    thresholds.map((t) => [
      `below_${(t * 100).toFixed(1)}pct`,
      structuralRatios.filter((r) => r < t).length,
    ]),
  );

  // Save diff images for the worst N (or all with --all-diffs).
  const reportDir = join(dirname(args.out), "report");
  mkdirSync(reportDir, { recursive: true });
  const saveSet = args.allDiffs
    ? new Set(compared.map((r) => r.index))
    : new Set(worst.slice(0, 8).map((r) => r.index));
  for (const n of saveSet) {
    const diff = diffBuffers.get(n);
    if (diff) writeFileSync(join(reportDir, `diff-${n}.png`), diff);
    const ours = oursBuffers.get(n);
    if (ours) writeFileSync(join(reportDir, `ours-${n}.png`), ours);
  }

  const summary = {
    compared: compared.length,
    totalSlides: reports.length,
    compareDims,
    strict: {
      mean: mean(ratios),
      median: percentile(ratios, 0.5),
      p95: percentile(ratios, 0.95),
      worst: ratios.length ? Math.max(...ratios) : 0,
      best: ratios.length ? Math.min(...ratios) : 0,
      ...below,
    },
    structural: {
      mean: mean(structuralRatios),
      median: percentile(structuralRatios, 0.5),
      p95: percentile(structuralRatios, 0.95),
      worst: structuralRatios.length ? Math.max(...structuralRatios) : 0,
      ...structuralBelow,
    },
    aaTolerantMean: mean(compared.map((r) => r.aaTolerantRatio ?? 0)),
    missingImages: reports.flatMap((r) => r.missingImages),
    warningCount: reports.reduce((sum, r) => sum + r.warningCount, 0),
  };

  const report = {
    generatedAt: new Date().toISOString(),
    deck: args.deck ?? "../16-slides-compat/MAHC Template (1).pptx",
    diffThreshold: args.threshold,
    deckInfo,
    compareDims,
    harnessMetrics,
    perfAll,
    summary,
    worst: worst.map((r) => ({
      index: r.index,
      mismatchRatio: r.mismatchRatio,
      structuralRatio: r.structuralRatio,
      warnings: r.warnings.length,
    })),
    worstStructural: worstStructural.map((r) => ({
      index: r.index,
      mismatchRatio: r.mismatchRatio,
      structuralRatio: r.structuralRatio,
    })),
    best: best.map((r) => ({
      index: r.index,
      mismatchRatio: r.mismatchRatio,
      structuralRatio: r.structuralRatio,
    })),
    slides: reports,
    errors: allErrors,
  };
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(report, null, 2));

  console.log("\n[summary]");
  console.log(`  slides compared: ${summary.compared}/${reports.length} at ${compareDims.width}×${compareDims.height} (native reference PNG size)`);
  console.log(`  strict mismatch:     mean ${(summary.strict.mean * 100).toFixed(2)}% | median ${(summary.strict.median * 100).toFixed(2)}% | p95 ${(summary.strict.p95 * 100).toFixed(2)}% | worst ${(summary.strict.worst * 100).toFixed(2)}% | best ${(summary.strict.best * 100).toFixed(2)}%`);
  console.log(`  structural mismatch: mean ${(summary.structural.mean * 100).toFixed(2)}% | median ${(summary.structural.median * 100).toFixed(2)}% | p95 ${(summary.structural.p95 * 100).toFixed(2)}% | worst ${(summary.structural.worst * 100).toFixed(2)}%`);
  console.log(`  aa/subpixel-tolerant mean: ${(summary.aaTolerantMean * 100).toFixed(2)}% (strict minus structural)`);
  console.log(`  strict thresholds:     ${thresholds.map((t) => `<${(t * 100).toFixed(1)}%: ${below[`below_${(t * 100).toFixed(1)}pct`]}`).join(" | ")}`);
  console.log(`  structural thresholds: ${thresholds.map((t) => `<${(t * 100).toFixed(1)}%: ${structuralBelow[`below_${(t * 100).toFixed(1)}pct`]}`).join(" | ")}`);
  console.log(`  strict worst:     ${worst.slice(0, 8).map((r) => `#${r.index} ${(r.mismatchRatio! * 100).toFixed(1)}% (struct ${((r.structuralRatio ?? 0) * 100).toFixed(1)}%)`).join(", ")}`);
  console.log(`  structural worst: ${worstStructural.slice(0, 8).map((r) => `#${r.index} ${((r.structuralRatio ?? 0) * 100).toFixed(1)}%`).join(", ")}`);
  console.log(`  warnings: ${summary.warningCount}; missing images: ${summary.missingImages.length ? [...new Set(summary.missingImages)].join(", ") : "none"}`);
  console.log(`  report: ${resolve(args.out)}`);
  if (perfAll) {
    const p = perfAll as {
      slides: number;
      sceneTotalMs: number;
      renderTotalMs: number;
      totalMs: number;
      slidesPerSecond: number;
      avgTotalMs: number;
      p95TotalMs: number;
      imageLoadMs: number;
    };
    console.log(`  perf all (1280×720): ${p.slides} slides in ${p.sceneTotalMs}ms scene + ${p.renderTotalMs}ms render = ${p.totalMs}ms (${p.slidesPerSecond} slides/s, avg ${p.avgTotalMs.toFixed(2)}ms, p95 ${p.p95TotalMs.toFixed(2)}ms); images ${p.imageLoadMs}ms`);
  }
  console.log(`  first slide (open+parse+build+images+render, 1280×720): ${String(harnessMetrics.timeToFirstSlideMs)}ms (open ${String(harnessMetrics.openMs)}ms, fetch ${String(harnessMetrics.fetchMs)}ms, fonts ${String(harnessMetrics.fontsMs)}ms)`);
} finally {
  await browser.close();
  server.stop(true);
}

if (exitCode !== 0) process.exit(exitCode);
