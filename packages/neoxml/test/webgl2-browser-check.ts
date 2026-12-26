// Optional real-browser smoke test for the WebGL2 transition compositor.
//
// Run from the worktree (or repo root):
//   bun run packages/neoxml/test/webgl2-browser-check.ts
//
// It bundles src/transition/webgl2.ts with Bun.build into a temp IIFE, serves
// it from a tiny Bun.serve page, drives headless Chromium via Playwright
// (apps/harness/node_modules/playwright), renders every supported effect at
// progress 0 / 0.5 / 1 with solid red "from" and blue "to" frames, and reads
// back center pixels + gl.getError(). Not part of \`bun test\` because it needs
// a browser; if Playwright/Chromium is unavailable it prints SKIP and exits 0.
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const HERE = import.meta.dir;
const MODULE_PATH = resolve(HERE, "../src/transition/webgl2.ts");
const PREFERRED_CHROMIUM =
  "C:/Users/user/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe";

const BROWSER_ENTRY_BODY = `
function makeSlideCanvas(color, w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (ctx) {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, w, h);
  }
  return c;
}

async function __runWebGL2Check() {
  const out = {
    webgl2: false,
    cases: [],
    midChecks: [],
    fallbackCases: [],
    capsKinds: null,
    capsTier: null,
    drawSource: [],
    missingSource: [],
    resize: null,
    renderAfterDisposeThrew: false,
  };
  const probe = document.createElement("canvas");
  if (!probe.getContext("webgl2")) return out;
  out.webgl2 = true;

  const width = 320;
  const height = 180;
  const fromCanvas = makeSlideCanvas("#e02020", width, height);
  const toCanvas = makeSlideCanvas("#2040e0", width, height);
  const imageFrom = { width: width, height: height, image: fromCanvas };
  const imageTo = { width: width, height: height, image: toCanvas };
  const allKinds = [
    "fade", "push", "wipe", "cube", "flip", "doors", "window",
    "gallery", "rotate", "orbit", "checker", "ripple", "vortex",
  ];

  function measure(canvas, gl, renderer, request) {
    let res = null;
    let threw = null;
    try {
      res = renderer.render(request);
    } catch (err) {
      threw = err && err.message ? err.message : String(err);
    }
    const px = new Uint8Array(4);
    if (!threw) {
      gl.readPixels(
        Math.floor(canvas.width / 2),
        Math.floor(canvas.height / 2),
        1,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        px,
      );
    }
    const glError = gl.getError();
    return {
      res: res,
      threw: threw,
      pixel: Array.from(px),
      glError: glError,
      cw: canvas.width,
      ch: canvas.height,
    };
  }

  for (const kind of allKinds) {
    const canvas = document.createElement("canvas");
    const renderer = createWebGL2TransitionRenderer(canvas);
    const gl = canvas.getContext("webgl2");
    for (const progress of [0, 0.5, 1]) {
      const m = measure(canvas, gl, renderer, {
        effect: { kind: kind, tier: 2 },
        progress: progress,
        width: width,
        height: height,
        from: imageFrom,
        to: imageTo,
      });
      out.cases.push(Object.assign({ kind: kind, progress: progress }, m));
    }
    for (const direction of ["l", "r", "u", "d"]) {
      const m = measure(canvas, gl, renderer, {
        effect: { kind: kind, tier: 2, direction: direction },
        progress: 0.5,
        width: width,
        height: height,
        from: imageFrom,
        to: imageTo,
      });
      out.midChecks.push(Object.assign({ kind: kind, direction: direction }, m));
    }
    renderer.dispose();
  }

  // Checker probe: at p=0.5 the staggered tile flip should leave a mix of
  // outgoing (red) and incoming (blue) tiles plus dark gaps / slab edges.
  const checkerCanvas = document.createElement("canvas");
  const checkerRenderer = createWebGL2TransitionRenderer(checkerCanvas);
  const checkerGl = checkerCanvas.getContext("webgl2");
  function probeChecker(progress, direction) {
    const m = measure(checkerCanvas, checkerGl, checkerRenderer, {
      effect: { kind: "checker", tier: 2, direction: direction },
      progress: progress,
      width: width,
      height: height,
      from: imageFrom,
      to: imageTo,
    });
    let red = 0;
    let blue = 0;
    let dark = 0;
    let other = 0;
    if (!m.threw) {
      const sxs = 24;
      const sys = 14;
      for (let gy = 0; gy < sys; gy++) {
        for (let gx = 0; gx < sxs; gx++) {
          const px = new Uint8Array(4);
          const sx = Math.min(width - 1, Math.floor(((gx + 0.5) / sxs) * width));
          const sy = Math.min(height - 1, Math.floor(((gy + 0.5) / sys) * height));
          checkerGl.readPixels(sx, sy, 1, 1, checkerGl.RGBA, checkerGl.UNSIGNED_BYTE, px);
          const r = px[0];
          const g = px[1];
          const b = px[2];
          if (r + g + b < 24) dark++;
          else if (r >= 140 && r > b + 40) red++;
          else if (b >= 140 && b > r + 40) blue++;
          else other++;
        }
      }
    }
    return Object.assign(
      { direction: direction, red: red, blue: blue, dark: dark, other: other },
      m,
    );
  }
  out.checkerProbes = {
    p0: probeChecker(0, "l"),
    quarter: probeChecker(0.25, "l"),
    mid: probeChecker(0.5, "l"),
    threeQuarter: probeChecker(0.75, "l"),
    p1: probeChecker(1, "l"),
    dirs: ["l", "r", "u", "d"].map(function (d) {
      return probeChecker(0.5, d);
    }),
  };
  checkerRenderer.dispose();

  // Fallback for morph / unknown kinds: fade with exact:false + warning.
  const fbCanvas = document.createElement("canvas");
  const fbRenderer = createWebGL2TransitionRenderer(fbCanvas);
  const fbGl = fbCanvas.getContext("webgl2");
  for (const kind of ["morph", "bogusEffect"]) {
    for (const progress of [0, 0.5, 1]) {
      const m = measure(fbCanvas, fbGl, fbRenderer, {
        effect: { kind: kind, tier: 3 },
        progress: progress,
        width: width,
        height: height,
        from: imageFrom,
        to: imageTo,
      });
      out.fallbackCases.push(Object.assign({ kind: kind, progress: progress }, m));
    }
  }
  fbRenderer.dispose();

  // Allow-list exclusion.
  const capCanvas = document.createElement("canvas");
  const capRenderer = createWebGL2TransitionRenderer(capCanvas, {
    capabilities: { maxTier: 3, kinds: ["fade"], fallback: true },
  });
  const capGl = capCanvas.getContext("webgl2");
  const capM = measure(capCanvas, capGl, capRenderer, {
    effect: { kind: "cube", tier: 2 },
    progress: 0.5,
    width: width,
    height: height,
    from: imageFrom,
    to: imageTo,
  });
  out.capsKinds = Object.assign({ caps: capRenderer.capabilities }, capM);
  capRenderer.dispose();

  // maxTier gating: ripple is a tier 3 shader.
  const tierCanvas = document.createElement("canvas");
  const tierRenderer = createWebGL2TransitionRenderer(tierCanvas, {
    capabilities: { maxTier: 2, fallback: true },
  });
  const tierGl = tierCanvas.getContext("webgl2");
  const tierM = measure(tierCanvas, tierGl, tierRenderer, {
    effect: { kind: "ripple", tier: 3 },
    progress: 0.5,
    width: width,
    height: height,
    from: imageFrom,
    to: imageTo,
  });
  out.capsTier = Object.assign({ caps: tierRenderer.capabilities }, tierM);
  tierRenderer.dispose();

  // draw() source, missing source, resize, dispose.
  const miscCanvas = document.createElement("canvas");
  const miscRenderer = createWebGL2TransitionRenderer(miscCanvas);
  const miscGl = miscCanvas.getContext("webgl2");
  const drawFrom = {
    width: width,
    height: height,
    draw: function (ctx) {
      ctx.fillStyle = "#e02020";
      ctx.fillRect(0, 0, width, height);
    },
  };
  for (const progress of [0, 0.5, 1]) {
    const m = measure(miscCanvas, miscGl, miscRenderer, {
      effect: { kind: "fade", tier: 0 },
      progress: progress,
      width: width,
      height: height,
      from: drawFrom,
      to: imageTo,
    });
    out.drawSource.push(Object.assign({ progress: progress }, m));
  }
  for (const progress of [0, 1]) {
    const m = measure(miscCanvas, miscGl, miscRenderer, {
      effect: { kind: "fade", tier: 0 },
      progress: progress,
      width: width,
      height: height,
      from: imageFrom,
      to: {},
    });
    out.missingSource.push(Object.assign({ progress: progress }, m));
  }
  const smallFrom = {
    width: 160,
    height: 90,
    draw: function (ctx) {
      ctx.fillStyle = "#e02020";
      ctx.fillRect(0, 0, 160, 90);
    },
  };
  const largeFrom = {
    width: 480,
    height: 270,
    draw: function (ctx) {
      ctx.fillStyle = "#e02020";
      ctx.fillRect(0, 0, 480, 270);
    },
  };
  const small = measure(miscCanvas, miscGl, miscRenderer, {
    effect: { kind: "fade", tier: 0 },
    progress: 0,
    width: 160,
    height: 90,
    from: smallFrom,
    to: imageTo,
  });
  const large = measure(miscCanvas, miscGl, miscRenderer, {
    effect: { kind: "fade", tier: 0 },
    progress: 1,
    width: 480,
    height: 270,
    from: largeFrom,
    to: imageTo,
  });
  out.resize = { small: small, large: large };
  miscRenderer.dispose();
  miscRenderer.dispose();
  try {
    miscRenderer.render({
      effect: { kind: "fade", tier: 0 },
      progress: 0,
      width: width,
      height: height,
      from: imageFrom,
      to: imageTo,
    });
  } catch (err) {
    out.renderAfterDisposeThrew = true;
  }
  return out;
}

window.__runWebGL2Check = __runWebGL2Check;
`;

