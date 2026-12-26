// Runs benchmarks/powerpoint-ref/export.ts for a fixture and cleans up PowerPoint.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, type FixtureConfig } from "../fixtures.ts";

export interface CaptureJson {
  schemaVersion: number;
  capturedAt: string;
  deck: { path: string; sha256: string; bytes: number };
  options: any;
  powerpoint: { version: string; build: string; startedByTool: boolean; preexisting: boolean };
  slideCount: number;
  slideSize: { widthPt: number; heightPt: number };
  staticFrames: Array<{ slide: number; file: string; width: number; height: number; bytes: number }> | null;
  video: {
    file: string;
    container: string;
    codec: string;
    width: number;
    height: number;
    fps: number;
    durationMs: number;
    frameCount: number;
    frames: string[];
    times: Array<{ timeMs: number; file: string }>;
    bytes: number;
    native?: any;
    createVideo?: any;
  } | null;
  warnings: string[];
  errors: string[];
}

export function fixtureOutDir(id: string): string {
  return join(ROOT, "benchmarks/com-fidelity/out", id);
}

export function loadCapture(id: string): CaptureJson | undefined {
  const file = join(fixtureOutDir(id), "capture.json");
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as CaptureJson;
  } catch {
    return undefined;
  }
}

export function listPowerPntPids(): number[] {
  try {
    const r = Bun.spawnSync(["tasklist", "/FI", "IMAGENAME eq POWERPNT.EXE", "/NH", "/FO", "CSV"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const text = new TextDecoder().decode(r.stdout);
    const pids: number[] = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^"POWERPNT\.EXE","(\d+)"/i.exec(line.trim());
      if (m) pids.push(Number(m[1]));
    }
    return pids;
  } catch {
    return [];
  }
}

export function killPids(pids: number[]): void {
  for (const pid of pids) {
    try {
      Bun.spawnSync(["taskkill", "/PID", String(pid), "/F"], { stdout: "ignore", stderr: "ignore" });
    } catch {}
  }
}

export interface CaptureFixtureOptions {
  reuse?: boolean;
  staticOnly?: boolean;
  videoOnly?: boolean;
  log?: boolean;
}

export async function captureFixture(
  cfg: FixtureConfig,
  options: CaptureFixtureOptions = {},
): Promise<CaptureJson> {
  const outDir = fixtureOutDir(cfg.id);
  const existing = options.reuse ? loadCapture(cfg.id) : undefined;
  const needStatic = cfg.static && !options.videoOnly;
  const needVideo = cfg.video && !options.staticOnly;
  if (
    existing &&
    (!needStatic || (existing.staticFrames && existing.staticFrames.length > 0)) &&
    (!needVideo || existing.video)
  ) {
    console.log(`[capture] ${cfg.id}: reusing ${join(outDir, "capture.json")}`);
    return existing;
  }

  mkdirSync(outDir, { recursive: true });
  const args = [
    "run",
    "benchmarks/powerpoint-ref/export.ts",
    "--deck",
    cfg.deck,
    "--out",
    outDir,
    "--width",
    String(cfg.width),
    "--height",
    String(cfg.height),
    "--fps",
    String(cfg.fps),
  ];
  if (options.staticOnly) {
    args.push("--static");
  } else if (options.videoOnly) {
    args.push("--video");
  } else if (cfg.static && !cfg.video) {
    args.push("--static");
  } else if (cfg.video && !cfg.static) {
    args.push("--video");
  }
  const wantsVideo = cfg.video && !options.staticOnly;
  if (wantsVideo && cfg.timesSec && cfg.timesSec.length > 0) {
    args.push("--times", cfg.timesSec.join(","));
  }
  if (cfg.slides && cfg.slides.length > 0 && !wantsVideo) {
    args.push("--slides", cfg.slides.join(","));
  }

  console.log(`[capture] ${cfg.id}: bun ${args.join(" ")}`);
  const pidsBefore = listPowerPntPids();
  const started = Date.now();
  const child = Bun.spawn(["bun", ...args], {
    cwd: ROOT,
    stdout: options.log === false ? "pipe" : "inherit",
    stderr: options.log === false ? "pipe" : "inherit",
  });
  const exitCode = await child.exited;
  const wallMs = Date.now() - started;
  const pidsAfter = listPowerPntPids();
  const leftover = pidsAfter.filter((p) => !pidsBefore.includes(p));
  if (leftover.length > 0) {
    console.error(`[capture] WARNING: PowerPoint left running after capture (${leftover.join(", ")}); killing`);
    killPids(leftover);
  }
  if (exitCode !== 0) {
    throw new Error(`PowerPoint capture failed for ${cfg.id} (exit ${exitCode})`);
  }
  const cap = loadCapture(cfg.id);
  if (!cap) throw new Error(`capture.json missing after capture: ${cfg.id}`);
  console.log(
    `[capture] ${cfg.id}: done in ${(wallMs / 1000).toFixed(1)}s; static=${cap.staticFrames?.length ?? 0} video=${cap.video ? cap.video.durationMs + "ms/" + cap.video.frameCount + "f" : "none"} leftoverPOWERPNT=${leftover.length}`,
  );
  return cap;
}

