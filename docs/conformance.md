# neoxml OOXML conformance audit, baseline harness & roadmap

- **Audit date:** 2026-12-28
- **Audited baseline:** `28-neoxml` @ `7e4a29a` (branch `feat/conformance-baseline`)
- **Scope:** `packages/neoxml@7e4a29a` (OPC, XML, PresentationML model/scene, edit/export, optional renderers) and its published fixture corpus. No library source was changed by this audit.
- **Companion tooling:** [`tools/conformance/`](../tools/conformance/README.md) (dev-only; zero new runtime dependencies).
- **Short answer:** neoxml is **not yet conformant** to ISO/IEC 29500 / ECMA-376 in any formally defensible sense. Its reading path is surprisingly tolerant — all 21 PresentationML fixtures in the 49-file starter corpus and all 14 curated Strict/MCE samples open, parse and build scenes, and raw save preserves compressed bytes — but there are concrete P0 gaps in ISO Strict datatype semantics, XML prefix/namespace handling, MCE `AlternateContent` interpretation, hidden-slide metadata and OPC edge cases. It cannot honestly claim “OOXML compliant” today; §6 proposes the claim it can earn at each milestone.

---

## 1. Scope: what “compliant” means at each layer

OOXML conformance is a stack of independent specifications. Passing one layer does not imply another, and **rendering like PowerPoint is not part of any of the structural layers**.

### 1.1 Normative references used in this audit

| Spec | Current edition (accessed 2026-12-28) | What it governs |
|---|---|---|
| **ISO/IEC 29500-1:2026** (5th ed., 2026-12) — *Office Open XML File Formats — Part 1: Fundamentals and Markup Language Reference* — <https://www.iso.org/standard/85626.html> | PML/DrawingML/WordprocessingML/SpreadsheetML Strict vocabulary, conformance classes | Elements, attributes, datatypes, semantics, conformance classes (PML Strict vs PML Transitional) |
| **ISO/IEC 29500-2:2021** — *Part 2: Open Packaging Conventions (OPC)* — <https://www.iso.org/standard/77818.html> | OPC part names, content types, relationships, ZIP mapping | Package/part structure, relationship resolution, part-name equivalence (ASCII case-insensitive) |
| **ISO/IEC 29500-3:2015** — *Part 3: Markup Compatibility and Extensibility (MCE)* — <https://www.iso.org/standard/65533.html> | MCE conformance class | `mc:Ignorable`, `mc:AlternateContent`/`Choice`/`Fallback`, `mc:MustUnderstand`, `mc:ProcessContent`, namespace preservation |
| **ISO/IEC 29500-4:2016** — *Part 4: Transitional Migration Features* — <https://www.iso.org/standard/71692.html> | Transitional-only vocabulary/schema layer | Transitional namespaces, legacy constructs, transitional schema types |
| **ECMA-376 5th edition** — <https://ecma-international.org/publications-and-standards/standards/ecma-376/> | Part 1 (Dec 2016), Part 2 (Dec 2021), Part 3 (Dec 2015), Part 4 (Dec 2016) | Same four parts; official XSD/RELAX NG zips used for the XSD probe in §5.4 |
| **Microsoft extensions** (non-ISO) | [MS-OI29500] v20260818 (2026-08-18) — <https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oi29500/1fd4a662-8623-49c0-82f0-18fa91b413b8>; [MS-PPTX] v20240820 (2024-08-20) — <https://learn.microsoft.com/en-us/openspecs/office_standards/ms-pptx/efd8bb2d-d888-4e2e-af25-cad476730c9f> | Office implementation notes and `p14`/`p15`/`p159`, chart extensions (`c14`/`c15`/`chartex`), etc. **These are Microsoft Open Specifications, not ISO/IEC 29500 conformance requirements.** |
| **Open XML SDK validator** | `DocumentFormat.OpenXml` **3.3.0** (`OpenXmlValidator`, `FileFormatVersions.Office2019` default) — NuGet | Microsoft's schema/semantic validator; used as a signal, with documented Strict bugs (§2.3) |

Namespace sets in scope:

- **Transitional** (ECMA-376 1st/Transitional): `http://schemas.openxmlformats.org/...` (e.g. `presentationml/2006/main`, `drawingml/2006/main`, `officeDocument/2006/relationships/...`).
- **Strict** (Part 1): `http://purl.oclc.org/ooxml/...` (e.g. `presentationml/main`, `drawingml/main`, `drawingml/chart`, `drawingml/diagram`, `officeDocument/relationships/...`).
- **OPC/MCE** (identical in both classes): `http://schemas.openxmlformats.org/package/2006/relationships`, `.../package/2006/content-types`, `http://schemas.openxmlformats.org/markup-compatibility/2006`.
- **Microsoft extensions** (non-ISO): `http://schemas.microsoft.com/office/powerpoint/2010/main` (`p14`), `.../2012/main` (`p15`), `.../2015/09/main` (`p159`), `.../drawing/2014/chartex`, etc.

### 1.2 What conformance means per layer

**(a) OPC/ZIP package conformance (ISO/IEC 29500-2).** The file must be a valid ZIP archive mapped to OPC: unique part names compared ASCII case-insensitively; relative/URI part names without leading `/`, backslashes or dot segments; `[Content_Types].xml` assigning a content type to every part via `Default`/`Override`; valid `_rels/*.rels` relationship parts with unique `Id`, absolute `Type` URI, resolvable internal `Target` (or `TargetMode="External"`); no dangling targets or overrides; ZIP store/deflate entries with valid CRC/sizes, and (for rewrites) correct handling of Zip64, data descriptors, extra fields and package metadata. Encrypted OOXML containers (OLE Compound File) are not OPC ZIP packages.

**(b) XML, namespaces and MCE (XML 1.0/Namespaces in XML + ISO/IEC 29500-3 + Part 1/4).** Each XML part must be well-formed and namespace-well-formed: every element/attribute prefix declared in scope; namespace URIs — not prefixes — determine meaning; both Transitional and Strict vocabularies are legal per their conformance class; MCE consumers must understand `mc:Ignorable` (ignore listed namespaces), select exactly one understood `mc:Choice` in `mc:AlternateContent` (falling back to `mc:Fallback`), and respect `mc:MustUnderstand`/`mc:ProcessContent`/`mc:PreserveElements`/`mc:PreserveAttributes`. Relationship `Type` URIs must match the correct Strict or Transitional namespace, not merely a suffix. Microsoft extension namespaces are optional/non-ISO; they must still be declared and, when unknown, marked ignorable or placed inside MCE.

**(c) PresentationML / DrawingML / Shared ML schema & semantic coverage (ISO/IEC 29500-1).** Every part must validate against the correct XSD (Strict in Part 1, Transitional in Part 4), and consumers must honour the defined semantics (inheritance, color transforms, text layout rules, placeholders, tables, charts, timing, transitions, hidden slides, etc.). For a library that **reads and renders/edits** a subset, “schema conformant input” means it accepts all valid Strict/Transitional documents without error or silent semantic corruption; “schema conformant output” means any part it writes validates against the input document's conformance class (Strict stays Strict, Transitional stays Transitional).

