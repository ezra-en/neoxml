// Optional browser/Canvas2D helpers: scene renderer, image decoding store and
// canvas-backed text measurer. Kept out of the core entry so `neoxml` stays
// platform-agnostic and DOM-free at import time.
export * from "./render/canvas2d.ts";
export * from "./render/canvas2d-transition.ts";
export * from "./export/canvas2d-export.ts";
export * from "./render/images.ts";
export * from "./layout/measure.ts";
