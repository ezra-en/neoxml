import { test, expect, describe } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { openZip } from "../src/opc/zip.ts";
import { writeZip, crc32, deflateRaw } from "../src/opc/writer.ts";
import {
  OpcPackage,
  relsPathFor,
  normalizePartPath,
} from "../src/opc/package.ts";

const FIXTURES = ["transitions.pptx", "text-test.pptx", "shape-test.pptx"];
const fixturePath = (name: string) => join(import.meta.dir, "fixtures", name);
const fixtureBytes = (name: string) =>
  new Uint8Array(readFileSync(fixturePath(name)));

const MAHC_PATH = join(
  import.meta.dir,
  "../../../../16-slides-compat/MAHC Template (1).pptx",
);

function expectBytesEqual(a: Uint8Array, b: Uint8Array) {
  expect(a.byteLength).toBe(b.byteLength);
  // Chunked compare to keep failure output readable on large parts.
  const len = a.byteLength;
  for (let off = 0; off < len; off += 65536) {
    const end = Math.min(len, off + 65536);
    expect(a.subarray(off, end)).toEqual(b.subarray(off, end));
  }
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function le16(v: number): Uint8Array {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
}
function le32(v: number): Uint8Array {
  return new Uint8Array([
    v & 0xff,
    (v >>> 8) & 0xff,
    (v >>> 16) & 0xff,
    (v >>> 24) & 0xff,
  ]);
}
function le64(v: number): Uint8Array {
  const lo = v >>> 0;
  const hi = Math.floor(v / 0x100000000) >>> 0;
  return concatBytes([le32(lo), le32(hi)]);
}

/** Builds a tiny single-entry stored archive using ZIP64 records throughout. */
function buildZip64Archive(name: string, data: Uint8Array): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const crc = crc32(data);
  const local = concatBytes([
    le32(0x04034b50),
    le16(45),
    le16(0x0800),
    le16(0),
    le16(0),
    le16(0x21),
    le32(crc),
    le32(data.byteLength),
    le32(data.byteLength),
    le16(nameBytes.byteLength),
    le16(0),
    nameBytes,
    data,
  ]);
  const cdOffset = local.byteLength;
  const zip64Extra = concatBytes([
    le16(0x0001),
    le16(28),
    le64(data.byteLength), // uncompressed size
    le64(data.byteLength), // compressed size
    le64(0), // local header offset
    le32(0), // disk start
  ]);
  const central = concatBytes([
    le32(0x02014b50),
    le16(45),
    le16(45),
    le16(0x0800),
    le16(0),
    le16(0),
    le16(0x21),
    le32(crc),
    le32(0xffffffff),
    le32(0xffffffff),
    le16(nameBytes.byteLength),
    le16(zip64Extra.byteLength),
    le16(0),
    le16(0xffff),
    le16(0),
    le32(0),
    le32(0xffffffff),
    nameBytes,
    zip64Extra,
  ]);
  const cdSize = central.byteLength;
  const zip64EocdOffset = cdOffset + cdSize;
  const zip64Eocd = concatBytes([
    le32(0x06064b50),
    le64(44),
    le16(45),
    le16(45),
    le32(0),
    le32(0),
    le64(1),
    le64(1),
    le64(cdSize),
    le64(cdOffset),
  ]);
  const locator = concatBytes([
    le32(0x07064b50),
    le32(0),
    le64(zip64EocdOffset),
    le32(1),
  ]);
  const eocd = concatBytes([
    le32(0x06054b50),
    le16(0),
    le16(0),
    le16(0xffff),
    le16(0xffff),
    le32(0xffffffff),
    le32(0xffffffff),
    le16(0),
  ]);
  return concatBytes([local, central, zip64Eocd, locator, eocd]);
}

