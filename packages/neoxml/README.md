# neoxml

> **Open XML as objects, not just files.** Platform-agnostic in-memory document objects, resolved scene graph, text layout, and lossless OPC package I/O for PresentationML (`.pptx`) — zero runtime dependencies, MIT.

`neoxml` is the backend library for reading, inspecting, modifying, laying out, and saving Open XML documents without an Office install. It keeps your data as **platform-agnostic objects** (slides, shapes, text, fills, transforms, scene graph) instead of tying you to the XML or to a single renderer.

Today it implements **PresentationML (`.pptx`)** end-to-end. The OPC package and XML layers are generic OOXML foundations; WordprocessingML/SpreadsheetML object models and builders can be added on top (DOCX rendering is not implemented yet).

## Why

- **Read + modify + render + write**, not just generation. `PptxGenJS` is a write-only builder; `neoxml` parses existing decks, resolves theme/master/layout inheritance into a renderer-agnostic `SlideScene`, lets you edit the document, and saves a valid `.pptx` with untouched parts preserved byte-for-byte (raw compressed streams are reused on save).
- **Platform-agnostic.** The core entry has no DOM dependency. `SlideScene` is plain typed data in pixels; pass it to the optional Canvas2D backend, serialize it to JSON for a native/Rune/WebGPU renderer, or drive your own.
- **Zero runtime dependencies.** Zip, XML parser/serializer, color resolution, text layout, and editing are all in-package, using standard Web APIs (`DecompressionStream`/`CompressionStream`, `TextDecoder`, typed arrays) that work in browsers and Bun/Node.
- **Lazy by design.** Opening a deck indexes the zip central directory only; parts are inflated on demand and media is decoded only when needed.

## Install

```bash
npm install neoxml
# or
bun add neoxml
```

Subpaths:

- `neoxml` — core: OPC package, XML, `Presentation` model, `SceneBuilder`, `SlideScene` types, text layout, `EditableDocument`, hit-testing, XML serializer. No DOM required.
- `neoxml/canvas2d` — optional browser/Canvas2D helpers: `renderSlide`, `ImageStore`, `createCanvasTextMeasurer`.

## Quick start

### Render a slide (browser / Bun)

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

const scene = await builder.buildSlide(1); // SlideScene, renderer-agnostic px data
const images = new ImageStore(presentation.pkg);
await images.load(collectImageParts(scene));
renderSlide(ctx, scene, { images });
```

`scale: 1` = 96 dpi (1 px = 9525 EMU). The scene graph carries resolved transforms, paints, text runs/lines, tables, images, groups, and fidelity warnings — no XML references.

### Edit and save

```ts
import { EditableDocument } from "neoxml";

const doc = await EditableDocument.open(bytes);
const scene = await doc.scene(1);
const hit = await doc.hitTest(1, sceneX, sceneY); // scene-graph hit-testing (rotation/flip/groups/z-order)

if (hit) {
  await doc.translateNode(1, hit.node.id, 24, 0);
  await doc.updateNodeTransform(1, hit.node.id, { rotation: 15, width: 320 });
  // previewTransform() updates the cached scene without touching XML/history
}

await doc.undo(1);
await doc.redo(1);
const saved: Uint8Array = await doc.save(); // untouched parts keep their original compressed bytes
```

### Lower-level pieces

```ts
import {
  OpcPackage,      // zip/OPC parts, relationships, content types, save
  Presentation,    // lazy PresentationML slide/element views
  parseXml,        // zero-dep single-pass XML parser
  serializeXml,    // XML tree -> OOXML part
  layoutText,      // measured text layout with injectable TextMeasurer
  hitTest,         // pure scene-graph hit testing
} from "neoxml";
```

## Architecture

```
4. Renderer backend (optional)   neoxml/canvas2d — or your own (WebGPU, Skia, Rune, ...)
3. Scene graph / layout          SlideScene: resolved px transforms, paints, text lines, tables
2. Document objects + edits      Presentation model, EditableDocument, hitTest, undo/redo
1. OPC package + XML             OpcPackage (zip, rels, parts), XML parser/serializer
```

### Performance

Bun 1.5, 50 MB / 76-slide test deck (`MAHC Template (1).pptx`, 442 parts): open ~2 ms, parse all slides ~20 ms, save ~16–20 ms. Canvas2D scene build + render for all 76 slides is ~42 ms warm at 1280×720. The repo's `apps/harness` tracks fidelity/perf against reference renders.

## Scope / status (v0.1, pre-release)

Working: OPC read/write, lazy part inflate, lossless save, PresentationML slide/element model, theme/master/layout inheritance, solid/linear/radial fills, images (crop incl. negative `srcRect`, `alphaModFix`), tables (grid sizing + row auto-grow), groups, connectors, rich text layout (runs, wrapping, hyphen breaks, justify, bullets, vertical anchors, `normAutofit`, `endParaRPr`), transforms/rotation/flip, hit-testing, XML transform edits with undo/redo, Canvas2D renderer.

Not yet: transitions/animations (`p:transition`/`p:timing`), video/audio media, charts/SmartArt/OLE, shadows/glow/effects, pattern fills, inline text editing / element creation/deletion, DOCX/XLSX builders. Rendered fidelity against PowerPoint/Google Slides is tracked in the harness; remaining deltas are mostly font-file/version differences.

## Development

From the repo root (`28-neoxml`):

```bash
bun install
bun run test         # 258 unit/fixture tests
bun run typecheck
bun run build        # emits packages/neoxml/dist (JS + d.ts)
bun run bench        # core open/parse/save timings
bun run inspect path/to/file.pptx
```

`apps/harness` is a separate consumer of this package (visual scoreboard, editing demo); `moveable`, `playwright` and test-only tooling live there, not in `neoxml`.

## License

MIT © 2026 Ezra En Yong. See `LICENSE`.
