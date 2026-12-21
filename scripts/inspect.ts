// Usage: bun run scripts/inspect.ts <file.pptx>
import { Presentation, flattenElements, type Slide } from "../src/index.ts";

const filePath = process.argv[2];
if (!filePath) {
  console.error("Usage: bun run scripts/inspect.ts <file.pptx>");
  process.exit(1);
}

const file = Bun.file(filePath);
if (!(await file.exists())) {
  console.error(`File not found: ${filePath}`);
  process.exit(1);
}

const step = (msg: string) => console.log(`[step] ${msg}`);
const done = (msg: string) => console.log(`[done] ${msg}`);

step(`reading ${filePath} (${file.size} bytes)`);
const bytes = new Uint8Array(await file.arrayBuffer());

const t0 = performance.now();
const presentation = await Presentation.open(bytes);
const t1 = performance.now();
step(
  `opened: ${presentation.slideCount} slides, ${presentation.slideSize.cx}x${presentation.slideSize.cy} EMU, ${(t1 - t0).toFixed(2)} ms`,
);

const slides = await presentation.slides();
const t2 = performance.now();
step(`parsed all slides in ${(t2 - t1).toFixed(2)} ms`);

const summarize = (slide: Slide) => {
  const counts: Record<string, number> = {};
  for (const el of flattenElements(slide.elements)) {
    counts[el.kind] = (counts[el.kind] ?? 0) + 1;
  }
  return counts;
};

const limit = slides.length <= 20 ? slides.length : 10;
for (let i = 0; i < limit; i++) {
  const slide = slides[i]!;
  const counts = summarize(slide);
  const countText = Object.entries(counts)
    .map(([kind, count]) => `${kind}=${count}`)
    .join(" ");
  console.log(`  slide ${slide.index} (${slide.part}): ${countText || "(empty)"}`);
}
if (slides.length > limit) console.log(`  ... ${slides.length - limit} more slides`);

const first = slides[0];
if (first) {
  const named = flattenElements(first.elements)
    .filter((el) => el.name || el.text)
    .slice(0, 8)
    .map((el) => `${el.kind}#${el.id} "${el.name}"${el.text ? ` text=${JSON.stringify(el.text)}` : ""}`);
  if (named.length) {
    console.log("  first slide sample:");
    for (const line of named) console.log(`    ${line}`);
  }
}

done(`inspected ${slides.length} slides in ${(t2 - t0).toFixed(2)} ms total`);
