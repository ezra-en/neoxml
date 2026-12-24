// Shared corpus inspection logic for the CLI runner and bun:test harness.
// Fixtures are public, license-tagged starter-kit files (see fixtures/ATTRIBUTION.md).

import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import {
  EditableDocument,
  OpcPackage,
  Presentation,
  SceneBuilder,
  flattenElements,
  openZip,
  parseXml,
} from "../packages/neoxml/src/index.ts";
import type { SceneNode, SlideScene } from "../packages/neoxml/src/index.ts";

export const BENCHMARK_DIR = import.meta.dir;
export const FIXTURES_DIR = join(BENCHMARK_DIR, "fixtures");
export const MANIFEST_PATH = join(FIXTURES_DIR, "manifest.json");

export interface ManifestFixture {
  id: string;
  path: string;
  url: string;
  source: string;
  license: string;
  expect: "ok" | "unsupported";
  notes: string;
  bytes: number;
  sha256: string;
}

export interface Manifest {
  version: number;
  fixtures: ManifestFixture[];
  licenses: Array<{ path: string; url: string; bytes: number; sha256: string }>;
}

export type FixtureStatus = "ok" | "warn" | "unsupported" | "fail";

export interface FixtureResult {
  id: string;
  path: string;
  ext: string;
  source: string;
  license: string;
  expected: "ok" | "unsupported";
  status: FixtureStatus;
  bytes: number;
  sha256Ok: boolean;
  ms: Record<string, number>;
  details: Record<string, unknown>;
  error?: string;
}

export function loadManifest(): Manifest {
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Manifest;
}

export function fixtureExists(f: ManifestFixture): boolean {
  return existsSync(join(FIXTURES_DIR, f.path));
}

export function readFixture(f: ManifestFixture): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES_DIR, f.path)));
}

export function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

const PRESENTATION_EXTS = new Set([".pptx", ".pptm", ".ppsx", ".ppsm", ".potx", ".potm"]);
const OOXML_OR_ZIP_EXTS = new Set([
  ".docx",
  ".docm",
  ".dotx",
  ".dotm",
  ".xlsx",
  ".xlsm",
  ".xltx",
  ".xlsb",
  ".ods",
]);

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Untouched parts must round-trip with the exact same raw compressed bytes and
 * metadata. When `skipParts` is provided (e.g. the edited slide), those parts
 * are ignored.
 */
export function checkRawPreserved(
  originalBytes: Uint8Array,
  savedBytes: Uint8Array,
  skipParts: ReadonlySet<string> = new Set(),
): { ok: boolean; mismatches: string[]; missing: string[]; extra: string[] } {
  const original = openZip(originalBytes);
  const saved = openZip(savedBytes);
  const mismatches: string[] = [];
  const missing: string[] = [];
  const extra: string[] = [];
  for (const entry of original.entries) {
    if (skipParts.has(entry.name)) continue;
    const next = saved.byName.get(entry.name);
    if (!next) {
      missing.push(entry.name);
      continue;
    }
    if (
      next.method !== entry.method ||
      next.crc32 !== entry.crc32 ||
      next.uncompressedSize !== entry.uncompressedSize ||
      !bytesEqual(original.compressedBytes(entry.name), saved.compressedBytes(entry.name))
    ) {
      mismatches.push(entry.name);
    }
  }
  for (const entry of saved.entries) {
    if (!original.byName.has(entry.name) && !skipParts.has(entry.name)) extra.push(entry.name);
  }
  return { ok: mismatches.length === 0 && missing.length === 0, mismatches, missing, extra };
}

function countNodes(nodes: readonly SceneNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total++;
    const children = (node as { children?: unknown }).children;
    if (Array.isArray(children)) {
      total += countNodes(children as SceneNode[]);
    }
  }
  return total;
}

function collectWarnings(scenes: readonly SlideScene[]): string[] {
  const set = new Set<string>();
  for (const scene of scenes) {
    for (const w of scene.warnings) {
      set.add(w.replace(/^slide \d+:\s*/, ""));
    }
  }
  return [...set].sort();
}

