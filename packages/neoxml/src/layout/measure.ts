/**
 * Browser canvas-backed `TextMeasurer` for NeoXML.
 *
 * Zero dependencies: uses `OffscreenCanvas` when available, otherwise a
 * DOM `<canvas>`, or a caller-supplied 2D context. Rendering backends build
 * font strings with the same `buildFontString` convention.
 */
import type { FontSpec, TextMeasurer } from "../scene/types.ts";

/** Large probe size (px) for reading unrounded font bounding-box metrics. */
const METRIC_PROBE_SIZE = 1000;

const GENERIC_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
]);

type Canvas2DContext =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D;

function escapeQuoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatFontFamily(family: string): string {
  const trimmed = family.trim();
  if (trimmed.length === 0) return "sans-serif";

  // A fallback list (e.g. `Arial, Helvetica, sans-serif`) is kept verbatim.
  if (trimmed.includes(",")) return trimmed;

  // Already quoted: keep as-is.
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed;
  }

  // CSS generic keywords stay unquoted.
  if (GENERIC_FAMILIES.has(trimmed.toLowerCase())) return trimmed;

  // Family names with whitespace are quoted so the canvas font parser keeps
  // them as one family, e.g. `Montserrat Medium` -> `"Montserrat Medium"`.
  if (/\s/.test(trimmed)) return `"${escapeQuoted(trimmed)}"`;

  return trimmed;
}

/**
 * Build a CSS canvas font string from a `FontSpec`.
 * Example: `{ fontSize: 16, fontFamily: "Arial", bold: true, italic: false }`
 * -> `bold 16px Arial`. Multi-word families are quoted.
 */
export function buildFontString(font: FontSpec): string {
  return `${font.italic ? "italic " : ""}${font.bold ? "bold " : ""}${font.fontSize}px ${formatFontFamily(font.fontFamily)}`;
}

function resolveContext(): Canvas2DContext {
  if (typeof OffscreenCanvas !== "undefined") {
    try {
      const ctx = new OffscreenCanvas(1, 1).getContext("2d");
      if (ctx !== null) return ctx;
    } catch {
      // Fall through to a DOM canvas.
    }
  }
  if (typeof document !== "undefined") {
    try {
      const ctx = document.createElement("canvas").getContext("2d");
      if (ctx !== null) return ctx;
    } catch {
      // Fall through to the error below.
    }
  }
  throw new Error(
    "createCanvasTextMeasurer: no 2D canvas context is available in this environment (pass a CanvasRenderingContext2D or OffscreenCanvasRenderingContext2D explicitly)",
  );
}

/**
 * Create a `TextMeasurer` backed by a 2D canvas context.
 *
 * Glyph advance widths and font metrics are cached per font string + text.
 * When no context is supplied, an `OffscreenCanvas` is preferred and a DOM
 * `<canvas>` is used as fallback; throws a clear Error if neither exists.
 */
export function createCanvasTextMeasurer(
  ctx?: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
): TextMeasurer {
  const context: Canvas2DContext = ctx ?? resolveContext();
  const widthCache = new Map<string, number>();
  const metricsCache = new Map<string, { ascent: number; descent: number }>();

  return {
    measure(text, font) {
      if (text.length === 0) return 0;
      const fontString = buildFontString(font);
      const key = `${fontString}\u0000${text}`;
      const cached = widthCache.get(key);
      if (cached !== undefined) return cached;

      context.font = fontString;
      const width = context.measureText(text).width;
      widthCache.set(key, width);
      return width;
    },

    metrics(font) {
      // Canvas font bounding-box metrics are rounded to integer CSS pixels at
      // the requested size, which skews the ascent/(ascent+descent) ratio at
      // small sizes. Probe once at a large size, cache the unscaled probe
      // metrics per font style, and scale linearly to the requested size.
      const styleKey = `${font.italic ? "italic " : ""}${font.bold ? "bold " : ""}${font.fontFamily}`;
      let probe = metricsCache.get(styleKey);
      if (probe === undefined) {
        context.font = buildFontString({
          ...font,
          fontSize: METRIC_PROBE_SIZE,
        });
        const m = context.measureText("Mg");
        if (
          Number.isFinite(m.fontBoundingBoxAscent) &&
          Number.isFinite(m.fontBoundingBoxDescent)
        ) {
          probe = {
            ascent: m.fontBoundingBoxAscent,
            descent: m.fontBoundingBoxDescent,
          };
        } else {
          probe = {
            ascent: 0.8 * METRIC_PROBE_SIZE,
            descent: 0.2 * METRIC_PROBE_SIZE,
          };
        }
        metricsCache.set(styleKey, probe);
      }
      const size =
        Number.isFinite(font.fontSize) && font.fontSize > 0
          ? font.fontSize
          : 1;
      const scale = size / METRIC_PROBE_SIZE;
      return { ascent: probe.ascent * scale, descent: probe.descent * scale };
    },
  };
}
