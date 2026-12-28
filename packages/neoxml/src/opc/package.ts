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

import { crc32, deflateRaw, writeZip, type ZipWriteEntry } from "./writer.ts";
import { openZip, type ZipArchive, type ZipEntryInfo } from "./zip.ts";
import { attr, attrNS, parseXml, type XmlElement } from "../xml/parse.ts";
import { serializeXml } from "../xml/serialize.ts";

export interface Relationship {
  id: string;
  type: string;
  target: string;
  targetMode?: string;
}

const textEncoder = new TextEncoder();

export const TRANSITIONAL_RELATIONSHIP_BASE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
export const STRICT_RELATIONSHIP_BASE = "http://purl.oclc.org/ooxml/officeDocument/relationships/";
const PACKAGE_RELATIONSHIP_BASE = "http://schemas.openxmlformats.org/package/2006/relationships/";
const MS_RELATIONSHIP_RE =
  /^https?:\/\/schemas\.microsoft\.com\/office\/\d{4}(?:\/\d{2})?\/relationships\/(.+)$/;

/**
 * Returns the relationship kind suffix when `type` uses a known OOXML
 * relationship namespace URI (Transitional, Strict, OPC package or a
 * Microsoft extension namespace). Arbitrary URIs that merely end in the same
 * suffix are not accepted.
 */
export function relationshipTypeLocalName(type: string): string | undefined {
  const t = type.trim();
  for (const base of [
    TRANSITIONAL_RELATIONSHIP_BASE,
    STRICT_RELATIONSHIP_BASE,
    PACKAGE_RELATIONSHIP_BASE,
  ]) {
    if (t.startsWith(base)) {
      const suffix = t.slice(base.length);
      return suffix === "" ? undefined : suffix;
    }
  }
  const ms = MS_RELATIONSHIP_RE.exec(t);
  if (ms && ms[1] !== undefined) return ms[1];
  return undefined;
}

/** True when `type` is the given relationship kind in a legal namespace. */
export function isRelationshipType(type: string, local: string): boolean {
  return relationshipTypeLocalName(type) === local;
}

function asciiLower(value: string): string {
  let out = "";
  let last = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      out += value.slice(last, i) + String.fromCharCode(code + 32);
      last = i + 1;
    }
  }
  return last === 0 ? value : out + value.slice(last);
}

