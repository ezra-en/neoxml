import { describe, expect, test } from "bun:test";
import { buildFontString, createCanvasTextMeasurer } from "../src/layout/measure.ts";
import { layoutText } from "../src/layout/text.ts";
import type {
  FontSpec,
  LaidOutText,
  RGBA,
  TextBullet,
  TextMeasurer,
  TextParagraph,
  TextRun,
} from "../src/scene/types.ts";

const BLACK: RGBA = { r: 0, g: 0, b: 0, a: 1 };
const RED: RGBA = { r: 255, g: 0, b: 0, a: 1 };

/** 20px font → 10px per char, lineHeight 24, ascent 16, descent 4, baseline 18. */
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

interface CountingMeasurer extends TextMeasurer {
  calls: number;
  texts: string[];
  duplicateCalls: number;
}

/** Deterministic fixed-width measurer: width = text.length * fontSize * 0.5. */
function makeMeasurer(): CountingMeasurer {
  const seen = new Set<string>();
  const m: CountingMeasurer = {
    calls: 0,
    texts: [],
    duplicateCalls: 0,
    measure(text, font) {
      m.calls++;
      m.texts.push(text);
      const key = `${font.italic ? "i" : "n"}${font.bold ? "b" : "n"}|${font.fontSize}|${font.fontFamily}\u0000${text}`;
      if (seen.has(key)) m.duplicateCalls++;
      seen.add(key);
      return text.length * font.fontSize * 0.5;
    },
  };
  return m;
}

function lineTexts(layout: LaidOutText): string[] {
  return layout.lines.map((line) => line.runs.map((r) => r.text).join(""));
}

// ---------------------------------------------------------------------------
// buildFontString / canvas measurer
// ---------------------------------------------------------------------------

describe("buildFontString", () => {
  const base: FontSpec = {
    fontSize: 16,
    fontFamily: "Arial",
    bold: false,
    italic: false,
  };

  test("style keywords and size come before the family", () => {
    expect(buildFontString(base)).toBe("16px Arial");
    expect(buildFontString({ ...base, bold: true })).toBe("bold 16px Arial");
    expect(buildFontString({ ...base, italic: true })).toBe(
      "italic 16px Arial",
    );
    expect(buildFontString({ ...base, bold: true, italic: true })).toBe(
      "italic bold 16px Arial",
    );
    expect(buildFontString({ ...base, fontSize: 12.5 })).toBe("12.5px Arial");
  });

  test("quotes multi-word families, not generics or already-quoted names", () => {
    expect(buildFontString({ ...base, fontFamily: "Montserrat Medium" })).toBe(
      '16px "Montserrat Medium"',
    );
    expect(buildFontString({ ...base, fontFamily: "sans-serif" })).toBe(
      "16px sans-serif",
    );
    expect(buildFontString({ ...base, fontFamily: "serif" })).toBe(
      "16px serif",
    );
    expect(buildFontString({ ...base, fontFamily: "monospace" })).toBe(
      "16px monospace",
    );
    expect(buildFontString({ ...base, fontFamily: "Georgia" })).toBe(
      "16px Georgia",
    );
    expect(
      buildFontString({ ...base, fontFamily: '"Times New Roman"' }),
    ).toBe('16px "Times New Roman"');
    expect(buildFontString({ ...base, fontFamily: "'Trebuchet MS'" })).toBe(
      "16px 'Trebuchet MS'",
    );
    expect(buildFontString({ ...base, fontFamily: "  Inter  " })).toBe(
      "16px Inter",
    );
  });

  test("keeps fallback lists with commas as-is", () => {
    expect(
      buildFontString({
        ...base,
        fontFamily: "Arial, Helvetica, sans-serif",
      }),
    ).toBe("16px Arial, Helvetica, sans-serif");
    expect(
      buildFontString({ ...base, fontFamily: "Times New Roman, serif" }),
    ).toBe("16px Times New Roman, serif");
  });
});

