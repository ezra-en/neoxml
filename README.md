# 28-neoxml — live Open XML document engine (spike)

> Started 2026-12-19. Fresh spike folder. Deliberately does **not** reuse
> `9-powerpoint-compat/2-neoxml` or `16-slides-compat/7-visual-harness`.

## The bet

DynDeck is web-first. We cannot assume a PowerPoint licence, and on the web there is
nothing to delegate rendering to. To compete with Google Slides we need our own
**in-memory, manipulable PresentationML model** and a **live renderer** that draws
from it — with lossless `.pptx` round-trip so files can be opened, edited and saved
without an Office install.

The renderer is not allowed to treat HTML/DOM as the document's source of truth.
A computed scene graph is the boundary: the renderer consumes it, editing
mutates the model beneath it, and DOM is reserved for an active text-editing
overlay (caret / IME / selection / accessibility) only.

## Environment assumption (2026-12-19)

- Bun 1.4.5 (Rust-era Bun; Node 24 also present). Perf can no longer be assumed
  to come "for free" from runtime magic — we own our performance budget.
- Target runtime for the core is **browser + Bun/Node** with the same code:
  standard Web APIs only (`Uint8Array`, `DataView`, `DecompressionStream`,
  `CompressionStream`, `TextDecoder`, `Blob`, `Response`).
- **Zero runtime dependencies.** No zip library, no XML library, no DOM shim.
  Every dependency added to the hot path (open → parse → layout → render) has to
  justify itself in the benchmark.

## Architecture (four layers, strict boundaries)

```
┌──────────────────────────────────────────────────────────────┐
│ 4. Renderer backend       Canvas2D first (OffscreenCanvas,   │
│                           worker-ready); Skia/WebGPU later   │
├──────────────────────────────────────────────────────────────┤
│ 3. Scene graph / layout   inheritance resolution, geometry,  │
│                           text layout -> renderer-agnostic   │
│                           display list with stable IDs       │
├──────────────────────────────────────────────────────────────┤
│ 2. Document model         typed, lazy PresentationML views;  │
│                           raw parts linked for round-trip    │
├──────────────────────────────────────────────────────────────┤
│ 1. OPC package            zip index, part graph, rels,       │
│                           content types, media blobs;        │
│                           unknown parts pass through         │
└──────────────────────────────────────────────────────────────┘
```

### Performance rules baked in from day one

1. **Index before decode.** Opening a `.pptx` reads only the zip central directory
   and the handful of XML parts needed to list slides. Media (e.g. the 444 MB video
   inside `MAHC Template (1).pptx`) is never decompressed unless requested.
2. **Lazy, cached parts.** Decoded part bytes/text are cached per part; XML is parsed
   only when a slide/model layer asks for it.
3. **Reuse compressed bytes on save.** Unmodified parts are written back from their
   original compressed bytes (no inflate/deflate cycle); only modified/new parts are
   re-compressed.
4. **Single-pass XML parser.** Index scanning with `charCodeAt`/`indexOf`, no DOM,
   no regex hot path, whitespace-only inter-element text dropped.
5. **Benchmark gate.** `bun run bench` reports open / parse-all / save times and
   heap delta on the small fixture and the 50 MB MAHC template. Numbers go in this
   README when they change; browser timings will be tracked in the harness (M3).

## Folder layout

