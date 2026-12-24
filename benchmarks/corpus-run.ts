// Runs the starter corpus through neoxml and writes a JSON + Markdown report.
//
//   bun run benchmarks/corpus-run.ts [--filter <substr>] [--out <dir>]
//
// Exit code is non-zero when any fixture with `expect: "ok"` fails.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BENCHMARK_DIR, renderMarkdown, runCorpus } from "./corpus-lib.ts";

const argv = process.argv.slice(2);
let filter: string | undefined;
let outDir = join(BENCHMARK_DIR, "results");
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--filter") filter = argv[++i];
  else if (arg === "--out") outDir = argv[++i] ?? outDir;
}

console.log("[corpus] starting");
const report = await runCorpus(filter, (r, index, total) => {
  const detail =
    r.error ??
    (typeof r.details.expectedError === "string" ? `expected: ${r.details.expectedError}` : "");
  console.log(
    `[corpus] ${String(index).padStart(2)}/${total} ${r.status.padEnd(11)} ${r.id}${detail ? ` — ${detail}` : ""}`,
  );
});

mkdirSync(outDir, { recursive: true });
const jsonPath = join(outDir, "corpus.json");
const mdPath = join(outDir, "corpus.md");
writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(mdPath, renderMarkdown(report));

const s = report.summary;
console.log(
  `[corpus] done: ${s.total} fixtures — ok ${s.ok}, warn ${s.warn}, unsupported ${s.unsupported}, fail ${s.fail} (${(s.totalBytes / 1024 / 1024).toFixed(2)} MB)`,
);
console.log(`[corpus] report: ${jsonPath}`);
console.log(`[corpus] report: ${mdPath}`);
if (s.fail > 0) process.exit(1);