describe("createCanvasTextMeasurer", () => {
  test("measures via the 2D context, caches by font+text, and reads metrics", () => {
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
        const factor = ctxFont.startsWith("bold ") ||
          ctxFont.startsWith("italic bold ")
          ? 1.1
          : 1;
        return {
          width: text.length * size * 0.5 * factor,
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

    // Empty text short-circuits without touching the context.
    expect(measurer.measure("", font)).toBe(0);
    expect(measureCalls).toBe(0);

    expect(measurer.measure("abcd", font)).toBe(40);
    expect(ctxFont).toBe('20px "Montserrat Medium"');
    expect(measureCalls).toBe(1);

    // Same font + text → cache hit, no extra context call.
    expect(measurer.measure("abcd", font)).toBe(40);
    expect(measureCalls).toBe(1);

    // Different font → measured again.
    const boldFont: FontSpec = { ...font, bold: true };
    expect(measurer.measure("abcd", boldFont)).toBeCloseTo(44, 10);
    expect(ctxFont).toBe('bold 20px "Montserrat Medium"');
    expect(measureCalls).toBe(2);

    // Metrics from fontBoundingBoxAscender/Descent (and cached).
    expect(measurer.metrics?.(boldFont)).toEqual({ ascent: 15, descent: 5 });
    expect(measureCalls).toBe(3);
    expect(measurer.metrics?.(boldFont)).toEqual({ ascent: 15, descent: 5 });
    expect(measureCalls).toBe(3);
  });

  test("falls back to 0.8/0.2 * fontSize when font bounding box metrics are absent", () => {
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
    expect(
      measurer.metrics?.({
        fontSize: 20,
        fontFamily: "Arial",
        bold: false,
        italic: false,
      }),
    ).toEqual({ ascent: 16, descent: 4 });
  });

  test("environment smoke: throws without canvas, or measures when OffscreenCanvas exists", () => {
    if (
      typeof OffscreenCanvas === "undefined" &&
      typeof document === "undefined"
    ) {
      expect(() => createCanvasTextMeasurer()).toThrow(
        /no 2D canvas context/i,
      );
    } else {
      const measurer = createCanvasTextMeasurer();
      const width = measurer.measure("Hello", {
        fontSize: 20,
        fontFamily: "Arial",
        bold: false,
        italic: false,
      });
      expect(Number.isFinite(width)).toBe(true);
      expect(width).toBeGreaterThanOrEqual(0);
      expect(measurer.measure("", { fontSize: 20, fontFamily: "Arial", bold: false, italic: false })).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Basic layout
// ---------------------------------------------------------------------------

describe("layoutText basics", () => {
  test("single paragraph/run: geometry, baseline, style copy", () => {
    const m = makeMeasurer();
    const input = run("Hi");
    const result = layoutText([para([input])], 200, 100, m);

    expect(result.contentWidth).toBe(200);
    expect(result.contentHeight).toBe(100);
    expect(result.totalHeight).toBe(24);
    expect(result.overflow).toBe(false);
    expect(result.fontScale).toBe(1);
    expect(result.lines.length).toBe(1);

    const line = result.lines[0]!;
    expect(line.paragraphIndex).toBe(0);
    expect(line.x).toBe(0);
    expect(line.y).toBe(0);
    expect(line.width).toBe(20);
    expect(line.height).toBe(24);
    expect(line.baselineY).toBeCloseTo(19.2, 10); // 1.2 * 20 * 0.8
    expect(line.bullet).toBeUndefined();
    expect(line.runs.length).toBe(1);

    const r0 = line.runs[0]!;
    expect(r0.text).toBe("Hi");
    expect(r0.x).toBe(0);
    expect(r0.width).toBe(20);
    expect(r0.baselineY).toBeCloseTo(19.2, 10);
    expect(r0.style.fontSize).toBe(20);
    expect(r0.style).not.toBe(input);
    expect(input.fontSize).toBe(20);
  });

  test("empty paragraphs array returns empty result with normalized fontScale", () => {
    const m = makeMeasurer();
    expect(layoutText([], 300, 120, m)).toEqual({
      lines: [],
      totalHeight: 0,
      contentWidth: 300,
      contentHeight: 120,
      overflow: false,
      fontScale: 1,
    });
    expect(layoutText([], 300, 120, m, { fontScale: 0.5 })).toEqual({
      lines: [],
      totalHeight: 0,
      contentWidth: 300,
      contentHeight: 120,
      overflow: false,
      fontScale: 0.5,
    });
    expect(layoutText([], 300, 120, m, { fontScale: 0 }).fontScale).toBe(1);
    expect(layoutText([], 300, 120, m, { fontScale: -2 }).fontScale).toBe(1);
    expect(
      layoutText([], 300, 120, m, { fontScale: Number.NaN }).fontScale,
    ).toBe(1);
    expect(m.calls).toBe(0);
  });

  test("empty paragraph (no runs / empty run) emits a blank fallback line", () => {
    const m = makeMeasurer();
    const r1 = layoutText([para([])], 200, 100, m);
    expect(r1.lines.length).toBe(1);
    const line = r1.lines[0]!;
    expect(line.runs).toEqual([]);
    expect(line.x).toBe(0);
    expect(line.y).toBe(0);
    expect(line.width).toBe(0);
    expect(line.height).toBeCloseTo(21.6, 10); // 18 * 1.2
    expect(line.baselineY).toBeCloseTo(17.28, 10); // 1.2 * 18 * 0.8
    expect(r1.totalHeight).toBeCloseTo(21.6, 10);

    // An empty run keeps its own style for the blank line box (20px -> 24px),
    // instead of falling back to 18px; a run-less paragraph uses the fallback.
    const r2 = layoutText([para([run("")])], 200, 100, m);
    expect(r2.lines.length).toBe(1);
    expect(r2.lines[0]!.runs).toEqual([]);
    expect(r2.lines[0]!.height).toBeCloseTo(24, 10);
    expect(r2.totalHeight).toBeCloseTo(24, 10);

    const r2b = layoutText([para([run("", { fontSize: 40 })])], 200, 100, m);
    expect(r2b.lines[0]!.height).toBeCloseTo(48, 10); // 40 * 1.2
    expect(r2b.totalHeight).toBeCloseTo(48, 10);

    // lineSpacing percent applies to blank-line height too.
    const r3 = layoutText(
      [para([], { lineSpacing: { type: "percent", value: 2 } })],
      200,
      100,
      m,
    );
    expect(r3.lines[0]!.height).toBeCloseTo(43.2, 10); // 18 * 1.2 * 2
    expect(r3.totalHeight).toBeCloseTo(43.2, 10);
  });
});

// ---------------------------------------------------------------------------
// Wrapping
// ---------------------------------------------------------------------------

describe("layoutText wrapping", () => {
  test("wraps greedily at spaces, drops wrap-point spaces, no leading spaces", () => {
    const m = makeMeasurer();
    const result = layoutText(
      [para([run("one two three four five")])],
      100,
      300,
      m,
    );

    expect(lineTexts(result)).toEqual(["one two", "three four", "five"]);
    expect(result.lines.map((l) => l.width)).toEqual([70, 100, 40]);
    expect(result.lines.map((l) => l.y)).toEqual([0, 24, 48]);
    expect(result.lines.map((l) => l.baselineY)).toEqual([
      expect.closeTo(19.2, 10),
      expect.closeTo(43.2, 10),
      expect.closeTo(67.2, 10),
    ]);
    expect(result.totalHeight).toBe(72);

    for (const line of result.lines) {
      expect(line.x).toBe(0);
      expect(line.height).toBe(24);
      expect(line.runs.length).toBe(1);
      expect(line.runs[0]!.x).toBe(0);
      const sum = line.runs.reduce((acc, r) => acc + r.width, 0);
      expect(sum).toBeCloseTo(line.width, 10);
      expect(line.width).toBeLessThanOrEqual(100 + 1e-9);
    }
  });

  test("breaks a single word wider than the line at code-point boundaries", () => {
    const m = makeMeasurer();
    const result = layoutText(
      [para([run("abcdefghijklmnopqrstuvwxyz")])],
      100,
      500,
      m,
    );
    expect(lineTexts(result)).toEqual([
      "abcdefghij",
      "klmnopqrst",
      "uvwxyz",
    ]);
    expect(result.lines.map((l) => l.width)).toEqual([100, 100, 60]);
    expect(result.totalHeight).toBe(72);
  });

  test("does not split surrogate pairs when breaking long words", () => {
    const m = makeMeasurer();
    // Each emoji is 2 UTF-16 units → 20px wide with the fake measurer.
    const result = layoutText(
      [para([run("😀😀😀")])],
      30,
      300,
      m,
    );
    expect(lineTexts(result)).toEqual(["😀", "😀", "😀"]);
    expect(result.lines.map((l) => l.width)).toEqual([20, 20, 20]);
  });

  test("keeps run boundaries inside a mixed-run word (char break)", () => {
    const m = makeMeasurer();
    const bold = run("ABC", { bold: true });
    const normal = run("DEFGHIJKL");
    const result = layoutText([para([bold, normal])], 100, 300, m);

    expect(lineTexts(result)).toEqual(["ABCDEFGHIJ", "KL"]);
    const l1 = result.lines[0]!;
    expect(l1.width).toBe(100);
    expect(l1.runs.map((r) => [r.text, r.x, r.width])).toEqual([
      ["ABC", 0, 30],
      ["DEFGHIJ", 30, 70],
    ]);
    expect(l1.runs[0]!.style.bold).toBe(true);
    expect(l1.runs[0]!.style).not.toBe(bold);
    expect(l1.runs[1]!.style.bold).toBe(false);

    const l2 = result.lines[1]!;
    expect(l2.runs.map((r) => [r.text, r.x, r.width])).toEqual([
      ["KL", 0, 20],
    ]);
    expect(l2.width).toBe(20);
  });

  test("wraps mixed-run paragraph on whole-word boundaries, preserving styles", () => {
    const m = makeMeasurer();
    const result = layoutText(
      [
        para([
          run("go "),
          run("big", { bold: true }),
          run("word"),
          run(" now"),
        ]),
      ],
      100,
      300,
      m,
    );

    expect(lineTexts(result)).toEqual(["go bigword", "now"]);
    const l1 = result.lines[0]!;
    expect(l1.width).toBe(100);
    expect(
      l1.runs.map((r) => [r.text, r.x, r.width, r.style.bold]),
    ).toEqual([
      ["go ", 0, 30, false],
      ["big", 30, 30, true],
      ["word", 60, 40, false],
    ]);

    const l2 = result.lines[1]!;
    expect(l2.width).toBe(30);
    expect(l2.runs.map((r) => [r.text, r.x, r.width])).toEqual([
      ["now", 0, 30],
    ]);
  });

  test("hard newlines force line breaks and blank lines", () => {
    const m = makeMeasurer();
    const result = layoutText([para([run("a\nb")])], 200, 300, m);
    expect(lineTexts(result)).toEqual(["a", "b"]);
    expect(result.lines.map((l) => l.y)).toEqual([0, 24]);
    expect(result.lines.map((l) => l.paragraphIndex)).toEqual([0, 0]);

    const withBlank = layoutText([para([run("a\n\nb")])], 200, 300, m);
    expect(lineTexts(withBlank)).toEqual(["a", "", "b"]);
    expect(withBlank.lines[1]!.runs).toEqual([]);
    expect(withBlank.lines[1]!.width).toBe(0);
    expect(withBlank.lines[1]!.height).toBeCloseTo(21.6, 10); // fallback 18 * 1.2
    expect(withBlank.lines[1]!.baselineY).toBeCloseTo(41.28, 10); // 24 + 17.28
    expect(withBlank.lines[0]!.y).toBe(0);
    expect(withBlank.lines[1]!.y).toBe(24);
    expect(withBlank.lines[2]!.y).toBeCloseTo(45.6, 10);
    expect(withBlank.totalHeight).toBeCloseTo(69.6, 10);

    // trailing newline yields a trailing empty line
    const trailing = layoutText([para([run("x\n")])], 200, 300, m);
    expect(lineTexts(trailing)).toEqual(["x", ""]);
  });

  test("trailing spaces dropped, leading/internal spaces kept", () => {
    const m = makeMeasurer();
    const r = layoutText([para([run("  ab  cd  ")])], 200, 100, m);
    expect(lineTexts(r)).toEqual(["  ab  cd"]);
    expect(r.lines[0]!.width).toBe(80); // 8 chars * 10
  });

  test("wrap: false only breaks on explicit newlines and still measures widths", () => {
    const m = makeMeasurer();
    const result = layoutText([para([run("hello world")])], 50, 20, m, {
      wrap: false,
    });
    expect(lineTexts(result)).toEqual(["hello world"]);
    const line = result.lines[0]!;
    expect(line.width).toBe(110);
    expect(line.height).toBe(24);
    expect(line.x).toBe(0);
    expect(line.runs[0]!.x).toBe(0);
    expect(result.overflow).toBe(true);
    expect(result.totalHeight).toBe(24);

    const multiline = layoutText([para([run("ab\ncd")])], 50, 200, m, {
      wrap: false,
    });
    expect(lineTexts(multiline)).toEqual(["ab", "cd"]);
    expect(multiline.totalHeight).toBe(48);

    const right = layoutText(
      [para([run("hello world")], { align: "right" })],
      50,
      200,
      m,
      { wrap: false, clipLines: false },
    );
    expect(right.lines[0]!.x).toBe(-60); // 0 + (50 - 110)

    const justify = layoutText(
      [para([run("aa bb cc dd")], { align: "justify" })],
      50,
      200,
      m,
      { wrap: false, clipLines: false },
    );
    expect(lineTexts(justify)).toEqual(["aa bb cc dd"]);
    expect(justify.lines.length).toBe(1);
    expect(justify.lines[0]!.runs.map((r) => r.text)).toEqual([
      "aa bb cc dd",
    ]);
    expect(justify.lines[0]!.runs[0]!.x).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Alignment & justification
// ---------------------------------------------------------------------------

describe("layoutText alignment and justification", () => {
  test("aligns lines left/center/right within the available width", () => {
    const m = makeMeasurer();
    const width = 200;
    const text = "Hello"; // 50px

    const left = layoutText([para([run(text)], { align: "left" })], width, 100, m);
    expect(left.lines[0]!.x).toBe(0);
    expect(left.lines[0]!.runs[0]!.x).toBe(0);

    const center = layoutText(
      [para([run(text)], { align: "center" })],
      width,
      100,
      m,
    );
    expect(center.lines[0]!.x).toBe(75);
    expect(center.lines[0]!.runs[0]!.x).toBe(75);
    expect(center.lines[0]!.width).toBe(50);

    const right = layoutText(
      [para([run(text)], { align: "right" })],
      width,
      100,
      m,
    );
    expect(right.lines[0]!.x).toBe(150);
    expect(right.lines[0]!.runs[0]!.x).toBe(150);

    // Alignment uses the width remaining after the line's x offset.
    const rightMargin = layoutText(
      [para([run(text)], { align: "right", marginLeft: 20 })],
      width,
      100,
      m,
    );
    expect(rightMargin.lines[0]!.x).toBe(150); // 20 + (180 - 50)

    const centerMargin = layoutText(
      [para([run(text)], { align: "center", marginLeft: 20 })],
      width,
      100,
      m,
    );
    expect(centerMargin.lines[0]!.x).toBe(85); // 20 + (180 - 50) / 2
  });

  test("justify distributes extra space equally between inter-word gaps on wrapped lines", () => {
    const m = makeMeasurer();
    const result = layoutText(
      [para([run("aa bb cc dd")], { align: "justify" })],
      100,
      300,
      m,
    );

    expect(lineTexts(result)).toEqual(["aa bb cc", "dd"]);
    const l1 = result.lines[0]!;
    expect(l1.x).toBe(0);
    expect(l1.width).toBe(80); // natural width: 20 + 10 + 20 + 10 + 20
    expect(l1.runs.map((r) => [r.text, r.x, r.width])).toEqual([
      ["aa", 0, 20],
      [" ", 20, 10],
      ["bb", 40, 20], // 30 + 10 extra
      [" ", 60, 10],
      ["cc", 80, 20], // 70 + 10 extra
    ]);
    for (const r of l1.runs) expect(r.baselineY).toBeCloseTo(19.2, 10);

    // Last line is not justified.
    const l2 = result.lines[1]!;
    expect(l2.width).toBe(20);
    expect(l2.x).toBe(0);
    expect(l2.runs.map((r) => [r.text, r.x, r.width])).toEqual([
      ["dd", 0, 20],
    ]);
    expect(result.totalHeight).toBe(48);
  });

  test("justify leaves newline-terminated lines and last lines left-aligned", () => {
    const m = makeMeasurer();
    const result = layoutText(
      [para([run("aa bb\ncc dd")], { align: "justify" })],
      100,
      300,
      m,
    );
    expect(lineTexts(result)).toEqual(["aa bb", "cc dd"]);
    expect(result.lines[0]!.runs.map((r) => [r.text, r.x, r.width])).toEqual([
      ["aa bb", 0, 50],
    ]);
    expect(result.lines[1]!.runs.map((r) => [r.text, r.x, r.width])).toEqual([
      ["cc dd", 0, 50],
    ]);
    expect(result.lines.map((l) => l.x)).toEqual([0, 0]);
    expect(result.lines.map((l) => l.width)).toEqual([50, 50]);
  });
});

// ---------------------------------------------------------------------------
// Spacing, indents, line spacing
// ---------------------------------------------------------------------------

describe("layoutText paragraphs", () => {
  test("spaceBefore/spaceAfter affect y positions and totalHeight", () => {
    const m = makeMeasurer();
    const result = layoutText(
      [
        para([run("a")], { spaceBefore: 5, spaceAfter: 7 }),
        para([run("b")], { spaceBefore: 3, spaceAfter: 11 }),
      ],
      200,
      200,
      m,
    );
    expect(result.lines.map((l) => l.y)).toEqual([5, 39]);
    expect(result.lines.map((l) => l.paragraphIndex)).toEqual([0, 1]);
    expect(result.totalHeight).toBe(74); // 5 + 24 + 7 + 3 + 24 + 11
    expect(result.lines[1]!.runs[0]!.x).toBe(0);
  });

  test("lineSpacing percent scales line height; points uses the px value with a floor", () => {
    const m = makeMeasurer();

    const pct = layoutText(
      [para([run("a\nb")], { lineSpacing: { type: "percent", value: 1.5 } })],
      200,
      300,
      m,
    );
    // lineHeight = 20 * 1.2 * 1.5 = 36; base = 24, extra 12 centered (6):
    // baseline = 1.2 * 20 * 0.8 + 6 = 25.2
    expect(pct.lines.map((l) => l.height)).toEqual([36, 36]);
    expect(pct.lines.map((l) => l.baselineY)).toEqual([
      expect.closeTo(25.2, 10),
      expect.closeTo(61.2, 10),
    ]);
    expect(pct.totalHeight).toBe(72);

    const pts = layoutText(
      [para([run("a\nb")], { lineSpacing: { type: "points", value: 30 } })],
      200,
      300,
      m,
    );
    // base = 24, extra 6 centered (3): baseline = 19.2 + 3 = 22.2
    expect(pts.lines.map((l) => l.height)).toEqual([30, 30]);
    expect(pts.lines.map((l) => l.baselineY)).toEqual([
      expect.closeTo(22.2, 10),
      expect.closeTo(52.2, 10),
    ]);

    // Points smaller than 0.5 * maxFontSize are floored to 10px.
    const tiny = layoutText(
      [para([run("a\nb")], { lineSpacing: { type: "points", value: 4 } })],
      200,
      300,
      m,
    );
    expect(tiny.lines.map((l) => l.height)).toEqual([10, 10]);
    // lineHeight < base (24): baseline rises by 75% of the reduction:
    // 19.2 + (10 - 24) * 0.75 = 8.7.
    expect(tiny.lines.map((l) => l.baselineY)).toEqual([
      expect.closeTo(8.7, 10),
      expect.closeTo(18.7, 10),
    ]);
    expect(tiny.totalHeight).toBe(20);
  });

  test("first-line indent vs continuation lines; negative indent without bullet", () => {
    const m = makeMeasurer();

    const pos = layoutText(
      [para([run("abcdefghijkl")], { marginLeft: 20, indent: 30 })],
      150,
      300,
      m,
    );
    // first line x=50, avail=100 → "abcdefghij"; continuation x=20 → "kl"
    expect(lineTexts(pos)).toEqual(["abcdefghij", "kl"]);
    expect(pos.lines.map((l) => l.x)).toEqual([50, 20]);
    expect(pos.lines.map((l) => l.width)).toEqual([100, 20]);
    expect(pos.lines[1]!.runs[0]!.x).toBe(20);

    const neg = layoutText(
      [para([run("abcdefghij")], { marginLeft: 10, indent: -20 })],
      60,
      300,
      m,
    );
    // first line x=max(0, -10)=0, avail=60 → "abcdef"; continuation x=10 → "ghij"
    expect(lineTexts(neg)).toEqual(["abcdef", "ghij"]);
    expect(neg.lines.map((l) => l.x)).toEqual([0, 10]);
    expect(neg.lines.map((l) => l.width)).toEqual([60, 40]);
  });

  test("uses measurer.metrics of the largest-font run, fallback otherwise", () => {
    const withMetrics: TextMeasurer = {
      measure(text, font) {
        return text.length * font.fontSize * 0.5;
      },
      metrics(font) {
        return { ascent: 0.75 * font.fontSize, descent: 0.25 * font.fontSize };
      },
    };
    const r1 = layoutText(
      [para([run("Hi", { fontSize: 20 })])],
      200,
      100,
      withMetrics,
    );
    // lineHeight 24 = base 24, normalized ascent = 1.2 * 20 * 0.75 = 18
    expect(r1.lines[0]!.baselineY).toBe(18);

    const m = makeMeasurer();
    const r2 = layoutText(
      [para([run("a", { fontSize: 10 }), run("B", { fontSize: 30 })])],
      200,
      100,
      m,
    );
    // largest font 30 → lineHeight 36 = base 36, fallback metrics 24/6 →
    // normalized ascent = 1.2 * 30 * 0.8 = 28.8
    expect(r2.lines[0]!.height).toBe(36);
    expect(r2.lines[0]!.baselineY).toBeCloseTo(28.8, 10);
    expect(r2.lines[0]!.runs.map((r) => r.baselineY)).toEqual([
      expect.closeTo(28.8, 10),
      expect.closeTo(28.8, 10),
    ]);
    expect(r2.lines[0]!.runs[0]!.width).toBe(5);
    expect(r2.lines[0]!.runs[1]!.x).toBe(5);
    expect(r2.lines[0]!.runs[1]!.width).toBe(15);
  });
});

// ---------------------------------------------------------------------------
// Bullets
// ---------------------------------------------------------------------------

describe("layoutText bullets", () => {
  test("char bullet hangs in the gutter and attaches only to the first line", () => {
    const m = makeMeasurer();
    const result = layoutText(
      [
        para([run("Hello world")], {
          marginLeft: 40,
          indent: -20,
          bullet: {
            type: "char",
            char: "•",
            color: RED,
            fontFamily: "Georgia",
          },
        }),
      ],
      100,
      300,
      m,
    );

    // first line x=40 avail=60 → "Hello"; continuation x=40 → "world"
    expect(lineTexts(result)).toEqual(["Hello", "world"]);
    const l1 = result.lines[0]!;
    expect(l1.x).toBe(40);
    expect(l1.runs[0]!.x).toBe(40);
    expect(l1.bullet).toBeDefined();
    expect(l1.bullet!.text).toBe("•");
    expect(l1.bullet!.x).toBe(20); // max(0, 40 + (-20))
    expect(l1.bullet!.baselineY).toBe(l1.baselineY);
    expect(l1.bullet!.baselineY).toBeCloseTo(19.2, 10);
    expect(l1.bullet!.style.fontSize).toBe(20);
    expect(l1.bullet!.style.fontFamily).toBe("Georgia");
    expect(l1.bullet!.style.color).toEqual(RED);
    expect(l1.bullet!.style.bold).toBe(false);

    const l2 = result.lines[1]!;
    expect(l2.x).toBe(40);
    expect(l2.runs[0]!.x).toBe(40);
    expect(l2.bullet).toBeUndefined();

    // Char bullet inherits the run color/family when not overridden.
    const plain = layoutText(
      [
        para([run("x", { color: { r: 1, g: 2, b: 3, a: 1 }, fontFamily: "Arial" })], {
          bullet: { type: "char", char: "-" },
        }),
      ],
      200,
      100,
      m,
    );
    const b = plain.lines[0]!.bullet!;
    expect(b.text).toBe("-");
    expect(b.x).toBe(0);
    expect(b.style.color).toEqual({ r: 1, g: 2, b: 3, a: 1 });
    expect(b.style.fontFamily).toBe("Arial");
    expect(b.style.fontSize).toBe(20);
  });

  test("bullet with zero/positive indent sits at the first line's aligned x", () => {
    const m = makeMeasurer();
    const r = layoutText(
      [
        para([run("Item")], {
          marginLeft: 30,
          indent: 10,
          bullet: { type: "char", char: "•" },
        }),
      ],
      200,
      100,
      m,
    );
    const line = r.lines[0]!;
    expect(line.x).toBe(40);
    expect(line.runs[0]!.x).toBe(40);
    expect(line.bullet!.x).toBe(40);

    // Centered line: bullet follows line.x (per contract).
    const centered = layoutText(
      [
        para([run("Item")], {
          align: "center",
          bullet: { type: "char", char: "•" },
        }),
      ],
      200,
      100,
      m,
    );
    expect(centered.lines[0]!.x).toBe(80); // (200 - 40) / 2
    expect(centered.lines[0]!.bullet!.x).toBe(80);
  });

  test("bullet on an empty paragraph uses the fallback style", () => {
    const m = makeMeasurer();
    const r = layoutText(
      [para([], { bullet: { type: "char", char: "•" } })],
      200,
      100,
      m,
    );
    const line = r.lines[0]!;
    expect(line.runs).toEqual([]);
    expect(line.height).toBeCloseTo(21.6, 10);
    const b = line.bullet!;
    expect(b.text).toBe("•");
    expect(b.x).toBe(0);
    expect(b.baselineY).toBeCloseTo(17.28, 10);
    expect(b.style.fontSize).toBeCloseTo(18, 10);
    expect(b.style.fontFamily).toBe("Arial");
    expect(b.style.bold).toBe(false);
    expect(b.style.italic).toBe(false);
    expect(b.style.color).toEqual({ r: 0, g: 0, b: 0, a: 1 });
  });

  test("number bullets increment per level, respect startAt and reset deeper levels", () => {
    const m = makeMeasurer();
    const num = (format: string, startAt = 1): TextBullet => ({
      type: "number",
      format,
      startAt,
    });
    const result = layoutText(
      [
        para([run("one")], { level: 0, bullet: num("arabicPeriod") }),
        para([run("two")], { level: 0, bullet: num("arabicPeriod") }),
        para([run("sub a")], {
          level: 1,
          marginLeft: 40,
          indent: -20,
          bullet: num("arabicPeriod", 3),
        }),
        para([run("sub b")], {
          level: 1,
          marginLeft: 40,
          indent: -20,
          bullet: num("arabicPeriod", 3),
        }),
        para([run("three")], { level: 0, bullet: num("arabicPeriod") }), // resets level 1
        para([run("sub c")], {
          level: 1,
          marginLeft: 40,
          indent: -20,
          bullet: num("arabicParenBoth", 1),
        }),
        para([run("sub d")], {
          level: 1,
          marginLeft: 40,
          indent: -20,
          bullet: num("arabicParenBoth", 1),
        }),
        // Level 0 counter already exists (3 used → 4); startAt is ignored.
        para([run("four")], { level: 0, bullet: num("arabicParenR", 10) }),
      ],
      400,
      1000,
      m,
    );

    expect(result.lines.map((l) => l.bullet?.text)).toEqual([
      "1.",
      "2.",
      "3.",
      "4.",
      "3.",
      "(1)",
      "(2)",
      "4)",
    ]);
    expect(result.lines[2]!.bullet!.x).toBe(20); // 40 + (-20)
    expect(result.lines[2]!.x).toBe(40);
    expect(result.lines[2]!.bullet!.style.fontSize).toBe(20);
    expect(result.lines[2]!.bullet!.baselineY).toBe(
      result.lines[2]!.baselineY,
    );
  });

  test("number bullet formats: arabic, alpha, roman variants", () => {
    const m = makeMeasurer();
    const fmt = (format: string, startAt = 1): string => {
      const r = layoutText(
        [para([run("x")], { bullet: { type: "number", format, startAt } })],
        200,
        100,
        m,
      );
      return r.lines[0]!.bullet!.text;
    };
    expect(fmt("arabicPeriod", 1)).toBe("1.");
    expect(fmt("arabicParenR", 7)).toBe("7)");
    expect(fmt("arabicParenBoth", 7)).toBe("(7)");
    expect(fmt("arabicPlain", 7)).toBe("7");
    expect(fmt("alphaLcPeriod", 1)).toBe("a.");
    expect(fmt("alphaLcPeriod", 27)).toBe("aa.");
    expect(fmt("alphaUcPeriod", 2)).toBe("B.");
    expect(fmt("alphaLcParenR", 3)).toBe("c)");
    expect(fmt("romanLcPeriod", 4)).toBe("iv.");
    expect(fmt("romanUcPeriod", 9)).toBe("IX.");
    expect(fmt("romanUcParenBoth", 14)).toBe("(XIV)");
    expect(fmt("unknownScheme", 5)).toBe("5.");
  });
});

// ---------------------------------------------------------------------------
// Vertical anchor, overflow, clipping
// ---------------------------------------------------------------------------

describe("layoutText vertical anchor, overflow and clipping", () => {
  test("top/middle/bottom anchors shift line, run and bullet baselines", () => {
    const m = makeMeasurer();
    const p = para([run("a\nb\nc")]); // 3 lines * 24 = 72
    const top = layoutText([p], 200, 100, m);
    expect(top.totalHeight).toBe(72);
    expect(top.overflow).toBe(false);
    expect(top.lines.map((l) => l.y)).toEqual([0, 24, 48]);

    const middle = layoutText([p], 200, 100, m, { anchor: "middle" });
    // offset = (100 - 72) / 2 = 14
    expect(middle.lines.map((l) => l.y)).toEqual([14, 38, 62]);
    expect(middle.lines.map((l) => l.baselineY)).toEqual([33.2, 57.2, 81.2]);
    expect(middle.lines[0]!.runs[0]!.baselineY).toBeCloseTo(33.2, 10);
    expect(middle.totalHeight).toBe(72); // before anchor offset

    const bottom = layoutText([p], 200, 100, m, { anchor: "bottom" });
    // offset = 100 - 72 = 28
    expect(bottom.lines.map((l) => l.y)).toEqual([28, 52, 76]);
    expect(bottom.lines.map((l) => l.baselineY)).toEqual([47.2, 71.2, 95.2]);
  });

  test("anchor offset applies to bullet baselineY too", () => {
    const m = makeMeasurer();
    const r = layoutText(
      [para([run("item")], { bullet: { type: "char", char: "•" } })],
      200,
      100,
      m,
      { anchor: "middle" },
    );
    // totalHeight 24; offset = (100 - 24) / 2 = 38
    expect(r.lines[0]!.y).toBe(38);
    expect(r.lines[0]!.baselineY).toBeCloseTo(57.2, 10);
    expect(r.lines[0]!.bullet!.baselineY).toBeCloseTo(57.2, 10);
    expect(r.lines[0]!.runs[0]!.baselineY).toBeCloseTo(57.2, 10);
    expect(r.lines[0]!.bullet!.x).toBe(0);
  });

  test("overflow centers/blocks around the box (negative anchor offsets); clipLines drops lines past the bottom", () => {
    const m = makeMeasurer();
    const p = para([run("a\nb\nc")]); // totalHeight 72

    const top = layoutText([p], 200, 48, m);
    expect(top.totalHeight).toBe(72);
    expect(top.overflow).toBe(true);
    expect(top.lines.map((l) => l.y)).toEqual([0, 24]); // y=48 is at bottom → dropped

    const middle = layoutText([p], 200, 48, m, { anchor: "middle" });
    const bottom = layoutText([p], 200, 48, m, { anchor: "bottom" });
    // Overflow is centered around the box center: (48 - 72) / 2 = -12.
    expect(middle.lines.map((l) => l.y)).toEqual([-12, 12, 36]);
    // Bottom anchor: 48 - 72 = -24.
    expect(bottom.lines.map((l) => l.y)).toEqual([-24, 0, 24]);
    expect(middle.overflow).toBe(true);
    expect(bottom.overflow).toBe(true);

    const unclipped = layoutText([p], 200, 48, m, { clipLines: false });
    expect(unclipped.lines.map((l) => l.y)).toEqual([0, 24, 48]);
    expect(unclipped.lines.length).toBe(3);
    expect(unclipped.overflow).toBe(true);

    // Fits exactly: no overflow, all lines kept.
    const exact = layoutText([para([run("a\nb")])], 200, 48, m);
    expect(exact.totalHeight).toBe(48);
    expect(exact.overflow).toBe(false);
    expect(exact.lines.length).toBe(2);

    // Overflow threshold is contentHeight + 0.01.
    const tiny = layoutText([para([run("a")])], 200, 23.995, m, {
      clipLines: false,
    });
    expect(tiny.overflow).toBe(false); // 24 > 24.005 is false
    const real = layoutText([para([run("a")])], 200, 23.98, m, {
      clipLines: false,
    });
    expect(real.overflow).toBe(true); // 24 > 23.99
  });
});

describe("layoutText negative edge cases", () => {
  /**
   * Regression for MAHC slide 5: "Joshua 7:2-3" measured as one string is
   * 114.5px (fits a 115px box), but kerning is lost between tokens (sum 116px)
   * and the final "3" drops to the next line after the hyphen break. The
   * wrapped first line is then justified, stretching the gap between "Joshua"
   * and "7:2-". Overflowing text must also stay centered (negative y), not be
   * clamped to the box top.
   */
  test("borderline hyphenated label wraps after the hyphen and justifies the gap", () => {
    const kerned: TextMeasurer = {
      measure(text, font) {
        const scale = font.fontSize / 20;
        const chars = text.length;
        const kern = chars > 1 ? (chars - 1) * 0.5 : 0;
        return (chars * 10 - kern) * scale;
      },
    };
    const font: FontSpec = {
      fontSize: 20,
      fontFamily: "Arial",
      bold: false,
      italic: false,
    };
    const full = "Joshua 7:2-3";
    // Naive whole-string fit: fits the 115px box with 0.5px to spare.
    expect(kerned.measure(full, font)).toBe(114.5);

    const result = layoutText(
      [
        para([run(full)], {
          align: "justify",
          lineSpacing: { type: "percent", value: 1.15 },
          spaceAfter: 4,
        }),
      ],
      115,
      20,
      kerned,
      { anchor: "middle", clipLines: true },
    );

    expect(lineTexts(result)).toEqual(["Joshua 7:2-", "3"]);
    const line0 = result.lines[0]!;
    const line1 = result.lines[1]!;
    const joshua = line0.runs.find((r) => r.text === "Joshua")!;
    const seven = line0.runs.find((r) => r.text === "7:2-")!;
    // Natural widths: Joshua 57.5, space 10, 7:2- 38.5 = 106; extra 9px goes
    // into the single inter-word gap: 57.5 + 10 + 9 = 76.5.
    expect(joshua.x).toBe(0);
    expect(joshua.width).toBe(57.5);
    expect(seven.x).toBe(76.5);
    expect(line0.width).toBe(106);
    expect(line1.runs.map((r) => r.text).join("")).toBe("3");
    expect(line1.x).toBe(0);
    expect(line1.y).toBeGreaterThan(line0.y);

    // Two lines 27.6px each + 4px after = 59.2 > 20px content height:
    // middle anchor offset = (20 - 59.2) / 2 = -19.6 (allowed negative).
    expect(result.totalHeight).toBeCloseTo(59.2, 6);
    expect(result.overflow).toBe(true);
    expect(line0.y).toBeCloseTo(-19.6, 6);
    expect(result.lines.length).toBe(2);
  });

  test("hyphen break keeps the hyphen on the first line without adding a space", () => {
    const m = makeMeasurer();
    const result = layoutText(
      [para([run("well-known")], { align: "left" })],
      80, // "well-" = 50, "known" = 50
      100,
      m,
    );
    expect(lineTexts(result)).toEqual(["well-", "known"]);
    expect(result.lines[0]!.runs.map((r) => r.text).join("")).toBe("well-");
    expect(result.lines[1]!.runs[0]!.x).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// fontScale & caching
// ---------------------------------------------------------------------------

describe("layoutText fontScale and caching", () => {
  test("fontScale scales fontSize, measurement, line height and bullets without mutating input", () => {
    const fonts: FontSpec[] = [];
    const m: TextMeasurer = {
      measure(text, font) {
        fonts.push(font);
        return text.length * font.fontSize * 0.5;
      },
    };
    const inputRun = run("Hello world");
    const inputPara = para([inputRun], {
      bullet: { type: "char", char: "•" },
    });
    const before = JSON.stringify(inputPara);

    const result = layoutText([inputPara], 100, 100, m, { fontScale: 0.5 });
    expect(result.fontScale).toBe(0.5);
    expect(lineTexts(result)).toEqual(["Hello world"]); // 11 chars * 5px = 55 fits
    const line = result.lines[0]!;
    expect(line.height).toBe(12); // (20 * 0.5) * 1.2
    expect(line.baselineY).toBeCloseTo(9.6, 10); // 1.2 * 10 * 0.8
    expect(line.width).toBe(55);
    expect(line.runs[0]!.style.fontSize).toBe(10);
    expect(line.runs[0]!.style).not.toBe(inputRun);
    expect(line.runs[0]!.style.color).toEqual(inputRun.color);
    expect(line.bullet!.style.fontSize).toBe(10);
    expect(fonts.length).toBeGreaterThan(0);
    expect(fonts.every((f) => f.fontSize === 10)).toBe(true);

    // Inputs are not mutated.
    expect(inputRun.fontSize).toBe(20);
    expect(JSON.stringify(inputPara)).toBe(before);

    // Empty-line fallback also follows fontScale (18 * 0.5 * 1.2 = 10.8).
    const empty = layoutText([para([])], 100, 100, m, { fontScale: 0.5 });
    expect(empty.lines[0]!.height).toBeCloseTo(10.8, 10);
    expect(empty.totalHeight).toBeCloseTo(10.8, 10);
  });

  test("per-layout cache deduplicates repeated measurements and metrics calls", () => {
    const m = makeMeasurer();
    const runs = Array.from({ length: 12 }, () => run("repeat"));
    const result = layoutText(
      [para([run("repeat repeat repeat repeat"), ...runs])],
      1000,
      500,
      m,
    );

    expect(result.lines.length).toBe(1);
    expect(lineTexts(result)).toEqual([
      "repeat repeat repeat repeat" + "repeat".repeat(12),
    ]);
    expect(m.duplicateCalls).toBe(0);
    // Unique measured strings: "repeat", " ", and the merged first-run text.
    expect(m.calls).toBe(3);

    // metrics() is cached per font key within a layout call.
    let metricCalls = 0;
    const mm: TextMeasurer = {
      measure(text, font) {
        return m.measure(text, font);
      },
      metrics(font) {
        metricCalls++;
        return { ascent: 0.8 * font.fontSize, descent: 0.2 * font.fontSize };
      },
    };
    const laid = layoutText(
      [para([run("same font"), run(" same font"), run(" same font")])],
      1000,
      500,
      mm,
    );
    expect(laid.lines.length).toBe(1);
    expect(metricCalls).toBe(1);
  });
});
