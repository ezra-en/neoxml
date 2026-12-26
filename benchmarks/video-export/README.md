# neoxml fixed-FPS video exporter

A small, self-contained benchmark tool that turns a `.pptx` deck into a
deterministic fixed-frame-rate H.264 MP4 using neoxml's headless export APIs
(`planExport` + `renderExportFrame` in Canvas2D) inside headless Chromium,
then encodes the rendered PNG frames with `ffmpeg`.

Everything lives in `benchmarks/video-export/`; it does not modify
`packages/neoxml` or the root `package.json`.

```
--deck deck.pptx
   -> Bun local server + bundled browser client (page.ts)
      -> Presentation.open(bytes)
      -> SceneBuilder (no measurer) -> metaScenes -> planExport -> ExportPlan
      -> SceneBuilder (Canvas2D measurer) -> full scenes, built lazily per slide
      -> ImageStore.loadScene(scene), loaded lazily per slide
      -> renderExportFrame(ctx, scenes, plan, frameIndex, { images, createCanvas })
      -> canvas.toDataURL("image/png") for each frame
   -> frames/frame-00001.png ...
   -> ffmpeg -framerate <fps> -start_number 1 -i frame-%05d.png
             -c:v libx264 -pix_fmt yuv420p -movflags +faststart <out>.mp4
   -> ffprobe verification + result JSON
```

## Files

| File | Purpose |
| --- | --- |
| `export.ts` | Bun CLI: argument parsing, bundling, local HTTP server, Playwright/Chromium lifecycle, frame loop, ffmpeg encode, ffprobe verification, result JSON, cleanup. |
| `page.ts` | Browser client: opens the deck, plans the timeline, lazily builds render scenes + images, calls `renderExportFrame`, returns PNG data URLs. |
| `results/*.json` | Small committed result records from the verification runs below. |
| `out/`, `*.frames/`, `*.mp4`, `*.result.json` | Generated outputs; gitignored. |

## Prerequisites

- **Bun** (tested with 1.5.0). Run `bun install` once at the worktree/repo root.
- **ffmpeg** with `libx264` on `PATH` (tested: ffmpeg 4.2.3 from ImageMagick
  `...\ImageMagick-7.1.1-Q16-HDRI\ffmpeg.exe`). Override with `--ffmpeg <path>`
  or `FFMPEG_PATH`.
- **ffprobe** on `PATH` (tested: Chocolatey shim for ffprobe). Override with
  `--ffprobe <path>` or `FFPROBE_PATH`. If ffprobe is missing, the export still
  runs but records a warning and skips verification.
- **Playwright** (tested: 1.66.1). It does not need its own `package.json` here:
  `export.ts` resolves `playwright` from `playwright` on the module path, from
  `apps/harness/node_modules/playwright/index.mjs` (created by the root
  `bun install`), or from `PLAYWRIGHT_MODULE`.
- **Chromium / chrome-headless-shell** (tested: `chromium_headless_shell-1234`,
  Chrome 151.0.7922.34). Executable resolution order:
  1. `--chromium <path>`
  2. `CHROMIUM_PATH` or `PLAYWRIGHT_CHROMIUM_EXECUTABLE`
  3. newest `chromium_headless_shell-*` found under
     `%LOCALAPPDATA%\ms-playwright` (Windows), `$PLAYWRIGHT_BROWSERS_PATH`,
     `~/.cache/ms-playwright`, or `~/Library/Caches/ms-playwright`
  4. Playwright's own default browser for the installed Playwright version.

  This matters here because Playwright 1.66.1 expects headless-shell build 1260
  by default, while build 1234 is installed; auto-detection picks 1234. If you
  prefer, run `npx playwright install chromium-headless-shell` or pass
  `--chromium`.

## Usage

```powershell
bun run benchmarks/video-export/export.ts --deck <path.pptx> --out <file.mp4> \
  [--fps 30] [--width 960 --height 540] \
  [--default-slide-duration 2000] [--default-transition-duration 1000] \
  [--keep-frames]
```

Run from the worktree root (`28-neoxml-video-export`).