describe("zip / writer primitives", () => {
  test("crc32 known vectors", () => {
    const enc = new TextEncoder();
    expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(enc.encode("The quick brown fox jumps over the lazy dog"))).toBe(
      0x414fa339,
    );
  });

  test("deflateRaw + writeZip + openZip round trip (stored, deflate, empty, unicode)", async () => {
    const enc = new TextEncoder();
    const texts = [
      "hello world ".repeat(500),
      "stored content",
      "",
      "unicode part content ✓",
    ];
    const names = ["a/hello.txt", "b/stored.bin", "c/empty.txt", "部分/ünï.xml"];
    const entries = [];
    for (let i = 0; i < texts.length; i++) {
      const raw = enc.encode(texts[i] as string);
      const method = i === 1 || i === 2 ? 0 : 8;
      const compressed = method === 8 ? await deflateRaw(raw) : raw;
      entries.push({
        name: names[i] as string,
        method,
        crc32: crc32(raw),
        uncompressedSize: raw.byteLength,
        compressedData: compressed,
      });
    }
    const zipBytes = writeZip(entries);
    const zip = openZip(zipBytes);
    expect(zip.entries.map((e) => e.name)).toEqual(names);
    expect(zip.entries.map((e) => e.method)).toEqual([8, 0, 0, 8]);
    expect(zip.entries.map((e) => e.crc32)).toEqual(
      texts.map((t) => crc32(enc.encode(t))),
    );
    // Non-ASCII name gets UTF-8 flag; ASCII names do not.
    expect(zip.byName.get("部分/ünï.xml")?.flags).toBe(0x0800);
    expect(zip.byName.get("a/hello.txt")?.flags).toBe(0);
    expect(zip.byName.get("a/hello.txt")?.dosDate).toBe(0x21);
    expect(zip.byName.get("a/hello.txt")?.versionMadeBy).toBe(20);
    for (let i = 0; i < names.length; i++) {
      expect(await zip.text(names[i] as string)).toBe(texts[i] as string);
    }
    // Stored entry is a zero-copy subarray of the archive buffer.
    const stored = await zip.read("b/stored.bin");
    expect(stored.buffer).toBe(zipBytes.buffer);
    // compressedBytes is a raw view.
    expect(zip.compressedBytes("b/stored.bin").byteLength).toBe(
      enc.encode("stored content").byteLength,
    );
  });

  test("writeZip rejects > 0xFFFF entries and oversized entries", () => {
    const many = new Array(0x10000).fill({
      name: "x",
      method: 0,
      crc32: 0,
      uncompressedSize: 0,
      compressedData: new Uint8Array(0),
    });
    expect(() => writeZip(many)).toThrow(/65535/);
    const tiny = new Uint8Array(0);
    expect(() =>
      writeZip([
        {
          name: "big",
          method: 0,
          crc32: 0,
          uncompressedSize: 0x100000000,
          compressedData: tiny,
        },
      ]),
    ).toThrow(/non-ZIP64/);
  });

  test("openZip parses ZIP64 EOCD, locator and extra field", async () => {
    const enc = new TextEncoder();
    const data = enc.encode("hello zip64");
    const archive = buildZip64Archive("dir/hello.txt", data);
    const zip = openZip(archive);
    expect(zip.entries.length).toBe(1);
    const entry = zip.byName.get("dir/hello.txt");
    expect(entry?.uncompressedSize).toBe(data.byteLength);
    expect(entry?.compressedSize).toBe(data.byteLength);
    expect(entry?.localHeaderOffset).toBe(0);
    expect(entry?.method).toBe(0);
    expect(await zip.text("dir/hello.txt")).toBe("hello zip64");
  });

  test("openZip rejects corrupt archives with clear errors", () => {
    expect(() => openZip(new Uint8Array(0))).toThrow(/Invalid ZIP archive/);
    expect(() => openZip(new Uint8Array(100))).toThrow(/End of Central/);
    const good = fixtureBytes("transitions.pptx");
    // Corrupt the EOCD signature.
    const noEocd = good.slice();
    noEocd[noEocd.length - 22] = 0;
    expect(() => openZip(noEocd)).toThrow(/Invalid ZIP archive/);
    // Corrupt the first central directory signature.
    const zip = openZip(good);
    const eocdV = new DataView(good.buffer, good.byteOffset, good.byteLength);
    const cdOffset = eocdV.getUint32(good.length - 22 + 16, true);
    const badCd = good.slice();
    badCd[cdOffset] = 0;
    expect(() => openZip(badCd)).toThrow(/central directory signature/);
    expect(zip.entries.length).toBeGreaterThan(0);
  });

  test("openZip tolerates trailing bytes after the EOCD record", async () => {
    const data = new TextEncoder().encode("hello");
    const zipBytes = writeZip([
      {
        name: "hello.txt",
        method: 0,
        crc32: crc32(data),
        uncompressedSize: data.byteLength,
        compressedData: data,
      },
    ]);
    const withTrailing = new Uint8Array(zipBytes.byteLength + 1);
    withTrailing.set(zipBytes);
    withTrailing[zipBytes.byteLength] = 0x0a;
    const zip = openZip(withTrailing);
    expect(zip.entries.length).toBe(1);
    expect(await zip.text("hello.txt")).toBe("hello");
  });

  test("read rejects unsupported methods / encrypted entries with name + method", async () => {
    const raw = new Uint8Array([1, 2, 3]);
    const bytes = writeZip([
      {
        name: "weird.bin",
        method: 8,
        crc32: crc32(raw),
        uncompressedSize: raw.byteLength,
        compressedData: raw,
      },
    ]);
    // Patch the method in both local and central headers to an unsupported id.
    const view = new DataView(bytes.buffer);
    view.setUint16(8, 99, true);
    const cdOffset = view.getUint32(bytes.length - 22 + 16, true);
    view.setUint16(cdOffset + 10, 99, true);
    const zip = openZip(bytes);
    await expect(zip.read("weird.bin")).rejects.toThrow(/weird\.bin.*99/);

    const enc = writeZip([
      {
        name: "secret.bin",
        method: 0,
        crc32: crc32(raw),
        uncompressedSize: raw.byteLength,
        compressedData: raw,
      },
    ]);
    const ev = new DataView(enc.buffer);
    const ec = ev.getUint32(enc.length - 22 + 16, true);
    ev.setUint16(6, 1, true); // local flags: encrypted
    ev.setUint16(ec + 8, 1, true); // central flags: encrypted
    const ezip = openZip(enc);
    await expect(ezip.read("secret.bin")).rejects.toThrow(
      /secret\.bin.*encrypted/,
    );
  });
});

