# Animation, transitions, Morph & video — architecture

Goal: play and export PowerPoint animations/transitions with **high fidelity** while keeping
`SlideScene` renderer-agnostic. Slides stay vector scenes; video is either an embedded media
asset or an export format, never the document model.

> Status: core modules implemented (2026-12-24) — timeline parser, sampler, 2D transitions,
> Morph, WebGL2 pack and PowerPoint COM reference tooling. Playback/media/export slice
> merged (2026-12-27): `AnimationPlayer`, `SlideScene.media` extraction + `mediaAt` +
> `neoxml/media-dom`, fixed-fps `planExport` + `renderExportFrame`, and COM fidelity
> calibration pass 1. Applied calibration fixes + static fidelity + video exporter + player/media
> playground are merged (627 tests). Pass 3 (2026-12-28): gamma-aware Canvas2D fade
> (`drawFade` offscreen pixel blend), COM-calibrated speed defaults 1000/750/500 ms, and
> checker `p14:dur` namespace root cause, now fixed in `scene/build.ts` (parser only
> honors `dur` whose prefix resolves to the official p14 namespace in scope).
> Remaining: animation auto-play offset calibration,
> WebGL2 checker COM comparison, `custGeom`/WMF/EMF/OLE/effects.

## Pipeline

```
p:timing XML ──▶ SlideTimeline ──▶ sampleSlideAt(scene, timeline, timeMs) ──▶ effective SlideScene
p:transition ──▶ TransitionDescriptor ──▶ 2D compositor / Morph sampler / WebGL2 shaders
embedded media ──▶ MediaProvider + clock ─────────────────────────────────────┘
                                   │
                 live player (rAF, click steps) ── or ── fixed-fps export → encoder
```

All timing functions are **pure and deterministic**: callers pass explicit `timeMs` /
`progress`. No wall clock inside samplers or compositors; `requestAnimationFrame` only
drives a player clock that decides what `timeMs` to ask for.

## Transition tiers

| Tier | Meaning | Examples | Required renderer |
|---|---|---|---|
| 0 | 2D compositing / masks | cut, fade, push, wipe, split, cover/uncover, blinds, checkerboard, random bars, shape, wheel, dissolve | Canvas2D (clip + alpha + composite ops) |
| 1 | Vector / affine | morph, flip, pan, reveal, cube approximation (flat faces) | Canvas2D via transforms or scene sampling |
| 2 | 3D textured quads / projected geometry | cube, rotate, orbit, gallery, conveyor, ferris wheel, doors, window, prism, airplane, origami, prestige | WebGL2 / WebGPU / native GPU compositor |
| 3 | Fragment / distortion shaders | ripple, honeycomb, vortex, glitter, shred, fracture, peel off, page curl, crush, drape, curtains, wind, fall over | GPU fragment shaders |

**Fallback policy**

- Renderers declare capabilities: `{ maxTier, kinds?, fallback?: true }`.
- A requested effect that is not supported **never throws and never renders a blank
  frame**: fall back down to the nearest supported tier (Tier 3/2 → 1 morph if requested
  with scenes, else crossfade at Tier 0) and return `TransitionRenderResult.exact = false`
  with `warning`. A warning is also surfaced on the frame/scene so callers can display
  "unsupported transition".
- Canvas2D compositor targets Tier 0 exactly; Tier 1 approximations are optional and must
  be flagged `exact: false` when perspective is wrong. `cube` etc. on Canvas2D fall back
  to fade/crossfade, not a broken half-3D effect.
- GPU pack can implement Tier 2/3 shader effects; exactness vs PowerPoint is calibrated
  separately (see Fidelity).

## Renderer-agnostic contracts

Shared types live in:

- `packages/neoxml/src/animation/types.ts` — `SlideTimeline`, `AnimationTrack`,
  `TimelineStep`, values/keyframes.
- `packages/neoxml/src/transition/types.ts` — `TransitionTier`,
  `TransitionDescriptor`, `TransitionRequest`, `TransitionFrameSource`,
  `TransitionCapabilities`, `TransitionRenderResult`, `MorphResult`.

`SlideScene.timeline?: SlideTimeline` carries parsed animation data next to the static
scene (serializable JSON). Existing `SlideScene.transition`, `timing` summary, `actions`
and hyperlink metadata remain for compatibility and quick inspection.

