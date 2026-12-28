/**
 * Minimal, zero-dependency ZIP reader for OPC packages.
 *
 * Design notes:
 * - `openZip` only parses the End Of Central Directory (+ Zip64 records) and the
 *   central directory, verifying each local header signature. It never
 *   decompresses payloads, so indexing is O(entries) time and O(entries) memory
 *   independent of archive size (plus the caller-owned input buffer).
 * - `read` inflates lazily. Stored (method 0) entries are returned as a
 *   zero-copy subarray of the original archive buffer.
 * - Entry names are stored once per central-directory record and looked up via a
 *   Map, so `has`/`byName` are O(1).
 */

import { crc32 } from "./writer.ts";

export interface ZipEntryInfo {
  name: string;
  /** 0 = stored, 8 = deflate. */
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  dosTime: number;
  dosDate: number;
  versionMadeBy: number;
  versionNeeded: number;
  internalAttr: number;
  externalAttr: number;
}

export interface ZipArchive {
  readonly entries: readonly ZipEntryInfo[];
  readonly byName: ReadonlyMap<string, ZipEntryInfo>;
  has(name: string): boolean;
  /** Raw compressed (or stored) bytes, sliced from the archive buffer. */
  compressedBytes(name: string): Uint8Array;
  /**
   * Decompressed bytes (DecompressionStream("deflate-raw") for method 8,
   * subarray for method 0). Throws on encrypted entries or unsupported methods
   * with a descriptive message including entry name + method.
   */
  read(name: string): Promise<Uint8Array>;
  /** UTF-8 text; handle UTF-16 BOM (FF FE / FE FF) defensively. */
  text(name: string): Promise<string>;
}

const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_FILE = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const EOCD_MIN_SIZE = 22;
const MAX_COMMENT = 0xffff;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

/** Reads a 64-bit little-endian unsigned integer, rejecting unsafe values. */
function readU64(view: DataView, offset: number, what: string): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  if (hi > 0x1fffff) {
    throw new Error(
      `Invalid ZIP archive: ${what} (${hi}:${lo}) exceeds JavaScript's safe integer range`,
    );
  }
  return hi * 0x100000000 + lo;
}

function decodeEntryName(bytes: Uint8Array): string {
  // Flag bit 11 signals UTF-8, but non-conforming writers exist; decoding as
  // UTF-8 regardless is the safest universal fallback.
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * Locates the End of Central Directory record by scanning backwards from the
 * end of the archive. First prefers an exact match where
 * `offset + 22 + commentLength === bytes.length` (including a valid comment).
 * If none exists, falls back to tolerating trailing bytes after the EOCD
 * (seen in the wild, e.g. a newline appended to the archive).
 * O(max comment size) = at most 65557 byte comparisons per pass.
 */
function findEocd(view: DataView, length: number): number {
  if (length < EOCD_MIN_SIZE) {
    throw new Error(
      `Invalid ZIP archive: file is too small (${length} bytes, need at least ${EOCD_MIN_SIZE})`,
    );
  }
  const lowest = Math.max(0, length - EOCD_MIN_SIZE - MAX_COMMENT);
  for (let pos = length - EOCD_MIN_SIZE; pos >= lowest; pos--) {
    if (view.getUint32(pos, true) !== SIG_EOCD) continue;
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + EOCD_MIN_SIZE + commentLength === length) return pos;
  }
  for (let pos = length - EOCD_MIN_SIZE; pos >= lowest; pos--) {
    if (view.getUint32(pos, true) !== SIG_EOCD) continue;
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + EOCD_MIN_SIZE + commentLength <= length) return pos;
  }
  throw new Error("Invalid ZIP archive: End of Central Directory signature not found");
}

interface Zip64Eocd {
  entries: number;
  cdSize: number;
  cdOffset: number;
}

