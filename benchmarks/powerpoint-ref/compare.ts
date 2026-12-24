#!/usr/bin/env bun
/**
 * compare.ts — tiny dependency-free PNG pair comparison for PowerPoint reference checks.
 *
 * Decodes 8-bit non-interlaced PNGs (grayscale, RGB, palette, gray+alpha, RGBA) with node:zlib
 * and reports pixel-difference metrics. Useful for spot-checking our fixed-fps frames against
 * PowerPoint reference frames; a full fidelity harness can use pixelmatch/SSIM instead.
 *
 * Usage:
 *   bun run benchmarks/powerpoint-ref/compare.ts --a <a.png> --b <b.png> [--tolerance 16] [--json]
 *
 * Exit codes: 0 = comparison completed (even when images differ), 1 = decode/IO/size error,
 * 2 = usage error.
 */
import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";

interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array; // RGBA, 8 bits per channel
}

interface CompareMetrics {
  width: number;
  height: number;
  pixels: number;
  tolerance: number;
  identical: boolean;
  meanAbsDiff: number;
  rmse: number;
  psnr: number | null;
  maxAbsDiff: number;
  changedPixels: number;
  changedRatio: number;
}

class UsageError extends Error {}

const USAGE = `Compare two PNGs without external dependencies.

Usage:
  bun run benchmarks/powerpoint-ref/compare.ts --a <a.png> --b <b.png> [--tolerance 16] [--json]

Metrics (computed over RGBA channels after decoding to 8-bit RGBA):
  meanAbsDiff    mean absolute per-channel difference (0..255)
  rmse           root mean squared per-channel error
  psnr           PSNR in dB (null when identical)
  changedPixels  pixels whose max channel difference exceeds --tolerance (default 16)
  changedRatio   changedPixels / pixels

Exit codes: 0 = compared, 1 = error, 2 = usage error.`;

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] as number) << 24) |
    ((bytes[offset + 1] as number) << 16) |
    ((bytes[offset + 2] as number) << 8) |
    (bytes[offset + 3] as number)
  ) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(bytes: Uint8Array, label: string): RgbaImage {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 8 || signature.some((value, index) => bytes[index] !== value)) {
    throw new Error(`${label}: not a PNG file`);
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let compression = 0;
  let filterMethod = 0;
  let interlace = 0;
  let sawIhdr = false;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idat: Uint8Array[] = [];

  while (offset + 8 <= bytes.length) {
    const length = readU32(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4] as number,
      bytes[offset + 5] as number,
      bytes[offset + 6] as number,
      bytes[offset + 7] as number,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new Error(`${label}: truncated ${type} chunk`);
    const chunk = bytes.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (length < 13) throw new Error(`${label}: invalid IHDR chunk`);
      width = readU32(bytes, dataStart);
      height = readU32(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8] as number;
      colorType = bytes[dataStart + 9] as number;
      compression = bytes[dataStart + 10] as number;
      filterMethod = bytes[dataStart + 11] as number;
      interlace = bytes[dataStart + 12] as number;
      sawIhdr = true;
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "tRNS") {
      transparency = chunk;
    } else if (type === "IDAT") {
      idat.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr) throw new Error(`${label}: missing IHDR chunk`);
  if (width <= 0 || height <= 0) throw new Error(`${label}: invalid dimensions ${width}x${height}`);
  if (bitDepth !== 8) throw new Error(`${label}: unsupported PNG bit depth ${bitDepth} (only 8-bit is supported)`);
  if (compression !== 0 || filterMethod !== 0) throw new Error(`${label}: unsupported PNG compression/filter method`);
  if (interlace !== 0) throw new Error(`${label}: interlaced PNGs are not supported`);
  if (idat.length === 0) throw new Error(`${label}: missing IDAT data`);

  const channelsByColorType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByColorType[colorType];
  if (!channels) throw new Error(`${label}: unsupported PNG color type ${colorType}`);
  if (colorType === 3 && !palette) throw new Error(`${label}: palette PNG is missing PLTE`);

  const raw = inflateSync(Buffer.concat(idat.map((chunk) => Buffer.from(chunk))));
  const stride = width * channels;
  const expectedLength = height * (stride + 1);
  if (raw.length < expectedLength) {
    throw new Error(`${label}: decompressed image data is truncated (${raw.length} < ${expectedLength})`);
  }

  // Unfilter scanlines (bpp = bytes per pixel for filter arithmetic; 8-bit only).
  const filtered = new Uint8Array(height * stride);
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart] as number;
    const row = filtered.subarray(y * stride, (y + 1) * stride);
    const src = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? (row[x - channels] as number) : 0;
      const up = previous[x] as number;
      const upLeft = x >= channels ? (previous[x - channels] as number) : 0;
      const value = src[x] as number;
      let recon: number;
      switch (filter) {
        case 0:
          recon = value;
          break;
        case 1:
          recon = value + left;
          break;
        case 2:
          recon = value + up;
          break;
        case 3:
          recon = value + ((left + up) >> 1);
          break;
        case 4:
          recon = value + paeth(left, up, upLeft);
          break;
        default:
          throw new Error(`${label}: unsupported PNG filter type ${filter}`);
      }
      row[x] = recon & 0xff;
    }
    previous = row;
  }

  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  const pixelCount = width * height;
  if (colorType === 6) {
    rgba.set(filtered);
  } else if (colorType === 2) {
    for (let i = 0; i < pixelCount; i++) {
      rgba[i * 4] = filtered[i * 3] as number;
      rgba[i * 4 + 1] = filtered[i * 3 + 1] as number;
      rgba[i * 4 + 2] = filtered[i * 3 + 2] as number;
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0; i < pixelCount; i++) {
      const gray = filtered[i] as number;
      rgba[i * 4] = gray;
      rgba[i * 4 + 1] = gray;
      rgba[i * 4 + 2] = gray;
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0; i < pixelCount; i++) {
      const gray = filtered[i * 2] as number;
      rgba[i * 4] = gray;
      rgba[i * 4 + 1] = gray;
      rgba[i * 4 + 2] = gray;
      rgba[i * 4 + 3] = filtered[i * 2 + 1] as number;
    }
  } else if (colorType === 3 && palette) {
    const paletteEntries = Math.floor(palette.length / 3);
    for (let i = 0; i < pixelCount; i++) {
      const index = filtered[i] as number;
      if (index >= paletteEntries) throw new Error(`${label}: palette index ${index} out of range`);
      rgba[i * 4] = palette[index * 3] as number;
      rgba[i * 4 + 1] = palette[index * 3 + 1] as number;
      rgba[i * 4 + 2] = palette[index * 3 + 2] as number;
      rgba[i * 4 + 3] = transparency && index < transparency.length ? (transparency[index] as number) : 255;
    }
  }
  return { width, height, data: rgba };
}