### Transition descriptor

```ts
interface TransitionDescriptor {
  kind: string;          // normalized lower-case effect: "fade" | "push" | "morph" | "cube" ...
  tier: TransitionTier;  // classifier output
  speed?: string;
  durationMs?: number;
  direction?: string;
  option?: string;       // e.g. morph option "byObject" | "byWord" | "byChar"
  raw?: Record<string, string>;
}
```

`describeTransition(scene.transition)` returns `undefined` when there is no transition.
`classifyTransition(kind)` maps any OOXML effect local name (including `p159:morph` /
legacy names) to a tier; unknown names conservatively map to Tier 0 fallback fade with a
warning.

### Transition request / frame sources

```ts
interface TransitionFrameSource {
  width: number;
  height: number;
  image?: CanvasImageSource | OffscreenCanvas;      // pre-rendered slide texture (GPU path)
  draw?: (ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) => void; // 2D fallback
}
interface TransitionRequest {
  effect: TransitionDescriptor;
  progress: number; // 0..1
  width: number;
  height: number;
  from: TransitionFrameSource;
  to: TransitionFrameSource;
}
```

### Implemented APIs (per workstream)

- **2D compositor** `src/render/canvas2d-transition.ts`:
  `renderTransition2D(ctx, request, options?): TransitionRenderResult`.
  Implements Tier 0 effects with Canvas2D clip/mask/alpha/composite; handles resizing and
  DPR via manual clips; falls back to `fade` for Tier > 0 (or crossfade if unknown).
  `drawFade` blends mid-frames per pixel through `FADE_BLEND_GAMMA` (~1.6) using a
  reused offscreen scratch pair (`OffscreenCanvas` or DOM canvas) and the exported
  `blendFadeRgba` helper (256x256 lookup table, source-over alpha with alpha-weighted
  gamma mix). Caller transform/clip/`globalAlpha` are preserved and endpoints stay
  direct frame draws. Minimal/mock contexts, non-`source-over` composite modes and
  readback failures (tainted canvases) fall back to the linear sRGB opaque crossfade.
- **Morph** `src/transition/morph.ts`:
  `sampleMorphScene(fromScene, toScene, transition | option, progress): MorphResult`.
  Matches nodes by shape id → name → text/geometry heuristics; interpolates transform
  (position/size/rotation/flip), opacity, solid fill/lines; unmatched nodes crossfade in/out;
  text content differences fall back to alpha crossfade for the text node. Pure, returns
  an effective `SlideScene`, never mutates inputs. `MorphResult` includes match counts and
  whether fallback was used.
- **GPU pack** `src/transition/webgl2.ts`:
  `createWebGL2TransitionRenderer(canvas, options?) -> WebGL2TransitionRenderer` with
  `capabilities`, `render(request): TransitionRenderResult`, `dispose()`. Takes the two
  `TransitionFrameSource` frames into textures (drawing via `draw` to an offscreen 2D
  canvas when `image` is absent) and renders the transition with fragment/vertex shaders.
  Target set of shader effects: `cube`, `flip`, `doors`, `window`, `gallery`,
  `rotate`, `orbit`, `ripple`, `vortex`, plus `fade`/`push`/`wipe`/fallback. Any
  other effect falls back to crossfade with `exact: false`.
- **Deterministic WGSL shader test bed** `renderers/webgpu/`: optional separate
  package `neoxml-renderer-webgpu` (vgpu + `vgpu/node` Dawn) porting fade/push/wipe/
  ripple/vortex to WGSL and asserting fixed-progress frames by headless pixel readback
  (`bun run test:shaders`). Not part of `neoxml` core; skips cleanly without a GPU adapter.
- **Timeline parser** `src/animation/parse.ts`:
  `parseSlideTimeline(root, context?) : SlideTimeline` (also wired into
  `SceneBuilder.buildSlideInternal` → `scene.timeline`). Normalizes `p:timing` into
  absolute autoplay times + click-step metadata.
- **Sampler** `src/animation/sample.ts`:
  `sampleSlideAt(scene, timeMs, options?): SlideScene` (or
  `(scene, timeline, options)`; follow exported signature) — pure, returns an effective
  scene at the given time, holding final values after tracks end according to `fill`.
  Handles appear/disappear, fade/wipe/slide effects, motion paths, scale, rotate, color,
  generic attr/set tracks, delays, repeats, autoReverse, accel/decel and keyframes.
  Also optional click-step helper for manual playback.