function validatePartName(part: string): void {
  if (part === "[Content_Types].xml") return;
  if (part === "") {
    throw new Error('Invalid OPC part name "": name is empty');
  }
  if (part.startsWith("/")) {
    throw new Error(`Invalid OPC part name "${part}": must be relative`);
  }
  if (part.includes("\\")) {
    throw new Error(`Invalid OPC part name "${part}": contains backslash`);
  }
  const segments = part.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Invalid OPC part name "${part}": empty or dot segment`);
    }
  }
}

/** Percent-decodes a URI path, keeping malformed escapes untouched. */
function percentDecode(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

const EXTENSION_CONTENT_TYPES: Readonly<Record<string, string>> = {
  xml: "application/xml",
  rels: "application/vnd.openxmlformats-package.relationships+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  emf: "image/x-emf",
  wmf: "image/x-wmf",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  mov: "video/quicktime",
  wmv: "video/x-ms-wmv",
  webm: "video/webm",
  bin: "application/octet-stream",
};

function inferContentType(part: string): string {
  const slash = part.lastIndexOf("/");
  const base = slash >= 0 ? part.slice(slash + 1) : part;
  const dot = base.lastIndexOf(".");
  if (dot >= 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1).toLowerCase();
    const known = EXTENSION_CONTENT_TYPES[ext];
    if (known !== undefined) return known;
  }
  return "application/octet-stream";
}

export interface ContentTypeMap {
  /** Extension (lowercase, no dot) -> content type. */
  defaults: Map<string, string>;
  /** Part name without leading slash (lowercase) -> content type. */
  overrides: Map<string, string>;
}

/** Parses [Content_Types].xml by XML local-name, independent of prefixes. */
export function parseContentTypesXml(xml: string): ContentTypeMap {
  const map: ContentTypeMap = {
    defaults: new Map(),
    overrides: new Map(),
  };
  const root = parseXml(xml);
  for (const child of root.children) {
    if (child.kind !== "element") continue;
    if (child.local === "Default") {
      const ext = attrAny(child, "Extension")?.trim().toLowerCase();
      const ct = attrAny(child, "ContentType")?.trim();
      if (ext && ct) map.defaults.set(ext, ct);
    } else if (child.local === "Override") {
      const partName = attrAny(child, "PartName")?.replace(/^\/+/, "").trim();
      const ct = attrAny(child, "ContentType")?.trim();
      if (partName && ct) map.overrides.set(partName.toLowerCase(), ct);
    }
  }
  return map;
}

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
function resolvePartTarget(part: string, target: string, targetMode?: string): string | null {
  if (targetMode !== undefined && targetMode.toLowerCase() === "external") {
    return null;
  }
  // OPC targets are URI references: percent-decode before resolving dot
  // segments and comparing against part names. Normalize backslashes that
  // occasionally appear in hand-written packages.
  let targetPath = percentDecode(target);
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

function attrAny(el: XmlElement, name: string): string | undefined {
  return attr(el, name) ?? attrNS(el, name);
}

/**
 * Extracts all Relationship elements from a .rels document using the XML
 * parser, so any namespace prefix on the root or Relationship elements works.
 * Attributes are read by local name; comments/entities/attribute order are
 * handled by the parser.
 */
function parseRelationships(xml: string): Relationship[] {
  const result: Relationship[] = [];
  let root: XmlElement;
  try {
    root = parseXml(xml);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid relationships part XML: ${detail}`);
  }
  if (root.local !== "Relationships" && root.local !== "Relationship") {
    return result;
  }
  const candidates = root.local === "Relationship" ? [root] : root.children;
  for (const child of candidates) {
    if (child.kind !== "element" || child.local !== "Relationship") continue;
    const id = attrAny(child, "Id");
    const type = attrAny(child, "Type");
    const target = attrAny(child, "Target");
    if (id === undefined || type === undefined || target === undefined) {
      continue;
    }
    const rel: Relationship = { id, type, target };
    const targetMode = attrAny(child, "TargetMode");
    if (targetMode !== undefined) rel.targetMode = targetMode;
    result.push(rel);
  }
  return result;
}

const CONTENT_TYPES_PART = "[Content_Types].xml";
const CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";

export class OpcPackage {
  readonly zip: ZipArchive;

  /** Current part names in order: original order minus removed, then added. */
  #names: string[];
  #present: Set<string>;
  #lowerToName = new Map<string, string>();
  /** Bytes of parts written via setPart (overrides the original archive). */
  #modified = new Map<string, Uint8Array>();
  #bytesCache = new Map<string, Uint8Array>();
  #textCache = new Map<string, string>();
  #relsCache = new Map<string, Relationship[]>();
  #pendingContentTypes = new Set<string>();

