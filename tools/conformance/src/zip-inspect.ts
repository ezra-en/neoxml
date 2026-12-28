/**
 * Structural ZIP inspector for the conformance harness (dev-only).
 * Deliberately independent of the neoxml ZIP reader so the two can disagree.
 */

export interface ZipEntryIssue {
  name: string;
  crc32: number;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  dataOffset: number;
  dataDescriptor: boolean;
  zip64: boolean;
  encrypted: boolean;
  isDirectory: boolean;
  utf8Flag: boolean;
}

export interface ZipInspection {
  parsed: boolean;
  fatal?: string;
  entryCount: number;
  entries: ZipEntryIssue[];
  localNameMismatches: string[];
  duplicateNames: string[];
  trailingBytesAfterEocd: number;
  eocdCommentLength: number;
  zip64: boolean;
  multiDisk: boolean;
}

const SIG_EOCD = 0x06054b50;
const SIG_CD = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

function u64(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  if (hi > 0x1fffff) return Number.MAX_SAFE_INTEGER;
  return hi * 0x100000000 + lo;
}

function decodeName(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

export function inspectZipStructure(bytes: Uint8Array): ZipInspection {
  const empty: ZipInspection = {
    parsed: false,
    entryCount: 0,
    entries: [],
    localNameMismatches: [],
    duplicateNames: [],
    trailingBytesAfterEocd: 0,
    eocdCommentLength: 0,
    zip64: false,
    multiDisk: false,
  };
  const length = bytes.byteLength;
  if (length < 22) {
    return { ...empty, fatal: `archive is too small (${length} bytes)` };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, length);

  // Scan backwards for the EOCD signature (max comment = 65535 bytes).
  const lowest = Math.max(0, length - 22 - U16_MAX);
  let eocd = -1;
  let fallbackEocd = -1;
  for (let pos = length - 22; pos >= lowest; pos--) {
    if (view.getUint32(pos, true) !== SIG_EOCD) continue;
    const commentLen = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLen === length) {
      eocd = pos;
      break;
    }
    // Tolerate trailing bytes after the EOCD (seen in the wild, e.g. a
    // newline appended to the archive). Prefer the last such candidate.
    if (fallbackEocd < 0 && pos + 22 + commentLen <= length) {
      fallbackEocd = pos;
    }
  }
  if (eocd < 0) eocd = fallbackEocd;
  if (eocd < 0) {
    return { ...empty, fatal: "EOCD signature not found" };
  }

  const commentLength = view.getUint16(eocd + 20, true);
  const trailingBytesAfterEocd = length - (eocd + 22 + commentLength);
  const diskNumber = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const entriesOnDisk = view.getUint16(eocd + 8, true);
  let totalEntries = view.getUint16(eocd + 10, true);
  let cdSize = view.getUint32(eocd + 12, true);
  let cdOffset = view.getUint32(eocd + 16, true);

  let zip64 = false;
  let multiDisk = diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries;
  if (
    totalEntries === U16_MAX ||
    entriesOnDisk === U16_MAX ||
    cdSize === U32_MAX ||
    cdOffset === U32_MAX
  ) {
    const locator = eocd - 20;
    if (locator >= 0 && view.getUint32(locator, true) === SIG_ZIP64_LOCATOR) {
      const z64Offset = u64(view, locator + 8);
      if (
        z64Offset >= 0 &&
        z64Offset + 56 <= length &&
        view.getUint32(z64Offset, true) === SIG_ZIP64_EOCD
      ) {
        zip64 = true;
        totalEntries = u64(view, z64Offset + 32);
        cdSize = u64(view, z64Offset + 40);
        cdOffset = u64(view, z64Offset + 48);
        const z64Disk = view.getUint32(z64Offset + 16, true);
        const z64CdDisk = view.getUint32(z64Offset + 20, true);
        if (z64Disk !== 0 || z64CdDisk !== 0) multiDisk = true;
      } else {
        return {
          ...empty,
          fatal: "ZIP64 sentinel in EOCD but no valid ZIP64 EOCD record",
        };
      }
    } else {
      return {
        ...empty,
        fatal: "ZIP64 sentinel in EOCD but no ZIP64 locator",
      };
    }
  }

  if (cdOffset < 0 || cdOffset + cdSize > length) {
    return { ...empty, fatal: "central directory extends past end of file" };
  }

  const entries: ZipEntryIssue[] = [];
  const localNameMismatches: string[] = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || pos + 46 > length) {
      return { ...empty, fatal: `central directory ended early at entry ${i}` };
    }
    if (view.getUint32(pos, true) !== SIG_CD) {
      return { ...empty, fatal: `bad central directory signature at entry ${i}` };
    }
    const versionMadeBy = view.getUint16(pos + 4, true);
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const entryCrc32 = view.getUint32(pos + 16, true);
    let compressedSize = view.getUint32(pos + 20, true);
    let uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const entryCommentLen = view.getUint16(pos + 32, true);
    let diskStart = view.getUint16(pos + 34, true);
    let localOffset = view.getUint32(pos + 42, true);
    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const next = extraStart + extraLen + entryCommentLen;
    if (next > length) {
      return { ...empty, fatal: `central directory entry ${i} is truncated` };
    }
    const name = decodeName(bytes.subarray(nameStart, extraStart));
    const entryZip64 =
      compressedSize === U32_MAX ||
      uncompressedSize === U32_MAX ||
      localOffset === U32_MAX ||
      diskStart === U16_MAX;
    let p = extraStart;
    const extraEnd = extraStart + extraLen;
    while (entryZip64 && p + 4 <= extraEnd) {
      const id = view.getUint16(p, true);
      const size = view.getUint16(p + 2, true);
      const start = p + 4;
      if (start + size > extraEnd) break;
      if (id === 0x0001) {
        let q = start;
        if (uncompressedSize === U32_MAX && q + 8 <= start + size) {
          uncompressedSize = u64(view, q);
          q += 8;
        }
        if (compressedSize === U32_MAX && q + 8 <= start + size) {
          compressedSize = u64(view, q);
          q += 8;
        }
        if (localOffset === U32_MAX && q + 8 <= start + size) {
          localOffset = u64(view, q);
          q += 8;
        }
        if (diskStart === U16_MAX && q + 4 <= start + size) {
          diskStart = view.getUint32(q, true);
          q += 4;
        }
        break;
      }
      p = start + size;
    }
    if (diskStart !== 0) multiDisk = true;

    let dataOffset = -1;
    if (localOffset + 30 <= length && view.getUint32(localOffset, true) === SIG_LOCAL) {
      const localNameLen = view.getUint16(localOffset + 26, true);
      const localExtraLen = view.getUint16(localOffset + 28, true);
      const localNameStart = localOffset + 30;
      if (localNameStart + localNameLen <= length) {
        const localName = decodeName(bytes.subarray(localNameStart, localNameStart + localNameLen));
        if (localName !== name) localNameMismatches.push(`${name} != local "${localName}"`);
      }
      dataOffset = localNameStart + localNameLen + localExtraLen;
    } else {
      localNameMismatches.push(`${name}: missing/invalid local header at ${localOffset}`);
    }

    entries.push({
      name,
      crc32: entryCrc32,
      flags,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: localOffset,
      dataOffset,
      dataDescriptor: (flags & 0x0008) !== 0,
      zip64: entryZip64 || zip64 || versionMadeBy >= 45,
      encrypted: (flags & 0x0001) !== 0,
      isDirectory: name.endsWith("/"),
      utf8Flag: (flags & 0x0800) !== 0,
    });
    pos = next;
  }

  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  const duplicateNames = [...counts.entries()].filter(([, n]) => n > 1).map(([n]) => n);

  return {
    parsed: true,
    entryCount: entries.length,
    entries,
    localNameMismatches,
    duplicateNames,
    trailingBytesAfterEocd,
    eocdCommentLength: commentLength,
    zip64,
    multiDisk,
  };
}