```
28-neoxml/
  src/
    opc/zip.ts          zip reader: EOCD (+zip64), central directory, lazy inflate
    opc/writer.ts       zip writer, crc32, deflate-raw
    opc/package.ts      OPC package: parts, rels, target resolution, save
    xml/parse.ts        zero-dep lightweight XML parser + query helpers
    model/presentation.ts  Presentation -> slides -> elements (lazy, cached)
    scene/types.ts      renderer-agnostic scene-graph contract
    scene/color.ts      theme/scheme colors + transforms (lumMod/lumOff/tint/alpha)
    scene/build.ts      SceneBuilder: OOXML -> resolved scene graph
    layout/text.ts      measured greedy wrapping, runs, bullets, justify, anchors
    layout/measure.ts   browser canvas text measurer (TextMeasurer backend)
    render/canvas2d.ts  Canvas2D scene renderer (shapes, text, images, tables)
    render/images.ts    ImageStore (part -> ImageBitmap/HTMLImage, lazy, cached)
    xml/serialize.ts    serialize parsed XML trees back to OOXML parts
    edit/hit-test.ts    scene-graph hit testing (rotation/flip/groups/z-order)
    edit/document.ts    EditableDocument: XML transform edits, undo/redo, save-back
    index.ts
  harness/
    server.ts           Bun server (deck, reference PNGs, self-hosted webfonts)
    index.html, client.ts  canvas harness: navigation, overlay, metrics, edit controls
    editor.ts           Moveable overlay: selection proxy, drag/resize/rotate, preview
    visual-test.ts      Playwright + pixelmatch scoreboard -> harness/report.json
    edit-test.ts        Playwright end-to-end edit flow (drag/resize/undo/save)
    public/fonts/       self-hosted Google Fonts used by the MAHC deck
  test/                 bun:test suites + small fixtures (205 tests)
  bench/bench.ts        M1 perf harness (open/parse/save)
  scripts/inspect.ts    CLI: print slide/element summary + timings
```

Fixtures = small copies in `test/fixtures/` (`transitions.pptx`, `text-test.pptx`,
`shape-test.pptx`). Large fidelity fixture is referenced in place:
`../16-slides-compat/MAHC Template (1).pptx` (76 slides, 50 MB archive).
Reference PNGs (75, no slide 76) live in
`../16-slides-compat/7-visual-harness/public/reference-slides`.

## Milestones

- **M0 — scope + fixture set.** Declare Safe Deck v0: solid/gradient fills, text
  with theme/master inheritance, images with crop, basic preset shapes, lines,
  tables, groups, rotation. (This README.)
- **M1 — walking skeleton: read + round-trip.** Open `.pptx` in Bun and browser;
  resolve part graph; list slides; parse slides into typed elements (shape,
  picture, table, group, connector, graphic frame; text, solid fill, transform,
  placeholder, image part); write back with untouched parts preserved; tests +
  benchmark. **Landed 2026-12-19 — 100 tests, 0 failures.**
- **M2 — scene graph + Canvas2D renderer** for the v0 subset: theme/master/layout
  inheritance, fills, transforms, image crop, preset geometry, text layout with
  measurement, z-order. **Landed 2026-12-19** — `SceneBuilder` + `layoutText` +
  `renderSlide` + `ImageStore`; theme colors/transforms, master/layout non-placeholder
  artwork (logos), placeholder chain, backgrounds (solid/gradient/bgRef/blipFill),
  rich text runs, tables (grid-sized + row auto-grow), pictures (srcRect incl.
  negative crop), radial/circle path gradients, connectors, groups.
- **M3 — fidelity scoreboard.** Harness page: Neo XML canvas vs reference PNGs
  with pixelmatch, overlay toggle, per-slide timings/warnings, full-deck browser
  benchmark, Playwright run across 76 slides with a published baseline score.
  **Landed 2026-12-19.** Results below.
- **M4 — grow Safe Deck.** (next) Remaining gaps: effects (shadow/glow/soft edge),
  pattern/image fills on shapes, more preset geometries, SmartArt/charts/OLE
  degradation reporting, text autofit refinements (slide 16 Koulen vertical
  metrics are the current worst at 7.3%), theme fonts embedding, transition/animation timeline.