type AnyChromium = {
  launch(options: Record<string, unknown>): Promise<{
    newPage(): Promise<{
      on(event: string, handler: (...args: unknown[]) => void): void;
      goto(url: string): Promise<unknown>;
      evaluate<T>(fn: () => Promise<T>): Promise<T>;
    }>;
    close(): Promise<void>;
  }>;
};

async function loadChromium(): Promise<AnyChromium | null> {
  const candidates = [
    "playwright",
    resolve(HERE, "../../../apps/harness/node_modules/playwright/index.js"),
  ];
  for (const spec of candidates) {
    try {
      const mod: { chromium?: AnyChromium } = await import(spec);
      if (mod && mod.chromium) return mod.chromium;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function findChromiumExecutable(): string | undefined {
  if (existsSync(PREFERRED_CHROMIUM)) return PREFERRED_CHROMIUM;
  const base = "C:/Users/user/AppData/Local/ms-playwright";
  try {
    const dirs = readdirSync(base)
      .filter((d) => d.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidate = join(
        base,
        dir,
        "chrome-headless-shell-win64",
        "chrome-headless-shell.exe",
      );
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return undefined;
}

function log(message: string): void {
  console.log(`[webgl2-browser] ${message}`);
}

const chromium = await loadChromium();
if (!chromium) {
  log("SKIP: Playwright is not available (expected at apps/harness/node_modules/playwright).");
  process.exit(0);
}

const tempDir = mkdtempSync(join(tmpdir(), "neoxml-webgl2-check-"));
let server: ReturnType<typeof Bun.serve> | null = null;
let browser: Awaited<ReturnType<AnyChromium["launch"]>> | null = null;
let exitCode = 0;

try {
  log("bundling renderer with Bun.build (target browser)");
  const relImport = relative(tempDir, MODULE_PATH).replaceAll("\\", "/");
  const entryPath = join(tempDir, "entry.ts");
  const importSpec = relImport.startsWith(".") ? relImport : `./${relImport}`;
  writeFileSync(
    entryPath,
    `import { createWebGL2TransitionRenderer } from ${JSON.stringify(importSpec)};\n${BROWSER_ENTRY_BODY}`,
    "utf8",
  );
  const outdir = join(tempDir, "out");
  const build = await Bun.build({
    entrypoints: [entryPath],
    outdir,
    target: "browser",
    format: "iife",
  });
  if (!build.success || build.outputs.length === 0) {
    console.error("[webgl2-browser] FAIL: Bun.build failed");
    for (const message of build.logs) console.error(String(message));
    process.exit(1);
  }
  const bundlePath = build.outputs[0]!.path;
  const bundleCode = readFileSync(bundlePath, "utf8");
  log(`bundle built (${bundleCode.length} bytes)`);

  server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/bundle.js") {
        return new Response(bundleCode, {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
      }
      return new Response(
        '<!doctype html><html><head><meta charset="utf-8"><title>webgl2 check</title></head><body><script src="/bundle.js"></script></body></html>',
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    },
  });

  const executablePath = findChromiumExecutable();
  log(
    executablePath
      ? `launching Chromium: ${executablePath}`
      : "launching Playwright default Chromium",
  );
  const launchOptions: Record<string, unknown> = {
    headless: true,
    args: [
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
    ],
  };
  if (executablePath) launchOptions.executablePath = executablePath;
  try {
    browser = await chromium.launch(launchOptions);
  } catch (err) {
    browser = await chromium.launch({ headless: true });
  }

  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => {
    pageErrors.push(String(err));
  });
  page.on("console", (msg) => {
    const m = msg as { type?: () => string; text?: () => string };
    if (m.type && m.type() === "error") pageErrors.push(`console.error: ${m.text?.()}`);
  });

  await page.goto(`http://localhost:${server.port}/`);
  const data = await page.evaluate(() =>
    (window as unknown as { __runWebGL2Check: () => Promise<any> }).__runWebGL2Check(),
  );

  let failures = 0;
  const check = (cond: boolean, label: string, detail?: unknown): void => {
    if (!cond) {
      failures += 1;
      console.error(
        `[webgl2-browser] FAIL ${label}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`,
      );
    }
  };
  const reddish = (p: number[]): boolean =>
    p[0]! >= 180 && p[1]! <= 90 && p[2]! <= 90;
  const bluish = (p: number[]): boolean =>
    p[2]! >= 170 && p[0]! <= 100 && p[1]! <= 130;
  const nonBlank = (p: number[]): boolean => p[0]! + p[1]! + p[2]! >= 24;

  check(pageErrors.length === 0, "no page errors", pageErrors);
  if (!data.webgl2) {
    console.error("[webgl2-browser] FAIL: WebGL2 is not available in this headless browser");
    exitCode = 1;
  } else {
    const kinds = [
      "fade",
      "push",
      "wipe",
      "cube",
      "flip",
      "doors",
      "window",
      "gallery",
      "rotate",
      "orbit",
      "checker",
      "ripple",
      "vortex",
    ];
    for (const kind of kinds) {
      const cases = (data.cases as any[]).filter((c) => c.kind === kind);
      const p0 = cases.find((c) => c.progress === 0);
      const pMid = cases.find((c) => c.progress === 0.5);
      const p1 = cases.find((c) => c.progress === 1);
      check(!!p0 && !!pMid && !!p1, `${kind} has 3 samples`);
      if (!p0 || !pMid || !p1) continue;
      for (const c of [p0, pMid, p1]) {
        check(c.threw === null, `${kind} p=${c.progress} did not throw`, c.threw);
        check(c.glError === 0, `${kind} p=${c.progress} gl.getError()==0`, c.glError);
        check(c.res && c.res.exact === true, `${kind} p=${c.progress} exact`, c.res);
        check(
          c.res && c.res.usedKind === kind,
          `${kind} p=${c.progress} usedKind`,
          c.res,
        );
        check(
          c.res && c.res.warning === undefined,
          `${kind} p=${c.progress} no warning`,
          c.res,
        );
      }
      check(reddish(p0.pixel), `${kind} p=0 center is red`, p0.pixel);
      check(bluish(p1.pixel), `${kind} p=1 center is blue`, p1.pixel);
      if (kind === "checker") {
        // The exact center frequently falls on a black grid gap mid-transition;
        // the staggered content is verified by the checker probes below.
        check(
          nonBlank(pMid.pixel) || (data.checkerProbes?.mid?.red ?? 0) + (data.checkerProbes?.mid?.blue ?? 0) > 0,
          `${kind} p=0.5 has tile content`,
          pMid.pixel,
        );
      } else {
        check(nonBlank(pMid.pixel), `${kind} p=0.5 center non-blank`, pMid.pixel);
      }
      log(
        `${kind.padEnd(8)} p0=${JSON.stringify(p0.pixel)} p.5=${JSON.stringify(pMid.pixel)} p1=${JSON.stringify(p1.pixel)}`,
      );
    }

    // Checker tile-flip: exact endpoints, staggered mix at midpoint, black gaps,
    // and all four direction waves.
    const cp = data.checkerProbes;
    check(!!cp, "checker probes present");
    if (cp) {
      const total = 24 * 14;
      check(
        cp.p0.red === total && cp.p0.blue === 0 && cp.p0.dark === 0,
        "checker p=0 is the full outgoing frame",
        cp.p0,
      );
      check(
        cp.p1.blue === total && cp.p1.red === 0 && cp.p1.dark === 0,
        "checker p=1 is the full incoming frame",
        cp.p1,
      );
      check(
        cp.mid.red > 0 && cp.mid.blue > 0,
        "checker p=0.5 mixes outgoing and incoming tiles",
        cp.mid,
      );
      check(cp.mid.dark > 0, "checker p=0.5 shows dark gaps/edges", cp.mid);
      check(
        cp.quarter.red > 0 && cp.quarter.dark > 0 && cp.quarter.blue === 0,
        "checker p=0.25 is early in the flip",
        cp.quarter,
      );
      check(
        cp.threeQuarter.blue > 0 && cp.threeQuarter.dark > 0 && cp.threeQuarter.red === 0,
        "checker p=0.75 is late in the flip",
        cp.threeQuarter,
      );
      for (const d of cp.dirs ?? []) {
        check(
          d.red > 0 && d.blue > 0,
          `checker direction ${d.direction} staggers tiles`,
          d,
        );
      }
      log(
        `checker  p0=${JSON.stringify(cp.p0.pixel)} p.5=${JSON.stringify(cp.mid.pixel)} p1=${JSON.stringify(cp.p1.pixel)} grid p0=${cp.p0.red}r/${cp.p0.blue}b mid=${cp.mid.red}r/${cp.mid.blue}b/${cp.mid.dark}dark q=${cp.quarter.red}r/${cp.quarter.blue}b 3q=${cp.threeQuarter.red}r/${cp.threeQuarter.blue}b`,
      );
    }

    // Fallback behaviour: morph and unknown -> fade, exact:false + warning.
    for (const kind of ["morph", "bogusEffect"]) {
      const cases = (data.fallbackCases as any[]).filter((c) => c.kind === kind);
      for (const progress of [0, 0.5, 1]) {
        const c = cases.find((x) => x.progress === progress);
        check(!!c, `fallback ${kind} p=${progress} sampled`);
        if (!c) continue;
        check(c.threw === null, `fallback ${kind} p=${progress} no throw`, c.threw);
        check(c.glError === 0, `fallback ${kind} p=${progress} no GL error`, c.glError);
        check(c.res && c.res.exact === false, `fallback ${kind} p=${progress} exact:false`, c.res);
        check(
          c.res && c.res.usedKind === "fade",
          `fallback ${kind} p=${progress} usedKind fade`,
          c.res,
        );
        check(
          c.res && typeof c.res.warning === "string" && c.res.warning.length > 0,
          `fallback ${kind} p=${progress} has warning`,
          c.res,
        );
        if (progress === 0) check(reddish(c.pixel), `fallback ${kind} p=0 red`, c.pixel);
        if (progress === 1) check(bluish(c.pixel), `fallback ${kind} p=1 blue`, c.pixel);
        if (progress === 0.5) check(nonBlank(c.pixel), `fallback ${kind} p=0.5 non-blank`, c.pixel);
      }
      const warn = cases[0]?.res?.warning ?? "";
      if (kind === "morph") {
        check(warn.includes("morph") && warn.includes("vector"), "morph warning text", warn);
      }
      log(`fallback ${kind} warning: ${warn}`);
    }

    // capabilities.kinds exclusion
    const ck = data.capsKinds;
    check(ck && ck.threw === null && ck.glError === 0, "capsKinds rendered cleanly", ck);
    check(ck && ck.res && ck.res.exact === false && ck.res.usedKind === "fade", "capsKinds falls back to fade", ck?.res);
    check(
      ck && typeof ck.res?.warning === "string" && ck.res.warning.includes("capabilities.kinds"),
      "capsKinds warning mentions allow-list",
      ck?.res,
    );
    check(ck && nonBlank(ck.pixel), "capsKinds midpoint non-blank", ck?.pixel);
    log(`capsKinds: ${JSON.stringify(ck?.res)}`);

    // capabilities.maxTier gating
    const ct = data.capsTier;
    check(ct && ct.threw === null && ct.glError === 0, "capsTier rendered cleanly", ct);
    check(ct && ct.res && ct.res.exact === false && ct.res.usedKind === "fade", "capsTier falls back to fade", ct?.res);
    check(
      ct && typeof ct.res?.warning === "string" && ct.res.warning.includes("tier"),
      "capsTier warning mentions tier",
      ct?.res,
    );
    check(ct && nonBlank(ct.pixel), "capsTier midpoint non-blank", ct?.pixel);
    log(`capsTier: ${JSON.stringify(ct?.res)}`);

    // draw() rasterization source
    const drawCases = data.drawSource as any[];
    for (const c of drawCases) {
      check(c.threw === null && c.glError === 0, `draw source p=${c.progress} clean`, c);
      check(c.res && c.res.exact === true && c.res.usedKind === "fade", `draw source p=${c.progress} exact`, c.res);
      check(c.res && c.res.warning === undefined, `draw source p=${c.progress} no warning`, c.res);
    }
    const d0 = drawCases.find((c) => c.progress === 0);
    const dMid = drawCases.find((c) => c.progress === 0.5);
    const d1 = drawCases.find((c) => c.progress === 1);
    check(!!d0 && reddish(d0.pixel), "draw source p=0 red", d0?.pixel);
    check(!!dMid && nonBlank(dMid.pixel), "draw source p=0.5 non-blank", dMid?.pixel);
    check(!!d1 && bluish(d1.pixel), "draw source p=1 blue", d1?.pixel);
    log(`draw source: ${JSON.stringify(drawCases.map((c) => c.pixel))}`);

    // missing source: warning, still draws available frame, transparent black otherwise
    const miss = data.missingSource as any[];
    const m0 = miss.find((c) => c.progress === 0);
    const m1 = miss.find((c) => c.progress === 1);
    check(!!m0 && m0.threw === null && m0.glError === 0, "missing source p=0 clean", m0);
    check(!!m0 && reddish(m0.pixel), "missing source p=0 still shows from", m0?.pixel);
    check(
      !!m0 && typeof m0.res?.warning === "string" && m0.res.warning.includes("neither"),
      "missing source p=0 warning",
      m0?.res,
    );
    check(!!m1 && m1.threw === null && m1.glError === 0, "missing source p=1 clean", m1);
    check(
      !!m1 && m1.pixel[0] <= 4 && m1.pixel[1] <= 4 && m1.pixel[2] <= 4,
      "missing source p=1 renders black",
      m1?.pixel,
    );
    log(`missing source: p0=${JSON.stringify(m0?.pixel)} p1=${JSON.stringify(m1?.pixel)} warning=${JSON.stringify(m0?.res?.warning)}`);

    // resize
    const rz = data.resize;
    check(!!rz && rz.small?.cw === 160 && rz.small?.ch === 90, "resize small to 160x90", rz?.small);
    check(!!rz && rz.small?.glError === 0 && rz.small?.threw === null, "resize small clean", rz?.small);
    check(!!rz && reddish(rz.small?.pixel ?? []), "resize small pixel red", rz?.small?.pixel);
    check(!!rz && rz.large?.cw === 480 && rz.large?.ch === 270, "resize large to 480x270", rz?.large);
    check(!!rz && rz.large?.glError === 0 && rz.large?.threw === null, "resize large clean", rz?.large);
    check(!!rz && bluish(rz.large?.pixel ?? []), "resize large pixel blue", rz?.large?.pixel);
    log(`resize: small=${rz?.small?.cw}x${rz?.small?.ch} ${JSON.stringify(rz?.small?.pixel)} large=${rz?.large?.cw}x${rz?.large?.ch} ${JSON.stringify(rz?.large?.pixel)}`);

    // dispose
    check(data.renderAfterDisposeThrew === true, "render after dispose throws");
    log(`dispose: render-after-dispose threw=${data.renderAfterDisposeThrew}`);

    // direction sweep at progress 0.5
    const midChecks = data.midChecks as any[];
    let midCount = 0;
    for (const c of midChecks) {
      midCount += 1;
      check(c.threw === null, `mid ${c.kind}/${c.direction} no throw`, c.threw);
      check(c.glError === 0, `mid ${c.kind}/${c.direction} gl error 0`, c.glError);
      if (c.kind === "checker") {
        // Center of the checker board can be a black gap; use the grid probe.
        const probe = (data.checkerProbes?.dirs ?? []).find(
          (d: any) => d.direction === c.direction,
        );
        check(
          !!probe && probe.red > 0 && probe.blue > 0,
          `mid checker/${c.direction} staggered tiles`,
          probe,
        );
      } else {
        check(nonBlank(c.pixel), `mid ${c.kind}/${c.direction} non-blank`, c.pixel);
      }
    }
    log(`direction sweep: ${midCount} midpoint renders checked (l/r/u/d x ${kinds.length} effects)`);
    if (failures > 0) {
      console.error(`[webgl2-browser] FAIL: ${failures} assertion(s) failed`);
      exitCode = 1;
    } else {
      log(`PASS: ${kinds.length} effects x (p0, p0.5, p1) + fallbacks + draw/missing source + resize + dispose + ${midCount} direction midpoints`);
    }
  }
} catch (err) {
  console.error(`[webgl2-browser] ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  exitCode = 1;
} finally {
  try {
    if (browser) await browser.close();
  } catch {
    // ignore
  }
  try {
    if (server) server.stop(true);
  } catch {
    // ignore
  }
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

process.exit(exitCode);