describe("OPC fixtures", () => {
  test("transitions.pptx structure and presentation text", async () => {
    const pkg = OpcPackage.open(fixtureBytes("transitions.pptx"));
    const names = pkg.partNames();
    expect(names).toContain("[Content_Types].xml");
    expect(names).toContain("_rels/.rels");
    expect(names).toContain("ppt/presentation.xml");
    const slides = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    expect(slides.length).toBe(5);
    const pres = await pkg.text("ppt/presentation.xml");
    expect(pres).toContain("<p:presentation");
    expect(pres).toContain("12192000");
    // partNames returns a defensive copy.
    names.push("bogus");
    expect(pkg.partNames()).not.toContain("bogus");
    expect(pkg.hasPart("ppt/presentation.xml")).toBe(true);
    expect(pkg.hasPart("nope.xml")).toBe(false);
  });

  for (const fixture of FIXTURES) {
    test(`${fixture}: reads every entry and round-trips through save()`, async () => {
      const bytes = fixtureBytes(fixture);
      const pkg = OpcPackage.open(bytes);

      // Every entry decodes; sizes match; non-empty parts are non-empty.
      const decoded = new Map<string, Uint8Array>();
      for (const entry of pkg.zip.entries) {
        const data = await pkg.zip.read(entry.name);
        expect(data.byteLength).toBe(entry.uncompressedSize);
        if (entry.uncompressedSize > 0) {
          expect(data.byteLength).toBeGreaterThan(0);
        }
        expect(crc32(data)).toBe(entry.crc32);
        decoded.set(entry.name, data);
      }
      expect(decoded.size).toBe(pkg.partNames().length);

      // [Content_Types].xml decodes cleanly as UTF-8.
      const ct = await pkg.text("[Content_Types].xml");
      expect(ct).toContain("<Types");
      expect(ct).toContain("application/vnd.openxmlformats");
      expect(ct).not.toContain("\ufffd");

      // Saving without edits preserves raw compressed bytes for every part.
      const saved = await pkg.save();
      const savedZip = openZip(saved);
      for (const entry of pkg.zip.entries) {
        expect(savedZip.compressedBytes(entry.name)).toEqual(
          pkg.zip.compressedBytes(entry.name),
        );
        const meta = savedZip.byName.get(entry.name);
        expect(meta?.method).toBe(entry.method);
        expect(meta?.crc32).toBe(entry.crc32);
        expect(meta?.flags).toBe(entry.flags);
        expect(meta?.externalAttr).toBe(entry.externalAttr);
      }

      // Reopen: same names in same order, same decoded bytes for every part.
      const reopened = OpcPackage.open(saved);
      expect(reopened.partNames()).toEqual(pkg.partNames());
      for (const name of pkg.partNames()) {
        const a = await reopened.bytes(name);
        const b = await pkg.bytes(name);
        expectBytesEqual(a, b);
        expectBytesEqual(a, decoded.get(name) as Uint8Array);
      }
      // saveAndReopen matches too.
      const again = await pkg.saveAndReopen();
      expect(again.partNames()).toEqual(pkg.partNames());
      expect(await again.text("[Content_Types].xml")).toBe(ct);
    });
  }

  test("stored entries are returned as subarrays; text caches", async () => {
    const bytes = fixtureBytes("transitions.pptx");
    const pkg = OpcPackage.open(bytes);
    const thumb = "docProps/thumbnail.jpeg";
    expect(pkg.zip.byName.get(thumb)?.method).toBe(0);
    const data = await pkg.zip.read(thumb);
    expect(data.buffer).toBe(bytes.buffer);
    const first = await pkg.bytes(thumb);
    const second = await pkg.bytes(thumb);
    expect(second).toBe(first); // cached reference
    const t1 = await pkg.text("_rels/.rels");
    const t2 = await pkg.text("_rels/.rels");
    expect(t2).toBe(t1);
  });
});

