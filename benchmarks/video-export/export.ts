/**
 * neoxml fixed-FPS video exporter (CLI).
 *
 * Pipeline:
 *   .pptx bytes
 *     -> headless Chromium page (bundled page.ts)
 *        -> Presentation.open + SceneBuilder/planExport
 *        -> renderExportFrame per frame -> PNG data URL
 *     -> frames/frame-00001.png ...
 *     -> ffmpeg (libx264, yuv420p, faststart) -> <out>.mp4
 *     -> ffprobe verification + result JSON
 *
 * Usage:
 *   bun run benchmarks/video-export/export.ts --deck <path.pptx> --out <file.mp4>
 *     [--fps 30] [--width 960 --height 540]
 *     [--default-slide-duration 2000] [--default-transition-duration 1000]
 *     [--keep-frames]
 *
 * Owned by benchmarks/video-export; does not modify the library or root
 * package.json.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExportPlan } from "../../packages/neoxml/src/export/plan.ts";
import type {
  VideoExportApi,
  VideoExportInitOptions,
  VideoExportStats,
  VideoExportTimings,
} from "./page.ts";

// ---------------------------------------------------------------------------
// Constants / defaults
// ---------------------------------------------------------------------------

const TOOL_NAME = "neoxml-video-export";
const RESULT_VERSION = 1;
const HERE = import.meta.dir;

const DEFAULT_FPS = 30;
const DEFAULT_WIDTH = 960;
const DEFAULT_HEIGHT = 540;
/** CLI default; note planExport's own built-in fallback is 3000 ms. */
const DEFAULT_SLIDE_DURATION_MS = 2000;
const DEFAULT_TRANSITION_DURATION_MS = 1000;

const BROWSER_LAUNCH_TIMEOUT_MS = 60_000;
const PAGE_LOAD_TIMEOUT_MS = 60_000;
const INIT_TIMEOUT_MS = 180_000;
const FRAME_TIMEOUT_MS = 60_000;
const FFPROBE_TIMEOUT_MS = 60_000;
const FFMPEG_TIMEOUT_MS = 15 * 60_000;

const USAGE = `Usage:
  bun run benchmarks/video-export/export.ts --deck <path.pptx> --out <file.mp4> [options]

Required:
  --deck <path>                       Input .pptx deck
  --out <path>                        Output .mp4 file

Options:
  --fps <n>                           Fixed output frame rate, integer 1..120 (default ${DEFAULT_FPS})
  --width <px>                        Output width, positive even integer (default ${DEFAULT_WIDTH})
  --height <px>                       Output height, positive even integer (default ${DEFAULT_HEIGHT})
  --default-slide-duration <ms>       Slide duration when the scene has no timeline duration
                                      (default ${DEFAULT_SLIDE_DURATION_MS}; planExport's own default is 3000)
  --default-transition-duration <ms>  Transition duration when no duration/speed is set
                                      (default ${DEFAULT_TRANSITION_DURATION_MS})
  --keep-frames                       Keep PNG frames in <out-without-extension>.frames/
                                      (and skip temp-dir cleanup)
  --no-transitions                    Hard cuts only (planExport includeTransitions: false)
  --result <path>                     Result JSON path (default <out-without-extension>.result.json)
  --frames-dir <path>                 Frame directory (default: <out-without-extension>.frames with
                                      --keep-frames, otherwise a fresh temp directory)
  --ffmpeg <path>                     ffmpeg executable (default: FFMPEG_PATH or ffmpeg on PATH)
  --ffprobe <path>                    ffprobe executable (default: FFPROBE_PATH or ffprobe on PATH)
  --chromium <path>                   Chromium/headless-shell executable (default: CHROMIUM_PATH or
                                      auto-detected Playwright cache; falls back to Playwright default)
  --help, -h                          Show this help
`;

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

interface CliOptions {
  deck: string;
  out: string;
  fps: number;
  width: number;
  height: number;
  defaultSlideDurationMs: number;
  defaultTransitionDurationMs: number;
  keepFrames: boolean;
  includeTransitions: boolean;
  result: string;
  framesDir?: string;
  ffmpeg?: string;
  ffprobe?: string;
  chromium?: string;
}

class UsageError extends Error {}

function parseFiniteNumber(flag: string, raw: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value)) {
    throw new UsageError(`${flag} expects a finite number (got "${raw}")`);
  }
  return value;
}

function parseInteger(flag: string, raw: string): number {
  const value = parseFiniteNumber(flag, raw);
  if (!Number.isInteger(value)) throw new UsageError(`${flag} expects an integer (got "${raw}")`);
  return value;
}

