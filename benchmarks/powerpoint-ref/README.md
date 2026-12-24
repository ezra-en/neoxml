# PowerPoint COM reference capture (`benchmarks/powerpoint-ref/`)

Local/private fidelity QA tooling that drives **desktop Microsoft PowerPoint on Windows via COM** to capture reference artifacts for animation and transition calibration:

- **Static slide PNGs** via `Slide.Export(..., "PNG", width, height)` (`--static`, enabled by default).
- **Whole-deck reference video** via async `Presentation.CreateVideo(...)`, then PNG frames extracted with `ffmpeg` on a fixed-fps time grid (`--video`, enabled by default).
- **Exact-timestamp frames** via `--times` for reproducible spot comparisons.
- **Metadata** in `capture.json` (deck SHA-256, PowerPoint version, actual dimensions/duration/fps, frame lists, warnings).
- Optional dependency-free PNG pair metrics via `compare.ts`.

> **Local/private artifacts only.** PowerPoint and its rendered output are not redistributable, and PowerPoint is not available in public CI. Everything this tool generates is gitignored; commit only the scripts, this README and `.gitignore`. Commit small derived metrics or synthetic fixtures instead of captured videos/frames. Only run against decks you trust; the tool opens a staged read-only copy with macros disabled, but it still drives a real desktop PowerPoint.

## Files

| File | Purpose |
|---|---|
| `export.ts` | Bun CLI: argument parsing, temp staging, `capture.ps1` invocation, `ffprobe`/`ffmpeg` frame extraction, PNG validation, `capture.json`, output integration/cleanup. |
| `capture.ps1` | PowerPoint COM helper. Run by `export.ts` under **Windows PowerShell 5.1** in STA mode. Owns all COM/interop logic and cleanup. |
| `compare.ts` | Optional small PNG pair comparator (decodes 8-bit PNGs with `node:zlib`; no dependencies). |
| `.gitignore` | Ignores `out/`, `tmp/`, `static/`, `frames/`, `*.mp4`, `*.wmv`, `*.png`, `capture.json`, `*.log`. |

## Prerequisites

- **Windows** with **desktop Microsoft PowerPoint** installed and COM-registered. Verified on PowerPoint **16.0 (build 20326)**.
- **Windows PowerShell 5.1** (`powershell.exe`). `export.ts` invokes:
  `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Sta -File capture.ps1 ...`
  (`pwsh` 7 is not targeted.)
- **Bun** (verified 1.5.0). No npm dependencies or `bun install` required.
- **`ffmpeg` on PATH** (verified 4.2.3) — required whenever video mode runs.
- **`ffprobe` on PATH** (optional, preferred; verified 5.1.2). If absent, duration/fps/size are parsed from `ffmpeg -i`'s banner, where duration is rounded to 0.01 s.

## Commands

From the repository/worktree root:

```bash
# Both static PNGs and the reference video + extracted frames (default = --static and --video)
bun run benchmarks/powerpoint-ref/export.ts \
  --deck benchmarks/fixtures/vendored/openxml-sdk/animation.pptx \
  --out benchmarks/powerpoint-ref/out/animation \
  --width 960 --height 720 --fps 30 \
  --times 0,0.5,1,2.5

# Static PNGs only, selected slides
bun run benchmarks/powerpoint-ref/export.ts \
  --deck benchmarks/fixtures/vendored/openxml-sdk/animation.pptx \
  --out benchmarks/powerpoint-ref/out/animation-static \
  --static --slides 1,2 --width 960 --height 720

# Reference video only (whole deck)
bun run benchmarks/powerpoint-ref/export.ts \
  --deck packages/neoxml/test/fixtures/transitions.pptx \
  --out benchmarks/powerpoint-ref/out/transitions-video \
  --video --width 1280 --height 720

# Quick PNG pair comparison
bun run benchmarks/powerpoint-ref/compare.ts --a <a.png> --b <b.png> [--tolerance 16] [--json]
```