function compareImages(a: RgbaImage, b: RgbaImage, tolerance: number): CompareMetrics {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`Image dimensions differ: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }
  const pixels = a.width * a.height;
  const channels = pixels * 4;
  let sumAbs = 0;
  let sumSq = 0;
  let maxAbs = 0;
  let changedPixels = 0;
  for (let p = 0; p < pixels; p++) {
    let pixelMax = 0;
    for (let c = 0; c < 4; c++) {
      const index = p * 4 + c;
      const diff = Math.abs((a.data[index] as number) - (b.data[index] as number));
      sumAbs += diff;
      sumSq += diff * diff;
      if (diff > maxAbs) maxAbs = diff;
      if (diff > pixelMax) pixelMax = diff;
    }
    if (pixelMax > tolerance) changedPixels++;
  }
  const mae = sumAbs / channels;
  const mse = sumSq / channels;
  const rmse = Math.sqrt(mse);
  const psnr = mse === 0 ? null : 10 * Math.log10((255 * 255) / mse);
  return {
    width: a.width,
    height: a.height,
    pixels,
    tolerance,
    identical: maxAbs === 0,
    meanAbsDiff: Math.round(mae * 10000) / 10000,
    rmse: Math.round(rmse * 10000) / 10000,
    psnr: psnr === null ? null : Math.round(psnr * 1000) / 1000,
    maxAbsDiff: maxAbs,
    changedPixels,
    changedRatio: Math.round((changedPixels / pixels) * 1_000_000) / 1_000_000,
  };
}

function parseArgs(argv: string[]): { a: string; b: string; tolerance: number; json: boolean } | "help" {
  let a: string | null = null;
  let b: string | null = null;
  let tolerance = 16;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "-h" || arg === "--help") return "help";
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : null;
    const take = (): string => {
      if (inline !== null) return inline;
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`${flag} requires a value.`);
      i++;
      return next;
    };
    if (flag === "--json") {
      json = true;
    } else if (flag === "--a") {
      a = take();
    } else if (flag === "--b") {
      b = take();
    } else if (flag === "--tolerance") {
      const raw = take();
      if (!/^\d+$/.test(raw) || Number(raw) > 255) {
        throw new UsageError(`--tolerance must be an integer 0..255, got "${raw}".`);
      }
      tolerance = Number(raw);
    } else {
      throw new UsageError(`Unknown argument "${arg}".`);
    }
  }
  if (!a || !b) throw new UsageError("--a <a.png> and --b <b.png> are required.");
  return { a, b, tolerance, json };
}

async function main(): Promise<number> {
  let opts: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`[usage] ${error.message}`);
      return 2;
    }
    throw error;
  }
  if (opts === "help") {
    console.log(USAGE);
    return 0;
  }
  try {
    const [bytesA, bytesB] = await Promise.all([readFile(opts.a), readFile(opts.b)]);
    const imageA = decodePng(bytesA, opts.a);
    const imageB = decodePng(bytesB, opts.b);
    const metrics = compareImages(imageA, imageB, opts.tolerance);
    if (opts.json) {
      console.log(JSON.stringify({ a: opts.a, b: opts.b, ...metrics }, null, 2));
    } else {
      console.log(`a: ${opts.a}`);
      console.log(`b: ${opts.b}`);
      console.log(`size: ${metrics.width}x${metrics.height} (${metrics.pixels} pixels)`);
      console.log(`identical: ${metrics.identical ? "yes" : "no"}`);
      console.log(
        `meanAbsDiff=${metrics.meanAbsDiff} rmse=${metrics.rmse} psnr=${metrics.psnr === null ? "inf" : `${metrics.psnr} dB`} maxAbsDiff=${metrics.maxAbsDiff}`,
      );
      console.log(
        `changedPixels=${metrics.changedPixels} (${(metrics.changedRatio * 100).toFixed(3)}%) with per-pixel max channel diff > ${metrics.tolerance}`,
      );
    }
    return 0;
  } catch (error) {
    console.error(`[compare][error] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

process.exit(await main());