- **M5 — make it live.** Model mutations (move/resize/rotate/delete, text edit),
  hit-testing from the scene graph, invalidation-driven relayout/repaint,
  undo/redo, inline text overlay, save-back preserving untouched parts,
  presentation mode + transitions (`24-transitions` fixture).
  **Landed 2026-12-19 (transform editing core + harness UI):** `hitTest` (rotation,
  flip, groups, z-order), `EditableDocument` (XML-level `a:xfrm`/`p:xfrm` edits,
  document-wide undo/redo, preview-without-commit, lossless save-back, text
  relayout on resize), XML serializer, harness Edit mode with daybrush **Moveable**
  proxies (drag/resize/rotate with ~0.5 ms preview frames), Undo/Redo/Save buttons,
  Ctrl+Z / Ctrl+Shift+Z / Esc, and `bun run edit-test` (real pointer drag/resize
  through Moveable, undo/redo, API transforms, save). Editing is top-level-node
  only for now; in-place text editing and delete are next.
- **M6 — product surface.** Streamed/lazy heavy media, OffscreenCanvas/worker
  rendering, event log → CRDT sync (`20-crdt`), layer composition.

### Text layout prior art

`1-hymngen/3-arranger-spike` (2026-12-19) measured `pretext` against PowerPoint COM
line counts: 691/720 shapes agree (96%), **100%** for installed Windows fonts, and
pinned PowerPoint's row-height convention `fontPt × 1.2 × lineSpacingMultiple`.
That is the intended basis for scene-graph text layout in M2.

## Commands

```bash
bun install
bun test                 # unit + fixture tests
bun run typecheck        # tsc --noEmit
bun run inspect test/fixtures/transitions.pptx
bun run bench            # M1 timings + heap on small fixture and MAHC template
bun run harness          # http://localhost:4870 — interactive canvas harness
bun run visual           # native-resolution (3000×1687) scoreboard: strict + AA-tolerant/structural + perf
bun run visual --slides 1-10 --skip-perf --out harness/report-smoke.json
bun run edit-test        # Playwright end-to-end editing test (Moveable + undo + save)
```

## Measured baseline

### M1 — Bun core (Bun 1.4.5, Windows, `bun run bench`, 2026-12-19)

Numbers are for zip index + `presentation.xml` + rels (`open`), lazy parse of every
slide (`parseAll`), and re-zip (`save`).

| Fixture | Archive | Parts | Slides | open | parseAll | total | save |
|---|---|---|---|---|---|---|---|
| `test/fixtures/transitions.pptx` | 0.1 MB | 45 | 5 | 3.8 ms | 11.2 ms | 15.0 ms | 0.7 ms |
| MAHC Template (1).pptx | 48.5 MB | 442 | 76 | 2.0 ms | 20.8 ms | 22.8 ms | 15.7 ms |

MAHC notes: index alone ~0.8–1.1 ms; media is never decoded during open/parse, and
all 76 slide parses run cold in ~21 ms. XML parser throughput on real OOXML parts is
roughly 30–105 MB/s.

### M2/M3 — browser (headless Chromium 151 via Playwright, 1280×720, `bun run visual`)

**Render performance (all 76 slides, fresh SceneBuilder, images cached):**

| Metric | Value |
|---|---|
| Scene build all 76 slides | **29.9 ms** |
| Canvas render all 76 slides | **11.7 ms** |
| Total scene + render | **41.6 ms** (~1,827 slides/s, avg 0.55 ms/slide, p95 1.90 ms) |
| Cold first slide (fetch 50 MB + fonts + open + build + image decode + render) | **~328 ms** (fetch 179 ms, fonts 106 ms, open/parse 6.5 ms) |
| Unique images decoded | 42 media parts across the deck, cached in `ImageStore` |

**Visual fidelity vs reference PNGs (75 slides compared at native 3000×1687, no reference downscaling):**

`bun run visual` now renders our scene at the reference PNG's exact resolution
(3000×1687; the 0.03% vertical aspect difference is squeezed at paint time) and reads
the reference PNG directly. It reports two numbers per slide:

- **strict** — pixelmatch threshold 0.12, `includeAA: false`.
- **structural** — strict-mismatched pixels that have **no** color-close reference
  pixel within a ±1px neighborhood (max channel delta ≤ 36). The remainder
  (`strict − structural`) is AA / subpixel / glyph-rasterization noise.

