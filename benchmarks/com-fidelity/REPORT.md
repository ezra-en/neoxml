# PowerPoint COM fidelity calibration - pass 1

> Pass 2 (post-calibration re-run, 2026-12-27): [`REPORT-pass2.md`](./REPORT-pass2.md).

**Scope**: compare desktop PowerPoint COM output (`Slide.Export` PNGs + `CreateVideo` MP4
frames) with neoxml's Canvas2D renderer, animation sampler and transition compositors on
public fixtures. Measurement/reporting only; no `packages/neoxml` changes were made.

**Date**: 2026-12-27 (worktree `28-neoxml-com-fidelity`, branch `feat/com-fidelity`).

## Environment

| Item | Value |
|---|---|
| PowerPoint | 16.0, build 20326 (desktop COM, interactive session) |
| Reference capture | `benchmarks/powerpoint-ref/export.ts` (static PNGs + `CreateVideo` H.264 MP4, 30 fps grid) |
| Chromium | 151.0.7922.34 (`ms-playwright/chromium_headless_shell-1234`, Playwright 1.66.1, headless, deviceScaleFactor 1) |
| Bun | 1.5.0 |
| ffmpeg / ffprobe | 4.2.3 / 5.1.2 |
| Renderer | `packages/neoxml/src/render/canvas2d.ts` (`renderSlide`), `layout/measure.ts` canvas measurer, `render/images.ts` ImageStore |
| Animation / transitions | `sampleSlideAt`, `sampleMorphScene`, `describeTransition`, `renderTransition2D` |
| Fonts | whatever Chromium resolves on this Windows install (no webfont injection; fixtures use theme/system fonts) |

Fixtures (all public, in-repo):

| Fixture | Slides | Slide size | Captured | Notes |
|---|---|---|---|---|
| `benchmarks/fixtures/vendored/openxml-sdk/animation.pptx` | 2 | 720x540 pt (960x720 px) | static + video (5.115 s, 153 frames @30) | slide 2: checker `spd=slow p14:dur=2799`; 2000 ms motion path, accel/decel 50% |
| `packages/neoxml/test/fixtures/transitions.pptx` | 5 | 960x540 pt (1280x720 px) | static + video (14.982 s, 449 frames @30) | entering slides 2–5: morph(2000), fade(700), push `dir=u spd=slow`, wipe `spd=slow` |
| `benchmarks/fixtures/vendored/openxml-sdk/o09-performance.pptx` | 11 | 720x540 pt (960x720 px) | static only | legacy clip-art deck: `custGeom`, OLE frames, WMF picture, `blipFill` shapes |
| `benchmarks/fixtures/vendored/poi/how-we-refactor.pptx` | 28 | 720x540 pt | **not capturable** | PowerPoint 16 build 20326 rejects it: `Presentations.Open` HRESULT `0x80CB4204` (also on the original file via direct COM open, not only through `export.ts` staging) |

Reproduce with `bun install --cwd benchmarks/com-fidelity` then
`bun run benchmarks/com-fidelity/run-all.ts` (see [README.md](./README.md)). Raw derived
metrics are committed under `results/`; videos, frames and PNGs stay gitignored and were
deleted after the pass.

## Headline results

1. **Static rendering is near-exact where the scene model supports the slide**
   (`animation.pptx`: worst 0.87% strict mismatch / MAE 1.48; `transitions.pptx`: 1.46% /
   MAE 0.32, entirely 1-px grid-line AA), **but legacy constructs dominate the real-world
   fixture** (`o09-performance.pptx`: mean 15.64% mismatch, MAE 19.96). The largest causes are
   unsupported `custGeom` freeform geometry (present on all 11 slides), ignored `blipFill`
   picture fills on shapes (slide 7), undecoded WMF (slide 6), unsupported OLE frames
   (slides 3–5) and a **font-inheritance discrepancy** (`p:defaultTextStyle` ignored in favour
   of the theme minor font, visible on slide 7 captions).
2. **Fade is broken for real players**: `drawFade` fades *both* layers
   (`from` at `1-p`, `to` at `p`), so the result is never opaque (alpha 191–207 at
   p = 0.25/0.5/0.75) and is too dark on an opaque cleared canvas (luma 19–25% low). Separately,
   PowerPoint's mid-fade pixels are not a linear sRGB crossfade of the static endpoints.
