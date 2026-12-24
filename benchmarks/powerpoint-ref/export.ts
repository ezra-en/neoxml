#!/usr/bin/env bun
/**
 * export.ts — PowerPoint COM reference capture for local/private fidelity QA.
 *
 * Captures:
 *   1. Static slide PNGs via PowerPoint COM Slide.Export (all or selected slides).
 *   2. A whole-deck reference video via Presentation.CreateVideo (async, polled), then
 *      extracts PNG frames on a fixed-fps time grid with ffmpeg (plus optional exact
 *      timestamps via --times).
 *
 * Outputs are local/private QA artifacts. Do NOT commit videos/frames (see .gitignore);
 * PowerPoint is not redistributable. See README.md for usage, schema and pitfalls.
 *
 * COM/interop logic lives in capture.ps1 (Windows PowerShell 5.1, STA). This file handles
 * CLI parsing, staging/temp dirs, ffmpeg invocation, PNG validation and capture.json.
 */
import { existsSync } from "node:fs";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

const TOOL_NAME = "benchmarks/powerpoint-ref/export.ts";
const TOOL_VERSION = "1.0.0";
const SCHEMA_VERSION = 1;

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;
const DEFAULT_FPS = 30;
const DEFAULT_SLIDE_DURATION_SEC = 2;
const DEFAULT_QUALITY = 85;
const DEFAULT_TIMEOUT_SEC = 180;
const DEFAULT_CONTAINER = "mp4";

const PS_STATIC_TIMEOUT_MS = 300_000;
const FFMPEG_TIMEOUT_MS = 300_000;

const PRESENTATION_EXTENSIONS = new Set([
  ".pptx",
  ".pptm",
  ".ppsx",
  ".ppsm",
  ".potx",
  ".potm",
  ".ppt",
  ".pps",
  ".pot",
]);

const USAGE = `PowerPoint COM reference capture (local/private fidelity QA)

Usage:
  bun run benchmarks/powerpoint-ref/export.ts --deck <file> --out <dir> [options]

Modes (default: both --static and --video):
  --static              Export static slide PNGs via PowerPoint Slide.Export
  --video               Render a whole-deck reference video via Presentation.CreateVideo
                        and extract PNG frames with ffmpeg

Options:
  --width <px>          Static PNG width (default ${DEFAULT_WIDTH})
  --height <px>         Static PNG height and video VertResolution (default ${DEFAULT_HEIGHT})
  --fps <n>             Video time grid / frame extraction fps (default ${DEFAULT_FPS})
  --slides <list>       Static slides only, e.g. 1,2 or 1-3 (video always renders whole deck)
  --times <list>        Extra video frames at exact timestamps in seconds, e.g. 0,0.5,1.25
  --default-slide-duration <sec>
                        Fallback duration for slides without timings (default ${DEFAULT_SLIDE_DURATION_SEC})
  --quality <1-100>     CreateVideo quality (default ${DEFAULT_QUALITY})
  --container <mp4|wmv> Video container (default ${DEFAULT_CONTAINER}; try wmv if mp4 encoding fails)
  --timeout <sec>       CreateVideo polling timeout (default ${DEFAULT_TIMEOUT_SEC})
  --keep-temp           Keep the temporary staging directory (for debugging)
  -h, --help            Show this help

Outputs in <dir> (owned by this tool; replaced on each successful run):
  capture.json          Metadata (deck sha256, PowerPoint version, frames, video info, warnings)
  static/slide-NNN.png  One PNG per captured slide
  reference.<container> Whole-deck PowerPoint video
  frames/frame_NNNNN.png  Extracted at k/fps seconds (frame 00001 ~= t=0)
  frames/t_NNNNNNms.png   Optional exact-timestamp frames from --times

Requires Windows, desktop Microsoft PowerPoint (COM), Windows PowerShell 5.1 (STA),
Bun, and ffmpeg on PATH (ffprobe optional; used when present).`;

class UsageError extends Error {}

interface Options {
  deck: string;
  out: string;
  staticFlag: boolean;
  videoFlag: boolean;
  width: number;
  widthExplicit: boolean;
  height: number;
  fps: number;
  slides: number[] | null;
  timesSec: number[];
  defaultSlideDurationSec: number;
  quality: number;
  timeoutSec: number;
  container: "mp4" | "wmv";
  keepTemp: boolean;
}

interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface ProcessOptions {
  cwd?: string;
  timeoutMs?: number;
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
}

interface PowerShellRun {
  lines: string[];
  stdout: string;
  stderr: string;
}

interface VideoProbe {
  codec: string | null;
  width: number;
  height: number;
  durationMs: number;
  nativeFps: number | null;
  nativeFrameCount: number | null;
  source: "ffprobe" | "ffmpeg";
}

interface PngInfo {
  width: number;
  height: number;
  bytes: number;
}

