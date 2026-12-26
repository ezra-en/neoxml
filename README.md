<p align="center">
  <img src="./packages/neoxml/assets/banner.svg" alt="neoxml — Open XML as objects, not just files." width="100%" />
</p>

<p align="center">
  <a href="./packages/neoxml/LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square" /></a>
  <img alt="zero runtime dependencies" src="https://img.shields.io/badge/runtime%20deps-0-1d4ed8?style=flat-square" />
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3b82f6?style=flat-square&logo=typescript&logoColor=white" />
  <img alt="PresentationML first" src="https://img.shields.io/badge/PresentationML-first-60a5fa?style=flat-square" />
  <img alt="status: v0 pre-release" src="https://img.shields.io/badge/status-v0%20pre--release-f59e0b?style=flat-square" />
</p>

<p align="center">
  <a href="https://discord.gg/tg9ph67zTh"><img alt="Join our Discord server!" src="https://invidget.switchblade.xyz/tg9ph67zTh" /></a>
</p>

<p align="center">
  <strong>Open, render, edit and save existing PowerPoint files in TypeScript.</strong><br />
  For teams building presentation editors, slide automation and document tooling that can't rely on PowerPoint or Office automation.<br />
  Zero runtime dependencies. Renderer-agnostic. Browser, Bun and Node.
</p>

