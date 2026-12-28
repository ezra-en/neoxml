# PowerPoint COM fidelity calibration (`benchmarks/com-fidelity/`)

Reproducible calibration pass comparing **desktop PowerPoint COM reference output**
(static PNGs + `CreateVideo` MP4 frames) against **neoxml's Canvas2D renderer, animation
sampler and transition compositors**, rendered in headless Chromium at the same pixel
size and time grid.

See [`REPORT.md`](./REPORT.md) for pass 1 findings and calibration recommendations,
[`REPORT-pass2.md`](./REPORT-pass2.md) for the post-calibration re-run and before/after numbers,
and [`REPORT-pass3.md`](./REPORT-pass3.md) for gamma-aware Canvas2D fade, calibrated `spd`
defaults and the checker `p14:dur` namespace root cause.

## Layout

| Path | Purpose |
|---|---|
| `fixtures.ts` | Fixture list + capture configuration (deck path, pixel size, fps, exact-timestamp list, notes). |
| `capture.ts` | Runs `benchmarks/powerpoint-ref/export.ts` per fixture into the gitignored `out/<id>/`; kills leftover `POWERPNT` processes. |
| `page/main.ts` | Browser-side worker (bundled by `Bun.build`): `Presentation.open`, `SceneBuilder` with Canvas2D text measurer, `ImageStore`, `renderSlide`, `sampleSlideAt`, `sampleMorphScene`, `renderTransition2D`. |
| `lib/browser.ts` | Builds the page bundle, serves it + the deck on a random local port, launches Playwright Chromium headless shell, typed helpers to render frames. |
| `lib/metrics.ts` | PNG decode + pixelmatch comparison: strict mismatch (threshold 0.1, `includeAA: false`), structural mismatch (mismatch pixels without a ±1px color-close neighbour, tolerance 16), MAE/RMSE, flatten-over-background helpers. |
| `lib/capture.ts` | Capture wrapper + `capture.json` reader + PowerPoint process bookkeeping. |
| `lib/video.ts` | Reference-video segmentation (frame-difference holds/motion runs) and progress fitting against PowerPoint's own frames: crossfade LS fit, push-up shift fit, wipe soft-ramp profile, morph fade-out/fade-in alphas. |
| `render-static.ts` | Static slice: renders each slide and compares to `Slide.Export` PNG -> `results/static-<fixture>.json`. |
| `render-animation.ts` | Animation slice for `animation.pptx` (checker transition + 2000 ms motion path) -> `results/animation.json`. |
| `analyze-transitions.ts` | Transition slice for `transitions.pptx` (morph / fade / push / wipe) -> `results/transitions.json`. |
| `run-all.ts` | Runs capture + all slices end to end. |
| `results/` | Committed derived metrics (small JSON only; no videos, frames or PNGs). |

`out/`, `tmp/`, `frames/`, `*.mp4`, `*.png` and `node_modules/` are gitignored.

## Prerequisites

- Windows with desktop PowerPoint 16 (COM); verified with PowerPoint 16.0 build 20326.
- Bun >= 1.5, `ffmpeg` + `ffprobe` on `PATH`.
- Playwright Chromium headless shell in `%LOCALAPPDATA%/ms-playwright/chromium_headless_shell-*`
  (override with `COM_FIDELITY_CHROMIUM=<path>`). Verified with Chromium 151.0.7922.34.
- Install the local script dependencies once (they are not part of the root workspace):

  ```bash
  bun install --cwd benchmarks/com-fidelity
  ```

## Reproduce

From the worktree root:

```bash
# Full pass: COM capture (static + video) + static/animation/transitions slices
bun run benchmarks/com-fidelity/run-all.ts

# Reuse existing out/<fixture>/capture.json (skip the ~90 s PowerPoint captures)
bun run benchmarks/com-fidelity/run-all.ts --reuse

# Individual steps
bun run benchmarks/com-fidelity/capture.ts --fixture all
bun run benchmarks/com-fidelity/render-static.ts --fixture all
bun run benchmarks/com-fidelity/render-animation.ts --fixture animation
bun run benchmarks/com-fidelity/analyze-transitions.ts --fixture transitions
```

Outputs:

- `out/<fixture>/` (gitignored): `capture.json`, `static/slide-NNN.png`, `reference.mp4`,
  `frames/frame_NNNNN.png`, `frames/t_*ms.png`, `ours/static/slide-NNN.png` (our static renders).
- `results/static-animation.json`, `results/static-transitions.json`,
  `results/static-o09-performance.json`, `results/animation.json`, `results/transitions.json`.

## Method notes

- **Static**: PowerPoint `Slide.Export` is called at the exact scene pixel size
  (960x720 for 4:3 decks, 1280x720 for 16:9), so no slide stretching is involved.
  Our scene is built at 96 dpi (`SceneBuilder({ scale: 1, measurer })`) and rendered on an
  `alpha: true` canvas (all fixture slides have opaque solid backgrounds) with
  `renderSlide`. Metrics: pixelmatch strict mismatch (`threshold 0.1`, `includeAA: false`),
  structural mismatch, MAE/RMSE over RGB.
- **Animation & transitions**: `benchmarks/powerpoint-ref/export.ts` exports the whole deck
  as H.264 MP4 at 30 fps and extracts a 30 fps grid (`frame N ≈ t=(N-1)/fps`). The reference
  is segmented by frame-to-frame differences into identical-frame holds and motion runs.
  For transitions, per-frame progress is fitted against PowerPoint's **own** static/video
  hold frames (so our renderer differences cancel out), giving observed durations, easing
  curves, direction and edge softness. Our frames are then rendered at matched progress
  and compared with the reference frames.
- **Codec bias**: H.264 shifts saturated colors (e.g. teal `(21,96,130)` -> ≈`(23,110,147)`,
  magenta `(160,43,147)` -> ≈`(185,49,170)` in hold frames) and adds ≈2-9 MAE even on static
  holds. Animation/transition progress fits use the video's own hold frames as endpoints
  where possible; residual codec noise is reported alongside each metric.
- **Compositing probe**: fade is rendered both on a transparent cleared canvas
  (`alpha: true`) and on an opaque cleared canvas (`alpha: false`) to measure how
  `renderTransition2D`'s alpha accumulation behaves in the two common player setups.
- **Skipped fixture**: `benchmarks/fixtures/vendored/poi/how-we-refactor.pptx` cannot be
  captured on this machine: PowerPoint 16 build 20326 rejects it with
  `Presentations.Open` HRESULT `0x80CB4204` (also when opening the original file
  directly via COM). It is marked `disabledReason` in `fixtures.ts`.

## Cleanup

- `capture.ts` snapshots `POWERPNT` PIDs before/after each export and kills any newly
  spawned leftovers; `benchmarks/powerpoint-ref/export.ts` closes its presentation and quits
  the instance it started.
- Generated artifacts live only under `out/` and `tmp/` (gitignored). Delete `out/` and
  `tmp/` to remove all videos, frames and renders.