function parseArgs(argv: readonly string[]): CliOptions | null {
  const raw: {
    deck?: string;
    out?: string;
    fps: number;
    width: number;
    height: number;
    defaultSlideDurationMs: number;
    defaultTransitionDurationMs: number;
    keepFrames: boolean;
    includeTransitions: boolean;
    result?: string;
    framesDir?: string;
    ffmpeg?: string;
    ffprobe?: string;
    chromium?: string;
  } = {
    fps: DEFAULT_FPS,
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    defaultSlideDurationMs: DEFAULT_SLIDE_DURATION_MS,
    defaultTransitionDurationMs: DEFAULT_TRANSITION_DURATION_MS,
    keepFrames: false,
    includeTransitions: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    let arg = token;
    let inlineValue: string | undefined;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        inlineValue = arg.slice(eq + 1);
        arg = arg.slice(0, eq);
      }
    }
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`missing value for ${arg}`);
      i++;
      return next;
    };
    const rejectValue = (): void => {
      if (inlineValue !== undefined) throw new UsageError(`${arg} does not take a value`);
    };

    switch (arg) {
      case "--help":
      case "-h":
        return null;
      case "--deck":
        raw.deck = takeValue();
        break;
      case "--out":
        raw.out = takeValue();
        break;
      case "--fps":
        raw.fps = parseInteger(arg, takeValue());
        break;
      case "--width":
        raw.width = parseInteger(arg, takeValue());
        break;
      case "--height":
        raw.height = parseInteger(arg, takeValue());
        break;
      case "--default-slide-duration":
        raw.defaultSlideDurationMs = parseFiniteNumber(arg, takeValue());
        break;
      case "--default-transition-duration":
        raw.defaultTransitionDurationMs = parseFiniteNumber(arg, takeValue());
        break;
      case "--keep-frames":
        rejectValue();
        raw.keepFrames = true;
        break;
      case "--no-transitions":
        rejectValue();
        raw.includeTransitions = false;
        break;
      case "--result":
        raw.result = takeValue();
        break;
      case "--frames-dir":
        raw.framesDir = takeValue();
        break;
      case "--ffmpeg":
        raw.ffmpeg = takeValue();
        break;
      case "--ffprobe":
        raw.ffprobe = takeValue();
        break;
      case "--chromium":
        raw.chromium = takeValue();
        break;
      default:
        throw new UsageError(`unknown option "${arg}"`);
    }
  }

  if (raw.deck === undefined || raw.deck.trim() === "") throw new UsageError("--deck is required");
  if (raw.out === undefined || raw.out.trim() === "") throw new UsageError("--out is required");
  if (!Number.isInteger(raw.fps) || raw.fps < 1 || raw.fps > 120) {
    throw new UsageError(`--fps must be an integer in 1..120 (got ${raw.fps})`);
  }
  if (!Number.isInteger(raw.width) || raw.width <= 0) {
    throw new UsageError(`--width must be a positive integer (got ${raw.width})`);
  }
  if (!Number.isInteger(raw.height) || raw.height <= 0) {
    throw new UsageError(`--height must be a positive integer (got ${raw.height})`);
  }
  if (raw.width % 2 !== 0 || raw.height % 2 !== 0) {
    throw new UsageError(
      `--width and --height must be even for H.264 yuv420p output (got ${raw.width}x${raw.height})`,
    );
  }
  if (!(raw.defaultSlideDurationMs > 0)) {
    throw new UsageError("--default-slide-duration must be > 0 ms");
  }
  if (!(raw.defaultTransitionDurationMs > 0)) {
    throw new UsageError("--default-transition-duration must be > 0 ms");
  }

  const out = resolve(raw.out);
  const outExt = extname(out);
  const outStem = basename(out, outExt);
  const result = raw.result !== undefined ? resolve(raw.result) : join(dirname(out), `${outStem}.result.json`);
  const opts: CliOptions = {
    deck: resolve(raw.deck),
    out,
    fps: raw.fps,
    width: raw.width,
    height: raw.height,
    defaultSlideDurationMs: raw.defaultSlideDurationMs,
    defaultTransitionDurationMs: raw.defaultTransitionDurationMs,
    keepFrames: raw.keepFrames,
    includeTransitions: raw.includeTransitions,
    result,
  };
  if (raw.framesDir !== undefined) opts.framesDir = resolve(raw.framesDir);
  if (raw.ffmpeg !== undefined) opts.ffmpeg = raw.ffmpeg;
  if (raw.ffprobe !== undefined) opts.ffprobe = raw.ffprobe;
  if (raw.chromium !== undefined) opts.chromium = raw.chromium;
  return opts;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function log(message: string): void {
  console.log(message);
}

function quoteArg(arg: string): string {
  return /[\s"]/u.test(arg) ? JSON.stringify(arg) : arg;
}

function toPosixPath(p: string): string {
  return p.replace(/\\/gu, "/");
}

/** cwd-relative if inside the working directory, else absolute; forward slashes. */
function displayPath(p: string): string {
  const rel = relative(process.cwd(), p);
  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return toPosixPath(rel);
  return toPosixPath(p);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(error instanceof Error ? error : new Error(errorMessage(error)));
      },
    );
  });
}

interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
}

async function runProcess(
  cmd: string[],
  options: { label: string; timeoutMs: number; cwd?: string },
): Promise<ProcessResult> {
  log(`[step] ${options.label}: ${cmd.map(quoteArg).join(" ")}`);
  const started = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Process may already have exited.
    }
  }, options.timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const ms = performance.now() - started;
    if (timedOut) {
      throw new Error(
        `${options.label} timed out after ${options.timeoutMs}ms${stderr.trim() ? `: ${stderr.trim().slice(-2000)}` : ""}`,
      );
    }
    return { code: typeof code === "number" ? code : -1, stdout, stderr, ms };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// External tools: ffmpeg / ffprobe / Playwright / Chromium
// ---------------------------------------------------------------------------

interface ExecutablePick {
  path: string;
  source: string;
}

function locateFfmpeg(opts: CliOptions): ExecutablePick {
  const explicit = opts.ffmpeg ?? process.env.FFMPEG_PATH;
  if (explicit !== undefined && explicit.trim() !== "") {
    const resolved = resolve(explicit);
    if (!existsSync(resolved)) throw new Error(`ffmpeg not found at ${resolved} (from --ffmpeg/FFMPEG_PATH)`);
    return { path: resolved, source: "explicit" };
  }
  const which = Bun.which("ffmpeg");
  if (which !== null) return { path: which, source: "PATH" };
  throw new Error("ffmpeg not found on PATH; install ffmpeg or pass --ffmpeg <path> / set FFMPEG_PATH");
}

