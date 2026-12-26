# neoxml-renderer-webgpu

Optional **WGSL + WebGPU** transition shaders and a **deterministic headless
pixel-test harness** for neoxml, built on [`vgpu`](https://vgpu.sh) (`vgpu@0.7.1`,
node adapter via Dawn).

> **Not part of neoxml core.** `packages/neoxml` stays zero-dependency and
> never imports this package. Everything GPU- and `vgpu`-related lives here in
> `renderers/webgpu`, as an opt-in experiment / test bed.

## Why this package exists

The existing transition compositor in `packages/neoxml/src/transition/webgl2.ts`
is GLSL ES 3.00 and can only be exercised inside a browser with a WebGL2
context. This package ports the 2D fullscreen transition effects to WGSL and
runs them through `vgpu/node`: render into an offscreen render target, read RGBA
bytes back and assert on pixels — no browser, no screenshots, no eyeballing.
Every effect frame is a pure function of `(from, to, progress, dir, aspect)`,
so the pixel tests double as a regression baseline for the shader math.

The CPU reference implementations in `test/effects.test.ts` (fade / push / wipe)
and the qualitative probes (ripple / vortex) pin the exact same semantics as
the WebGL2 fragment shader in `packages/neoxml/src/transition/webgl2-shaders.ts`,
converted to vgpu's top-origin UV convention.

## Layout

```
renderers/webgpu/
  package.json            name: neoxml-renderer-webgpu, private, deps: vgpu@0.7.1 + @vgpu/wgsl@0.7.1
  src/
    index.ts              public exports
    effects.ts            effect sources, reflection/prepare, createEffect, renderEffectFrame
    patterns.ts           deterministic test-card frames (from / to)
    wgsl/
      fade.wgsl           crossfade
      push.wgsl           translate both slides along the motion direction
      wipe.wgsl           hard clip edge sweeping along the motion direction
      ripple.wgsl         expanding circular reveal with concentric wave distortion
      vortex.wgsl         radial swirl around the centre with crossfade
      pattern.wgsl        fixed-quadrant test card with a top-left orientation marker
  test/
    effects.test.ts       real WebGPU adapter pixel tests (skips cleanly without one)
    api.test.ts           source/reflection/helper tests + API on vgpu's mock adapter (no GPU)
  README.md
```

`@vgpu/wgsl` is pinned to the same `0.7.1` as `vgpu` because the public API
uses `prepareShader()` from `@vgpu/wgsl/prepare` directly. Bun's isolated
installer does not expose transitive dependencies, so it is an explicit
dependency.

## API

```ts
import { init, target } from "vgpu/node";
import {
  createEffect,
  createPatternTarget,
  renderEffectFrame,
  type EffectKind,
} from "neoxml-renderer-webgpu"; // or "../src/index.ts" inside the repo

const gpu = await init();
const from = createPatternTarget(gpu, { mode: "from" });
const to = createPatternTarget(gpu, { mode: "to" });
const out = target(gpu, { size: [64, 36] });

// Reusable effect bound to two inputs (borrowed; inputs stay alive after dispose()).
const fx = createEffect(gpu, "push", { from, to, direction: "l" });
fx.render(0.5, out);                      // update uniforms + draw, returns clamped progress
fx.render(0.75, out, { direction: "r" }); // per-frame override
fx.update({ progress: 0.25 }, out);       // uniforms only (then draw via fx.effect / frame pass)
fx.dispose();

// One-shot helper (creates, draws one frame, disposes).
renderEffectFrame(gpu, { kind: "fade", progress: 0.5, from, to, out });

// Shader sources / reflections.
const wgsl = loadEffectSource("ripple");        // raw WGSL string
const prepared = prepareEffectShader("ripple"); // reflected, frozen, cached per kind

const pixels = await out.color.read({ mipLevel: 0, region: "all" }); // RGBA bytes, row-major
gpu.dispose(); // stops Dawn polling so the process can exit
```

Exports from `src/index.ts`:

| Export | Purpose |
| --- | --- |
| `EffectKind`, `EFFECT_KINDS`, `isEffectKind` | `"fade" \| "push" \| "wipe" \| "ripple" \| "vortex"` |
| `Direction`, `DEFAULT_DIRECTION`, `normalizeDirection`, `directionVector` | `l/r/u/d` normalization and UV-space motion vectors |
| `clampProgress` | Clamp to 0..1; non-finite input collapses to 0 (same rule as core) |
| `loadEffectSource(kind)` | Raw WGSL read from `src/wgsl/<kind>.wgsl` |
| `prepareEffectShader(kind)` | `prepareShader()` reflection, cached and frozen per kind |
| `createLinearSampler(gpu)` | Clamp-to-edge linear sampler (the default) |
| `createEffect(gpu, kind, options)` | `TransitionEffect`: `{ kind, effect, shader, render, update, dispose }` |
| `renderEffectFrame(gpu, options)` | One-shot render into an output target |
| `createPatternTarget(gpu, { mode, size? })`, `loadPatternSource`, `preparePatternShader`, `DEFAULT_PATTERN_SIZE`, `PATTERN_MARKER_SIZE` | Deterministic 64x36 test cards used by the pixel tests |