interface StaticFrame {
  slide: number;
  file: string;
  width: number;
  height: number;
  bytes: number;
}

interface VideoInfo {
  file: string;
  container: string;
  codec: string | null;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frameCount: number;
  frames: string[];
  times: Array<{ timeMs: number; file: string }>;
  bytes: number;
  native: {
    fps: number | null;
    frameCount: number | null;
    durationMs: number;
    width: number;
    height: number;
  };
  createVideo: {
    status: number;
    elapsedMs: number;
    vertResolution: number;
    fps: number;
    defaultSlideDurationSec: number;
    quality: number;
    useTimingsAndNarrations: boolean;
  };
}

interface PowerPointInfo {
  version: string;
  build: string;
  startedByTool: boolean;
  preexisting: boolean;
}

interface PSCommon {
  ok: boolean;
  mode: string;
  powerpointVersion: string;
  powerpointBuild: string;
  powerpointStartedByTool: boolean;
  powerpointPreexisting: boolean;
  slideCount: number;
  slideWidthPt: number;
  slideHeightPt: number;
}

interface PSStaticResult extends PSCommon {
  frames: Array<{ slide: number; file: string; bytes: number }>;
}

interface PSVideoResult extends PSCommon {
  video: {
    bytes: number;
    createVideoStatus: number;
    elapsedMs: number;
    fps: number;
    vertResolution: number;
    defaultSlideDurationSec: number;
    quality: number;
    useTimingsAndNarrations: boolean;
    timeoutSec: number;
  };
}

// ---------------------------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------------------------

function parsePositiveInt(flag: string, raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) throw new UsageError(`${flag} expects an integer, got "${raw}".`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`${flag} must be between ${min} and ${max}, got "${raw}".`);
  }
  return value;
}

function parseSlides(raw: string): number[] {
  const slides = new Set<number>();
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(token);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start < 1 || end < start) throw new UsageError(`Invalid --slides range "${token}".`);
      if (end - start > 9999) throw new UsageError(`--slides range "${token}" is too large.`);
      for (let n = start; n <= end; n++) slides.add(n);
    } else if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (n < 1) throw new UsageError(`--slides is 1-based; got "${token}".`);
      slides.add(n);
    } else {
      throw new UsageError(`Invalid --slides token "${token}". Use e.g. 1,2 or 1-3.`);
    }
  }
  if (slides.size === 0) throw new UsageError("--slides needs at least one slide number.");
  return [...slides].sort((a, b) => a - b);
}

function parseTimes(raw: string): number[] {
  const byMs = new Map<number, number>();
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (!/^\d+(\.\d+)?$/.test(token)) {
      throw new UsageError(`Invalid --times timestamp "${token}" (expected seconds >= 0, e.g. 0.5).`);
    }
    const seconds = Number(token);
    if (!Number.isFinite(seconds)) throw new UsageError(`Invalid --times timestamp "${token}".`);
    const ms = Math.round(seconds * 1000);
    if (!byMs.has(ms)) byMs.set(ms, seconds);
  }
  if (byMs.size === 0) throw new UsageError("--times needs at least one timestamp in seconds.");
  return [...byMs.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1]);
}

