/**
 * Minimal ZIP writer (no ZIP64) + CRC-32 and raw DEFLATE helpers.
 * Browser-compatible: uses only Uint8Array / DataView / TextEncoder /
 * CompressionStream.
 */

export interface ZipWriteEntry {
  name: string;
  /** 0 = stored or 8 = deflate. */
  method: number;
  flags?: number;
  crc32: number;
  uncompressedSize: number;
  dosTime?: number;
  dosDate?: number;
  versionMadeBy?: number;
  versionNeeded?: number;
  internalAttr?: number;
  externalAttr?: number;
  compressedData: Uint8Array;
}

const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;
const FLAG_UTF8 = 0x0800;
const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_FILE = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const textEncoder = new TextEncoder();

/** Lazily built IEEE 802.3 CRC-32 table (256 entries, ~1 KiB). */
let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/** Standard IEEE CRC-32, returned as an unsigned 32-bit number. O(n). */
export function crc32(data: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = (table[(crc ^ (data[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Raw DEFLATE compression via CompressionStream("deflate-raw"). */
export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  const compressor = new CompressionStream("deflate-raw");
  const piped = source.pipeThrough(
    compressor as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
  );
  const reader = piped.getReader();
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

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if ((text.charCodeAt(i) as number) > 0x7f) return true;
  }
  return false;
}

interface PreparedEntry {
  nameBytes: Uint8Array;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  dosTime: number;
  dosDate: number;
  versionMadeBy: number;
  versionNeeded: number;
  internalAttr: number;
  externalAttr: number;
  compressedData: Uint8Array;
  localHeaderOffset: number;
}

/**
 * Writes a complete ZIP archive: local headers + data, central directory, EOCD.
 * Two-pass (validate/measure, then serialize) so the output buffer is allocated
 * exactly once. No data copies beyond the final `set` into the output buffer.
 * Throws on entry counts / sizes / offsets that would require ZIP64.
 */
export function writeZip(entries: readonly ZipWriteEntry[]): Uint8Array {
  const count = entries.length;
  if (count > U16_MAX) {
    throw new Error(`Cannot write ZIP: ${count} entries exceed the non-ZIP64 limit of ${U16_MAX}`);
  }

  const prepared: PreparedEntry[] = new Array(count);
  let offset = 0;
  let cdSize = 0;

  for (let i = 0; i < count; i++) {
    const entry = entries[i] as ZipWriteEntry;
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error(
        `Cannot write ZIP entry "${entry.name}": unsupported method ${entry.method} (supported: 0 stored, 8 deflate)`,
      );
    }
    const nameBytes = textEncoder.encode(entry.name);
    if (nameBytes.length > U16_MAX) {
      throw new Error(
        `Cannot write ZIP entry "${entry.name}": name is too long (${nameBytes.length} bytes)`,
      );
    }
    const compressedSize = entry.compressedData.byteLength;
    const uncompressedSize = entry.uncompressedSize;
    if (compressedSize > U32_MAX || uncompressedSize > U32_MAX) {
      throw new Error(
        `Cannot write ZIP entry "${entry.name}": size exceeds the non-ZIP64 limit of ${U32_MAX} bytes`,
      );
    }
    if (offset > U32_MAX) {
      throw new Error(
        `Cannot write ZIP entry "${entry.name}": local header offset ${offset} exceeds the non-ZIP64 limit of ${U32_MAX}`,
      );
    }
    let flags = entry.flags ?? 0;
    // Local and central headers below always carry CRC + sizes inline, so a
    // copied data-descriptor bit (bit 3) must be cleared to keep the output
    // self-consistent.
    flags &= ~0x0008;
    if (hasNonAscii(entry.name)) flags |= FLAG_UTF8;

    const localTotal = 30 + nameBytes.length + compressedSize;
    const cdTotal = 46 + nameBytes.length;
    if (offset + localTotal > U32_MAX) {
      throw new Error(
        `Cannot write ZIP entry "${entry.name}": archive exceeds the non-ZIP64 limit of ${U32_MAX} bytes`,
      );
    }

    prepared[i] = {
      nameBytes,
      method: entry.method,
      flags: flags & 0xffff,
      crc32: entry.crc32 >>> 0,
      compressedSize,
      uncompressedSize,
      dosTime: (entry.dosTime ?? 0) & 0xffff,
      dosDate: (entry.dosDate ?? 0x21) & 0xffff,
      versionMadeBy: (entry.versionMadeBy ?? 20) & 0xffff,
      versionNeeded: (entry.versionNeeded ?? 20) & 0xffff,
      internalAttr: (entry.internalAttr ?? 0) & 0xffff,
      externalAttr: (entry.externalAttr ?? 0) >>> 0,
      compressedData: entry.compressedData,
      localHeaderOffset: offset,
    };
    offset += localTotal;
    cdSize += cdTotal;
  }

  const cdOffset = offset;
  if (cdOffset > U32_MAX || cdOffset + cdSize > U32_MAX) {
    throw new Error(
      `Cannot write ZIP: central directory offset ${cdOffset} exceeds the non-ZIP64 limit of ${U32_MAX} bytes`,
    );
  }
  const totalSize = cdOffset + cdSize + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  let pos = 0;
  for (let i = 0; i < count; i++) {
    const e = prepared[i] as PreparedEntry;
    // Local file header (30 bytes).
    view.setUint32(pos, SIG_LOCAL_FILE, true);
    view.setUint16(pos + 4, e.versionNeeded, true);
    view.setUint16(pos + 6, e.flags, true);
    view.setUint16(pos + 8, e.method, true);
    view.setUint16(pos + 10, e.dosTime, true);
    view.setUint16(pos + 12, e.dosDate, true);
    view.setUint32(pos + 14, e.crc32, true);
    view.setUint32(pos + 18, e.compressedSize, true);
    view.setUint32(pos + 22, e.uncompressedSize, true);
    view.setUint16(pos + 26, e.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true);
    pos += 30;
    out.set(e.nameBytes, pos);
    pos += e.nameBytes.length;
    out.set(e.compressedData, pos);
    pos += e.compressedSize;
  }

  // pos === cdOffset here.
  for (let i = 0; i < count; i++) {
    const e = prepared[i] as PreparedEntry;
    // Central directory file header (46 bytes).
    view.setUint32(pos, SIG_CENTRAL_FILE, true);
    view.setUint16(pos + 4, e.versionMadeBy, true);
    view.setUint16(pos + 6, e.versionNeeded, true);
    view.setUint16(pos + 8, e.flags, true);
    view.setUint16(pos + 10, e.method, true);
    view.setUint16(pos + 12, e.dosTime, true);
    view.setUint16(pos + 14, e.dosDate, true);
    view.setUint32(pos + 16, e.crc32, true);
    view.setUint32(pos + 20, e.compressedSize, true);
    view.setUint32(pos + 24, e.uncompressedSize, true);
    view.setUint16(pos + 28, e.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true); // extra length
    view.setUint16(pos + 32, 0, true); // comment length
    view.setUint16(pos + 34, 0, true); // disk number start
    view.setUint16(pos + 36, e.internalAttr, true);
    view.setUint32(pos + 38, e.externalAttr, true);
    view.setUint32(pos + 42, e.localHeaderOffset, true);
    pos += 46;
    out.set(e.nameBytes, pos);
    pos += e.nameBytes.length;
  }

  // End of Central Directory (22 bytes, no comment).
  view.setUint32(pos, SIG_EOCD, true);
  view.setUint16(pos + 4, 0, true); // this disk
  view.setUint16(pos + 6, 0, true); // disk with central directory
  view.setUint16(pos + 8, count, true);
  view.setUint16(pos + 10, count, true);
  view.setUint32(pos + 12, cdSize, true);
  view.setUint32(pos + 16, cdOffset, true);
  view.setUint16(pos + 20, 0, true); // comment length

  return out;
}
