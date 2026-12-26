import index from "./index.html";
import playgroundHtml from "./playground.html";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const PLAYGROUND_DECKS: Record<string, string> = {
  "mouse-swift": join(ROOT, "benchmarks/fixtures/vendored/cc0/mouse-swift.ppsx"),
  "how-we-refactor": join(ROOT, "benchmarks/fixtures/vendored/poi/how-we-refactor.pptx"),
  "o09-performance": join(ROOT, "benchmarks/fixtures/vendored/openxml-sdk/o09-performance.pptx"),
  transitions: join(ROOT, "packages/neoxml/test/fixtures/transitions.pptx"),
  "photo-album": join(ROOT, "benchmarks/fixtures/vendored/openxml-sdk/photo-album3.pptx"),
  "chart-picture-bg": join(ROOT, "benchmarks/fixtures/vendored/poi/chart-picture-bg.pptx"),
};
const DEFAULT_DECK = join(ROOT, "../16-slides-compat/MAHC Template (1).pptx");
const DEFAULT_REF_DIR = join(
  ROOT,
  "../16-slides-compat/7-visual-harness/public/reference-slides",
);
const FONT_DIR = join(import.meta.dir, "public/fonts");

export interface StartServerOptions {
  port?: number;
  deckPath?: string;
  refDir?: string;
}

export function startServer(options: StartServerOptions = {}) {
  const deckPath = resolve(options.deckPath ?? DEFAULT_DECK);
  const refDir = resolve(options.refDir ?? DEFAULT_REF_DIR);
  if (!existsSync(deckPath)) {
    throw new Error(`Deck not found: ${deckPath}`);
  }

  const server = Bun.serve({
    port: options.port ?? 4870,
    development: true,
    routes: {
      "/": index,
      "/play": playgroundHtml,
      "/deck.pptx": () => new Response(Bun.file(deckPath)),
    },
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname.startsWith("/play/deck/")) {
        const id = decodeURIComponent(url.pathname.slice("/play/deck/".length));
        const file = PLAYGROUND_DECKS[id];
        if (!file || !existsSync(file)) return new Response("not found", { status: 404 });
        return new Response(Bun.file(file));
      }

      if (url.pathname.startsWith("/reference/")) {
        const name = basename(decodeURIComponent(url.pathname.slice("/reference/".length)));
        const part = join(refDir, name);
        if (!existsSync(part)) return new Response("not found", { status: 404 });
        return new Response(Bun.file(part));
      }

      if (url.pathname.startsWith("/fonts/")) {
        const name = basename(decodeURIComponent(url.pathname.slice("/fonts/".length)));
        const part = join(FONT_DIR, name);
        if (!existsSync(part)) return new Response("not found", { status: 404 });
        return new Response(Bun.file(part));
      }

      return new Response("not found", { status: 404 });
    },
  });

  return server;
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 4870);
  const deckPath = process.env.DECK_PATH;
  const server = startServer({ port, ...(deckPath ? { deckPath } : {}) });
  console.log(`[harness] http://localhost:${server.port}`);
  console.log(`[harness] deck: ${resolve(deckPath ?? DEFAULT_DECK)}`);
}
