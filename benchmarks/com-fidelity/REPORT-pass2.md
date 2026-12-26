# PowerPoint COM fidelity calibration - pass 2

**Scope**: re-run the [pass 1 harness](./REPORT.md) on `main` after the calibration and
static-fidelity batch (transition easing/durations/soft wipe, Morph sequential schedule,
`defaultTextStyle`, arrowheads, shape `blipFill`, WebGL2 checker) and measure the result
against the same desktop PowerPoint COM references.

**Date**: 2026-12-27. **Commit measured**: `a31d3a4` (plus harness fix below).

## Environment and reproduction

Same environment as [pass 1](./REPORT.md): PowerPoint 16.0 build 20326, Chromium
151.0.7922.34, Bun 1.5.0, ffmpeg 4.2.3. Re-run with
`bun install --cwd benchmarks/com-fidelity` then
`bun run benchmarks/com-fidelity/run-all.ts` (or `--reuse` with existing captures).
`out/` artifacts were removed after the pass; derived metrics are committed under
`results/`.

### Harness fix in this pass

`analyze-transitions.ts` now accounts for the calibrated renderer applying smoothstep
easing internally to `fade`/`push`. Matched-progress comparisons pass the raw timeline
progress `pRawFit = inverseSmoothstep(pFit)` (stored as `pRawFit` in the result JSON) so
the rendered frame sits at the reference's fitted progress `pFit`. Without this, the
renderer was eased twice and push/fade matched-progress numbers were invalid (push
regressed to 50% mismatch / MAE 72-80). Wall-clock comparisons (`pTime`) still pass raw
timeline progress, as a player does. Results JSON now also carries `pRawFit`.

## Headline results: pass 1 -> pass 2

| Slice | Metric | Pass 1 | Pass 2 |
|---|---|---:|---:|
| Static `animation.pptx` | mean strict mismatch / MAE | 0.44% / 0.79 | 0.44% / 0.79 |
| Static `transitions.pptx` | mean strict mismatch / MAE | 1.46% / 0.32 | 1.46% / 0.32 |
| Static `o09-performance.pptx` | mean strict mismatch | 15.64% | **14.46%** |
| Static `o09-performance.pptx` | mean structural mismatch | 14.58% | **13.45%** |
| Static `o09-performance.pptx` | mean MAE | 19.96 | **17.99** |
| Morph 1->2 | mismatch at p=0.09/0.26/0.49/0.75/0.89 | 50.5 / 88.6 / 87.9 / 49.3 / 3.8% | **12.0 / 5.5 / 4.7 / 3.7 / 2.2%** |
| Morph 1->2 | MAE at same samples | 31.7 / 67.9 / 58.5 / 19.8 / 12.5 | **14.2 / 10.4 / 9.2 / 12.2 / 11.5** |
| Fade 2->3 | mismatch at pFit=0.25/0.52/0.77 | 90.8 / 85.7 / 73.1% | **49.6 / 55.9 / 45.2%** |
| Fade 2->3 | MAE at pFit | 28.4 / 34.2 / 30.7 | **27.2 / 28.3 / 24.4** |
| Fade 2->3 | mid-fade min alpha / luma ratio (alpha:true vs false) | 191-207 / 0.75-0.81 | **255 / 1.00** |
| Push 3->4 | matched-progress mismatch / MAE | 1.42 / 1.27 / 2.26% ; 7.5 / 8.1 / 10.1 | 1.42 / 1.27 / 2.26% ; 7.5 / 8.1 / 10.1 |
| Wipe 4->5 | mismatch at p=0.24/0.49/0.74 | 35.1 / 50.1 / 36.3% | **27.2 / 37.0 / 22.9%** |
| Wipe 4->5 | MAE at p | 30.1 / 28.6 / 29.6 | **16.5 / 18.9 / 14.4** |
| Animation `animation.pptx` | motion-path timing fit | starts 3.162 s, rms 25.6 ms | unchanged (not calibrated in this batch) |
| Checker | observed vs declared duration | ~0.93 s vs 2799 ms | unchanged (Canvas2D falls back; WebGL2 checker is separate) |

## 1. Static fidelity

`animation.pptx` (2 slides) and `transitions.pptx` (5 slides) are unchanged: 0.44% /
MAE 0.79 and 1.46% / MAE 0.32. The 1.46% on `transitions.pptx` is still only the 1-px
checkerboard grid AA.

