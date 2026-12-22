<p align="center">
  <img src="./assets/banner.svg" alt="neoxml — Open XML as objects, not just files." width="100%" />
</p>

<p align="center">
  <a href="./LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-3b82f6?style=flat-square" /></a>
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
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#api-at-a-glance">API</a> ·
  <a href="#fidelity--performance">Fidelity</a> ·
  <a href="#scope--roadmap">Scope</a> ·
  <a href="#contributing">Contributing</a>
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
  <img src="./assets/architecture.svg" alt="neoxml architecture: OPC + XML, document objects, scene graph, optional renderer" width="100%" />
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

## Install

```bash
npm install neoxml
# or
bun add neoxml
```

> v0: install from source or a local build (`bun run build` in the workspace) until a
> release is published.

| Entry | What you get | DOM required |
|---|---|---|
| `neoxml` | OPC package, XML, `Presentation` model, `SceneBuilder`, `SlideScene` types, text layout, `EditableDocument`, `hitTest` | no |
| `neoxml/canvas2d` | `renderSlide`, `ImageStore`, `collectImageParts`, `createCanvasTextMeasurer` | browser canvas / OffscreenCanvas |

## Quick start

### Render a slide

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

`scale: 1` = 96 dpi (1 px = 9525 EMU). The scene carries resolved transforms, paints, text
runs/lines, tables, images, groups and fidelity warnings — no XML references.

**Use another renderer?** `SlideScene` is JSON-serializable data. Send it across a process
or language boundary and draw it with WebGPU, Skia, Rune or anything else:

```ts
const payload = JSON.stringify(await builder.buildSlide(1));
```

### Edit and save

```ts
import { EditableDocument } from "neoxml";

const doc = await EditableDocument.open(bytes);
const scene = await doc.scene(1);
const hit = await doc.hitTest(1, sceneX, sceneY); // rotation / flip / groups / z-order aware

if (hit) {
  await doc.translateNode(1, hit.node.id, 24, 0);
  await doc.updateNodeTransform(1, hit.node.id, { rotation: 15, width: 320 });
  // doc.previewTransform(...) updates the cached scene without touching XML or history
}

await doc.undo(1);
await doc.redo(1);
const saved: Uint8Array = await doc.save(); // untouched parts keep original compressed bytes
```

### Inspect a deck

```ts
import { Presentation, flattenElements } from "neoxml";

const presentation = await Presentation.open(bytes);
console.log(presentation.slideCount, presentation.slideSize);

const slide = await presentation.slide(1);
for (const element of flattenElements(slide.elements)) {
  console.log(element.kind, element.name, element.transform);
}
```

### Lower-level pieces

```ts
import {
  OpcPackage,   // zip/OPC parts, relationships, content types, lossless save
  openZip,      // zip central-directory reader (Zip64, lazy inflate)
  writeZip,     // zip writer with raw-stream passthrough
  parseXml,     // zero-dep single-pass XML parser
  serializeXml, // XML tree -> OOXML part
  layoutText,   // measured text layout with an injectable TextMeasurer
  hitTest,      // pure scene-graph hit testing
} from "neoxml";
```

## API at a glance

| Area | Key exports | Entry |
|---|---|---|
| OPC package | `OpcPackage`, `openZip`, `writeZip`, `crc32`, `deflateRaw` | `neoxml` |
| XML | `parseXml`, `serializeXml`, `childrenNamed`, `childNamed`, `attr`, `textContent` | `neoxml` |
| Document model | `Presentation`, `Slide`, `SlideElement`, `flattenElements` | `neoxml` |
| Scene graph | `SceneBuilder`, `buildSlideScene`, `SlideScene`, `SceneNode`, `SceneText` | `neoxml` |
| Text layout | `layoutText`, `TextMeasurer`, `FontSpec` | `neoxml` |
| Editing | `EditableDocument`, `hitTest`, `NodeTransformPatch` | `neoxml` |
| Canvas2D backend | `renderSlide`, `ImageStore`, `collectImageParts`, `createCanvasTextMeasurer` | `neoxml/canvas2d` |

