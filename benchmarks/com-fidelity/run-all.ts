// End-to-end calibration pass: COM capture (static + video) -> static slice ->
// animation slice -> transitions slice. Writes results/*.json.
//
// Usage: bun run run-all.ts [--reuse] [--skip-capture] [--fixture all|id]
//   --reuse         reuse existing out/<fixture>/capture.json when modes match
//   --skip-capture  alias for --reuse
//   --fixture       restrict to one fixture id (default all)
import { FIXTURES } from "./fixtures.ts";
import { captureFixture } from "./lib/capture.ts";
import { runStaticFixture } from "./render-static.ts";
import { analyzeAnimationFixture } from "./render-animation.ts";
import { analyzeTransitionsFixture } from "./analyze-transitions.ts";

const argv = process.argv.slice(2);
let reuse = false;
let fixture = "all";
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === "--reuse" || a === "--skip-capture") reuse = true;
  else if (a === "--fixture") fixture = argv[++i] ?? "all";
  else if (a === "--help" || a === "-h") {
    console.log("Usage: bun run run-all.ts [--reuse] [--skip-capture] [--fixture all|id]");
    process.exit(0);
  } else {
    console.error("Unknown argument: " + a);
    process.exit(2);
  }
}

const ids = fixture === "all" ? Object.keys(FIXTURES) : [fixture];
for (const id of ids) {
  const cfg = FIXTURES[id];
  if (!cfg) {
    console.error("Unknown fixture: " + id);
    process.exit(2);
  }
  if (cfg.disabledReason) {
    console.log(`[run-all] ${id}: skipped (COM unavailable: ${cfg.disabledReason})`);
    continue;
  }
  if (!cfg.static && !cfg.video) continue;
  // Capture once per fixture (static + video in one PowerPoint pass), then let
  // the analysis steps reuse the capture.
  console.log(`\n[run-all] ===== capture: ${id} =====`);
  await captureFixture(cfg, { reuse, log: true });
  if (cfg.static) {
    console.log(`\n[run-all] ===== static slice: ${id} =====`);
    await runStaticFixture(cfg, { recapture: false });
  }
  if (cfg.id === "animation") {
    console.log(`\n[run-all] ===== animation slice: ${id} =====`);
    await analyzeAnimationFixture(cfg, { recapture: false });
  }
  if (cfg.id === "transitions") {
    console.log(`\n[run-all] ===== transitions slice: ${id} =====`);
    await analyzeTransitionsFixture(cfg, { recapture: false });
  }
}
console.log("\n[run-all] done");
