import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  flattenElements,
  OpcPackage,
  Presentation,
  type SlideElement,
} from "../src/index.ts";

async function loadFixture(name: string): Promise<Uint8Array> {
  const file = Bun.file(join(import.meta.dir, "fixtures", name));
  return new Uint8Array(await file.arrayBuffer());
}

function countKinds(elements: readonly SlideElement[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const el of flattenElements(elements)) {
    counts[el.kind] = (counts[el.kind] ?? 0) + 1;
  }
  return counts;
}

describe("Presentation", () => {
  test("opens transitions.pptx and lists 5 slides with 16:9 size", async () => {
    const presentation = await Presentation.open(await loadFixture("transitions.pptx"));

    expect(presentation.slideCount).toBe(5);
    expect(presentation.slideSize).toEqual({ cx: 12192000, cy: 6858000 });
    expect(presentation.presentationPart).toBe("ppt/presentation.xml");
    expect(presentation.slidePartNames).toEqual([
      "ppt/slides/slide1.xml",
      "ppt/slides/slide2.xml",
      "ppt/slides/slide3.xml",
      "ppt/slides/slide4.xml",
      "ppt/slides/slide5.xml",
    ]);
  });

  test("parses slide 1 elements lazily with placeholders and groups", async () => {
    const presentation = await Presentation.open(await loadFixture("transitions.pptx"));
    const slide = await presentation.slide(1);

    expect(slide.index).toBe(1);
    expect(slide.part).toBe("ppt/slides/slide1.xml");
    expect(slide.elements.length).toBeGreaterThanOrEqual(3);

    const title = flattenElements(slide.elements).find((el) => el.name === "Title 1");
    expect(title).toBeDefined();
    expect(title?.kind).toBe("shape");
    expect(title?.placeholder?.type).toBe("ctrTitle");

    const subtitle = flattenElements(slide.elements).find((el) => el.name === "Subtitle 2");
    expect(subtitle?.placeholder).toEqual({ type: "subTitle", idx: 1 });

    const group = slide.elements.find((el) => el.kind === "group");
    expect(group).toBeDefined();
    expect(group?.children?.length).toBeGreaterThan(0);
    expect(group?.transform?.cx).toBeGreaterThan(0);
    expect(group?.childSpace?.extent.cx).toBeGreaterThan(0);
  });

  test("caches slide parses and rejects out-of-range indexes", async () => {
    const presentation = await Presentation.open(await loadFixture("transitions.pptx"));
    const a = presentation.slide(2);
    const b = presentation.slide(2);
    expect(a).toBe(b);
    expect(await a).toBe(await b);

    await expect(presentation.slide(0)).rejects.toBeInstanceOf(RangeError);
    await expect(presentation.slide(6)).rejects.toBeInstanceOf(RangeError);
    await expect(presentation.slide(1.5)).rejects.toBeInstanceOf(RangeError);
  });

  test("parses every slide in all small fixtures", async () => {
    for (const name of ["transitions.pptx", "text-test.pptx", "shape-test.pptx"]) {
      const presentation = await Presentation.open(await loadFixture(name));
      const slides = await presentation.slides();
      expect(slides.length).toBe(presentation.slideCount);
      expect(slides.length).toBeGreaterThan(0);
      for (const slide of slides) {
        expect(slide.index).toBeGreaterThanOrEqual(1);
        // Every fixture slide should expose at least one top-level element.
        expect(slide.elements.length).toBeGreaterThan(0);
      }
      const kinds = countKinds(slides.flatMap((slide) => slide.elements));
      expect(Object.keys(kinds).length).toBeGreaterThan(0);
    }
  });

  test("text-test.pptx exposes shape text and fills", async () => {
    const presentation = await Presentation.open(await loadFixture("text-test.pptx"));
    const slides = await presentation.slides();
    const shapes = slides.flatMap((slide) => flattenElements(slide.elements));
    const withText = shapes.filter((el) => typeof el.text === "string" && el.text.length > 0);
    expect(withText.length).toBeGreaterThan(0);
    const transforms = shapes.filter((el) => el.transform !== undefined);
    expect(transforms.length).toBeGreaterThan(0);
  });

  test("save round-trips the package and model output", async () => {
    const bytes = await loadFixture("transitions.pptx");
    const original = await Presentation.open(bytes);
    const originalSlides = await original.slides();

    const saved = await original.save();
    const reopenedPackage = OpcPackage.open(saved);
    const reopened = await Presentation.open(reopenedPackage);

    expect(reopenedPackage.partNames()).toEqual(original.pkg.partNames());
    for (const name of original.pkg.partNames()) {
      expect(await reopenedPackage.bytes(name)).toEqual(await original.pkg.bytes(name));
    }

    const reopenedSlides = await reopened.slides();
    expect(reopenedSlides).toEqual(originalSlides);
  });

  test("accepts a Blob and an OpcPackage", async () => {
    const bytes = await loadFixture("transitions.pptx");
    const fromBlob = await Presentation.open(new Blob([bytes as unknown as BlobPart]));
    expect(fromBlob.slideCount).toBe(5);
    const fromPackage = await Presentation.open(OpcPackage.open(bytes));
    expect(fromPackage.slideCount).toBe(5);
  });
});
