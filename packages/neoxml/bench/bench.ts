// Benchmark: bun run bench/bench.ts [path-to-pptx ...]
import { join } from "node:path";
import { Presentation } from "../src/index.ts";

const DEFAULT_FIXTURES = [
  join(import.meta.dir, "../test/fixtures/transitions.pptx"),
  join(import.meta.dir, "../../../../16-slides-compat/MAHC Template (1).pptx"),
];

const paths = process.argv.slice(2);
const files = paths.length > 0 ? paths : DEFAULT_FIXTURES;

const fmt = (ms: number) => `${ms.toFixed(2)}ms`;

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

for (const path of files) {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    console.error(`[skip] ${path} not found`);
    continue;
  }

  // Read bytes outside timing: in the browser this is the File/Blob read.
  const bytes = new Uint8Array(await file.arrayBuffer());
  Bun.gc(true);

  const memBefore = process.memoryUsage();

  const t0 = performance.now();
  const pkgOpenStart = performance.now();
  const presentation = await Presentation.open(bytes);
  const openMs = performance.now() - pkgOpenStart;
  const t1 = performance.now();
  const slides = await presentation.slides();
  const t2 = performance.now();

  const elementCount = slides.reduce(
    (total, slide) => total + slide.elements.length,
    0,
  );
  const memAfter = process.memoryUsage();

  const saveStart = performance.now();
  const saved = await presentation.save();
  const saveMs = performance.now() - saveStart;

  console.log(`\n${path}`);
  console.log(`  archive:   ${mb(bytes.length)} (${presentation.pkg.partNames().length} parts)`);
  console.log(`  slides:    ${presentation.slideCount} (${elementCount} top-level elements)`);
  console.log(`  open:      ${fmt(openMs)}  (zip index + presentation.xml + rels)`);
  console.log(`  parseAll:  ${fmt(t2 - t1)}`);
  console.log(`  total:     ${fmt(t2 - t0)}`);
  console.log(`  save:      ${fmt(saveMs)}  -> ${mb(saved.length)}`);
  console.log(
    `  memory:    heap ${mb(memBefore.heapUsed)} -> ${mb(memAfter.heapUsed)}, rss ${mb(memBefore.rss)} -> ${mb(memAfter.rss)}`,
  );
}