  private constructor(zip: ZipArchive) {
    this.zip = zip;
    this.#names = [];
    this.#present = new Set();
    for (const entry of zip.entries) {
      const key = asciiLower(entry.name);
      const existing = this.#lowerToName.get(key);
      if (existing !== undefined) {
        if (existing === entry.name) {
          throw new Error(`Invalid OPC package: duplicate ZIP entry name "${entry.name}"`);
        }
        throw new Error(
          `Invalid OPC package: part name "${entry.name}" differs only by case from "${existing}"`,
        );
      }
      this.#lowerToName.set(key, entry.name);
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

  /** Case-insensitive (ASCII) canonical part lookup. */
  canonicalPartName(part: string): string | undefined {
    const direct = this.#lowerToName.get(asciiLower(part));
    if (direct !== undefined) return direct;
    if (part.startsWith("/")) {
      return this.#lowerToName.get(asciiLower(part.slice(1)));
    }
    return undefined;
  }

  hasPart(part: string): boolean {
    return this.canonicalPartName(part) !== undefined;
  }

  /**
   * Returns the decoded bytes of a part, caching them. Parts overridden with
   * `setPart` return the supplied bytes directly (no copy). Callers should
   * treat the returned array as read-only.
   */
  async bytes(part: string): Promise<Uint8Array> {
    const canonical = this.canonicalPartName(part) ?? part;
    const modified = this.#modified.get(canonical);
    if (modified !== undefined) return modified;
    const cached = this.#bytesCache.get(canonical);
    if (cached !== undefined) return cached;
    if (!this.zip.has(canonical)) {
      throw new Error(`Part not found in package: "${part}"`);
    }
    const data = await this.zip.read(canonical);
    this.#bytesCache.set(canonical, data);
    return data;
  }

  async text(part: string): Promise<string> {
    const canonical = this.canonicalPartName(part) ?? part;
    const cached = this.#textCache.get(canonical);
    if (cached !== undefined) return cached;
    const data = await this.bytes(canonical);
    const decoded = decodeTextBytes(data);
    this.#textCache.set(canonical, decoded);
    return decoded;
  }

  setPart(part: string, data: Uint8Array | string): void {
    validatePartName(part);
    let name = this.canonicalPartName(part);
    const existed = name !== undefined;
    if (name === undefined) {
      name = part;
      this.#lowerToName.set(asciiLower(name), name);
    }
    const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
    this.#modified.set(name, bytes);
    this.#bytesCache.set(name, bytes);
    this.#textCache.delete(name);
    if (!existed) {
      this.#present.add(name);
      this.#names.push(name);
      if (name !== CONTENT_TYPES_PART) this.#pendingContentTypes.add(name);
    }
    if (name === CONTENT_TYPES_PART) {
      this.#pendingContentTypes.delete(name);
    }
    // A changed part may be a .rels file or the target of relationships;
    // relationship parsing is cheap, so invalidate the small rels cache.
    this.#relsCache.clear();
  }

  removePart(part: string): void {
    const name = this.canonicalPartName(part);
    if (name === undefined) return;
    this.#present.delete(name);
    this.#lowerToName.delete(asciiLower(name));
    const idx = this.#names.indexOf(name);
    if (idx >= 0) this.#names.splice(idx, 1);
    this.#modified.delete(name);
    this.#bytesCache.delete(name);
    this.#textCache.delete(name);
    this.#pendingContentTypes.delete(name);
    this.#relsCache.clear();
  }

  /** Parses and caches the relationships of `part` ("" = package root). */
  async rels(part: string): Promise<Relationship[]> {
    const relsPath = relsPathFor(part);
    const canonical = this.canonicalPartName(relsPath) ?? relsPath;
    const cached = this.#relsCache.get(canonical);
    if (cached !== undefined) return cached;
    let result: Relationship[];
    if (!this.hasPart(canonical)) {
      result = [];
    } else {
      result = parseRelationships(await this.text(canonical));
    }
    this.#relsCache.set(canonical, result);
    return result;
  }

  resolveTarget(part: string, target: string, targetMode?: string): string | null {
    const resolved = resolvePartTarget(part, target, targetMode);
    if (resolved === null) return null;
    return this.canonicalPartName(resolved) ?? resolved;
  }

  async relatedPart(
    part: string,
    relId: string,
  ): Promise<{ part: string; rel: Relationship } | null> {
    const relationships = await this.rels(part);
    for (const rel of relationships) {
      if (rel.id !== relId) continue;
      const resolved = this.resolveTarget(part, rel.target, rel.targetMode);
      if (resolved === null) return null;
      return { part: resolved, rel };
    }
    return null;
  }

  /** Parses [Content_Types].xml (namespace/prefix independent). */
  async contentTypes(): Promise<ContentTypeMap> {
    if (!this.hasPart(CONTENT_TYPES_PART)) {
      return { defaults: new Map(), overrides: new Map() };
    }
    return parseContentTypesXml(await this.text(CONTENT_TYPES_PART));
  }

  /** Resolves the effective content type of a part, if any. */
  async contentTypeForPart(part: string): Promise<string | undefined> {
    const map = await this.contentTypes();
    const key = part.replace(/^\/+/, "").toLowerCase();
    const override = map.overrides.get(key);
    if (override !== undefined) return override;
    const slash = key.lastIndexOf("/");
    const base = slash >= 0 ? key.slice(slash + 1) : key;
    const dot = base.lastIndexOf(".");
    if (dot < 0 || dot === base.length - 1) return undefined;
    return map.defaults.get(base.slice(dot + 1));
  }

  /**
   * Ensures [Content_Types].xml maps `part`. Without an explicit content type
   * an existing Default/Override match is left alone; otherwise an Override is
   * added (using a known extension type or application/octet-stream).
   */
  async ensureContentType(part: string, contentType?: string): Promise<void> {
    const clean = part.replace(/^\/+/, "");
    if (clean === CONTENT_TYPES_PART) return;
    const ct = contentType ?? inferContentType(clean);
    const map = await this.contentTypes();
    const key = clean.toLowerCase();
    const existing = map.overrides.get(key);
    if (existing === ct) return;
    if (existing === undefined && contentType === undefined) {
      const slash = clean.lastIndexOf("/");
      const base = slash >= 0 ? clean.slice(slash + 1) : clean;
      const dot = base.lastIndexOf(".");
      const ext = dot >= 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : undefined;
      if (ext !== undefined && map.defaults.has(ext)) return;
    }
    await this.#upsertContentTypeOverride(clean, ct);
  }

  async #upsertContentTypeOverride(part: string, contentType: string): Promise<void> {
    let root: XmlElement;
    if (this.hasPart(CONTENT_TYPES_PART)) {
      root = parseXml(await this.text(CONTENT_TYPES_PART));
    } else {
      root = {
        kind: "element",
        name: "Types",
        local: "Types",
        attrs: { xmlns: CONTENT_TYPES_NS },
        children: [],
      };
    }
    const key = part.toLowerCase();
    let found: XmlElement | undefined;
    for (const child of root.children) {
      if (child.kind !== "element" || child.local !== "Override") continue;
      const pn = attr(child, "PartName")?.replace(/^\/+/, "").trim();
      if (pn !== undefined && pn.toLowerCase() === key) {
        found = child;
        break;
      }
    }
    if (found !== undefined) {
      found.attrs["ContentType"] = contentType;
    } else {
      const colon = root.name.indexOf(":");
      const prefix = colon >= 0 ? root.name.slice(0, colon + 1) : "";
      root.children.push({
        kind: "element",
        name: `${prefix}Override`,
        local: "Override",
        attrs: {
          PartName: `/${part}`,
          ContentType: contentType,
        },
        children: [],
      });
    }
    if (!this.hasPart(CONTENT_TYPES_PART)) {
      this.#present.add(CONTENT_TYPES_PART);
      this.#lowerToName.set(asciiLower(CONTENT_TYPES_PART), CONTENT_TYPES_PART);
      this.#names.push(CONTENT_TYPES_PART);
    }
    const encoded = textEncoder.encode(serializeXml(root));
    this.#modified.set(CONTENT_TYPES_PART, encoded);
    this.#bytesCache.set(CONTENT_TYPES_PART, encoded);
    this.#textCache.delete(CONTENT_TYPES_PART);
  }

  async #maintainContentTypes(): Promise<void> {
    if (this.#pendingContentTypes.size === 0) return;
    const pending = [...this.#pendingContentTypes];
    this.#pendingContentTypes.clear();
    if (!this.hasPart(CONTENT_TYPES_PART)) return;
    const map = await this.contentTypes();
    for (const part of pending) {
      if (!this.hasPart(part)) continue;
      const key = part.toLowerCase();
      if (map.overrides.has(key)) continue;
      const slash = part.lastIndexOf("/");
      const base = slash >= 0 ? part.slice(slash + 1) : part;
      const dot = base.lastIndexOf(".");
      const ext = dot >= 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : undefined;
      if (ext !== undefined && map.defaults.has(ext)) continue;
      await this.#upsertContentTypeOverride(part, inferContentType(part));
      map.overrides.set(key, inferContentType(part));
    }
  }

  /**
   * Serializes the package. Untouched original parts reuse their raw
   * compressed bytes + metadata from the source archive; modified and new
   * parts are deflated (method 8) with a freshly computed CRC-32.
   * O(parts) plus compression work proportional to modified bytes only.
   */
  async save(): Promise<Uint8Array> {
    await this.#maintainContentTypes();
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
