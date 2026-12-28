# PowerPoint COM fidelity calibration - pass 3

**Scope**: follow-up pass on `feat/fidelity-pass3` (base `af5e35b`) covering the two
highest-value open items from [pass 2](./REPORT-pass2.md): gamma-aware fade compositing in
Canvas2D and the checker transition duration discrepancy. Transition slice re-captured and
re-analyzed against the same desktop PowerPoint COM references.

**Date**: 2026-12-28. **Commit measured**: `feat/fidelity-pass3` working tree on `af5e35b`.

## Environment and reproduction

Same environment as [pass 1](./REPORT.md) / [pass 2](./REPORT-pass2.md): PowerPoint 16.0
build 20326, Chromium 151.0.7922.34, Bun 1.5.0, ffmpeg 4.2.3. Reproduce:

```bash
bun install --cwd benchmarks/com-fidelity
bun run benchmarks/com-fidelity/run-all.ts --fixture transitions
```

`out/transitions/` was removed after the pass; updated derived metrics are under
`results/` (`transitions.json`). Static fidelity code was not changed in this pass; the
re-captured `transitions.pptx` static slice stayed at 1.46% mismatch / MAE 0.32.

## Headline results: pass 2 -> pass 3

| Slice | Metric | Pass 2 | Pass 3 |
|---|---|---:|---:|
| Fade 2->3 | mismatch at pFit=0.252 / 0.522 / 0.772 | 49.6 / 55.9 / 45.2% | **48.33 / 3.05 / 1.51%** |
| Fade 2->3 | MAE at pFit | 27.23 / 28.25 / 24.42 | **18.50 / 18.96 / 17.97** |
| Fade 2->3 | pTime MAE | 27.55 / 27.76 / 24.42 | **18.03 / 19.28 / 17.97** |
| Fade 2->3 | alpha probe: min alpha / luma ratio | 255 / 1.00 | 255 / 1.00 (unchanged) |
| Morph 1->2 | mismatch at p=0.09/0.26/0.49/0.75/0.89 | 12.0 / 5.5 / 4.7 / 3.7 / 2.2% | unchanged |
| Push 3->4 | matched-progress mismatch / MAE | 1.42 / 1.27 / 2.26% ; 7.5 / 8.1 / 10.1 | unchanged |
| Wipe 4->5 | mismatch at p=0.24/0.49/0.74 | 27.2 / 37.0 / 22.9% | unchanged |
| Wipe 4->5 | MAE at p | 16.5 / 18.9 / 14.4 | unchanged |
| Checker | declared vs PowerPoint effective duration | 2799 ms vs ~0.93 s | **root cause found: wrong `p14` namespace** (see §3) |
| Speed defaults | `spd` -> duration | slow 800 / med 500 / fast 250 ms | **slow 1000 / med 750 / fast 500 ms** (COM exact) |

## 1. Gamma-aware Canvas2D fade

`drawFade` in `packages/neoxml/src/render/canvas2d-transition.ts` now blends per pixel
through the calibrated `FADE_BLEND_GAMMA = 1.6` transfer whenever offscreen 2D surfaces
are available:

- Both frames are drawn at logical size into a reused pair of scratch canvases
  (`OffscreenCanvas` preferred, DOM `canvas` fallback; created lazily at call time, no DOM
  access at import). The pair is cached per size with `willReadFrequently: true`.
- `blendFadeRgba(from, to, out, progress, gamma)` is exported; opaque pixels use a
  256x256 lookup table built once per (progress, gamma) via the same channel formula as
  `fadeGammaBlendChannel`, while semi-transparent pixels use source-over alpha and an
  alpha-weighted gamma mix (`weight = srcA / outA`; exact linear source-over at
  `gamma = 1`). Output is written in place into the `from` ImageData.
- The blended image is composited with one `drawImage` under the caller's current
  transform, clip and `globalAlpha`, wrapped in save/restore. Endpoints (`p <= 0`,
  `p >= 1`) remain direct frame draws.
- Fallbacks: minimal/mock contexts (no DOM/OffscreenCanvas), non-`source-over` composite
  modes, or readback failures (e.g. tainted cross-origin frames) use the existing opaque
  linear sRGB crossfade. Draw callbacks are supported by rendering them into the scratch
  surface.
- Cost: per 1280x720 mid-fade frame, two `getImageData` reads + one `putImageData` +
  ~65k-op lookup-table build + ~920k-pixel lookup loop. The pure JS blend measured
  ~6.9 ms/frame with a fresh progress table (~5.0 ms when the table is cached) on this
  machine; browser readback/upload adds the rest. Offline export is comfortable; live
  60 fps playback will feel the readback on large slides. No scratch canvases are
  reallocated after the first frame at a given size.

### Fade 2->3 results

Matched progress (inverse-smoothstep raw progress) at pFit = 0.252 / 0.522 / 0.772:

| Metric | Pass 2 linear sRGB | Pass 3 gamma 1.6 |
|---|---:|---:|
| RGBA mismatch | 49.6 / 55.9 / 45.2% | **48.33 / 3.05 / 1.51%** |
| RGBA MAE | 27.23 / 28.25 / 24.42 | **18.50 / 18.96 / 17.97** |
| pTime MAE | 27.55 / 27.76 / 24.42 | **18.03 / 19.28 / 17.97** |
| flattenWhite / flattenBlack MAE | 27.2 / 28.3 / 24.4 | 18.50 / 18.96 / 17.97 |