3. **Wipe is structurally different**: PowerPoint's wipe is a **soft linear-gradient band**
   (10–90% feather ≈ 607 px = 47% of slide width, full ramp ≈ 758 px ≈ 59%) translating
   linearly across the slide (2,529 px/s, ≈ 806 ms for `spd=slow`). Ours is a hard clip edge
   → 35–50% mismatch, MAE ≈ 29 at matched progress. Direction (reveal from right → left,
   `dir=l`) matches.
4. **Push geometry/direction matches** (`dir=u`: new slide enters from the bottom, old is
   pushed up) with 1.3–2.3% mismatch at matched progress, **but PowerPoint eases it**
   (smoothstep fit ≈ 895 ms, rms 0.010 vs linear rms 0.038). Driving our linear push with
   the eased timing raises frame MAE from 7–10 to ≈ 71.
5. **Morph schedules unmatched nodes sequentially, not as a full-duration crossfade**:
   PowerPoint fades old-only shapes out (≈ 0.45 s), holds background (≈ 0.5 s), then fades
   new-only shapes in (≈ 1.0 s, fast-start) within the 2.0 s transition. Our overlapping
   crossfade gives 88% mismatch at p ≈ 0.25–0.5 and 49% at p ≈ 0.75 (it only converges near
   p ≈ 0.9).
6. **`checker` is not a 2D mask in PowerPoint**: it is a 3D board of flipping tiles with
   black gaps (tier 0 classification is wrong). Even a best-fit flat checker is far from the
   reference (MAE 20–93 across the transition).
7. **Animation motion-path pose is accurate; timing is offset by ≈ 0.13–0.16 s**: slide 2
   end state matches the reference (1.85% mismatch, MAE 1.73), but mid-animation frames at
   nominal `t-3.0` lag up to ≈ 150 ms (13–21% mismatch). Best-fit mapping is
   `bestLocalMs = 1096.1·t − 3466.2` → starts at 3.162 s, effective span ≈ 1.83 s, rms 25.6 ms,
   median residual MAE 3.1; from t ≥ 4.53 s our nominal clock matches exactly.

---

## 1. Static fidelity

Metric definitions: **strict mismatch** = pixelmatch threshold 0.1, `includeAA: false`;
**structural** = strict-mismatched pixels without any reference pixel within ±1 px and max
channel delta ≤ 16 (removes AA noise); **MAE** = mean absolute RGB error 0–255.

| Fixture | Slides | Mean mismatch | Worst mismatch (slide) | Mean structural | Mean MAE | Worst MAE (slide) |
|---|---|---|---|---|---|---|
| `animation.pptx` | 2 | 0.44% | 0.87% (s2) | 0.03% | 0.79 | 1.48 (s2) |
| `transitions.pptx` | 5 | 1.46% | 1.46% (all) | 1.46% | 0.32 | 0.41 (s2/s4) |
| `o09-performance.pptx` | 11 | 15.64% | 23.88% (s10) | 14.58% | 19.96 | 28.03 (s7) |

### `animation.pptx` (960x720)

| Slide | Mismatch | Structural | MAE | RMSE | Notes |
|---|---|---|---|---|---|
| 1 | 0.00% | 0.00% | 0.09 | 3.03 | title slide; essentially pixel-identical |
| 2 | 0.87% | 0.07% | 1.48 | 6.41 | photo + text; structural residual 0.07% |

### `transitions.pptx` (1280x720)

All five slides: **1.46% mismatch, 1.46% structural, MAE 0.26 (odd) / 0.41 (even)**.
The mismatch is identical in count and entirely on the fixture's 10x6 checkerboard cell
boundaries (rows/cols at multiples of 128 px). Interior fills match exactly
(`(21,96,130)` teal / white / magenta). At a boundary pixel ours blends to `(3,14,20)`
while PowerPoint exports `(4,36,51)` — a ~1 px stroke/AA rounding difference on the grid
lines, not a layout or color-model error.

### `o09-performance.pptx` (960x720, legacy deck)