**(d) Round-trip / edit preservation.** Opening and saving without edits must not change package semantics: untouched parts should keep exact bytes (neoxml's raw compressed stream reuse), and package metadata must remain valid. Editing one part must (1) keep unknown XML elements/attributes/extensions/namespace declarations and MCE constructs intact, (2) produce namespace-well-formed/schema-valid XML in the original vocabulary (no invented prefixes, no Transitional constructs in a Strict file), (3) not silently drop content or invalidate unrelated parts, and (4) handle comments/PIs/CDATA/whitespace with documented, bounded loss (neoxml documents dropping XML comments).

**(e) Rendering fidelity vs schema compliance.** Fidelity to PowerPoint/LibreOffice pixels (e.g. WMF/EMF metafile rasterisation, OLE preview rendering, 3D bevels, shadow softness, font metrics, animation interpolation) is **not** an ISO conformance criterion and no validator tests it. Conversely, passing a schema validator does not mean a slide renders correctly. This audit reports both separately: schema/structure status in §3–§4, fidelity gaps as rendering items (mostly P2).

### 1.3 What neoxml does *not* claim

- It is not an Office-compatible implementation of all of Part 1; it targets the PresentationML subset described in §4.
- It does not implement Part 2 encryption/IRM or digital signature generation/validation.
- It supports Microsoft extensions only where explicitly listed in §4 (`p14:dur`, some media references); everything else is expected to be preserved opaquely or ignored. Unknown extension elements are not a conformance failure for a *consumer*, provided they are preserved on save and do not corrupt understood content (MCE rules).

---

## 2. Method and test inputs

### 2.1 Harness

`tools/conformance/` runs, for every input:

1. **Offline structural validator** (`src/zip-inspect.ts`, `src/structural.ts`) — independent ZIP/Zip64 central-directory parsing, CRC/size verification, OPC part-name/content-type/relationship checks, XML well-formedness, namespace prefix declaration checks, Strict/Transitional classification, MCE shape checks, and a feature census (custGeom, effectLst, blipFill tile/fillRect, AlternateContent, hidden slides, p14/p15/p159 usages, etc.).
2. **neoxml scanner** (`src/scan.ts`) — `Presentation.open`, `slides()`, `SceneBuilder.buildAll()`, per-slide warnings, hidden-slide detection (`p:sld/@show="0"`), raw-save preservation check, and an edit smoke test (`EditableDocument.translateNode` on the first top-level shape of slide 1, saved and structurally re-validated).
3. **OpenXmlValidator** (`validator-dotnet/`, `DocumentFormat.OpenXml` 3.3.0, `Office2019`) — batch validation with per-part/ID/description counts. NuGet restore **succeeded** on this machine (network to `api.nuget.org` available); the offline structural + neoxml checks remain runnable without .NET (`--validator off`/`auto`).

Commands and results are reproducible; full JSON/Markdown reports are written to `tools/conformance/.cache/` (gitignored):

```bash
bun tools/conformance/run.ts benchmarks/fixtures/vendored --roundtrip \
  --out tools/conformance/.cache/corpus-report.json --md tools/conformance/.cache/corpus-report.md
bun tools/conformance/fetch-samples.ts
bun tools/conformance/run.ts tools/conformance/.cache/samples --roundtrip \
  --out tools/conformance/.cache/samples-report.json --md tools/conformance/.cache/samples-report.md
bun tools/conformance/make-fixtures.ts
bun tools/conformance/run.ts tools/conformance/fixtures/synthetic --roundtrip \
  --out tools/conformance/.cache/synthetic-report.json --md tools/conformance/.cache/synthetic-report.md
```

### 2.2 Input sets

| Set | Count | Provenance / licence |
|---|---|---|
| Starter corpus (`benchmarks/fixtures/vendored/`) | 49 files (21 PresentationML: 18 `.pptx`, 1 `.potx`, 1 `.pptm`, 1 `.ppsx`; rest DOCX/XLSX/XLSM/XLSB/ODS) | Existing public starter corpus; includes 2 OLE-encrypted files, 1 ODF `.ods`, 1 `.xlsb` |
| Curated Strict/MCE samples (`tools/conformance/.cache/samples/`, downloaded, not committed) | 14 (12 detect as Strict, 2 Transitional) | `dotnet/Open-XML-SDK` test assets pinned to commit `431ab05c…` (MIT), `O14ISOStrict/*` and `v2FxTestFiles/presentation/HasLinkedPresentation.pptx`; `plutext/docx4j` tag `VERSION_17_3_10` (Apache-2.0), `strict.pptx`, `sections.pptx`. SHA-256 pinned in `fixtures/samples.json` |
| Synthetic edge-case fixtures (`tools/conformance/fixtures/synthetic/`, committed, ~20 KB) | 4 | Generated by `make-fixtures.ts` (MIT, deterministic): `strict-alt-prefix.pptx`, `strict-percent.pptx`, `mce-shape.pptx`, `hidden-slide.pptx` |
| MCE public samples | already in corpus | `openxml-sdk/mcppt.pptx` (2 `mc:AlternateContent`, 1 `mc:Ignorable`), `openxml-sdk/animation.pptx` (AlternateContent transition with wrong-namespace `p14:dur`), plus 162 AlternateContent / 186 Ignorable occurrences across the corpus |

### 2.3 OpenXmlValidator 3.3.0 caveats (important for interpreting results)

Validator file format/version: **`DocumentFormat.OpenXml` 3.3.0.0**, `FileFormatVersions.Office2019` (default; `Office2007` gives identical results on the tested samples).

- **Strict false positives:** The SDK validator reports Strict percentage attributes (`a:gs/@pos="50%"`, `a:spcPct/@val="150%"`, `a:tint/@val="82%"`) as “not a valid `Int32` value”, and `a:bodyPr/@anchor="dist"` as an invalid enumeration. The ECMA-376 5th-edition **Strict** XSD (`OfficeOpenXML-XMLSchema-Strict.zip`) defines `ST_Percentage` as pattern `-?[0-9]+(\.[0-9]+)?%` and `ST_TextAnchoringType` includes `dist`. This matches open SDK issue [#1142](https://github.com/dotnet/Open-XML-SDK/issues/1142) (open as of 2026-12-28). We also confirmed it by compiling the official Strict XSD in .NET 8 (`XmlSchemaSet`; patched only three invalid `default="off"` attributes in `wml.xsd` to `default="false"` so the schema set compiles): `docx4j-strict.pptx` `theme1.xml` and `slide1.xml`, `sdk-strict-bodyPr-anchor.pptx` `slide1.xml`, and synthetic `strict-percent.pptx`/`strict-alt-prefix.pptx` validate with **0 XSD errors**.
- **Strict false negatives:** The SDK's own `O14ISOStrict` assets use Transitional-style integer percentages (`50000`, `300000`) in their theme; the SDK validator reports **0 errors**, while the official Strict XSD reports **47 errors** on `theme1.xml` (e.g. `val="50000"`, `pos="100000"` are invalid `ST_Percentage`/`ST_PositiveFixedPercentage` in Strict). So SDK's Strict samples are not fully Strict-schema-valid, and SDK validation misses it.
- **Prefix limitation:** `mit-excel/vibexcel-hanoi.xlsx` writes `[Content_Types].xml` as `<ns0:Types xmlns:ns0="…">` (valid XML/OPC). `PresentationDocument`/`WordprocessingDocument`/`SpreadsheetDocument.Open` throws `XmlException: Required Types tag not found. Line 2, position 2.` — a validator limitation, not a package error.
- **Raw XSD caveat:** validating chart XML containing `mc:AlternateContent` directly against XSD fails unless MCE preprocessing (Part 3) has selected Choice/Fallback first. XSD validation must be applied after MCE preprocessing.

**Recommendation:** CI should run the offline structural gate always, use OpenXmlValidator as a secondary signal with a known-false-positive filter (or compare against official XSD after MCE preprocessing), and never treat a single validator's silence as proof of Strict conformance.

---

## 3. Source audit (file:line evidence)

### 3.1 XML parser, namespaces and MCE

| Area | Evidence | Finding |
|---|---|---|
| Element matching is local-name only | `packages/neoxml/src/xml/parse.ts:19-27, 414, 550-580`; model uses `childNamed(root,"cSld")` etc. (`model/presentation.ts:440`; `scene/build.ts` throughout) | Prefix-agnostic and namespace-agnostic: `<pml:sld>` or `<ns0:sld>` with any URI matches `sld`. That is why canonical Strict docs read fine, but it also accepts non-OOXML namespaces and can match same-local elements from wrong namespaces. No literal `"p:sld"` string checks exist for reading (verified by grep). |
| Attribute lookup | `parse.ts:583-595` (`attr` exact qname), `597-620` (`attrNS`: first attribute whose name contains `:` and ends with `:<local>`, **any prefix/namespace**), `649-680` (`attrWithNamespace`: resolves prefix against a scope chain) | `r:id`, `r:embed`, `r:link`, `r:dm` are read via `attrNS`. Works for Strict (prefix usually `r`), but `attrNS` is prefix-suffix/namespace-blind: an unrelated `x:id` attribute declared first would be returned, and `p14:id` vs `r:id` is not distinguished. Only transition `p14:dur` uses true namespace resolution (`scene/build.ts:2030-2031, 2093-2101`). |
| Namespace validation | `parse.ts` never checks that a used prefix is declared; no namespace map is kept on nodes; `resolveNamespacePrefix` exists only for explicit callers (`parse.ts:622-648`) | Namespace-ill-formed XML parses without error; serializer reproduces whatever was in the tree (including undeclared prefixes), so neoxml can write invalid XML without noticing (demonstrated by `strict-alt-prefix.pptx` edit, §5.3). |
| XML lexical coverage | `parse.ts:237-548` | Handles BOM, comments (skipped), CDATA (converted to text), DOCTYPE (skipped, internal subset tolerated), PIs/XML decl (skipped), 5 predefined + numeric entities, `__proto__` attribute guard. **Duplicate attributes are last-wins** (`parse.ts:16, 494`), not an error. XML comments and processing instructions are not retained in the tree (documented in README) and are lost from any edited part on re-serialization. `<!DOCTYPE` is accepted; OOXML XML parts should not rely on DTDs. |
| Namespace-aware read paths | `Presentation.open` `rel.type.endsWith("/officeDocument")` (`model/presentation.ts:361`); chart URI check `uri === CHART_GRAPHIC_URI || uri.endsWith("/chart")` (`scene/build.ts:83-85, 3383-3388`); diagram `relIds || uri === DIAGRAM_URI` (`3390`); `isDiagramDrawingRel` endsWith lowercased `/diagramdrawing` (`2883-2884`); media rel type local suffix (`media/media.ts:159-162`) | Suffix/local-name matching happens to accept Strict relationship types (`http://purl.oclc.org/ooxml/officeDocument/relationships/...`) and Strict chart/diagram URIs. It also **leniently accepts non-OOXML URIs** with the same suffix. `CHART_GRAPHIC_URI`/`DIAGRAM_URI` constants are Transitional-only, but fallbacks make Strict charts work empirically (§5.2). |
| MCE transition special case | `scene/build.ts:2039-2067` (`findSlideTransition` searches direct `p:transition`, then `mc:AlternateContent/mc:Choice/p:transition`, then `mc:Fallback`) | Only slide-level transitions understand AlternateContent. `parseTransition` decides which child is the effect by first non-`sndAc`/`extLst` child (`2071-2101`). |
| MCE everywhere else | `buildChild` switch handles only `sp|pic|cxnSp|graphicFrame|grpSp` (`scene/build.ts:3671-3690`); `parseSpTreeElement` handles only `ELEMENT_LOCALS` (`model/presentation.ts:88-90, 220-225`); `parsePartData` placeholders scan direct `sp` children only (`scene/build.ts:536-565`); `childNamed` lookups never descend into `AlternateContent` | `mc:AlternateContent` wrapping shapes/pictures/graphicFrames in `p:spTree` is silently skipped in both model and scene (`mce-shape.pptx`: valid, 0 elements/0 nodes). `mc:AlternateContent` around fills/geometry/effects inside `spPr` is likewise invisible. `mc:Ignorable` is not processed; unknown namespaces are ignored only incidentally. Editing preserves the parsed MCE XML in the slide tree, but shapes inside AlternateContent cannot be hit-tested/edited (top-level scan ignores them). |

### 3.2 OPC / ZIP reader and writer

| Area | Evidence | Finding |
|---|---|---|
| ZIP EOCD / Zip64 read | `opc/zip.ts:85-156` (`findEocd` tolerates trailing bytes after EOCD), `157-330` (central records, Zip64 extra fields, data-descriptor entries use central-directory sizes), `352-484` (`openZip`) | Reads stored (0) and deflate (8), Zip64 EOCD and Zip64 extra fields, data descriptors (central directory authoritative), trailing EOCD bytes (seen in `poi/how-we-refactor.pptx`). Multi-disk rejected. |
| ZIP read validation gaps | `opc/zip.ts:457-480`; no CRC check in `read`; entry name decoded as UTF-8 regardless of flag/encoding (`zip.ts:71-75`) | CRC-32/uncompressed size are not verified when inflating (our structural validator catches corrupt CRC). Text decoding assumes UTF-8 (with UTF-16 BOM fallback for parts, `zip.ts:333-349`); CP437 legacy ZIP names without UTF-8 flag are decoded as UTF-8 → mojibake. Encrypted ZIP entries and unsupported methods throw descriptive errors only on `read`, not at open/index time. |
| ZIP writer / save | `opc/writer.ts:1-6, 123-260`; `opc/package.ts:379-431` | **No Zip64 writing**: throws if entries > 65535, sizes/offsets > 4 GiB, or archive > 4 GiB. No extra fields or comments are written (`writer.ts:215, 238-239, 257`); original metadata (extra/comment) is dropped while raw compressed bytes/flags are reused. If an untouched original entry has general-purpose bit 3 (data descriptor), `package.ts:404-418` copies `flags` including bit 3 but `writeZip` writes sizes/CRC inline with no trailing descriptor — local header/flag semantics are inconsistent (corpus is unaffected; only the ODS fixture had data descriptors; still a spec edge). Writer always stores extraLen 0, so ZIP64 extra fields are never emitted. |
| Raw-stream preservation | `opc/package.ts:379-431`; corpus result 47/47 non-encrypted preserved | Untouched parts keep compressed bytes/CRC/size/method/flags and part order. Whole-archive identity is not guaranteed (metadata as above). |
| Part names / duplicates | `opc/package.ts:244-270, 297-341` | Duplicate ZIP names are silently de-duplicated on open (`#names` keeps first occurrence, `#present` skips later ones), while `zip.byName` keeps the **last** occurrence — inconsistent source of truth. No validation of part names (leading `/`, `\`, `.`/`..`, non-ASCII, percent encoding). No ASCII case-insensitive uniqueness or lookup; OPC requires part names be compared ASCII case-insensitively and forbids equivalent names. `setPart` accepts arbitrary names and does not update `[Content_Types].xml`. |
| Relationship path mapping | `opc/package.ts:32-45` (`relsPathFor`), `47-63` (`normalizePartPath`), `65-127` (`resolvePartTarget`), `169-242` (`parseRelationships`) | `relsPathFor` handles root/`dir/_rels/name.rels`. Target resolution handles absolute `/`, relative, `..`, collapses empty/`.` and rejects escaping root; does **not** percent-decode URI targets (OPC targets are URI references; `%20` etc. would not match a decoded part name); treats `TargetMode` case-insensitively (`package.ts:70`) whereas OPC enumerates `Internal`/`External`. External targets return `null` (handled by hyperlink code). |
| Relationship parsing is prefix-sensitive | `opc/package.ts:169-242`, specifically `183: xml.startsWith("<Relationship", lt)` with fast attribute regex; skips comments only | **P0 prefix bug:** relationship elements with a namespace prefix (`<ns0:Relationship …>`) are not recognised at all. Verified on `mit-excel/vibexcel-hanoi.xlsx`: `pkg.rels("")` returns `[]` although `_rels/.rels` has 3 valid relationships with `ns0:` prefix — a PPTX like this would fail `Presentation.open` with “missing officeDocument relationship”. The scanner also ignores namespace URI (accepts `<Relationship>` with any/no namespace), rejects relationship tags split by entity/whitespace? (tag scan handles whitespace and quotes), and uses a regex that would also match attributes inside arbitrary text in the tag. |
| Content types | `media/media.ts:193-237` (read-only helper for media); `opc/package.ts` never reads/validates `[Content_Types].xml` | Core library relies on media module to parse content types; it uses local names so prefixed `[Content_Types].xml` (vibexcel) reads fine there, unlike SDK. No validation that all parts have content types, no dangling-override checks, no API to update content types when adding/removing parts. |
| Encryption / signatures / IRM / macros | `opc/zip.ts:465-470`; `zip.ts:85-105` for OLE | OLE Compound File (encrypted OOXML) fails as generic “EOCD signature not found”; no explicit detection/message. ZIP-encrypted entries throw on read. Macros (`vbaProject.bin`), digital signatures (`_xmlsignatures/`), ActiveX, embedded fonts, media are preserved as raw parts on untouched save; no validation or policy. Editing a signed package silently invalidates signatures. |

### 3.3 Model / SceneBuilder coverage evidence

`Presentation.open` (`model/presentation.ts:329-413`) reads only `_rels/.rels` → officeDocument, `p:presentation` `sldSz`, `p:sldIdLst` slide list and relationship map. `parseSlide` (`438-455`) walks direct `spTree` children (`sp`, `pic`, `graphicFrame`, `grpSp`, `cxnSp`) and extracts id/name/placeholder/transform/geometry/solid fill/text/imagePart/table size/graphicUri. It does **not** read `p:sld/@show`, notes, comments, `p:transition`, or background; those are handled only in `SceneBuilder` (except hidden `show`, which is handled by neither).

`SceneBuilder` (`scene/build.ts`) resolves slide → layout → master → theme:
- Theme parsing (`parseTheme` 143-287): `clrScheme` 12 colors, `majorFont`/`minorFont` latin typeface, `fillStyleLst`, `lnStyleLst`, `bgFillStyleLst`. Ignores East Asian/complex-script fonts, `fontScheme` supplemental fonts, theme `objectDefaults`, `extLst`.
- Fills (`paintFromFillElement` 660-696, `parseGradientFill` 593-659): solid, gradient linear/radial (from `a:lin`, `a:path` + `fillToRect`), grouped shapes; `pattFill` → solid approximation warning; shape `blipFill` only stretch/crop (`parseShapeBlipFill` 746-796; `tile` and non-zero `fillRect` → warnings); background `blipFill` no tile/fillRect handling (`resolveBackground` 1769-1866); `bgRef` resolved from theme. Gradient `path="shape"` treated as radial; gradient stops use `pos/100000` (Strict `%` strings silently become 0, see §5.3); gradient `rotWithShape`, `scaled`, gradient tile/shade variants ignored.
- Geometry (`KNOWN_GEOMETRIES` 1006-1105, `resolveGeometry` 1121-1145): hard-coded list of preset names (~110); unknown presets warn and keep name for renderer fallback; `custGeom` warns and falls back to `rect` (entire path/guide geometry unsupported). Adjustment parsing only accepts `a:gd/@fmla="val N"` (`parseAdjustments` 1106-1119); guide formulas (`*/`, `+-`, `pin`, `mod`, built-in `adj` reference) are dropped.
- Strokes (`parseLineStyle` 896-966): solid/gradient/pattern (pattern approximated), width, prstDash preset pattern, cap, join, arrow head/tail (`headEnd`/`tailEnd` types + size). Compound line types, custom dash, line effects unsupported.
- Effects (`checkEffectLst` 1147-1155): any child of `a:effectLst` triggers one warning “unsupported effectLst (ignored)” and nothing is modelled. No shadow/glow/softEdge/reflection/blur/3D (scene3d/sp3d) support.
- Text: `applyRunProps` 1174-1214 reads only `sz`, `b`, `i`, `u`, `strike`, `solidFill` color, `a:latin/@typeface`, hyperlink; ignores `caps`, `spc` character spacing, `kern`, `baseline`/`vertAlign`, `highlight`, `ea`/`cs` typefaces, `rPr/@lang`, text effects. Paragraph handling (`buildParagraph` 1372-1520) covers alignment, margins/indent, line spacing, `spcBef`/`spcAft`, `buChar`/`buAutoNum`/`buNone`/`buBlip` warning, bullet color/font, `endParaRPr`; ignores tabs, `buSzTx`/`buSzPct` (bullet sizing), `rtl`, `eaLnBrk`/`latinLnBrk`/`hangingPunct` (`defPPr` attributes), `fontAlgn`. Body properties (`resolveBodyProps` 1559-1601): insets, `anchor` via `mapAnchor` (`t`→top, `ctr`→middle, `b`→bottom, **`just`/`dist`→top**, 1269-1282), `wrap`, `normAutofit/@fontScale` (explicit only, 1544-1557). No text auto-shrink algorithm; ignores `normAutofit/@lnSpcReduction`, `spAutoFit` behavior, vertical text (`vert`), columns (`numCol`), `rot`, `spcFirstLastPara`, `anchorCtr`. Layout tests cover rich text well but this is still a deliberate subset.
- Pictures/media (`buildPicture` 2720-2797): `p:pic` blip embed/link via `attrNS`, `srcRect` crop, image alpha; media extraction/timing via `media/media.ts` (`extractMediaFromSlideParts`, p14 media refs, video/audio cue metadata). No image effect pipeline or video rendering; WMF/EMF unsupported by Canvas2D.
- Graphic frames (`buildGraphicFrame` 3370-3400): table vs chart vs SmartArt vs everything else. Tables (3400-3624): grid widths/heights, `gridSpan`/`rowSpan`/`hMerge`/`vMerge`, cell fills via `paintFromFillChildren`, cell borders, text cell layout with row growth when measurer available; ignores `tableStyleId`/conditional table styles (`firstRow`, `bandRow`), cell `cell3D`, text direction, `horzOverflow`/`vertOverflow`. Charts (`buildChartFrame` 3299-3369, `scene/chart.ts`): supports `barChart`/`bar3DChart`, `lineChart`/`line3DChart`, `areaChart`/`area3DChart`, `pieChart`/`pie3DChart`, `doughnutChart`, `ofPieChart` (pie approximation), `scatterChart`; reads cached values only (no embedded workbook evaluation); 3D flattened to 2D with warning; unsupported `radarChart`, `bubbleChart`, `surfaceChart`/`surface3DChart`, `stockChart` skipped with warning (`chart.ts:41-78, 480-500`); combo charts render only the first supported type with warning (`chart.ts:490-496`). SmartArt (`buildSmartArtFrame` 3231-3298 + `preloadDiagrams`) uses the pre-rendered `diagramDrawing` part (newer data-part relationship or older slide/layout/master relationship + `dsp:dataModelExt/@relId`); data-only SmartArt without a drawing part is skipped with warning; it does not compute layout from the diagram data model. OLE (`p:oleObj` graphicFrame URI `…/presentationml/2006/ole`) is an unsupported graphicFrame warning; `a:graphicData` compatibility URI also warns. Ink (`ink2.pptx`) and 3D models are ignored/preserved.
- Transitions/timing: `findSlideTransition`/`parseTransition` 2039-2108; `parseSlideTiming` 2534-2650 + `animation/parse.ts`; renders scene timing summary, timeline, actions; static scene emits “timing/animation present (not rendered)” warning (`4207`). Transitions produce `SceneTransition` type/speed/advance/duration (p14:dur namespace-aware) and feed 2D/WebGL2/morph modules. `p15`/`p159` transition attributes and extension effects are not namespace-parsed except morph option prefix string list (`transition/morph.ts:320`).
- Hyperlinks/actions (`parseHyperlink` 1964-2025, `applyPpAction` 1928-1961): external URL, internal slide jump via rel type `/slide` suffix, `ppaction://` show jumps. Slide index lookup lowercases part paths, while `resolveTarget` preserves case (case-sensitive filesystem-like lookup).
- Hidden slides: no code reads `p:sld/@show` anywhere in `model/` or `scene/`. `hidden-slide.pptx` proves hidden slides are enumerated and rendered/exported as normal slides with no metadata flag.
- Notes/comments/handout/embedded fonts/sections: no model/scene code; part contents are preserved as untouched raw parts on raw save. `p14:sectionLst` is not modelled.
- Editing (`edit/document.ts`): `EditableDocument` mutates only top-level shapes' `xfrm` (no element create/delete/duplicate, no text editing, no edits inside groups/alternate content). `ensureSpPr`, `ensureXfrm`, `ensureXfrmChild` create elements with hard-coded qualified names **`p:spPr`, `p:xfrm`, `p:grpSpPr`, `a:xfrm`, `a:off`, `a:ext`** (`document.ts:232-335`). This breaks any legal document that uses different prefixes or a default namespace (Strict or Transitional) and also fails when `xmlns:a`/`xmlns:p` are not declared on the slide (e.g. a slide with no DrawingML prefix until now). `serializeXml` (`xml/serialize.ts:97-137`) writes the parsed tree back in one line, preserving element order/attributes/namespace declarations, dropping comments/PIs (already lost at parse), converting CDATA to escaped text, and normalising attribute whitespace via numeric refs for `\r\n\t`.
- Round-trip package: `Presentation.save`/`EditableDocument.save` delegate to `OpcPackage.save` (`opc/package.ts:379-431`); raw parts stay compressed; edited slide part is re-deflated with fresh CRC (method 8). Corpus/samples confirm untouched byte preservation and edited-slide re-open success when valid.

---

## 4. Support matrix

Status legend: **supported** = implemented and exercised by tests/harness in the expected path; **partial** = useful subset, approximations/ignored pieces or warning; **preserved-opaque** = not modelled but untouched parts/XML survive round-trip; **ignored** = present in input, silently not modelled/rendered; **missing** = not implemented. “Opaque save” applies when the part is not edited; editing a slide rewrites that slide's XML (comments/PIs lost, unknown elements retained).

| Layer / construct | Status | Evidence / notes |
|---|---|---|
| **OPC / ZIP** | | |
| ZIP store/deflate read + lazy inflate | supported | `zip.ts:352-484`; 47/47 corpus parts read, 14/14 samples |
| Zip64 read | supported | `zip.ts:108-156`, ZIP64 extra parsing; not exercised by small fixtures (unit tests in `opc.test.ts` cover synthetic Zip64) |
| Data descriptors on read | supported | central directory authoritative (`zip.ts:255-262`); corpus ODS had 16 such entries |
| Trailing bytes after EOCD | supported (tolerated with warning) | `zip.ts:85-105`; `poi/how-we-refactor.pptx` (1 trailing byte) old PDF quirk; structural warning |
| Raw part preservation on save | supported | `opc/package.ts:379-431`; 47/47 non-encrypted corpus files and 14/14 samples byte-preserved |
| Zip64 write | missing | `writer.ts:123-260` throws >4 GiB/>65535 entries; no ZIP64 extra output |
| ZIP metadata (extra fields, comments, data descriptors on rewrite) | partial | writer drops extra/comment; copies flag bit 3 without descriptor (`package.ts:404-418`, `writer.ts:160, 215, 238-239`) |
| Duplicate/case-colliding part names | partial (unsafe) | silently deduped with first/last mismatch (`package.ts:244-270`); no ASCII case-insensitive equality check (OPC Part 2 requirement) |
| Part name validation / percent-decoding targets | missing | `normalizePartPath`/`resolvePartTarget` (`package.ts:47-127`) do not percent-decode or reject invalid names |
| `[Content_Types].xml` handling | partial | media-only read (`media.ts:193-237`), no validation/update, no writer maintenance |
| `.rels` parsing | partial (prefix bug) | local tag match `<Relationship` (`package.ts:183`); prefixed relationships ignored (`vibexcel-hanoi.xlsx` → `rels("")` = 0); namespace URI not checked |
| Internal/external relationship resolution | supported with caveats | `resolvePartTarget` (`package.ts:65-127`), hyperlink external handling; case-sensitive lookup, no percent-decode |
| Package-level External-link / linked-presentation relationships | supported | samples `sdk-linked-presentation.pptx`, corpus `how-we-refactor` etc. |
| Encryption (OOXML Agile/standard via OLE), IRM | missing | OLE not explicitly detected (`zip.ts:85-105`); 2 encrypted corpus fixtures fail as non-ZIP; no decryption; IRM untested |
| Digital signatures | ignored / preserved-opaque | `_xmlsignatures/` preserved raw; editing silently invalidates; no validation |
| Macros (`vbaProject.bin`), ActiveX, custom XML | preserved-opaque | `poi/ppt-with-attachments.pptm` raw save ok; no execution/model |
| **XML / MCE** | | |
| XML well-formedness parser | partial | tolerant scanner (`parse.ts`); duplicate attrs last-wins; accepts undeclared prefixes; comments/PIs dropped; CDATA merged; DOCTYPE skipped |
| Namespace-aware element matching | partial | local-name-only matching; prefix/namespace-agnostic reading; no validation that namespace URI is the expected OOXML URI |
| Prefixed attributes (`r:id`, `r:embed`, `r:link`, `r:dm`) | partial | `attrNS` matches any prefix suffix (`parse.ts:597-620`); `p14:dur` properly namespace-resolved (`scene/build.ts:2093-2101`) |
| Transitional namespaces + rel types | supported | 40 corpus + 2 sample Transitional files; 21/21 presentations open/scene ok |
| ISO Strict namespaces + rel types (reading) | partial / mostly supported for reading | 12 Strict samples open/parse/scene ok; Strict chart/diagram via endsWith/relIds fallbacks; Strict `%` values dropped (§5.3) |
| ISO Strict output/edit | missing/partial | hard-coded `p:`/`a:` prefixes in edit (`edit/document.ts:240-325`); no Strict schema validation in save path |
| MCE `mc:AlternateContent` (slide transition) | partial | only `findSlideTransition` (`build.ts:2039-2067`) chooses Choice/Fallback |
| MCE `mc:AlternateContent` (shapes/graphicFrames/spPr/charts) | missing in model/scene; preserved on raw save | `buildChild`/`parseSpTreeElement` direct children only; `mce-shape.pptx` valid but 0 elements/0 nodes |
| `mc:Ignorable` / `mc:MustUnderstand` / `mc:ProcessContent` | ignored (preserved) | attributes remain in XML on edit; no MCE preprocessing; structural validator checks declaration consistency |
| **PresentationML / DrawingML model & scene** | | |
| Presentation, slide list, slide size | supported | `model/presentation.ts:361-401`; 21/21 corpus, 14/14 samples |
| Hidden slides (`p:sld/@show="0"`) | ignored / missing metadata | no code reads `show`; `hidden-slide.pptx` reports `slideCount=2`, renders second slide, no hidden flag |
| Master/layout/theme inheritance, placeholders, clrMap | supported | `scene/build.ts:143-287, 465-535, 576-591`; tests/scene corpus |
| Groups + child coordinate space | supported | `buildGroup` 3625-3670; corpus shapes/groups; edit disabled inside groups |
| Preset shapes | partial | ~110 presets (`KNOWN_GEOMETRIES` 1006-1105); unknown presets warn (`1132`); adjustment formulas limited to `val` (`1106-1119`); renderer implements subset |
| Custom geometry (`a:custGeom`) | missing | warns + falls back to `rect` (`1121-1145`); 2,756 occurrences in corpus; `poi/custom-geo.pptx` 48 slides |
| Solid / gradient / image fills | partial | solid + linear/radial gradient supported; `pattFill` approximated solid warning; shape `blipFill` stretch/crop only; tile/fillRect warnings (`746-796`); background blip no tile/fillRect |
| `a:blipFill` tile / fillRect | partial (approximated) | warnings at `build.ts:782, 792`; 7 tiles + 1,774 fillRects in corpus features; `photo-album3`/strict samples |
| Strokes, dashes, arrowheads | partial | solid/gradient/pattern approx, cap/join/prstDash, head/tail end types/sizes (`896-966`); compound lines/custom dash unsupported |
| `effectLst` (shadow, glow, soft edge, reflection, blur, 3D) | missing | warning + ignore (`checkEffectLst` 1147-1155); 1,988 occurrences corpus |
| Text runs/paragraphs/bullets | partial | rich subset (`1174-1520`); missing caps/spc/kern/baseline/highlight/ea/cs fonts, buBlip, vertical text, columns, hanging punctuation; `layout/text.ts` |
| Autofit | partial | explicit `normAutofit/@fontScale` only (`1544-1557`); no shrink-to-fit, ignores `lnSpcReduction`, `spAutoFit`, vertical overflow ellipsis |
| Theme fonts / font substitution | partial | major/minor latin only (`parseTheme` 143-287); ignores ea/cs, supplemental fonts; renderer uses Canvas text measurement and host fonts |
| Colors/transforms | partial | `scene/color.ts` resolves scheme/preset/sys/srgb, tints/shades/lum/sat/hue/alpha; **Strict `%` strings parsed via `Number()` → NaN → ignored** (`color.ts:127-130, 288-380`; `build.ts:288-299`) |
| Pictures / crops / alpha | partial | `p:pic` embed/link, `srcRect`, alpha; no effects; external linked images resolved as part only if internal |
| Tables | partial | grid, merges, cell fills/borders/text, row growth (`3400-3624`); table styles (`tableStyleId`, banding/firstRow) ignored; no cell 3D/vert text |
| Charts | partial | bar/column/line/area/pie/doughnut/scatter cached values; 3D 2D approx; combos first type only; radar/bubble/surface/stock skipped; no embedded workbook/chart styles/axes fidelity (`scene/chart.ts`, `buildChartFrame`) |
| SmartArt | partial | renders pre-rendered `diagramDrawing` parts (`3231-3298`); data-only diagrams skipped with warning; old/new diagram relationships handled |
| OLE objects, ActiveX, Ink, 3D models, p14 zoom | missing | OLE graphicFrame warning (`3393`); corpus features: 11 `oleObj`, 8 embedding parts; `sdk-strict-zoom-ole.pptx`, `3dtestdot.pptx`, `ink2.pptx` |
| Media (video/audio) extraction & timing cues | supported (metadata) | `media/media.ts` extracts parts/cues, poster, p14 media refs; no playback sync in render/export loop |
| Transitions (2D, morph, WebGL2) | partial | parser/effects cover standard transitions, p14:dur, morph; p15/p159 effects only partly mapped; unknown kinds fall back with warnings |
| Timing / animation | partial | `parseSlideTiming`, `animation/parse.ts`, `sample.ts`, `player.ts`; scene warning “not rendered”; static render + export excludes animation |
| Notes / comments / handouts | ignored; preserved-opaque | parts preserved on raw save; no model/render; 7 notes parts in corpus |
| Embedded fonts | ignored; preserved-opaque | `p:embeddedFontLst`/`ppt/fonts/*` not parsed/used; corpus `ppt-with-attachments` etc. |
| Sections / custom shows / photo albums / presentation properties | partial/ignored | `p14:sectionLst` appears in `docx4j-sections.pptx` (not modelled); `poi/photo-album3.pptx` photo album metadata ignored; props/vba preserved |
| **Microsoft extensions** | | |
| `p14` | partial | `p14:dur` namespace-aware; `p14:media`/media shape refs via local names; sections/zoom/comment/bmk etc ignored; 791 p14 namespace uses in corpus |
| `p15`, `p159` | partial/missing | namespace census only; morph option checks raw prefix strings (`morph.ts:320`); no p15/p159 feature parsing |
| `c14`/`c15`/`chartex` | ignored/preserved | chart extension elements not modelled; `poi/chart-picture-bg.pptx` extension content partially validated by SDK |
| **Round-trip / edit** | | |
| Raw save byte preservation of untouched parts | supported | corpus 47/47 non-encrypted, samples 14/14, synthetic 4/4 |
| Whole-package structural preservation | partial | ZIP extras/comments dropped, duplicate entries deduped, no Zip64 output; raw parts themselves intact |
| Transform edit on canonical Transitional slides | supported | 14/14 attempted corpus edits ok, 12/12 samples ok; untouched parts preserved |
| Transform edit on non-canonical prefixes / Strict strict | missing | `strict-alt-prefix.pptx` edit produces undeclared `a:` prefix on `<a:xfrm>`/`<a:off>`/`<a:ext>` (3 structural errors; gate fails) |
| Edited XML preservation | partial | unknown elements/attrs/namespace decls kept; XML comments/PIs already dropped; CDATA normalised; whitespace trimmed; hard-coded prefix insertion can create invalid XML even when input was valid |
| Hidden-slide metadata after save | raw save preserves XML, but model/metadata missing | `show="0"` stays in bytes on raw/slide edit, but callers cannot query or skip hidden slides |
| Edit scope (create/delete/text/group/multi-select) | missing | transforms only on top-level shapes; README documents |
| **Rendering fidelity (non-conformance)** | | |
| Canvas2D/WebGL2 slide rendering, transitions, export planning | partial | documented in `docs/transitions.md`, COM pass 3; not measured here against PowerPoint references; gaps: WMF/EMF, OLE, effects, custGeom, tile/fillRect, 3D |

---

## 5. Empirical results (2026-12-28)

Harness version: local `tools/conformance` at baseline `7e4a29a` + this branch's tooling; Bun 1.5.0, Node 24.15.0, .NET SDK 8.0.428, `DocumentFormat.OpenXml` 3.3.0.0, validator `FileFormatVersions.Office2019`.

### 5.1 Starter corpus — 49 fixtures

Report: `tools/conformance/.cache/corpus-report.json` / `.md`.

| Metric | Result |
|---|---|
| Files | 49 total (21 PresentationML, 14 DOCX, 13 XLSX/XLSM/XLSB, 1 ODS) |
| Classification | 6 Strict, 40 Transitional, 3 non-OPC/out-of-scope (2 OLE-encrypted, 1 ODS) |
| Structural validator | 2 errors (both `opc/not-a-zip-package`: `strongwind/encrypted-password.docx`, `strongwind/encrypted.xlsx` — expected OLE containers); warnings: `how-we-refactor.pptx` 1 trailing byte after EOCD (tolerated), `closedxml/file-with-button.xlsm` 10 ZIP directory entries; info: 6 relative external-target URIs, 1 ODF out-of-scope (`tetris-in-excel.ods`) |
| neoxml presentation scan | 21/21 `Presentation.open` ok, 21/21 `slides()` ok, 21/21 `buildAll()` ok, 0 failures |
| Hidden slides | 0 in corpus fixtures; synthetic `hidden-slide.pptx` covers this |
| Raw save preservation | 47/47 non-encrypted files ok and raw parts byte-identical; 2 OLE-encrypted files fail as expected (`rawSaveFailed=2`) |
| Edit smoke | 14 attempted / 14 ok; 7 skipped (“no editable top-level shape on slide 1”: SmartArt/chart/3D-only slides) |
| OpenXmlValidator | 47 supported files validated; 10 files with errors (2,275 errors; 2,274 Schema + 1 Semantic); 4 OpenErrors (`encrypted-password.docx`, `encrypted.xlsx`, `chartex.docx` “Cannot load root element from part…”, `vibexcel-hanoi.xlsx` prefixed `[Content_Types].xml` limitation) |
| Validator error breakdown | 5 Strict DOCX fixtures: **2,224** errors (2,011 `%`-string vs `Int32` Strict false positives per SDK issue #1142; 213 other Strict Word datatype/enum differences — mostly `w:w`/`w:val="start"` etc., not investigated in depth). Remaining **51**: `openxml-sdk/mcppt.pptx` 2 (`tableStyles.xml` missing `styleId`/`styleName`), `poi/bar-chart.pptx` 6 (negative values for `UInt32` cached values), `poi/chart-picture-bg.pptx` 3 (c16 extension / `showDLblsOverMax`), `mit-excel/sba-model.xlsx` 12 (styles unexpected child elements), `docx4j/tracked-changes-equations.docx` 28 (math tracked-change `ins`/`del` child order). `openxml-sdk/photo-album3.pptx` (Strict PPTX) 0 errors (but see XSD note in §5.4). |
| Feature census (corpus) | 2,756 `custGeom`, 1,988 `effectLst`, 1,774 blipFill `fillRect`, 791 p14 namespace uses, 237 transitions, 186 `mc:Ignorable` parts, 171 timing nodes, 162 `mc:AlternateContent`, 148 notes slides, 128 Strict rel types, 31 p15 uses, 26 charts, 18 diagrams (`dgm:relIds`), 12 tables, 11 `oleObj`, 8 embedding parts, 7 blipFill `tile`, 6 chart parts, 6 handouts, 4 diagram parts, 3 WMF/EMF parts, 1 VBA project |

Corpus scene warnings (unique, files): timing not rendered (8), unsupported `effectLst` (5), `custGeom` (4), OLE graphicFrame (2), plus one each for tile blipFill, bar3DChart 2D approximation, `bentConnector2`, `bentConnector4`, missing SmartArt diagramDrawing (data1.xml), `buBlip`, `flowChartManualInput`, `drawingml/2006/compatibility` graphicFrame.

### 5.2 Curated Strict + MCE samples — 14 files

Report: `tools/conformance/.cache/samples-report.json` / `.md`. Files: 11 Open XML SDK `O14ISOStrict` samples (2 chart decks, photo album, clrMap, timing, notes, autofit, slide size, bodyPr anchor, animation color, OLE/zoom), `HasLinkedPresentation`, `docx4j/strict.pptx`, `docx4j/sections.pptx` (12 Strict, 2 Transitional).

| Metric | Result |
|---|---|
| Structural validator | 0 errors, 0 warnings (after excluding MCE/package namespaces from Strict/Transitional mixing detection) |
| neoxml open / parse / scene | 14/14 / 14/14 / 14/14 ok |
| Strict chart decks | `sdk-strict-2D-Area-Charts.pptx` and `sdk-strict-3D-Pie-Charts.pptx` open and parse charts from cached values; 3D pie warns “2D approximation”; 0 validator errors (but their themes fail Strict XSD — see §5.4) |
| Strict MCE | Strict chart parts contain `mc:AlternateContent` (`c14:style` vs `c:style`) and parse fine because chart parser ignores unknown style children; structural validator confirms well-formed MCE (Choice Requires declared). Slide-level MCE transition in `animation.pptx` (corpus) handled; `mcppt.pptx` MCE tableStyles opens/scenes/edits ok |
| Edit smoke | 12 attempted / 12 ok, 0 failures; 2 skipped (chart-only slides with no top-level shape) |
| Raw save | 14/14 preserved |
| Hidden slides | 0 in samples |
| OpenXmlValidator | 14 files, 2 files with errors (69 errors total, all Schema): `docx4j-strict.pptx` 68 (all `%`/Int32 percentage errors — Strict XSD false positives), `sdk-strict-bodyPr-anchor.pptx` 1 (`anchor="dist"` enum error — Strict XSD false positive). Other 12 files 0 errors. |
| Strict scene warnings | `sdk-strict-3D-Pie-Charts`: 2 × 3D pie 2D approximation; `sdk-strict-animclr`/`tavlst-timing`: timing not rendered; `sdk-strict-photo-album3`: unsupported effectLst; `sdk-linked-presentation` (Transitional): OLE graphicFrame unsupported |

**Rel-type / literal-prefix hypothesis check:** the suspected failures “literal `p:sld` vs namespace” and “rel type suffix mismatch for Strict (`officeDocument`, `slide`, `theme`, …)” were **not** observed for reading. Element matching is local-name based and relationship-type matching is suffix based, so canonical Strict documents (prefixes `p:`/`a:`/`r:`, Strict URIs and Strict rel types) resolve and render without namespace errors. The real Strict problems are elsewhere: Strict `%` datatype semantics, `anchor="dist"`, editing with hard-coded prefixes, prefixed `.rels`, and validator limitations.

### 5.3 Synthetic edge-case fixtures (committed)

Report: `tools/conformance/.cache/synthetic-report.json` / `.md`.

| Fixture | Expected conformant | Harness observation |
|---|---|---|
| `hidden-slide.pptx` (2 slides, slide 2 `show="0"`) | Valid Transitional OPC/XML; 0 validator errors | Structural 0 errors; validator 0; neoxml model 2 elements / scene 2 nodes; structural detects `hiddenSlides=1`, but neoxml exposes no hidden flag and renders/edits slide 2 as a normal slide. Gap: hidden-slide metadata absent from `Slide`/`SlideScene`. |
| `strict-alt-prefix.pptx` (Strict, prefixes `pml:`/`dml:`/`rel:`, placeholder without xfrm) | Strict XSD valid (0 errors); SDK validator 0 errors | Reading works: 1 element, 1 scene node, correct inherited transform. **Editing slide 1 fails conformance**: `EditableDocument.translateNode` creates `<a:xfrm>`, `<a:off>`, `<a:ext>` under `pml:spPr` while only `pml`, `dml`, `rel` are declared → 3 structural `xml/undeclared-prefix` errors; gate fails. Root cause: hard-coded `p:`/`a:` names in `edit/document.ts:240-325`. |
| `strict-percent.pptx` (Strict `%` values: gradient stops 0%/50%/100%, `lnSpc spcPct 150%`, `anchor="dist"`) | Strict XSD 0 errors; SDK validator 5 errors (all false positives per XSD) | Structural 0 errors; SDK validator 5 errors; neoxml opens/scenes with **zero warnings** but silently corrupts semantics: gradient stops `[0, 0, 0]` instead of `[0, 0.5, 1]` (all `%` strings → `Number()` NaN → 0), `anchor: "top"` instead of distributed, line spacing `1.0` instead of `1.5`, via `numAttr` (`build.ts:288-299`), `color.ts:127-130`, `mapAnchor` (`build.ts:1269-1282`). Root cause: Strict `ST_Percentage` is a string with `%`, not Transitional integer. |
| `mce-shape.pptx` (`mc:AlternateContent` wrapping a shape in `p:spTree`, Choice Requires `p14`, identical Fallback) | Valid MCE/Transitional; SDK validator 0 errors | Structural 0 errors; validator 0; **neoxml model elements = 0, scene nodes = 0** (shape present in both Choice and Fallback). MCE AlternateContent is only interpreted for slide-level transitions (`build.ts:2039-2067`); `buildChild`/`parseSpTreeElement` do not handle it. |

### 5.4 Official Strict XSD cross-check of validator disagreements

Using ECMA-376 5th-edition Part 1 `OfficeOpenXML-XMLSchema-Strict.zip` (Part 1, Dec 2016) with .NET `XmlSchemaSet` (probe in temp; not committed). The Strict schema set requires `wml.xsd` for imports; three `default="off"` attributes in `wml.xsd` are invalid under Strict `ST_OnOff=boolean`, so we changed only those defaults to `"false"` for the probe. Results:

| Part | Strict XSD errors | SDK validator errors | Interpretation |
|---|---|---|---|
| `docx4j-strict.pptx` `ppt/theme/theme1.xml` | **0** | 43 (`%` values as Int32) | SDK false positives |
| `docx4j-strict.pptx` `ppt/slides/slide1.xml` | **0** | part of 68 | SDK false positives |
| `sdk-strict-bodyPr-anchor.pptx` `ppt/slides/slide1.xml` (`anchor="dist"`) | **0** | 1 (enum) | SDK false positive |
| `sdk-strict-photo-album3.pptx` `ppt/theme/theme1.xml` | **47** (integer percentages invalid Strict) | **0** | SDK false negative; SDK's own Strict asset is not Strict-schema-valid in percentage values |
| `sdk-strict-2D-Area-Charts.pptx` `ppt/theme/theme1.xml` | **47** (same) | **0** | SDK false negative |
| `strict-percent.pptx` `ppt/slides/slide1.xml` | **0** | 5 (`%`/anchor) | SDK false positives; neoxml still misreads values |
| `strict-alt-prefix.pptx` `ppt/slides/slide1.xml` | **0** | 0 | Valid Strict; neoxml edit breaks it |
| `sdk-strict-2D-Area-Charts.pptx` `ppt/charts/chart1.xml` | 1 (raw XSD, no MCE preprocessing) | 0 | Expected: MCE `AlternateContent` must be preprocessed per Part 3 before XSD validation |

### 5.5 Concrete failure list (prioritized evidence)

| # | Severity | Area | Concrete evidence | Impact |
|---|---|---|---|---|
| 1 | **P0** | Strict datatypes | `strict-percent.pptx` → gradient stops all 0, `anchor="dist"`→top, `spcPct 150%`→1.0; code `build.ts:288-299`, `color.ts:127-130, 288-380`, `1269-1282` | Silently wrong colours, gradients, spacing, line widths/positions on every Strict deck using `%` values (docx4j-strict, strict-percent); “no error” but semantic corruption; renderer/export output wrong |
| 2 | **P0** | Edit + prefixes | `strict-alt-prefix.pptx` edit emits undeclared `a:xfrm`/`a:off`/`a:ext` (`edit/document.ts:240-325`) | Any legal deck with non-`p`/`a` prefixes, default namespace, or missing unused declarations becomes namespace-ill-formed after the first edit; Strict files touched by neoxml are likely invalid |
| 3 | **P0** | OPC rels parser | `vibexcel-hanoi.xlsx` `rels("")` returns 0 despite 3 `<ns0:Relationship>` entries (`opc/package.ts:183`) | Legal prefixed `.rels` packages fail `Presentation.open` (“missing officeDocument relationship”); same for any part's relationships |
| 4 | **P0** | MCE | `mce-shape.pptx` valid, SDK-valid, produces 0 elements / 0 nodes; `buildChild` ignores `AlternateContent` (`build.ts:3671-3690`) | Slides using MCE-wrapped shapes/pictures/graphicFrames render blank and cannot be edited; PowerPoint-generated files using newer shapes/graphics rely on MCE fallback |
| 5 | **P0/P1** | Hidden slides | `hidden-slide.pptx`: `show="0"` not modelled; slideCount=2 and rendered; no `hidden` property | Viewers/exporters show hidden slides; thumbnails/slide counts wrong; editing hidden slide no metadata; does not corrupt bytes though |
| 6 | **P1** | OPC part handling | Duplicate names first/last mismatch (`package.ts:244-270`); case-sensitive lookup despite OPC ASCII case-insensitive equivalence; no percent-decoding in `resolvePartTarget` (`65-127`); no part-name validation; content types never validated/updated | Interoperability/security edge cases (rel targets with case/percent differences unresolved; duplicate entries ambiguous; new parts lack content types) |
| 7 | **P1** | ZIP writer edges | No Zip64 writing (`writer.ts:123-260`); extra fields/comments dropped; flag bit 3 copied without descriptor (`package.ts:404-418`) | Save throws on large packages; rewritten packages fail strict ZIP-format checkers on metadata; data-descriptor raw entries inconsistent |
| 8 | **P1** | Strict percent/parse in other modules | `animation/parse.ts`, `media/media.ts`, `transition/describe.ts` also use `Number()` on raw attrs; Strict `%` values can be dropped in timing/media/chart/transition paths | Same class as #1 across modules |
| 9 | **P1** | Text/geometry/effects coverage | `custGeom` (2,756 occurrences), `effectLst` (1,988), blipFill `fillRect` (1,774) approximated/ignored; autofit only explicit `fontScale`; vertical text/columns/run properties missing | High real-world rendering/UX gaps; no silent XML loss on save (preserved), but scene fidelity low for complex decks |
| 10 | **P1** | Schema/semantic validation in save path | `Presentation.save`/edit never validates namespaces, content types or schema; structural validator catches undeclared prefixes only after the fact | Invalid output can be produced silently; acceptance gate must run validator/structural checks on saved packages |
| 11 | **P2** | Rendering fidelity | WMF/EMF, OLE, 3D models, SmartArt without drawing cache, effects, pattern fills, 3D charts approximated | Pixels diverge from PowerPoint; non-conformance to schema is separate but user-visible |
| 12 | **P2/P3** | Extensions/security | p14/p15/p159 mostly ignored or prefix-string matched; embedded fonts ignored; signatures/IRM/macros preserved raw without policy; encrypted OLE files fail with generic EOCD error | Silent extension loss in scene (XML preserved), no security/signature guarantees, poor diagnostics |
| 13 | **P3** | Validator/CI | SDK validator has Strict false positives/negatives and prefix OpenError (§2.3) | CI relying solely on SDK validator will fail valid Strict and pass invalid Strict; need structural + XSD (post-MCE) gates |

---

## 6. Prioritized roadmap, acceptance gates and honest claims

Effort estimates: S ≤ 1 week, M ≈ 2–4 weeks, L ≈ 1–2 months for one experienced engineer with the harness in place. Risk reflects regression surface on existing corpus/reference tests.

### P0 — structural / spec blockers (must fix before any conformance claim)

| Id | Work | Effort / risk | Acceptance gates |
|---|---|---|---|
| **P0-1** | **Strict datatype normalisation**: one shared numeric parser for OOXML typed attributes: accept `%`-suffixed strings (Strict `ST_Percentage`/`ST_FixedPercentage`/`ST_PositivePercentage`, etc.) and Transitional integers; apply in `scene/build.ts` (`numAttr`, gradient stops, `fillToRect`, `spcPct`, line widths/positions), `scene/color.ts` transforms, `scene/chart.ts`, `animation/parse.ts`, `media/media.ts`, `transition/describe.ts`; map `anchor="dist"`/`just` correctly (distributed) or record unsupported explicitly. | S–M / Low | `strict-percent.pptx`: stops `[0,0.5,1]`, anchor distributed, line spacing 1.5; existing 644 tests pass; new unit tests for `%`/integer/float parsing; strict sample scene values match equivalent Transitional sample on same geometry. |
| **P0-2** | **Namespace-correct XML/relationship handling and editing**: (a) parse `.rels` via XML parser or prefix-aware scanner (`<ns0:Relationship>`), validate root namespace URIs for content types/rels; (b) add in-scope prefix map to edit/serializer and create new elements using resolved prefixes (or declare/reuse `a`/`p` only when URI matches; default-namespace aware); (c) resolve element/attr lookups by namespace URI where ambiguous (at least `attrNS` for `r:` vs extensions); (d) create `[Content_Types]` update helper. | M / Medium | `strict-alt-prefix.pptx` edit passes structural + OpenXmlValidator + Strict XSD; `vibexcel-hanoi.xlsx` root rels = 3 and rel resolution works; tests for prefixed `ns0:` rels/content-types, default-namespace slide, missing `xmlns:a` slide; Strict 12/12 samples edit + validator/XSD pass. |
| **P0-3** | **General MCE preprocessor**: select `mc:Choice` whose `Requires` prefixes resolve to understood namespaces (or Fallback when none), else skip with diagnostic; apply at part parse level for slide/layout/master/chart/diagram parts and in `Presentation.parseSlide`, `SceneBuilder.buildChild`, placeholder/artwork scans, and OPC relationship consumers; respect `mc:Ignorable` (ignore unknown namespaces) and `mc:MustUnderstand` (error if unknown required); preserve original XML on edit when no slide edit, and preserve MCE tree if slide edited. | M / Medium | `mce-shape.pptx`: 1 model element / 1 scene node (prefer Choice when understood); corpus `mcppt`/`animation` unchanged; new fixtures for Choice-with-unknown-prefix→Fallback and Ignorable extension; `mc:AlternateContent` inside `spPr` covered. |
| **P0-4** | **Hidden-slide metadata**: expose `hidden: boolean` on `Slide` (from `p:sld/@show="0"|"false"`), `hidden` on `SlideScene`/timeline entries, and options for `buildAll`/export/player to skip hidden slides (default policy documented; PowerPoint skips hidden in slideshow, shows in editor). | S / Low | `hidden-slide.pptx`: `presentation.slide(2).hidden === true`, scene slide 2 hidden metadata true; raw/save keeps `show="0"`; export/player tests skip hidden by default with explicit include option. |
| **P0-5** | **OPC/ZIP hardening**: reject or deterministically handle duplicate and ASCII-case-colliding part names; ASCII case-insensitive part lookups on open or clear ambiguity errors; percent-decode relationship targets; validate part names and content types on open/save; add Zip64 write or documented explicit rejection with size preflight; write data descriptors correctly when copying bit-3 flags (or clear bit 3 and write inline CRC since central/local sizes are known); optionally verify CRC on read. | M / Medium | Unit tests: duplicate names, case-insensitive collisions, `%20` target, leading `/`/`..`/backslash names, data-descriptor input round-trip, >4 GiB simulated Zip64 rejection/emission; structural validator reports 0 errors on saved output of all 49 corpus non-encrypted files; OpenXmlValidator accepts saved packages. |

**Baseline gate today**: `tools/conformance/run.ts tools/conformance/fixtures/synthetic --roundtrip --check` **fails** on `strict-alt-prefix.pptx` (`xml/undeclared-prefix` ×3), proving the gate catches P0-2; `strict-percent` and `hidden-slide` pass structurally but their semantic assertions belong in the new tests above; `mce-shape` currently has 0 nodes (add a gate assertion `elements >= 1` for this fixture).

### P1 — high real-world model coverage (after P0)

| Id | Work | Effort / risk | Acceptance |
|---|---|---|---|
| **P1-1** | `a:custGeom` path/guide support (moveTo/lnTo/cubicBezTo/quadBezTo/arcTo/close, guide formulas, adjustment handles) + complete preset list / adjustment formulas; render in Canvas2D. | M–L / Medium | `poi/custom-geo.pptx` 48 slides produce non-rect paths, no “unsupported custGeom” warning; geometry regression tests; preset coverage test table. |
| **P1-2** | `effectLst` model + renderer: outer/inner shadow, glow, softEdge, reflection, blur; 3D scene (`scene3d`/`sp3d`) either implement or explicit structured diagnostics (not one generic warning). | L / Medium | Feature census effectLst scenes populate typed effects or warnings per kind; snapshot/COM fidelity improvements; schema unaffected (read-only). |
| **P1-3** | `blipFill` tile + `fillRect` stretch/tile for shapes, backgrounds, table cells; `a:srcRect` + alpha already present. | S–M / Low | `photo-album3`/strict samples and corpus 7 tiles + 1,774 fillRects represented; warnings removed; geometry-pixel tests. |
| **P1-4** | Text/autofit/theme depth: normAutofit actual shrink + `lnSpcReduction`, spAutoFit, vertical text (`vert`), columns, `fontAlgn`, run `caps`/`spc`/`kern`/`baseline`/highlight/ea/cs fonts, bullet sizing, table styles (`tableStyleId`, banding/firstRow), embedded font fallback/loading. | L / Medium | Dedicated corpus + synthetic assertions; layout tests; no warnings for supported constructs; document remaining unsupported attributes in matrix. |
| **P1-5** | Charts: more types (`radar`, `bubble`, `surface`, `stock`), combo charts (render all compatible types), axes/legend/data labels fidelity; SmartArt data-only fallback or clear skip; table styles. | L / Medium | Corpus charts (`bar-chart`, `cht-charts`, chart-picture-bg, strict charts) build with expected series/types; warnings only for truly unsupported. |
| **P1-6** | Transitions/timing extension handling: namespace-aware p14/p15/p159 effects, morph options by namespace, sound actions (`sndAc`), animation static sampling integration if desired. | M / Medium | Namespace tests (wrong-prefix vs correct URI), transition2d/morph suites pass; no raw-prefix string matching. |
| **P1-7** | Round-trip fidelity hardening: preserve XML comments/PIs or document lossy edit; maintain content types on add/remove; validate saved package in `save()` optional check; handle group/placeholder editing and multi-shape edits. | M / Medium | Structural + validator gates on edited outputs for all fixtures; tests for comments/PIs/CDATA policy. |

### P2 — rendering fidelity (explicitly separate from conformance)

- WMF/EMF vector decoding or safe fallback; OLE preview image resolution (fallback picture / icon generation); 3D models (`am3d`/GLB), 3D charts, pattern fills, line compound types, gradients with `path="shape"`/tile, chart style/exports, animation export frames.
- Cross-check with PowerPoint/LibreOffice references as in `docs/benchmarks.md` M4; publish fidelity deltas separately from structural conformance.

### P3 — extensions, security and ecosystem

- Explicit extension policy registry per namespace (`p14`, `p15`, `p159`, chart `c14`/`c15`/`chartex`): parse supported subset, ignore-with-diagnostic the rest, preserve on save.
- Embedded fonts (load `fntdata`/obfuscated fonts or warn), encrypted/IRM detection with explicit error type (`UnsupportedEncryptionError`), digital signature awareness (warn/invalidate policy on edit; optional verify), macro/ActiveX policy/warnings (never execute).
- Optional schema validation integration in dev harness: MCE preprocessing then XSD validation against ECMA-376 Strict/Transitional schemas (downloaded on demand; not shipped), CI comparison against SDK validator to auto-classify known false positives.

### What “conformant” claims neoxml could honestly make at each milestone

| Milestone | Honest claim | Must not claim |
|---|---|---|
| **Now (baseline + this audit)** | “Dev harness + audit exist; neoxml reads a documented subset of Transitional & Strict decks and preserves untouched parts byte-for-byte; known P0 gaps listed in `docs/conformance.md`.” | “OOXML compliant”, “Strict compliant”, “validates against ECMA-376”. |
| **M1 (P0 complete)** | “For supported PresentationML constructs, neoxml round-trips both Transitional and Strict packages without breaking package structure, namespaces, MCE or hidden-slide metadata; generated edits validate with Open XML SDK and the relevant ECMA-376 XSD; reads prefixed/edge-case OPC packages.” | Full ISO/IEC 29500 conformance; all features. |
| **M2 (P1 complete for a declared profile)** | “Conformant reader/writer/editor for the published neoxml PresentationML profile (listed constructs): inputs in that profile produce no silent semantic loss; edited outputs validate against the document's conformance class (Strict stays Strict); MCE preprocessing per ISO/IEC 29500-3; OPC per ISO/IEC 29500-2.” | “Certified ISO 29500” (no such certification programme); full DrawingML/ChartML/SmartArt coverage; rendering fidelity parity with PowerPoint. |
| **M3 (P2/P3)** | Adds explicit extension support list, security/encryption diagnostics, fidelity metrics separately reported per `docs/benchmarks.md`. | Schema conformance implied by pixel fidelity, or vice versa. |

---

## 7. Harness usage and CI integration

See [`tools/conformance/README.md`](../tools/conformance/README.md) for full CLI options. Key commands:

```bash
# Full local audit (about 10–20 s once the .NET helper is built)
bun tools/conformance/run.ts benchmarks/fixtures/vendored --roundtrip \
  --out tools/conformance/.cache/corpus-report.json --md tools/conformance/.cache/corpus-report.md
bun tools/conformance/fetch-samples.ts
bun tools/conformance/run.ts tools/conformance/.cache/samples --roundtrip \
  --out tools/conformance/.cache/samples-report.json --md tools/conformance/.cache/samples-report.md
bun tools/conformance/run.ts tools/conformance/fixtures/synthetic --roundtrip \
  --out tools/conformance/.cache/synthetic-report.json --md tools/conformance/.cache/synthetic-report.md

# Gate (exit 1 on structural errors, neoxml open/parse/scene failures, raw-save loss or edit invalidation)
bun tools/conformance/run.ts benchmarks/fixtures/vendored --roundtrip --check \
  --allow-rule opc/not-a-zip-package --out tools/conformance/.cache/gate-corpus.json
```

- The corpus gate must allow `opc/not-a-zip-package` for the two intentionally OLE-encrypted fixtures (or filter them out with a skip list); every other corpus file currently passes. The synthetic gate currently fails on `strict-alt-prefix` unless `--allow-rule xml/undeclared-prefix` is supplied — it is a known-bug gate and should remain failing until P0-2 is fixed.
- Proposed CI matrix: PR job = structural + neoxml scan + `--roundtrip --check` on corpus (excluding/allowlisting encrypted) + synthetic + unit tests; scheduled job = fetch Strict/MCE samples + OpenXmlValidator (format `Office2019`) + optional official XSD validation after MCE preprocessing. Treat SDK validator errors as failing only after the known-false-positive filter (or compare with XSD results) — see §2.3.
- Validator-only invocation (requires prior `dotnet build` or automatic first run):

```bash
dotnet build tools/conformance/validator-dotnet -c Release
dotnet tools/conformance/validator-dotnet/bin/Release/net8.0/NeoxmlConformanceValidator.dll \
  --out validator.json --format Office2019 --max-errors 100 --max-groups 40 file1.pptx file2.pptx
```

---

## 8. Limitations of this audit

- Only 18 PPTX/POTX/PPTM/PPSX corpus files + 12 Strict + 3 synthetic PresentationML files were exercised end-to-end; Word/Excel fixtures were run through structural + SDK validator only.
- No PowerPoint/LibreOffice rendering comparison was performed here; rendering fidelity claims rely on existing `docs/transitions.md` / COM reports and are out of scope for schema conformance.
- Strict XSD probe was a temporary, manually patched .NET probe (three invalid `default="off"` in official `wml.xsd`); it was not turned into a CI dependency because the ECMA zips are large and require MCE preprocessing first. Results in §5.4 should be reproduced with the documented downloads before adding an XSD gate.
- Network fixtures are pinned by commit/tag + SHA-256; if upstream raw URLs become unavailable, re-fetch from the same commit via GitHub archive.
- The audit did not inspect `dyndeck-v2`, apps/harness, or WebGPU renderer internals; the Rune spike is separate.

---

## 9. Sources (accessed 2026-12-28)

- ISO/IEC 29500-1:2026 (5th ed., 2026-12): <https://www.iso.org/standard/85626.html>
- ISO/IEC 29500-2:2021: <https://www.iso.org/standard/77818.html>
- ISO/IEC 29500-3:2015: <https://www.iso.org/standard/65533.html>
- ISO/IEC 29500-4:2016: <https://www.iso.org/standard/71692.html>
- ECMA-376 5th edition (Part 1 Dec 2016, Part 3 Dec 2015, Part 4 Dec 2016, Part 2 Dec 2021) and official schema zips: <https://ecma-international.org/publications-and-standards/standards/ecma-376/> (direct zips used: `ECMA-376-1_5th_edition_december_2016.zip`, `ECMA-376-4_5th_edition_december_2016.zip`; Strict XSD `dml-main.xsd:2547-2555`, `shared-commonSimpleTypes.xsd:105-123`)
- [MS-OI29500] v20260818, Office Implementation Information for ISO/IEC 29500 Standards Support: <https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oi29500/1fd4a662-8623-49c0-82f0-18fa91b413b8>
- [MS-PPTX] v20240820, PowerPoint (.pptx) Extensions: <https://learn.microsoft.com/en-us/openspecs/office_standards/ms-pptx/efd8bb2d-d888-4e2e-af25-cad476730c9f>
- Open XML SDK `DocumentFormat.OpenXml` 3.3.0 (NuGet, MIT) and issue #1142 “Strict Excel Files Have Invalid int32 Data Types”: <https://github.com/dotnet/Open-XML-SDK/issues/1142>
- Open XML SDK test assets at commit `431ab05cf160248cc3885a4a766026d4f8243792` (MIT): <https://github.com/dotnet/Open-XML-SDK/tree/431ab05cf160248cc3885a4a766026d4f8243792/test/DocumentFormat.OpenXml.Tests.Assets/assets/TestDataStorage/O14ISOStrict>
- docx4j samples at tag `VERSION_17_3_10` (Apache-2.0): <https://github.com/plutext/docx4j/tree/VERSION_17_3_10/docx4j-samples-pptx4j/sample-docs>
- OPC part-name equivalence (ASCII case-insensitive) reference: <https://c-rex.net/samples/ooxml/e1/Part2/OOXML_P2_Open_Packaging_Conventions_Part_topic_ID0E5OAG.html>; ECMA-376 Part 2 PDF: <https://cdn.ooxml.dev/ecma-376/part2.pdf>
- Repository-stated baseline gaps in `README.md` (Status), `packages/neoxml/README.md`, `docs/transitions.md`, `docs/benchmarks.md`, `docs/research/difficult-ooxml.md`.


---

## 10. P0 implementation status (branch `feat/conformance-p0`, 2026-12-28)

This section records the P0 fixes implemented on top of the audit baseline `9eb4eb6`/`7e4a29a`. The audit findings in §3–§5 remain the historical baseline; the items below are what changed.

### 10.1 Fixed

| P0 item | What changed | Evidence |
|---|---|---|
| **P0-1 Strict datatypes** | Added shared `packages/neoxml/src/xml/datatypes.ts`: `parseOoxmlNumber`, `parseOoxmlInteger`, `parseOoxmlPercent` (accepts Strict `"50%"` and Transitional `50000`), `parseOoxmlOnOff`, angle helpers and `mapOoxmlTextAnchor`. Applied to PresentationML scene parsing (gradient stops, `fillToRect`, `srcRect`, `fillRect`, `alphaModFix`, line/paragraph spacing, autofit `fontScale`, geometry adjustments), DrawingML color transforms (`packages/neoxml/src/scene/color.ts`), charts (`holeSize`), timing/animation (`animation/parse.ts`), media volume/timing (`media/media.ts`) and transition duration (`transition/describe.ts`). `TextAnchor` now includes `"distributed"` for `anchor="dist"`/`"just"`; `layout/text.ts` spreads lines for distributed anchors; unknown anchors emit a warning instead of silently mapping to top. Malformed percentages in scene parsing warn instead of producing NaN/0. | `strict-percent.pptx` now yields gradient stops `[0, 0.5, 1]`, colors `#000000/#FF0000/#FFFFFF`, `anchor: "distributed"`, line spacing `{type:"percent", value:1.5}`, zero warnings. Unit tests in `packages/neoxml/test/conformance-p0.test.ts`. |
| **P0-2 OPC / relationships / content types** | `.rels` parsing in `packages/neoxml/src/opc/package.ts` now uses the XML parser and matches `Relationship` by local name, so any prefix (`<ns0:Relationship>`) works; attributes are read by local name; entities/comments/attribute order are handled. Added relationship-type namespace recognition `relationshipTypeLocalName`/`isRelationshipType` accepting Transitional, Strict, OPC package and Microsoft extension relationship namespaces by URI (not blind suffix). `[Content_Types].xml` parsing is namespace/local-name robust (`parseContentTypesXml`, `OpcPackage.contentTypes/contentTypeForPart/ensureContentType`), and new parts added with `setPart` get missing Override entries added on save (existing Default/Override matches leave bytes untouched). Added ASCII case-insensitive part lookup/updates, rejection of duplicate and ASCII-case-colliding archive entries on open, part-name validation on `setPart`, percent-decoding of relationship targets, and canonical case resolution of relationship targets. | `mit-excel/vibexcel-hanoi.xlsx` now reports `rels("")` = 3 and 11 content-type overrides; tests cover prefixed `.rels` and `[Content_Types].xml`, case-insensitive lookup, `%20`/dot-escape targets, duplicate/case-collision rejection and content-type maintenance. |
| **P0-2/3 Prefix-aware edit** | `packages/neoxml/src/edit/document.ts` no longer hardcodes `p:`/`a:`. New helpers in `packages/neoxml/src/xml/namespaces.ts` resolve the document's PresentationML/DrawingML namespace class and in-scope prefix bindings; created `spPr`/`grpSpPr`/`xfrm`/`off`/`ext` use existing bound prefixes (including Strict `pml`/`dml` and default namespaces) or declare a fresh `xmlns:*` when needed. Shape lookup also descends into the selected `mc:AlternateContent` branch, and editing preserves the original MCE tree. | `strict-alt-prefix.pptx` edit now passes structural gate/edit smoke with no undeclared `a:`/`p:` prefixes and reopens with the translated transform; default-namespace and missing-`xmlns:a` tests pass and remain namespace-well-formed. |
| **P0-3 General MCE** | Added `packages/neoxml/src/xml/mce.ts` (`preprocessMce`, `selectAlternateContentBranch`): recursive `AlternateContent/Choice/Fallback`, `Requires` resolved against in-scope xmlns bindings and understood namespace URIs (standard Strict/Transitional PresentationML/DrawingML/chart/diagram/picture, MCE, `p14`, `p159`), nested AlternateContent, Choice namespace declaration propagation, `mc:Ignorable` filtering for unknown elements/attributes, and `mc:MustUnderstand` errors (`MceMustUnderstandError`). Applied to presentation/slide model parsing and to `SceneBuilder.loadXml` (slides, layouts, masters, themes, charts, diagram parts, SmartArt drawings). Raw OPC parts and edited XML keep the original MCE tree. | `mce-shape.pptx` now yields 1 model element / 1 scene node (ID `2`, text `Hello`) with no warnings; tests cover unknown-Choice fallback, nested AlternateContent, `mc:Ignorable`, `mc:MustUnderstand`, MCE inside `spPr`, and editing an MCE-wrapped shape while keeping `AlternateContent`. |
| **P0-4 Hidden slides** | `Slide.hidden: boolean` is parsed from `p:sld/@show` (`"0"`/`"false"`); `SlideScene.hidden` is exposed as a boolean on every slide scene; both are preserved on raw save and slide edit. The conformance scanner consumes model/scene hidden metadata. Default behaviour remains additive: all slides are built/returned with `hidden` metadata (editor semantics); callers can skip hidden slides explicitly. | `hidden-slide.pptx`: model `[false, true]`, scenes `[false, true]`; saved/edited slide 2 still contains `show="0"`. |
| **P0-5 OPC/ZIP hardening (feasible subset)** | `writeZip` clears copied data-descriptor bit 3 because local/central headers always carry inline CRC/sizes; `openZip.read` verifies uncompressed size and CRC-32 for stored and deflated entries. Duplicate/case-colliding entries are rejected at package open, and relationship targets are percent-decoded/canonicalised. | Unit tests cover bit-3 clearing, CRC corruption rejection, duplicate/case rejection. Corpus raw-save preservation remains 47/47 non-encrypted. |

### 10.2 Deferred / bounded caveats

| Item | Status / rationale |
|---|---|
| **Zip64 write** | Still explicitly rejected by `writeZip` (existing test pins rejection for >65535 entries / >4 GiB sizes/offsets). Implementing ZIP64 emission would require changing the writer contract/tests and is deferred; the rejection is explicit with a preflight error, and Zip64 **read** remains supported. |
| **ZIP extra fields / archive comments / CP437 legacy names** | Unchanged metadata and entry names are still preserved by raw compressed-byte reuse, but rewritten packages drop extra fields/comments and decode names as UTF-8. Deferred (metadata preservation and CP437 heuristic need a writer/reader schema change). |
| **XML comments / processing instructions** | `parseXml` still drops comments/PIs by contract (pinned by `test/xml.test.ts`); edited parts therefore lose them on reserialization. Deferred to a parser node-model change; documented caveat remains. |
| **MCE `ProcessContent` / `PreserveElements` / `PreserveAttributes`** | Not implemented in `preprocessMce`; AlternateContent/Requires/Ignorable/MustUnderstand and nested alternates are handled. Deferred. |
| **Content types removal on `removePart`** | New parts get missing overrides added on save, but removing an original part does not prune its existing Override by default (existing opc tests require untouched `[Content_Types].xml` preservation and callers can edit it explicitly via `setPart`). |
| **Namespace-aware `attrNS` for every `r:*` lookup** | Relationship **types** are now namespace-URI checked, but model/scene attribute helpers still use prefix-suffix matching in places (compatibility with existing prefix-only test fixtures). `p14:dur` and MCE are namespace-resolved. |
| **OLE/encrypted containers, schemas, signatures** | Unchanged from audit: encrypted OLE files still fail as non-ZIP, no dynamic XSD validation in save, and no signature policy. The SDK OpenXmlValidator was not run in this offline pass (`--validator off`); section 5 baseline validator results remain the reference. |

### 10.3 Verification (local, 2026-12-28)

Commands and results after the P0 changes (same Bun 1.5.0 environment):

| Check | Before (audit baseline) | After |
|---|---|---|
| `cd packages/neoxml && bun test` | 644 pass | **663 pass** (24 files; new `conformance-p0.test.ts` adds 19 tests) |
| `bun run typecheck` (root) | pass | pass |
| Synthetic `run.ts tools/conformance/fixtures/synthetic --roundtrip --validator off --check` | edit smoke 2/3; `strict-alt-prefix` edit had 3 `xml/undeclared-prefix` errors; gate failed; `mce-shape` 0 elements/0 nodes; hidden not modelled | **gate PASSED**; edit smoke **4/4**; hidden slide 2 exposed in model/scene; `mce-shape` 1 element / 1 node; `strict-percent` stops `[0,0.5,1]`, anchor `distributed`, line spacing 1.5; structural errors in saved packages 0 |
| Corpus `run.ts benchmarks/fixtures/vendored --roundtrip --validator off --allow-rule opc/not-a-zip-package` | 21/21 open/parse/scene; raw save 47/2; edit 14/14; saved structural errors 0 | **unchanged**: 21/21 open/parse/scene; raw save **47/2** (same two OLE-encrypted fixtures); edit **14/14**; saved structural errors **0**; same warning census |
| Samples `run.ts tools/conformance/.cache/samples --roundtrip --validator off --check` | 14/14 open/parse/scene; raw 14/14; edit 12/12 | **gate PASSED**: 14/14 open/parse/scene; raw 14/14; edit 12/12; structural errors 0 |

New harness expectations live in `tools/conformance/fixtures/expectations.json` and are enforced by `run.ts --check` (model/scene node counts, hidden metadata, strict-percent gradient/anchor/line-spacing values, and edit success for `strict-alt-prefix.pptx`). The corpus `--check` run still reports the two pre-existing `roundtrip-save` failures for the intentionally OLE-encrypted `strongwind/encrypted-*` files (same as baseline; they are not ZIP/OPC packages), in addition to the allowlisted `opc/not-a-zip-package` rule.
