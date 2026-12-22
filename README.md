<p align="center">
  <img src="./packages/neoxml/assets/banner.svg" alt="neoxml — Open XML as objects, not just files." width="100%" />
</p>

<p align="center">
  <a href="./packages/neoxml/LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-3b82f6?style=flat-square" /></a>
  <img alt="zero runtime dependencies" src="https://img.shields.io/badge/runtime%20deps-0-14b8a6?style=flat-square" />
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white" />
  <img alt="PresentationML first" src="https://img.shields.io/badge/PresentationML-first-8b5cf6?style=flat-square" />
  <img alt="status: v0 pre-release" src="https://img.shields.io/badge/status-v0%20pre--release-f59e0b?style=flat-square" />
</p>

<p align="center">
  <a href="https://discord.gg/tg9ph67zTh"><img alt="Join our Discord server!" src="https://invidget.switchblade.xyz/tg9ph67zTh" /></a>
</p>

<p align="center">
  <strong>Parse · modify · generate · render</strong> Office Open XML files as live, platform-agnostic objects.<br />
  PresentationML (`.pptx`) today — built for the web, Bun and native hosts. No Office install, no DOM in core, zero runtime dependencies.
</p>

> [!WARNING]
> **v0, pre-release.** `neoxml` is not ready for production usage yet — APIs will move as the object model and renderer mature.

<p align="center">
  <a href="#why-neoxml">Why</a> ·
  <a href="#origin">Origin</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#workspace">Workspace</a> ·
  <a href="#fidelity--performance">Fidelity</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="./packages/neoxml/README.md"><strong>Library docs →</strong></a> ·
  <a href="./apps/harness/README.md"><strong>Harness docs →</strong></a>
</p>

---

## Why neoxml

`neoxml` is a dynamic Open XML interface for **reading, inspecting, modifying, generating and
rendering** Office Open XML documents without an Office install. Most JavaScript `.pptx`
tooling is **write-only** — it generates a deck from a script and cannot open, inspect, edit
or re-render an existing one. `neoxml` treats Open XML as **live objects** instead.

| | PptxGenJS | Raw XML / JSZip | Office automation | **neoxml** |
|---|:---:|:---:|:---:|:---:|
| Open existing `.pptx` | — | manual | requires Office | ✅ |
| Resolve theme / master / layout inheritance | — | manual | ✅ | ✅ |
| Renderer-agnostic scene graph | — | — | — | ✅ `SlideScene` |
| Edit and save back losslessly | — | manual | ✅ | ✅ untouched parts keep raw bytes |
| Runs in browser + Bun/Node | ✅ | ✅ | — | ✅ |
| Runtime dependencies | some | JSZip | Office | **0** |

**Design principles**

- **Objects, not XML.** Consumers work with slides, shapes, text, transforms, paints and
  a resolved `SlideScene` in pixels. OOXML is an internal serialization detail; unknown
  parts and unknown XML survive a round-trip untouched.
- **Renderer-agnostic boundary.** `SlideScene` is plain typed data. Hand it to the optional
  Canvas2D backend, serialize it to JSON for a native/Rune/WebGPU renderer, or drive your
  own. HTML/DOM is never the source of truth.
- **Platform-agnostic core.** `neoxml` imports no DOM globals. Zip, XML, color resolution,
  text layout and editing are in-package on standard Web APIs (`DecompressionStream`,
  `CompressionStream`, `TextDecoder`, typed arrays).
- **Lazy and lossless.** Opening indexes the zip central directory only; parts inflate on
  demand; media decodes only when needed; saving reuses raw compressed streams for every
  part you did not touch.

## Origin

> *Originally described as "a reactive interface that allows you to parse, modify, generate
> and render Office Open XML files (`.pptx`, `.docx`, `.xlsx`)."*