function readZip64Eocd(view: DataView, length: number, eocdOffset: number): Zip64Eocd | null {
  const locatorOffset = eocdOffset - 20;
  if (locatorOffset < 0) return null;
  if (view.getUint32(locatorOffset, true) !== SIG_ZIP64_LOCATOR) return null;

  // Locator layout: sig(4), disk with zip64 eocd(4), zip64 eocd offset(8),
  // total number of disks(4).
  const zip64Offset = readU64(view, locatorOffset + 8, "ZIP64 EOCD offset");
  if (zip64Offset + 56 > length) {
    throw new Error(
      `Invalid ZIP archive: ZIP64 End of Central Directory offset ${zip64Offset} is out of bounds`,
    );
  }
  if (view.getUint32(zip64Offset, true) !== SIG_ZIP64_EOCD) {
    throw new Error("Invalid ZIP archive: ZIP64 End of Central Directory signature not found");
  }
  // Zip64 EOCD layout: sig(4), record size(8), version made by(2),
  // version needed(2), disk number(4), cd start disk(4), entries on disk(8),
  // total entries(8), cd size(8), cd offset(8).
  return {
    entries: readU64(view, zip64Offset + 32, "ZIP64 entry count"),
    cdSize: readU64(view, zip64Offset + 40, "ZIP64 central directory size"),
    cdOffset: readU64(view, zip64Offset + 48, "ZIP64 central directory offset"),
  };
}

interface ParsedCentralRecord extends ZipEntryInfo {
  dataOffset: number;
}

/**
 * Parses a central directory record at `offset`, advancing `offset` past it.
 * Used in-place to avoid allocating an intermediate object per field.
 */
function parseCentralRecord(
  view: DataView,
  bytes: Uint8Array,
  length: number,
  offset: number,
): ParsedCentralRecord {
  if (offset + 46 > length) {
    throw new Error(
      `Invalid ZIP archive: central directory record at offset ${offset} is truncated`,
    );
  }
  if (view.getUint32(offset, true) !== SIG_CENTRAL_FILE) {
    throw new Error(`Invalid ZIP archive: bad central directory signature at offset ${offset}`);
  }
  const versionMadeBy = view.getUint16(offset + 4, true);
  const versionNeeded = view.getUint16(offset + 6, true);
  const flags = view.getUint16(offset + 8, true);
  const method = view.getUint16(offset + 10, true);
  const dosTime = view.getUint16(offset + 12, true);
  const dosDate = view.getUint16(offset + 14, true);
  const crc32 = view.getUint32(offset + 16, true);
  let compressedSize = view.getUint32(offset + 20, true);
  let uncompressedSize = view.getUint32(offset + 24, true);
  const nameLen = view.getUint16(offset + 28, true);
  const extraLen = view.getUint16(offset + 30, true);
  const commentLen = view.getUint16(offset + 32, true);
  let diskStart = view.getUint16(offset + 34, true);
  const internalAttr = view.getUint16(offset + 36, true);
  const externalAttr = view.getUint32(offset + 38, true);
  let localHeaderOffset = view.getUint32(offset + 42, true);

  const nameStart = offset + 46;
  const extraStart = nameStart + nameLen;
  const nextOffset = extraStart + extraLen + commentLen;
  if (nextOffset > length) {
    throw new Error(
      `Invalid ZIP archive: central directory record at offset ${offset} extends past end of file`,
    );
  }
  const name = decodeEntryName(bytes.subarray(nameStart, extraStart));

  // Zip64 extended information extra field (header id 0x0001): only the fields
  // whose 32-bit/16-bit counterparts are saturated are present, in the fixed
  // order: uncompressed size, compressed size, local header offset, disk start.
  const needsZip64 =
    uncompressedSize === U32_MAX ||
    compressedSize === U32_MAX ||
    localHeaderOffset === U32_MAX ||
    diskStart === U16_MAX;
  if (needsZip64) {
    let extraPos = extraStart;
    const extraEnd = extraStart + extraLen;
    let found = false;
    while (extraPos + 4 <= extraEnd) {
      const headerId = view.getUint16(extraPos, true);
      const dataSize = view.getUint16(extraPos + 2, true);
      const dataStart = extraPos + 4;
      const dataEnd = dataStart + dataSize;
      if (dataEnd > extraEnd) break;
      if (headerId === 0x0001) {
        found = true;
        let p = dataStart;
        const take64 = (what: string): number => {
          if (p + 8 > dataEnd) {
            throw new Error(
              `Invalid ZIP archive: truncated ZIP64 extra field for entry "${name}" (missing ${what})`,
            );
          }
          const value = readU64(view, p, `ZIP64 ${what} for "${name}"`);
          p += 8;
          return value;
        };
        if (uncompressedSize === U32_MAX) uncompressedSize = take64("uncompressed size");
        if (compressedSize === U32_MAX) compressedSize = take64("compressed size");
        if (localHeaderOffset === U32_MAX) localHeaderOffset = take64("local header offset");
        if (diskStart === U16_MAX) {
          if (p + 4 > dataEnd) {
            throw new Error(
              `Invalid ZIP archive: truncated ZIP64 extra field for entry "${name}" (missing disk start)`,
            );
          }
          diskStart = view.getUint32(p, true);
          p += 4;
        }
        break;
      }
      extraPos = dataEnd;
    }
    if (!found) {
      throw new Error(
        `Invalid ZIP archive: entry "${name}" requires ZIP64 extra field but none was found`,
      );
    }
  }

  // The central directory is authoritative for sizes (bit-3 data descriptor
  // entries carry zeroed/placeholder sizes in the local header). The local
  // header is only consulted for its variable-length name/extra fields.
  if (localHeaderOffset + 30 > length) {
    throw new Error(
      `Invalid ZIP archive: local header offset ${localHeaderOffset} for entry "${name}" is out of bounds`,
    );
  }
  if (view.getUint32(localHeaderOffset, true) !== SIG_LOCAL_FILE) {
    throw new Error(
      `Invalid ZIP archive: bad local file header signature for entry "${name}" at offset ${localHeaderOffset}`,
    );
  }
  const localNameLen = view.getUint16(localHeaderOffset + 26, true);
  const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
  const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;
  if (dataOffset + compressedSize > length) {
    throw new Error(`Invalid ZIP archive: data for entry "${name}" extends past end of file`);
  }

  return {
    name,
    method,
    flags,
    crc32,
    compressedSize,
    uncompressedSize,
    localHeaderOffset,
    dosTime,
    dosDate,
    versionMadeBy,
    versionNeeded,
    internalAttr,
    externalAttr,
    dataOffset,
  };
}

