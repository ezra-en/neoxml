import { describe, expect, test } from "bun:test";
import { createCanvasTextMeasurer } from "../src/layout/measure.ts";
import { layoutText } from "../src/layout/text.ts";
import type {
  FontSpec,
  RGBA,
  TextMeasurer,
  TextParagraph,
  TextRun,
} from "../src/scene/types.ts";

const BLACK: RGBA = { r: 0, g: 0, b: 0, a: 1 };

function run(text: string, overrides: Partial<TextRun> = {}): TextRun {
  return {
    text,
    fontSize: 20,
    fontFamily: "Arial",
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    color: BLACK,
    ...overrides,
  };
}

function para(
  runs: TextRun[],
  overrides: Partial<TextParagraph> = {},
): TextParagraph {
  return {
    runs,
    align: "left",
    level: 0,
    marginLeft: 0,
    indent: 0,
    spaceBefore: 0,
    spaceAfter: 0,
    ...overrides,
  };
}

/** Deterministic measurer with explicit ascent/descent ratios (of fontSize). */
function ratioMeasurer(
  ascentRatio: number,
  descentRatio: number,
): TextMeasurer & { metricCalls: number } {
  const m = {
    metricCalls: 0,
    measure(text: string, font: FontSpec): number {
      return text.length * font.fontSize * 0.5;
    },
    metrics(font: FontSpec): { ascent: number; descent: number } {
      m.metricCalls++;
      return {
        ascent: ascentRatio * font.fontSize,
        descent: descentRatio * font.fontSize,
      };
    },
  };
  return m;
}

/** Fixed-width measurer without metrics(); layout uses 0.8/0.2 fallback. */
function plainMeasurer(): TextMeasurer {
  return {
    measure(text, font) {
      return text.length * font.fontSize * 0.5;
    },
  };
}

// ---------------------------------------------------------------------------
// Normalized baseline placement (display faces / line spacing)
// ---------------------------------------------------------------------------

