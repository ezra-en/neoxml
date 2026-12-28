/**
 * Greedy text layout engine for NeoXML.
 *
 * Contract: see `src/scene/types.ts` (`layoutText`, `TextLayoutOptions`,
 * `LaidOutText`). All emitted geometry is relative to the text content box
 * (box minus insets), with the vertical anchor offset applied to `line.y`,
 * `line.baselineY`, `run.baselineY` and `bullet.baselineY`.
 *
 * Horizontal rules per paragraph:
 *   - continuation / wrapped lines start at `max(0, marginLeft)`.
 *   - the first line starts at `max(0, marginLeft + indent)`.
 *   - bullet + negative indent (hanging indent): text starts at
 *     `max(0, marginLeft)` and the bullet sits at `max(0, marginLeft + indent)`.
 *   - bullet + indent >= 0: text starts at `max(0, marginLeft + indent)` and
 *     the bullet sits at the first line's aligned `x` (same as `line.x`).
 *   - available width for a line is `max(0.0001, contentWidth - lineX)`.
 * Bullets do not reserve horizontal space in the available width.
 *
 * Vertical rules:
 *   - `cursorY` accumulates spaceBefore (before a paragraph's first line),
 *     line heights, and spaceAfter (after a paragraph's last line), including
 *     for the first/last paragraph. `totalHeight` is the final cursor.
 *   - line height is `maxFontSize * 1.2 * percentMultiplier`, or the points
 *     value (floored at `maxFontSize * 0.5`) when `lineSpacing.type` is
 *     "points". Lines without any drawn run use a fallback font size of
 *     `18 * fontScale` (with default 0.8/0.2 metrics).
 *   - baseline placement within the line:
 *     Let `base = 1.2 * fontSize` be the normal line box. The font's
 *     ascent/descent box is normalized to that height, placing its baseline at
 *     `normalizedAscent = base * ascent / (ascent + descent)`.
 *     - `lineHeight >= base`: extra leading is centered, so
 *       `baselineTop = lineTop + normalizedAscent + (lineHeight - base) / 2`.
 *     - `lineHeight < base` (compressed line spacing): the baseline rises by
 *       75% of the reduction, so
 *       `baselineTop = lineTop + normalizedAscent + (lineHeight - base) * 0.75`.
 *     This mirrors how PowerPoint / Google Slides place baselines for display
 *     faces whose ascent+descent is much taller than 1.2em (Koulen, Bebas
 *     Neue, Playfair Display), where centering the raw ascent+descent box in
 *     the line pushes glyphs far too low.
 */
import type {
  FontSpec,
  LaidOutLine,
  LaidOutText,
  LaidOutTextRun,
  RGBA,
  TextAnchor,
  TextLayoutOptions,
  TextMeasurer,
  TextParagraph,
  TextRun,
} from "../scene/types.ts";

const EPS = 1e-6;
const LINE_HEIGHT_FACTOR = 1.2;
const FALLBACK_FONT_SIZE = 18;
const FALLBACK_FONT_FAMILY = "Arial";
const BLACK: RGBA = { r: 0, g: 0, b: 0, a: 1 };
const MIN_AVAIL_WIDTH = 0.0001;

/** Scaled, immutable view of one input `TextRun`. */
interface RunCtx {
  style: TextRun;
  font: FontSpec;
  /** Font identity key for per-layout measurement/metrics caches. */
  key: string;
}

/** A contiguous piece of text set in one run style. */
interface Piece {
  run: RunCtx;
  text: string;
  width: number;
}

interface WordToken {
  kind: "word";
  parts: Piece[];
  width: number;
}

interface SpaceToken {
  kind: "space";
  parts: Piece[];
  width: number;
}

interface BreakToken {
  kind: "break";
}

type Token = WordToken | SpaceToken | BreakToken;
type PendingToken = WordToken | SpaceToken;

/** Why a line ended: width wrap, explicit newline, or paragraph end. */
type LineCause = "wrap" | "newline" | "end";