function parseArgs(argv: string[]): Options | "help" {
  let deck: string | null = null;
  let out: string | null = null;
  let staticFlag = false;
  let videoFlag = false;
  let width = DEFAULT_WIDTH;
  let widthExplicit = false;
  let height = DEFAULT_HEIGHT;
  let fps = DEFAULT_FPS;
  let slides: number[] | null = null;
  let timesSec: number[] = [];
  let defaultSlideDurationSec = DEFAULT_SLIDE_DURATION_SEC;
  let quality = DEFAULT_QUALITY;
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  let container: "mp4" | "wmv" = DEFAULT_CONTAINER;
  let keepTemp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "-h" || arg === "--help") return "help";
    if (!arg.startsWith("--")) throw new UsageError(`Unexpected argument "${arg}".`);
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const inlineValue = eq >= 0 ? arg.slice(eq + 1) : null;

    const takeValue = (): string => {
      if (inlineValue !== null) {
        if (inlineValue.length === 0) throw new UsageError(`${flag} requires a value.`);
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`${flag} requires a value.`);
      i++;
      return next;
    };

    switch (flag) {
      case "--static":
        if (inlineValue !== null) throw new UsageError("--static does not take a value.");
        staticFlag = true;
        break;
      case "--video":
        if (inlineValue !== null) throw new UsageError("--video does not take a value.");
        videoFlag = true;
        break;
      case "--keep-temp":
        if (inlineValue !== null) throw new UsageError("--keep-temp does not take a value.");
        keepTemp = true;
        break;
      case "--deck":
        deck = takeValue();
        break;
      case "--out":
        out = takeValue();
        break;
      case "--width":
        width = parsePositiveInt(flag, takeValue(), 16, 10000);
        widthExplicit = true;
        break;
      case "--height":
        height = parsePositiveInt(flag, takeValue(), 16, 10000);
        break;
      case "--fps":
        fps = parsePositiveInt(flag, takeValue(), 1, 120);
        break;
      case "--slides":
        slides = parseSlides(takeValue());
        break;
      case "--times":
        timesSec = parseTimes(takeValue());
        break;
      case "--default-slide-duration":
        defaultSlideDurationSec = parsePositiveInt(flag, takeValue(), 1, 3600);
        break;
      case "--quality":
        quality = parsePositiveInt(flag, takeValue(), 1, 100);
        break;
      case "--timeout":
        timeoutSec = parsePositiveInt(flag, takeValue(), 0, 86400);
        break;
      case "--container": {
        const value = takeValue().toLowerCase();
        if (value !== "mp4" && value !== "wmv") {
          throw new UsageError(`--container must be "mp4" or "wmv", got "${value}".`);
        }
        container = value;
        break;
      }
      default:
        throw new UsageError(`Unknown option "${flag}".`);
    }
  }

  if (!deck) throw new UsageError("--deck <file> is required.");
  if (!out) throw new UsageError("--out <dir> is required.");

  const anyModeSelected = staticFlag || videoFlag;
  const doStatic = anyModeSelected ? staticFlag : true;
  const doVideo = anyModeSelected ? videoFlag : true;
  if (timesSec.length > 0 && !doVideo) {
    throw new UsageError("--times requires video mode (do not combine with --static-only).");
  }

  return {
    deck,
    out,
    staticFlag: doStatic,
    videoFlag: doVideo,
    width,
    widthExplicit,
    height,
    fps,
    slides,
    timesSec,
    defaultSlideDurationSec,
    quality,
    timeoutSec,
    container,
    keepTemp,
  };
}

// ---------------------------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------------------------

function lastLines(lines: string[], count: number): string[] {
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-count);
}