| Option | Default | Notes |
| --- | --- | --- |
| `--deck <path>` | required | Input `.pptx` |
| `--out <path>` | required | Output `.mp4`; parent dirs are created |
| `--fps <n>` | `30` | Integer 1..120; maps directly to `planExport({ fps })` |
| `--width <px>` | `960` | Positive even integer (H.264 yuv420p); passed to `planExport` |
| `--height <px>` | `540` | Positive even integer (H.264 yuv420p); passed to `planExport` |
| `--default-slide-duration <ms>` | `2000` | Fallback for slides without `scene.timeline.durationMs`. Note: `planExport`'s own built-in default is 3000 ms; the CLI follows the documented usage of 2000 ms. |
| `--default-transition-duration <ms>` | `1000` | Fallback when the transition has no explicit duration and no known speed. |
| `--keep-frames` | off | Keeps PNG frames in `<out-without-ext>.frames/` (or `--frames-dir`); otherwise frames live in a temp directory and are deleted. |
| `--no-transitions` | off | Sets `planExport({ includeTransitions: false })` (hard cuts only). |
| `--result <path>` | `<out-without-ext>.result.json` | Result JSON path. |
| `--frames-dir <path>` | see above | Explicit frame directory. Existing contents are removed before rendering. Without `--keep-frames` the directory is removed after the run; with `--keep-frames` it is retained. |
| `--ffmpeg`, `--ffprobe`, `--chromium` | auto | Tool overrides (also `FFMPEG_PATH`, `FFPROBE_PATH`, `CHROMIUM_PATH`, `PLAYWRIGHT_MODULE`). |
| `--help`, `-h` | | Prints usage and exits 0. |

Exit codes: `0` success, `1` export/encoding/verification failure, `2` usage error.

### Examples

```powershell
# Full-default run on the 5-slide transitions fixture (501 frames, 960x540 @ 30fps)
bun run benchmarks/video-export/export.ts \
  --deck packages/neoxml/test/fixtures/transitions.pptx \
  --out benchmarks/video-export/out/transitions.mp4 \
  --result benchmarks/video-export/results/transitions.json

# Fast smoke run with short slide/transition durations
bun run benchmarks/video-export/export.ts \
  --deck packages/neoxml/test/fixtures/transitions.pptx \
  --out benchmarks/video-export/out/transitions-fast.mp4 \
  --fps 12 --width 480 --height 270 \
  --default-slide-duration 500 --default-transition-duration 500

# Keep rendered PNG frames for inspection
bun run benchmarks/video-export/export.ts \
  --deck packages/neoxml/test/fixtures/transitions.pptx \
  --out benchmarks/video-export/out/transitions-keep.mp4 \
  --fps 10 --width 320 --height 180 \
  --default-slide-duration 500 --default-transition-duration 500 \
  --keep-frames
```

## How it maps neoxml APIs to video

1. **Open the deck** in the browser: `Presentation.open(bytes)`. The deck bytes
   are served by a Bun server bound to `127.0.0.1` on an ephemeral port.
2. **Plan**: a `SceneBuilder` *without* a text measurer builds only planning
   metadata (`metaScenes`); `planExport(metaScenes, { fps, width, height,
   defaultSlideDurationMs, defaultTransitionDurationMs, includeTransitions })`
   produces the `ExportPlan` (JSON-serializable, deterministic, clock-free).
   Using the metadata scenes avoids text layout for planning; widths/heights
   and timeline/transition fields are identical to full scenes.
3. **Render scenes lazily**: a second `SceneBuilder` with
   `createCanvasTextMeasurer(ctx)` builds full scenes per slide on first use
   (cached by the builder); `ImageStore.loadScene(scene)` loads only the images
   that slide references (also cached). The page only builds slides that the
   current frame needs: the incoming slide for slide frames, both outgoing and
   incoming slides for transition frames. The `scenes` array passed to
   `renderExportFrame` is sparse, indexed by `plan`'s 1-based `slideIndex` /
   `fromSlideIndex`.
