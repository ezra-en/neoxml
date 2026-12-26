// CLI: capture PowerPoint COM reference outputs for one/all fixtures.
// Usage: bun run capture.ts [--fixture id|all] [--reuse] [--static-only]
import { FIXTURES } from "./fixtures.ts";
import { captureFixture, listPowerPntPids } from "./lib/capture.ts";

const argv = process.argv.slice(2);
let fixture = "all";
let reuse = false;
let staticOnly = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === "--fixture") fixture = argv[++i] ?? "all";
  else if (a === "--reuse") reuse = true;
  else if (a === "--static-only") staticOnly = true;
  else if (a === "--help" || a === "-h") {
    console.log("Usage: bun run capture.ts [--fixture id|all] [--reuse] [--static-only]");
    process.exit(0);
  } else {
    console.error("Unknown argument: " + a);
    process.exit(2);
  }
}
const ids =
  fixture === "all"
    ? Object.keys(FIXTURES).filter((id) => !FIXTURES[id]!.disabledReason)
    : [fixture];
for (const id of ids) {
  const cfg = FIXTURES[id];
  if (!cfg) {
    console.error("Unknown fixture: " + id);
    process.exit(2);
  }
  await captureFixture(cfg, { reuse, staticOnly, log: true });
}
const leftover = listPowerPntPids();
console.log(
  leftover.length === 0
    ? "[capture] POWERPNT processes: none"
    : `[capture] WARNING leftover POWERPNT: ${leftover.join(",")}`,
);
