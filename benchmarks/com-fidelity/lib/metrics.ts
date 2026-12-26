// PNG pair metrics for PowerPoint-COM-vs-neoxml frame comparison.
import { readFileSync } from "node:fs";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";

export interface DecodedPng {
  width: number;
  height: number;
  data: Buffer;
}

export function decodePng(input: Buffer | string): DecodedPng {
  const buf = typeof input === "string" ? readFileSync(input) : input;
  const png = PNG.sync.read(buf);
  return { width: png.width, height: png.height, data: png.data };
}

export function decodePngDataUrl(dataUrl: string): DecodedPng {
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return decodePng(Buffer.from(b64, "base64"));
}

export interface CompareOptions {
  /** pixelmatch per-pixel color threshold (default 0.1). */
  threshold?: number;
  /** pixelmatch includeAA (default false = ignore anti-aliased pixels). */
  includeAA?: boolean;
  /** Color tolerance for "close" pixels in the structural metric / changed ratio. */
  closeTolerance?: number;
  /** Collect a diff mask (default true; needed for structural metric). */
  diffMask?: boolean;
}

export interface CompareMetrics {
  width: number;
  height: number;
  totalPixels: number;
  /** pixelmatch mismatched pixels (strict: threshold 0.1, includeAA false by default). */
  mismatchPixels: number;
  mismatchRatio: number;
  /** Mean absolute RGB error in 0..255 (alpha ignored). */
  mae: number;
  /** MAE normalized to 0..1. */
  maeNorm: number;
  /** Root mean squared RGB error in 0..255. */
  rmse: number;
  /** Max absolute single-channel RGB difference in 0..255. */
  maxAbsDiff: number;
  /** Pixels whose max RGB channel delta exceeds closeTolerance (default 16). */
  changedPixels: number;
  changedRatio: number;
  /**
   * Strict-mismatched pixels that have no reference pixel within a 3x3
   * neighborhood with max channel delta <= closeTolerance. Filters AA /
   * sub-pixel / hinting noise from the strict pixelmatch count.
   */
  structuralPixels: number;
  structuralRatio: number;
  /** Fraction of pixels with any channel delta > closeTolerance. */
  closeTolerance: number;
}

/**
 * Compares RGBA buffers. `a` is ours (candidate), `b` is the PowerPoint
 * reference. If sizes differ the comparison is reported via an error string.
 */
export function compareRgba(
  a: DecodedPng,
  b: DecodedPng,
  options: CompareOptions = {},
): CompareMetrics {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(
      `dimension mismatch: ours ${a.width}x${a.height} vs reference ${b.width}x${b.height}`,
    );
  }
  const width = a.width;
  const height = a.height;
  const totalPixels = width * height;
  const threshold = options.threshold ?? 0.1;
  const includeAA = options.includeAA ?? false;
  const closeTolerance = options.closeTolerance ?? 16;

  const diff = new PNG({ width, height });
  // pixelmatch expects RGBA arrays; alpha: false? Keep alpha so transparent
  // renders differ from opaque references.
  const mismatchPixels = pixelmatch(
    a.data,
    b.data,
    diff.data,
    width,
    height,
    { threshold, includeAA, diffMask: options.diffMask ?? true },
  );

  let sumAbs = 0;
  let sumSq = 0;
  let maxAbs = 0;
  let changedPixels = 0;
  const mask = diff.data;
  let structuralPixels = 0;
  const tol = closeTolerance;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const dr = Math.abs(a.data[i]! - b.data[i]!);
      const dg = Math.abs(a.data[i + 1]! - b.data[i + 1]!);
      const db = Math.abs(a.data[i + 2]! - b.data[i + 2]!);
      const da = Math.abs(a.data[i + 3]! - b.data[i + 3]!);
      sumAbs += dr + dg + db;
      sumSq += dr * dr + dg * dg + db * db;
      const m = Math.max(dr, dg, db, da);
      if (m > maxAbs) maxAbs = m;
      if (dr > tol || dg > tol || db > tol || da > tol) changedPixels++;

      if (mask[i + 3] !== 0) {
        // structural check: any reference pixel in 3x3 within tolerance?
        let close = false;
        for (let dy = -1; dy <= 1 && !close; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= width) continue;
            const j = (yy * width + xx) * 4;
            if (
              Math.abs(a.data[j]! - b.data[i]!) <= tol &&
              Math.abs(a.data[j + 1]! - b.data[i + 1]!) <= tol &&
              Math.abs(a.data[j + 2]! - b.data[i + 2]!) <= tol &&
              Math.abs(a.data[j + 3]! - b.data[i + 3]!) <= tol
            ) {
              close = true;
              break;
            }
          }
        }
        if (!close) structuralPixels++;
      }
    }
  }

  const channels = totalPixels * 3;
  const mae = sumAbs / channels;
  return {
    width,
    height,
    totalPixels,
    mismatchPixels,
    mismatchRatio: mismatchPixels / totalPixels,
    mae,
    maeNorm: mae / 255,
    rmse: Math.sqrt(sumSq / channels),
    maxAbsDiff: maxAbs,
    changedPixels,
    changedRatio: changedPixels / totalPixels,
    structuralPixels,
    structuralRatio: structuralPixels / totalPixels,
    closeTolerance,
  };
}

export function comparePngFiles(
  oursPath: string,
  refPath: string,
  options?: CompareOptions,
): CompareMetrics {
  return compareRgba(decodePng(oursPath), decodePng(refPath), options);
}

/** Composite an RGBA image over an opaque background (alpha ignored on output). */
export function flattenOver(img: DecodedPng, bg: [number, number, number]): DecodedPng {
  const out = Buffer.alloc(img.data.length);
  const n = img.width * img.height;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const a = img.data[o + 3]! / 255;
    out[o] = Math.round(img.data[o]! * a + bg[0] * (1 - a));
    out[o + 1] = Math.round(img.data[o + 1]! * a + bg[1] * (1 - a));
    out[o + 2] = Math.round(img.data[o + 2]! * a + bg[2] * (1 - a));
    out[o + 3] = 255;
  }
  return { width: img.width, height: img.height, data: out };
}

/** Copy of an RGBA image with alpha forced opaque (for RGB-only comparison). */
export function opaqueCopy(img: DecodedPng): DecodedPng {
  const out = Buffer.from(img.data);
  for (let o = 3; o < out.length; o += 4) out[o] = 255;
  return { width: img.width, height: img.height, data: out };
}

/** Cheap nearest-reference classifier used for video frame analysis. */
export function maeBetween(a: DecodedPng, b: DecodedPng): number {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error("maeBetween: dimension mismatch");
  }
  let sum = 0;
  const n = a.width * a.height;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    sum +=
      Math.abs(a.data[o]! - b.data[o]!) +
      Math.abs(a.data[o + 1]! - b.data[o + 1]!) +
      Math.abs(a.data[o + 2]! - b.data[o + 2]!);
  }
  return sum / (n * 3);
}
