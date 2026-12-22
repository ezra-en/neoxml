# neoxml harness + editor demo

Dev testbed and reference UI for the `neoxml` library. **Not part of the published library** — Moveable, Playwright, pixelmatch and pngjs live here only.

## What's in here

- **Presentation shell**: thumbnail rail with lazily rendered real slide thumbnails, centered bordered slide viewport, header toolbar, footer status bar, collapsible Details inspector.
- **Compare slider** (`compare-slider.ts`): Ours on the left / Reference PNG on the right via clip-path, draggable/clickable handle, keyboard (`Home/End`, arrows, `Shift+arrows`, `PageUp/PageDown`), labels, graceful no-reference state.
- **Editing demo** (`editor.ts`): daybrush **Moveable** proxies over the scene graph — click a shape to select, drag/resize/rotate with live preview rendering, commit on gesture end, undo/redo, save `.pptx` (untouched parts preserve original compressed bytes). This is one possible editor; it is not required by `neoxml`.
- **Fidelity scoreboard** (`visual-test.ts`): renders at the reference PNG's native **3000×1687** resolution (no reference downscaling), compares with pixelmatch, and separates **strict** mismatch from **structural** mismatch (strict-mismatched pixels with no color-close reference pixel within ±1px; the remainder is AA/subpixel noise). Writes `report.json` and diff images to `report/`.
- **Edit E2E test** (`edit-test.ts`): Playwright real-pointer drag/resize through Moveable, keyboard undo/redo, API transforms, preview semantics, full-deck save.

## Commands (run from the repo root `28-neoxml/`)

```bash
bun run harness          # http://localhost:4870 — interactive harness
bun run visual           # full native-res scoreboard + 1280×720 perf benchmark
bun run visual --slides 2,16 --skip-perf --out apps/harness/report-smoke.json
bun run edit-test        # Playwright editing flow
```

Harness URL params: `?slide=16` starts on a slide; `?width=3000&height=1687` compares at native reference resolution.

## Files

```
apps/harness/
  server.ts           Bun server: /deck.pptx, /reference/:file, /fonts/:file, HTML bundle
  index.html          presentation shell + compare slider + details sheet
  client.ts           deck loading, slide nav, metrics, thumbnails, compare, edit wiring
  compare-slider.ts   vanilla CompareSlider behaviour (pointer + keyboard + clip paths)
  editor.ts           Moveable overlay: selection proxy, drag/resize/rotate, preview
  visual-test.ts      Playwright + pixelmatch native-res scoreboard -> report.json
  edit-test.ts        Playwright end-to-end edit flow
  public/fonts/       self-hosted Google Fonts used by the reference deck
```

Fixtures are **not distributed** with the repository. Point the harness at your own deck:

- `DECK_PATH=/path/to/deck.pptx bun run harness` (or `--deck <path>` on `visual-test`)
- `--ref-dir <dir>` for reference PNGs named `<prefix>-<slide>.png` (the default prefix matches the original reference deck; see `referenceName()` in `client.ts`)
- `--slides 2,16 --skip-perf --out apps/harness/report-smoke.json` for a quick visual smoke test

The baseline numbers above were measured on a private 76-slide deck (50 MB, 442 parts, 52 images) with 75 reference PNGs at 3000×1687 (slide 76 has no reference).

## Current baseline

Native 3000×1687, 75 compared slides:

| Metric | Strict | Structural (non-AA) |
|---|---|---|
| Mean | **0.58%** | **0.41%** |
| Median | **0.39%** | **0.21%** |
| p95 | **1.88%** | **1.65%** |
| Worst | **2.49%** (#48 Playfair) | **2.25%** (#48) |
| < 1% | 65 / 75 | 68 / 75 |
| < 3% | 75 / 75 | 75 / 75 |

AA/subpixel-tolerant mean: **0.17%**. Worst structural: #48 2.3% (Playfair Display SemiBold version), #63 1.7%, #16 1.7% (Koulen), #13 1.6%, #50 1.4%, #62 1.4%. Residual is dominated by font-file/version advance + ink differences, not layout origins.

Perf (1280×720, Bun browser): 76 slides scene + render **~42 ms** warm (~1,700 slides/s, avg ~0.55 ms/slide); core open ~2 ms, parse all slides ~20 ms, save ~16 ms. Cold first slide ~330 ms (fetch 50 MB + fonts dominate).

## Editing / UI verification

- `bun run edit-test`: PASS — canvas-click selection, real Moveable drag (pointer delta matched to scene px), SE-handle resize, Ctrl+Z/Ctrl+Shift+Z, API rotation/resize, preview semantics, save (~50.86 MB deck).
- UI checks: compare slider drag/click/keyboard/clip paths, lazy thumbnails (76), active thumbnail sync, slide 76 no-reference handling, details open/Esc close.
- Library tests: `bun run test` (258 pass); `bun run typecheck` clean.

## Fidelity history (native scoreboard unless noted)

Fixed along the way: tables sized by `a:tblGrid` + row auto-grow; master/layout non-placeholder artwork; negative `srcRect` crop; radial `a:path` gradients via `fillToRect`; display-font baseline normalization (1.2em box, proportional ascent, leading handling); 1000px metric probe; `clipLines:false`; hyphen/dash break opportunities; `a:endParaRPr` empty-paragraph line boxes; `a:alphaModFix` image opacity; device-pixel snapping of image destinations.

Remaining known gaps: exact font-file versions (Playfair Display SemiBold heaviest/widest), Koulen/Bebas advance differences, transitions/animations, video/audio, effects (shadows/glow), charts/SmartArt, inline text editing/delete/duplicate/snapping.