4. **Render a frame**: `renderExportFrame(ctx, scenes, plan, frameIndex, {
   images, createCanvas })` onto one canvas sized `plan.width x plan.height`
   (`createCanvas` returns DOM `<canvas>` scratch canvases for non-morph
   transitions). Slides are stretched to the plan size by the compositor.
   Frames are sampled at `timeMs = frameIndex * 1000 / fps` per `frameInfoAt`.
   `canvas.toDataURL("image/png")` returns the PNG as base64; the CLI strips the
   prefix, checks the PNG signature, and writes `frames/frame-00001.png`,
   `frame-00002.png`, ... (1-based, 5-digit padding).
5. **Encode**:
   ```
   ffmpeg -y -nostdin -hide_banner -loglevel error -framerate <fps> -start_number 1 \
     -i <frames>/frame-%05d.png -c:v libx264 -pix_fmt yuv420p \
     -movflags +faststart <out>.partial.mp4
   ```
   Output is written to a hidden `.partial-<pid>.mp4` next to `--out` and
   renamed to `--out` only after ffprobe verification passes, so a failed run
   never leaves a half-written `--out` or partial file behind.
6. **Verify**: `ffprobe -v error -select_streams v:0 -count_frames -show_entries
   stream=codec_name,profile,width,height,pix_fmt,r_frame_rate,avg_frame_rate,nb_read_frames,duration:format=duration,size,bit_rate,format_name
   -of json <partial>`. The exporter checks `h264`, `yuv420p`, exact
   width/height, exact decoded frame count (`nb_read_frames == plan.totalFrames`),
   `r_frame_rate` and `avg_frame_rate` equal to `fps`, and duration within
   `max(0.05 s, 1/fps)` of `totalFrames / fps`. A mismatch fails the run.
7. **Result JSON** (see below) is written after publishing the MP4.

### Result JSON

Written to `--result` (default `<out-without-ext>.result.json`). Top-level
fields: `tool`, `version`, `generatedAt`, `deck` (path, bytes, sha256, slides),
`out`, `fps`, `width`, `height`, `frames`, `durationMs` (plan timeline),
`bytes` (MP4 size), `encodeMs`, `renderMs`, `totalMs`, `options`, `tools`
(ffmpeg/ffprobe/Playwright/Chromium actually used), `plan` (full segments with
frame ranges), `scenes` (built slides, images loaded/failures), `render`
(frames rendered/written, `nonExactFrames`, `framesKept`, `framesDir` when
kept), `timings` (phase totals + page-side timing breakdown), `ffprobe` (raw
JSON + summary), `verification` (expected/probed/checks/ok), and `warnings`.

Warnings are deduplicated; a `(xN)` suffix means the same message was emitted
on N frames (for example, a per-frame transition fallback warning). Scene
warnings such as `slide 1: timing/animation present (not rendered)` and
transition fallbacks are included. Image load failures are reported as
warnings, not fatal errors (matching `ImageStore` semantics).

## Error handling, timeouts, cleanup

- Timeouts: Chromium launch 60 s, page navigation/client load 60 s, browser
  init 180 s, each frame 60 s, ffprobe 60 s, ffmpeg 15 min. A timed-out frame
  aborts the export; `finally` closes the page/browser, stops the Bun server,
  kills the timed-out ffmpeg, and removes temp frames/partial MP4.
- The browser page is closed, Chromium closed, and the local HTTP server
  stopped **before** ffmpeg starts, so Chromium and ffmpeg never overlap.
- In the `finally` block the page, browser and server are closed even on
  failure; a leftover `*.partial-*.mp4` is removed; the temp work directory is
  removed unless `--keep-frames` is set. With `--keep-frames`, frames stay in
  the target frame directory whether the export succeeded or failed (useful
  for debugging a failed encode).
- Stale PNGs are prevented: a kept/explicit frame directory is emptied before
  rendering (including when `--frames-dir` is given); temp frame directories
  are freshly created via `mkdtemp`.
- Verified no lingering `chrome-headless-shell` or `ffmpeg` processes and no
  leftover `%TEMP%\neoxml-video-export-*` directories after both successful
  and failed runs.

## Verification runs (this worktree)

Commands were run from the worktree root with `bun install` already done.
Timings are from the committed result JSON files (single run each, machine
dependent).

### 1. `packages/neoxml/test/fixtures/transitions.pptx` — full CLI defaults