function timed<T>(ms: Record<string, number>, key: string, fn: () => Promise<T>): Promise<T>;
function timed<T>(ms: Record<string, number>, key: string, fn: () => T): T;
function timed<T>(
  ms: Record<string, number>,
  key: string,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  const t0 = performance.now();
  const result = fn();
  if (result instanceof Promise) {
    return result.finally(() => {
      ms[key] = Math.round((performance.now() - t0) * 1000) / 1000;
    });
  }
  ms[key] = Math.round((performance.now() - t0) * 1000) / 1000;
  return result;
}

async function inspectPresentation(
  f: ManifestFixture,
  bytes: Uint8Array,
  ms: Record<string, number>,
  details: Record<string, unknown>,
): Promise<FixtureStatus> {
  const presentation = await timed(ms, "open", () => Presentation.open(bytes));
  details.slideCount = presentation.slideCount;

  const slides = await timed(ms, "parseAll", () => presentation.slides());
  details.elementCount = slides.reduce(
    (sum, slide) => sum + flattenElements(slide.elements).length,
    0,
  );

  const builder = new SceneBuilder(presentation);
  const scenes = await timed(ms, "sceneBuild", () => builder.buildAll());
  details.sceneNodes = scenes.reduce((sum, s) => sum + countNodes(s.nodes), 0);
  const warnings = collectWarnings(scenes);
  details.warningCount = warnings.length;
  details.warnings = warnings.slice(0, 20);

  const timelines = scenes
    .map((s) => s.timeline)
    .filter((t): t is NonNullable<typeof t> => t !== undefined);
  details.timelineTracks = timelines.reduce((n, t) => n + t.tracks.length, 0);
  details.timelineSteps = timelines.reduce((n, t) => n + t.steps.length, 0);
  const timelineWarnings = new Set<string>();
  for (const t of timelines) for (const w of t.warnings) timelineWarnings.add(w);
  details.timelineWarningCount = timelineWarnings.size;
  if (timelineWarnings.size > 0) {
    details.timelineWarnings = [...timelineWarnings].sort().slice(0, 8);
  }

  // Raw save (no edits): every part must keep its compressed bytes.
  const saved = await timed(ms, "saveRaw", () => presentation.save());
  const rawCheck = checkRawPreserved(bytes, saved);
  details.roundTripOk = rawCheck.ok;
  details.savedBytes = saved.byteLength;
  if (!rawCheck.ok) {
    details.roundTripMismatches = rawCheck.mismatches.slice(0, 10);
    details.roundTripMissing = rawCheck.missing.slice(0, 10);
    return "fail";
  }

  // Edit smoke test: translate one top-level slide shape on slide 1 and save.
  // Use the slide's parsed elements (not scene nodes) because scene nodes also
  // include inherited master/layout decorations that are not editable.
  const firstSlide = slides[0];
  const firstScene = scenes[0];
  const editableElement = firstSlide?.elements.find(
    (el) =>
      el.kind === "shape" &&
      firstScene?.nodes.some((node) => node.id === el.id) === true,
  );
  if (firstSlide && editableElement) {
    try {
      const doc = await EditableDocument.open(presentation);
      const preview = await timed(ms, "edit", () =>
        doc.translateNode(1, editableElement.id, 12, 0),
      );
      void preview;
      const editedBytes = await timed(ms, "saveEdited", () => doc.save());
      const check = checkRawPreserved(bytes, editedBytes, new Set([firstSlide.part]));
      const reopened = await Presentation.open(editedBytes);
      details.edit = {
        ok: check.ok && reopened.slideCount === presentation.slideCount,
        untouchedRawPreserved: check.ok,
        reopenedSlides: reopened.slideCount,
        mismatchCount: check.mismatches.length,
      };
      if (!check.ok || reopened.slideCount !== presentation.slideCount) {
        details.editOk = false;
      }
    } catch (err) {
      details.edit = { ok: false, error: errorMessage(err) };
    }
  } else {
    details.edit = { skipped: "no top-level shape on slide 1" };
  }

  return "ok";
}

