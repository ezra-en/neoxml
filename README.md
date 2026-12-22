<p align="center">
  <img src="./packages/neoxml/assets/banner.svg" alt="neoxml — Open XML as objects, not just files." width="100%" />
</p>

<p align="center">
  <a href="./packages/neoxml/README.md"><strong>Library docs</strong></a> ·
  <a href="./apps/harness/README.md"><strong>Harness &amp; fidelity</strong></a> ·
  <a href="./packages/neoxml/LICENSE">MIT License</a>
</p>

# 28-neoxml workspace

Monorepo for the **neoxml** spike: an MIT, zero-runtime-dependency Open XML backend
library for web, Bun and native hosts, plus a separate harness/editor demo.

```
packages/neoxml/     Publishable library (MIT)
  src/               OPC package, XML, PresentationML model, scene graph, text layout,
                     editing / hit-testing, optional Canvas2D renderer subpath
  assets/            README banner + architecture diagrams
  test/              Unit + fixture + regression tests (258)
  bench/             Core open / parse / save benchmark
apps/harness/        Dev testbed and editor demo (NOT part of the library)
  Moveable overlay, Dice-style presentation shell + compare slider,
  Playwright visual scoreboard, native-res fidelity report, self-hosted fonts
```

## Boundary rules

- `neoxml` core (`packages/neoxml/src/index.ts`) is platform-agnostic and DOM-free at
  import time. `SlideScene` is the renderer-agnostic boundary; edit operations are
  document operations, not XML writes in the public API.
- Browser/Canvas2D helpers live in the `neoxml/canvas2d` subpath (`renderSlide`,
  `ImageStore`, `createCanvasTextMeasurer`).
- `apps/harness` is only a consumer: Moveable, Playwright, pixelmatch, pngjs and the MAHC
  fidelity fixtures live there. The editor can move to another shell (e.g. Rune) without
  touching the library.

## Commands

From this folder (`28-neoxml/`):

```bash
bun install
bun run test         # package tests (258 pass)
bun run typecheck    # package + harness
bun run build        # build packages/neoxml/dist (ESM + .d.ts)
bun run bench        # core timings
bun run inspect <file.pptx>
bun run harness      # http://localhost:4870 — presentation / editor harness
bun run visual       # native 3000×1687 fidelity + perf scoreboard
bun run edit-test    # Playwright Moveable editing flow
```

## Status

- **PresentationML (`.pptx`)**: read, resolve, render, edit transforms, save — MVP.
  DOCX is not implemented yet (OPC/XML layers are format-agnostic; WordprocessingML
  needs its own object model and layout builder).
- **Fidelity** (native 3000×1687, 75 reference slides): strict mean **0.58%**,
  median **0.39%**, p95 **1.88%**, worst **2.49%**; structural mean **0.41%**;
  all 75 under 3% strict. Residual is mostly font-file/version differences.
- **Performance** (50 MB / 76-slide deck): open ~2 ms, parse all slides ~19 ms,
  save ~16–20 ms; full warm scene build + Canvas2D render ~42 ms at 1280×720.
- **Editing**: scene-graph hit-testing, transform edits, undo/redo, lossless save;
  Moveable overlay demo lives in `apps/harness`.
- **Rune / PsychoScript spike** (`../29-rune-spike/README.md`, EN-334): do not host the
  engine inside PsychoScript; use a versioned `SlideScene` JSON boundary and a native
  renderer. PsychoScript fits plugins / UI scripts.

## License

MIT. See [`LICENSE`](./LICENSE) and [`packages/neoxml/LICENSE`](./packages/neoxml/LICENSE).
