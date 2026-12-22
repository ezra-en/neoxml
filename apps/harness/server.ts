import index from "./index.html";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const ROOT = join(import.meta.dir, "../..");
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
      "/deck.pptx": () => new Response(Bun.file(deckPath)),
    },
    async fetch(req) {
      const url = new URL(req.url);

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