`CreateEffectOptions`: `from`, `to` (a `Target` or `Texture`), optional
`direction` (default `"l"`), `aspect` (default: output target width/height at
draw time), `sampler`, `shader` (pre-prepared shader override), `label`.

### Shader contract

All five effect shaders share one binding layout and one uniform struct:

```wgsl
struct Params { progress: f32, dir: vec2f, aspect: f32 }

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var fromTex: texture_2d<f32>;
@group(0) @binding(2) var toTex: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f
```

- **`uv` is top-origin** (vgpu's fullscreen stage): `(0, 0)` is top-left, `v`
  grows downward. Sampling a source at `uv` reproduces it with no flip.
- **`params.dir`** is the screen-space motion vector in that same UV space:
  `l = (-1, 0)`, `r = (1, 0)`, `u = (0, -1)`, `d = (0, 1)`.
  (The WebGL2 renderer uses y-up vectors; `u`/`d` are negated here to keep the
  same on-screen motion.)
- `params.progress` is clamped both in JS (`clampProgress`) and in the shader.
- Input slides are composited over black (`rgb * a`) and the output is opaque
  alpha 1, matching the WebGL2 shader's `sampleOverBlack` semantics.
- No time, clock or frame counters are read: every frame is deterministic.

### Effect semantics

| Kind | Behaviour | Endpoints | Mid-frame |
| --- | --- | --- | --- |
| `fade` | Crossfade | `p=0` -> `from`, `p=1` -> `to` | `mix(from, to, p)` per texel |
| `push` | Both slides translate by one full frame along `dir` | exact `from` / `to` | `fromUv = uv - dir*p`, `toUv = fromUv + dir`; outside slides are black |
| `wipe` | Hard clip edge sweeping along `dir`, no translation | exact `from` / `to` | `l`: `u > 1-p`; `r`: `u < p`; `u`: `v > 1-p`; `d`: `v < p` reveals `to` |
| `ripple` | Expanding circular reveal centered on the frame with concentric wave displacement (uses `aspect`) | `p=0`: radius `-band` -> all `from`; `p=1`: radius `maxR+band` -> all `to` | radius `p*(maxR+2*band)-band`, `band=0.045`, wave `sin(r*34 - p*22)*0.035*sin(pi*p)` |
| `vortex` | Radial swirl around the centre with crossfade (uses `aspect`) | envelope `sin(pi*p)=0` -> exact `from` / `to` | falloff `1-smoothstep(0, maxR, r)`, rotation up to 3 rad, zoom up to 1.10, blend `smoothstep(0.15, 0.85, p)` |

The ripple and vortex formulas are ported unchanged from the WebGL2 branch
(only the UV origin differs, and both are radial so they are symmetric under
the y flip).

## Testing

From this directory:

```sh
bun test
```

From the repo root:

```sh
bun run test:shaders     # cd renderers/webgpu && bun test
bun run test             # neoxml core (unchanged, no dependency on this package)
bun run typecheck        # includes renderers/webgpu
```

The tests split into two files:

- `test/api.test.ts` — **no GPU needed.** Loads every `.wgsl` source, checks
  its bindings/structure, reflects it with `prepareShader()`, exercises the pure
  direction/progress helpers, and drives `createEffect` / `renderEffectFrame` on
  `vgpu/mock` (lifecycle, clamping, overrides, dispose errors).
- `test/effects.test.ts` — **real WebGPU adapter** via `vgpu/node`. Creates
  64x36 test cards with fixed quadrants and an 8x8 white top-left marker, then
  renders each effect at progress `0, 0.25, 0.5, 0.75, 1` and reads the RGBA
  bytes back:
  - endpoints: `p=0` equals `from` and `p=1` equals `to` **byte-for-byte**
    (0/255 tolerance) for all five effects;
  - `fade`: intermediate frames compared to a CPU linear mix reference
    (`+/-1/255` tolerance for float-to-unorm rounding on ties);
  - `push`: all four directions and all five progress steps compared to a CPU
    translation reference (exact; quarter steps on 64x36 are integer texel
    shifts), plus explicit midpoint-half and orientation-marker probes;
  - `wipe`: all four directions and all five progress steps compared to a CPU
    reveal reference (exact), step-by-step edge checks (`d` at `p=0.25` reveals
    rows 0..8 and clips at row 9), and exactly half the frame revealed at 0.5;
  - `ripple`: endpoints exact; intermediate frames differ from both inputs;
    inner probe `(24,12)` is mostly `from` at 0.25 and `to` at 0.5/0.75 while
    outer probe `(3,32)` stays `from` at 0.5; top-left marker stays white;
  - `vortex`: endpoints exact; intermediate frames differ from both inputs;
    at 0.5 the corners match the per-pixel midpoint composite (falloff is zero
    outside `maxR`) while >1500 of 2304 pixels deviate from it (swirl
    distortion); top-left marker stays white;
  - determinism: re-rendering the same effect/progress and rendering with a
    fresh effect instance produce byte-identical arrays;
  - clamping: `-0.001`, `-3`, `1.001`, `42`, `NaN`, `±Infinity` collapse to the
    matching endpoint (non-finite -> 0, matching core);
  - `renderEffectFrame`, `update()` + `effect.draw()`, per-frame direction and
    aspect overrides match effects configured up front.

### Requirements & CI behaviour

- A working WebGPU adapter is required for `test/effects.test.ts`. On this
  Windows machine `bunx vgpu doctor` reports `healthy` with the D3D12 adapter
  (Dawn downloads/uses its prebuilt binary; verified for both Bun and Node).
- **No adapter -> pixel tests skip, they do not fail.** The file catches
  `init()` errors, prints
  `[neoxml-renderer-webgpu] SKIPPING WebGPU pixel tests: ...` and registers the
  suite with `describe.skip`. `test/api.test.ts` still runs.
- On GPU-less Linux CI, install vgpu's portable software renderer once and the
  pixel tests run on it:

  ```sh
  npx vgpu install-software-renderer   # or: bunx vgpu install-software-renderer
  bunx vgpu doctor                     # expect: "verdict":"healthy"
  ```

- `gpu.dispose()` runs in `afterAll` so Dawn stops polling and Bun exits.
- Validate shaders statically without rendering:

  ```sh
  bunx vgpu check src/wgsl/fade.wgsl
  bunx vgpu check src/wgsl/push.wgsl
  bunx vgpu check src/wgsl/wipe.wgsl
  bunx vgpu check src/wgsl/ripple.wgsl
  bunx vgpu check src/wgsl/vortex.wgsl
  bunx vgpu check src/wgsl/pattern.wgsl
  ```

  Each prints reflection JSON with `"diagnostics":[]` and
  `"validation":{"attempted":true,"ok":true}`.

## Scope, limitations and follow-ups

- **Ported:** the five 2D fullscreen fragment effects — `fade`, `push`,
  `wipe`, `ripple`, `vortex` — with the same visual formulas and direction
  semantics as the WebGL2 renderer.
- **Not ported (still in WebGL2):** the 3D / mesh / camera effects (cube,
  doors, flip, prism, window, gallery, etc.) and the slide/3D vertex pipeline.
  Those need a `draw()` vertex-geometry path and projection/view uniforms;
  they are natural follow-up work but intentionally out of scope here.
- **Not a drop-in browser renderer yet.** `src/effects.ts` and
  `src/patterns.ts` read `.wgsl` files with `node:fs` and
  `import.meta.url`, which is fine for Bun/Node tests and scripts but not
  for a browser bundle. A browser renderer should pass a bundled `.wgsl`
  shader via `createEffect(..., { shader })` (or a Vite/webpack loader) or the
  package should grow a browser entry that embeds the WGSL strings.
- **WebGPU != WebGL2:** WGSL and GLSL are separate shader languages; this
  package does not run the WebGL2 shaders and the WebGL2 renderer does not run
  these. Browser WebGPU availability (and driver quality) still limits
  deploying this; the existing WebGL2 path remains the compatibility fallback.
- **Tolerances:** endpoints are byte-exact on the D3D12 adapter used here, but
  tests allow small tolerances where floating-point rounding can legally differ
  between GPUs (fade mixes `+/-1/255`, ripple/vortex probes `+/-2..3`,
  changed-pixel thresholds several times below observed values). The CPU
  reference comparisons for push/wipe assume the 64x36 fixture and quarter-step
  progress values, which make every shift an integer number of texels.
- **`vgpu` is young and adds dependencies** (Dawn native binary, `zod`,
  `pngjs`, etc.). It is isolated in this private workspace package so the core
  package's dependency-free install and publish story are unaffected. `vgpu`
  also uses an isolated `node_modules` linker here, hence the explicit
  `@vgpu/wgsl` dependency alongside `vgpu`.
- **Extra static deps:** `@types/bun` and `typescript` as devDependencies, same
  as the other workspace packages.