The alpha probe stays opaque on both `alpha:true` and `alpha:false` canvases (min alpha
255, luma ratio 1.00 at p = 0.25/0.5/0.75). Mid/late mismatch collapses from ~45-56% to
1.5-3%; the residual MAE 18-19 is above the pass-1 synthetic ~10-12 estimate, which did
not include the progress-fit/H.264 color bias of the actual frame comparison (static
holds on this deck already sit at MAE 6-9 from codec shift). The early sample keeps higher
mismatch (48.3%) at similar MAE, consistent with pFit uncertainty near the start of the
eased curve. Further gains would need fitting p and gamma per frame or matching
PowerPoint's color conversion, not just a different global gamma.

## 2. Other transitions (unchanged)

Morph, push and wipe numbers match pass 2 exactly (same capture, unchanged renderers):

- Morph 1->2: mismatch 11.96 / 5.52 / 4.72 / 3.71 / 2.19%, MAE 14.23 / 10.44 / 9.20 /
  12.15 / 11.48.
- Push 3->4: matched-progress mismatch 1.42 / 1.27 / 2.26%, MAE 7.54 / 8.13 / 10.06;
  pTime MAE 15.75 / 8.13 / 17.96 (fitted smoothstep 895 ms).
- Wipe 4->5: mismatch 27.18 / 37.02 / 22.87%, MAE 16.54 / 18.90 / 14.40; synthetic
  soft-ramp model 7.28 / 11.08 / 7.98; model duration 806 ms.

## 3. Checker duration discrepancy: root cause found

The pass-1/pass-2 puzzle (declared `p14:dur="2799"` vs observed ~0.93 s) is a **namespace
bug in the fixture**, not PowerPoint ignoring `p14:dur` for checker:

- `benchmarks/fixtures/vendored/openxml-sdk/animation.pptx` slide 2 declares
  `xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2007/7/12/main"` on its
  `mc:Choice`/`p:transition` (and on creationId), while the official p14 namespace is
  `http://schemas.microsoft.com/office/powerpoint/2010/main` (as used by
  `transitions.pptx`).
- PowerPoint 16 ignores `dur` bound to the wrong namespace and falls back to
  `spd="slow"`. Direct COM query on the fixture: `SlideShowTransition.Speed = 1`,
  `Duration = 1` s (slot observed motion window 2.05-2.98 s = 0.933 s).
- Re-zipping a temp copy with only the namespace URI replaced by the official
  `.../2010/main` makes PowerPoint report `Duration = 2.799` s. `CreateVideo` on that
  temp copy renders 6.897 s vs 5.115 s for the original (+1.782 s, matching
  2.799 - 1.0 s). So Checker honors `p14:dur` when the namespace is valid.
- `transitions.pptx` uses the official namespace: COM reports `Duration = 2.0` for
  morph (`p14:dur=2000`), `0.7` for fade (`p14:dur=700`), and `1.0` for push/wipe
  (`spd="slow"`, no dur).

### Follow-up needed (outside this slice's file ownership)

`parseTransition` in `packages/neoxml/src/scene/build.ts` reads `dur` with
`attrNS(el, "dur")`, which matches any namespace prefix by local name. It therefore
populates `SceneTransition.durationMs = 2799` for `animation.pptx`, unlike PowerPoint.
Fix: make the dur lookup namespace-aware and accept only the official p14 namespace
(`http://schemas.microsoft.com/office/powerpoint/2010/main`, optionally also checking
`mc:Choice Requires="p14"` context). Until then the fixture's checker descriptor stays
2799 ms despite PowerPoint using 1.0 s. Do **not** special-case checker in
`describeTransition`: PowerPoint does honor `p14:dur` for checker with a valid namespace.

## 4. Speed (`p:transition/@spd`) defaults calibrated

Direct COM `SlideShowTransition.Duration` queries on temporary decks with the effect
element unchanged but `p14:dur` removed / `spd` varied give exact defaults:

| `spd` | Pass 2 (active-progress fit) | Pass 3 (COM Duration) |
|---|---:|---:|
| `slow` | 800 ms | **1000 ms** |
| `med` | 500 ms | **750 ms** |
| `fast` | 250 ms | **500 ms** |

`TRANSITION_SPEED_DURATIONS` in `packages/neoxml/src/transition/describe.ts` is updated to
1000/750/500 and the transition/export plan tests follow. This also makes the
checker's observed ~0.93-1.0 s window line up with the default `slow` duration.

## Remaining calibration queue

1. Fix namespace-aware `p14:dur` parsing in `scene/build.ts` (above); then re-run the
   animation slice (expected checker descriptor durationMs 1000, observed ~0.93 s).
2. WebGL2 checker COM frame comparison (renderer exists; harness still compares Canvas2D
   fade fallback).
3. Fade early-sample pFit and residual MAE 18-19 investigation (per-frame p fit / H.264
   color bias).
4. Animation autoplay timing offset (~+0.13-0.16 s).
5. Wipe residual (soft-ramp model vs direct H.264-biased comparison).
6. Static: `custGeom`, WMF/EMF, OLE frames, `effectLst`, blipFill tile/fillRect.