async function runProcess(cmd: string[], opts: ProcessOptions = {}): Promise<ProcessResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new Error(
      `Failed to start ${cmd[0]}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (opts.timeoutMs && opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        // Process may have just exited; ignore.
      }
    }, opts.timeoutMs);
  }

  const consume = async (
    stream: ReadableStream<Uint8Array>,
    which: "stdout" | "stderr",
  ): Promise<string> => {
    const decoder = new TextDecoder();
    let text = "";
    let pending = "";
    for await (const chunk of stream) {
      const decoded = decoder.decode(chunk, { stream: true });
      text += decoded;
      if (opts.onLine) {
        pending += decoded;
        let nl = pending.indexOf("\n");
        while (nl >= 0) {
          const line = pending.slice(0, nl).replace(/\r$/, "");
          pending = pending.slice(nl + 1);
          opts.onLine(line, which);
          nl = pending.indexOf("\n");
        }
      }
    }
    const tail = decoder.decode();
    text += tail;
    if (opts.onLine) {
      pending += tail;
      if (pending.trim().length > 0) opts.onLine(pending.replace(/\r$/, ""), which);
    }
    return text;
  };

  const [stdout, stderr] = await Promise.all([
    consume(proc.stdout as ReadableStream<Uint8Array>, "stdout"),
    consume(proc.stderr as ReadableStream<Uint8Array>, "stderr"),
  ]);
  const exitCode = await proc.exited;
  if (timer) clearTimeout(timer);
  return { exitCode, stdout, stderr, timedOut };
}

async function runPowerShell(
  args: string[],
  opts: { cwd: string; timeoutMs: number; label: string },
): Promise<PowerShellRun> {
  const psExe = Bun.which("powershell.exe") ?? Bun.which("powershell");
  if (!psExe) {
    throw new Error(
      "Windows PowerShell (powershell.exe) was not found on PATH. This tool requires Windows with desktop PowerPoint installed.",
    );
  }
  const captureScript = join(import.meta.dir, "capture.ps1");
  if (!existsSync(captureScript)) throw new Error(`Missing COM helper script: ${captureScript}`);

  const cmd = [
    psExe,
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Sta",
    "-File",
    captureScript,
    ...args,
  ];
  const collected: string[] = [];
  const result = await runProcess(cmd, {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs,
    onLine: (line, stream) => {
      if (!line.trim()) return;
      collected.push(line);
      if (stream === "stderr") console.error(line);
      else console.log(line);
    },
  });

  if (result.timedOut) {
    throw new Error(
      `${opts.label} timed out after ${Math.round(opts.timeoutMs / 1000)} s; the PowerShell process was terminated. Run with --keep-temp and check for a stray POWERPNT.EXE.`,
    );
  }
  if (result.exitCode !== 0) {
    const allLines = [...result.stdout.split(/\r?\n/), ...result.stderr.split(/\r?\n/)];
    const errorLines = allLines.filter((line) => line.includes("[error]"));
    const detail = errorLines.length
      ? errorLines.join(" | ")
      : lastLines(allLines, 8).join(" | ") || `exit code ${result.exitCode}`;
    throw new Error(`${opts.label} failed: ${detail}`);
  }
  return { lines: collected, stdout: result.stdout, stderr: result.stderr };
}

function requireFfmpeg(): string {
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg) {
    throw new Error("ffmpeg was not found on PATH; it is required for --video frame extraction.");
  }
  return ffmpeg;
}

// ---------------------------------------------------------------------------------------------
// ffprobe / ffmpeg helpers
// ---------------------------------------------------------------------------------------------

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseRational(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (match) {
    const numerator = Number(match[1]);
    const denominator = Number(match[2]);
    return denominator > 0 && numerator > 0 ? numerator / denominator : null;
  }
  const plain = toFiniteNumber(trimmed);
  return plain !== null && plain > 0 ? plain : null;
}

async function probeVideo(videoPath: string): Promise<VideoProbe> {
  const ffprobe = Bun.which("ffprobe");
  if (ffprobe) {
    const probe = await runProcess(
      [
        ffprobe,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=codec_name,width,height,r_frame_rate,avg_frame_rate,nb_frames,duration:format=duration,size,format_name",
        "-of",
        "json",
        videoPath,
      ],
      { timeoutMs: 60_000 },
    );
    if (probe.exitCode === 0) {
      try {
        const data = JSON.parse(probe.stdout) as {
          streams?: Array<Record<string, unknown>>;
          format?: Record<string, unknown>;
        };
        const stream = data.streams?.[0];
        if (!stream) throw new Error("no video stream");
        const width = toFiniteNumber(stream.width);
        const height = toFiniteNumber(stream.height);
        const durationSec =
          toFiniteNumber(data.format?.duration) ?? toFiniteNumber(stream.duration);
        if (width === null || height === null || durationSec === null || width <= 0 || height <= 0) {
          throw new Error("incomplete ffprobe fields");
        }
        return {
          codec: typeof stream.codec_name === "string" ? stream.codec_name : null,
          width,
          height,
          durationMs: Math.round(durationSec * 1000),
          nativeFps: parseRational(stream.avg_frame_rate) ?? parseRational(stream.r_frame_rate),
          nativeFrameCount: toFiniteNumber(stream.nb_frames),
          source: "ffprobe",
        };
      } catch {
        // Fall through to ffmpeg -i parsing.
      }
    }
  }

  // Fallback: parse "ffmpeg -i <file>" banner output (ffmpeg always exits non-zero here).
  const ffmpeg = requireFfmpeg();
  const info = await runProcess([ffmpeg, "-hide_banner", "-i", videoPath], { timeoutMs: 60_000 });
  const text = `${info.stdout}\n${info.stderr}`;
  const durationMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  const videoMatch = /Stream #\d+:\d+[^\n]*Video:\s*([A-Za-z0-9_]+)[^\n]*?,\s*(\d{2,5})x(\d{2,5})/.exec(
    text,
  );
  const fpsMatch = /(\d+(?:\.\d+)?)\s*fps/.exec(text);
  if (!durationMatch || !videoMatch) {
    throw new Error(
      `Could not read video metadata with ffprobe or ffmpeg: ${lastLines(text.split(/\r?\n/), 6).join(" | ")}`,
    );
  }
  const durationSec =
    Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3]);
  return {
    codec: videoMatch[1] ?? null,
    width: Number(videoMatch[2]),
    height: Number(videoMatch[3]),
    durationMs: Math.round(durationSec * 1000),
    nativeFps: fpsMatch ? Number(fpsMatch[1]) : null,
    nativeFrameCount: null,
    source: "ffmpeg",
  };
}

async function extractFrames(
  videoPath: string,
  framesDir: string,
  fps: number,
  timesMs: number[],
  durationMs: number,
): Promise<{ frameFiles: string[]; times: Array<{ timeMs: number; file: string }> }> {
  const ffmpeg = requireFfmpeg();
  await mkdir(framesDir, { recursive: true });
  console.log(`[ffmpeg] extracting frames on a ${fps} fps grid ...`);
  const grid = await runProcess(
    [
      ffmpeg,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      videoPath,
      "-vf",
      `fps=${fps}`,
      "-start_number",
      "1",
      join(framesDir, "frame_%05d.png"),
    ],
    { timeoutMs: FFMPEG_TIMEOUT_MS },
  );
  if (grid.exitCode !== 0) {
    throw new Error(
      `ffmpeg frame extraction failed (exit ${grid.exitCode}): ${lastLines(grid.stderr.split(/\r?\n/), 6).join(" | ")}`,
    );
  }

  const names = (await readdir(framesDir))
    .filter((name) => /^frame_\d+\.png$/.test(name))
    .sort();
  if (names.length === 0) throw new Error("ffmpeg did not extract any frames from the video.");
  for (let i = 0; i < names.length; i++) {
    const expected = `frame_${String(i + 1).padStart(5, "0")}.png`;
    if (names[i] !== expected) {
      throw new Error(
        `Unexpected frame numbering from ffmpeg: expected ${expected}, found ${names[i]}.`,
      );
    }
  }
  const frameFiles = names.map((name) => `frames/${name}`);

  const timestampFiles: Array<{ timeMs: number; file: string }> = [];
  for (const ms of timesMs) {
    const seconds = ms / 1000;
    if (seconds > durationMs / 1000 + 0.0005) {
      throw new Error(
        `--times ${seconds}s is beyond the video duration (${(durationMs / 1000).toFixed(3)} s).`,
      );
    }
    const name = `t_${String(ms).padStart(6, "0")}ms.png`;
    const outFile = join(framesDir, name);
    // -ss after -i decodes from the start for frame-accurate output seeking; fine for short refs.
    const picked = await runProcess(
      [
        ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        videoPath,
        "-ss",
        seconds.toFixed(3),
        "-frames:v",
        "1",
        "-update",
        "1",
        outFile,
      ],
      { timeoutMs: 120_000 },
    );
    const pickedStat = await stat(outFile).catch(() => null);
    if (picked.exitCode !== 0 || !pickedStat || pickedStat.size <= 0) {
      throw new Error(
        `ffmpeg could not extract a frame at ${seconds}s (${lastLines(picked.stderr.split(/\r?\n/), 4).join(" | ") || "no frame produced"}).`,
      );
    }
    timestampFiles.push({ timeMs: ms, file: `frames/${name}` });
  }

  console.log(
    `[ffmpeg] extracted ${frameFiles.length} frame(s)${timestampFiles.length ? ` + ${timestampFiles.length} timestamp frame(s)` : ""}`,
  );
  return { frameFiles, times: timestampFiles };
}

// ---------------------------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------------------------

async function hashFile(path: string): Promise<{ sha256: string; bytes: number }> {
  const hasher = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  for await (const chunk of Bun.file(path).stream()) {
    const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBuffer);
    hasher.update(data);
    bytes += data.byteLength;
  }
  return { sha256: hasher.digest("hex"), bytes };
}

async function pngInfo(path: string): Promise<PngInfo> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`PNG not found: ${path}`);
  const head = new Uint8Array(await file.slice(0, 24).arrayBuffer());
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (head.length < 24 || signature.some((value, index) => head[index] !== value)) {
    throw new Error(`Not a valid PNG file: ${path}`);
  }
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  // Bytes 0-7: signature, 8-11: first chunk length, 12-15: "IHDR", 16-19: width, 20-23: height.
  if (view.getUint32(12) !== 0x49484452) throw new Error(`PNG is missing the IHDR chunk: ${path}`);
  return { width: view.getUint32(16), height: view.getUint32(20), bytes: file.size };
}

async function readJsonFile<T>(path: string): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(
      `PowerShell exited 0 but did not write its result file ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, "")) as T;
  } catch (error) {
    throw new Error(
      `Could not parse result JSON ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function movePath(src: string, dst: string): Promise<void> {
  await mkdir(dirname(dst), { recursive: true });
  try {
    await rename(src, dst);
  } catch {
    await cp(src, dst, { recursive: true, force: true });
    await rm(src, { recursive: true, force: true });
  }
}

async function integrateOutputs(params: {
  outDir: string;
  staticStage: string | null;
  videoStageFile: string | null;
  framesStage: string | null;
  capture: Record<string, unknown>;
}): Promise<void> {
  const { outDir } = params;
  await mkdir(outDir, { recursive: true });

  // Each run owns these names inside --out; clear previous tool-owned artifacts first so a
  // static-only run never leaves a stale reference video (or vice versa).
  await rm(join(outDir, "static"), { recursive: true, force: true });
  await rm(join(outDir, "frames"), { recursive: true, force: true });
  await rm(join(outDir, "reference.mp4"), { force: true });
  await rm(join(outDir, "reference.wmv"), { force: true });
  await rm(join(outDir, "capture.json"), { force: true });

  if (
    params.staticStage &&
    Array.isArray(params.capture.staticFrames) &&
    params.capture.staticFrames.length > 0
  ) {
    await movePath(params.staticStage, join(outDir, "static"));
  }
  const video = params.capture.video as VideoInfo | null;
  if (params.videoStageFile && video) {
    await movePath(params.videoStageFile, join(outDir, video.file));
  }
  if (params.framesStage && video) {
    await movePath(params.framesStage, join(outDir, "frames"));
  }
  await writeFile(
    join(outDir, "capture.json"),
    `${JSON.stringify(params.capture, null, 2)}\n`,
    "utf8",
  );
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  let opts: Options;
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed === "help") {
      console.log(USAGE);
      return 0;
    }
    opts = parsed;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`[usage] ${error.message}`);
      console.error("Run with --help for usage.");
      return 2;
    }
    throw error;
  }

  const doStatic = opts.staticFlag;
  const doVideo = opts.videoFlag;

  // ---- Preconditions ------------------------------------------------------------------
  if (process.platform !== "win32") {
    throw new Error(
      "PowerPoint COM capture only runs on Windows with desktop Microsoft PowerPoint installed.",
    );
  }
  if (!Bun.which("powershell.exe") && !Bun.which("powershell")) {
    throw new Error("Windows PowerShell (powershell.exe) was not found on PATH.");
  }
  const deckAbs = resolve(opts.deck);
  const deckStat = await stat(deckAbs).catch(() => null);
  if (!deckStat || !deckStat.isFile()) throw new Error(`Deck not found or not a file: ${opts.deck}`);
  const deckExt = extname(deckAbs).toLowerCase();
  if (!PRESENTATION_EXTENSIONS.has(deckExt)) {
    throw new Error(
      `Unsupported presentation extension "${deckExt || "(none)"}" for ${opts.deck}. Expected one of: ${[...PRESENTATION_EXTENSIONS].join(", ")}.`,
    );
  }
  const outDir = resolve(opts.out);
  if (existsSync(outDir)) {
    const outStat = await stat(outDir);
    if (!outStat.isDirectory()) throw new Error(`--out exists but is not a directory: ${outDir}`);
  }
  if (doVideo) requireFfmpeg();
  if (opts.slides && doVideo && !doStatic) {
    console.warn(
      "[export][warn] --slides only filters static PNGs and is ignored in video-only mode (CreateVideo always renders the whole deck).",
    );
  }

  const { sha256: deckSha256, bytes: deckBytes } = await hashFile(deckAbs);
  console.log(
    `[export] deck: ${opts.deck} (${deckBytes} bytes, sha256 ${deckSha256.slice(0, 16)}…)`,
  );

  const warnings: string[] = [];
  const errors: string[] = [];

  if (opts.slides && doVideo && doStatic) {
    warnings.push(
      "--slides only filters static PNGs; PowerPoint CreateVideo always renders the whole deck.",
    );
  }

  // ---- Staging directory ---------------------------------------------------------------
  // Everything PowerPoint and ffmpeg touch lives in a temp staging directory; the deck is
  // copied there first (leaves the original untouched and strips Mark-of-the-Web), and results
  // are moved into --out only after capture succeeds.
  const stageDir = await mkdtemp(join(tmpdir(), "powerpoint-ref-"));
  if (opts.keepTemp) console.log(`[export] temp staging: ${stageDir}`);

  const staticStage = doStatic ? join(stageDir, "static") : null;
  const videoStageFile = doVideo ? join(stageDir, `video.${opts.container}`) : null;
  const framesStage = doVideo ? join(stageDir, "frames") : null;

  let staticFrames: StaticFrame[] = [];
  let videoInfo: VideoInfo | null = null;
  let powerpointInfo: PowerPointInfo | null = null;
  let slideCount = 0;
  let slideWidthPt: number | null = null;
  let slideHeightPt: number | null = null;
  let exitCode = 0;

  const absorbCommon = (result: PSCommon): void => {
    if (powerpointInfo) return;
    powerpointInfo = {
      version: result.powerpointVersion,
      build: result.powerpointBuild,
      startedByTool: result.powerpointStartedByTool,
      preexisting: result.powerpointPreexisting,
    };
    slideCount = result.slideCount;
    slideWidthPt = result.slideWidthPt;
    slideHeightPt = result.slideHeightPt;
  };

  let resolvedVideoStageFile: string | null = null;
  let resolvedFramesStage: string | null = null;

  try {
    const stageDeck = join(stageDir, `source${deckExt}`);
    await copyFile(deckAbs, stageDeck);

    // ---- Static capture ---------------------------------------------------------------
    if (doStatic && staticStage) {
      const resultPath = join(stageDir, "result-static.json");
      const args = [
        "-Deck",
        stageDeck,
        "-ResultPath",
        resultPath,
        "-Mode",
        "static",
        "-StaticDir",
        staticStage,
        "-Width",
        String(opts.width),
        "-Height",
        String(opts.height),
      ];
      if (opts.slides) args.push("-SlidesCsv", opts.slides.join(","));
      console.log(
        `[static] exporting ${opts.slides ? `slide(s) ${opts.slides.join(",")}` : "all slides"} at ${opts.width}x${opts.height} ...`,
      );
      const run = await runPowerShell(args, {
        cwd: stageDir,
        timeoutMs: PS_STATIC_TIMEOUT_MS,
        label: "PowerPoint static capture",
      });
      for (const line of run.lines) {
        if (line.includes("[ppt][warn]")) {
          warnings.push(line.replace(/^\[ppt\]\[warn\]\s*/, "PowerPoint: "));
        }
      }
      const result = await readJsonFile<PSStaticResult>(resultPath);
      absorbCommon(result);
      const rawFrames = Array.isArray(result.frames) ? result.frames : [];
      for (const frame of rawFrames) {
        const info = await pngInfo(join(staticStage, frame.file));
        if (info.width !== opts.width || info.height !== opts.height) {
          throw new Error(
            `Static PNG ${frame.file} is ${info.width}x${info.height}, expected ${opts.width}x${opts.height}.`,
          );
        }
        staticFrames.push({
          slide: frame.slide,
          file: `static/${frame.file}`,
          width: info.width,
          height: info.height,
          bytes: info.bytes,
        });
      }
      const expectedCount = opts.slides ? opts.slides.length : slideCount;
      if (staticFrames.length !== expectedCount) {
        throw new Error(
          `Expected ${expectedCount} static PNG(s), but PowerPoint produced ${staticFrames.length}.`,
        );
      }
      console.log(`[static] verified ${staticFrames.length} PNG(s) at ${opts.width}x${opts.height}`);
    }

    // ---- Video capture + frame extraction ---------------------------------------------
    if (doVideo && videoStageFile && framesStage) {
      try {
        const resultPath = join(stageDir, "result-video.json");
        const args = [
          "-Deck",
          stageDeck,
          "-ResultPath",
          resultPath,
          "-Mode",
          "video",
          "-VideoPath",
          videoStageFile,
          "-Height",
          String(opts.height),
          "-Fps",
          String(opts.fps),
          "-DefaultSlideDuration",
          String(opts.defaultSlideDurationSec),
          "-Quality",
          String(opts.quality),
          "-TimeoutSeconds",
          String(opts.timeoutSec),
        ];
        console.log(
          `[video] rendering ${opts.container.toUpperCase()} via PowerPoint CreateVideo (VertResolution=${opts.height}, ${opts.fps} fps, default slide ${opts.defaultSlideDurationSec}s, timeout ${opts.timeoutSec}s) ...`,
        );
        const run = await runPowerShell(args, {
          cwd: stageDir,
          timeoutMs: (opts.timeoutSec + 90) * 1000,
          label: "PowerPoint video capture",
        });
        for (const line of run.lines) {
          if (line.includes("[ppt][warn]")) {
            warnings.push(line.replace(/^\[ppt\]\[warn\]\s*/, "PowerPoint: "));
          }
        }
        const result = await readJsonFile<PSVideoResult>(resultPath);
        absorbCommon(result);

        const videoStat = await stat(videoStageFile).catch(() => null);
        if (!videoStat || !videoStat.isFile() || videoStat.size <= 0) {
          throw new Error("PowerPoint did not produce a non-empty video file.");
        }
        const probe = await probeVideo(videoStageFile);
        console.log(
          `[video] probed: ${probe.width}x${probe.height}, ${probe.codec ?? "unknown codec"}, ${(probe.durationMs / 1000).toFixed(3)} s, ~${probe.nativeFps ? probe.nativeFps.toFixed(3) : "?"} fps native (${probe.nativeFrameCount ?? "?"} frames, ${probe.source})`,
        );

        const timesMs = opts.timesSec.map((seconds) => Math.round(seconds * 1000));
        const extracted = await extractFrames(
          videoStageFile,
          framesStage,
          opts.fps,
          timesMs,
          probe.durationMs,
        );

        const firstFrame = await pngInfo(join(framesStage, basename(extracted.frameFiles[0] as string)));
        if (firstFrame.width !== probe.width || firstFrame.height !== probe.height) {
          warnings.push(
            `Extracted frame size ${firstFrame.width}x${firstFrame.height} differs from probed video size ${probe.width}x${probe.height}.`,
          );
        }

        videoInfo = {
          file: `reference.${opts.container}`,
          container: opts.container,
          codec: probe.codec,
          width: probe.width,
          height: probe.height,
          fps: opts.fps,
          durationMs: probe.durationMs,
          frameCount: extracted.frameFiles.length,
          frames: extracted.frameFiles,
          times: extracted.times,
          bytes: videoStat.size,
          native: {
            fps: probe.nativeFps,
            frameCount: probe.nativeFrameCount,
            durationMs: probe.durationMs,
            width: probe.width,
            height: probe.height,
          },
          createVideo: {
            status: result.video.createVideoStatus,
            elapsedMs: result.video.elapsedMs,
            vertResolution: result.video.vertResolution,
            fps: result.video.fps,
            defaultSlideDurationSec: result.video.defaultSlideDurationSec,
            quality: result.video.quality,
            useTimingsAndNarrations: result.video.useTimingsAndNarrations,
          },
        };
        resolvedVideoStageFile = videoStageFile;
        resolvedFramesStage = framesStage;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(message);
        console.error(`[video][error] ${message}`);
        videoInfo = null;
        resolvedVideoStageFile = null;
        resolvedFramesStage = null;
      }
    }

    // ---- Derived warnings -------------------------------------------------------------
    const deckAspect =
      slideWidthPt && slideHeightPt && slideHeightPt > 0 ? slideWidthPt / slideHeightPt : null;
    if (deckAspect) {
      if (doStatic && staticFrames.length > 0) {
        const staticAspect = opts.width / opts.height;
        if (Math.abs(staticAspect - deckAspect) / deckAspect > 0.01) {
          warnings.push(
            `Static PNGs are ${opts.width}x${opts.height} (aspect ${staticAspect.toFixed(3)}) but the slide size is ${slideWidthPt}x${slideHeightPt} pt (aspect ${deckAspect.toFixed(3)}); Slide.Export stretches to the requested pixel size. Use --width/--height matching the deck aspect for undistorted references (e.g. ${Math.round(opts.height * deckAspect)}x${opts.height}).`,
          );
        }
      }
      if (videoInfo && (doStatic || opts.widthExplicit) && Math.abs(videoInfo.width - opts.width) > 1) {
        warnings.push(
          `Reference video is ${videoInfo.width}x${videoInfo.height}: CreateVideo takes only a vertical resolution (--height ${opts.height}) and derives width from the deck aspect ratio (${deckAspect.toFixed(3)}), not from --width ${opts.width}.`,
        );
      }
    }
    if (
      videoInfo &&
      videoInfo.native.fps !== null &&
      Math.abs(videoInfo.native.fps - opts.fps) > 0.05
    ) {
      const nativeCount =
        videoInfo.native.frameCount !== null ? ` (${videoInfo.native.frameCount} native frames)` : "";
      warnings.push(
        `PowerPoint encoded the video at ~${videoInfo.native.fps.toFixed(3)} fps${nativeCount}, not exactly ${opts.fps} fps; frames/ were resampled onto a ${opts.fps} fps grid with ffmpeg.`,
      );
    }
    if (errors.length > 0) exitCode = 1;

    // ---- Integrate outputs into --out -------------------------------------------------
    const haveOutputs = staticFrames.length > 0 || videoInfo !== null;
    if (haveOutputs) {
      const capture: Record<string, unknown> = {
        schemaVersion: SCHEMA_VERSION,
        tool: TOOL_NAME,
        toolVersion: TOOL_VERSION,
        capturedAt: new Date().toISOString(),
        deck: {
          path: opts.deck,
          sha256: deckSha256,
          bytes: deckBytes,
        },
        options: {
          modes: { static: doStatic, video: doVideo },
          width: opts.width,
          height: opts.height,
          fps: opts.fps,
          slides: opts.slides,
          timesSec: opts.timesSec.length > 0 ? opts.timesSec : null,
          defaultSlideDurationSec: opts.defaultSlideDurationSec,
          quality: opts.quality,
          container: opts.container,
          timeoutSec: opts.timeoutSec,
        },
        powerpoint: powerpointInfo,
        slideCount,
        slideSize: { widthPt: slideWidthPt, heightPt: slideHeightPt },
        staticFrames,
        video: videoInfo,
        warnings,
        errors,
      };
      await integrateOutputs({
        outDir,
        staticStage: staticFrames.length > 0 ? staticStage : null,
        videoStageFile: resolvedVideoStageFile,
        framesStage: resolvedFramesStage,
        capture,
      });

      console.log(`[done] out: ${outDir}`);
      if (staticFrames.length > 0) {
        const first = staticFrames[0] as StaticFrame;
        console.log(
          `[done] static: ${staticFrames.length} PNG(s) at ${first.width}x${first.height} -> ${join(outDir, "static")}`,
        );
      }
      if (videoInfo) {
        console.log(
          `[done] video: ${videoInfo.file} ${videoInfo.width}x${videoInfo.height}, ${(videoInfo.durationMs / 1000).toFixed(3)} s, ${videoInfo.frameCount} frame(s) at ${videoInfo.fps} fps -> ${join(outDir, videoInfo.file)}`,
        );
      }
      for (const warning of warnings) console.log(`[warn] ${warning}`);
      console.log(`[done] metadata: ${join(outDir, "capture.json")}`);
    } else {
      console.error(
        "[export][error] no outputs were produced; existing --out contents were left untouched.",
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(message);
    console.error(`[export][error] ${message}`);
    exitCode = 1;
  } finally {
    if (opts.keepTemp) {
      console.log(`[export] kept temp staging: ${stageDir}`);
    } else {
      try {
        await rm(stageDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
      } catch (error) {
        console.error(
          `[export][warn] could not remove temp staging ${stageDir}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  return exitCode;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (error) {
  console.error(`[export][error] ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
}
process.exit(exitCode);