| Slide | Mismatch | Structural | MAE | Unsupported / missing scene features (from scene warnings) |
|---|---|---|---|---|
| 1 | 15.83% | 15.57% | 20.89 | `custGeom` |
| 2 | 10.74% | 10.09% | 16.98 | `custGeom` |
| 3 | 15.86% | 15.81% | 19.57 | `custGeom`, OLE `graphicFrame` |
| 4 | 9.26% | 9.11% | 11.59 | `custGeom`, OLE `graphicFrame` |
| 5 | 11.23% | 10.86% | 17.46 | `custGeom`, OLE `graphicFrame` |
| 6 | 20.21% | 19.84% | 26.13 | `custGeom`, **missing `ppt/media/image8.wmf`** |
| 7 | 23.86% | 20.79% | 28.03 | `custGeom`, **`blipFill` on shape ignored** |
| 8 | 12.65% | 11.66% | 16.13 | `custGeom`, `bentConnector2`, `effectLst` ignored |
| 9 | 13.87% | 12.28% | 19.77 | `custGeom`, `bentConnector4` |
| 10 | 23.88% | 21.43% | 22.54 | `custGeom` (plus line-end arrowheads not rendered) |
| 11 | 14.67% | 13.00% | 20.51 | `custGeom`, `effectLst` ignored |

Visual + numeric inspection of side-by-side and amplified-diff renders (kept only during the
pass) attributes the gaps:

- **`custGeom` freeform shapes (all 11 slides)** — the deck's decorative ribbon/band along the
  left edge (and the wavy ribbon on slide 1) is drawn as a plain wide strip/gradient stack
  instead of the curved ribbon; this alone accounts for a large share of every slide's
  mismatch and is the dominant error on slides 1–5, 8, 9, 11.
- **`blipFill` picture fill on a shape (slide 7)** — the two preset-geometry pictures
  (smiley-face "Rubber-Necking.jpg" clip art and the "Goldengate.bmp" bridge) render as empty
  outlined boxes; warning `unsupported fill "blipFill" on shape (using none)`.
- **WMF picture (slide 6)** — `ppt/media/image8.wmf` is not decoded by the browser
  `ImageStore` (rooster clip art missing in ours, present in PowerPoint).
- **Font inheritance bug (slide 7)** — "Rubber-Necking.jpg" / "Rainbow.gif" text boxes carry
  `<a:rPr lang="en-US"/>` with no `a:latin`. `p:presentation` sets `p:defaultTextStyle`
  level-1 `defRPr` to **Times New Roman, 24 pt**, while the theme minor font is Arial.
  PowerPoint renders serif (Times New Roman); our scene resolves `fontFamily: "Arial"`,
  so the captions render sans-serif. Suggests `SceneBuilder` should consult
  `p:presentation/p:defaultTextStyle` before falling back to the theme minor font.
- **Line-end decorations** — slide 10's horizontal rule has an arrowhead in PowerPoint;
  `headEnd/tailEnd` are not handled in scene build / Canvas2D stroke. (Slide 10's gradient
  bands also differ in how far the fade extends; kept as a secondary observation.)
- **OLE graphic frames (slides 3–5)** and `effectLst` shadows are unsupported and contribute
  to those slides' mismatch.

Text rendering itself (font rasterization/tracking) is close on already-supported slides
(`animation.pptx` slide 2: 0.87% mismatch; `o09-performance` body text outlines differ
mostly by AA/thickness), so fonts are secondary to the missing-shape issues above.

---

## 2. Animation slice — `animation.pptx`

Reference video: 5.115 s, 153 frames at 30 fps grid (PowerPoint native ≈ 30.30 fps, 155 frames).

### Observed reference timeline (frame-difference segmentation)

| Phase | Frames | Time (s) | Notes |
|---|---|---|---|
| Slide 1 hold | 0–61 | 0.000–2.067 | matches static slide 1 (nearest-static MAE 0.10) |
| Checker transition (into slide 2) | 62–89 (motion run) | ~2.050–2.983 (0.933 s) | static slide 2 pre-animation state reached ≈ 2.80–2.87 s (nearest-static MAE 4.30 → 2.31) |
| Slide 2 pre-animation hold | 90–93 | 3.000–3.133 | matches our `sampleSlideAt(scene2, 0)` (MAE 2.8–2.9) |
| Motion-path animation | 94–151 (motion run) | ~3.117–5.050 (1.933 s) | visible motion starts ≈ 3.13–3.16 s, completes ≈ 5.00 s |
| End hold | 152 | 5.067–5.100 | final pose matches our `sampleSlideAt(scene2, 2000)` |

