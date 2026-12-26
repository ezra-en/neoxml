<p align="center">
  <img src="./assets/banner.svg" alt="neoxml — Open XML as objects, not just files." width="100%" />
</p>

<p align="center">
  <a href="./LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square" /></a>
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
> **v0, pre-release.** `neoxml` is not ready for production use. APIs will change, and many PowerPoint features are [not supported yet](#scope--roadmap).

<p align="center">
  <a href="#why-neoxml">Why</a> ·
  <a href="#goals--use-cases">Goals</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#api-at-a-glance">API</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#scope--roadmap">Scope</a> ·
  <a href="#contributing">Contributing</a>
</p>

---

## Why neoxml

Creating a new `.pptx` from code is well served in JavaScript. Working with a deck
**someone else made** is harder: a shape's position, font or color may live on the slide,
its layout, its master or the theme, and saving must not destroy the parts your code
doesn't understand.

`neoxml` parses the deck, resolves that inheritance into a `SlideScene` (plain px data),
lays out the text, lets you render and edit it, and saves it back with untouched parts
byte-preserved in their compressed form.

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
  you don't edit keep their original bytes. Edited slides are re-serialized from the
  parsed tree, so elements `neoxml` doesn't model are retained (XML comments are not).
- **One renderer boundary.** `SlideScene` is typed data with no XML or DOM references.
- **No DOM in core.** Zip, XML, color resolution, text layout and editing are in-package,
  built on standard Web APIs (`DecompressionStream`, `CompressionStream`, `TextDecoder`,
  typed arrays).
- **Lazy by default.** Opening indexes the zip central directory; parts inflate and media
  decodes only when needed.

## Goals & use cases

**Built for**

- **Presentation editors** (web or native): load a user's deck, draw it, let them move, resize and rotate shapes, and give the file back.
- **Slide automation and pipelines**: inspect decks, read text and structure, adjust layout and save.
- **Previews and viewers**: render slides client-side, without uploading files to a conversion service.

**Not the right tool yet if you need** to generate decks from scratch, rewrite text
content through a high-level API, or play animations and video.

**Non-goals**

- Office installation or COM automation
- HTML/DOM as the document's source of truth
- Runtime dependencies

**PresentationML** comes first. The OPC package and XML layers are format-agnostic, and
contributions toward **WordprocessingML (`.docx`)** and **SpreadsheetML (`.xlsx`)** are
very welcome.

## Architecture

<p align="center">
  <img src="./assets/architecture.svg" alt="neoxml architecture: OPC + XML, document objects, scene graph, optional renderer" width="100%" />
</p>

```
4. Renderer backend (optional)   neoxml/canvas2d · or your own: WebGPU / Skia / native
3. Scene graph + layout          SlideScene: resolved px transforms, paints, text lines, tables
2. Document objects + edits      Presentation · EditableDocument · hitTest · undo/redo
1. OPC package + XML             OpcPackage (zip, parts, rels) · XML parser/serializer
```

## Install

`neoxml` is not on npm yet. Build it from source:

```bash
git clone https://github.com/ezra-en/neoxml.git
cd neoxml
bun install
bun run build        # emits packages/neoxml/dist (ESM + .d.ts)
```

Then add `packages/neoxml` to your project as a local dependency.

| Entry | What you get | DOM required |
|---|---|---|
| `neoxml` | OPC package, XML, `Presentation` model, `SceneBuilder`, `SlideScene` types, text layout, `EditableDocument`, `hitTest` | no |
| `neoxml/canvas2d` | `renderSlide`, `ImageStore`, `collectImageParts`, `createCanvasTextMeasurer` | canvas / OffscreenCanvas |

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

const scene = await builder.buildSlide(1); // slides are 1-based
canvas.width = scene.width;
canvas.height = scene.height;

const images = new ImageStore(presentation.pkg);
await images.load(collectImageParts(scene));
renderSlide(ctx, scene, { images });
```

`scale: 1` is 96 dpi (1 px = 9525 EMU). Load the deck's fonts before building the scene,
because text is measured at build time. `scene.warnings` lists unsupported features found
on the slide.

**Using another renderer?** `SlideScene` is JSON-serializable. Send it across a process or
language boundary and draw it with whatever you like:

```ts
const payload = JSON.stringify(await builder.buildSlide(1));
```

Image nodes reference package part names; read their bytes with `presentation.pkg.bytes(part)`.

### Edit and save

```ts
import { EditableDocument } from "neoxml";

const doc = await EditableDocument.open(bytes);
const hit = await doc.hitTest(1, sceneX, sceneY); // handles rotation, flips, groups, z-order

if (hit) {
  const { id } = hit.path[0]!; // edits apply to top-level nodes; hit.node may be a group child
  await doc.translateNode(1, id, 24, 0);
  await doc.updateNodeTransform(1, id, { rotation: 15, width: 320 });
  // doc.previewTransform(...) updates the cached scene without touching XML or history
}

await doc.undo(1); // history is document-wide
await doc.redo(1);
const saved: Uint8Array = await doc.save(); // untouched parts keep their compressed bytes
```

### Inspect a deck

```ts
import { Presentation, flattenElements } from "neoxml";

const presentation = await Presentation.open(bytes);
console.log(presentation.slideCount, presentation.slideSize); // size in EMU

const slide = await presentation.slide(1);
for (const element of flattenElements(slide.elements)) {
  console.log(element.kind, element.name, element.text, element.transform);
}
```

`slide.elements` reflects what is on the slide itself (EMU). Use `SceneBuilder` for
inherited values resolved to pixels.

### Animate, transition and morph

`SlideScene.timeline` carries a normalized `SlideTimeline` parsed from `p:timing`;
sampling is pure and deterministic at an explicit `timeMs` (no wall clock):

```ts
import { sampleSlideAt, sampleMorphScene, describeTransition } from "neoxml";
import { renderTransition2D } from "neoxml/canvas2d";

const frame = sampleSlideAt(scene, 1200); // effective SlideScene at 1.2s
renderSlide(ctx, frame, { images });

// Slide transition: Canvas2D Tier-0 effects (fade/push/wipe/etc.) with honest fallback
const effect = describeTransition(scene2.transition);
if (effect) {
  const result = renderTransition2D(ctx, {
    effect,
    progress: 0.5,
    width: scene.width,
    height: scene.height,
    from: { width: scene.width, height: scene.height, draw: (c) => renderSlide(c, frame, { images }) },
    to: { width: scene2.width, height: scene2.height, draw: (c) => renderSlide(c, scene2, { images }) },
  });
  if (!result.exact) console.warn(result.warning);
}

// Morph is vector-level, not a texture shader:
const morph = sampleMorphScene(scene1, scene2, scene2.transition, 0.5);
renderSlide(ctx, morph.scene, { images });
```

For 3D/shader transitions (`cube`, `flip`, `doors`, `gallery`, `rotate`, `orbit`, `ripple`,
`vortex`, plus `fade`/`push`/`wipe`), use the optional WebGL2 compositor:

```ts
import { createWebGL2TransitionRenderer } from "neoxml/webgl2";

const gpu = createWebGL2TransitionRenderer(canvas);
gpu.render({ effect, progress, width, height, from, to }); // falls back to fade with exact:false
```

Timeline parsing, sampler math, transition tiers and the fidelity plan are documented in
[`docs/transitions.md`](https://github.com/ezra-en/neoxml/blob/main/docs/transitions.md).

### Lower-level pieces

```ts
import {
  OpcPackage,   // zip/OPC parts, relationships, content types, save
  openZip,      // zip central-directory reader (Zip64, lazy inflate)
  writeZip,     // zip writer with raw-stream passthrough
  parseXml,     // zero-dependency XML parser
  serializeXml, // XML tree -> OOXML part
  layoutText,   // text layout with an injectable TextMeasurer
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
| Animation | `SlideTimeline`, `parseSlideTimeline`, `sampleSlideAt`, `sampleTimelineDuration`, `AnimationPlayer` | `neoxml` |
| Media | `extractSlideMedia`, `mediaAt`, `SlideMediaCue` | `neoxml` |
| Export plan | `planExport`, `frameInfoAt`, `ExportPlan` | `neoxml` |
| Transitions | `describeTransition`, `classifyTransition`, `sampleMorphScene` | `neoxml` |
| Canvas2D backend | `renderSlide`, `ImageStore`, `collectImageParts`, `createCanvasTextMeasurer`, `renderTransition2D`, `renderExportFrame` | `neoxml/canvas2d` |
| WebGL2 transitions | `createWebGL2TransitionRenderer`, `WEBGL2_TRANSITION_CAPABILITIES` | `neoxml/webgl2` |
| DOM media store | `DomMediaStore` | `neoxml/media-dom` |

**What the scene resolves:** theme, master and layout inheritance; solid, linear and
radial fills; images with crop and `alphaModFix` opacity; tables with grid sizing and row
auto-grow; charts (2D bar/column, line, area, pie, doughnut and basic scatter from cached
values); SmartArt diagrams (pre-rendered drawing shapes, text, fills, pictures and
groups); groups and connectors; rich text (runs, wrapping, hyphen breaks, justification,
bullets, vertical anchors, `normAutofit`); position, rotation and flip. Slide transitions,
timing/animation summaries and hyperlink/action targets are captured as typed metadata on
`SlideScene`.

## Benchmarks

The public starter corpus + test harness live in
[`benchmarks/`](https://github.com/ezra-en/neoxml/tree/main/benchmarks): **49 license-clean
OOXML fixtures (18.47 MB)** covering Strict OOXML, charts, SmartArt, ink, animation, VBA/
ActiveX, OLE attachments, financial models and a CC0 PowerPoint game. The harness checks
open/parse/scene-build/edit/raw-byte-preserving save across `.pptx`/`.pptm`/`.ppsx` and
OPC-level open/XML-wellformedness/round-trip for `.docx`/`.xlsx`/`.xlsb`/`.ods`.

Current result: **47 ok, 2 expected unsupported (encrypted), 0 fail**. The full benchmark
plan (synthetic decks, Bun + Chromium perf, fidelity scoring) is in
[`docs/benchmarks.md`](https://github.com/ezra-en/neoxml/blob/main/docs/benchmarks.md). No
private-deck performance or fidelity numbers are published.

The scoreboard and editing harness live in
[`apps/harness`](https://github.com/ezra-en/neoxml/tree/main/apps/harness), not in the
published package; they can score any deck you supply.

## Scope & roadmap

**Working today (v0, pre-release)**

- OPC read/write, Zip64 reading, lazy inflate, save that preserves untouched compressed streams
- PresentationML slide/element model with theme/master/layout inheritance
- Renderer-agnostic `SlideScene` with measured text layout
- ChartML parsing (cached values, series, categories, legend, titles) and Canvas2D chart rendering
- SmartArt diagram rendering from pre-rendered drawing parts (shapes, text, fills, pictures, groups)
- Full `p:timing` timeline parser (triggers, click steps, behaviors, keyframes, motion paths, text builds)
- Deterministic animation sampler (`sampleSlideAt`) for appear/exit, fade/wipe/slide, motion, scale, rotate, color, set/attr
- Slide transitions: descriptor classifier, Canvas2D Tier-0 compositor, vector Morph sampler, WebGL2 3D/distortion shader pack
- Animation playback controller: `AnimationPlayer` (play/pause/tick/seek/next/previous/trigger, click-step waiting, loop/autoplay, `sample()`)
- Media cues: embedded video/audio extraction (`SlideScene.media`), `mediaAt` schedule, `DomMediaStore` in `neoxml/media-dom`
- Fixed-fps export: `planExport`/`frameInfoAt` (slide + transition segments) and Canvas2D `renderExportFrame`
- Slide transitions, timing/animation summary and hyperlink/action metadata on `SlideScene`
- Canvas2D renderer (optional subpath)
- Transform editing of top-level shapes with hit-testing, preview and undo/redo

**Not yet**

| Area | Missing |
|---|---|
| Rendering | OLE, shadows/glow and other effects, pattern fills, custom geometry, some preset shapes; 3D/radar/bubble/surface charts and combo charts beyond the first chart type |
| Playback | GUI player wiring (transport/click-step UI in app), video/audio sync in the renderer loop, actual encoder/muxer (WebCodecs/ffmpeg) |
| Fidelity | Calibration fixes from COM pass 1 (easing, soft wipe, morph sequential schedule, transition default durations, font inheritance, checker 3D tile flip) |
| Editing | Inline text editing, element create/delete/duplicate, editing inside groups, multi-select, snapping |
| APIs | Typed CRUD domain objects, object-level slide and shape generation |
| Formats | `.docx` and `.xlsx` object models |

## Contributing

Contributions are welcome. Good places to start are rendering coverage for a feature your
decks use, editing operations, and **WordprocessingML** / **SpreadsheetML** support.
Join the [Discord server](https://discord.gg/tg9ph67zTh) to coordinate, or open an
[issue](https://github.com/ezra-en/neoxml/issues) or PR.

From the repository root:

```bash
bun install
bun run test         # unit / fixture / regression tests
bun run typecheck    # package + harness
bun run build
bun run inspect path/to/file.pptx
```

## Acknowledgements

Prior art that informed this space: [`PptxGenJS`](https://github.com/gitbrent/PptxGenJS),
[`oxml.js`](https://github.com/jiteshkumawat/oxml.js), Eric White's `OpenXML-SDK-JS`, and
[`openxml`](https://github.com/rangatia/openxml/tree/master).

## License

MIT © 2026 Ezra En Yong. See [`LICENSE`](./LICENSE).
