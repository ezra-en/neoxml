# Public benchmarks & fidelity — plan

Status: proposal. Replaces the private-deck numbers previously quoted in the READMEs.
The private reference deck (and its reference renders) must not be used for public
benchmarks, published claims, or committed fixtures.

**Progress (2026-12-24):** the starter kit and corpus test harness are implemented in
[`../benchmarks/`](../benchmarks/README.md) — 49 license-clean fixtures (18.47 MB) with
manifest, licenses, a CLI report and a `bun:test` suite. Current result: 47 ok, 2 expected
unsupported (encrypted OLE containers), 0 fail. Synthetic decks, Bun/browser performance
runners and fidelity scoring are still open (M2–M6 below).

## Goals

- **Reproducible from a public clone** with no private files.
- **License-clean fixtures**: generated in-repo or fetched from pinned public sources
  with provenance and checksums.
- **Representative**: synthetic feature/scale matrix plus public real-world and
  test-suite decks.
- **Honest**: median + p95, cold vs warm, environment metadata, raw JSON, and explicit
  caveats; no single-deck cherry-picking.
- **Regression-useful**: fast PR smoke suite plus a scheduled full run.
- **Zero impact on the library**: benchmark tooling lives outside `packages/neoxml`;
  the published package keeps zero runtime dependencies.

## Fixture corpus

Survey of public hard files (PowerPoint games, Excel esoterica, Word oddities, test
corpora) with licenses and links:
[`docs/research/difficult-ooxml.md`](./research/difficult-ooxml.md).

### A. Synthetic decks (generated in-repo, deterministic)

A dev-only generator produces fixed-seed `.pptx` files with fixed zip timestamps so the
bytes are deterministic. Commit the generated decks (target a few MB total) or regenerate
them in CI.

| Profile | Shape | Purpose |
|---|---|---|
| `synthetic-shapes` | ~10 slides, ~50 shapes/slide, solid/linear/radial fills, rotation/flip, connectors, groups | Scene build + Canvas2D render baseline |
| `synthetic-text` | ~10 slides, rich runs/paragraphs, wrapping, bullets, justify, vertical anchors, tables, images | Text layout + measurer cost |
| `synthetic-scale` | ~100 slides of medium content | Linear scaling / throughput |
| `synthetic-stress` | 1 slide with ~500 shapes, 1 slide with ~1000 runs, one multi-MB image | Per-slide worst case, media inflate/decode |

Synthetic decks also give **known geometry**: expected fill colors at probe points,
expected text-box bounds, expected image rectangles. Those assertions are independent of
any external renderer.

### B. Public corpora (pinned; fetch or vendor a subset)

Every entry goes in `benchmarks/fixtures/manifest.json` with source repo, commit SHA,
path, license, SHA-256, slide count, size and feature notes. The fetch script verifies
checksums; CI caches downloads.

