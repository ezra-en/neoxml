# 28-neoxml

Monorepo for the **neoxml** spike — an MIT, zero-runtime-dependency Open XML backend library for the web/Bun/native hosts, plus a separate harness/editor demo.

```
packages/neoxml/     Publishable library (MIT)
  src/               OPC package, XML, PresentationML model, scene graph, text layout,
                     editing/hit-testing, optional Canvas2D renderer subpath
  test/              Unit + fixture + regression tests (258)
  bench/             Core open/parse/save benchmark
apps/harness/        Dev testbed / editor demo (NOT part of the library)
  Moveable overlay, Dice-style presentation shell + compare slider,
  Playwright visual scoreboard, native-res fidelity report, self-hosted fonts
```

Boundary rules:

- `neoxml` core (`packages/neoxml/src/index.ts`) is platform-agnostic and DOM-free at import time. `SlideScene` is the renderer-agnostic boundary; edit operations are scene/document operations, not XML writes in the public API.
- Browser/Canvas2D helpers live in the `neoxml/canvas2d` subpath (`renderSlide`, `ImageStore`, `createCanvasTextMeasurer`).
- `apps/harness` is only a consumer: Moveable, Playwright, pixelmatch, pngjs and the MAHC fidelity fixtures live there. The editor can move to another shell (e.g. Rune) without touching the library.

## Commands (from this folder)

```bash
bun install
bun run test         # package tests
bun run typecheck    # package + harness
bun run build        # build packages/neoxml/dist (JS + .d.ts)
bun run bench        # core timings
bun run inspect <file.pptx>
bun run harness      # http://localhost:4870 — presentation/editor harness
bun run visual       # native 3000×1687 fidelity + perf scoreboard
bun run edit-test    # Playwright Moveable editing flow (drag/resize/undo/save)
```

See [`packages/neoxml/README.md`](packages/neoxml/README.md) for the library docs and [`apps/harness/README.md`](apps/harness/README.md) for the harness/fidelity/editor notes.

## Status

- **PresentationML (`.pptx`)**: read, resolve, render, edit transforms, save — MVP. DOCX is not implemented yet (OPC/XML layers are format-agnostic; WordprocessingML needs its own object model/layout builder).
- Fidelity baseline (native 3000×1687, 75 ref slides): strict mean **0.58%**, median **0.39%**, p95 **1.88%**, worst **2.49%**; structural mean **0.41%**. All 75 under 3% strict.
- Editing: scene-graph hit-testing, XML-level transform edits, undo/redo, lossless save; Moveable overlay demo in `apps/harness`.
- Open research: Rune GPU shell + PsychoScript bridge verdict is in `../29-rune-spike/README.md` (EN-334): don't host the engine in PsychoScript; use a `SlideScene` JSON boundary / Rust renderer; PsychoScript fits plugins/UI scripts.

## License

MIT. See `LICENSE` (and `packages/neoxml/LICENSE`).
