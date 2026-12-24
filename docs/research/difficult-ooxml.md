# Difficult OOXML documents — public research notes

Researched 2026-12-24 from public sources (four parallel research passes: PowerPoint games,
Excel games/esoterica, Word oddities, public test corpora). Links were checked during
research; package stats marked "(inspected)" came from reading the file's ZIP directory or
XML in memory. Nothing here has been downloaded into the repository or redistributed.

**Read this first:** a repository license does not automatically clear third-party
assets (fan art, music, fonts, bug-attachment documents) or macros. Handle every file
according to the tier below.

| Tier | Meaning | Handling |
|---|---|---|
| **A** | Clear open license (MIT / Apache-2.0 / CC0 / BSD) | Usable in the public corpus after asset/provenance review, with license + NOTICE |
| **B** | No explicit license, personal-use/free-download, GPL/AGPL/MPL quirk, or hostile | **Fetch-only / research-only**; never commit; sandbox macro-enabled files |
| **Q** | Security / CVE / fuzz / malware-adjacent | Quarantine cache only — never open normally, never vendor |

Macros (`.pptm`, `.docm`, `.xlsm`, VBA) are untrusted code. Never execute or resolve
external relationships during corpus sweeps.

---

## 1. PowerPoint games & interactive decks

Best sources for **timing trees, triggers, motion paths, hyperlinks, embedded media,
VBA/ActiveX, custom shows, sections, hidden slides, 3D tags and blurred size lines**.