| Source | License | What it gives us | Handling |
|---|---|---|---|
| [Apache POI `test-data/slideshow`](https://github.com/apache/poi) | Apache-2.0 | Broad feature matrix: charts, SmartArt, tables, themes, notes, transitions, images | Fetch at pinned commit; vendor small subset if useful |
| [python-pptx `tests/test_files`](https://github.com/scanny/python-pptx) | MIT | Clean generated decks covering shapes, text, tables, images | Fetch / vendor small subset |
| [LibreOffice `sd/qa/unit/data/pptx`](https://github.com/LibreOffice/core) | MPL-2.0 | Bug-case and real-world decks | **Fetch on demand only** with MPL notice; do not vendor without review |
| [PptxGenJS](https://github.com/gitbrent/PptxGenJS) demos/tests | MIT | Cross-tool generated decks | Fetch or generate a corpus with it |

Vendoring rules:

- Only permissive/public-domain files are committed (target ≤ 2 MB per deck, ≤ 10 MB
  total).
- Copyleft (MPL-2.0) and large decks are fetched by pinned URL + SHA-256 and never
  committed.
- Attribution and license texts go in `benchmarks/fixtures/ATTRIBUTION.md`.
- Excluded: private decks, copyrighted templates, and anything with unclear licensing.

## What we measure

### Performance

Run in **Bun** and in **headless Chromium** (Playwright), reported separately.

| Case | Operation | Notes |
|---|---|---|
| `open` | `Presentation.open(bytes)` | Zip central-directory index only |
| `parseAll` | `presentation.slides()` | All slides parsed |
| `sceneBuild` | `SceneBuilder.buildAll()` | Without measurer |
| `sceneBuildMeasured` | Same with `createCanvasTextMeasurer` | Browser only |
| `render` | `renderSlide` for every slide | Chromium only, at 1280×720 and 1920×1080 |
| `edit` | `hitTest` + `translateNode` + `undo`/`redo` | Per edited slide |
| `saveRaw` | `save()` with no edits | Raw-stream reuse path |
| `saveEdited` | Edit one shape per slide, then `save()` | Partial re-serialize path |
| `roundTrip` | Re-open saved bytes, verify untouched parts byte-identical | Correctness + cost |
| `memory` | Heap/RSS delta after open + parse | Bun only, informational |

Method:

- Warmup, then N iterations; report **median**, **p95** and **min** in total ms,
  ms/slide, and slides/s.
- Report cold (fresh process, first call) separately from warm (steady state) where it
  matters.
- Capture environment in every result: commit SHA, fixture manifest hash, Bun version,
  Chromium version, OS, CPU, RAM, date. Published numbers come from a dedicated runner;
  GitHub-hosted runner numbers are labeled CI-only.
- Use a small in-repo timing harness (no extra runtime deps) and emit raw JSON plus a
  generated Markdown table.

### Fidelity

- **Synthetic decks**: geometry/pixel probes from the known spec, plus deterministic
  snapshot PNGs for renderer regression.
- **Public decks**: reference renders produced by a pinned LibreOffice headless container
  (documented version), clearly labeled as LibreOffice references — not PowerPoint.
  Compute strict and structural (non-AA) mismatch with pixelmatch, as in
  `apps/harness`.
- **Coverage**: count `scene.warnings` by feature type per deck (charts, SmartArt,
  effects, transitions, …) and report render-completion rate.
- **Round-trip preservation**: for every deck, `open → save` with no edits must preserve
  every part's raw compressed bytes and package structure.

### Robustness

A corpus sweep opens, parses, builds, renders and saves every fixture and reports
crashes, warnings and preservation failures. Small vendored fixtures can also back unit
tests; fetched-only fixtures are skipped when absent.

## Proposed layout

```
benchmarks/
  fixtures/manifest.json        pinned sources, licenses, hashes, feature notes
  fixtures/vendored/            small permissive decks (committed)
  fixtures/ATTRIBUTION.md       license notices
  fetch-fixtures.ts             download + SHA-256 verification
  generate-synthetic.ts         deterministic synthetic deck generator
  run.ts                        Bun performance runner
  browser/                      Playwright Chromium perf runner
  fidelity/                     LibreOffice reference pipeline + pixelmatch scoring
  report.ts                     JSON -> Markdown tables
  results/                      committed snapshots (json + md)
docs/benchmarks.md              methodology + latest results
```

Root scripts: `bench:fixtures`, `bench:synthetic`, `bench:perf`, `bench:browser`,
`bench:fidelity`, `bench:report`.

## Milestones

1. **M0 — cleanup (done)**: remove private-deck numbers from public docs; add this plan;
   make the harness docs fixture-agnostic.
2. **M1 — corpus starter kit (done)**: manifest, license files, pinned fetch script,
   49 vendored fixtures, corpus CLI + `bun:test` harness, raw-byte round-trip checks;
   research catalog in `docs/research/difficult-ooxml.md`. Synthetic generator pending.
3. **M2 — Bun perf**: runner + report on synthetic + public decks; publish first
   reproducible results and replace the README placeholder.
4. **M3 — browser perf**: Playwright runner for scene build + Canvas2D render at
   1280×720 and 1920×1080.
5. **M4 — fidelity**: synthetic probes/snapshots, pinned LibreOffice reference pipeline,
   warning census, round-trip preservation sweep.
6. **M5 — CI**: PR smoke on synthetic decks; scheduled full run on a stable runner;
   result history; regression thresholds only after measuring variance.
7. **M6 — optional**: external comparisons (e.g. PptxGenJS generation throughput/size)
   and a public results page.

## Open questions

- Which public corpora do we vendor vs fetch on demand? (License review needed before
  committing any LibreOffice MPL files.)
- Reference renderer for visual fidelity: LibreOffice-only, or accept contributor
  PowerPoint exports where redistribution is allowed?
- Git fixture budget (proposed ≤ 10 MB total).
- Primary published runtime: Bun, Chromium, or both side by side?