/** Collects a byte stream into a single Uint8Array, copying only when needed. */
async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/** Inflates raw DEFLATE data using the platform DecompressionStream. */
async function inflateRawBytes(data: Uint8Array): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  const decompressor = new DecompressionStream("deflate-raw");
  const piped = source.pipeThrough(
    decompressor as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
  );
  return collectStream(piped);
}

function verifyEntryData(name: string, entry: ZipEntryInfo, data: Uint8Array): void {
  if (data.byteLength !== entry.uncompressedSize) {
    throw new Error(
      `ZIP entry "${name}" size mismatch: expected ${entry.uncompressedSize} bytes, got ${data.byteLength}`,
    );
  }
  const actual = crc32(data);
  if (actual !== entry.crc32) {
    throw new Error(
      `ZIP entry "${name}" CRC-32 mismatch: expected 0x${entry.crc32.toString(16)}, got 0x${actual.toString(16)}`,
    );
  }
}

function decodeTextBytes(data: Uint8Array): string {
  // UTF-16 BOMs are not valid at the start of well-formed XML/OPC parts, but
  // some producers emit them; handle them defensively.
  if (data.length >= 2) {
    if (data[0] === 0xff && data[1] === 0xfe) {
      return new TextDecoder("utf-16le").decode(data.subarray(2));
    }
    if (data[0] === 0xfe && data[1] === 0xff) {
      return new TextDecoder("utf-16be").decode(data.subarray(2));
    }
  }
  // TextDecoder("utf-8") strips a UTF-8 BOM (EF BB BF) by default.
  return new TextDecoder("utf-8").decode(data);
}

/**
 * Indexes a ZIP archive without decompressing any entry.
 * Throws descriptive Errors on truncated/corrupt input.
 */