**Declared vs observed**: slide 2's transition declares `spd="slow" p14:dur="2799"`, but
`CreateVideo` renders the checker change in ≈ 0.8–0.93 s (core settled by ≈ 2.85 s), i.e. it
behaves like the ≈ 0.8–1.0 s "slow" seen in `transitions.pptx`, not 2.8 s. Slide 1 holds the
configured 2.0 s default.

### Frame comparisons (ours vs reference frame at same time)

| Check | Time | Mismatch | MAE | Reading |
|---|---|---|---|---|
| Slide 1 hold | 0.5 / 1.5 / 2.0 s | 0.01% | 0.03 | exact (H.264 noise only) |
| Slide 2 pre-animation start state (`local 0`) | 2.867 / 2.933 / 3.067 s | 4.10–4.18% | 2.84–2.91 | base pose correct |
| Slide 2 end state (`local 2000`) | 4.967 / 5.033 / 5.067 s | 1.86–1.96% | 1.73–1.75 | final motion-path pose correct |

Checker transition (our `renderTransition2D` kind `checker`, `to` = pre-animation state; window
t ≈ 2.050–2.983 s for `pTime`):

| Ref frame | t (s) | p (linear time) | Our mismatch | Our MAE | Best-fit over our p (0..1) |
|---|---|---|---|---|---|
| k=68 | 2.267 | 0.232 | 9.54% | 20.28 | p=0, MAE 19.95 |
| k=75 | 2.500 | 0.482 | 48.16% | 112.67 | p=1, MAE 93.04 |
| k=82 | 2.733 | 0.732 | 25.67% | 46.34 | p=1, MAE 20.97 |

Full-resolution frame inspection shows PowerPoint's Checker is a **3D checkerboard of tiles
flipping about alternating axes** over a black background (6x4-ish tiles, visible black gaps
and tile side faces, half showing "Page1", half "Page2"), not a flat 2D reveal. No progress
value of our flat 8x6 grid mask can reproduce it. `classifyTransition("checker") = tier 0`
and the Canvas2D flat implementation should be reclassified (3D/tile flip) or flagged
approximate; the timing (≈ 0.8–0.93 s for `slow`) is the only part that transfers.

Motion path (declared 2000 ms, clickEffect auto-played, accel/decel 50%):

| Ref t (s) | Our local = (t−3.0)·1000 | Our mismatch | Our MAE | Ref best-fit local (ms) | MAE at best fit |
|---|---|---|---|---|---|
| 3.25 | 250 ms | 18.43% | 15.22 | 100.0 | 3.26 |
| 3.50 | 500 ms | 21.19% | 21.13 | 333.3 | 4.19 |
| 3.75 | 750 ms | 16.33% | 13.48 | 666.7 | 4.99 |
| 4.00 | 1000 ms | 17.64% | 16.36 | 933.3 | 5.99 |
| 4.25 | 1250 ms | 13.33% | 9.63 | 1200.0 | 2.65 |
| 4.50 | 1500 ms | 9.63% | 6.38 | 1466.7 | 3.88 |
| 4.75 | 1750 ms | 6.01% | 3.90 | 1800.0 | 1.79 |
| 5.00 | 2000 ms | 1.85% | 1.73 | 1966.7 | 1.60 |

Best-fit regression over all 58 animation frames:
`bestLocalMs = 1096.1 · tRef − 3466.2` → **tStart = 3.162 s**, duration scale **1.096×**
(our 2000 ms animation is traversed in ≈ 1.82 s of reference time), rms 25.6 ms, median
residual MAE 3.1.