**Document model (what gets rendered)** — theme, master and layout inheritance; solid,
linear and radial (`a:path`) fills; images with crop (including negative `srcRect`) and
`alphaModFix` opacity; tables with `a:tblGrid` sizing and row auto-grow; groups and
connectors; rich text (runs, wrapping, hyphen breaks, justify, bullets, vertical anchors,
`normAutofit`, `a:endParaRPr`); transforms, rotation and flip.

**Editing** — scene-graph hit-testing, transform patches (move / resize / rotate), cached
scene previews, document-wide undo/redo, and lossless save-back. Current limits: top-level
nodes only (editing children inside a group throws), no inline text editing, element
creation/deletion/duplication, multi-select or snapping yet.

## Fidelity & performance

Measured against a 50 MB, 76-slide real-world deck (442 parts, 52 images) with the
repo's native-resolution visual scoreboard (3000×1687 reference PNGs, 75 comparable
slides, pixelmatch):

| Metric | Strict mismatch | Structural (non-AA) mismatch |
|---|---:|---:|
| Mean | **0.58%** | **0.41%** |
| Median | **0.39%** | **0.21%** |
| p95 | **1.88%** | **1.65%** |
| Worst | **2.49%** | **2.25%** |

All 75 slides are under 3% strict mismatch. Residual error is dominated by font-file /
version differences (e.g. Playfair Display SemiBold, Koulen, Bebas), not layout origins.

| Operation (Bun 1.5, warm) | Time |
|---|---:|
| Open 50 MB deck (zip index only) | ~2 ms |
| Parse all 76 slides | ~19 ms |
| Save edited deck (raw-stream reuse) | ~16–20 ms |
| Scene build + Canvas2D render, all 76 slides at 1280×720 | ~42 ms |

The fidelity scoreboard and Playwright editing harness live in a separate app
(`apps/harness` in the source repo), not in the published package.

## Scope & roadmap

**Working today (v0, pre-release)**

- OPC read/write, lazy inflate, lossless save preserving untouched compressed streams
- PresentationML slide/element model with theme/master/layout inheritance
- Renderer-agnostic `SlideScene` + measured text layout
- Canvas2D renderer (optional subpath)
- Transform editing with hit-testing, preview, undo/redo, lossless save

**Not yet**

- Transitions and animations (`p:transition`, `p:timing`)
- Video/audio media, charts, SmartArt, OLE
- Effects (shadows, glow), pattern fills
- Inline text editing, element create/delete/duplicate, multi-select, snapping
- Typed domain-object CRUD API and object-level slide/shape generation
- WordprocessingML (`.docx`) and SpreadsheetML (`.xlsx`) object models

## Contributing

Contributions are welcome — especially **WordprocessingML** and **SpreadsheetML** support.
Join the [Discord server](https://discord.gg/tg9ph67zTh) to coordinate, or open an issue/PR.

```bash
bun install
bun run test         # 258 unit / fixture / regression tests
bun run typecheck    # package + harness
bun run build        # emits packages/neoxml/dist (ESM + .d.ts)
bun run inspect path/to/file.pptx   # inspect a deck
bun run harness      # http://localhost:4870 — presentation / editor harness
```

Package-only scripts (`cd packages/neoxml`): `bun run test`, `bun run typecheck`,
`bun run build`, `bun run bench`, `bun run inspect`.

## Acknowledgements

Standing on the shoulders of [`oxml.js`](https://github.com/jiteshkumawat/oxml.js),
[`PptxGenJS`](https://github.com/gitbrent/PptxGenJS), Eric White's `OpenXML-SDK-JS`, and
[`openxml`](https://github.com/rangatia/openxml/tree/master).

## License

MIT © 2026 Ezra En Yong. See [`LICENSE`](./LICENSE).