### Animation semantics (contract)

- `AnimationTrack` targets one scene node id (cNvPr id matching scene node id). Text-build
  tracks carry `textBuild`; sampler may apply a whole-node approximation until text-range
  reveal ships, with a warning.
- `startMs` is absolute on the **automatic playback schedule** (what an exported video /
  autoplay sees). Click groups are chained by the parser so `timeMs` can sample the whole
  sequence; `steps[]` records click-group boundaries and trigger targets for interactive
  players.
- `durationMs`, `delayMs`, `repeatCount` (finite), `repeatDurMs`, `autoReverse`, `fill`
  (`hold`/`freeze`/`remove`), `accel`/`decel` (0..1 fractions) follow ECMA-376
  `p:cTn` semantics. Indefinite repeats are capped during sampling (document cap).
- Keyframe values: numbers for scalar attrs, `[r,g,b,a]`/RGBA-like arrays or strings for
  colors, `{x,y}` for positions. Motion paths are normalized to slide-fraction offsets
  `dx,dy` (1 = slide width/height) relative to the node's base position (parser converts
  `p:animMotion/@path` + `pathEditMode`/`origin`; unsupported path commands warn and
  skip that track).
- Easing: ECMA-376 keyframe formulas and accel/decel percentage curves; unsupported
  formulas fall back to linear and add a warning.
- Unsupported behaviors parse into tracks with `kind: "unknown"` (or skipped) and produce
  `SlideTimeline.warnings`; the sampler ignores unknown tracks without failing.

## Playback, media and video export

1. **Live player** (later layer): preload scene + timeline + fonts + media; rAF clock with
   drift correction; expose `play()`, `pause()`, `seek(ms)`, `next()` (advance click
   step), `previous()`; render static scene via `sampleSlideAt` then `renderSlide`.
2. **Slide transitions**: render outgoing/incoming effective frames to textures/offscreens
   at `t` (or export the whole timeline), build `TransitionRequest` with
   `progress = t / duration`, call the chosen compositor (WebGL2 when available, else
   Canvas2D fallback). Morph bypasses textures and uses `sampleMorphScene` then renders the
   sampled scene.
3. **Embedded media**: video/audio parts referenced by `p:video`/`p:audio` timing nodes
   and media rels. Inject a `MediaProvider` (frame lookup by time; audio scheduling).
   Live playback uses `<video>`/WebCodecs/WebAudio; offline export feeds decoded frames +
   mixed audio. Poster frame shows when paused/unsupported.
4. **Export**: fixed-step offline render at 30/60 fps (`t = frame / fps`), composite
   transitions/animations, feed frames to WebCodecs/ffmpeg + mux audio. Never record the
   live canvas in real time for canonical output. Keep slides as vector; video is output
   only.

## Fidelity strategy

PowerPoint's animation engine and shader transitions are proprietary; the OOXML spec
defines structure but not every default/easing ratio. Fidelity is therefore verified and
calibrated empirically:

1. **Model fidelity**: timeline parser coverage on public corpus (e.g. `Mouse Swift.ppsx`
   182 triggers / 44 motion paths, `HowWeRefactor.pptx` 38 animations,
   `transitions.pptx` morph/fade/push/wipe). Track parsed vs warned behaviors as corpus KPI.
2. **Numeric fidelity**: synthetic decks with known timings assert exact sampled
   transforms/opacity/colors at fixed `timeMs`.