interface MergedPiece {
  run: RunCtx;
  text: string;
}

function fontKey(font: FontSpec): string {
  return `${font.italic ? "italic " : ""}${font.bold ? "bold " : ""}${font.fontSize}px ${font.fontFamily}`;
}

function makeFallbackRun(fontScale: number): RunCtx {
  const fontSize = FALLBACK_FONT_SIZE * fontScale;
  const font: FontSpec = {
    fontSize,
    fontFamily: FALLBACK_FONT_FAMILY,
    bold: false,
    italic: false,
  };
  const style: TextRun = {
    text: "",
    fontSize,
    fontFamily: FALLBACK_FONT_FAMILY,
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    color: { ...BLACK },
  };
  return { style, font, key: fontKey(font) };
}

/**
 * Merge adjacent pieces that share the same `RunCtx` (same original run).
 * Uses an array of string chunks and joins once, avoiding O(n^2) concatenation.
 */
function mergePieces(parts: readonly Piece[]): MergedPiece[] {
  const out: MergedPiece[] = [];
  let curRun: RunCtx | null = null;
  let chunks: string[] = [];

  const flush = (): void => {
    if (curRun === null) return;
    out.push({
      run: curRun,
      text: chunks.length === 1 ? chunks[0]! : chunks.join(""),
    });
    curRun = null;
    chunks = [];
  };

  for (const part of parts) {
    if (curRun === part.run) {
      chunks.push(part.text);
    } else {
      flush();
      curRun = part.run;
      chunks.push(part.text);
    }
  }
  flush();
  return out;
}

/**
 * Split a word (possibly spanning several runs) into the longest prefix that
 * fits `maxWidth` and a remainder. The prefix is always at least one Unicode
 * code point so layout always makes progress, even on absurdly narrow lines.
 * Prefix widths are found by binary search over code-point boundaries using
 * the shared measurement cache.
 */
function takePrefixFitting(
  parts: readonly Piece[],
  maxWidth: number,
  measure: (run: RunCtx, text: string) => number,
): { chunk: Piece[]; rest: Piece[] | null } {
  const chunk: Piece[] = [];
  let used = 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (used + part.width <= maxWidth + EPS) {
      chunk.push(part);
      used += part.width;
      continue;
    }

    // The whole part does not fit; find the longest code-point prefix that does.
    const text = part.text;
    const bounds: number[] = [0];
    for (let idx = 0; idx < text.length;) {
      const cp = text.codePointAt(idx)!;
      idx += cp > 0xffff ? 2 : 1;
      bounds.push(idx);
    }

    // Largest k (number of code points) such that prefix fits.
    let low = 0;
    let high = bounds.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      const prefix = text.slice(0, bounds[mid]!);
      if (used + measure(part.run, prefix) <= maxWidth + EPS) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    let k = low;
    if (k === 0) k = 1; // always consume at least one code point
    const cut = bounds[k]!;
    const prefixText = text.slice(0, cut);
    const prefixWidth = measure(part.run, prefixText);
    chunk.push({ run: part.run, text: prefixText, width: prefixWidth });
    used += prefixWidth;

    const restParts: Piece[] = [];
    const restText = text.slice(cut);
    if (restText.length > 0) {
      restParts.push({
        run: part.run,
        text: restText,
        width: measure(part.run, restText),
      });
    }
    for (let j = i + 1; j < parts.length; j++) {
      restParts.push(parts[j]!);
    }
    return { chunk, rest: restParts.length > 0 ? restParts : null };
  }

  // Unreachable when the word was known not to fit, but keep a valid result.
  return { chunk, rest: null };
}

// ---------------------------------------------------------------------------
// Auto-numbered bullet formatting (OOXML ST_TextAutonumberScheme names)
// ---------------------------------------------------------------------------

