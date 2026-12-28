/**
 * Downloads the curated Strict / MCE / edge-case sample set into a local cache
 * (never committed). Every sample is license-clean and pinned to a commit/tag
 * plus SHA-256 recorded in fixtures/samples.json.
 *
 *   bun tools/conformance/fetch-samples.ts [--out <dir>] [--update-hashes]
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const CONFORMANCE_DIR = join(import.meta.dir);
const MANIFEST_PATH = join(CONFORMANCE_DIR, "fixtures", "samples.json");
const DEFAULT_OUT = join(CONFORMANCE_DIR, ".cache", "samples");

export interface SampleFixture {
  id: string;
  name: string;
  url: string;
  source: string;
  license: string;
  commit: string;
  notes: string;
  expectedBytes?: number;
  sha256?: string;
}

interface SampleManifest {
  version: number;
  fetchedAt?: string;
  fixtures: SampleFixture[];
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let outDir = DEFAULT_OUT;
  let updateHashes = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out") outDir = join(process.cwd(), args[++i]!);
    else if (args[i] === "--update-hashes") updateHashes = true;
  }
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as SampleManifest;
  mkdirSync(outDir, { recursive: true });
  let changed = false;
  let failures = 0;
  for (const fixture of manifest.fixtures) {
    const target = join(outDir, fixture.name);
    let bytes: Uint8Array | undefined;
    if (existsSync(target)) {
      bytes = new Uint8Array(readFileSync(target));
      const actual = sha256Hex(bytes);
      if (fixture.sha256 && fixture.sha256 !== actual) {
        console.log(`[fetch] cached ${fixture.name} hash mismatch, re-downloading`);
        bytes = undefined;
      }
    }
    if (!bytes) {
      console.log(`[fetch] GET ${fixture.url}`);
      try {
        const res = await fetch(fixture.url, {
          headers: { "User-Agent": "neoxml-conformance-harness" },
        });
        if (!res.ok) {
          console.error(`[fetch] FAILED ${fixture.id}: HTTP ${res.status} ${res.statusText}`);
          failures++;
          continue;
        }
        bytes = new Uint8Array(await res.arrayBuffer());
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes);
      } catch (err) {
        console.error(
          `[fetch] FAILED ${fixture.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        failures++;
        continue;
      }
    }
    const hash = sha256Hex(bytes);
    if (!fixture.sha256) {
      if (updateHashes) {
        fixture.sha256 = hash;
        fixture.expectedBytes = bytes.byteLength;
        changed = true;
        console.log(`[fetch] ${fixture.name}: ${bytes.byteLength} bytes sha256=${hash} (recorded)`);
      } else {
        console.log(
          `[fetch] ${fixture.name}: ${bytes.byteLength} bytes sha256=${hash} (no pinned hash)`,
        );
      }
    } else if (fixture.sha256 !== hash) {
      console.error(
        `[fetch] HASH MISMATCH ${fixture.name}: expected ${fixture.sha256}, got ${hash}`,
      );
      failures++;
      continue;
    } else {
      console.log(`[fetch] ${fixture.name}: ok (${bytes.byteLength} bytes)`);
    }
  }
  if (changed) {
    manifest.fetchedAt = new Date().toISOString().slice(0, 10);
    writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n");
    console.log(`[fetch] updated ${MANIFEST_PATH}`);
  }
  console.log(
    `[fetch] done: ${manifest.fixtures.length - failures}/${manifest.fixtures.length} samples in ${outDir}`,
  );
  if (failures > 0) process.exit(1);
}

if (import.meta.main) {
  await main();
}