describe("OPC modifications", () => {
  test("setPart, add, remove, save + reopen", async () => {
    const original = OpcPackage.open(fixtureBytes("transitions.pptx"));
    const originalNames = original.partNames();

    const pkg = OpcPackage.open(fixtureBytes("transitions.pptx"));
    const newPres = '<?xml version="1.0"?><p:presentation modified="yes"/>';
    pkg.setPart("ppt/presentation.xml", newPres);
    pkg.setPart("ppt/new.xml", "<new>fresh content</new>");
    pkg.setPart("ppt/empty.xml", "");
    pkg.setPart("ppt/部分.xml", "<unicode/>");
    expect(pkg.hasPart("ppt/new.xml")).toBe(true);
    expect(pkg.partNames().slice(0, originalNames.length)).toEqual(
      originalNames,
    );
    expect(pkg.partNames().slice(originalNames.length)).toEqual([
      "ppt/new.xml",
      "ppt/empty.xml",
      "ppt/部分.xml",
    ]);
    pkg.removePart("docProps/core.xml");
    pkg.removePart("ppt/theme/theme1.xml");
    // Removing a non-existent part is a no-op.
    pkg.removePart("does/not/exist.xml");

    const saved = await pkg.save();
    const reopened = OpcPackage.open(saved);
    const expectedNames = originalNames
      .filter(
        (n) => n !== "docProps/core.xml" && n !== "ppt/theme/theme1.xml",
      )
      .concat(["ppt/new.xml", "ppt/empty.xml", "ppt/部分.xml"]);
    expect(reopened.partNames()).toEqual(expectedNames);
    expect(reopened.hasPart("docProps/core.xml")).toBe(false);
    expect(reopened.hasPart("ppt/theme/theme1.xml")).toBe(false);

    // Modified/new parts went through deflate and decode correctly.
    expect(reopened.zip.byName.get("ppt/presentation.xml")?.method).toBe(8);
    expect(reopened.zip.byName.get("ppt/new.xml")?.method).toBe(8);
    expect(reopened.zip.byName.get("ppt/部分.xml")?.method).toBe(8);
    expect(await reopened.text("ppt/presentation.xml")).toBe(newPres);
    expect(await reopened.text("ppt/new.xml")).toBe("<new>fresh content</new>");
    expect(await reopened.text("ppt/empty.xml")).toBe("");
    expect(await reopened.text("ppt/部分.xml")).toBe("<unicode/>");

    // CRC round trip: stored CRC matches computed CRC of decoded bytes.
    for (const name of ["ppt/presentation.xml", "ppt/new.xml", "ppt/部分.xml"]) {
      const data = await reopened.bytes(name);
      const entry = reopened.zip.byName.get(name);
      expect(entry?.crc32).toBe(crc32(data));
      expect(entry?.uncompressedSize).toBe(data.byteLength);
    }

    // Untouched parts are byte-identical and still reuse original compressed bytes.
    for (const name of originalNames) {
      if (
        name === "ppt/presentation.xml" ||
        name === "docProps/core.xml" ||
        name === "ppt/theme/theme1.xml"
      ) {
        continue;
      }
      expectBytesEqual(
        await reopened.bytes(name),
        await original.bytes(name),
      );
      expect(reopened.zip.compressedBytes(name)).toEqual(
        original.zip.compressedBytes(name),
      );
    }
  });

  test("setPart bytes override cache and invalidate text cache", async () => {
    const pkg = OpcPackage.open(fixtureBytes("text-test.pptx"));
    const before = await pkg.text("ppt/presentation.xml");
    expect(before.length).toBeGreaterThan(0);
    const enc = new TextEncoder();
    pkg.setPart("ppt/presentation.xml", enc.encode("<changed/>"));
    expect(await pkg.text("ppt/presentation.xml")).toBe("<changed/>");
    // Text cache reflects the change for newly added string parts too.
    pkg.setPart("ppt/added.xml", "<a/>");
    expect(await pkg.text("ppt/added.xml")).toBe("<a/>");
    pkg.setPart("ppt/added.xml", "<b/>");
    expect(await pkg.text("ppt/added.xml")).toBe("<b/>");
  });

  test("removePart then re-add appends at end and uses new content", async () => {
    const pkg = OpcPackage.open(fixtureBytes("shape-test.pptx"));
    const names = pkg.partNames();
    const first = names[0] as string;
    pkg.removePart(first);
    expect(pkg.hasPart(first)).toBe(false);
    pkg.setPart(first, "<readded/>");
    const saved = await pkg.saveAndReopen();
    expect(saved.partNames()[saved.partNames().length - 1]).toBe(first);
    expect(await saved.text(first)).toBe("<readded/>");
  });

  test("fromBlob opens a package", async () => {
    const bytes = fixtureBytes("transitions.pptx");
    const pkg = await OpcPackage.fromBlob(new Blob([bytes]));
    expect(pkg.hasPart("ppt/presentation.xml")).toBe(true);
  });
});