`o09-performance.pptx` (11 slides, 960x720): mean mismatch **14.46%** (was 15.64%),
median 13.19%, worst 22.51% (slide 10); mean structural **13.45%** (was 14.58%); mean
MAE **17.99** (was 19.96), worst MAE 26.13 (slide 6, WMF).

| Slide | Pass 1 mismatch / MAE | Pass 2 mismatch / MAE | Structural | Main remaining gap |
|---:|---|---|---|---|
| 1 | 15.83% / 20.89 | 15.83% / 20.89 | 15.57% | `custGeom` |
| 2 | 10.74% / 16.98 | 10.74% / 16.98 | 10.09% | `custGeom` |
| 3 | 15.86% / 19.57 | 15.86% / 19.57 | 15.81% | `custGeom`, OLE frame |
| 4 | 9.26% / 11.59 | **9.11% / 11.07** | 9.00% | `custGeom`, OLE frame; font inheritance fixed |
| 5 | 11.23% / 17.46 | 11.23% / 17.46 | 10.86% | `custGeom`, OLE frame |
| 6 | 20.21% / 26.13 | 20.21% / 26.13 | 19.84% | `custGeom`, missing `image8.wmf` |
| 7 | 23.86% / 28.03 | **13.19% / 12.20** | 9.91% | `custGeom`; `defaultTextStyle` + shape `blipFill` fixed |
| 8 | 12.65% / 16.13 | 12.68% / 16.20 | 11.68% | `custGeom`, `bentConnector2`, `effectLst`; arrowhead now drawn |
| 9 | 13.87% / 19.77 | **13.18% / 19.28** | 11.76% | `custGeom`, `bentConnector4` |
| 10 | 23.88% / 22.54 | **22.51% / 17.88** | 20.62% | `custGeom`; arrowheads now drawn |
| 11 | 14.67% / 20.51 | **14.47% / 20.22** | 12.85% | `custGeom`, `effectLst` |

Fixed by this batch: `p:defaultTextStyle` precedence (slide 7 captions inherit Times New
Roman 24 pt instead of Arial), line arrowheads (`a:headEnd`/`a:tailEnd`, slides 8/10),
and shape `a:blipFill` image fills (slide 7). Slide 8's +0.03 pt mismatch is the newly
drawn arrowhead differing slightly from PowerPoint's AA.

Still dominant: `custGeom` on all 11 slides, undecoded WMF (slide 6), OLE frames
(slides 3-5), `effectLst` shadows/glow (8/11), unsupported preset geometries, blipFill
tile/fillRect.

## 2. Transition slice (`transitions.pptx`)

### Morph 1->2: calibrated schedule verified

Measured reference unchanged: fade-out ~0.48 s smoothstep, background hold ~0.5 s,
fade-in ~0.9-1.0 s fast-start, effective span ~1.84-1.97 s. Our calibrated sequential
schedule now scores:

| t (s) | pTime | Pass 1 mismatch / MAE | Pass 2 mismatch / MAE |
|---:|---:|---|---|
| 2.200 | 0.092 | 50.5% / 31.7 | **11.96% / 14.23** |
| 2.500 | 0.255 | 88.6% / 67.9 | **5.52% / 10.44** |
| 2.933 | 0.491 | 87.9% / 58.5 | **4.72% / 9.20** |
| 3.400 | 0.746 | 49.3% / 19.8 | **3.71% / 12.15** |
| 3.667 | 0.891 | 3.8% / 12.5 | **2.19% / 11.48** |

The residual MAE 9-14 is largely H.264 color bias and matched-node differences (3 matched
nodes; the fixture warns matched nodes differ in kind and switch at midpoint). The
full-range crossfade error in the middle of the transition (88% mismatch) is gone.

### Fade 2->3: opaque compositing fixed; blend space still open

The alpha-accumulation bug is fixed: the probe now reports min alpha channel **255** at
p=0.25/0.5/0.75 and identical luma on `alpha:true` and `alpha:false` canvases
(157.68 / 158.77 / 159.91, ratio **1.00**; pass 1 was 207/191/207 and 0.75-0.81).