Interpretation: the motion-path *pose* is faithful (residual MAE ≈ 3 after re-timing; end
state 1.85% mismatch), but the reference animation starts ≈ 0.13–0.16 s later than the
nominal 3.0 s (the transition-end boundary) and catches up to the same end time ≈ 5.0 s.
From t ≥ 4.53 s, `bestLocal == (t−3.0)·1000` exactly. This is a **timing** mismatch, not a
pose/path mismatch. Whether the offset comes from PowerPoint's auto-advance of a clickEffect
after a transition or from video encoding timing cannot be separated with one fixture; a
second deck with an "after previous" motion would disambiguate.

---

## 3. Transition slice — `transitions.pptx`

Reference video: 14.982 s, 449 frames at 30 fps grid (native ≈ 30.30 fps, 454 frames).

### Reference timeline (identical-frame holds + motion runs; error ±0.5 frame = ±17 ms)

| Segment | Frames | Time (s) | Duration | Declared |
|---|---|---|---|---|
| Slide 1 hold | 0–60 | 0.000–2.033 | 2.033 s | default 2 s |
| → Slide 2 **morph** | 61–119 | 2.017–3.983 | 1.967 s (model 1.835 s) | `spd=slow p14:dur=2000 byObject` |
| Slide 2 hold | 120–182 | 4.000–6.100 | 2.100 s | |
| → Slide 3 **fade** | 183–206 | 6.083–6.883 | 0.800 s (effective 570–700 ms) | `spd=med p14:dur=700` |
| Slide 3 hold | 207–265 | 6.900–8.867 | 1.967 s | |
| → Slide 4 **push** | 266–296 | 8.850–9.883 | 1.033 s (smoothstep 895 ms) | `spd=slow dir=u` (no `p14:dur`) |
| Slide 4 hold | 297–358 | 9.900–11.967 | 2.067 s | |
| → Slide 5 **wipe** | 359–386 | 11.950–12.883 | 0.933 s (model 806 ms) | `spd=slow` (no `p14:dur`, no `dir`) |
| Slide 5 hold | 387–448 | 12.900–14.967 | 2.067 s | |

Slide holds cluster around 2.0–2.1 s, and transition durations add to them (5 slides ≈ 10.2 s
of holds + ≈ 4.7 s of transitions ≈ 14.98 s). Note that **`spd=slow` without `p14:dur`
measures ≈ 0.8–0.9 s** (wipe 806 ms, push 895 ms smoothstep, checker ≈ 0.8–0.93 s), not 1.6 s
(the playground's hard-coded `DURATION_MS = 1600`). `describeTransition` currently returns
`durationMs: undefined` for push/wipe because the fixture omits `p14:dur`.

### Per-transition findings

#### 3.1 Morph (slide 1 → 2), declared 2000 ms

Measured fade-out opacity of old-only cells (`aOut`) and fade-in opacity of new-only cells
(`aIn`), calibrated against the video's own hold frames (inverse checkerboards; 60 of 68
nodes are unmatched in both PowerPoint and ours: matched 3, fromOnly 5, toOnly 59):

| t (s) | 2.067 | 2.17 | 2.27 | 2.37 | 2.47–2.93 | 3.0 | 3.07 | 3.17 | 3.27 | 3.47 | 3.67 | 3.87 | 3.97 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `aOut` | 0.96 | 0.80 | 0.54 | 0.22 | 0 | 0.01 | 0.03 | 0.05 | 0.06 | 0.07 | 0.07 | 0.07 | 0.07 |
| `aIn` | 0 | 0 | 0 | 0 | 0 | 0.05 | 0.18 | 0.37 | 0.53 | 0.77 | 0.92 | 0.99 | 1.0 |

(`aOut` ≈ 0.07 during fade-in is chroma bleed from neighbouring magenta cells; true old-only
content is gone.)

- **Fade-out** active ≈ 2.03–2.45 s (≈ 0.42–0.48 s); smoothstep fit `t0=2.032, dur=0.48,
  rms=0.024` (linear rms 0.036).
- **White/background hold** ≈ 2.45–2.95 s (≈ 0.5 s where both old and new-only cells are at
  background).
- **Fade-in** active ≈ 2.95–3.90 s (≈ 0.9–1.0 s), fast-start (ease-out-like: 0.18 at 3.07,
  0.53 at 3.27, 0.85 at 3.57; smoothstep fits poorly, rms ≈ 0.058).