```powershell
bun run benchmarks/video-export/export.ts \
  --deck packages/neoxml/test/fixtures/transitions.pptx \
  --out benchmarks/video-export/out/transitions.mp4 \
  --result benchmarks/video-export/results/transitions.json
```

- Plan: 5 slides, fps 30, 960x540, 501 frames, 16,700 ms timeline.
  Segments: slide 1 2000 ms (60 f) → morph 1→2 2000 ms (60 f) → slide 2
  2000 ms (60 f) → fade 2→3 700 ms (21 f) → slide 3 2000 ms (60 f) → push
  3→4 2000 ms (60 f) → slide 4 2000 ms (60 f) → wipe 4→5 2000 ms (60 f) →
  slide 5 2000 ms (60 f).
- Rendered 501 frames in 6.26 s (12.5 ms/frame avg; page-side pure
  `renderExportFrame` 1.54 s + `toDataURL` 2.84 s); ffmpeg encode 2.43 s;
  total 10.01 s. Output: 334,760 bytes.
- ffprobe: `codec_name=h264`, `profile=High`, `960x540`, `pix_fmt=yuv420p`,
  `r_frame_rate=30/1`, `avg_frame_rate=30/1`, `nb_read_frames=501`,
  `duration=16.700000` s, bit rate 160,364 b/s; verification `ok: true`.
- Frames: temp dir removed; `render.framesKept=false`; no
  `transitions.frames/` exists.
- Warning: `morph: matched nodes differ in kind; switching at midpoint (x60)`
  (from `sampleMorphScene`; frames still `exact`, `nonExactFrames=0`).

### 2. `benchmarks/fixtures/vendored/openxml-sdk/animation.pptx` — full CLI defaults

```powershell
bun run benchmarks/video-export/export.ts \
  --deck benchmarks/fixtures/vendored/openxml-sdk/animation.pptx \
  --out benchmarks/video-export/out/animation.mp4 \
  --result benchmarks/video-export/results/animation.json
```

- Plan: 2 slides, fps 30, 960x540, 204 frames, 6,799 ms timeline. Slide 1
  has `timeline.durationMs = 0` so it uses the CLI default 2000 ms (60 f);
  transition 1→2 is `checker` 2799 ms (84 f); slide 2 has timeline 2000 ms
  (60 f). (With `planExport`'s built-in 3000 ms default this would be 234
  frames / 7,799 ms.)
- Rendered 204 frames in 3.21 s (15.7 ms/frame avg; page render 0.50 s + PNG
  encode 1.50 s); ffmpeg encode 1.13 s; total 5.58 s. Output: 145,399 bytes.
- 2 slides built, 1 image loaded, 0 image failures, 0 non-exact frames
  (`checker` is implemented by the Canvas2D compositor).
- ffprobe: `codec_name=h264`, `profile=High`, `960x540`, `pix_fmt=yuv420p`,
  `r_frame_rate=30/1`, `avg_frame_rate=30/1`, `nb_read_frames=204`,
  `duration=6.800000` s, bit rate 171,057 b/s; verification `ok: true`.
  Container duration is 6.800 s (204 frames / 30 fps) vs the 6.799 s plan
  timeline; within tolerance.
- Frames: temp dir removed; `render.framesKept=false`.
- Warnings: `slide 1: timing/animation present (not rendered)`,
  `slide 2: timing/animation present (not rendered)`.

### Additional smoke checks

- Fast overrides (`--fps 12 --width 480 --height 270
  --default-slide-duration 500 --default-transition-duration 500`): 111
  frames, 9,200 ms plan, 122,823-byte MP4, ffprobe 111 frames / 12 fps /
  480x270, `ok: true`, render 0.64 s, encode 0.35 s, total 1.77 s.
- `--keep-frames` (`--fps 10 --width 320 --height 180` plus the 500 ms
  overrides): 92 frames at `out/transitions-keep.frames/frame-00001.png` …
  `frame-00092.png`; 92 PNG files counted, MP4 67,050 bytes, ffprobe 92
  frames / 10 fps / 320x180, `ok: true`; result has
  `render.framesKept=true` and `framesDir`. The frames directory was then
  removed manually after verification.
