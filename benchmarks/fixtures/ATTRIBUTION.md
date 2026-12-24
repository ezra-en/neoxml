# Starter corpus attribution

All fixtures under `vendored/` were fetched from public repositories on 2026-12-24 and
are redistributed unmodified under the upstream licenses below. License/NOTICE copies
for each source are in `licenses/`. Exact URLs, byte sizes and SHA-256 hashes are in
`sources.json` / `manifest.json`.

| Source | License | License file(s) | Files included |
|---|---|---|---|
| [dotnet/Open-XML-SDK](https://github.com/dotnet/Open-XML-SDK) test assets | MIT | `licenses/openxml-sdk/LICENSE`, `NOTICE` | 11 `.docx`/`.pptx`/`.potx` files (Strict, 3D, charts, SmartArt, ink, animation, performance) |
| [apache/poi](https://github.com/apache/poi) `test-data` | Apache-2.0 | `licenses/poi/LICENSE`, `NOTICE` | 9 slideshow/document files (attachments, video, charts, SmartArt, custom geometry, animation-heavy deck) |
| [plutext/docx4j](https://github.com/plutext/docx4j) `VERSION_17_3_10` test resources | Apache-2.0 (per repo README) | `licenses/docx4j/LICENSE-evidence-README.md` | 7 Strict/tracked-changes/chart/SmartArt files |
| [scanny/python-pptx](https://github.com/scanny/python-pptx) | MIT | `licenses/python-pptx/LICENSE` | 2 test files (charts, embedded xlsx) |
| [python-openxml/python-docx](https://github.com/python-openxml/python-docx) | MIT | `licenses/python-docx/LICENSE` | 2 test files (hyperlinks, header/footer) |
| [ClosedXML/ClosedXML](https://github.com/ClosedXML/ClosedXML) | MIT | `licenses/closedxml/LICENSE` | 3 `TryToLoad` files (`AllShapes.xlsx`, `FileWithButton.xlsm`, `LoadPivotTables.xlsx`) |
| [proformaplan/sba-5yr-financial-model-excel](https://github.com/proformaplan/sba-5yr-financial-model-excel) | MIT | `licenses/mit-excel/LICENSE-proformaplan` | `sba-model.xlsx` |
| [Cesium1377/financial-modeling](https://github.com/Cesium1377/financial-modeling) | MIT | `licenses/mit-excel/LICENSE-costco` | `costco-three-statement.xlsx` |
| [sleetdrop/vibexcel](https://github.com/sleetdrop/vibexcel) | MIT | `licenses/mit-excel/LICENSE-vibexcel` | `vibexcel-sudoku.xlsx`, `vibexcel-hanoi.xlsx` |
| [InvisibleRain/Tetris-in-Excel](https://github.com/InvisibleRain/Tetris-in-Excel) | MIT | `licenses/mit-excel/LICENSE-tetris` | `tetris-in-excel.xlsm`, `tetris-in-excel.ods` |
| [mcfarley1/minesweeper](https://github.com/mcfarley1/minesweeper) | MIT | `licenses/mit-excel/LICENSE-minesweeper` | `minesweeper.xlsm` |
| [SUNJIANZHI/Excel-Game](https://github.com/SUNJIANZHI/Excel-Game) | MIT | `licenses/mit-excel/LICENSE-sunjianzhi` | `sunjianzhi-2048.xlsm` |
| [zq99/snake-game-excel-vba](https://github.com/zq99/snake-game-excel-vba) | MIT | `licenses/mit-excel/LICENSE-snake` | `snake-game.xlsb` |
| [StrongWind1/office-password-toolkit](https://github.com/StrongWind1/office-password-toolkit) | Apache-2.0 | `licenses/strongwind/LICENSE` | 3 protected `.docx` samples + 2 encrypted containers (expected unsupported) |
| [PedroLuisBernardos/PowerPoint-Game](https://github.com/PedroLuisBernardos/PowerPoint-Game) (`Mouse Swift`) | CC0-1.0 | `licenses/cc0/LICENSE` | `mouse-swift.ppsx` |

## Notes

- Several upstream test suites contain files from third-party bug reports. The files
  chosen here are the standard permissively licensed regression fixtures from each repo;
  if a future review finds an individual file with unclear provenance, remove that file
  from `vendored/` and `sources.json`.
- `docx4j` has no root `LICENSE` file; its README states the project is Apache v2. A copy
  of that README is stored as license evidence and the manifest records
  `Apache-2.0`.
- Macro-enabled files (`.pptm`, `.xlsm`) are kept only as inert parser/lossless-round-trip
  fixtures. **Never execute macros** or open these fixtures in a desktop Office app
  without an isolated sandbox.
- The two files under `strongwind/encrypted*` are OLE/CFB containers rather than ZIP/OPC
  packages. They are included to verify the harness reports a clean "unsupported" error.
- The broader research catalog (fetch-only, GPL/AGPL, MPL, noncommercial, fuzz and
  security corpora) is in `../../docs/research/difficult-ooxml.md`; none of those files
  are vendored here.
