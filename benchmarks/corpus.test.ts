// bun:test wrapper around the starter corpus. Skipped when fixtures are absent
// (run `bun run benchmarks/fetch-fixtures.ts` first).
//
//   bun test benchmarks/corpus.test.ts

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  FIXTURES_DIR,
  MANIFEST_PATH,
  fixtureExists,
  inspectFixture,
  loadManifest,
} from "./corpus-lib.ts";

const hasManifest = existsSync(MANIFEST_PATH);

if (!hasManifest) {
  test.skip("corpus fixtures not fetched", () => {});
} else {
  const manifest = loadManifest();
  const present = manifest.fixtures.filter((f) => fixtureExists(f));
  const missing = manifest.fixtures.length - present.length;

  describe(`starter corpus (${present.length}/${manifest.fixtures.length} present)`, () => {
    for (const f of manifest.fixtures) {
      test.skipIf(!fixtureExists(f))(
        `${f.id} [${f.license}]`,
        async () => {
          const result = await inspectFixture(f);
          if (result.status === "fail") {
            console.error(`[corpus] FAIL ${f.id}: ${result.error ?? ""}`, result.details);
          }
          expect(result.sha256Ok).toBe(true);
          expect(result.status).not.toBe("fail");
          expect(result.status).not.toBe("warn");
          if (f.expect === "unsupported") {
            expect(result.status).toBe("unsupported");
          } else {
            expect(["ok", "unsupported"]).toContain(result.status);
            expect(result.status).toBe("ok");
          }
          if (result.details.roundTripOk !== undefined) {
            expect(result.details.roundTripOk).toBe(true);
          }
        },
        30_000,
      );
    }
  });

  if (missing > 0) {
    console.warn(
      `[corpus] ${missing} fixture(s) not present under ${join(FIXTURES_DIR, "vendored")}; run bun run benchmarks/fetch-fixtures.ts`,
    );
  }
}