| Metric | Strict | Structural (non-AA) |
|---|---|---|
| Mean | **0.58%** | **0.41%** |
| Median | **0.39%** | **0.21%** |
| p95 | **1.88%** | **1.65%** |
| Worst | **2.49%** (#48 Playfair) | **2.25%** (#48) |
| Slides < 0.5% | 43 / 75 | 54 / 75 |
| Slides < 1% | 65 / 75 | 68 / 75 |
| Slides < 2% | 73 / 75 | 74 / 75 |
| Slides < 3% | 75 / 75 | 75 / 75 |
| Slides < 5% | 75 / 75 | 75 / 75 |

Worst structural: #48 2.3% (Playfair Display SemiBold version), #63 1.7%,
#16 1.7% (Koulen), #13 1.6%, #50 1.4%, #62 1.4%, #26 1.0%, #49 1.0%. Mean
AA/subpixel-tolerant difference is **0.17%**; the residual is dominated by
font-file/version advance + ink differences (Playfair, Bebas Neue, Koulen,
Montserrat), not layout origins or anti-aliasing. The earlier 1280×720 downscale
comparison is retired.

Big fidelity wins found from the (older 1280px) scoreboard, still valid: tables are sized by `a:tblGrid` columns /
`a:tr` heights (not the nominal xfrm box), rows grow to fit text, master/layout
non-placeholder artwork (MAHC logo, layout panels) is painted beneath slides, negative
OOXML `srcRect` crops extend the source rect (slide 4: 14.7% → 0.27%), and radial
`a:path` gradients use `fillToRect` + centered `createRadialGradient` (slide 15:
21.1% → 0.35%). Text baselines center ascent/descent within the line box even when the
font's metrics exceed the line height (Koulen slide 16: 10.7% → 7.3%).
Text overflow is centered around the box for middle/bottom anchors (no clamping to
0) and shape text is not clipped to the txBody box, matching PowerPoint/Google
Slides (slide 2: 3.29% → 0.17%; slide 6: 3.06% → 2.27%; slide 5 no longer clipped).
Hyphen/dash break opportunities are honored so long labels wrap like PowerPoint
(“Joshua 7:2-” / “3” with justified word spacing; slide 5: 0.73% → 0.44%).
Empty paragraphs now take their line-box size from `a:endParaRPr` and keep their
own run style in layout instead of the 18px fallback, fixing vertical centering on
slides 6–10. Display-font baselines now normalize ascent/descent to the 1.2em line
box (proportional ascent at 100%, centered extra leading >100%, 75% upward shift
<100%), canvas metrics are probed at 1000px and scaled (avoids integer rounding),
and overflowing lines are kept (`clipLines: false`): #16 7.66→1.68% structural,
#30 3.98→0.77%, #51 3.08→0.52%, #50 2.79→1.42%, #62 2.27→1.40%.
Picture image opacity (`a:alphaModFix`) is parsed into `SceneImage.opacity` and
applied around the image draw (#61 5.59→~0.2% structural), and image destination
rects snap outward to device pixels.

### M5 — editing (unit + Playwright)

- `EditableDocument` commit on MAHC slide 2: **~0.5–1.4 ms** (XML mutate + serialize +
  reparse/rebuild scene).
- `serializeXml` on a 55 KB slide: **~0.5 ms**.
- Browser preview frame during Moveable drag/resize: **~0.3–0.5 ms** (model preview
  + Canvas2D re-render).
- Save edited 50 MB deck: **~54 ms** (untouched parts still raw-compressed).
- `bun run edit-test`: PASS — canvas-click selection, real Moveable drag
  (pointer delta matched to scene px), real SE-handle resize, Ctrl+Z / Ctrl+Shift+Z,
  API rotation/resize + preview semantics, full-deck save.
- `bun test`: **258 pass**, 0 fail; `tsc --noEmit` clean. Visual baseline unchanged.

Update these tables whenever a change moves them meaningfully.