describe("layoutText baseline model", () => {
  test("tall display metrics (Koulen-like) at 80% line spacing", () => {
    // Koulen: ascent 1.2207em, descent 0.5859em, 100pt -> 416.67px at 3.125x.
    const m = ratioMeasurer(1.2207, 0.5859);
    const fs = 100 * (96 / 72) * 3.125; // 416.666...
    const r = layoutText(
      [
        para([run("PRAYER", { fontSize: fs, fontFamily: "Koulen" })], {
          lineSpacing: { type: "percent", value: 0.8 },
        }),
      ],
      2000,
      1000,
      m,
    );
    const line = r.lines[0]!;
    expect(line.height).toBeCloseTo(400, 6); // 1.2 * 0.8 * fs

    // base = 1.2 * fs = 500; normalizedAscent = 500 * a / (a + d);
    // compressed leading = (400 - 500) * 0.75 = -75.
    const expectedOffset = 500 * (1.2207 / (1.2207 + 0.5859)) - 75;
    expect(expectedOffset).toBeCloseTo(262.83, 1);
    expect(line.baselineY).toBeCloseTo(expectedOffset, 6);
    // The old centered-raw-box formula would be ~332px (far too low).
    const oldOffset = (400 - (1.2207 + 0.5859) * fs) / 2 + 1.2207 * fs;
    expect(oldOffset - line.baselineY).toBeGreaterThan(60);
  });

  test("Bebas Neue-like metrics at 80% line spacing", () => {
    // Bebas Neue win metrics: ascent 0.95em, descent 0.35em.
    const m = ratioMeasurer(0.95, 0.35);
    const fs = 416.6667;
    const r = layoutText(
      [para([run("Worship", { fontSize: fs, fontFamily: "Bebas Neue" })], {
        lineSpacing: { type: "percent", value: 0.8 },
      })],
      2000,
      1000,
      m,
    );
    const line = r.lines[0]!;
    expect(line.height).toBeCloseTo(400, 4);
    // normalizedAscent = 500 * 0.95 / 1.3 = 365.3846; -75 => 290.3846
    // (matches reference pixel baseline 290.75px within <1px).
    expect(line.baselineY).toBeCloseTo(290.3846, 3);
    expect(Math.abs(line.baselineY - 290.75)).toBeLessThan(1);
  });

  test("100% spacing uses proportional ascent, not centered raw box", () => {
    // Montserrat: ascent 0.968em, descent 0.251em.
    const m = ratioMeasurer(0.968, 0.251);
    const fs = 104.1667;
    const r = layoutText(
      [para([run("Now, Dear Lord", { fontSize: fs, fontFamily: "Montserrat" })])],
      2000,
      500,
      m,
    );
    const line = r.lines[0]!;
    expect(line.height).toBeCloseTo(125, 4);
    const normalizedAscent = 1.2 * fs * (0.968 / (0.968 + 0.251));
    expect(line.baselineY).toBeCloseTo(normalizedAscent, 6);
    // Raw centered box would give 0.6em + (a-d)/2 = 0.9585em instead of
    // 0.9529em; Playfair/Koulen differ far more.
    expect(line.baselineY).toBeCloseTo(99.26, 1);
  });

  test("expanded spacing (115%) centers extra leading; points > base too", () => {
    const m = ratioMeasurer(0.968, 0.251);
    const fs = 104.1667;
    const base = 1.2 * fs;
    const normalizedAscent = base * (0.968 / (0.968 + 0.251));
    const lh = base * 1.15; // 143.75
    const pct = layoutText(
      [para([run("Refrain:", { fontSize: fs })], {
        lineSpacing: { type: "percent", value: 1.15 },
      })],
      2000,
      500,
      m,
    );
    expect(pct.lines[0]!.height).toBeCloseTo(lh, 4);
    expect(pct.lines[0]!.baselineY).toBeCloseTo(
      normalizedAscent + (lh - base) / 2,
      6,
    );
    expect(pct.lines[0]!.baselineY).toBeCloseTo(108.64, 1);

    const pts = layoutText(
      [para([run("Refrain:", { fontSize: fs })], {
        lineSpacing: { type: "points", value: 150 },
      })],
      2000,
      500,
      m,
    );
    expect(pts.lines[0]!.height).toBe(150);
    expect(pts.lines[0]!.baselineY).toBeCloseTo(
      normalizedAscent + (150 - base) / 2,
      6,
    );
  });

  test("compressed points spacing shifts baseline up by 75% of reduction", () => {
    const m = ratioMeasurer(0.968, 0.251);
    const fs = 100;
    const base = 120;
    const normalizedAscent = base * (0.968 / (0.968 + 0.251));
    const r = layoutText(
      [para([run("Tight", { fontSize: fs })], {
        lineSpacing: { type: "points", value: 60 },
      })],
      500,
      300,
      m,
    );
    expect(r.lines[0]!.height).toBe(60);
    expect(r.lines[0]!.baselineY).toBeCloseTo(
      normalizedAscent + (60 - base) * 0.75,
      6,
    );
  });

  test("tall display metrics at 100% spacing (Koulen slide-13 case)", () => {
    const m = ratioMeasurer(1.2207, 0.5859);
    const fs = 200;
    const r = layoutText(
      [para([run("Kindly TURN YOUR\nPHONES TO EITHER:", { fontSize: fs })])],
      2000,
      487.75,
      m,
      { anchor: "middle" },
    );
    const lineHeight = 240;
    expect(r.totalHeight).toBeCloseTo(480, 6);
    const anchorOffset = (487.75 - 480) / 2;
    const normalizedAscent = lineHeight * (1.2207 / (1.2207 + 0.5859));
    expect(normalizedAscent).toBeCloseTo(162.16, 1);
    expect(r.lines[0]!.y).toBeCloseTo(anchorOffset, 6);
    expect(r.lines[0]!.baselineY).toBeCloseTo(
      anchorOffset + normalizedAscent,
      6,
    );
    expect(r.lines[1]!.baselineY - r.lines[0]!.baselineY).toBeCloseTo(
      lineHeight,
      6,
    );
  });

  test("anchor top/middle/bottom shift baselines consistently for display fonts", () => {
    const m = ratioMeasurer(1.2207, 0.5859);
    const p = para([run("PRAYER\nMEETING", { fontSize: 400 })], {
      lineSpacing: { type: "percent", value: 0.8 },
    });
    // lineHeight = 384; totalHeight = 768; contentHeight = 1000.
    const expectedOffset = 480 * (1.2207 / (1.2207 + 0.5859)) + (384 - 480) * 0.75;
    const top = layoutText([p], 2000, 1000, m, { anchor: "top" });
    const middle = layoutText([p], 2000, 1000, m, { anchor: "middle" });
    const bottom = layoutText([p], 2000, 1000, m, { anchor: "bottom" });
    expect(top.totalHeight).toBeCloseTo(768, 6);
    expect(top.lines[0]!.baselineY).toBeCloseTo(expectedOffset, 6);
    const midOffset = (1000 - 768) / 2;
    expect(middle.lines[0]!.y).toBeCloseTo(midOffset, 6);
    expect(middle.lines[0]!.baselineY).toBeCloseTo(midOffset + expectedOffset, 6);
    expect(middle.lines[0]!.runs[0]!.baselineY).toBeCloseTo(
      midOffset + expectedOffset,
      6,
    );
    expect(middle.lines[1]!.baselineY).toBeCloseTo(
      midOffset + expectedOffset + 384,
      6,
    );
    expect(bottom.lines[0]!.y).toBeCloseTo(1000 - 768, 6);
    expect(bottom.lines[0]!.baselineY).toBeCloseTo(
      1000 - 768 + expectedOffset,
      6,
    );
  });

  test("fallback metrics (no measurer.metrics) normalize 0.8/0.2", () => {
    const m = plainMeasurer();
    const r = layoutText([para([run("Hi")])], 200, 100, m);
    expect(r.lines[0]!.height).toBe(24);
    // normalizedAscent = 1.2 * 20 * 0.8 = 19.2 (base line height = 24)
    expect(r.lines[0]!.baselineY).toBeCloseTo(19.2, 10);
    expect(r.lines[0]!.runs[0]!.baselineY).toBeCloseTo(19.2, 10);

    const expanded = layoutText(
      [para([run("Hi")], { lineSpacing: { type: "percent", value: 1.5 } })],
      200,
      100,
      m,
    );
    expect(expanded.lines[0]!.baselineY).toBeCloseTo(25.2, 10);

    const compressed = layoutText(
      [para([run("Hi")], { lineSpacing: { type: "points", value: 10 } })],
      200,
      100,
      m,
    );
    expect(compressed.lines[0]!.baselineY).toBeCloseTo(8.7, 10);
  });

  test("largest-font run supplies baseline metrics for mixed-size line", () => {
    const m = ratioMeasurer(1.2207, 0.5859);
    const r = layoutText(
      [para([run("a", { fontSize: 10 }), run("B", { fontSize: 100 })])],
      500,
      300,
      m,
    );
    const line = r.lines[0]!;
    expect(line.height).toBeCloseTo(120, 6);
    const expected = 120 * (1.2207 / (1.2207 + 0.5859));
    expect(line.baselineY).toBeCloseTo(expected, 6);
    expect(line.runs[0]!.baselineY).toBeCloseTo(expected, 6);
    expect(line.runs[1]!.baselineY).toBeCloseTo(expected, 6);
  });

  test("fontScale scales normalized baseline linearly", () => {
    const m = ratioMeasurer(0.968, 0.251);
    const r1 = layoutText(
      [para([run("Hello", { fontSize: 100 })])],
      500,
      300,
      m,
    );
    const r2 = layoutText(
      [para([run("Hello", { fontSize: 100 })])],
      500,
      300,
      m,
      { fontScale: 0.5 },
    );
    expect(r2.lines[0]!.baselineY).toBeCloseTo(r1.lines[0]!.baselineY * 0.5, 6);
  });

  test("overflow lines are kept when clipLines is false", () => {
    const m = plainMeasurer();
    const p = para([run("a\nb\nc")]); // 3 * 24 = 72, contentHeight 48
    const clipped = layoutText([p], 200, 48, m);
    expect(clipped.lines.map((l) => l.y)).toEqual([0, 24]);
    const unclipped = layoutText([p], 200, 48, m, { clipLines: false });
    expect(unclipped.lines.map((l) => l.y)).toEqual([0, 24, 48]);
    expect(unclipped.lines.length).toBe(3);
    expect(unclipped.overflow).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Canvas measurer metrics probing
// ---------------------------------------------------------------------------

describe("createCanvasTextMeasurer metric probe", () => {
  test("probes at 1000px, scales to requested size and caches per style", () => {
    let ctxFont = "";
    let measureCalls = 0;
    const fakeCtx = {
      get font() {
        return ctxFont;
      },
      set font(value: string) {
        ctxFont = value;
      },
      measureText(text: string) {
        measureCalls++;
        const match = /(\d+(?:\.\d+)?)px/.exec(ctxFont);
        const size = match ? Number(match[1]) : 0;
        return {
          width: text.length * size * 0.5,
          fontBoundingBoxAscent: size * 0.75,
          fontBoundingBoxDescent: size * 0.25,
        };
      },
    } as unknown as CanvasRenderingContext2D;

    const measurer = createCanvasTextMeasurer(fakeCtx);
    const font: FontSpec = {
      fontSize: 20,
      fontFamily: "Montserrat Medium",
      bold: false,
      italic: false,
    };
    expect(measurer.metrics!(font)).toEqual({ ascent: 15, descent: 5 });
    expect(measureCalls).toBe(1);
    expect(ctxFont).toBe('1000px "Montserrat Medium"');

    // Same style at another size: scaled from the cached probe, no new call.
    expect(
      measurer.metrics!({ ...font, fontSize: 40 }),
    ).toEqual({ ascent: 30, descent: 10 });
    expect(measureCalls).toBe(1);

    // Bold is a separate style and triggers a new probe.
    const bold: FontSpec = { ...font, bold: true };
    expect(measurer.metrics!(bold)).toEqual({ ascent: 15, descent: 5 });
    expect(measureCalls).toBe(2);
    expect(ctxFont).toBe('bold 1000px "Montserrat Medium"');
  });

  test("falls back to 0.8/0.2 ratios when bounding box metrics are absent", () => {
    const fakeCtx = {
      font: "",
      measureText() {
        return {
          width: 10,
          fontBoundingBoxAscent: undefined,
          fontBoundingBoxDescent: undefined,
        };
      },
    } as unknown as CanvasRenderingContext2D;
    const measurer = createCanvasTextMeasurer(fakeCtx);
    const metrics = measurer.metrics!({
      fontSize: 20,
      fontFamily: "Arial",
      bold: false,
      italic: false,
    });
    expect(metrics.ascent).toBeCloseTo(16, 10);
    expect(metrics.descent).toBeCloseTo(4, 10);
  });
});