export function openZip(bytes: Uint8Array): ZipArchive {
  const length = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, length);

  const eocdOffset = findEocd(view, length);

  let entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  let totalEntries = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  // Zip64 fallback when any EOCD field is saturated.
  if (
    totalEntries === U16_MAX ||
    entriesOnDisk === U16_MAX ||
    cdSize === U32_MAX ||
    cdOffset === U32_MAX
  ) {
    const zip64 = readZip64Eocd(view, length, eocdOffset);
    if (zip64) {
      totalEntries = zip64.entries;
      entriesOnDisk = zip64.entries;
      cdSize = zip64.cdSize;
      cdOffset = zip64.cdOffset;
    } else if (cdSize === U32_MAX || cdOffset === U32_MAX || totalEntries === U16_MAX) {
      throw new Error(
        "Invalid ZIP archive: EOCD uses ZIP64 sentinel values but no ZIP64 End of Central Directory locator was found",
      );
    }
  }

  if (entriesOnDisk !== totalEntries) {
    // Multi-disk archives are not supported; single-disk OPC packages always
    // have equal counts. Tolerate a saturated entriesOnDisk when equal was
    // already resolved above.
    throw new Error(
      `Invalid ZIP archive: multi-disk archives are not supported (entries on disk ${entriesOnDisk} != total ${totalEntries})`,
    );
  }
  if (cdOffset + cdSize > length) {
    throw new Error(
      `Invalid ZIP archive: central directory (offset ${cdOffset}, size ${cdSize}) extends past end of file (${length} bytes)`,
    );
  }

  const entries: ZipEntryInfo[] = [];
  const dataOffsets: number[] = [];
  const byName = new Map<string, ZipEntryInfo>();

  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd) {
      throw new Error(
        `Invalid ZIP archive: central directory ended early (entry ${i} of ${totalEntries})`,
      );
    }
    const record = parseCentralRecord(view, bytes, length, pos);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    pos += 46 + nameLen + extraLen + commentLen;

    const { dataOffset, ...info } = record;
    entries.push(info);
    dataOffsets.push(dataOffset);
    byName.set(info.name, info);
  }

  // Note: `dataOffsets` is parallel to `entries`; lookups go through `byName`
  // and then locate the offset with a dedicated map to stay O(1).
  const offsetByName = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as ZipEntryInfo;
    const dataOffset = dataOffsets[i] as number;
    offsetByName.set(entry.name, dataOffset);
  }

  function requireEntry(name: string): ZipEntryInfo {
    const entry = byName.get(name);
    if (!entry) {
      throw new Error(`ZIP entry not found: "${name}"`);
    }
    return entry;
  }

  function requireDataOffset(name: string): number {
    const dataOffset = offsetByName.get(name);
    if (dataOffset === undefined) {
      throw new Error(`ZIP entry not found: "${name}"`);
    }
    return dataOffset;
  }

  return {
    entries,
    byName,
    has(name: string): boolean {
      return byName.has(name);
    },
    compressedBytes(name: string): Uint8Array {
      const entry = requireEntry(name);
      const start = requireDataOffset(name);
      // Subarray view: no copy.
      return bytes.subarray(start, start + entry.compressedSize);
    },
    async read(name: string): Promise<Uint8Array> {
      const entry = requireEntry(name);
      const start = requireDataOffset(name);
      if ((entry.flags & 0x0001) !== 0) {
        throw new Error(
          `ZIP entry "${name}" is encrypted (general purpose flags 0x${entry.flags.toString(16)}, method ${entry.method}); encrypted entries are not supported`,
        );
      }
      if (entry.method === 0) {
        // Stored: zero-copy subarray view into the archive buffer.
        const stored = bytes.subarray(start, start + entry.compressedSize);
        verifyEntryData(name, entry, stored);
        return stored;
      }
      if (entry.method === 8) {
        const compressed = bytes.subarray(start, start + entry.compressedSize);
        const inflated = await inflateRawBytes(compressed);
        verifyEntryData(name, entry, inflated);
        return inflated;
      }
      throw new Error(
        `ZIP entry "${name}" uses unsupported compression method ${entry.method} (supported: 0 stored, 8 deflate)`,
      );
    },
    async text(name: string): Promise<string> {
      return decodeTextBytes(await this.read(name));
    },
  };
}