function toAlpha(n: number, upper: boolean): string {
  if (!Number.isFinite(n) || n <= 0) return String(n);
  let x = Math.floor(n);
  let out = "";
  while (x > 0) {
    const rem = (x - 1) % 26;
    out = String.fromCharCode((upper ? 65 : 97) + rem) + out;
    x = Math.floor((x - 1) / 26);
  }
  return out;
}

const ROMAN_TABLE: ReadonlyArray<readonly [number, string]> = [
  [1000, "M"],
  [900, "CM"],
  [500, "D"],
  [400, "CD"],
  [100, "C"],
  [90, "XC"],
  [50, "L"],
  [40, "XL"],
  [10, "X"],
  [9, "IX"],
  [5, "V"],
  [4, "IV"],
  [1, "I"],
];

function toRoman(n: number, upper: boolean): string {
  if (!Number.isFinite(n) || n <= 0 || n >= 4000) return String(n);
  let x = Math.floor(n);
  let out = "";
  for (const [value, symbol] of ROMAN_TABLE) {
    while (x >= value) {
      out += symbol;
      x -= value;
    }
  }
  return upper ? out : out.toLowerCase();
}

function formatNumberBullet(n: number, format: string): string {
  let num: string;
  if (format.startsWith("alphaLc")) {
    num = toAlpha(n, false);
  } else if (format.startsWith("alphaUc")) {
    num = toAlpha(n, true);
  } else if (format.startsWith("romanLc")) {
    num = toRoman(n, false);
  } else if (format.startsWith("romanUc")) {
    num = toRoman(n, true);
  } else {
    num = String(n);
  }

  if (format.endsWith("ParenBoth")) return `(${num})`;
  if (format.endsWith("ParenR")) return `${num})`;
  if (format.endsWith("ParenL")) return `(${num}`;
  if (format.endsWith("Period")) return `${num}.`;
  if (format.endsWith("Plain")) return num;
  // Unknown scheme: fall back to the common "1." style.
  return `${num}.`;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function layoutText(
  paragraphs: readonly TextParagraph[],
  contentWidth: number,
  contentHeight: number,
  measurer: TextMeasurer,
  options: TextLayoutOptions = {},
): LaidOutText {
  const wrap = options.wrap ?? true;
  const anchor: TextAnchor = options.anchor ?? "top";
  const rawScale = options.fontScale ?? 1;
  const fontScale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
  const clipLines = options.clipLines ?? true;

  if (paragraphs.length === 0) {
    return {
      lines: [],
      totalHeight: 0,
      contentWidth,
      contentHeight,
      overflow: false,
      fontScale,
    };
  }

  // Per-layout caches: measurer calls are deduplicated by font + text.
  const widthCache = new Map<string, number>();
  const metricsCache = new Map<string, { ascent: number; descent: number }>();

  const measureText = (run: RunCtx, text: string): number => {
    if (text.length === 0) return 0;
    const key = `${run.key}\u0000${text}`;
    const cached = widthCache.get(key);
    if (cached !== undefined) return cached;
    const width = measurer.measure(text, run.font);
    widthCache.set(key, width);
    return width;
  };

  const getMetrics = (run: RunCtx): { ascent: number; descent: number } => {
    const cached = metricsCache.get(run.key);
    if (cached !== undefined) return cached;
    let result: { ascent: number; descent: number } | undefined;
    if (measurer.metrics !== undefined) {
      const m = measurer.metrics(run.font);
      if (Number.isFinite(m.ascent) && Number.isFinite(m.descent)) {
        result = { ascent: m.ascent, descent: m.descent };
      }
    }
    if (result === undefined) {
      const fs = run.font.fontSize;
      result = { ascent: 0.8 * fs, descent: 0.2 * fs };
    }
    metricsCache.set(run.key, result);
    return result;
  };

  const laidLines: LaidOutLine[] = [];
  const numberCounters = new Map<number, number>();
  let cursorY = 0;

  for (const [pIdx, para] of paragraphs.entries()) {
    cursorY += para.spaceBefore;

    // 1. Scaled copies of the paragraph's runs (inputs are never mutated).
    const runCtxs: RunCtx[] = [];
    for (const r of para.runs) {
      const font: FontSpec = {
        fontSize: r.fontSize * fontScale,
        fontFamily: r.fontFamily,
        bold: r.bold,
        italic: r.italic,
      };
      const style: TextRun = { ...r, fontSize: font.fontSize };
      runCtxs.push({ style, font, key: fontKey(font) });
    }

    // 2. List numbering: reset deeper levels whenever a paragraph is seen at
    //    a shallower/equal level, then advance the counter for number bullets.
    for (const level of Array.from(numberCounters.keys())) {
      if (level > para.level) numberCounters.delete(level);
    }

    let bulletText: string | null = null;
    let bulletStyle: TextRun | null = null;
    const bullet = para.bullet;
    if (bullet !== undefined) {
      const baseRun = runCtxs[0] ?? makeFallbackRun(fontScale);
      if (bullet.type === "char") {
        bulletText = bullet.char;
        bulletStyle = {
          ...baseRun.style,
          color: bullet.color ?? baseRun.style.color,
          fontFamily: bullet.fontFamily ?? baseRun.style.fontFamily,
        };
      } else {
        let n = numberCounters.get(para.level);
        if (n === undefined) n = bullet.startAt;
        numberCounters.set(para.level, n + 1);
        bulletText = formatNumberBullet(n, bullet.format);
        bulletStyle = { ...baseRun.style };
      }
    }
    const hasBullet = bulletText !== null && bulletStyle !== null;

    // 3. Tokenize runs into words / spaces / hard breaks. Words and spaces
    //    merge across run boundaries (keeping per-run style pieces); only
    //    style boundaries inside a word are preserved.
    const tokens: Token[] = [];
    let wordParts: Piece[] = [];
    let wordWidth = 0;
    let spaceParts: Piece[] = [];
    let spaceWidth = 0;

    const flushWord = (): void => {
      if (wordParts.length === 0) return;
      tokens.push({ kind: "word", parts: wordParts, width: wordWidth });
      wordParts = [];
      wordWidth = 0;
    };
    const flushSpace = (): void => {
      if (spaceParts.length === 0) return;
      tokens.push({ kind: "space", parts: spaceParts, width: spaceWidth });
      spaceParts = [];
      spaceWidth = 0;
    };
    const flushPieces = (): void => {
      flushWord();
      flushSpace();
    };

    for (const rc of runCtxs) {
      const text = rc.style.text;
      const len = text.length;
      let i = 0;
      while (i < len) {
        const code = text.charCodeAt(i);
        if (code === 10 /* \n */) {
          flushPieces();
          tokens.push({ kind: "break" });
          i++;
        } else if (code === 32 /* space */) {
          flushWord();
          let j = i + 1;
          while (j < len && text.charCodeAt(j) === 32) j++;
          const seg = text.slice(i, j);
          const width = measureText(rc, seg);
          spaceParts.push({ run: rc, text: seg, width });
          spaceWidth += width;
          i = j;
        } else {
          flushSpace();
          // Break opportunities after hyphens/dashes: keep the hyphen on the
          // preceding chunk (e.g. "7:2-" / "3"), matching PowerPoint wrapping.
          let j = i + 1;
          let sawBreakChar = false;
          const first = text.charCodeAt(i);
          if (first === 45 /* - */ || first === 0x2010 || first === 0x2013 || first === 0x2014) {
            sawBreakChar = true;
          } else {
            while (j < len) {
              const c = text.charCodeAt(j);
              if (c === 10 || c === 32) break;
              j++;
              if (c === 45 /* - */ || c === 0x2010 || c === 0x2013 || c === 0x2014) {
                sawBreakChar = true;
                break;
              }
            }
          }
          const seg = text.slice(i, j);
          const width = measureText(rc, seg);
          wordParts.push({ run: rc, text: seg, width });
          wordWidth += width;
          i = j;
          if (sawBreakChar) {
            // End the current word token here so the line breaker may wrap
            // after the hyphen (without inserting a space).
            flushWord();
          }
        }
      }
    }
    flushPieces();

    // 4. Horizontal paragraph geometry.
    const marginLeft = para.marginLeft;
    const indent = para.indent;
    let firstLineX: number;
    if (indent < 0 && hasBullet) {
      firstLineX = Math.max(0, marginLeft);
    } else {
      firstLineX = Math.max(0, marginLeft + indent);
    }
    const continuationX = Math.max(0, marginLeft);

    // 5. Emit one line: metrics, alignment/justification, runs, bullet.
    const emitLine = (
      lineTokens: readonly PendingToken[],
      lineX: number,
      availWidth: number,
      cause: LineCause,
      y: number,
      isFirstLine: boolean,
    ): number => {
      // Font size / line height.
      let maxFontSize = 0;
      let maxRun: RunCtx | null = null;
      for (const tok of lineTokens) {
        for (const part of tok.parts) {
          const fs = part.run.font.fontSize;
          if (maxRun === null || fs > maxFontSize) {
            maxFontSize = fs;
            maxRun = part.run;
          }
        }
      }
      if (maxRun === null) {
        // Empty paragraph line: use its styled empty run (e.g. endParaRPr),
        // never the generic fallback size, so blank lines keep correct height.
        for (const rc of runCtxs) {
          if (rc.style.text.length > 0) continue;
          const fs = rc.font.fontSize;
          if (maxRun === null || fs > maxFontSize) {
            maxFontSize = fs;
            maxRun = rc;
          }
        }
      }
      const fontSize = maxRun !== null ? maxFontSize : FALLBACK_FONT_SIZE * fontScale;

      let lineHeight: number;
      const spacing = para.lineSpacing;
      if (spacing !== undefined && spacing.type === "points") {
        lineHeight = Math.max(spacing.value, fontSize * 0.5);
      } else {
        const mult = spacing !== undefined ? spacing.value : 1;
        lineHeight = fontSize * LINE_HEIGHT_FACTOR * mult;
      }

      // Ascent / descent from the line's largest-font run.
      let ascent: number;
      let descent: number;
      if (maxRun !== null) {
        const m = getMetrics(maxRun);
        ascent = m.ascent;
        descent = m.descent;
      } else {
        ascent = 0.8 * fontSize;
        descent = 0.2 * fontSize;
      }

      // Baseline placement: normalize the font's ascent/descent box to the
      // normal 1.2em line box and position its baseline proportionally to
      // ascent/(ascent+descent). Expanded line spacing centers the extra
      // leading; compressed spacing (< 1.2em) shifts the baseline up by 75% of
      // the reduction. This matches PowerPoint / Google Slides reference
      // placement for tall display faces (Koulen, Bebas Neue, Playfair
      // Display) where centering the raw ascent+descent box in the line pushed
      // glyphs tens of pixels too low.
      const normalLineHeight = fontSize * LINE_HEIGHT_FACTOR;
      const metricSum = ascent + descent;
      let baselineOffset: number;
      if (metricSum > 0) {
        const normalizedAscent = normalLineHeight * (ascent / metricSum);
        const leading = lineHeight - normalLineHeight;
        baselineOffset = normalizedAscent + leading * (leading >= 0 ? 0.5 : 0.75);
      } else {
        baselineOffset = (lineHeight - metricSum) / 2 + ascent;
      }
      const baselineY = y + baselineOffset;

      const runsOut: LaidOutTextRun[] = [];
      let lineStartX: number;
      let lineWidth: number;

      const justify = para.align === "justify" && cause === "wrap";

      if (justify) {
        // Split per token so word positions can be shifted; extra space is
        // inserted after each inter-word space token (the space run keeps its
        // natural width, following runs' x include the distributed offset).
        const tokenRuns: Array<Array<{ run: RunCtx; text: string; width: number }>> = [];
        let natural = 0;
        for (const tok of lineTokens) {
          const merged = mergePieces(tok.parts);
          const list: Array<{ run: RunCtx; text: string; width: number }> = [];
          for (const m of merged) {
            const width = measureText(m.run, m.text);
            natural += width;
            list.push({ run: m.run, text: m.text, width });
          }
          tokenRuns.push(list);
        }
        lineWidth = natural;

        let firstWord = -1;
        let lastWord = -1;
        for (let i = 0; i < lineTokens.length; i++) {
          if (lineTokens[i]!.kind === "word") {
            if (firstWord < 0) firstWord = i;
            lastWord = i;
          }
        }
        let gapCount = 0;
        if (firstWord >= 0) {
          for (let i = firstWord + 1; i < lastWord; i++) {
            if (lineTokens[i]!.kind === "space") gapCount++;
          }
        }
        const extra = gapCount > 0 ? Math.max(0, availWidth - lineWidth) / gapCount : 0;

        lineStartX = lineX;
        let cursor = lineX;
        for (let i = 0; i < tokenRuns.length; i++) {
          for (const r of tokenRuns[i]!) {
            runsOut.push({
              text: r.text,
              x: cursor,
              width: r.width,
              baselineY,
              style: r.run.style,
            });
            cursor += r.width;
          }
          if (extra > 0 && lineTokens[i]!.kind === "space" && i > firstWord && i < lastWord) {
            cursor += extra;
          }
        }
      } else {
        // Merge adjacent same-style pieces across all tokens for fewer runs.
        const allParts: Piece[] = [];
        for (const tok of lineTokens) {
          for (const part of tok.parts) allParts.push(part);
        }
        const merged = mergePieces(allParts);
        const measured: Array<{ run: RunCtx; text: string; width: number }> = [];
        let natural = 0;
        for (const m of merged) {
          const width = measureText(m.run, m.text);
          natural += width;
          measured.push({ run: m.run, text: m.text, width });
        }
        lineWidth = natural;

        if (para.align === "right") {
          lineStartX = lineX + (availWidth - lineWidth);
        } else if (para.align === "center") {
          lineStartX = lineX + (availWidth - lineWidth) / 2;
        } else {
          lineStartX = lineX;
        }

        let cursor = lineStartX;
        for (const m of measured) {
          runsOut.push({
            text: m.text,
            x: cursor,
            width: m.width,
            baselineY,
            style: m.run.style,
          });
          cursor += m.width;
        }
      }

      const line: LaidOutLine = {
        runs: runsOut,
        x: lineStartX,
        y,
        width: lineWidth,
        height: lineHeight,
        baselineY,
        paragraphIndex: pIdx,
      };

      if (isFirstLine && bulletText !== null && bulletStyle !== null) {
        const bulletX = indent < 0 ? Math.max(0, marginLeft + indent) : lineStartX;
        line.bullet = {
          text: bulletText,
          x: bulletX,
          baselineY,
          style: bulletStyle,
        };
      }

      laidLines.push(line);
      return lineHeight;
    };

    // 6. Greedy line filling.
    let lineX = firstLineX;
    let availWidth = Math.max(MIN_AVAIL_WIDTH, contentWidth - lineX);
    let curTokens: PendingToken[] = [];
    let curWidth = 0;
    let lineIndex = 0;
    // True right after a width wrap: leading spaces at the new line are dropped.
    let atWrappedLineStart = false;

    const finalizeLine = (cause: LineCause): void => {
      // Trailing spaces (including ones at a wrap point) are not drawn.
      while (curTokens.length > 0 && curTokens[curTokens.length - 1]!.kind === "space") {
        const dropped = curTokens.pop()!;
        curWidth -= dropped.width;
      }
      if (curWidth < 0) curWidth = 0;

      const lh = emitLine(curTokens, lineX, availWidth, cause, cursorY, lineIndex === 0);
      cursorY += lh;
      lineIndex++;

      curTokens = [];
      curWidth = 0;
      lineX = continuationX;
      availWidth = Math.max(MIN_AVAIL_WIDTH, contentWidth - lineX);
    };

    for (const tok of tokens) {
      if (tok.kind === "break") {
        finalizeLine("newline");
        atWrappedLineStart = false;
        continue;
      }

      if (!wrap) {
        curTokens.push(tok);
        curWidth += tok.width;
        atWrappedLineStart = false;
        continue;
      }

      if (tok.kind === "space") {
        // Drop leading spaces at the start of a wrapped continuation line.
        if (curTokens.length === 0 && atWrappedLineStart) continue;
        // A space that does not fit at the end of the line is the wrap point:
        // drop it and start the next line.
        if (curTokens.length > 0 && curWidth + tok.width > availWidth + EPS) {
          finalizeLine("wrap");
          atWrappedLineStart = true;
          continue;
        }
        curTokens.push(tok);
        curWidth += tok.width;
        continue;
      }

      // Word: try to place it; wrap or break at code-point boundaries as needed.
      let word: WordToken = tok;
      while (true) {
        const remaining = availWidth - curWidth;
        if (word.width <= remaining + EPS) {
          curTokens.push(word);
          curWidth += word.width;
          atWrappedLineStart = false;
          break;
        }
        if (curTokens.length > 0) {
          finalizeLine("wrap");
          atWrappedLineStart = true;
          continue;
        }
        // Line is empty and the word is still too wide: break by code points.
        const split = takePrefixFitting(word.parts, availWidth, measureText);
        let chunkWidth = 0;
        for (const p of split.chunk) chunkWidth += p.width;
        curTokens.push({ kind: "word", parts: split.chunk, width: chunkWidth });
        curWidth += chunkWidth;
        atWrappedLineStart = false;
        if (split.rest === null) break;

        let restWidth = 0;
        for (const p of split.rest) restWidth += p.width;
        word = { kind: "word", parts: split.rest, width: restWidth };
        finalizeLine("wrap");
        atWrappedLineStart = true;
      }
    }
    finalizeLine("end");
    cursorY += para.spaceAfter;
  }

  const totalHeight = cursorY;

  // 7. Vertical anchor: overflow is centered around the box (PowerPoint /
  // Google Slides let text spill symmetrically past the box for middle/bottom
  // anchors instead of pinning it to the top).
  let offset = 0;
  if (anchor === "middle") offset = (contentHeight - totalHeight) / 2;
  else if (anchor === "bottom") offset = contentHeight - totalHeight;

  let lines: LaidOutLine[] = laidLines;
  if (offset !== 0) {
    for (const line of lines) {
      line.y += offset;
      line.baselineY += offset;
      for (const run of line.runs) run.baselineY += offset;
      if (line.bullet !== undefined) line.bullet.baselineY += offset;
    }
  }
  // Distributed vertical anchor spreads lines across the content box with
  // equal gaps (first line at top, last line at bottom) when they fit.
  if (anchor === "distributed" && lines.length > 1 && totalHeight <= contentHeight + 0.01) {
    const first = lines[0]!;
    const last = lines[lines.length - 1]!;
    const span = last.y + last.height - first.y;
    const gap = Math.max(0, (contentHeight - span) / (lines.length - 1));
    if (gap > 0) {
      let shift = -first.y;
      for (const line of lines) {
        line.y += shift;
        line.baselineY += shift;
        for (const run of line.runs) run.baselineY += shift;
        if (line.bullet !== undefined) line.bullet.baselineY += shift;
        shift += gap;
      }
    }
  }

  const overflow = totalHeight > contentHeight + 0.01;

  // 8. Clip lines whose top is at or beyond the content box bottom.
  if (clipLines) {
    lines = lines.filter((line) => line.y < contentHeight);
  }

  return {
    lines,
    totalHeight,
    contentWidth,
    contentHeight,
    overflow,
    fontScale,
  };
}