- `--no-transitions` with `--fps 6 --width 320 --height 180
  --default-slide-duration 400`: 5 slide segments only, 12 frames, 2,000 ms,
  ffprobe 12 frames / 6 fps, `ok: true`.
- Failure cleanup: pointing `--ffmpeg` at a non-ffmpeg executable that exits
  non-zero produced `[error] ffmpeg exited with code ...`, removed the temp
  frames directory and the partial MP4, left no `--out` file, and left no
  Chromium process or temp dirs.
- Sample rendered frames were inspected visually (slide frame and mid-morph
  frame) to confirm non-blank, correctly composed output.
- Usage validation: odd `--width`/`--height`, out-of-range `--fps`,
  unknown options, and missing deck paths fail with a clear message and non-zero
  exit code.

## Limits and caveats

- **Canvas2D / Tier 0 only.** Rendering uses `renderExportFrame` with a 2D
  canvas; WebGL2 transitions and renderers are not used. Tier 2/3 transitions
  (3D/flip/ripple/etc.) and Tier 0 masks not implemented by the Canvas2D
  compositor automatically fall back to a fade, reported via `exact: false` +
  warning and counted in `render.nonExactFrames`. Morph transitions use
  `sampleMorphScene` and can emit warnings such as "matched nodes differ in
  kind; switching at midpoint" while still rendering the blend.
- **No audio, media playback, or narration.** Only the video stream is
  encoded (`-c:v libx264 -pix_fmt yuv420p`); video/audio media cues and
  embedded media are not played or muxed. The MP4 has no audio track.
- **Slide animations/timing are only as good as the scene timeline.**
  Slide scenes sample `sampleSlideAt(scene, localTimeMs)` at the planned
  time, and the scene builder still records warnings like `timing/animation
  present (not rendered)` for `p:timing`; entrance/exit animation effects are
  not guaranteed to match PowerPoint. Export durations are not calibrated
  against PowerPoint: missing slide durations use the CLI default (2000 ms,
  not PowerPoint's auto-advance or `planExport`'s 3000 ms default), and
  transitions are sequential segments (no PowerPoint overlap); transition
  duration precedence follows `planExport` (explicit `durationMs`, then
  `speed` slow/med/fast, then `--default-transition-duration`).
- **Text/font fidelity pending PowerPoint calibration.** Headless Chromium
  uses fonts available to its font stack (system fonts); embedded fonts from
  the deck are not loaded/registered by this tool. Canvas text metrics/layout
  can differ from PowerPoint's text engine. PowerPoint-fidelity calibration is
  explicitly out of scope for this exporter.
- **Fixed integer FPS** only (1..120; decimal FPS is rejected by the CLI).
  Video length is `ceil(totalDurationMs * fps / 1000)` frames from
  `planExport`, so container duration can differ from the plan timeline by up
  to one frame. Width and height must be even for `yuv420p`; slides with a
  different aspect ratio are stretched to the output size (no letterboxing),
  matching `renderExportFrame`'s contract.
- **Performance.** Frame transfer is base64 PNG over Playwright's CDP
  `evaluate`, one frame at a time (no worker pool, no raw-pixel streaming, no
  video encoding in-browser). Measured here at roughly 10–16 ms/frame at
  960x540 end-to-end (including Playwright round-trip, PNG encode and disk
  write), which is fine for short benchmark decks; long decks will take
  proportionally longer and write one PNG per frame to temp disk. PNG
  encoding (`toDataURL`) dominates browser-side time, while x264 encoding is
  fast at these resolutions (0.3–2.4 s for the test clips). Numbers are
  machine-dependent and not a benchmark claim.
- **Result JSON write ordering.** The MP4 is published before the result JSON
  is written; if the result path cannot be written, the command exits 1 but
  the MP4 may already exist. `--out` may be any path; `.mp4` is recommended.
- **Platform.** Tested on Windows with Bun 1.5.0, Playwright 1.66.1, Chromium
  headless shell 1234, ffmpeg 4.2.3. Chromium discovery also looks in common
  Linux/macOS Playwright cache locations, but that is untested here.
