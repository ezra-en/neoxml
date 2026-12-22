/**
 * Open Packaging Conventions (OPC) layer on top of the ZIP reader/writer.
 *
 * Performance notes:
 * - Nothing is decoded until requested; `bytes`, `text`, and `rels` each cache
 *   only the parts actually accessed (Map lookups are O(1)).
 * - `save()` reuses the original compressed bytes (zero inflate/deflate) and
 *   the original ZIP metadata for every untouched original part. Only parts
 *   changed through `setPart` are recompressed with deflate-raw.
 * - Relationship XML is scanned in a single linear pass with indexOf and a
 *   small attribute regex; no DOM is built.
 */

import {
  crc32,
  deflateRaw,
  writeZip,
  type ZipWriteEntry,
} from "./writer.ts";
import { openZip, type ZipArchive, type ZipEntryInfo } from "./zip.ts";

export interface Relationship {
  id: string;
  type: string;
  target: string;
  targetMode?: string;
}

const textEncoder = new TextEncoder();

/** Returns the .rels part path for a source part ("" = package root). */
export function relsPathFor(part: string): string {
  const normalized = part.startsWith("/") ? part.slice(1) : part;
  if (normalized === "") return "_rels/.rels";
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return `_rels/${normalized}.rels`;
  const dir = normalized.slice(0, slash);
  const base = normalized.slice(slash + 1);
  return dir === "" ? `_rels/${base}.rels` : `${dir}/_rels/${base}.rels`;
}

/**
 * Normalizes an OPC part path: strips leading slashes, collapses "//", resolves
 * "." and "..". ".." segments that would climb above the root are dropped
 * (use `resolveTarget` when escaping the root must be reported as invalid).
 */
export function normalizePartPath(path: string): string {
  const segments = path.split("/");
  const stack: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.join("/");
}

/**
 * Resolves a relationship target against `part`. Returns null for external
 * targets, paths escaping above the package root, or empty results.
 */
function resolvePartTarget(
  part: string,
  target: string,
  targetMode?: string,
): string | null {
  if (targetMode !== undefined && targetMode.toLowerCase() === "external") {
    return null;
  }
  let targetPath = target;
  // OPC targets are URI references; normalize backslashes that occasionally
  // appear in hand-written packages.
  if (targetPath.includes("\\")) targetPath = targetPath.replace(/\\/g, "/");
  if (targetPath === "") return null;

  let combined: string;
  if (targetPath.startsWith("/")) {
    // Absolute target: resolves from the package root.
    combined = targetPath;
  } else {
    const cleanPart = part.startsWith("/") ? part.slice(1) : part;
    const slash = cleanPart.lastIndexOf("/");
    const dir = slash < 0 ? "" : cleanPart.slice(0, slash);
    combined = dir === "" ? targetPath : `${dir}/${targetPath}`;
  }

  const stack: string[] = [];
  for (const segment of combined.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return null; // escapes above the package root
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  if (stack.length === 0) return null;
  return stack.join("/");
}

function decodeTextBytes(data: Uint8Array): string {
  if (data.length >= 2) {
    if (data[0] === 0xff && data[1] === 0xfe) {
      return new TextDecoder("utf-16le").decode(data.subarray(2));
    }
    if (data[0] === 0xfe && data[1] === 0xff) {
      return new TextDecoder("utf-16be").decode(data.subarray(2));
    }
  }
  return new TextDecoder("utf-8").decode(data);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Decodes XML entities in one pass so "&amp;lt;" yields "&lt;", not "<". */
function decodeXmlEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g,
    (match, body: string) => {
      if (body.charCodeAt(0) === 35 /* # */) {
        const isHex = body[1] === "x" || body[1] === "X";
        const code = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
        if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return match;
          }
        }
        return match;
      }
      const named = NAMED_ENTITIES[body];
      return named !== undefined ? named : match;
    },
  );
}