> [!WARNING]
> **v0, pre-release.** `neoxml` is not ready for production use. APIs will change, and many PowerPoint features are [not supported yet](#status).

<p align="center">
  <a href="#why-neoxml">Why</a> ·
  <a href="#goals--use-cases">Goals</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#workspace">Workspace</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="./packages/neoxml/README.md"><strong>Library docs →</strong></a> ·
  <a href="./apps/harness/README.md"><strong>Harness docs →</strong></a>
</p>

---

## Why neoxml

Generating a new `.pptx` from code is well served in JavaScript. Working with a deck
**someone else made** is harder: a shape's position, font or color may live on the slide,
its layout, its master or the theme, and saving must not destroy the parts your code
doesn't understand.

`neoxml` covers that round trip in one library:

1. **Parse** an existing deck.
2. **Resolve** theme, master and layout inheritance into a `SlideScene`: plain, typed, JSON-serializable data in pixels.
3. **Render** it with the optional Canvas2D backend, or with your own renderer.
4. **Edit** transforms, with hit-testing and undo/redo.
5. **Save**, keeping the original compressed bytes of every part you didn't touch.

| | PptxGenJS | Raw XML + JSZip | Office automation | **neoxml (v0)** |
|---|:---:|:---:|:---:|:---:|
| Create new decks | ✅ | manual | ✅ | not yet |
| Open existing `.pptx` | — | manual | ✅ | ✅ |
| Resolve theme / master / layout inheritance | — | manual | ✅ | ✅ |
| Render slides | — | — | ✅ full PowerPoint | ✅ partial, Canvas2D |
| Scene data for your own renderer | — | — | — | ✅ `SlideScene` |
| Edit and keep untouched content | — | manual | ✅ | ✅ transforms only |
| Runs in browser + Bun/Node without Office | ✅ | ✅ | — | ✅ |
| Runtime dependencies | some | JSZip | Office | **0** |

**Design principles**

- **Objects, not XML.** You work with slides, shapes, text, transforms and paints. Parts
  you don't edit are written back with their original bytes. Edited slides are
  re-serialized from the parsed tree, so elements `neoxml` doesn't model are retained
  (XML comments are not).
- **One renderer boundary.** `SlideScene` contains no XML or DOM references. Draw it on a
  canvas, or send it as JSON to a WebGPU, Skia or native renderer.
- **No DOM in core.** Zip, XML, color resolution, text layout and editing are all
  in-package, built on standard Web APIs such as `DecompressionStream`.
- **Lazy by default.** Opening a deck indexes the zip directory. Parts inflate on demand.

## Goals & use cases

The goal is an open, maintainable Open XML engine for applications that have no
PowerPoint installation to delegate to.

**Built for**

- **Presentation editors** (web or native): load a user's deck, draw it, let them move, resize and rotate shapes, and give the file back.
- **Slide automation and pipelines**: inspect decks, read text and structure, adjust layout and save on a server or in the browser.
- **Previews and viewers**: render slides client-side, without uploading files to a conversion service.

**Not the right tool yet if you need** to generate decks from scratch, rewrite text
content through a high-level API, or play animations and video.

**Non-goals**

- Office installation or COM automation
- HTML/DOM as the document's source of truth
- Runtime dependencies in the library

**PresentationML** comes first. The OPC package and XML layers are format-agnostic, so
**WordprocessingML (`.docx`)** and **SpreadsheetML (`.xlsx`)** can be built on them.
Neither is implemented today, and contributions are very welcome.

## Architecture

<p align="center">
  <img src="./packages/neoxml/assets/architecture.svg" alt="neoxml architecture: OPC + XML, document objects, scene graph, optional renderer" width="100%" />
</p>

```
4. Renderer backend (optional)   neoxml/canvas2d · or your own: WebGPU / Skia / native
3. Scene graph + layout          SlideScene: resolved px transforms, paints, text lines, tables
2. Document objects + edits      Presentation · EditableDocument · hitTest · undo/redo
1. OPC package + XML             OpcPackage (zip, parts, rels) · XML parser/serializer
```

## Quick start

```bash
git clone https://github.com/ezra-en/neoxml.git
cd neoxml
bun install
bun run test          # unit / fixture / regression tests
bun run test:corpus   # public starter corpus harness
bun run test:shaders  # deterministic WGSL shader tests (optional vgpu renderer)
bun run typecheck     # core + harness + benchmarks + WebGPU renderer
bun run build         # emits packages/neoxml/dist (ESM + .d.ts)
```

```ts
import { Presentation, SceneBuilder, collectImageParts } from "neoxml";
import {
  createCanvasTextMeasurer,
  ImageStore,
  renderSlide,
} from "neoxml/canvas2d";

const ctx = canvas.getContext("2d")!;
const presentation = await Presentation.open(bytes); // Uint8Array | Blob | OpcPackage
const measurer = createCanvasTextMeasurer(ctx);
const builder = new SceneBuilder(presentation, { scale: 1, measurer });

const scene = await builder.buildSlide(1); // slides are 1-based
canvas.width = scene.width;
canvas.height = scene.height;

const images = new ImageStore(presentation.pkg);
await images.load(collectImageParts(scene));
renderSlide(ctx, scene, { images });
```

Editing, inspection and API reference: [`packages/neoxml/README.md`](./packages/neoxml/README.md).

## Workspace

```
packages/neoxml/     Publishable library (MIT)
  src/               OPC package, XML, PresentationML model, scene graph, text layout,
                     editing / hit-testing, optional Canvas2D renderer subpath
  assets/            README banner + architecture diagrams
  test/              Unit + fixture + regression tests
  bench/             Core open / parse / save benchmark
apps/harness/        Dev testbed and editor demo (NOT part of the library)
  Moveable overlay, presentation shell + compare slider,
  Playwright visual scoreboard, native-res fidelity report, self-hosted fonts
```

**Boundary rules**

- `neoxml` core (`packages/neoxml/src/index.ts`) is platform-agnostic and DOM-free at
  import time. `SlideScene` is the renderer-agnostic boundary; edit operations are
  document operations, not XML writes in the public API.
- Browser/Canvas2D helpers live in the `neoxml/canvas2d` subpath (`renderSlide`,
  `ImageStore`, `createCanvasTextMeasurer`).
- `apps/harness` is only a consumer: Moveable, Playwright, pixelmatch and pngjs live
  there. An editor can use a different shell without touching the library.

**Commands** (from the repository root)

```bash
bun run inspect <file.pptx>   # inspect a deck
bun run bench <file.pptx>     # core timings
bun run harness               # http://localhost:4870 — presentation / editor harness
bun run visual                # native 3000×1687 fidelity + perf scoreboard
bun run edit-test             # Playwright Moveable editing flow
```

> The fidelity deck and its reference renders are not distributed with the repository.
> `harness`, `visual` and `edit-test` expect them, and tests that need the deck are
> skipped or may not run without it.

## Benchmarks

A **public starter corpus and test harness** now live in [`benchmarks/`](./benchmarks/README.md):
**49 license-clean OOXML fixtures (18.47 MB)** from the Open XML SDK, Apache POI, docx4j,
python-pptx/docx, ClosedXML, MIT workbooks/games, StrongWind protection samples and the
CC0 `Mouse Swift` game. The harness opens, parses, builds scenes, edits, saves, verifies
untouched parts keep their raw compressed bytes, and re-opens the result.

```bash
bun run corpus         # run the starter corpus -> benchmarks/results/corpus.{json,md}
bun run test:corpus    # bun:test wrapper
bun run fetch:fixtures # re-download/verify fixtures if absent
```

Current starter-kit result: **47 ok, 2 expected unsupported (encrypted), 0 fail**. The run
already caught a real-world quirk: `poi/how-we-refactor.pptx` has a trailing byte after
its ZIP EOCD, which `openZip` now tolerates.

The full **public benchmark plan** (synthetic deterministic decks, Bun + Chromium
performance runs, fidelity scoring, round-trip preservation sweep) is in
[`docs/benchmarks.md`](./docs/benchmarks.md); fixture research and license tiers are in
[`docs/research/difficult-ooxml.md`](./docs/research/difficult-ooxml.md). No private-deck
performance or fidelity numbers are published.

The dev harness in `apps/harness` can still score any deck you supply:
`bun run harness` (`DECK_PATH=/path/to/deck.pptx`) and
`bun run visual --deck path/to/deck.pptx --ref-dir path/to/references`.

## Status

**Working today**

- **Package I/O:** OPC zip read/write, Zip64 reading, lazy inflate, raw-stream reuse on save.
- **Reading and layout:** PresentationML model, theme/master/layout inheritance, rich text layout, tables, images, groups.
- **Rendering:** Canvas2D backend; basic ChartML (bar/column, line, area, pie, doughnut, scatter from cached values) and SmartArt diagrams (via pre-rendered drawing parts).
- **Animation & transitions:** full `p:timing` timeline parser, deterministic `sampleSlideAt`, `AnimationPlayer` state machine, 2D transition compositor, vector Morph sampler, WebGL2 shader pack (`cube`, `flip`, `doors`, `gallery`, `rotate`, `orbit`, `ripple`, `vortex`, …) with capability fallback; slide/URL hyperlinks and actions metadata.
- **Media & export:** embedded video/audio extraction + `mediaAt` + `neoxml/media-dom` store; fixed-fps `planExport` + Canvas2D `renderExportFrame`; PowerPoint COM calibration passes 1-2 in [`benchmarks/com-fidelity/REPORT.md`](./benchmarks/com-fidelity/REPORT.md) and [`REPORT-pass2.md`](./benchmarks/com-fidelity/REPORT-pass2.md). See [`docs/transitions.md`](./docs/transitions.md).
- **Editing:** transform edits on top-level shapes, hit-testing, undo/redo, save.

**Not yet**

- **Rendering:** 3D/radar/bubble/surface charts and combos beyond the first chart, OLE, shadows/glow and other effects, pattern fills, custom geometry.
- **Playback/export:** GUI player wiring (transport/click-step UI in app), audio/video sync inside the render loop, actual encoder/muxer (WebCodecs/ffmpeg).
- **Fidelity:** animation autoplay offset calibration, gamma fade blend in Canvas2D, `custGeom`/WMF/EMF/OLE/effects, blipFill tile/fillRect.
- **Editing:** inline text editing, element create/delete/duplicate, editing inside groups, multi-select, snapping.
- **APIs and formats:** typed CRUD domain objects, object-level generation, DOCX/XLSX object models.

## Contributing

Contributions are welcome. Good places to start are rendering coverage for a feature
your decks use, editing operations, and **WordprocessingML** / **SpreadsheetML** support.
Join the [Discord server](https://discord.gg/tg9ph67zTh) to coordinate, or open an issue or PR.

```bash
bun install
bun run test
bun run typecheck
bun run build
```

## Acknowledgements

Prior art that informed this space: [`PptxGenJS`](https://github.com/gitbrent/PptxGenJS),
[`oxml.js`](https://github.com/jiteshkumawat/oxml.js), Eric White's `OpenXML-SDK-JS`, and
[`openxml`](https://github.com/rangatia/openxml/tree/master).

## License

MIT. See [`LICENSE`](./LICENSE) and [`packages/neoxml/LICENSE`](./packages/neoxml/LICENSE).