`neoxml` started as a planned Bun fork of [`oxml.js`](https://github.com/jiteshkumawat/oxml.js).
That library was primarily focused on `.xlsx` and did not support ESM, so a complete rewrite
made more sense. The API is being rebuilt from scratch, drawing on the hard-won expertise of
projects that are no longer actively maintained:

- [`PptxGenJS`](https://github.com/gitbrent/PptxGenJS) — by @gitbrent
- Eric White's `OpenXML-SDK-JS` and its MIT-licensed spiritual successor
  [`openxml`](https://github.com/rangatia/openxml/tree/master)

**Primary use cases**

- **PPTX file parsing** — open existing decks, resolve theme/master/layout inheritance, inspect slides and elements
- **PPTX generation & modification** — edit transforms and save back losslessly; object-level generation is on the roadmap
- **PPTX rendering** — draw from a renderer-agnostic scene graph (Canvas2D today; WebGPU, Skia or native hosts via `SlideScene` JSON)

As the primary use case is **PresentationML**, contributions for **WordprocessingML
(`.docx`)** and **SpreadsheetML (`.xlsx`)** are greatly appreciated — the OPC package and XML
layers are already format-agnostic. Hop into the [Discord server](https://discord.gg/tg9ph67zTh)
if you'd like to help.

## Architecture

<p align="center">
  <img src="./packages/neoxml/assets/architecture.svg" alt="neoxml architecture: OPC + XML, document objects, scene graph, optional renderer" width="100%" />
</p>

```
4. Renderer backend (optional)   neoxml/canvas2d · WebGPU / Skia · Rune or any native host
3. Scene graph + layout          SlideScene: resolved px transforms, paints, text lines, tables
2. Document objects + edits      Presentation · EditableDocument · hitTest · undo/redo
1. OPC package + XML             OpcPackage (zip, parts, rels) · XML parser/serializer
```

Today **PresentationML (`.pptx`)** is implemented end-to-end. The OPC package and XML
layers are generic OOXML foundations; WordprocessingML/SpreadsheetML object models and
layout builders can be added on top (DOCX/XLSX rendering is not implemented yet).

## Quick start

```bash
bun install
bun run test         # 258 unit / fixture / regression tests
bun run typecheck    # package + harness
bun run build        # emits packages/neoxml/dist (ESM + .d.ts)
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

const scene = await builder.buildSlide(1); // SlideScene — renderer-agnostic px data
const images = new ImageStore(presentation.pkg);
await images.load(collectImageParts(scene));
renderSlide(ctx, scene, { images });
```

Full API, editing examples and fidelity tables: [`packages/neoxml/README.md`](./packages/neoxml/README.md).

## Workspace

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

**Boundary rules**

- `neoxml` core (`packages/neoxml/src/index.ts`) is platform-agnostic and DOM-free at
  import time. `SlideScene` is the renderer-agnostic boundary; edit operations are
  document operations, not XML writes in the public API.
- Browser/Canvas2D helpers live in the `neoxml/canvas2d` subpath (`renderSlide`,
  `ImageStore`, `createCanvasTextMeasurer`).
- `apps/harness` is only a consumer: Moveable, Playwright, pixelmatch, pngjs and the MAHC
  fidelity fixtures live there. The editor can move to another shell (e.g. Rune) without
  touching the library.

**Commands** (from this folder, `28-neoxml/`)

```bash
bun run inspect <file.pptx>   # inspect a deck
bun run bench                 # core timings
bun run harness               # http://localhost:4870 — presentation / editor harness
bun run visual                # native 3000×1687 fidelity + perf scoreboard
bun run edit-test             # Playwright Moveable editing flow
```

## Fidelity & performance

Native-resolution scoreboard (3000×1687 reference PNGs, 75 comparable slides of a 50 MB /
76-slide deck, pixelmatch):

| Metric | Strict mismatch | Structural (non-AA) mismatch |
|---|---:|---:|
| Mean | **0.58%** | **0.41%** |
| Median | **0.39%** | **0.21%** |
| p95 | **1.88%** | **1.65%** |
| Worst | **2.49%** | **2.25%** |

All 75 slides are under 3% strict mismatch; residual error is dominated by font-file /
version differences. Warm timings (Bun 1.5): open ~2 ms, parse all 76 slides ~19 ms,
save ~16–20 ms, full scene build + Canvas2D render ~42 ms at 1280×720.

**Status**

- **PresentationML (`.pptx`)**: read, resolve, render, edit transforms, save — MVP.
- **Editing**: scene-graph hit-testing, transform edits, undo/redo, lossless save;
  Moveable overlay demo lives in `apps/harness`.
- **Not yet**: transitions/animations, video/audio, charts/SmartArt, effects, pattern
  fills, inline text editing, element CRUD, typed domain-object API, DOCX/XLSX.
- **Rune / PsychoScript spike** (`../29-rune-spike/README.md`, EN-334): do not host the
  engine inside PsychoScript; use a versioned `SlideScene` JSON boundary and a native
  renderer. PsychoScript fits plugins / UI scripts.

## Contributing

Contributions are welcome — especially **WordprocessingML** and **SpreadsheetML** support.
Join the [Discord server](https://discord.gg/tg9ph67zTh) to coordinate, or open an issue/PR.

```bash
bun install
bun run test
bun run typecheck
bun run build
```

## Acknowledgements

Standing on the shoulders of [`oxml.js`](https://github.com/jiteshkumawat/oxml.js),
[`PptxGenJS`](https://github.com/gitbrent/PptxGenJS), Eric White's `OpenXML-SDK-JS`, and
[`openxml`](https://github.com/rangatia/openxml/tree/master).

## License

MIT. See [`LICENSE`](./LICENSE) and [`packages/neoxml/LICENSE`](./packages/neoxml/LICENSE).
