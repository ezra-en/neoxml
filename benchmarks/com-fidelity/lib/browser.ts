// Headless Chromium session for rendering neoxml scenes via a bundled page.
import { chromium, type Browser, type Page } from "playwright";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "../../..");
const HERE = resolve(import.meta.dir, "..");
const TMP = join(HERE, "tmp");

async function buildPageBundle(): Promise<string> {
  mkdirSync(TMP, { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(HERE, "page/main.ts")],
    outdir: TMP,
    naming: "page.js",
    target: "browser",
    format: "esm",
    minify: false,
    sourcemap: "none",
  });
  if (!result.success) {
    const logs = result.logs.map((l) => String(l)).join("\n");
    throw new Error("page bundle failed:\n" + logs);
  }
  return join(TMP, "page.js");
}

/** Locates the Playwright Chromium headless shell installed on this machine. */
export function findChromiumExecutable(): string | undefined {
  const fromEnv = process.env.COM_FIDELITY_CHROMIUM ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const cacheRoot = join(process.env.LOCALAPPDATA ?? "", "ms-playwright");
  if (!existsSync(cacheRoot)) return undefined;
  const dirs = readdirSync(cacheRoot)
    .filter((d) => d.startsWith("chromium_headless_shell-"))
    .sort((a, b) => {
      const na = Number(a.split("-").pop());
      const nb = Number(b.split("-").pop());
      return (Number.isFinite(nb) ? nb : 0) - (Number.isFinite(na) ? na : 0);
    });
  for (const dir of dirs) {
    const exe = join(cacheRoot, dir, "chrome-headless-shell-win64", "chrome-headless-shell.exe");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

export interface InitInfo {
  slideCount: number;
  slideSize: { cx: number; cy: number } | null;
  userAgent: string;
}

export interface DeckSession {
  page: Page;
  chromiumVersion: string;
  executablePath: string;
  initInfo: InitInfo;
  pageErrors: string[];
  close(): Promise<void>;
}

export async function openDeckSession(deckRelPath: string): Promise<DeckSession> {
  const bundlePath = await buildPageBundle();
  const deckPath = resolve(ROOT, deckRelPath);
  if (!existsSync(deckPath)) throw new Error("deck not found: " + deckPath);

  const html =
    '<!doctype html><html><head><meta charset="utf-8"><title>com-fidelity</title></head>' +
    '<body><script type="module" src="/page.js"></script></body></html>';

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    routes: {
      "/": () =>
        new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
      "/page.js": () =>
        new Response(Bun.file(bundlePath), {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        }),
      "/deck.pptx": () => new Response(Bun.file(deckPath)),
    },
  });
  const url = `http://127.0.0.1:${server.port}/`;

  const executablePath = findChromiumExecutable();
  let browser: Browser | undefined;
  let page: Page | undefined;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    page = await browser.newPage({
      viewport: { width: 1400, height: 950 },
      deviceScaleFactor: 1,
    });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(String(err));
      console.error("[browser pageerror]", err);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") console.error("[browser console.error]", msg.text());
    });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => (globalThis as any).__comFidelityReady === true);
    const initInfo = (await page.evaluate(() =>
      (globalThis as any).__comFidelity.init(),
    )) as InitInfo;
    const chromiumVersion = browser.version();
    const actualExe = executablePath ?? "playwright-default";
    console.log(
      `[browser] chromium ${chromiumVersion} (${actualExe}) deck=${deckRelPath} slides=${initInfo.slideCount}`,
    );
    const b = browser;
    const p = page;
    return {
      page,
      chromiumVersion,
      executablePath: actualExe,
      initInfo,
      pageErrors,
      async close() {
        try {
          await p.close();
        } catch {}
        try {
          await b.close();
        } catch {}
        try {
          server.stop(true);
        } catch {}
      },
    };
  } catch (err) {
    if (page) {
      try { await page.close(); } catch {}
    }
    if (browser) {
      try { await browser.close(); } catch {}
    }
    server.stop(true);
    throw err;
  }
}

export async function renderStatic(
  session: DeckSession,
  index: number,
): Promise<{ png: string; width: number; height: number; renderMs: number; stats: any; warnings: string[]; imageFailed: any[] }> {
  return session.page.evaluate(
    (i) => (globalThis as any).__comFidelity.staticFrame(i),
    index,
  );
}

export async function renderAnimation(
  session: DeckSession,
  index: number,
  timeMs: number,
): Promise<{ png: string; width: number; height: number; renderMs: number; stats: any; warnings: string[] }> {
  return session.page.evaluate(
    ([i, t]) => (globalThis as any).__comFidelity.animationFrame(i, t),
    [index, timeMs] as const,
  );
}

export async function renderTransition(
  session: DeckSession,
  args: {
    mode: "morph" | "canvas2d";
    from: number;
    to: number;
    progress: number;
    kind?: string;
    dir?: string;
    durationMs?: number;
    fromTimeMs?: number;
    toTimeMs?: number;
    opaqueBackdrop?: boolean;
  },
): Promise<{ png: string; width: number; height: number; [k: string]: any }> {
  return session.page.evaluate(
    (a) => (globalThis as any).__comFidelity.transitionFrame(a),
    args,
  );
}

export async function slideInfo(session: DeckSession, index: number): Promise<any> {
  return session.page.evaluate(
    (i) => (globalThis as any).__comFidelity.slideInfo(i),
    index,
  );
}