With matched progress (inverse-eased raw progress) at pFit=0.252/0.522/0.772, mismatch is
**49.6 / 55.9 / 45.2%**, MAE **27.23 / 28.25 / 24.42** (pass 1: 90.8 / 85.7 / 73.1%,
MAE 28.4 / 34.2 / 30.7). Wall-clock pTime MAE is 27.55 / 27.76 / 24.42. The remaining
error is the uncalibrated blend space: Canvas2D composites in sRGB while PowerPoint's
mid-fade colors are consistent with a gamma ~1.6 mix (pass 1 report section 3.2; gamma
reduces residual to ~10-12). `fadeGammaBlendChannel` is exposed for software/native
pipelines; Canvas2D still does linear sRGB crossfade.

### Push 3->4: easing calibrated

Matched-progress comparison is back to the pass-1 geometric floor: mismatch
**1.42 / 1.27 / 2.26%**, MAE **7.54 / 8.13 / 10.06** at pFit = 0.264 / 0.490 / 0.768
(rendered via raw pRawFit 0.337 / 0.493 / 0.687). At raw wall-clock pTime
(0.344 / 0.493 / 0.679) MAE is **15.75 / 8.13 / 17.96**: the measured fit is
smoothstep over ~895 ms starting ~8.892 s, while our default is 800 ms; the residual at
the quarter/three-quarter frames is timing skew, not geometry.

### Wipe 4->5: soft ramp implemented, residual smaller

Reference model: `dir=l` (right -> left), 10-90% feather ~607 px (~47% of width),
full ramp ~758 px (~59%), linear, ~806 ms. Our soft linear-gradient wipe now scores:

| t (s) | p | Pass 1 (hard clip) mismatch / MAE | Pass 2 (soft ramp) mismatch / MAE | Synthetic soft-ramp model MAE |
|---:|---:|---|---|---:|
| 12.200 | 0.240 | 35.1% / 30.07 | **27.18% / 16.54** | 7.28 |
| 12.400 | 0.488 | 50.1% / 28.57 | **37.02% / 18.90** | 11.08 |
| 12.600 | 0.737 | 36.3% / 29.58 | **22.87% / 14.40** | 7.98 |

The synthetic model (old/new video hold frames + linear ramp) fits PowerPoint's own
frames at median MAE 7.97 across 22 active frames, so the ramp geometry itself is well
matched. The direct ours-vs-reference MAE still includes the H.264 color bias between our
exact static endpoints and the video's shifted colors, plus ramp/AA/color-space detail;
it is not comparable one-for-one with the hold-frame model.

## 3. Animation slice (`animation.pptx`)

Unchanged by this batch (no animation timing work was merged):

- Motion path pose is faithful; timing is still offset: best local time =
  1096.1 * tRef - 3466.2, start 3.162 s, effective ~1.83 s, rms 25.6 ms. Key-frame
  mismatch/MAE: 18.43%/15.22 at t=3.25; 21.19%/21.13 at t=3.5; 13.33%/9.63 at t=4.25;
  1.85%/1.73 at t=5.0. End state 1.85-1.97% mismatch.
- Checker: declared `spd=slow p14:dur=2799`, observed motion window ~0.93 s
  (2.05-2.98 s). The COM analyzer still only renders Canvas2D (where checker is Tier 2
  and falls back to fade); the WebGL2 3D tile-flip checker is verified separately by
  `neoxml/webgl2` tests, not by this frame comparison.

## Remaining calibration queue

1. Canvas2D fade blend space (~gamma 1.6) to reduce fade mid-frame residual from MAE
   24-28 toward the ~10-12 gamma-fit floor.
2. Animation autoplay timing offset (~+0.13-0.16 s) - needs a second fixture with an
   "after previous" motion to separate PowerPoint auto-advance from video timing.
3. Transition default timing: push measured ~895 ms vs `slow=800`; checker declared
   `p14:dur=2799` vs observed ~0.93 s - decide whether explicit `p14:dur` should be
   honored for checker / whether slow should move toward 900 ms.
4. Wipe residual: quantify our soft ramp against our own endpoints (or color-corrected
   reference) to separate ramp/AA error from codec bias; check gradient banding.
5. Static: `custGeom` freeform geometry, WMF/EMF decoding, OLE frames, `effectLst`
   shadows/glow, blipFill tile/fillRect, unsupported preset geometries.
6. Checker COM comparison: render the WebGL2 tile-flip checker in the browser harness and
   compare against the reference checker frames.
