# neoxml benchmarks — starter corpus & harness

A public, license-clean **starter kit** of difficult OOXML files plus a test harness
that opens, parses, builds scenes, edits, and round-trips every fixture.

- **49 fixtures · 18.47 MB** in `fixtures/vendored/` (committed)
- Source list, license, expected behavior and notes: `fixtures/sources.json`
- Generated manifest with byte sizes + SHA-256: `fixtures/manifest.json`
- Upstream license / NOTICE copies: `fixtures/licenses/`
- Latest harness output: `results/corpus.md` + `results/corpus.json`

Only permissive, redistributable sources are vendored (MIT, Apache-2.0, CC0). Fetch-only
and quarantine leads from the wider research are listed in
[`../docs/research/difficult-ooxml.md`](../docs/research/difficult-ooxml.md) and are not
in this folder.

## What's in the starter kit

| Group | Examples | License |
|---|---|---|
| Open XML SDK assets | ISO Strict Word/PPT packages, 3D shapes, SmartArt, 3D chart, ink, animation, `.potx`, MCE | MIT |
| Apache POI test-data | attachments `.pptm`, embedded video, charts, SmartArt, custom geometry, animation-heavy deck, chartex `.docx` | Apache-2.0 |
| docx4j resources | Strict OLE/SmartArt/math/chart `.docx`, tracked changes in equations, waterfall chart, SmartArt `.pptx` | Apache-2.0 |
| python-pptx / python-docx | chart deck, embedded xlsx, hyperlinks, header/footer docs | MIT |
| ClosedXML | shapes, button controls, pivot tables | MIT |
| MIT workbooks | financial models, formula-only Sudoku/Hanoi, VBA/ActiveX games, `.ods`, `.xlsb` | MIT |
| StrongWind security corpus | document-protection samples + two encrypted (expected unsupported) containers | Apache-2.0 |
| CC0 game | `Mouse Swift.ppsx` — 74 slides, triggers/motion paths/transitions/audio | CC0-1.0 |

Most files are small; `Mouse Swift.ppsx` is 8.94 MB and makes up half the kit.

## Commands

From the workspace root (`28-neoxml/`):

```bash
bun run fetch:fixtures   # (re)download any missing fixtures + write manifest.json
bun run corpus           # inspect the starter corpus, write results/corpus.{json,md}
bun run test:corpus      # bun:test wrapper (same checks, skipped if fixtures are absent)
```

Flags:

```bash
bun run benchmarks/fetch-fixtures.ts --check   # verify SHA-256 against manifest (offline)
bun run benchmarks/fetch-fixtures.ts --force   # re-download everything
bun run benchmarks/corpus-run.ts --filter chart
bun run benchmarks/corpus-run.ts --out /tmp/neoxml-report
```

## What the harness checks

For every fixture with a PresentationML extension (`.pptx`, `.pptm`, `.ppsx`, `.ppsm`,
`.potx`, `.potm`):

1. **Open** — `Presentation.open(bytes)` (OPC zip index only).
2. **Parse all slides** — `presentation.slides()`, count flattened elements.
3. **Build all scenes** — `SceneBuilder.buildAll()`, count scene nodes and collect
   fidelity warnings (normalized, per unique kind).
4. **Lossless raw save** — `presentation.save()` with no edits. Every original part must
   still be present with identical raw compressed bytes, method, CRC-32 and uncompressed
   size (`checkRawPreserved`).
5. **Edit smoke** — translate the first top-level shape on slide 1 by 12 px with
   `EditableDocument`, save, verify all *other* parts kept their raw bytes, re-open the
   saved bytes and confirm the slide count. No editable shape → `skipped`.

For other OOXML/zip formats (`.docx`, `.docm`, `.xlsx`, `.xlsm`, `.xlsb`, `.ods`, …):

1. **Open** via `OpcPackage`.
2. **Read every part** and parse every `.xml` / `.rels` part with the built-in XML parser
   (errors reported as warnings, not crashes).
3. **Lossless raw save** — same raw-part preservation check as above.

Fixtures with `expect: "unsupported"` (e.g. encrypted OLE/CFB containers that are not
ZIPs) are expected to throw with a clear error; a clean error is recorded as
`unsupported` (pass). Any exception on an `expect: "ok"` fixture is a `fail` and makes
the runner exit non-zero. SHA-256 mismatches always fail.

> These are correctness / robustness checks over a hard-file starter kit, not the final
> performance benchmark. The benchmark plan (synthetic decks, Bun + Chromium perf runs,
> fidelity rendering) is in [`../docs/benchmarks.md`](../docs/benchmarks.md).

## PowerPoint reference capture

Animation/transition fidelity tooling lives in [`powerpoint-ref/`](./powerpoint-ref/README.md):
`bun run ref:powerpoint --deck <file.pptx> --out <dir>` exports static PNGs and a reference
video via desktop PowerPoint COM (Windows-only, local/private QA artifacts only).

## Adding fixtures

1. Confirm the file is covered by a permissive license and copy its license/NOTICE into
   `fixtures/licenses/`.
2. Add an entry to `fixtures/sources.json` (id, path under `vendored/`, direct URL,
   source repo, license, `expect`, notes) plus any license file entries.
3. Run `bun run fetch:fixtures`, update `fixtures/ATTRIBUTION.md`, then
   `bun run corpus` and `bun run test:corpus`.

Never vendor macro-enabled or malformed/CVE files unless the whole team has agreed to
treat them as trusted test fixtures; keep hostile inputs in a quarantine cache instead.

## Known findings from the starter kit

- **`poi/how-we-refactor.pptx` has one trailing byte after its ZIP EOCD record.** The
  corpus run caught this; `openZip` now tolerates trailing bytes when no exact EOCD match
  exists (with a regression test in `packages/neoxml/test/opc.test.ts`).
- Chart / SmartArt / timing / effect / custom-geometry warnings are reported in the table.
  Scene/format support for these is tracked separately.
- Encrypted Office containers (OLE/CFB) fail fast as non-ZIP; that is expected and
  surfaced as `unsupported`.