async function inspectGenericZip(
  bytes: Uint8Array,
  ms: Record<string, number>,
  details: Record<string, unknown>,
): Promise<FixtureStatus> {
  const pkg = await timed(ms, "open", () => OpcPackage.open(bytes));
  const names = pkg.partNames();
  details.parts = names.length;

  const readErrors: string[] = [];
  const xmlErrors: string[] = [];
  let xmlParts = 0;
  let decodedBytes = 0;
  const t0 = performance.now();
  for (const name of names) {
    try {
      const data = await pkg.bytes(name);
      decodedBytes += data.byteLength;
      if (/\.(xml|rels)$/i.test(name)) {
        xmlParts++;
        try {
          parseXml(await pkg.text(name));
        } catch (err) {
          xmlErrors.push(`${name}: ${errorMessage(err)}`);
        }
      }
    } catch (err) {
      readErrors.push(`${name}: ${errorMessage(err)}`);
    }
  }
  ms.unzipAll = Math.round((performance.now() - t0) * 1000) / 1000;
  details.decodedBytes = decodedBytes;
  details.xmlParts = xmlParts;
  if (readErrors.length > 0) {
    details.readErrors = readErrors.slice(0, 10);
    return "fail";
  }
  if (xmlErrors.length > 0) {
    details.xmlErrors = xmlErrors.slice(0, 10);
    details.xmlErrorCount = xmlErrors.length;
  }

  const saved = await timed(ms, "saveRaw", () => pkg.save());
  const rawCheck = checkRawPreserved(bytes, saved);
  details.roundTripOk = rawCheck.ok;
  details.savedBytes = saved.byteLength;
  if (!rawCheck.ok) {
    details.roundTripMismatches = rawCheck.mismatches.slice(0, 10);
    details.roundTripMissing = rawCheck.missing.slice(0, 10);
    return "fail";
  }
  return xmlErrors.length > 0 ? "warn" : "ok";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function inspectFixture(f: ManifestFixture): Promise<FixtureResult> {
  const bytes = readFixture(f);
  const ext = extname(f.path).toLowerCase();
  const ms: Record<string, number> = {};
  const details: Record<string, unknown> = {};
  const result: FixtureResult = {
    id: f.id,
    path: f.path,
    ext,
    source: f.source,
    license: f.license,
    expected: f.expect,
    status: "ok",
    bytes: bytes.byteLength,
    sha256Ok: sha256Hex(bytes) === f.sha256,
    ms,
    details,
  };
  if (!result.sha256Ok) {
    result.status = "fail";
    result.error = "SHA-256 does not match manifest.json (run fetch-fixtures.ts --check)";
    return result;
  }

  try {
    if (PRESENTATION_EXTS.has(ext)) {
      result.status = await inspectPresentation(f, bytes, ms, details);
    } else if (OOXML_OR_ZIP_EXTS.has(ext)) {
      result.status = await inspectGenericZip(bytes, ms, details);
    } else {
      result.status = "fail";
      result.error = `Unsupported fixture extension: ${ext}`;
    }
  } catch (err) {
    if (f.expect === "unsupported") {
      result.status = "unsupported";
      details.expectedError = errorMessage(err);
    } else {
      result.status = "fail";
      result.error = errorMessage(err);
    }
    return result;
  }

  if (f.expect === "unsupported" && result.status !== "unsupported") {
    // It opened fine after all; keep the result but flag the mismatch.
    result.status = result.status === "ok" ? "warn" : result.status;
    details.expectedUnsupportedButOpened = true;
  }
  return result;
}

export interface CorpusSummary {
  total: number;
  ok: number;
  warn: number;
  unsupported: number;
  fail: number;
  totalBytes: number;
}

export interface CorpusReport {
  date: string;
  runtime: string;
  platform: string;
  summary: CorpusSummary;
  fixtures: FixtureResult[];
}

export async function runCorpus(
  filter?: string,
  onResult?: (r: FixtureResult, index: number, total: number) => void,
): Promise<CorpusReport> {
  const manifest = loadManifest();
  const fixtures = filter
    ? manifest.fixtures.filter((f) => f.id.includes(filter))
    : manifest.fixtures;
  const results: FixtureResult[] = [];
  let index = 0;
  for (const f of fixtures) {
    index++;
    const r = await inspectFixture(f);
    results.push(r);
    onResult?.(r, index, fixtures.length);
  }
  const summary: CorpusSummary = {
    total: results.length,
    ok: results.filter((r) => r.status === "ok").length,
    warn: results.filter((r) => r.status === "warn").length,
    unsupported: results.filter((r) => r.status === "unsupported").length,
    fail: results.filter((r) => r.status === "fail").length,
    totalBytes: results.reduce((sum, r) => sum + r.bytes, 0),
  };
  return {
    date: new Date().toISOString(),
    runtime: `Bun ${Bun.version}`,
    platform: `${process.platform}-${process.arch}`,
    summary,
    fixtures: results,
  };
}

export function renderMarkdown(report: CorpusReport): string {
  const s = report.summary;
  const lines: string[] = [];
  lines.push("# Corpus harness report");
  lines.push("");
  lines.push(
    `Runtime: ${report.runtime} · ${report.platform} · ${report.date} · starter kit ${(s.totalBytes / 1024 / 1024).toFixed(2)} MB`,
  );
  lines.push("");
  lines.push(
    `**${s.total} fixtures** — ok: **${s.ok}**, warn: **${s.warn}**, unsupported (expected): **${s.unsupported}**, fail: **${s.fail}**`,
  );
  lines.push("");
  lines.push("| Fixture | Ext | Status | Slides/Parts | Nodes | Tracks | Warnings | Open ms | Save ms | Round-trip | Notes |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|");
  for (const r of report.fixtures) {
    const d = r.details;
    const count = d.slideCount !== undefined ? d.slideCount : d.parts !== undefined ? d.parts : "—";
    const nodes = d.sceneNodes !== undefined ? d.sceneNodes : "—";
    const tracks = d.timelineTracks !== undefined ? d.timelineTracks : "—";
    const warnings = d.warningCount !== undefined ? d.warningCount : "—";
    const open = r.ms.open !== undefined ? r.ms.open.toFixed(1) : "—";
    const save = r.ms.saveRaw !== undefined ? r.ms.saveRaw.toFixed(1) : "—";
    const rt = d.roundTripOk === true ? "ok" : d.roundTripOk === false ? "FAIL" : "—";
    const noteParts: string[] = [];
    if (r.error) noteParts.push(r.error);
    if (typeof d.expectedError === "string") noteParts.push(`expected: ${d.expectedError}`);
    if (d.editOk === false) noteParts.push("edit round-trip issue");
    if (typeof d.xmlErrorCount === "number" && d.xmlErrorCount > 0) noteParts.push(`${d.xmlErrorCount} XML warnings`);
    if (typeof d.timelineWarningCount === "number" && d.timelineWarningCount > 0) noteParts.push(`${d.timelineWarningCount} timeline warnings`);
    const note = noteParts.join("; ").replaceAll("|", "\\|");
    lines.push(`| \`${r.id}\` | ${r.ext} | **${r.status}** | ${count} | ${nodes} | ${tracks} | ${warnings} | ${open} | ${save} | ${rt} | ${note} |`);
  }
  lines.push("");
  lines.push("## Timeline parser warnings");
  lines.push("");
  const tlWarnings = new Map<string, number>();
  for (const r of report.fixtures) {
    const list = r.details.timelineWarnings;
    if (Array.isArray(list)) {
      for (const w of list) tlWarnings.set(String(w), (tlWarnings.get(String(w)) ?? 0) + 1);
    }
  }
  if (tlWarnings.size === 0) {
    lines.push("None.");
  } else {
    for (const [w, count] of [...tlWarnings.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)) {
      lines.push(`- ${count} fixture(s): \`${w}\``);
    }
  }
  lines.push("");
  lines.push("## Warnings encountered (scene builder)");
  lines.push("");
  const warnings = new Map<string, number>();
  for (const r of report.fixtures) {
    const list = r.details.warnings;
    if (Array.isArray(list)) {
      for (const w of list) warnings.set(String(w), (warnings.get(String(w)) ?? 0) + 1);
    }
  }
  if (warnings.size === 0) {
    lines.push("None.");
  } else {
    const sorted = [...warnings.entries()].sort((a, b) => b[1] - a[1]);
    for (const [w, count] of sorted.slice(0, 40)) {
      lines.push(`- ${count} fixture(s): \`${w}\``);
    }
  }
  lines.push("");
  return lines.join("\n");
}