const ATTRIBUTE_RE = /([A-Za-z_:][\w:.\-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const RELATIONSHIP_TAG_LEN = "<Relationship".length;

function isTagBoundary(code: number): boolean {
  // Whitespace, '/', or '>' may follow the element name.
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x2f ||
    code === 0x3e
  );
}

/**
 * Extracts all `<Relationship ...>` elements from a .rels document.
 * Single linear pass: skips comments, matches only the `<Relationship` start
 * tag, scans to the closing '>' while respecting quoted attribute values, and
 * reads just the attributes we need (Id/Type/Target/TargetMode) in any order.
 */
function parseRelationships(xml: string): Relationship[] {
  const result: Relationship[] = [];
  const length = xml.length;
  let pos = 0;
  while (pos < length) {
    const lt = xml.indexOf("<", pos);
    if (lt < 0) break;
    if (xml.startsWith("<!--", lt)) {
      const commentEnd = xml.indexOf("-->", lt + 4);
      if (commentEnd < 0) break;
      pos = commentEnd + 3;
      continue;
    }
    if (
      xml.startsWith("<Relationship", lt) &&
      lt + RELATIONSHIP_TAG_LEN < length &&
      isTagBoundary(xml.charCodeAt(lt + RELATIONSHIP_TAG_LEN))
    ) {
      const start = lt + RELATIONSHIP_TAG_LEN;
      let i = start;
      let quote = 0;
      while (i < length) {
        const c = xml.charCodeAt(i);
        if (quote !== 0) {
          if (c === quote) quote = 0;
        } else if (c === 0x22 || c === 0x27) {
          quote = c;
        } else if (c === 0x3e) {
          break;
        }
        i++;
      }
      if (i >= length) break; // malformed / truncated tag
      const tag = xml.slice(start, i);
      let id: string | undefined;
      let type: string | undefined;
      let target: string | undefined;
      let targetMode: string | undefined;
      ATTRIBUTE_RE.lastIndex = 0;
      for (;;) {
        const attr = ATTRIBUTE_RE.exec(tag);
        if (!attr) break;
        const attrName = attr[1];
        const raw = attr[2] !== undefined ? attr[2] : (attr[3] ?? "");
        switch (attrName) {
          case "Id":
            id = decodeXmlEntities(raw);
            break;
          case "Type":
            type = decodeXmlEntities(raw);
            break;
          case "Target":
            target = decodeXmlEntities(raw);
            break;
          case "TargetMode":
            targetMode = decodeXmlEntities(raw);
            break;
          default:
            break;
        }
      }
      pos = i + 1;
      if (id === undefined || type === undefined || target === undefined) {
        continue;
      }
      const rel: Relationship = { id, type, target };
      if (targetMode !== undefined) rel.targetMode = targetMode;
      result.push(rel);
      continue;
    }
    pos = lt + 1;
  }
  return result;
}

export class OpcPackage {
  readonly zip: ZipArchive;

  /** Current part names in order: original order minus removed, then added. */
  #names: string[];
  #present: Set<string>;
  /** Bytes of parts written via setPart (overrides the original archive). */
  #modified = new Map<string, Uint8Array>();
  #bytesCache = new Map<string, Uint8Array>();
  #textCache = new Map<string, string>();
  #relsCache = new Map<string, Relationship[]>();

  private constructor(zip: ZipArchive) {
    this.zip = zip;
    this.#names = [];
    this.#present = new Set();
    for (const entry of zip.entries) {
      if (this.#present.has(entry.name)) continue;
      this.#present.add(entry.name);
      this.#names.push(entry.name);
    }
  }

  static open(bytes: Uint8Array): OpcPackage {
    return new OpcPackage(openZip(bytes));
  }

  static async fromBlob(blob: Blob): Promise<OpcPackage> {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return OpcPackage.open(bytes);
  }

  partNames(): string[] {
    return this.#names.slice();
  }

  hasPart(part: string): boolean {
    return this.#present.has(part);
  }

  /**
   * Returns the decoded bytes of a part, caching them. Parts overridden with
   * `setPart` return the supplied bytes directly (no copy). Callers should
   * treat the returned array as read-only.
   */
  async bytes(part: string): Promise<Uint8Array> {
    const modified = this.#modified.get(part);
    if (modified !== undefined) return modified;
    const cached = this.#bytesCache.get(part);
    if (cached !== undefined) return cached;
    if (!this.zip.has(part)) {
      throw new Error(`Part not found in package: "${part}"`);
    }
    const data = await this.zip.read(part);
    this.#bytesCache.set(part, data);
    return data;
  }

  async text(part: string): Promise<string> {
    const cached = this.#textCache.get(part);
    if (cached !== undefined) return cached;
    const data = await this.bytes(part);
    const decoded = decodeTextBytes(data);
    this.#textCache.set(part, decoded);
    return decoded;
  }

  setPart(part: string, data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
    this.#modified.set(part, bytes);
    this.#bytesCache.set(part, bytes);
    this.#textCache.delete(part);
    if (!this.#present.has(part)) {
      this.#present.add(part);
      this.#names.push(part);
    }
    // A changed part may be a .rels file or the target of relationships;
    // relationship parsing is cheap, so invalidate the small rels cache.
    this.#relsCache.clear();
  }

  removePart(part: string): void {
    if (!this.#present.has(part)) return;
    this.#present.delete(part);
    const idx = this.#names.indexOf(part);
    if (idx >= 0) this.#names.splice(idx, 1);
    this.#modified.delete(part);
    this.#bytesCache.delete(part);
    this.#textCache.delete(part);
    this.#relsCache.clear();
  }

  /** Parses and caches the relationships of `part` ("" = package root). */
  async rels(part: string): Promise<Relationship[]> {
    const relsPath = relsPathFor(part);
    const cached = this.#relsCache.get(relsPath);
    if (cached !== undefined) return cached;
    let result: Relationship[];
    if (!this.hasPart(relsPath)) {
      result = [];
    } else {
      result = parseRelationships(await this.text(relsPath));
    }
    this.#relsCache.set(relsPath, result);
    return result;
  }

  resolveTarget(
    part: string,
    target: string,
    targetMode?: string,
  ): string | null {
    return resolvePartTarget(part, target, targetMode);
  }

  async relatedPart(
    part: string,
    relId: string,
  ): Promise<{ part: string; rel: Relationship } | null> {
    const relationships = await this.rels(part);
    for (const rel of relationships) {
      if (rel.id !== relId) continue;
      const resolved = resolvePartTarget(part, rel.target, rel.targetMode);
      if (resolved === null) return null;
      return { part: resolved, rel };
    }
    return null;
  }

  /**
   * Serializes the package. Untouched original parts reuse their raw
   * compressed bytes + metadata from the source archive; modified and new
   * parts are deflated (method 8) with a freshly computed CRC-32.
   * O(parts) plus compression work proportional to modified bytes only.
   */
  async save(): Promise<Uint8Array> {
    const out: ZipWriteEntry[] = [];
    for (const name of this.#names) {
      const modified = this.#modified.get(name);
      if (modified !== undefined) {
        const compressed = await deflateRaw(modified);
        out.push({
          name,
          method: 8,
          crc32: crc32(modified),
          uncompressedSize: modified.byteLength,
          compressedData: compressed,
        });
        continue;
      }
      const original: ZipEntryInfo | undefined = this.zip.byName.get(name);
      if (!original) {
        // Should be unreachable: every present part is either in the source
        // archive or was added through setPart (which records it as modified).
        throw new Error(`Internal error: no source data for part "${name}"`);
      }
      out.push({
        name,
        method: original.method,
        flags: original.flags,
        crc32: original.crc32,
        uncompressedSize: original.uncompressedSize,
        dosTime: original.dosTime,
        dosDate: original.dosDate,
        versionMadeBy: original.versionMadeBy,
        versionNeeded: original.versionNeeded,
        internalAttr: original.internalAttr,
        externalAttr: original.externalAttr,
        compressedData: this.zip.compressedBytes(name),
      });
    }
    return writeZip(out);
  }

  async saveAndReopen(): Promise<OpcPackage> {
    return OpcPackage.open(await this.save());
  }
}