describe("OPC relationships", () => {
  test("relsPathFor", () => {
    expect(relsPathFor("")).toBe("_rels/.rels");
    expect(relsPathFor("ppt/slides/slide1.xml")).toBe(
      "ppt/slides/_rels/slide1.xml.rels",
    );
    expect(relsPathFor("presentation.xml")).toBe("_rels/presentation.xml.rels");
    expect(relsPathFor("[Content_Types].xml")).toBe(
      "_rels/[Content_Types].xml.rels",
    );
  });

  test("normalizePartPath", () => {
    expect(normalizePartPath("/ppt/slides/slide1.xml")).toBe(
      "ppt/slides/slide1.xml",
    );
    expect(normalizePartPath("ppt//slides/./slide1.xml")).toBe(
      "ppt/slides/slide1.xml",
    );
    expect(normalizePartPath("ppt/slides/../media/image1.png")).toBe(
      "ppt/media/image1.png",
    );
    expect(normalizePartPath("///a/b/")).toBe("a/b");
    expect(normalizePartPath("./")).toBe("");
  });

  test("root rels and presentation rels", async () => {
    const pkg = OpcPackage.open(fixtureBytes("transitions.pptx"));
    const rootRels = await pkg.rels("");
    const officeDoc = rootRels.find((r) => r.type.endsWith("/officeDocument"));
    expect(officeDoc).toBeDefined();
    expect(officeDoc?.target).toBe("ppt/presentation.xml");
    expect((await pkg.rels("")).length).toBe(rootRels.length); // cached

    const presRels = await pkg.rels("ppt/presentation.xml");
    expect(presRels.length).toBeGreaterThanOrEqual(7);
    const slides = presRels.filter((r) => r.type.endsWith("/slide"));
    expect(slides.length).toBe(5);
    const types = presRels.map((r) => r.type.split("/").pop()).sort();
    expect(types).toContain("slideMaster");
    expect(types).toContain("theme");
    expect(types).toContain("presProps");
    expect(types).toContain("viewProps");
    expect(types).toContain("tableStyles");

    const slide1Rel = slides.find((r) => r.target === "slides/slide1.xml");
    expect(slide1Rel).toBeDefined();
    const related = await pkg.relatedPart(
      "ppt/presentation.xml",
      slide1Rel?.id as string,
    );
    expect(related?.part).toBe("ppt/slides/slide1.xml");
    expect(related?.rel.id).toBe(slide1Rel?.id);
    expect(await pkg.relatedPart("ppt/presentation.xml", "rIdDoesNotExist")).toBeNull();
    // Unknown source part has no relationships.
    expect(await pkg.rels("no/such/part.xml")).toEqual([]);
  });

  test("resolveTarget rules", async () => {
    const pkg = OpcPackage.open(fixtureBytes("transitions.pptx"));
    // Relative to source part directory.
    expect(pkg.resolveTarget("ppt/presentation.xml", "slides/slide1.xml")).toBe(
      "ppt/slides/slide1.xml",
    );
    // Relative with "..".
    expect(
      pkg.resolveTarget("ppt/slides/slide1.xml", "../slideLayouts/slideLayout1.xml"),
    ).toBe("ppt/slideLayouts/slideLayout1.xml");
    expect(pkg.resolveTarget("ppt/slides/slide1.xml", "../media/image1.png")).toBe(
      "ppt/media/image1.png",
    );
    // Absolute resolves from the package root.
    expect(pkg.resolveTarget("ppt/slides/slide1.xml", "/ppt/media/a.png")).toBe(
      "ppt/media/a.png",
    );
    // Root part ("") resolves from root.
    expect(pkg.resolveTarget("", "ppt/presentation.xml")).toBe(
      "ppt/presentation.xml",
    );
    // External targets resolve to null.
    expect(
      pkg.resolveTarget(
        "ppt/slides/slide1.xml",
        "https://example.com/x",
        "External",
      ),
    ).toBeNull();
    expect(pkg.resolveTarget("ppt/slides/slide1.xml", "file:///x", "external")).toBeNull();
    // Escaping above root resolves to null.
    expect(pkg.resolveTarget("ppt/presentation.xml", "../../outside.xml")).toBeNull();
    expect(pkg.resolveTarget("", "../outside.xml")).toBeNull();
    expect(pkg.resolveTarget("presentation.xml", "../outside.xml")).toBeNull();
    // Normalization of "." and "//".
    expect(pkg.resolveTarget("ppt/presentation.xml", "./slides//slide2.xml")).toBe(
      "ppt/slides/slide2.xml",
    );
  });

  test("relationship scanner handles single quotes, entities, attribute order and comments", async () => {
    const pkg = OpcPackage.open(fixtureBytes("text-test.pptx"));
    pkg.setPart(
      "custom/_rels/doc.xml.rels",
      `<?xml version="1.0"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <!-- <Relationship Id="commented" Type="t" Target="nope.xml"/> -->
        <Relationship Target='../media/a&amp;b.png' Type='http://x/type&amp;1' Id='rId7'/>
        <Relationship Id="rId8" Type="http://x/2" Target="https://example.com/a?x=1&amp;y=2" TargetMode="External"></Relationship>
        <Relationship Id="rId9" Type="http://x/3" Target="sub/&#65;.xml"/>
        <NotARelationship Id="bad" Type="t" Target="bad.xml"/>
      </Relationships>`,
    );
    const rels = await pkg.rels("custom/doc.xml");
    expect(rels).toEqual([
      { id: "rId7", type: "http://x/type&1", target: "../media/a&b.png" },
      {
        id: "rId8",
        type: "http://x/2",
        target: "https://example.com/a?x=1&y=2",
        targetMode: "External",
      },
      { id: "rId9", type: "http://x/3", target: "sub/A.xml" },
    ]);
    const related = await pkg.relatedPart("custom/doc.xml", "rId7");
    // "custom/doc.xml" -> dir "custom" + "../media/a&b.png" = "media/a&b.png".
    expect(related?.part).toBe("media/a&b.png");
    expect(await pkg.relatedPart("custom/doc.xml", "rId8")).toBeNull();
    // Changing rels via setPart invalidates the rels cache.
    pkg.setPart(
      "custom/_rels/doc.xml.rels",
      `<Relationships><Relationship Id="rId1" Type="t" Target="x.xml"/></Relationships>`,
    );
    expect((await pkg.rels("custom/doc.xml")).length).toBe(1);
    pkg.removePart("custom/_rels/doc.xml.rels");
    expect(await pkg.rels("custom/doc.xml")).toEqual([]);
  });
});