| # | Candidate | Link | Inspected shape | Why hard | Tier |
|---|---|---|---|---|---|
| 1 | **Future: Escape from Xope** (PowerPoint Heaven eCon 2012) | [page](http://pptheaven.mvps.org/econ2012/submissions2.html) · [RAR](http://pptheaven.mvps.org/ppt/FutureEscapefromXope.rar) | 141 MB `.ppsx` → 103 slides, 628 media parts (~144 MB), no VBA | 1,400 animations, 1,103 motion paths, 542 trigger conditions, 16 custom shows, 144 transitions, 456 audio tags, 450 `scene3d`/321 `sp3d` | B (personal-use) |
| 2 | **King of Sparrow** (PowerPoint Heaven) | [page](http://pptheaven.mvps.org/econ2012/submissions2.html) · [ZIP](http://pptheaven.mvps.org/ppt/KingofSparrow.zip) | 34 MB `.pptx` → **13 slides** | 2,382 animations, 1,182 motion paths, 1,054 triggers, 580 audio tags, 5 custom shows | B |
| 3 | **PowerPoint Game Jam Games** (Internet Archive) | [item](https://archive.org/details/powerpoint-game-jams) · [7z](https://archive.org/download/powerpoint-game-jams/PowerPointGameJams.7z) | 5.35 GB 7z, 78 Office/archive members; e.g. 401 MB `.pptm`, 236 MB `.ppsx` | Jam games mix `.pptx/.pptm/.ppsx/.ppsm` with triggers, VBA, mouse-over, animations | B / Q |
| 4 | **Mouse Swift** | [repo](https://github.com/PedroLuisBernardos/PowerPoint-Game) · [`.ppsx`](https://raw.githubusercontent.com/PedroLuisBernardos/PowerPoint-Game/main/Mouse%20Swift.ppsx) | 8.94 MB, 74 slides, no VBA | 182 triggers, 44 motion paths, 1,159 `animEffect`, 560 `animScale`, 844 `animRot`, 148 transitions, 6.7 MB M4A | **A (CC0)** |
| 5 | **Ultimate Warriors** | [repo](https://github.com/elJulioDev/Ultimate-Warriors) · [`Game.ppsm`](https://raw.githubusercontent.com/elJulioDev/Ultimate-Warriors/master/Game.ppsm) | 18.9 MB `.ppsm`, 23 slides (5 hidden) | 22.6 MB `vbaProject.bin`, 102 ActiveX parts, 13 embedded fonts, 179 media parts (26 WMF, 11 SVG), 169 hyperlinks | A (MIT) — fan assets need IP review |
| 6 | **the_captcha_game.pptx** | [repo](https://github.com/mrdexterssj/the-captcha-game.pptx) · [`.pptx`](https://raw.githubusercontent.com/mrdexterssj/the-captcha-game.pptx/main/the_captcha_game.pptx) | 39.6 MB, 12 slides | 130 triggers, 18 motion paths, 264 animations, **3 `ppt/ink/` parts**, 34.5 MB WAV, 3 sections | A (MIT) — music/logo review |
| 7 | **VAYBC** | [repo](https://github.com/i12know/vaybc) · [`.pptm`](https://raw.githubusercontent.com/i12know/vaybc/main/PowerPoint_Files/VAY_Bible_Challenge_Official3teams.pptm) | 2.35 MB, 133 slides | VBA, 60 zoom tags, 62 video tags, 124 audio tags, 293 hyperlinks, embedded font | B / AGPL-3.0 (check audio) |
| 8 | **Underpoint** | [item](https://archive.org/details/underpoint) · [`.ppsx`](https://archive.org/download/underpoint/underpoint.ppsx) | 124 MB, **317 slides** | 1,173 media parts (762 PNG, 195 GIF, 125 WAV…), ~148 MB uncompressed | B (Undertale fan content) |
| 9 | **Windows Really PowerPoint Edition** | [item](https://archive.org/details/windows-really-powerpoint-edition) · [`.ppsx`](https://archive.org/download/windows-really-powerpoint-edition/Windows%20Really%20Powerpoint%20Edition.ppsx) | 103 MB, 114 slides | Large media: 44.5 MB WAV, 26 MB MP4, 106 MB compressed; part inventory only | **A (CC0)** |
| 10 | **Puzzle Chaos** | [item](https://archive.org/details/puzzle-chaos) · [RAR](https://archive.org/download/puzzle-chaos/puzzlegame.rar) | 101 MB RAR; beta 43 slides; announcement 8 slides | **10 OLE embeddings**, 24 WAV, 101 hyperlinks, 137 slide-jumps; 26.5 MB WAV | **A (CC0)** |
| 11 | **Family Feud Game** | [repo](https://github.com/kushmirc/FamilyFeudGame) · [`.pptx`](https://raw.githubusercontent.com/kushmirc/FamilyFeudGame/main/Family%20Fued%20Game_populated.pptx) | 2.52 MB, 40 slides, no VBA | **670 trigger conditions**, 303 `animEffect`, 344 audio tags, 39 showjump actions | B (no license) |
| 12 | **Windows 8** (PowerPoint Heaven) | [ZIP](http://pptheaven.mvps.org/ppt/Windows8.zip) | 3.54 MB `.ppsm`, 118 slides | VBA, 73 ActiveX parts, 1,398 hyperlinks, 131 transitions, 42 WMF | B |
| 13 | **Barney Error 2** | [item](https://archive.org/details/barney-error-2-standard-v-1.0.2-official-game) · [`.ppsx`](https://archive.org/download/barney-error-2-standard-v-1.0.2-official-game/Barney%20Error%202%20Standard%20V1.0.2%20%28Official%20Game%29.ppsx) | 252 MB `.ppsx`, 179 slides | Only lead with a **`.glb`** media part; 113 MP3, 61 PNG, 50 GIF | B |
| 14 | **Escape Room Fátima** | [repo](https://github.com/fatimajdmp-hub/Juego-Escape-Room-PowerPoint) · [`.pptx`](https://raw.githubusercontent.com/fatimajdmp-hub/Juego-Escape-Room-PowerPoint/main/ESCAPE%20ROOM%2C%20F%C3%81TIMA%20V%C3%81ZQUEZ.pptx) | 17.6 MB, 25 slides | 248 triggers, 123 media parts (62 PNG, 40 SVG, 19 WAV, 1 EMF), 142 audio tags | B |
| 15 | **Showeet SmartArt Complete Collection 2020** | [page](https://www.showeet.com/16/01/2020/charts-and-diagrams/powerpoint-smartart-graphics-complete-collection-2020/) · [ZIP](https://showeet.s3.amazonaws.com/SmartArt-Complete-Collection-2020.zip) | 2.45 MB `.pptx`, 164 slides | **159 SmartArt diagrams / 795 `ppt/diagrams/` parts** | B (attribution + TOU) |
| 16 | **teaelle PowerPoint-Game** | [repo](https://github.com/teaelle/PowerPoint-Game) · [`.pptm`](https://raw.githubusercontent.com/teaelle/PowerPoint-Game/master/Presentation1.1.pptm) | 58.4 MB, 102 slides | VBA, **699 ActiveX parts**, 244 media parts, 321 hyperlinks, 193 transitions | B (art from web) |
| 17 | **kafowler3 Jeopardy with Macros** | [repo](https://github.com/kafowler3/JeopardyPowerPointWithMacros) · [`.pptm`](https://raw.githubusercontent.com/kafowler3/JeopardyPowerPointWithMacros/main/JeopardyTemplate.pptm) | 4.83 MB, 130 slides (**120 hidden**) | VBA, 32 sections, 72 transitions (1 morph), CSV-driven clues | B |
| 18 | **ppt-master-examples** | [repo](https://github.com/hugohe3/ppt-master-examples) · [Pritzker](https://raw.githubusercontent.com/hugohe3/ppt-master-examples/main/benchmarks/ppt169_pritzker_2026_claude_sonnet55/exports/ppt169_pritzker_2026_claude_sonnet55.pptx) | 85 decks / 1,150 slides; Pritzker 20.4 MB, 21 slides | Charts + embedded workbooks, notes, narration audio, morph | A (MIT) — per-deck asset check |
| 19 | **Apache POI slideshow test-data** | [dir](https://github.com/apache/poi/tree/trunk/test-data/slideshow) | ~101 OOXML presentation files | `PPTWithAttachments.pptm`, `EmbeddedVideo.pptx`, `bar-chart.pptx`, `SmartArt.pptx`, `HowWeRefactor.pptx` (38 animations), `Vertiefungsvortrag_elektronik.pptx` | A (Apache-2.0) |
| 20 | **LibreOffice `sd/qa/unit/data/pptx`** | [dir](https://github.com/LibreOffice/core/tree/master/sd/qa/unit/data/pptx) | 448 OOXML presentation files, mostly tiny | `trigger.pptx`, `animation-sound-embedded.pptx`, `MorphTransition.pptx`, `tdf140865Wordart3D.pptx`, `tdf168755_anim_on_SmartArt.pptx`, `ole.pptx`, `activex_checkbox.pptx` | B/MPL-2.0 (provenance review) |

**Itch.io / template leads (mostly B):** Afterlife (68 MB `.pptm`, code GPLv3/assets ARR),
THIEF, The Night Shift, Clarie's Song, Pigeon Post, Run-N-Hide, Undertale PPT, Plumy
Adventure, PowerPoint Game Maker, Bible Memory Verse Mario. PowerPoint Heaven extras:
Jigsaw, Dragon Ball Z Game, AutoShapeDesignTheory, Hope. Internet Archive extras:
"Aesthetic PowerPoint template with menu" (`Random Powerpoint Stuff.pptx`: 58 slides,
840 triggers, 26.6 MB; `Advanced Scoreboard.pptx`: 1.8 MB slide XML), Kiro Ramy Games
Archive, SUPER GRAND DAD BROS. GitHub extras: `leaton79/Jeopardy-PowerPoint-Game`
(GPL-3.0, 62 slides), `mailias/powerpoint_quiz` (Apache-2.0), `MarMat009/Games-in-Office365`
(no license). Legacy UNCW teacher templates are `.ppt` (not OOXML).

**Gaps:** no clean openly licensed Mario/Kart-style OOXML game found; no clean true
3D-model `.pptx`; ink is rare (`the_captcha_game` only); no 500+ slide single deck
(largest verified: Underpoint 317).

---

## 2. Excel games & workbook esoterica

Best sources for **formulas, dynamic arrays, XLM macros, chartsheets, pivots,
Power Query/Pivot, ActiveX/VBA, `.xlsb`, ODS↔XLSX, huge sheet XML**.

| # | Candidate | Link | Inspected shape | Why hard | Tier |
|---|---|---|---|---|---|
| 1 | **C Bel — `Doom.xlsx`** (formula-only ray-caster) | [download](http://public.cbel.free.fr/?file=Doom.xlsx) · [write-up](https://www.gamedeveloper.com/design/3d-engine-entirely-made-of-ms-excel-formulae-enjoy-this-doom-xls-file-) | 588 KB, 9 sheets, 40,227 cells, 12,638 formulas (2,985 shared), 36 names | Full 3D engine in formulas only; shared formulas, CF, validations | B |
| 2 | **`sleetdrop/vibexcel`** — Sudoku + Hanoi | [repo](https://github.com/sleetdrop/vibexcel) · [Sudoku](https://raw.githubusercontent.com/sleetdrop/vibexcel/main/Sudoku/sudoku.xlsx) · [Hanoi](https://raw.githubusercontent.com/sleetdrop/vibexcel/main/Hanoi/hanoi.xlsx) | Sudoku 233 KB, **13 sheets**, 15,899 cells, 5,504 formulas, **4,314 array-formula cells**, 78 names | `LET`/`LAMBDA`/`SCAN`/`REDUCE`, dynamic-array spilling, merged ranges, validations, comments | **A (MIT)** |
| 3 | **`solareon/aoc-excel-2021`** | [repo](https://github.com/solareon/aoc-excel-2021) · [day5](https://raw.githubusercontent.com/solareon/aoc-excel-2021/main/day5.xlsx) · [day11](https://raw.githubusercontent.com/solareon/aoc-excel-2021/main/day11.xlsx) | day5 ~21.6 MB, 6 sheets, **2.68M cells / 2.0M formulas / 200.75 MB sheet XML**; day11 1.19M cells, 787k array-formula cells | Extreme cell/formula density, hundreds of MB inflated XML | B (no license) |
| 4 | **CMBI Australian Census Power Query/Pivot** | [page + terms](https://cmbi.com.au/S033_PowerPivot_Sample_Workbook_Census_Data.html) · [full](https://cmbi.com.au/CMBI_Census_Model/CMBI_ABS_Australian_Census_Power_BI_Sample_V1.0.xlsx) · [SHELL 5 MB](https://cmbi.com.au/CMBI_Census_Model/CMBI_ABS_Australian_Census_Power_BI_Sample_V1.0%20SHELL.xlsx) | 123.4 MB full, 3 sheets, 157 parts, `xl/model/`, pivot caches/tables, connections, customXml | Real Power Query M + Power Pivot (40M+ data points), slicers, timelines, DAX | B (custom permission — credit ABS/CMBI, keep About sheet) |
| 5 | **Apache POI `test-data/spreadsheet`** | [dir](https://github.com/apache/poi/tree/trunk/test-data/spreadsheet) | 354 xlsx + 14 xlsm + 11 xlsb + legacy | XLM macro sheets (`xlmmacro.xlsm`), chartsheets, pivots, connections, XML maps, ActiveX, XML bombs, malformed zips | A (Apache-2.0; exclude fuzz/CVE from positive tests) |
| 6 | **LibreOffice `sc/qa/unit/data`** | [xlsx](https://github.com/LibreOffice/core/tree/master/sc/qa/unit/data/xlsx) · [ods](https://github.com/LibreOffice/core/tree/master/sc/qa/unit/data/ods) | ~367 xlsx/xlsm + ODS tree; `column-style-autofilter.xlsx` 24 sheets, 62k cells | Real forum workbooks, pivots, arrays, locale/number formats, ODS comparisons | B/MPL-2.0 |
| 7 | **`hmalinski/doom-in-excel`** | [repo](https://github.com/hmalinski/doom-in-excel) · [`DOOM.xlsm`](https://github.com/hmalinski/doom-in-excel/releases/latest/download/DOOM.xlsm) | 3.8 MB, 2 sheets, 68 cells, 14 parts, `vbaProject.bin` | 6.9 MB VBA source, embeds DLL + IWAD, extracts/loads DLL at runtime | Q (GPL-2.0; AV-hostile) |
| 8 | **`Arena.Xlsm`** (Excel RPG) | [download](https://carywalkin.ca/download-arena-xlsm/) · [v1.3](https://carywalkin.ca/wp-content/uploads/2013/05/version-1-3-arena.xlsm) | 1.3 MB, 14 sheets, 5,087 cells, 141 XF styles, 142 parts | VBA + **ActiveX**, drawings, VML, media | B |
| 9 | **s0lly `[CELL]IVIZATION`** (`.xlsb`) | [itch](https://s0lly.itch.io/cellivization) | 8.3 MB `.xlsb` | Large binary BIFF12 game workbook + VBA | B |
| 10 | **`InvisibleRain/Tetris-in-Excel`** | [repo](https://github.com/InvisibleRain/Tetris-in-Excel) · [xlsm](https://raw.githubusercontent.com/InvisibleRain/Tetris-in-Excel/master/Tetris.xlsm) · [ods](https://raw.githubusercontent.com/InvisibleRain/Tetris-in-Excel/master/Tetris.ods) | 58 KB `.xlsm` + 22 KB `.ods` | Same game in OOXML (VBA/ActiveX) and ODF (Basic/VBA) | **A (MIT)** |
| 11 | **ClosedXML test resources** | [dir](https://github.com/ClosedXML/ClosedXML/tree/develop/ClosedXML.Tests/Resource) | 385 xlsx/xlsm, 8.4 MB | ActiveX, pivots, malformed rels, dialog sheets, custom themes | A (MIT; exclude `TryToLoad/LO` + CVE files) |
| 12 | **ProFormaPlan SBA model** | [repo](https://github.com/proformaplan/sba-5yr-financial-model-excel) | 36 KB, 7 sheets, 2,916 cells, 1,938 formulas | Dense linked underwriting model, cross-sheet links, sensitivities | **A (MIT)** |
| 13 | **Costco 3-statement + DCF** | [repo](https://github.com/Cesium1377/financial-modeling) | 46 KB, 10 sheets, 805 formulas | Scenario switches, revolver logic, DCF/WACC, checks | **A (MIT)** |
| 14 | **`SUNJIANZHI/Excel-Game`** | [repo](https://github.com/SUNJIANZHI/Excel-Game) | 7 `.xlsm` games (2048, Tetris, Sudoku, Snake, Minesweeper…) | VBA + `ctrlProps` ActiveX + drawings, small footprint | **A (MIT)** |
| 15 | **`mcfarley1/minesweeper`** | [repo](https://github.com/mcfarley1/minesweeper) · [`Minesweeper.xlsm`](https://raw.githubusercontent.com/mcfarley1/minesweeper/main/Minesweeper.xlsm) | 50 KB, 1 sheet | Minimal VBA/ActiveX game | **A (MIT)** |
| 16 | **SheetJS `test_files.zip`** | [docs](https://docs.sheetjs.com/docs/miscellany/testing) · [ZIP](https://test-files.sheetjs.com/test_files.zip) | 341 MB archive | Formula/style/string/locale stress, `.xlsb`, `.ods` | C — mixed provenance; SheetJS `test_files` GitHub repo disabled |
| 17 | **grpistoia/SpreadsheetGames** | [repo](https://github.com/grpistoia/SpreadsheetGames) | Sudoku 486 KB, 4 sheets, 151k cells; ODS nonogram | Formula-only games, heavy merges | B (CC BY-NC-ND) |
| 18 | **FMWC / Excel esports cases** | [Connect 4](https://fmworldcup.com/product/battle-of-16-connect-4) · [Card Game](https://fmworldcup.com/product/fmwc-open-dec-4-2021-card-game) · [Origami](https://fmworldcup.com/product/origami-mewc-2025) | Case + answer workbooks | Competition-grade formula logic | B — personal-use only, **do not redistribute** |
| 19 | **Leif Haley Excel Games** | [page](https://www.leifhaley.com/more/excel-games) | Multiple `.xlsx/.xlsm` games | Hidden rows/cols, `;;;` number formats, CF grids, RAND/VLOOKUP, macros | B (all rights reserved) |
| 20 | **`zq99/snake-game-excel-vba`** | [repo](https://github.com/zq99/snake-game-excel-vba) · [`.xlsb`](https://raw.githubusercontent.com/zq99/snake-game-excel-vba/master/SnakeGameDemo.xlsb) | 60 KB `.xlsb` | Small `.xlsb` + VBA fixture | **A (MIT)** |

**Gaps:** no publicly redistributable 1,000+ sheet or full 1,048,576-row `.xlsx` found;
closest are AOC day5 (2.68M cells) and CMBI (123 MB).

---

## 3. Word & mixed OOXML oddities

Best sources for **field codes, mail merge, Strict OOXML, `mc:AlternateContent`,
tracked changes, equations/OMML, embedded OLE, encryption/protection, VBA/DLL payloads**.

| # | Candidate | Link | Inspected shape | Why hard | Tier |
|---|---|---|---|---|---|
| 1 | **WordGPT** (`elon_gpt_merge.docx`) | [repo](https://github.com/AngadBasandrai/wordgpt) · [write-up](https://angadbasandrai.github.io/blogs/gpt-in-word.html) | 1.2 MB, 7 parts, **13.2 MB `document.xml`**, **22,156 fields** | GPT-like model executed by Word field codes: ASK, bookmarks, 10-deep IF trees, mail-merge clock | B (no license) |
| 2 | **DooM-docm** | [repo](https://github.com/wojciech-graj/doom-docm) · [release](https://github.com/wojciech-graj/doom-docm/releases/tag/0.2.0) | 6.9 MB `.docm`, 14 parts, **12.7 MB `vbaProject.bin`** | VBA extracts base64 DLL + WAD and runs DOOM; macro/image replacement | Q (GPL-2.0; hostile DLL) |
| 3 | **Open XML SDK test assets** | [dir](https://github.com/dotnet/Open-XML-SDK/tree/main/test/DocumentFormat.OpenXml.Tests.Assets/assets) | 835 OOXML packages, 46.5 MB; `Complex01.docx` (49 parts) vs `Strict01.docx` (50 parts) | Transitional/ISO Strict pair + charts, SmartArt, embedded xlsx, comments, footnotes | **A (MIT)** |
| 4 | **docx4j test resources** | [root](https://github.com/plutext/docx4j/tree/VERSION_17_3_10) · [`strict/`](https://github.com/plutext/docx4j/tree/VERSION_17_3_10/docx4j-core-tests/src/test/resources/strict) · [`mc-fun/`](https://github.com/plutext/docx4j/tree/VERSION_17_3_10/docx4j-core-tests/src/test/resources/mc-fun) | 2,631 Office files, 45.5 MB; 33 `mc-fun`, 118 `mc-root`, 26 `mc-ignorable`, 29 EMF/WMF, 5 OLE | Nested AlternateContent, strict SmartArt/OLE/math, tracked changes in equations, 672 chart render fixtures | **A (Apache-2.0)** |
| 5 | **RUB-NDS Office-Security** | [repo](https://github.com/RUB-NDS/Office-Security) · [`deflate-bomb.docx`](https://github.com/RUB-NDS/Office-Security/blob/master/01-denial-of-service/deflate-bomb.docx) | 10.4 MB → **4.29 GB** expanded | ZIP bomb + external relationships, code-exec, XForms PoCs | Q (no license; sandbox) |
| 6 | **RUB-NDS OOXML_Signature_Security** | [repo](https://github.com/RUB-NDS/OOXML_Signature_Security) | Signed-document forgery PoCs | Partial signatures, relationship transforms, font injection | Q |
| 7 | **Apache POI `test-data/document`** | [dir](https://github.com/apache/poi/tree/trunk/test-data/document) | 318 files, 32 MB | `chartex.docx`, `deep-table-cell.docx`, password-protected OLE, `ExternalEntityInText.docx`, `documentProtection_*`, `rtl.docx`, `WordWithAttachments.docx`, fuzz cases | A (Apache-2.0; trim third-party names) |
| 8 | **LibreOffice Writer OOXML QA** | [export](https://github.com/LibreOffice/core/tree/master/sw/qa/extras/ooxmlexport/data) · [import](https://github.com/LibreOffice/core/tree/master/sw/qa/extras/ooxmlimport/data) · [layout](https://github.com/LibreOffice/core/tree/master/sw/qa/extras/layout/data) | 1,681 + 165 + 474 files | `nestedAlternateContent.docx`, `smartart.docx`, `activex_textbox.docx`, `math-malformed_xml.docx`, `strict-lockedcanvas.docx` | B/MPL-2.0 |
| 9 | **StrongWind `office-password-toolkit`** | [repo](https://github.com/StrongWind1/office-password-toolkit) · [manifest](https://github.com/StrongWind1/office-password-toolkit/blob/main/tests/corpus/MANIFEST.md) | 4,561 files, documented passwords; 1,057 DOCX | Authentic encrypted/protected OOXML + OLE/ODF matrix | **A (Apache-2.0)** |
| 10 | **`neurotic_docx_bench`** | [repo](https://github.com/jandira-tech/neurotic_docx_bench) | 17,346 files / 2.81 GB; Word PDFs, redlines, accept/reject | Real Word docs + tracked-changes ground truth, 343-page docs | C — ODC-BY metadata; docs keep own rights |
| 11 | **SuperDoc `docx-corpus`** | [repo](https://github.com/superdoc-dev/docx-corpus) · [site](https://docxcorp.us/) | 3.37M collected, 740k labelled, 63.6 MB metadata | Real-world sampling frame (75 languages) | C — metadata ODC-BY; fetch individually |
| 12 | **LibreOffice OSS-Fuzz seeds** | [index](https://dev-www.libreoffice.org/corpus/) | `docxfuzzer_seed_corpus.zip` 2.7 MB; `ww8fuzzer` 23 MB | Malformed/truncated DOCX & legacy Word seeds | Q |
| 13 | **Master/SubDoc sample pair** (unioffice #277) | [issue](https://github.com/unidoc/unioffice/issues/277) | `Master.docx` 5 KB + `SubDoc.docx` 5 KB | External `subDocument` relationship (`TargetMode="External"`) | B |
| 14 | **RawData/TestFiles** | [repo](https://github.com/RawData/TestFiles) | e.g. `Docx_with_encryptedppt_made_on_O2021.docx`, `docm_with_doc.docm` | Cross-format OLE embeddings, obfuscated VBA | Q/B (no license) |
| 15 | **Apache Tika test-documents** | [dir](https://github.com/apache/tika/tree/main/tika-parsers/tika-parsers-standard/tika-parsers-standard-modules/tika-parser-microsoft-module/src/test/resources/test-documents) | 238 Office files, 38 MB | `testRecordSizeExceeded.xlsx` 12 MB, `test_embedded_zip.pptx`, `testPPT_macros.ppt` | A (Apache-2.0) |
| 16 | **ClosedXML `TryToLoad/`** | [Resource](https://github.com/ClosedXML/ClosedXML/tree/develop/ClosedXML.Tests/Resource) | 152 try-to-load files | Intentional malformed/mismatched rels, invalid colors, 1904 dates | A (MIT; skip LO/CVE subdir) |

**Famous non-downloadable leads:** The Better Edit's 1,110-page contract (28,758 revisions,
881 comments — took 11m37s to open in Word) → target for synthetic ~30k-revision fixtures.
Wordcraft private census (183 files, 1,894 fields, 210 FILLIN, 140 content-control files)
→ synthetic feature targets. Game of Life / Bad Apple / Quill by Angad Basandrai (repo
404, only [article](https://angadbasandrai.github.io/blogs/word-turing-complete.html)
remains). Wordle in Word uses add-ins, not OOXML content.

---

## 4. Public test corpora inventory (licensing-oriented)

| Source | Snapshot / URL | Scale | License / risk | Recommended role |
|---|---|---|---|---|
| **Open XML SDK test assets** | [dir](https://github.com/dotnet/Open-XML-SDK/tree/main/test/DocumentFormat.OpenXml.Tests.Assets/assets) | 835 OOXML packages, 46.5 MB (419 docx, 181 pptx, 107 xlsx; 155 ISO Strict) | MIT — cleanest | Vendor curated subset; fetch full pinned |
| **Apache POI `test-data`** | [dir](https://github.com/apache/poi/tree/trunk/test-data) | 6,027 files; 697 modern OOXML / 58 MB (+745 legacy) | Apache-2.0; some bug attachments | Vendor curated subset |
| **docx4j resources** | [root](https://github.com/plutext/docx4j/tree/VERSION_17_3_10) | 2,631 Office files, 45.5 MB | Apache-2.0 | Vendor curated subset |
| **LibreOffice core QA** | [pptx](https://github.com/LibreOffice/core/tree/master/sd/qa/unit/data/pptx) · [xlsx](https://github.com/LibreOffice/core/tree/master/sc/qa/unit/data/xlsx) · [docx](https://github.com/LibreOffice/core/tree/master/sw/qa/extras/ooxmlexport/data) | 448 PPTX + ~367 XLSX + 1,681 DOCX + others | MPL-2.0 default + GPL/LGPL components; mixed bug provenance; CVE samples | Fetch pinned, filter CVE; quarantine |
| **python-pptx** | [dir](https://github.com/scanny/python-pptx/tree/master/features/steps/test_files) | 70 OOXML, 8.3 MB (67 pptx) | MIT | Vendor all |
| **python-docx** | [dir](https://github.com/python-openxml/python-docx/tree/master/features/steps/test_files) | 46 docx, 1.1 MB | MIT | Vendor all |
| **ClosedXML resources** | [dir](https://github.com/ClosedXML/ClosedXML/tree/develop/ClosedXML.Tests/Resource) | 385 xlsx/xlsm, 8.4 MB | MIT; `TryToLoad/LO` copies + CVE file | Vendor `Examples`/`Other` + safe `TryToLoad` |
| **Apache Tika test-documents** | [dir](https://github.com/apache/tika/tree/main/tika-parsers/tika-parsers-standard/tika-parsers-standard-modules/tika-parser-microsoft-module/src/test/resources/test-documents) | 238 Office files, 38 MB | Apache-2.0 | Vendor selected embedded/recursive |
| **mammoth.js** | [dir](https://github.com/mwilliamson/mammoth.js/tree/master/test/test-data) | 17 docx, 0.2 MB | BSD-2-Clause | Vendor all |
| **docxjs** | [dir](https://github.com/VolodymyrBaydalka/docxjs/tree/master/tests/render-test) | 15 docx, 0.1 MB | Apache-2.0 | Vendor all |
| **ExcelJS integration** | [dir](https://github.com/exceljs/exceljs/tree/master/spec/integration/data) | 37 xlsx, 14.7 MB (`huge.xlsx` 14 MB) | MIT | Vendor small; fetch `huge.xlsx` pinned |
| **GovDocs1 `by_type`** | [landing](https://digitalcorpora.org/corpora/file-corpora/files) | `pptx.zip` 509 MiB/215 files; `docx.zip` 27.7 MiB/163; `xlsx.zip` 5.4 MiB/37 | No formal license; malware not removed | Fetch-only, sandbox/quarantine |
| **OSS-Fuzz public corpora** | `storage.googleapis.com/{project}-backup.clusterfuzz-external.appspot.com/corpus/libFuzzer/{project}_{target}/public.zip` | 5k–29k inputs per target, 9–69 MB zips | No clear per-file license | Q only |
| **LibreOffice OSS-Fuzz seeds** | [index](https://dev-www.libreoffice.org/corpus/) | DOCX 2.7 MB; WW8 23 MB; RTF 17 MB | Mixed/unclear | Q only |
| **SheetJS `test_files.zip`** | [ZIP](https://test-files.sheetjs.com/test_files.zip) | 341 MB; formulas/styles/strings/XLSB/ODS | Mixed provenance; GitHub repo disabled | Research/fetch only |
| **ONLYOFFICE / EPPlus / Collabora** | — | ONLYOFFICE AGPL-3.0; EPPlus PolyForm Noncommercial; Collabora no corpus | Not compatible | Exclude |

**Hard-file shortlist (from PBS/SDK/POI/docx4j/LO):**
- Strict: SDK `Strict01.docx`, `O14ISOStrict/` (71 PPT, 55 Word, 8 Excel), `3dtestdot.pptx`; POI `sample.strict.xlsx`, `SimpleStrict.xlsx`; docx4j `strict-ole-object.docx`, `strict.pptx`; LO `tdf96389_deftabstopISO29500.potx`.
- PowerPoint features: LO `MorphTransition.pptx`, `tdf140865Wordart3D.pptx`, `tdf168755_anim_on_SmartArt.pptx`, `tdf148478_transitionMusic.pptx`, `trigger.pptx`, `video-loop-mute.pptx`; POI `chart-picture-bg.pptx`, `ArtisticEffectSample.pptx`, `customGeo.pptx`, `smartart-simple.pptx`, `EmbeddedVideo.pptx`, `EmbeddedAudio.pptx`, `PPTWithAttachments.pptm`; SDK `Photo Album3.pptx`, `SmartArt_OrgChart1_3D+Animation....pptx`, `Table_Large.pptx`.
- Charts/diagrams/OLE: docx4j `waterfall.pptx`, chart-render suite (672 files), `smartart/basic-block-list--hier5.pptx`, `OLE/create new pdf.docx`, `cr022-slicers-timelines.xlsx`; POI `chartex.docx`; SDK `3D Pie-O12-PPT-Charts.pptx`, `3D Bar-O12-XL-Charts.xlsx`.
- Size/stress: ExcelJS `huge.xlsx` 14 MB; Tika `testRecordSizeExceeded.xlsx` 12 MB, `test_embedded_zip.pptx`; POI `Bug61268.doc` 6.1 MB, `customGeo.ppt` 3.2 MB, `deep-data.xlsx`, `57893-many-merges.xlsx`, `BigSSTRecord*`; LO `too-many-cols-rows.xlsx`, `pivottable_long_text.xlsx`.
- Malformed/security (quarantine, never vendor): POI `duplicate-filename.xlsx`, `xxe_in_schema.xlsx`, `ExternalEntityInText.docx`, `openxml4j/*HasEntities.ooxml`, `OPCCompliance_*FAIL*`, `badzip.ppt`, `clusterfuzz*`; LO `CVE-2014-4114.ppsx`, `CVE-2014-6352-1.ppsx`, `CVE-2017-0199-1.xlsx`, `tdf165348_broken_package.docx`; SDK `Invalid_Word15Comments.docx`, `Robustness/OFCAT/*.xlsx`.

**Coverage gaps to generate synthetically (no clean public fixture found):** Zip64 EOCD,
duplicate ZIP names + mixed `/`/`\` separators, path traversal, data descriptors, CRC
mismatch, truncated central directory, nested/recursive zips, XML DTD/entity expansion,
billion laughs, huge text nodes, missing/duplicate `[Content_Types].xml`, broken/external
relationship graphs, percent-encoded targets, orphan parts, content-type mismatches,
Strict relationship-type variants, malformed VBA projects. `.ppsx` public coverage is
thin; `.potx` is healthy.

---

## Recommended next steps for the benchmark corpus

1. **Vendor tier-A starter set (~25–35 MB):** Open XML SDK Strict + performance/3D assets,
   curated POI subsets (not fuzz/CVE), docx4j chart/SmartArt/strict subset, python-pptx +
   python-docx (all), ClosedXML `Examples`/`Other`, mammoth/docxjs, MIT Excel models
   (ProFormaPlan, Costco), `vibexcel`, MIT game workbooks (`Tetris-in-Excel`, `SUNJIANZHI`,
   `Minesweeper`), CC0 decks (`Mouse Swift`, `Puzzle Chaos`, `Windows Really PowerPoint
   Edition`), `ppt-master-examples` selected decks, StrongWind protection matrix.
2. **Fetch-pinned tier-B suites:** CMBI SHELL census model (attribution), AOC stress
   workbooks, `Doom.xlsx`, `the_captcha_game` / `Ultimate Warriors` (after asset review),
   `Underpoint`/PowerPoint Game Jam (research), LibreOffice QA filtered (post-review).
3. **Quarantine tier-Q:** OSS-Fuzz corpora, RUB-NDS bombs/signature PoCs, DOOM macro
   workbooks, GovDocs1 (malware not stripped), CVE samples.
4. **Synthetic generator:** fill the ZIP/XML/OPC security and edge-case gaps above.
5. **Keep provenance:** every vendored/fetched file in the manifest with source URL, commit,
   SHA-256, license, attribution notes, and a feature tag list.
