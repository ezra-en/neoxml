// Downloads the pinned public starter corpus into fixtures/vendored and writes
// fixtures/manifest.json (source, license, byte size, SHA-256).
//
//   bun run benchmarks/fetch-fixtures.ts [--force] [--check]
//
// Nothing is fetched implicitly by the corpus harness; run this explicitly.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const HERE = import.meta.dir;
const FIXTURES = join(HERE, "fixtures");
const SOURCES_PATH = join(FIXTURES, "sources.json");
const MANIFEST_PATH = join(FIXTURES, "manifest.json");

interface SourceFixture {
  id: string;
  path: string;
  url: string;
  source: string;
  license: string;
  expect: "ok" | "unsupported";
  notes: string;
}

interface SourceLicense {
  path: string;
  url: string;
}

interface Sources {
  version: number;
  fixtures: SourceFixture[];
  licenses: SourceLicense[];
}

interface ManifestFixture extends SourceFixture {
  bytes: number;
  sha256: string;
}

interface ManifestLicense extends SourceLicense {
  bytes: number;
  sha256: string;
}

interface Manifest {
  version: number;
  fixtures: ManifestFixture[];
  licenses: ManifestLicense[];
}

type Expect = SourceFixture["expect"];

const args = new Set(process.argv.slice(2));
const force = args.has("--force");
const checkOnly = args.has("--check");

function log(msg: string) {
  console.log(`[fetch] ${msg}`);
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function assertExpect(value: string): asserts value is Expect {
  if (value !== "ok" && value !== "unsupported") {
    throw new Error(`Invalid expect value: ${value}`);
  }
}

async function fetchUrl(url: string): Promise<Uint8Array> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(new URL(url), {
        headers: { "User-Agent": "neoxml-benchmarks/0.1" },
        redirect: "follow",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const buf = await res.arrayBuffer();
      return new Uint8Array(buf);
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await Bun.sleep(400 * attempt);
    }
  }
  throw new Error(`Failed to fetch ${url}: ${String(lastErr)}`);
}

const sources = JSON.parse(readFileSync(SOURCES_PATH, "utf8")) as Sources;
const previous = existsSync(MANIFEST_PATH)
  ? (JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Manifest)
  : undefined;
const prevHash = new Map<string, string>();
for (const f of previous?.fixtures ?? []) prevHash.set(f.path, f.sha256);

const manifestFixtures: ManifestFixture[] = [];
let totalBytes = 0;
let downloaded = 0;

log(`sources: ${sources.fixtures.length} fixtures, ${sources.licenses.length} license files`);

for (const entry of sources.fixtures) {
  assertExpect(entry.expect);
  const dest = join(FIXTURES, entry.path);
  let bytes: Uint8Array;
  if (existsSync(dest) && !force) {
    bytes = new Uint8Array(readFileSync(dest));
    if (checkOnly) {
      const want = prevHash.get(entry.path);
      if (want && want !== sha256Hex(bytes)) {
        throw new Error(`SHA-256 mismatch for ${entry.path}: manifest ${want}`);
      }
      log(`ok ${entry.path} (${bytes.byteLength} B)`);
    } else {
      log(`have ${entry.path} (${bytes.byteLength} B)`);
    }
  } else {
    if (checkOnly) throw new Error(`--check: missing file ${entry.path}`);
    log(`download ${entry.id}`);
    bytes = await fetchUrl(entry.url);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    downloaded++;
    log(`saved ${entry.path} (${bytes.byteLength} B)`);
  }
  const sha256 = sha256Hex(bytes);
  if (!checkOnly && prevHash.has(entry.path) && prevHash.get(entry.path) !== sha256) {
    console.warn(`[fetch] WARNING: upstream content changed for ${entry.id} (${prevHash.get(entry.path)} -> ${sha256})`);
  }
  manifestFixtures.push({ ...entry, bytes: bytes.byteLength, sha256 });
  totalBytes += bytes.byteLength;
}

const manifestLicenses: ManifestLicense[] = [];
for (const entry of sources.licenses) {
  const dest = join(FIXTURES, "licenses", entry.path);
  let bytes: Uint8Array;
  if (existsSync(dest) && !force) {
    bytes = new Uint8Array(readFileSync(dest));
  } else {
    if (checkOnly) throw new Error(`--check: missing license file ${entry.path}`);
    log(`download license ${entry.path}`);
    bytes = await fetchUrl(entry.url);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    downloaded++;
  }
  manifestLicenses.push({
    ...entry,
    path: `licenses/${entry.path}`,
    bytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
  });
}

if (checkOnly) {
  log(`check complete: ${manifestFixtures.length} fixtures, ${manifestLicenses.length} license files`);
  process.exit(0);
}

const manifest: Manifest = {
  version: sources.version,
  fixtures: manifestFixtures,
  licenses: manifestLicenses,
};
writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
log(
  `done: ${manifestFixtures.length} fixtures (${(totalBytes / 1024 / 1024).toFixed(2)} MB), ` +
    `${manifestLicenses.length} license files, ${downloaded} downloaded`,
);