describe("large real fixture (MAHC)", () => {
  test.skipIf(!existsSync(MAHC_PATH))(
    "opens, indexes and reads parts from MAHC Template (1).pptx",
    async () => {
      const readStart = performance.now();
      const raw = readFileSync(MAHC_PATH);
      const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      const readMs = performance.now() - readStart;
      const indexStart = performance.now();
      const pkg = OpcPackage.open(bytes);
      const indexMs = performance.now() - indexStart;
      console.log(
        `[MAHC] ${bytes.byteLength} bytes, ${pkg.partNames().length} entries: read ${readMs.toFixed(1)}ms, index ${indexMs.toFixed(2)}ms`,
      );
      expect(indexMs).toBeLessThan(500);
      expect(pkg.partNames().length).toBeGreaterThan(100);
      expect(pkg.hasPart("_rels/.rels")).toBe(true);
      expect(pkg.hasPart("ppt/presentation.xml")).toBe(true);
      const rootRels = await pkg.text("_rels/.rels");
      expect(rootRels).toContain("<Relationships");
      const pres = await pkg.text("ppt/presentation.xml");
      expect(pres).toContain("<p:presentation");
      const slides = pkg
        .partNames()
        .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
      expect(slides.length).toBeGreaterThan(0);
      // Verify CRC + size for a sample of entries across the archive.
      for (const name of [
        "_rels/.rels",
        "ppt/presentation.xml",
        slides[0] as string,
        ...pkg.partNames().slice(-5),
      ]) {
        const data = await pkg.bytes(name);
        const info = pkg.zip.byName.get(name);
        expect(info).toBeDefined();
        expect(data.byteLength).toBe(info!.uncompressedSize);
        expect(crc32(data)).toBe(info!.crc32);
      }
    },
    30000,
  );
});