- Total ≈ 2.03 → 3.90 s, consistent with declared 2000 ms within sampling error.

Our `sampleMorphScene`: unmatched from-nodes fade out `1 − smoothstep(p)` and to-nodes fade
in `smoothstep(p)` **simultaneously over the full progress**. Measured ours:
`aOut/aIn = 0.90/0.05 @p=.1, 0.60/0.20 @p=.25, 0.24/0.50 @p=.5, 0.09/0.84 @p=.75, 0.08/0.97 @p=.9`.
Frame mismatches at timeline progress (window 2.032–3.867 s):

| t (s) | p | Mismatch | MAE |
|---|---|---|---|
| 2.200 | 0.092 | 50.5% | 31.7 |
| 2.500 | 0.255 | 88.6% | 67.9 |
| 2.933 | 0.491 | 87.9% | 58.5 |
| 3.400 | 0.746 | 49.3% | 19.8 |
| 3.667 | 0.891 | 3.8% | 12.5 |

**Calibration**: schedule unmatched-node exits over roughly the first 20–25% of progress
(smoothstep-like), hold background until ≈ 45–50%, then ease in unmatched entrants over the
remaining ≈ 50% with a fast-start curve. Matched-node interpolation could not be calibrated
with this fixture (only 3 trivial matches); a deck with id-matched shapes is needed.

#### 3.2 Fade (slide 2 → 3), declared med, `p14:dur=700`

- Observed motion run 6.083–6.883 s (0.80 s incl. small tails); active progress 6.17–6.70 s.
- Progress curve is eased: **smoothstep fit `t0=6.142, dur=0.57 s, rms=0.013`** vs linear fit
  `t0=6.189, t1=6.670, rms=0.046`. Forcing the declared 700 ms smoothstep gives
  `t0=6.079, rms=0.043`. Data is consistent with a ~700 ms ease-in-out transition; it is
  clearly not linear.
- Blend space: per-pixel mid-fade colors disagree with a linear sRGB blend of the two static
  frames (per-channel blend factors differ; LS blend residual MAE 19–27; a gamma ≈ 1.6 blend
  reduces residual to ≈ 10–12 but does not eliminate it, and H.264 shifts saturated colors:
  static magenta `(160,43,147)` vs video hold `(185,49,170)`). Treat exact blend space as
  uncalibrated for now.

Our `renderTransition2D(ctx, {kind:"fade"})` at matched progress (alpha:true canvas):

| Ref t (s) | pFit | RGBA mismatch | RGBA MAE | Over white: MAE / mismatch | Over black: MAE / mismatch |
|---|---|---|---|---|---|
| 6.333 | 0.252 | 90.8% | 28.4 | 17.8 / 2.65% | 61.2 / 98.1% |
| 6.433 | 0.522 | 85.7% | 34.2 | 19.9 / 50.6% | 73.1 / 98.3% |
| 6.533 | 0.772 | 73.1% | 30.7 | 16.7 / 44.3% | 56.2 / 97.7% |

Why the RGBA mismatch is huge is a **compositing bug** in `drawFade`:
`from` is drawn with `globalAlpha = 1-p` and `to` with `globalAlpha = p` over a cleared
transparent canvas. Premultiplied sums give color `(1-p)·from + p·to` but alpha
`p + (1-p)²` (never 1) — the old layer is attenuated twice and the layer is translucent.
Probe (`alpha: true` transparent canvas vs `alpha: false` opaque cleared canvas):

| p | min alpha (alpha:true) | mean luma alpha:true | mean luma alpha:false | ratio |
|---|---|---|---|---|
| 0.25 | 207 | 157.85 | 128.35 | 0.813 |
| 0.50 | 191 | 159.64 | 119.71 | 0.750 |
| 0.75 | 207 | 160.44 | 130.27 | 0.812 |

So in a normal player (opaque canvas) the fade darkens by up to 25%, and as a PNG/video
layer it is translucent with wrong un-premultiplied RGB. A correct crossfade should draw
`from` opaque and `to` at alpha `p` (or premultiply so `alpha_from + alpha_to = 1`), and
drive `p` with an eased curve. `flattenWhite` residuals (17–20 MAE) also show the fade
blend-space/easing needs calibration beyond the alpha fix.