3. **PowerPoint reference fidelity (COM)**: on a Windows machine with PowerPoint installed,
   [`benchmarks/powerpoint-ref/`](../benchmarks/powerpoint-ref/README.md) exports:
   - static slide PNGs via `Slide.Export`;
   - animation/transition reference video via `Presentation.CreateVideo` (fixed fps,
     default slide duration/timings), then extracts frames with ffmpeg;
   - metadata (slide count, size, video duration/fps).
   These references are **local/private QA artifacts** (PowerPoint is not redistributable
   / can't run in public CI); commit only small derived metrics or synthetic fixtures.
   Compare sampled/rendered frames at matching times with pixelmatch/SSIM, plus duration
   and advance timing. Use this loop to calibrate default easing, transition durations and
   Morph matching.
4. **Public CI**: synthetic known-geometry frame tests + our own snapshot regressions;
   corpus robustness/warning census. No claim of pixel parity for shader transitions.
5. **Capability honesty**: returns `exact: false` + warning on fallbacks; renderer can
   expose which kinds it supports.

### Pass 1 calibration results (2026-12-27)

Full evidence/commands: [`benchmarks/com-fidelity/REPORT.md`](../benchmarks/com-fidelity/REPORT.md).
Environment: PowerPoint 16.0 build 20326, Chromium 151, Bun 1.5, ffmpeg 4.2.3.

- **Static:** `animation.pptx` mean 0.44% strict (worst 0.87%); `transitions.pptx`
  1.46% on all 5 slides from 1-px checker AA only; `o09-performance.pptx` mean 15.6%
  (custGeom/blipFill/WMF/OLE/arrowheads unsupported). Found `p:defaultTextStyle`
  font inheritance bug: runs without `a:latin` should inherit defaultTextStyle (Times
  New Roman 24pt), not theme minor (Arial).
- **Animation:** `animation.pptx` motion-path pose is faithful but runs ~0.13–0.16s
  late vs nominal CreateVideo clock; declared checker `p14:dur` (2799ms) differs from
  observed (~0.8–0.93s settle 2.85s) and the checker is a 3D tile-flip, not a flat mask.
- **Transitions:**
  - **Fade:** alpha-accumulation bug found (both frames partially transparent); fixed on
    main (`4706609`, opaque outgoing + incoming at alpha=progress). Still to calibrate:
    PowerPoint easing (smoothstep fit) and non-linear blend space (gamma ≈1.6 helps).
  - **Push:** geometry/direction matches; PowerPoint uses smoothstep easing (~900ms fit).
  - **Wipe:** reveal is right→left (`dir=l`), with a soft ~59%-width ramp, linear
    ~806ms — current hard clip is too sharp; `spd=slow` defaults ≈0.8–0.9s (not 1.6s).
  - **Morph:** PowerPoint sequences unmatched nodes (old-only out early, hold, new-only
    in over second half); current full-range crossfade differs. Declared 2000ms measured
    ~1.84–1.97s.
- **Calibration applied (2026-12-27, second batch):**
  - `describeTransition` now fills speed defaults (pass 2: 800/500/250 ms; recalibrated
    in pass 3 to COM-exact `slow=1000ms / med=750ms / fast=500ms`);
    fade/push use smoothstep; wipe uses a 59%-width soft linear-gradient mask; fade draws
    opaque outgoing + incoming overlay; checker reclassified Tier 2 and rendered as a 3D
    tile-flip in `neoxml/webgl2`; Morph unmatched nodes follow the measured sequential
    schedule (exit smoothstep 0–25%, hold, enter ease-out from 49–100%).
  - Static: `p:defaultTextStyle` now outranks master `otherStyle`; line arrowheads
    (`a:headEnd`/`a:tailEnd`) rendered; shape `a:blipFill` renders via `imageFill` (stretch).
    `o09-performance.pptx` mean mismatch 15.64% → **14.46%** (MAE 19.96 → 17.99; slide 7
    23.86% → 13.19%, slide 10 23.88% → 22.51%).
  - Harness Playfair Display Semibold font mapping fixed from 600 to embedded 400/900:
    slide 48 mismatch 2.491% → **1.851%**.
- **Pass 2 verification (2026-12-27):** see [`REPORT-pass2.md`](../benchmarks/com-fidelity/REPORT-pass2.md).
  Morph mismatch at the mid-transition samples dropped from 50-88% to **2-12%**
  (MAE 9-14); opaque fade fixed (min alpha 255, luma ratio 1.00) with fade mismatch
  90/86/73% -> 50/56/45% and MAE 24-28 (blend-space residual); push matched-progress
  unchanged at 1.3-2.3% mismatch / MAE 7.5-10.1; soft wipe MAE 29-30 -> **14-19**
  (synthetic ramp model 7-11); `o09-performance.pptx` 15.64% -> **14.46%**.
  The COM analyzer now inverts our smoothstep easing for `pFit` comparisons (`pRawFit`).
- **Pass 3 verification (2026-12-28):** see [`REPORT-pass3.md`](../benchmarks/com-fidelity/REPORT-pass3.md).
  Canvas2D `drawFade` now applies the ~1.6 gamma blend per pixel when offscreen surfaces
  are available: fade 2->3 mismatch at pFit 0.252/0.522/0.772 dropped from
  49.6/55.9/45.2% to **48.33/3.05/1.51%** and MAE 27.2/28.3/24.4 to
  **18.5/19.0/18.0** (alpha probe still min alpha 255 / luma ratio 1.00; morph, push and
  wipe unchanged). `TRANSITION_SPEED_DURATIONS` recalibrated to COM
  `SlideShowTransition.Duration` exact defaults **slow 1000 / med 750 / fast 500 ms**
  (pass-2 800/500/250 came from active-progress fits). Checker duration mystery solved:
  the vendored `animation.pptx` binds `p14:dur="2799"` to the wrong namespace
  (`.../2007/7/12/main`), which PowerPoint ignores in favor of `spd="slow"` (1.0 s,
  observed ~0.93 s). Re-binding to the official `http://schemas.microsoft.com/office/powerpoint/2010/main`
  makes PowerPoint report Duration 2.799 s and lengthens `CreateVideo` output by 1.78 s,
  confirming Checker honors valid `p14:dur`; do not special-case checker in
  `describeTransition`.
- **p14:dur namespace fix (follow-up applied):** `parseTransition` in
  `packages/neoxml/src/scene/build.ts` now resolves the `dur` attribute prefix through the
  xmlns declarations in scope (slide root → `mc:AlternateContent` → Choice/Fallback →
  `p:transition`) with `attrWithNamespace`/`resolveNamespacePrefix` from
  `src/xml/parse.ts`, accepting only the official
  `http://schemas.microsoft.com/office/powerpoint/2010/main` URI. Wrong-namespace or
  unprefixed `dur` is ignored, so `animation.pptx` leaves `durationMs` undefined and
  `describeTransition` applies the `spd="slow"` default (1000 ms); re-binding the fixture
  to the official namespace still yields 2799 ms, and alternate prefixes bound to the
  official URI work.
- **Still open for fidelity:** animation autoplay +0.15s offset investigation; WebGL2 checker COM frame comparison;
  fade early-sample residual/pFit; `custGeom` freeform geometry; WMF/EMF decoding; OLE
  frames; shadows/glow `effectLst`; blipFill tile/fillRect; unsupported preset geometries.

## Workstreams / file ownership

| Workstream | Branch/worktree | Owns |
|---|---|---|
| Timeline parser | `feat/timeline` | `src/animation/types.ts` (owner), `src/animation/parse.ts`, `src/scene/build.ts` integration, `test/timeline.test.ts` |
| Animation sampler | `feat/animation-sample` | `src/animation/sample.ts`, `src/animation/easing.ts`, `test/animation-sample.test.ts` |
| 2D transitions | `feat/transitions-2d` | `src/transition/describe.ts`, `src/render/canvas2d-transition.ts`, `test/transition2d.test.ts` |
| Morph | `feat/morph` | `src/transition/morph.ts`, `test/morph.test.ts` |
| WebGL2 pack | `feat/webgl2-transitions` | `src/transition/webgl2.ts`, `src/transition/webgl2-shaders.ts`, `test/webgl2-transition.test.ts` (optional browser check) |
| PowerPoint COM refs | `feat/powerpoint-ref` | `benchmarks/powerpoint-ref/**` |

Shared contracts (`src/animation/types.ts`, `src/transition/types.ts`) are frozen at the
start; additions must be optional and reported. Exports from `src/index.ts` /
`src/canvas2d.ts` / package.json are integrated by the main thread at merge time.

## Milestones

1. ~~Contracts + docs + worktrees~~ (done: `5cf731c`).
2. ~~Timeline parser + sampler + 2D transitions + Morph + WebGL2 + COM ref tooling~~ (done).
3. ~~Merge, public exports, corpus run + synthetic tests~~ (done: 530 tests, corpus 47 ok / 2 expected unsupported; timeline tracks reported per fixture).
4. Player in harness (scrubber, play/pause, click-step advance) + Capability negotiation wiring.
5. Media provider (video/audio) + fixed-fps export (WebCodecs/ffmpeg).
6. PowerPoint COM calibration loop: capture reference frames/videos with `bun run ref:powerpoint`,
   diff against `sampleSlideAt` / transition renderers; tune defaults/easing; publish which
   effects are approximate.