function locateFfprobe(opts: CliOptions): ExecutablePick | null {
  const explicit = opts.ffprobe ?? process.env.FFPROBE_PATH;
  if (explicit !== undefined && explicit.trim() !== "") {
    const resolved = resolve(explicit);
    if (!existsSync(resolved)) throw new Error(`ffprobe not found at ${resolved} (from --ffprobe/FFPROBE_PATH)`);
    return { path: resolved, source: "explicit" };
  }
  const which = Bun.which("ffprobe");
  if (which !== null) return { path: which, source: "PATH" };
  return null;
}

// Structural Playwright types (keeps this file free of `any`).
interface PlaywrightPage {
  setDefaultTimeout(ms: number): void;
  on(event: string, handler: (...args: unknown[]) => void): void;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  waitForFunction(
    fn: () => boolean,
    arg?: unknown,
    options?: { timeout?: number },
  ): Promise<unknown>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  close(): Promise<void>;
}

interface PlaywrightBrowser {
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
  version?(): string;
}

interface ChromiumLauncher {
  launch(options: { headless: boolean; executablePath?: string; args?: string[] }): Promise<PlaywrightBrowser>;
}

interface PlaywrightModule {
  chromium: ChromiumLauncher;
}

function asPlaywrightModule(value: unknown): PlaywrightModule | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const chromium = (value as { chromium?: unknown }).chromium;
  if (typeof chromium !== "object" || chromium === null) return undefined;
  const launch = (chromium as { launch?: unknown }).launch;
  if (typeof launch !== "function") return undefined;
  return value as PlaywrightModule;
}

async function loadPlaywright(): Promise<{ module: PlaywrightModule; spec: string }> {
  const specs: string[] = [];
  const envSpec = process.env.PLAYWRIGHT_MODULE;
  if (envSpec !== undefined && envSpec.trim() !== "") specs.push(envSpec);
  specs.push("playwright");
  for (const candidate of [
    join(HERE, "../../apps/harness/node_modules/playwright/index.mjs"),
    join(HERE, "../../node_modules/playwright/index.mjs"),
  ]) {
    if (existsSync(candidate)) specs.push(pathToFileURL(candidate).href);
  }
  const failures: string[] = [];
  for (const spec of specs) {
    try {
      const imported: unknown = await import(spec);
      const mod = asPlaywrightModule(imported);
      if (mod !== undefined) return { module: mod, spec };
      failures.push(`${spec}: module has no chromium.launch`);
    } catch (error) {
      failures.push(`${spec}: ${errorMessage(error)}`);
    }
  }
  throw new Error(
    `Playwright is not available. Run "bun install" in the repo (harness workspace provides playwright) or set PLAYWRIGHT_MODULE. Tried: ${failures.join(" | ")}`,
  );
}

function revisionNumber(dirName: string): number {
  const match = /-(\d+)$/u.exec(dirName);
  return match?.[1] !== undefined ? Number(match[1]) : -1;
}

/**
 * Resolves a Chromium headless-shell executable:
 *   --chromium > CHROMIUM_PATH / PLAYWRIGHT_CHROMIUM_EXECUTABLE >
 *   newest chromium_headless_shell-* in the Playwright browser cache >
 *   undefined (let Playwright pick its own bundled browser).
 */
function findChromiumExecutable(explicit: string | undefined): { path?: string; source: string } {
  const fromEnv = process.env.CHROMIUM_PATH ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const requested = explicit ?? (fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv : undefined);
  if (requested !== undefined) {
    const resolved = resolve(requested);
    if (!existsSync(resolved)) {
      throw new Error(`Chromium executable not found at ${resolved} (from --chromium/CHROMIUM_PATH)`);
    }
    return { path: resolved, source: explicit !== undefined ? "--chromium" : "env" };
  }

  const roots: string[] = [];
  const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (browsersPath !== undefined && browsersPath.trim() !== "") roots.push(browsersPath);
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData !== undefined && localAppData.trim() !== "") {
    roots.push(join(localAppData, "ms-playwright"));
  }
  roots.push(join(homedir(), ".cache", "ms-playwright"));
  roots.push(join(homedir(), "Library", "Caches", "ms-playwright"));

  const layouts: Array<[string, string]> = [
    ["chrome-headless-shell-win64", "chrome-headless-shell.exe"],
    ["chrome-headless-shell-linux64", "chrome-headless-shell"],
    ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
    ["chrome-headless-shell-mac-x64", "chrome-headless-shell"],
  ];

  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    const shells = entries
      .filter((entry) => entry.startsWith("chromium_headless_shell-"))
      .sort((a, b) => revisionNumber(b) - revisionNumber(a));
    for (const dir of shells) {
      for (const [folder, file] of layouts) {
        const candidate = join(root, dir, folder, file);
        if (existsSync(candidate)) return { path: candidate, source: `cache (${displayPath(root)})` };
      }
    }
  }
  return { source: "Playwright default" };
}

// ---------------------------------------------------------------------------
// ffprobe parsing / verification
// ---------------------------------------------------------------------------

interface FfprobeStream {
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  nb_read_frames?: string;
  duration?: string;
}

interface FfprobeFormat {
  format_name?: string;
  duration?: string;
  size?: string;
  bit_rate?: string;
}

