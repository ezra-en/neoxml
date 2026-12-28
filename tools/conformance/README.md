# Conformance harness (dev-only)

Audit and baseline-gate tooling for `packages/neoxml`. It is **not** part of the
published library, adds no runtime dependencies, and never rewrites inputs.

The harness runs three independent checks over every OOXML file it finds:

1. **Offline structural validation** (`src/structural.ts`, `src/zip-inspect.ts`)
   – ZIP/Zip64 parsing (independent of neoxml's reader), OPC part names,
   `[Content_Types].xml`, `.rels` structure/targets, XML well-formedness,
   namespace declarations, Strict/Transitional consistency and MCE
   (`AlternateContent` / `Ignorable` / `MustUnderstand`) well-formedness.
2. **neoxml scan** (`src/scan.ts`) – `Presentation.open`, `slides()`,
   `SceneBuilder.buildAll()` with per-slide warnings and failure stacks, hidden
   slide detection, plus optional `--roundtrip` raw-save preservation and edit
   smoke test (`EditableDocument.translateNode`, structural check of the saved
   slide).
3. **Open XML SDK validator** (`src/validator.ts` + `validator-dotnet/`) –
   `DocumentFormat.OpenXml.OpenXmlValidator` from NuGet
   `DocumentFormat.OpenXml` 3.3.0 (default `--validator-format Office2019`),
   summarized by part, error id, severity and group. If .NET or NuGet restore
   is unavailable, the structural + neoxml checks still run and the report
   records the validator blocker.

## Requirements

- Bun 1.5+ (runs the TS harness; Windows tested).
- Optional: .NET 8 SDK with one-time NuGet access to restore
  `DocumentFormat.OpenXml` 3.3.0. The first run builds
  `validator-dotnet/bin/Release/net8.0/NeoxmlConformanceValidator.dll`
  automatically; otherwise the harness still works offline with
  `--validator off` (or `auto`, which records why validation was skipped).

## Usage

```bash
# 1) Starter corpus (49 license-clean fixtures, already in the repo)
bun tools/conformance/run.ts benchmarks/fixtures/vendored --roundtrip \
  --out tools/conformance/.cache/corpus-report.json \
  --md  tools/conformance/.cache/corpus-report.md \
  --label "starter corpus (49 fixtures)"

# 2) Strict / MCE / edge-case sample set (downloads to .cache/samples, MIT + Apache-2.0)
bun tools/conformance/fetch-samples.ts
bun tools/conformance/run.ts tools/conformance/.cache/samples --roundtrip \
  --out tools/conformance/.cache/samples-report.json \
  --md  tools/conformance/.cache/samples-report.md \
  --label "strict+mce samples"

# 3) Synthetic edge-case fixtures (committed; regenerate deterministically)
bun tools/conformance/make-fixtures.ts
bun tools/conformance/run.ts tools/conformance/fixtures/synthetic --roundtrip \
  --out tools/conformance/.cache/synthetic-report.json \
  --md  tools/conformance/.cache/synthetic-report.md --label synthetic

# 4) Baseline gate (exit 1 on structural errors, neoxml failures, raw-save loss or edit failure)
bun tools/conformance/run.ts <dir-or-files> --roundtrip --check \
  [--allow-rule rule/a,rule/b] --out report.json
```

Options: `--out <json>` (default `tools/conformance/.cache/last-report.json`),
`--md <markdown>`, `--roundtrip`, `--validator auto|on|off`,
`--validator-format Office2007|Office2010|Office2013|Office2016|Office2019|Microsoft365`,
`--concurrency <n>`, `--label <name>`, `--check`, `--allow-rule <r1,r2>`.

`--validator on` fails when the .NET helper cannot build or run; `auto`
continues and records `summary.validator.blocker`.

The JSON report contains `summary` (aggregated counts, validator groups,
structural rules, warning census, feature census, round-trip/edit results),
`gate.violations`, `validatorMeta` (SDK package version + `FileFormatVersions`)
and per-file `structural`, `neoxml` (slides, warnings, stacks, model/scene
counts, round-trip/edit) and `validator` details.

## OpenXmlValidator caveats (verified 2026-12-28)

`DocumentFormat.OpenXml` 3.3.0 `OpenXmlValidator` is necessary but not
sufficient for Strict files:

- **Strict false positives**: it validates Strict percentage strings such as
  `a:gs/@pos="50%"` and `a:spcPct/@val="150%"` as invalid `Int32` (known issue
  <https://github.com/dotnet/Open-XML-SDK/issues/1142>), and flags
  `a:bodyPr/@anchor="dist"` as an invalid enumeration though the ECMA-376 5th
  edition Strict XSD allows both (`ST_Percentage` pattern
  `-?[0-9]+(\.[0-9]+)?%`, `ST_TextAnchoringType` includes `dist`).
- **Strict false negatives**: SDK's own `O14ISOStrict` sample themes use
  Transitional integer percentages (`50000`), which the validator accepts (0
  errors) but which the ECMA-376 5th edition Strict XSD rejects.
- **Prefix limitation**: a package whose `[Content_Types].xml` uses a namespace
  prefix (`<ns0:Types ...>`, valid XML/OPC, e.g.
  `mit-excel/vibexcel-hanoi.xlsx`) makes the SDK throw
  `XmlException: Required Types tag not found`.

Check `docs/conformance.md` for the XSD cross-check and how these affect CI
gating. The harness therefore reports validator errors separately from the
offline structural gate.

## Sample provenance

`fixtures/samples.json` pins every download to a commit/tag and SHA-256:

- `dotnet/Open-XML-SDK` test assets at commit
  `431ab05cf160248cc3885a4a766026d4f8243792` (MIT) – `O14ISOStrict` and
  `v2FxTestFiles/presentation` samples.
- `plutext/docx4j` tag `VERSION_17_3_10` (Apache-2.0) – `strict.pptx`,
  `sections.pptx`.

Downloads live only in `tools/conformance/.cache/` (gitignored), never in the
package or corpus fixture tree.

## Layout

```
tools/conformance/
  run.ts                  CLI orchestrator (scan + structural + validator + gate)
  src/zip-inspect.ts      independent ZIP/Zip64 structure inspector
  src/structural.ts       offline OPC/XML/namespaces/MCE validator + feature census
  src/scan.ts             neoxml open/parse/scene/round-trip/edit scanner
  src/validator.ts        .NET validator helper invocation + typed result
  validator-dotnet/       .NET 8 console app using DocumentFormat.OpenXml 3.3.0
  fetch-samples.ts        pinned Strict/MCE sample downloader (SHA-256 checked)
  make-fixtures.ts        regenerates fixtures/synthetic/*.pptx deterministically
  fixtures/samples.json   pinned sample URLs + hashes + licenses
  fixtures/synthetic/     tiny generated edge-case decks (strict-alt-prefix,
                          strict-percent, mce-shape, hidden-slide)
  .cache/                 reports + downloaded samples (gitignored)
```