#### 3.3 Push up (slide 3 → 4), declared `dir="u" spd="slow"`

- **Direction**: frame-by-frame composites show the new (magenta) slide entering from the
  bottom edge while the old (teal) slide is pushed upward — exactly our
  `drawPush(..., "u")` semantics (old translated by `-p·H`, new at `(p-1)·H`).
- **Progress**: p(t) fit via shifted-composite model (residual MAE 6–10, close to codec
  baseline). Linear fit rms 0.038 vs **smoothstep fit `t0=8.892 s, dur=0.895 s, rms=0.010`**;
  motion run spans 8.85–9.88 s. So "slow" here ≈ 0.9–1.0 s and eased in-out.
- Our push at matched progress: **mismatch 1.3–2.3%, MAE 7.5–10.1** (residual vs 1.46%
  static baseline is H.264 color shift and shifted-edge AA). Geometry is right; only the
  progress curve/timing is off: with our push driven by linear time over the fitted window
  (8.892–9.787 s), frame MAE becomes 70.9 at the 25% mark and 71.3 at the 75% mark (the
  moving boundary is ≈ 30–60 px away from PowerPoint's).

#### 3.4 Wipe (slide 4 → 5), declared `spd="slow"` (no `dir`)

- **Direction**: coarse old/new maps show old fully visible on the left and new revealed
  from the right edge moving left → OOXML default `dir=l`, matching our `drawWipe("l")`.
- **Soft edge**: per-column blend alpha (normalized to hold frames, median+box smoothed)
  ramps from 0 to 1 over a wide band that translates linearly:
  - 50%-point velocity **2,529 px/s**, linearity rms 4.5 px;
  - 10–90% feather **606.5 px = 47.4% of slide width** (linear ramp width ≈ 758 px = 59.2%);
  - fitted start/end **12.006 → 12.812 s = 806 ms** (linear progress, no easing);
  - synthetic soft-ramp model vs reference frames: MAE 7.3–11.1 (median 8.0 over 22 active
    frames), versus static-hold codec baseline ≈ 6–9 on this deck.
- Our hard-clipped wipe at matched progress: **mismatch 35.1–50.1%, MAE 28.6–30.1** at
  p = 0.24/0.49/0.74.

**Calibration**: implement wipe as a translating linear alpha ramp `alpha(x) =
clamp((x − (W − p·(W+F))) / F)` with ramp width `F ≈ 0.59·W` (or 10–90 feather ≈ 0.47·W),
duration ≈ 0.8 s for `slow`, linear progress, reveal from right for default `dir`.

### Timing summary (declared vs measured)

| Effect | Declared | Measured duration | Progress shape | Our current behaviour |
|---|---|---|---|---|
| checker | slow, p14:dur=2799 (animation.pptx) | ≈ 0.8–0.93 s (core settled ≈ 2.85 s) | 3D tile flip; timing not fitted | flat 2D mask, progress linear; p14:dur=2799 would take 2.8 s |
| morph | slow, p14:dur=2000 | 1.84–1.97 s | sequential: out ≈ 0.45 s, hold ≈ 0.5 s, in ≈ 1.0 s | overlapping crossfade over full p |
| fade | med, p14:dur=700 | 0.70–0.80 s motion (smoothstep 0.57–0.70 s) | ease-in-out (smoothstep-like) | linear progress; fade alpha bug |
| push | slow (no dur) | 0.90–1.0 s | ease-in-out (smoothstep fit 895 ms) | linear progress; `durationMs` undefined; playground hardcodes 1600 ms |
| wipe | slow (no dur) | 806 ms model (0.93 s incl. tails) | linear ramp translation, soft 59%-width edge | hard clip, linear progress; `durationMs` undefined |

---

## 4. Ranked calibration recommendations

Renderer/visual gaps (static + transitions):

1. **Fix `drawFade` alpha accumulation** (`render/canvas2d-transition.ts`): opaque `from` +
   `to` at alpha `p`, or premultiplied blend with `alpha=1`; verify on both `alpha:true`
   and `alpha:false` canvases. Then calibrate blend space/easing against the fade reference.
2. **Soft wipe**: replace hard clip with a translating linear-gradient band (≈ 59% width full
   ramp, 10–90% ≈ 47%); keep direction `l` = reveal from right.
3. **Morph unmatched-node schedule**: fade-outs early, background gap, fade-ins in the second
   half (see §3.1); don't crossfade both over the full duration.
4. **Checker**: reclassify as 3D tile-flip (not Tier 0 2D mask); either implement tile flip or
   mark `exact:false` so dashboards do not treat the flat grid as faithful.
5. **Static scene gaps** (biggest real-deck error first): `custGeom` path geometry;
   `blipFill` picture fills on shapes; WMF/EMF rasterization (or a documented unsupported
   list surfaced per slide); OLE `graphicFrame` placeholders; line `headEnd/tailEnd`
   arrowheads; `p:defaultTextStyle` font inheritance (slide 7 Times New Roman vs Arial).

Timing/semantics gaps:

6. **Default transition durations from `spd`**: populate `TransitionDescriptor.durationMs`
   for `slow/med/fast` when `p14:dur` is absent (measured: slow ≈ 0.8–0.9 s, med ≈ 0.7 s
   with `p14:dur`); stop hardcoding 1600 ms in players.
7. **Easing for transitions**: push and fade should receive an eased (smoothstep-style)
   progress; wipe should stay linear. The compositor API takes `progress`, so the player/export
   layer must compute it (or accept a duration + easing).
8. **Animation auto-play offset**: investigate the ≈ +0.15 s start shift (and ≈ 1.83 s
   effective duration) of the auto-played clickEffect in `CreateVideo`; if reproducible with
   a second fixture, offset auto-played click animations after transitions accordingly
   (or document that PowerPoint's video timing differs from the nominal timeline).

## 5. Caveats / limitations

- **H.264 bias**: `CreateVideo` output is yuv420p H.264; ffmpeg-extracted frames differ from
  PowerPoint's lossless PNG (`Slide.Export`) even on static holds — nearest-static MAE ≈ 6.1
  (teal checkerboard slides) and ≈ 9.3–9.4 (magenta checkerboard slides), with visible
  saturated-color shifts (teal `(21,96,130)` → ≈`(23,110,147)`; magenta `(160,43,147)` →
  ≈`(185,49,170)`). Reference-vs-ours MAE during transitions includes this baseline (e.g.
  push MAE 7.5–10 at 1.3–2.3% mismatch); progress fits use hold frames as endpoints to
  cancel it. This also limits how precisely our fade-blend math can be separated from codec
  color shifts.
- **Frame-grid timing**: PowerPoint encodes ≈ 30.30 fps while frames are resampled to a
  30 fps grid; timing estimates are ±17 ms plus codec smear at motion edges. Transition
  durations are estimates from fitted curves.
- **One fixture per effect**: transitions.pptx has alternating inverse checkerboards
  (great for alpha/edge fitting, poor for matched-object morph, gradient fills, real content).
  animation.pptx has a single clickEffect motion path. Conclusions on morph matched-node
  interpolation, "after previous" timing, text builds, and media are not covered.
- **Fonts** are whatever Chromium resolves from the local Windows font set; no webfonts are
  injected, so cross-machine static numbers on text-heavy slides may vary.
- **o09-performance** results mix several unsupported features; per-cause attribution is from
  diff inspection and scene warnings, not isolated single-variable decks.
- **how-we-refactor.pptx** could not be captured (PowerPoint open failure 0x80CB4204);
  its static/animation fidelity is unknown in this pass.
- **No WebGL2 / GPU transition path** was exercised; findings apply to Canvas2D compositing
  and the morph sampler.

## 6. Artifacts

- Scripts + README + this report: `benchmarks/com-fidelity/`.
- Metrics JSON: `results/static-animation.json`, `results/static-transitions.json`,
  `results/static-o09-performance.json`, `results/animation.json`, `results/transitions.json`.
- Generated `out/` (captures, videos, frames, our PNGs) and `tmp/` were removed after the
  pass; `POWERPNT` processes: none left running at end of run (`leftoverPOWERPNT=0` per
  capture; verified with `Get-Process POWERPNT`).