interface FfprobeJson {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

interface ProbeSummary {
  codec?: string;
  profile?: string;
  width?: number;
  height?: number;
  pixFmt?: string;
  rFrameRate?: string;
  avgFrameRate?: string;
  frameCount?: number;
  streamDurationSec?: number;
  formatDurationSec?: number;
  sizeBytes?: number;
  bitRate?: number;
  formatName?: string;
}

function parseRational(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  const num = Number(trimmed.slice(0, slash));
  const den = Number(trimmed.slice(slash + 1));
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return undefined;
  return num / den;
}

function parseFinite(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function summarizeProbe(json: FfprobeJson): ProbeSummary {
  const stream = json.streams?.[0];
  const format = json.format;
  const summary: ProbeSummary = {};
  if (stream !== undefined) {
    if (stream.codec_name !== undefined) summary.codec = stream.codec_name;
    if (stream.profile !== undefined) summary.profile = stream.profile;
    if (typeof stream.width === "number") summary.width = stream.width;
    if (typeof stream.height === "number") summary.height = stream.height;
    if (stream.pix_fmt !== undefined) summary.pixFmt = stream.pix_fmt;
    if (stream.r_frame_rate !== undefined) summary.rFrameRate = stream.r_frame_rate;
    if (stream.avg_frame_rate !== undefined) summary.avgFrameRate = stream.avg_frame_rate;
    const frames = parseFinite(stream.nb_read_frames);
    if (frames !== undefined) summary.frameCount = Math.round(frames);
    const streamDuration = parseFinite(stream.duration);
    if (streamDuration !== undefined) summary.streamDurationSec = streamDuration;
  }
  if (format !== undefined) {
    const duration = parseFinite(format.duration);
    if (duration !== undefined) summary.formatDurationSec = duration;
    const size = parseFinite(format.size);
    if (size !== undefined) summary.sizeBytes = size;
    const bitRate = parseFinite(format.bit_rate);
    if (bitRate !== undefined) summary.bitRate = bitRate;
    if (format.format_name !== undefined) summary.formatName = format.format_name;
  }
  return summary;
}

interface VerificationChecks {
  codecH264: boolean;
  pixelFormatYuv420p: boolean;
  dimensions: boolean;
  frameCount: boolean;
  frameRate: boolean;
  duration: boolean;
}

interface Verification {
  ok: boolean;
  expected: {
    codec: string;
    pixFmt: string;
    width: number;
    height: number;
    fps: number;
    frames: number;
    durationMs: number;
    containerDurationMs: number;
  };
  probed: ProbeSummary;
  checks: VerificationChecks;
}

function buildVerification(plan: ExportPlan, probed: ProbeSummary): Verification {
  const expectedContainerMs = (plan.totalFrames * 1000) / plan.fps;
  const rFps = parseRational(probed.rFrameRate);
  const avgFps = parseRational(probed.avgFrameRate);
  const fpsOk =
    rFps !== undefined &&
    avgFps !== undefined &&
    Math.abs(rFps - plan.fps) < 0.01 &&
    Math.abs(avgFps - plan.fps) < 0.01;
  const durationToleranceSec = Math.max(0.05, 1 / plan.fps);
  const probedDurationSec = probed.formatDurationSec ?? probed.streamDurationSec;
  const durationOk =
    probedDurationSec !== undefined &&
    Math.abs(probedDurationSec - expectedContainerMs / 1000) <= durationToleranceSec;
  const checks: VerificationChecks = {
    codecH264: probed.codec === "h264",
    pixelFormatYuv420p: probed.pixFmt === "yuv420p",
    dimensions: probed.width === plan.width && probed.height === plan.height,
    frameCount: probed.frameCount === plan.totalFrames,
    frameRate: fpsOk,
    duration: durationOk,
  };
  return {
    ok: Object.values(checks).every(Boolean),
    expected: {
      codec: "h264",
      pixFmt: "yuv420p",
      width: plan.width,
      height: plan.height,
      fps: plan.fps,
      frames: plan.totalFrames,
      durationMs: plan.totalDurationMs,
      containerDurationMs: expectedContainerMs,
    },
    probed,
    checks,
  };
}

function verificationFailures(v: Verification): string[] {
  const failed: string[] = [];
  if (!v.checks.codecH264) failed.push(`codec ${v.probed.codec ?? "?"} != h264`);
  if (!v.checks.pixelFormatYuv420p) failed.push(`pix_fmt ${v.probed.pixFmt ?? "?"} != yuv420p`);
  if (!v.checks.dimensions) failed.push(`size ${v.probed.width ?? "?"}x${v.probed.height ?? "?"} != ${v.expected.width}x${v.expected.height}`);
  if (!v.checks.frameCount) failed.push(`frames ${v.probed.frameCount ?? "?"} != ${v.expected.frames}`);
  if (!v.checks.frameRate) failed.push(`frame rate r=${v.probed.rFrameRate ?? "?"} avg=${v.probed.avgFrameRate ?? "?"} != ${v.expected.fps}`);
  if (!v.checks.duration) {
    failed.push(`duration ${v.probed.formatDurationSec ?? v.probed.streamDurationSec ?? "?"}s != ${(v.expected.containerDurationMs / 1000).toFixed(3)}s`);
  }
  return failed;
}

// ---------------------------------------------------------------------------
// Result JSON shape
// ---------------------------------------------------------------------------

interface ExportResult {
  tool: string;
  version: number;
  generatedAt: string;
  deck: {
    path: string;
    bytes: number;
    sha256: string;
    slides: number;
  };
  out: {
    path: string;
    bytes: number;
    container: string;
  };
  fps: number;
  width: number;
  height: number;
  frames: number;
  durationMs: number;
  bytes: number;
  encodeMs: number;
  renderMs: number;
  totalMs: number;
  options: {
    fps: number;
    width: number;
    height: number;
    defaultSlideDurationMs: number;
    defaultTransitionDurationMs: number;
    includeTransitions: boolean;
    keepFrames: boolean;
  };
  tools: {
    ffmpeg: ExecutablePick;
    ffprobe: ExecutablePick | null;
    playwright: string;
    chromium: { path?: string; source: string; version?: string };
  };
  plan: {
    fps: number;
    width: number;
    height: number;
    totalFrames: number;
    totalDurationMs: number;
    slideIndices: number[];
    segments: ExportPlan["segments"];
  };
  scenes: VideoExportStats["scenes"];
  render: {
    framesRendered: number;
    framesWritten: number;
    nonExactFrames: number;
    framesKept: boolean;
    framesDir?: string;
  };
  timings: {
    bundleMs: number;
    browserLaunchMs: number;
    pageLoadMs: number;
    pageInitMs: number;
    renderMs: number;
    encodeMs: number;
    probeMs: number;
    totalMs: number;
    page: VideoExportTimings;
  };
  ffprobe: {
    raw: FfprobeJson;
    summary: ProbeSummary;
  } | null;
  verification: Verification | null;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Export pipeline
// ---------------------------------------------------------------------------

function describePlan(plan: ExportPlan): void {
  log(`[plan] slides=${plan.slideIndices.length} fps=${plan.fps} size=${plan.width}x${plan.height} frames=${plan.totalFrames} durationMs=${plan.totalDurationMs}`);
  plan.segments.forEach((segment, index) => {
    const label =
      segment.kind === "transition"
        ? `transition ${segment.fromSlideIndex ?? "?"} -> ${segment.slideIndex} (${segment.transitionKind ?? "unknown"})`
        : `slide ${segment.slideIndex}`;
    const endFrame = segment.startFrame + segment.frameCount;
    log(
      `[plan]   #${index + 1} ${label}: ${segment.durationMs}ms frames [${segment.startFrame}, ${endFrame}) = ${segment.frameCount}`,
    );
  });
}

function buildResultWarnings(pageStats: VideoExportStats, extra: string[]): string[] {
  const warnings: string[] = [];
  for (const message of pageStats.warnings) warnings.push(message);
  for (const failure of pageStats.scenes.imageFailures) {
    warnings.push(`slide ${failure.slideIndex}: failed to load image part "${failure.part}": ${failure.error}`);
  }
  for (const message of extra) warnings.push(message);
  return [...new Set(warnings)];
}

async function exportVideo(opts: CliOptions): Promise<ExportResult> {
  const totalStart = performance.now();
  const warnings: string[] = [];

  // --- Validate inputs / locate tools -------------------------------------
  if (!existsSync(opts.deck)) throw new Error(`deck not found: ${opts.deck}`);
  if (!statSync(opts.deck).isFile()) throw new Error(`deck path is not a file: ${opts.deck}`);
  const deckBytes = readFileSync(opts.deck);
  if (deckBytes.length === 0) throw new Error(`deck file is empty: ${opts.deck}`);
  const deckSha = createHash("sha256").update(deckBytes).digest("hex");

  const ffmpeg = locateFfmpeg(opts);
  const ffprobe = locateFfprobe(opts);
  if (ffprobe === null) warnings.push("ffprobe not found on PATH; skipped output verification");
  const chromiumPick = findChromiumExecutable(opts.chromium);

  // --- Paths / work dirs ---------------------------------------------------
  const out = opts.out;
  const outDir = dirname(out);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(dirname(opts.result), { recursive: true });
  const outExt = extname(out);
  const outStem = basename(out, outExt);
  const partialOut = join(outDir, `.${outStem}.partial-${process.pid}.mp4`);

  // --- Bundle the browser client ------------------------------------------
  log("[step] bundling browser client (Bun.build, target=browser)");
  const bundleStart = performance.now();
  const build = await Bun.build({
    entrypoints: [join(HERE, "page.ts")],
    target: "browser",
    format: "esm",
    minify: false,
    sourcemap: "none",
  });
  if (!build.success) {
    const details = build.logs
      .map((entry) => `${entry.level}: ${entry.message}`)
      .join("\n");
    throw new Error(`failed to bundle page.ts\n${details}`);
  }
  const clientOutput = build.outputs[0];
  if (clientOutput === undefined) throw new Error("Bun.build produced no client output");
  const clientJs = await clientOutput.text();
  const bundleMs = performance.now() - bundleStart;
  log(`[done] bundled browser client (${clientJs.length} bytes) in ${bundleMs.toFixed(0)}ms`);

  // --- Frame/work directories ----------------------------------------------
  let framesDir: string;
  let tempWorkRoot: string | null = null;
  if (opts.framesDir !== undefined) {
    framesDir = opts.framesDir;
  } else if (opts.keepFrames) {
    framesDir = join(outDir, `${outStem}.frames`);
  } else {
    tempWorkRoot = mkdtempSync(join(tmpdir(), "neoxml-video-export-"));
    framesDir = join(tempWorkRoot, "frames");
  }
  if (tempWorkRoot === null) {
    // Start from a clean kept frame directory so stale frames cannot leak in.
    rmSync(framesDir, { recursive: true, force: true });
  }
  mkdirSync(framesDir, { recursive: true });

  // --- Local HTTP server ---------------------------------------------------
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>neoxml video export</title>
<style>html,body{margin:0;padding:0;background:#111}canvas{display:block}</style>
</head>
<body>
<div id="stage"></div>
<script type="module" src="/client.js"></script>
</body>
</html>`;
  const deckMime = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/") {
        return new Response(html, {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (url.pathname === "/client.js") {
        return new Response(clientJs, {
          headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (url.pathname === "/deck.pptx") {
        return new Response(deckBytes, {
          headers: { "content-type": deckMime, "content-length": String(deckBytes.length), "cache-control": "no-store" },
        });
      }
      if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
      return new Response("not found", { status: 404 });
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  let browser: PlaywrightBrowser | undefined;
  let page: PlaywrightPage | undefined;
  let renderedFrames = 0;
  let succeeded = false;
  let renderMs = 0;
  let encodeMs = 0;
  let probeMs = 0;
  let browserLaunchMs = 0;
  let pageLoadMs = 0;
  let pageInitMs = 0;
  let pageStats: VideoExportStats | undefined;

  try {
    // --- Launch Chromium / open page --------------------------------------
    const playwright = await loadPlaywright();
    log(`[step] loaded Playwright from ${playwright.spec}`);
    log(
      `[step] launching headless Chromium (${chromiumPick.path !== undefined ? `${displayPath(chromiumPick.path)} [${chromiumPick.source}]` : chromiumPick.source})`,
    );
    const launchStart = performance.now();
    const launchOptions: { headless: boolean; executablePath?: string; args?: string[] } = {
      headless: true,
      args: ["--hide-scrollbars", "--mute-audio", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
    };
    if (chromiumPick.path !== undefined) launchOptions.executablePath = chromiumPick.path;
    browser = await withTimeout(playwright.module.chromium.launch(launchOptions), BROWSER_LAUNCH_TIMEOUT_MS, "Chromium launch");
    browserLaunchMs = performance.now() - launchStart;
    const versionText = typeof browser.version === "function" ? browser.version() : undefined;
    log(`[done] Chromium launched in ${browserLaunchMs.toFixed(0)}ms${versionText !== undefined ? ` (version ${versionText})` : ""}`);

    const loadStart = performance.now();
    page = await withTimeout(browser.newPage(), 30_000, "new page");
    page.setDefaultTimeout(120_000);
    page.on("pageerror", (error: unknown) => {
      console.error(`[browser error] ${errorMessage(error)}`);
    });
    await withTimeout(
      page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: PAGE_LOAD_TIMEOUT_MS }),
      PAGE_LOAD_TIMEOUT_MS + 5_000,
      "page navigation",
    );
    await withTimeout(
      page.waitForFunction(
        () => {
          const api = (globalThis as unknown as { __neoxmlExport?: { init?: unknown } }).__neoxmlExport;
          return api !== undefined && typeof api.init === "function";
        },
        undefined,
        { timeout: PAGE_LOAD_TIMEOUT_MS },
      ),
      PAGE_LOAD_TIMEOUT_MS + 5_000,
      "browser client load",
    );
    pageLoadMs = performance.now() - loadStart;

    // --- Plan + build render scenes in the page ---------------------------
    const initOptions: VideoExportInitOptions = {
      deckUrl: `${baseUrl}/deck.pptx?v=${deckSha.slice(0, 12)}`,
      fps: opts.fps,
      width: opts.width,
      height: opts.height,
      defaultSlideDurationMs: opts.defaultSlideDurationMs,
      defaultTransitionDurationMs: opts.defaultTransitionDurationMs,
    };
    if (!opts.includeTransitions) initOptions.includeTransitions = false;

    log(`[step] opening deck and planning export in browser (fps=${opts.fps}, size=${opts.width}x${opts.height})`);
    const initStart = performance.now();
    const initStats = await withTimeout(
      page.evaluate(
        (options: VideoExportInitOptions) =>
          (globalThis as unknown as { __neoxmlExport: VideoExportApi }).__neoxmlExport.init(options),
        initOptions,
      ),
      INIT_TIMEOUT_MS,
      "browser export init",
    );
    pageInitMs = performance.now() - initStart;
    const plan = initStats.plan;
    describePlan(plan);
    log(
      `[done] browser init in ${pageInitMs.toFixed(0)}ms (open=${initStats.timings.presentationOpenMs.toFixed(0)}ms, metaScenes=${initStats.timings.metaScenesBuildMs.toFixed(0)}ms, plan=${initStats.timings.planMs.toFixed(1)}ms)`,
    );
    if (plan.totalFrames <= 0) throw new Error("plan has no frames to render");

    // --- Render frames -----------------------------------------------------
    log(`[step] rendering ${plan.totalFrames} frames into ${displayPath(framesDir)}`);
    const renderStart = performance.now();
    let lastLog = renderStart;
    let firstFrameMs = 0;
    for (let frameIndex = 0; frameIndex < plan.totalFrames; frameIndex++) {
      const frameStart = performance.now();
      const dataUrl = await withTimeout(
        page.evaluate(
          (index: number) =>
            (globalThis as unknown as { __neoxmlExport: VideoExportApi }).__neoxmlExport.renderFrame(index),
          frameIndex,
        ),
        FRAME_TIMEOUT_MS,
        `frame ${frameIndex}`,
      );
      if (frameIndex === 0) firstFrameMs = performance.now() - frameStart;
      const prefix = "data:image/png;base64,";
      if (typeof dataUrl !== "string" || !dataUrl.startsWith(prefix)) {
        throw new Error(`frame ${frameIndex}: browser returned an invalid PNG data URL`);
      }
      const bytes = Buffer.from(dataUrl.slice(prefix.length), "base64");
      if (
        bytes.length < 8 ||
        bytes[0] !== 0x89 ||
        bytes[1] !== 0x50 ||
        bytes[2] !== 0x4e ||
        bytes[3] !== 0x47
      ) {
        throw new Error(`frame ${frameIndex}: decoded bytes are not a PNG (got ${bytes.length} bytes)`);
      }
      const frameName = `frame-${String(frameIndex + 1).padStart(5, "0")}.png`;
      writeFileSync(join(framesDir, frameName), bytes);
      renderedFrames = frameIndex + 1;

      const now = performance.now();
      if (frameIndex === 0 || frameIndex === plan.totalFrames - 1 || now - lastLog >= 2000) {
        const elapsedMs = now - renderStart;
        const avgMs = elapsedMs / renderedFrames;
        const remaining = plan.totalFrames - renderedFrames;
        const etaSec = (remaining * avgMs) / 1000;
        const pct = ((renderedFrames / plan.totalFrames) * 100).toFixed(1);
        log(
          `[render] ${renderedFrames}/${plan.totalFrames} (${pct}%) elapsed=${(elapsedMs / 1000).toFixed(1)}s avg=${avgMs.toFixed(1)}ms/frame eta=${etaSec.toFixed(1)}s`,
        );
        lastLog = now;
      }
    }
    renderMs = performance.now() - renderStart;
    log(
      `[done] rendered ${renderedFrames} frames in ${(renderMs / 1000).toFixed(2)}s (${(renderMs / renderedFrames).toFixed(1)}ms/frame avg, first frame ${firstFrameMs.toFixed(0)}ms incl. scene build)`,
    );

    // --- Fetch page stats, close browser + server before encoding ----------
    pageStats = await withTimeout(
      page.evaluate(() =>
        (globalThis as unknown as { __neoxmlExport: VideoExportApi }).__neoxmlExport.getStats(),
      ),
      30_000,
      "browser stats",
    );
    if (pageStats.render.framesRendered !== plan.totalFrames) {
      throw new Error(
        `browser rendered ${pageStats.render.framesRendered} frames but plan expects ${plan.totalFrames}`,
      );
    }
    log(
      `[done] page stats: scenes built=${pageStats.scenes.builtSlides.length}/${pageStats.scenes.slideCount}, images loaded=${pageStats.scenes.imagesLoaded}, image failures=${pageStats.scenes.imageFailures.length}, non-exact frames=${pageStats.render.nonExactFrames}`,
    );
    for (const warning of pageStats.warnings) log(`[warn] ${warning}`);

    await page.close().catch(() => undefined);
    page = undefined;
    await browser.close();
    browser = undefined;
    server.stop(true);
    log("[done] closed browser page, Chromium and local server");

    // --- Encode with ffmpeg ------------------------------------------------
    const inputPattern = join(framesDir, "frame-%05d.png");
    const ffmpegArgs = [
      "-y",
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-framerate",
      String(plan.fps),
      "-start_number",
      "1",
      "-i",
      inputPattern,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      partialOut,
    ];
    const encode = await runProcess([ffmpeg.path, ...ffmpegArgs], {
      label: "encoding H.264 MP4 with ffmpeg",
      timeoutMs: FFMPEG_TIMEOUT_MS,
    });
    encodeMs = encode.ms;
    if (encode.code !== 0) {
      throw new Error(
        `ffmpeg exited with code ${encode.code}${encode.stderr.trim() ? `: ${encode.stderr.trim().slice(-3000)}` : ""}`,
      );
    }
    log(`[done] ffmpeg encoded in ${(encodeMs / 1000).toFixed(2)}s (${displayPath(out)} pending verification)`);

    // --- ffprobe verification ---------------------------------------------
    let ffprobeRaw: FfprobeJson | null = null;
    let probeSummary: ProbeSummary | null = null;
    let verification: Verification | null = null;
    if (ffprobe !== null) {
      const probeStart = performance.now();
      const probeArgs = [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-count_frames",
        "-show_entries",
        "stream=codec_name,profile,width,height,pix_fmt,r_frame_rate,avg_frame_rate,nb_read_frames,duration:format=duration,size,bit_rate,format_name",
        "-of",
        "json",
        partialOut,
      ];
      const probe = await runProcess([ffprobe.path, ...probeArgs], {
        label: "probing output with ffprobe",
        timeoutMs: FFPROBE_TIMEOUT_MS,
      });
      probeMs = performance.now() - probeStart;
      if (probe.code !== 0) {
        throw new Error(
          `ffprobe exited with code ${probe.code}${probe.stderr.trim() ? `: ${probe.stderr.trim().slice(-2000)}` : ""}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(probe.stdout);
      } catch (error) {
        throw new Error(`ffprobe returned invalid JSON: ${errorMessage(error)}`);
      }
      if (typeof parsed !== "object" || parsed === null) throw new Error("ffprobe returned unexpected JSON");
      ffprobeRaw = parsed as FfprobeJson;
      probeSummary = summarizeProbe(ffprobeRaw);
      verification = buildVerification(plan, probeSummary);
      log(
        `[probe] codec=${probeSummary.codec ?? "?"} profile=${probeSummary.profile ?? "?"} size=${probeSummary.width ?? "?"}x${probeSummary.height ?? "?"} pix_fmt=${probeSummary.pixFmt ?? "?"} r_frame_rate=${probeSummary.rFrameRate ?? "?"} avg_frame_rate=${probeSummary.avgFrameRate ?? "?"} frames=${probeSummary.frameCount ?? "?"} duration=${(probeSummary.formatDurationSec ?? probeSummary.streamDurationSec ?? Number.NaN).toFixed(3)}s format=${probeSummary.formatName ?? "?"} bit_rate=${probeSummary.bitRate ?? "?"}`,
      );
      if (!verification.ok) {
        const failures = verificationFailures(verification);
        throw new Error(`ffprobe verification failed: ${failures.join("; ")}`);
      }
      log("[done] ffprobe verification passed (h264/yuv420p, dimensions, frame count, frame rate, duration)");
    } else {
      log("[warn] ffprobe not available; skipped verification");
    }

    // --- Publish output ----------------------------------------------------
    rmSync(out, { recursive: true, force: true });
    renameSync(partialOut, out);
    const outBytes = statSync(out).size;
    succeeded = true;

    // --- Result JSON -------------------------------------------------------
    if (pageStats === undefined) throw new Error("internal: missing page stats");
    const totalMs = performance.now() - totalStart;
    const resultWarnings = buildResultWarnings(pageStats, warnings);
    for (const warning of warnings) log(`[warn] ${warning}`);

    const result: ExportResult = {
      tool: TOOL_NAME,
      version: RESULT_VERSION,
      generatedAt: new Date().toISOString(),
      deck: {
        path: displayPath(opts.deck),
        bytes: deckBytes.length,
        sha256: deckSha,
        slides: pageStats.scenes.slideCount,
      },
      out: {
        path: displayPath(out),
        bytes: outBytes,
        container: "mp4",
      },
      fps: plan.fps,
      width: plan.width,
      height: plan.height,
      frames: plan.totalFrames,
      durationMs: plan.totalDurationMs,
      bytes: outBytes,
      encodeMs: Math.round(encodeMs),
      renderMs: Math.round(renderMs),
      totalMs: Math.round(totalMs),
      options: {
        fps: opts.fps,
        width: opts.width,
        height: opts.height,
        defaultSlideDurationMs: opts.defaultSlideDurationMs,
        defaultTransitionDurationMs: opts.defaultTransitionDurationMs,
        includeTransitions: opts.includeTransitions,
        keepFrames: opts.keepFrames,
      },
      tools: {
        ffmpeg: { path: displayPath(ffmpeg.path), source: ffmpeg.source },
        ffprobe: ffprobe !== null ? { path: displayPath(ffprobe.path), source: ffprobe.source } : null,
        playwright: playwright.spec,
        chromium: {
          ...(chromiumPick.path !== undefined
            ? { path: displayPath(chromiumPick.path), source: chromiumPick.source }
            : { source: chromiumPick.source }),
          ...(versionText !== undefined ? { version: versionText } : {}),
        },
      },
      plan: {
        fps: plan.fps,
        width: plan.width,
        height: plan.height,
        totalFrames: plan.totalFrames,
        totalDurationMs: plan.totalDurationMs,
        slideIndices: plan.slideIndices,
        segments: plan.segments,
      },
      scenes: pageStats.scenes,
      render: {
        framesRendered: pageStats.render.framesRendered,
        framesWritten: renderedFrames,
        nonExactFrames: pageStats.render.nonExactFrames,
        framesKept: opts.keepFrames,
        ...(opts.keepFrames ? { framesDir: displayPath(framesDir) } : {}),
      },
      timings: {
        bundleMs: Math.round(bundleMs),
        browserLaunchMs: Math.round(browserLaunchMs),
        pageLoadMs: Math.round(pageLoadMs),
        pageInitMs: Math.round(pageInitMs),
        renderMs: Math.round(renderMs),
        encodeMs: Math.round(encodeMs),
        probeMs: Math.round(probeMs),
        totalMs: Math.round(totalMs),
        page: pageStats.timings,
      },
      ffprobe:
        ffprobeRaw !== null && probeSummary !== null
          ? { raw: ffprobeRaw, summary: probeSummary }
          : null,
      verification,
      warnings: resultWarnings,
    };
    writeFileSync(opts.result, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    log(`[done] wrote result JSON ${displayPath(opts.result)}`);
    log(
      `[done] exported ${displayPath(out)}: ${plan.totalFrames} frames, ${plan.width}x${plan.height} @ ${plan.fps}fps, ${(plan.totalDurationMs / 1000).toFixed(2)}s timeline, ${outBytes} bytes, encode=${(encodeMs / 1000).toFixed(2)}s render=${(renderMs / 1000).toFixed(2)}s total=${(totalMs / 1000).toFixed(2)}s`,
    );
    return result;
  } finally {
    // Never leave Chromium, the local server or a partial MP4 behind.
    if (page !== undefined) {
      await page.close().catch(() => undefined);
    }
    if (browser !== undefined) {
      const closing = browser;
      browser = undefined;
      await closing.close().catch(() => undefined);
    }
    server.stop(true);

    // Remove partial output on failure.
    if (existsSync(partialOut) && !succeeded) {
      rmSync(partialOut, { force: true });
    }

    // Frames cleanup: temp dirs always go unless kept; with --keep-frames the
    // frame directory stays whether or not the export succeeded.
    if (opts.keepFrames) {
      log(`[cleanup] frames kept in ${displayPath(framesDir)} (${renderedFrames} PNG files)`);
    } else if (tempWorkRoot !== null) {
      rmSync(tempWorkRoot, { recursive: true, force: true });
      if (!succeeded) log(`[cleanup] removed temporary work dir ${displayPath(tempWorkRoot)} (and its frames)`);
    } else if (opts.framesDir !== undefined) {
      rmSync(framesDir, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let opts: CliOptions | null;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`[error] ${error.message}\n`);
      console.error(USAGE);
      process.exitCode = 2;
      return;
    }
    throw error;
  }
  if (opts === null) {
    console.log(USAGE);
    return;
  }
  log(`[${TOOL_NAME}] deck=${displayPath(opts.deck)} out=${displayPath(opts.out)}`);
  try {
    const result = await exportVideo(opts);
    log(`[done] OK (${result.frames} frames, ${result.bytes} bytes)`);
  } catch (error) {
    console.error(`[error] ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