`--width`/`--height` defaults are `1280x720` (16:9). For a **4:3 deck** (e.g. 720x540 pt), pass `--width 960 --height 720` so static PNGs and the video share the same aspect and pixel size. See [Pitfalls](#powerpoint-com-notes-and-pitfalls).

### Options

| Option | Default | Meaning |
|---|---|---|
| `--deck <file>` | required | Source presentation (`.pptx`, `.pptm`, `.ppsx`, `.ppsm`, `.potx`, `.potm`, `.ppt`, `.pps`, `.pot`). Never modified; copied to temp staging first. |
| `--out <dir>` | required | Output directory. The tool owns `static/`, `frames/`, `reference.mp4`, `reference.wmv`, `capture.json` inside it and replaces them. |
| `--static` / `--video` | both | Select modes. If neither is passed, both run; if one is passed, only that mode runs. |
| `--width <px>` | `1280` | Static PNG width (16..10000). Also used only to warn when it does not match actual video width. |
| `--height <px>` | `720` | Static PNG height, and video `VertResolution` (vertical resolution). |
| `--fps <n>` | `30` | Frame-extraction time grid (`ffmpeg -vf fps=<n>`). 1..120. |
| `--slides <list>` | all | Static PNGs only: comma list and/or ranges, e.g. `1,2` or `1-3`. **Video always renders the whole deck.** |
| `--times <list>` | none | Extra video frames at exact timestamps in seconds, e.g. `0,0.5,1.25`. Requires video mode. Output `frames/t_<ms>ms.png`. |
| `--default-slide-duration <sec>` | `2` | `CreateVideo` fallback duration for slides without timings. Observed: 1 untimed slide with `2` produced a 2.047 s video. |
| `--quality <1-100>` | `85` | `CreateVideo` quality. |
| `--container <mp4\|wmv>` | `mp4` | Output container; try `wmv` if H.264/MP4 encoding is unavailable or fails on an older PowerPoint. Both are extracted with ffmpeg. |
| `--timeout <sec>` | `180` | Polling timeout for `CreateVideoStatus` reaching Done. `0` triggers an immediate timeout (used in testing). |
| `--keep-temp` | off | Keep the temp staging directory (printed at the end) for debugging; otherwise it is removed even on failure. |
| `--help` | | Usage text. |

Exit codes: `0` success, `1` runtime/capture failure, `2` usage error.

### Behavior on failure

- Everything PowerPoint and ffmpeg touch happens in a temporary staging directory (`%TEMP%/powerpoint-ref-*`); outputs are moved into `--out` only after capture succeeds.
- **Static failure** (or video-only failure): `--out` is left untouched, staging is removed, exit `1`.
- **Video failure after static success**: static PNGs are still integrated, old video/frames are removed, `capture.json` is written with `"video": null` and a non-empty `errors` array, exit `1`. Treat any non-zero exit as a failed capture.
- With `--keep-temp`, inspect the staging path printed in the log; delete it manually when done.

## Output layout

```text
<out>/
  capture.json              metadata (schema below)
  static/
    slide-001.png           one PNG per captured slide (3-digit zero padding)
    slide-002.png
  reference.mp4             whole-deck video (reference.wmv with --container wmv)
  frames/
    frame_00001.png         resampled at --fps; frame N ~= t=(N-1)/fps
    frame_00002.png
    t_000500ms.png          only with --times 0.5 (name = rounded milliseconds)
```

Each run **replaces** the tool-owned names above in `--out` (a static-only run removes a previous run's video/frames and writes `"video": null`, and vice versa). Do not share `--out` with unrelated files.

### `capture.json`

Abridged example from the `animation.pptx` verification run (frame list abbreviated; `capturedAt` is a runtime-generated ISO-8601 UTC timestamp and is not stored in committed files):

```json
{
  "schemaVersion": 1,
  "tool": "benchmarks/powerpoint-ref/export.ts",
  "toolVersion": "1.0.0",
  "capturedAt": "<ISO-8601 UTC timestamp>",
  "deck": {
    "path": "benchmarks/fixtures/vendored/openxml-sdk/animation.pptx",
    "sha256": "b81bda36d34258d78329187df6beb99d12bba5a3bd25e7a51506ede016a72191",
    "bytes": 100209
  },
  "options": {
    "modes": { "static": true, "video": true },
    "width": 960, "height": 720, "fps": 30,
    "slides": [1, 2],
    "timesSec": [0, 0.5, 1, 2.5],
    "defaultSlideDurationSec": 2, "quality": 85, "container": "mp4", "timeoutSec": 180
  },
  "powerpoint": { "version": "16.0", "build": "20326", "startedByTool": true, "preexisting": false },
  "slideCount": 2,
  "slideSize": { "widthPt": 720, "heightPt": 540 },
  "staticFrames": [
    { "slide": 1, "file": "static/slide-001.png", "width": 960, "height": 720, "bytes": 2316 },
    { "slide": 2, "file": "static/slide-002.png", "width": 960, "height": 720, "bytes": 415254 }
  ],
  "video": {
    "file": "reference.mp4",
    "container": "mp4",
    "codec": "h264",
    "width": 960,
    "height": 720,
    "fps": 30,
    "durationMs": 5115,
    "frameCount": 153,
    "frames": ["frames/frame_00001.png", "frames/frame_00002.png", "..."],
    "times": [
      { "timeMs": 0, "file": "frames/t_000000ms.png" },
      { "timeMs": 500, "file": "frames/t_000500ms.png" }
    ],
    "bytes": 730005,
    "native": { "fps": 30.3010556496807, "frameCount": 155, "durationMs": 5115, "width": 960, "height": 720 },
    "createVideo": {
      "status": 3, "elapsedMs": 1933, "vertResolution": 720, "fps": 30,
      "defaultSlideDurationSec": 2, "quality": 85, "useTimingsAndNarrations": true
    }
  },
  "warnings": [
    "--slides only filters static PNGs; PowerPoint CreateVideo always renders the whole deck.",
    "PowerPoint encoded the video at ~30.301 fps (155 native frames), not exactly 30 fps; frames/ were resampled onto a 30 fps grid with ffmpeg."
  ],
  "errors": []
}
```

Field notes:

- All file paths in `staticFrames`, `video.frames` and `video.times` are relative to `<out>` with `/` separators.
- `staticFrames[].width/height` are parsed from each PNG's IHDR and must equal the requested `--width`/`--height`; `bytes` is the actual file size.
- `video.fps` is the **requested extraction time grid**, not PowerPoint's native encode rate. `video.native.fps` / `video.native.frameCount` are measured by `ffprobe` (or the `ffmpeg` fallback) from the produced video; `frameCount` and `frames[]` are what was actually extracted at `fps`.
- `video.width/height` are the **actual** video dimensions from the probe, which may differ from `--width`/`--height` (see below).
- `video.createVideo.status` is the final `CreateVideoStatus` (`3` = Done); `errors` lists failures even when exit was non-zero.

## How the fidelity harness consumes references

- **Static parity**: compare `<out>/static/slide-NNN.png` to our renderer's output at the same pixel size. Use an aspect-matched `--width`/`--height`; `Slide.Export` stretches the slide to the exact pixel size requested.
- **Time grid**: video frames are extracted by `ffmpeg -vf fps=<fps>`, giving a uniform grid. `frames/frame_00001.png` is at `t ≈ 0`, frame `N` at `t ≈ (N-1)/fps` seconds. Render our fixed-step output at `t = (N-1)/fps` with the same `<fps>` and compare frame-by-frame.
- **Exact timestamps**: when a specific time matters more than grid alignment, use `--times t1,t2,...`; files are `frames/t_<ms>ms.png` and are listed in `video.times` with `timeMs`. Requested output seeking (`-ss` after `-i`) is frame-accurate for these short references. Times beyond the measured video duration fail the video stage.
- **Do not rely on native frame indices.** On the verification machine PowerPoint encoded ~30.30 fps when asked for 30 (and ~15.15 fps when asked for 15), with native counts such as 155 frames / 5.115 s. The extracted 30 fps grid had 153 frames (uniform grid rounding near EOF). Always align by time (`(N-1)/fps` or `--times`) and use `durationMs`/`frameCount` from `capture.json`.
- **Whole-deck video**: `--slides` only filters static PNGs. `CreateVideo` has no slide-range argument, so a video-only run (or video part of a default run) always includes every slide from the start. To calibrate a subset, extract the relevant time range using `--times` and the metadata in `capture.json`.
- **Timings**: `CreateVideo` is called with `UseTimingsAndNarrations=true`; deck animations/transitions/timings drive the video, and `--default-slide-duration` is the fallback for slides without timings. On the verification machine, `--default-slide-duration 2` produced 5.115 s for 2 animated slides (`animation.pptx`), 14.982 s for `transitions.pptx` (5 slides), and 2.047 s for the single untimed slide in `smartart.pptx`. Treat these as observed PowerPoint behavior for the installed version, not fixed constants.
- **Codec loss**: MP4 output is H.264 (yuv420p), so even an exact static frame differs slightly from a lossless PNG. For calibration, compare video frames to our rendered video-path frames (or accept the measured codec noise) rather than requiring pixel-identical matches to static PNGs.
- **`compare.ts` metrics**: decodes both PNGs to 8-bit RGBA and reports `meanAbsDiff`, `rmse`, `psnr`, `maxAbsDiff`, `changedPixels`, `changedRatio` (pixel changed if its max RGBA channel difference exceeds `--tolerance`, default 16). It exits `0` whenever the comparison ran, `1` on decode/IO/dimension mismatch, `2` on usage errors. For heavier comparisons, feed the same files to pixelmatch/SSIM in the harness.

## PowerPoint COM notes and pitfalls

- **Use Windows PowerShell 5.1 in STA.** `capture.ps1` checks the apartment state and fails clearly if it is not STA. COM calls must run on an STA thread; `export.ts` spawns `powershell.exe ... -Sta`.
- **Static export**: `Presentations.Open(path, ReadOnly=true, Untitled=false, WithWindow=false)` then `Slide.Export(outPath, "PNG", width, height)`. Windowless opening still works for `Slide.Export` and `Presentations.Add(false)`-style automation. `Slide.Export` honors exact pixel dimensions.
- **Video export**: `Presentation.CreateVideo(FileName, UseTimingsAndNarrations, DefaultSlideDuration, VertResolution, FramesPerSecond, Quality)` — all six arguments are passed positionally. `FileName` needs an absolute path and the container follows the extension (`.mp4` or `.wmv`); staging supplies absolute ASCII paths.
- **`CreateVideo` is asynchronous.** It returned in ~40–70 ms with `CreateVideoStatus=2`, while encoding took ~1.3–7 s. Status is **not monotonic**: observed `2 -> 1 -> 3`. `PpMediaTaskStatus`: `0` None, `1` Queued, `2` InProgress, `3` Done, `4` Failed. The helper treats only `3` as success, `4` as failure, times out after `--timeout` seconds, then waits until the output file exists, is non-empty and has a stable size for two checks (~0.5 s) because Done can precede the final file flush.
- **`VertResolution` is only vertical.** PowerPoint derives video width from the slide aspect ratio: a 720x540 pt (4:3) deck with `--height 720` produced **960x720**, while `--width 1280` was ignored for video. A 960x540 pt (16:9) deck produced 1280x720 at `--height 720`, and at `--height 480` produced 852x480 (not 853). Static PNGs, in contrast, are exactly `--width x --height` and are stretched if the aspect differs from the slide. The CLI emits warnings when static aspect differs from the slide aspect, or when the actual video width differs from `--width` (whenever `--width` matters: static mode or explicit `--width`).
- **PowerPoint's encode fps is approximate.** Requesting 30 fps yielded ~30.30 fps native (and 15 → ~15.15). That is why frames are resampled with `ffmpeg -vf fps=<n>` onto the requested grid and why `capture.json` records both `video.fps` (grid) and `video.native.fps`.
- **MP4 and WMV**: MP4 (H.264) worked on the verification machine and is the default. `--container wmv` also worked (`wmv3`, encoded slower, ffmpeg decodes it); use it as a fallback if MP4/H.264 encoding is unavailable or fails on an older PowerPoint. The video stage fails clearly if the codec/container is rejected.
- **Protect View, Mark-of-the-Web, file locks**: `export.ts` copies the deck into temp staging first and opens the copy read-only. This leaves the original untouched, prevents Office from opening the deck in Protected View due to a downloaded-file zone marker, and keeps non-ASCII/space-containing source paths out of PowerPoint's COM file arguments. Spaces and non-ASCII paths for both `--deck` and `--out` were verified.
- **Headless / service-account desktops**: PowerPoint automation still needs a desktop profile. Under service accounts (e.g. CI running as LocalSystem) PowerPoint may fail unless `C:\Windows\System32\config\systemprofile\Desktop` (and the 32-bit `SysWOW64` equivalent if applicable) exists. The verification here ran in an interactive user session; this failure mode is documented but was not reproduced.
- **Prompts, macros, links**: `capture.ps1` sets `DisplayAlerts=1` (ppAlertsNone) and `AutomationSecurity=3` (force-disable macros) before opening. Exotic decks with linked media, DRM, codecs, or missing fonts can still trigger PowerPoint errors or modal dialogs that automation cannot dismiss; the `CreateVideoStatus` timeout and outer Bun→PowerShell timeout bound waiting, but if an outer timeout fires and kills PowerShell before its `finally`, inspect Task Manager for a leftover tool-started `POWERPNT.EXE`.
- **Pre-existing PowerPoint instances**: before creating the COM object, `capture.ps1` snapshots `POWERPNT` process IDs. If new PID(s) appear after `New-Object -ComObject PowerPoint.Application`, the tool considers the instance its own: in `finally` it always closes its presentation, calls `Quit()`, waits up to ~5 s, and force-stops only those tool-created PIDs if still alive. If PowerPoint was already running and no new PID appeared, the tool closes only its own presentation, restores the previous `DisplayAlerts` and `AutomationSecurity` values, releases COM objects and leaves the user's instance running. COM objects are released with `ReleaseComObject` plus `GC.Collect()/WaitForPendingFinalizers()` in all paths.
- **Always clean up**: the presentation is closed and released in `finally` even on timeout or COM errors. Output integration happens only after capture, and temp staging is removed (with retries for transient Windows file locks) unless `--keep-temp`.
- **Version and font dependency**: references reflect the installed PowerPoint build and local fonts. `capture.json` records the PowerPoint version/build; re-capture after Office updates instead of mixing references across builds.
- **`--times` out of range**: timestamps are validated against the probed duration inside the video stage. If static already succeeded, that manifests as the partial-failure path (static kept, `video: null`, `errors` populated, exit `1`).
- **No timeouts for static slides**: the static stage has a fixed 300 s outer cap in `export.ts`; video has its own `--timeout` (default 180 s) plus a 90 s startup/teardown allowance before the outer cap.

## Verification

Verified in the `28-neoxml-pptx-ref` worktree on Windows with PowerPoint 16.0 (build 20326), Bun 1.5.0, ffmpeg 4.2.3, ffprobe 5.1.2, Windows PowerShell 5.1 (STA). All generated outputs below lived under the gitignored `benchmarks/powerpoint-ref/out/` or `%TEMP%` and were removed after verification; no PowerPoint processes remained.

1. **Main capture** — `benchmarks/fixtures/vendored/openxml-sdk/animation.pptx` (100,209 bytes; 2 slides; 720x540 pt = 4:3):
   ```bash
   bun run benchmarks/powerpoint-ref/export.ts \
     --deck benchmarks/fixtures/vendored/openxml-sdk/animation.pptx \
     --out benchmarks/powerpoint-ref/out/animation \
     --width 960 --height 720 --fps 30 --slides 1,2 --times 0,0.5,1,2.5
   ```
   - Exit `0`; PowerPoint `startedByTool=true`, `preexisting=false`; deck SHA-256 matched the manifest (`b81bda36…2191`).
   - Static: `slide-001.png` 960x720, 2,316 bytes; `slide-002.png` 960x720, 415,254 bytes (both IHDR-verified).
   - Video: `reference.mp4`, H.264, 960x720, 5.115 s, 730,005 bytes; 153 grid frames at 30 fps + 4 timestamp frames (`t_000000ms`, `t_000500ms`, `t_001000ms`, `t_002500ms`); ffprobe native ~30.301 fps / 155 frames.
   - Warnings: `--slides` does not filter the video; native fps resampled to 30 fps. Wall time ~26 s (two PowerPoint sessions).

2. **Mode and replacement behavior**
   - Default `--width 1280 --height 720` full run: exit `0`; static PNGs 1280x720 (3,802 and 548,168 bytes), video 960x720; warnings explained the static stretch and the video width derivation.
   - Following that with `--static --slides 2` into the same `--out`: exit `0`; only `static/slide-002.png` remained, `video: null`, and the old `reference.mp4`/`frames/` were removed.
   - Video-only on `packages/neoxml/test/fixtures/transitions.pptx` (5 slides, 960x540 pt = 16:9) with `--video --width 1280 --height 720 --fps 30 --times 0.25,0.75`: exit `0`; `staticFrames: []`, `slideCount: 5`; video 1280x720 H.264, 14.982 s, 449 grid frames at 30 fps + 2 timestamp frames; native ~30.302 fps / 454 frames.
   - Video-only on `benchmarks/fixtures/vendored/poi/smartart.pptx` (1 slide, untimed) with `--height 480 --fps 15 --default-slide-duration 2`: exit `0`; video 852x480, 2.047 s, 31 frames at 15 fps; native ~15.147 fps / 31 frames.

3. **Paths, keep-temp** — copied `animation.pptx` to `…\Temp\opencode\ppt ref ü 测试\动画 deck.pptx` and captured to `…\输出 out` with `--keep-temp`: exit `0`; same static and video results (2 PNGs, 5.115 s, 153 frames + 1 timestamp frame); staging path was printed and retained as expected, then deleted manually. Subsequent runs without `--keep-temp` left no staging directories.

4. **Timeout** — `--video --timeout 0` on `animation.pptx`: exit `1`; log showed `PowerPoint CreateVideo timed out after 0 s (last CreateVideoStatus=2)`; `--out` was not created; no `POWERPNT` process remained and staging was cleaned.

5. **Pre-existing PowerPoint** — a test helper created its own PowerPoint instance with a blank presentation and kept it alive while `export.ts --static --slides 1` ran: exit `0`; `capture.json` recorded `startedByTool: false`, `preexisting: true`; the helper's presentation stayed open (count 1) and its `DisplayAlerts`/`AutomationSecurity` values were restored; after the helper quit, no `POWERPNT` process remained.

6. **WMV fallback** — `--video --container wmv` on `animation.pptx` (960x720): exit `0`; `reference.wmv`, `wmv3`, 5.115 s, 521,955 bytes, 153 extracted frames at 30 fps; encoding took ~7 s versus ~2 s for MP4 on the same deck.

7. **No ffprobe** — ran the video-only `animation.pptx` capture with `PATH` lacking `ffprobe.exe`: exit `0`; metadata came from the `ffmpeg -i` fallback (960x720, h264, 5.120 s banner precision, ~30.300 fps, 153 frames + 1 timestamp frame).

8. **`compare.ts`** — on real captured PNGs:
   - identical static PNG vs itself: `identical: yes`, MAE `0`, PSNR `inf`, changed pixels `0`;
   - static `slide-001.png` vs video `frames/t_000000ms.png`: `960x720`, MAE `0.0652`, RMSE `2.5849`, PSNR `39.882 dB`, `changedPixels=748` (`0.108%` at tolerance 16) — illustrates H.264/antialiasing noise;
   - `frame_00001.png` vs `frame_00002.png`: MAE `0.0025`, RMSE `0.3262`, PSNR `57.862 dB`, `changedPixels=50` at tolerance 8;
   - 960x720 vs 1280x720: exit `1` with `Image dimensions differ: 960x720 vs 1280x720` (exit `0` was returned for the valid comparisons).