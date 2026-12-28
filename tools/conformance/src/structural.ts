/**
 * Offline OPC + XML + MCE structural validator for the conformance harness.
 * Complements DocumentFormat.OpenXml.OpenXmlValidator: catches package-layer
 * issues and namespace/MCE well-formedness without a .NET runtime, and never
 * repairs or rewrites the input.
 */

import { type XmlElement, crc32, openZip, parseXml } from "../../../packages/neoxml/src/index.ts";
import { inspectZipStructure } from "./zip-inspect.ts";

export type Severity = "error" | "warning" | "info";

export interface Finding {
  severity: Severity;
  rule: string;
  part?: string;
  message: string;
}

export interface StructuralReport {
  strict: boolean;
  transitional: boolean;
  partCount: number;
  xmlPartCount: number;
  relCount: number;
  counts: Record<Severity, number>;
  findings: Finding[];
  features: Record<string, number>;
  extensionNamespaces: string[];
  namespaceClassCounts: Record<string, number>;
}

const SEV_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
const MAX_FINDINGS = 400;
const STRICT_PREFIX = "http://purl.oclc.org/ooxml/";
const TRANSITIONAL_PREFIX = "http://schemas.openxmlformats.org/";
const MS_EXT_PREFIX = "http://schemas.microsoft.com/";
const RELS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006";

export function classifyNamespace(uri: string): string {
  if (uri === XML_NS) return "xml";
  if (uri === MC_NS) return "mce";
  if (
    uri === RELS_NS ||
    uri === CONTENT_TYPES_NS ||
    uri.startsWith("http://schemas.openxmlformats.org/package/2006/")
  )
    return "package";
  if (uri.startsWith(STRICT_PREFIX)) return "strict";
  if (uri.startsWith(TRANSITIONAL_PREFIX)) return "transitional";
  if (uri.startsWith(MS_EXT_PREFIX)) return "microsoft-extension";
  if (uri.startsWith("http://www.w3.org/")) return "w3c";
  if (uri === "") return "none";
  return "other";
}

export function classifyRelType(type: string): string {
  if (type.startsWith(STRICT_PREFIX + "officeDocument/relationships/")) return "strict";
  if (type.startsWith(TRANSITIONAL_PREFIX + "officeDocument/2006/relationships/"))
    return "transitional";
  if (type.startsWith(TRANSITIONAL_PREFIX + "package/2006/relationships/")) return "package";
  if (type.startsWith(MS_EXT_PREFIX)) return "microsoft-extension";
  if (type.startsWith(STRICT_PREFIX) || type.startsWith(TRANSITIONAL_PREFIX)) return "other-ooxml";
  return "other";
}

function percentDecodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

interface ParsedRelationship {
  id?: string;
  type?: string;
  target?: string;
  targetMode?: string;
}

function resolveOpcTarget(sourcePart: string, target: string): string | { escape: true } | null {
  if (target === "") return null;
  let t = target;
  // Strip fragment/query? OPC internal targets may include a fragment for
  // same-part references; part resolution ignores it.
  const hash = t.indexOf("#");
  if (hash >= 0) t = t.slice(0, hash);
  if (t === "") return null;
  let combined: string;
  if (t.startsWith("/")) {
    combined = t;
  } else {
    const slash = sourcePart.lastIndexOf("/");
    const dir = slash < 0 ? "" : sourcePart.slice(0, slash);
    combined = dir === "" ? t : `${dir}/${t}`;
  }
  const stack: string[] = [];
  for (const rawSegment of combined.split("/")) {
    const segment = percentDecodeSafe(rawSegment);
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return { escape: true };
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.length === 0 ? null : stack.join("/");
}

function sourcePartForRels(relsPath: string): string | null | undefined {
  // Returns "" for package root, null for malformed, undefined if not a rels path.
  if (relsPath === "_rels/.rels") return "";
  const match = /^(.*?)_rels\/([^/]+)\.rels$/.exec(relsPath);
  if (!match) return undefined;
  const dir = match[1] ?? "";
  const base = match[2] ?? "";
  if (base === "") return null;
  return `${dir}${base}`;
}

function prefixOfName(name: string): string {
  const colon = name.indexOf(":");
  return colon < 0 ? "" : name.slice(0, colon);
}

function resolvedRootNamespace(root: XmlElement): string | undefined {
  const prefix = prefixOfName(root.name);
  if (prefix === "") return root.attrs["xmlns"];
  return root.attrs[`xmlns:${prefix}`];
}

export async function validatePackageStructure(bytes: Uint8Array): Promise<StructuralReport> {
  const findings: Finding[] = [];
  const parts = new Set<string>();
  let capped = 0;
  const add = (
    severity: Severity,
    rule: string,
    part: string | undefined,
    message: string,
  ): void => {
    if (findings.length >= MAX_FINDINGS) {
      capped++;
      return;
    }
    const finding: Finding = { severity, rule, message };
    if (part !== undefined) finding.part = part;
    findings.push(finding);
  };

  const features: Record<string, number> = {};
  const extNamespaces = new Set<string>();
  const namespaceClassCounts: Record<string, number> = {};
  const relTypeCounts: Record<string, number> = {};
  let strict = false;
  let transitional = false;
  let xmlPartCount = 0;
  let relCount = 0;

  for (const key of [
    "alternateContent",
    "custGeom",
    "prstGeom",
    "effectLst",
    "blipFillTile",
    "blipFillFillRect",
    "pattFill",
    "oleObj",
    "embeddedFont",
    "transition",
    "timing",
    "hiddenSlides",
    "notesSlides",
    "comments",
    "handoutMasters",
    "zoom",
    "customShows",
    "sections",
    "charts",
    "diagrams",
    "tables",
    "p14Namespaces",
    "p15Namespaces",
    "p159Namespaces",
    "mcIgnorableParts",
  ]) {
    features[key] = 0;
  }

  // --- OLE compound file / encrypted container detection -------------------
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  ) {
    add(
      "error",
      "opc/not-a-zip-package",
      undefined,
      "input is an OLE Compound File (encrypted OOXML container or legacy binary file), not an OPC ZIP package",
    );
  }

  const isOle =
    bytes.byteLength >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1;
  const zip = inspectZipStructure(bytes);
  if (!zip.parsed) {
    if (!isOle) {
      add("error", "opc/zip-unreadable", undefined, zip.fatal ?? "unreadable ZIP");
    }
    return finish();
  }
  if (zip.trailingBytesAfterEocd > 0) {
    add(
      "warning",
      "opc/zip-trailing-bytes",
      undefined,
      `${zip.trailingBytesAfterEocd} byte(s) follow the ZIP end-of-central-directory record`,
    );
  }
  if (zip.multiDisk) {
    add(
      "error",
      "opc/zip-multidisk",
      undefined,
      "multi-disk ZIP archives are not valid OPC packages",
    );
  }
  if (zip.zip64) features.zip64 = 1;
  if (zip.eocdCommentLength > 0) features.zipComment = 1;

  for (const dup of zip.duplicateNames) {
    add("error", "opc/zip-duplicate-entry", dup, `duplicate ZIP entry name "${dup}"`);
  }
  for (const mismatch of zip.localNameMismatches) {
    add("error", "opc/zip-local-header-mismatch", undefined, mismatch);
  }

  // ODF packages (e.g. .ods) are ZIP archives but not OPC packages; report
  // them as out-of-scope instead of flagging every OPC rule.
  if (
    !zip.entries.some((e) => e.name === "[Content_Types].xml") &&
    zip.entries.some((e) => e.name === "mimetype")
  ) {
    add(
      "info",
      "format/odf-not-opc",
      "mimetype",
      "OpenDocument package (ODF), not an OPC/OOXML package; OPC checks skipped",
    );
    for (const entry of zip.entries) if (!entry.isDirectory) parts.add(entry.name);
    features.nonOoxmlFormat = 1;
    return finish();
  }

  const seenLower = new Map<string, string>();
  for (const entry of zip.entries) {
    const name = entry.name;
    if (entry.isDirectory) {
      add(
        "warning",
        "opc/zip-directory-entry",
        name,
        "ZIP directory entry; OPC packages should contain only parts",
      );
      continue;
    }
    parts.add(name);
    if (name.startsWith("/")) {
      add(
        "error",
        "opc/part-name-leading-slash",
        name,
        "part name must be relative (no leading '/')",
      );
    }
    if (name.includes("\\")) {
      add("error", "opc/part-name-backslash", name, "part name contains a backslash");
    }
    if (name.includes("//") || name.split("/").some((s) => s === "." || s === "..")) {
      add("error", "opc/part-name-unormalized", name, "part name contains empty or dot segments");
    }
    const ascii = /^[\x21-\x7e]+$/.test(name);
    const specialContentTypes = name === "[Content_Types].xml";
    if (!specialContentTypes && (!ascii || /[%?#\[\]@!$&'()*+,;=]/.test(name))) {
      add(
        ascii ? "warning" : "error",
        ascii ? "opc/part-name-uri-chars" : "opc/part-name-non-ascii",
        name,
        ascii
          ? "part name contains characters that require percent-encoding in OPC part names"
          : "part name contains non-ASCII or control characters",
      );
    }
    const lower = name.toLowerCase();
    const previous = seenLower.get(lower);
    if (previous !== undefined && previous !== name) {
      add(
        "warning",
        "opc/part-name-case-collision",
        name,
        `part name differs only by case from "${previous}"`,
      );
    } else {
      seenLower.set(lower, name);
    }
    if (entry.encrypted) {
      add(
        "error",
        "opc/zip-entry-encrypted",
        name,
        "ZIP entry is encrypted; OPC packages must not use ZIP encryption",
      );
    }
    if (entry.method !== 0 && entry.method !== 8) {
      add(
        "error",
        "opc/zip-compression-method",
        name,
        `unsupported ZIP compression method ${entry.method} (OPC allows store/deflate)`,
      );
    }
    if (entry.dataDescriptor) {
      add(
        "info",
        "opc/zip-data-descriptor",
        name,
        "entry uses a data descriptor (general purpose bit 3)",
      );
    }
    if (!entry.utf8Flag && /[^\x00-\x7f]/.test(name)) {
      add(
        "warning",
        "opc/zip-name-utf8-flag",
        name,
        "non-ASCII ZIP name without the UTF-8 general purpose flag",
      );
    }
  }

  let archive: ReturnType<typeof openZip> | undefined;
  try {
    archive = openZip(bytes);
  } catch (err) {
    add(
      "error",
      "neoxml/zip-open",
      undefined,
      `neoxml openZip rejected the archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const partBytes = new Map<string, Uint8Array>();
  const partText = new Map<string, string>();
  const parsedXml = new Map<string, XmlElement>();
  const decodeUtf16Le = new TextDecoder("utf-16le");
  const decodeUtf16Be = new TextDecoder("utf-16be");
  const decodeUtf8 = new TextDecoder("utf-8");

  const decodeText = (data: Uint8Array): string => {
    if (data.length >= 2) {
      if (data[0] === 0xff && data[1] === 0xfe) return decodeUtf16Le.decode(data.subarray(2));
      if (data[0] === 0xfe && data[1] === 0xff) return decodeUtf16Be.decode(data.subarray(2));
    }
    return decodeUtf8.decode(data);
  };

  if (archive) {
    const entryByName = new Map(zip.entries.map((e) => [e.name, e]));
    for (const name of parts) {
      const entry = entryByName.get(name);
      if (!entry) continue;
      if (entry.encrypted || (entry.method !== 0 && entry.method !== 8)) continue;
      try {
        const data = await archive.read(name);
        partBytes.set(name, data);
        if (data.byteLength !== entry.uncompressedSize) {
          add(
            "error",
            "opc/zip-size-mismatch",
            name,
            `decompressed size ${data.byteLength} != central directory ${entry.uncompressedSize}`,
          );
        } else if (crc32(data) !== entry.crc32 >>> 0) {
          add("error", "opc/zip-crc-mismatch", name, "CRC-32 mismatch after decompression");
        }
      } catch (err) {
        add(
          "error",
          "opc/zip-decompress-failed",
          name,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  // --- Content types --------------------------------------------------------
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  const contentTypesPart = "[Content_Types].xml";
  if (!parts.has(contentTypesPart)) {
    add("error", "opc/content-types-missing", undefined, `${contentTypesPart} is missing`);
  } else if (partBytes.has(contentTypesPart)) {
    const text = decodeText(partBytes.get(contentTypesPart)!);
    partText.set(contentTypesPart, text);
    try {
      const root = parseXml(text);
      parsedXml.set(contentTypesPart, root);
      xmlPartCount++;
      if (root.local !== "Types") {
        add(
          "error",
          "opc/content-types-root",
          contentTypesPart,
          `root element is <${root.name}>, expected Types`,
        );
      }
      const rootNs = resolvedRootNamespace(root);
      if (rootNs !== CONTENT_TYPES_NS) {
        add(
          "error",
          "opc/content-types-namespace",
          contentTypesPart,
          `root namespace is "${rootNs ?? "(none)"}", expected "${CONTENT_TYPES_NS}"`,
        );
      }
      for (const child of root.children) {
        if (child.kind !== "element") continue;
        if (child.local === "Default") {
          const ext = child.attrs["Extension"]?.toLowerCase();
          const ct = child.attrs["ContentType"];
          if (!ext || !ct) {
            add(
              "error",
              "opc/content-types-default-attrs",
              contentTypesPart,
              "Default requires Extension and ContentType",
            );
            continue;
          }
          if (ext.startsWith(".")) {
            add(
              "warning",
              "opc/content-types-default-ext",
              contentTypesPart,
              `Default Extension "${ext}" should not include a leading dot`,
            );
          }
          if (defaults.has(ext)) {
            add(
              "error",
              "opc/content-types-duplicate-default",
              contentTypesPart,
              `duplicate Default for extension "${ext}"`,
            );
          }
          defaults.set(ext, ct);
        } else if (child.local === "Override") {
          const partName = child.attrs["PartName"];
          const ct = child.attrs["ContentType"];
          if (!partName || !ct) {
            add(
              "error",
              "opc/content-types-override-attrs",
              contentTypesPart,
              "Override requires PartName and ContentType",
            );
            continue;
          }
          if (!partName.startsWith("/")) {
            add(
              "error",
              "opc/content-types-override-partname",
              contentTypesPart,
              `Override PartName "${partName}" must start with "/"`,
            );
          }
          const key = partName.replace(/^\/+/, "").toLowerCase();
          if (overrides.has(key)) {
            add(
              "error",
              "opc/content-types-duplicate-override",
              contentTypesPart,
              `duplicate Override for "${partName}"`,
            );
          }
          overrides.set(key, ct);
          if (!parts.has(partName.replace(/^\/+/, ""))) {
            add(
              "error",
              "opc/content-types-dangling-override",
              contentTypesPart,
              `Override targets missing part "${partName}"`,
            );
          }
        } else {
          add(
            "warning",
            "opc/content-types-unknown",
            contentTypesPart,
            `unexpected child <${child.name}>`,
          );
        }
      }
    } catch (err) {
      add(
        "error",
        "opc/content-types-xml",
        contentTypesPart,
        `not well-formed XML: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const contentTypeFor = (part: string): string | undefined => {
    const override = overrides.get(part.toLowerCase());
    if (override) return override;
    const slash = part.lastIndexOf("/");
    const base = slash < 0 ? part : part.slice(slash + 1);
    const dot = base.lastIndexOf(".");
    if (dot < 0) return undefined;
    return defaults.get(base.slice(dot + 1).toLowerCase());
  };

  if (parts.has(contentTypesPart)) {
    for (const part of parts) {
      if (part === contentTypesPart) continue;
      if (!contentTypeFor(part)) {
        add(
          "error",
          "opc/content-types-missing-part",
          part,
          "part has no content type (no Override and no matching Default Extension)",
        );
      }
    }
  }

  // --- XML parsing + namespaces + MCE --------------------------------------
  const xmlParts: string[] = [];
  for (const part of parts) {
    const data = partBytes.get(part);
    if (!data) continue;
    if (!/\.(xml|rels)$/i.test(part)) continue;
    const text = decodeText(data);
    if (text.includes("<!DOCTYPE")) {
      add("warning", "xml/doctype", part, "XML part contains a DOCTYPE declaration");
    }
    let root: XmlElement;
    try {
      root = parseXml(text);
    } catch (err) {
      add("error", "xml/well-formedness", part, err instanceof Error ? err.message : String(err));
      continue;
    }
    partText.set(part, text);
    parsedXml.set(part, root);
    if (part !== contentTypesPart) {
      xmlParts.push(part);
      xmlPartCount++;
    }
  }

  interface RelPart {
    path: string;
    root: XmlElement;
  }
  const relParts: RelPart[] = [];
  const P14_NS = "http://schemas.microsoft.com/office/powerpoint/2010/main";
  const P15_NS = "http://schemas.microsoft.com/office/powerpoint/2012/main";
  const P159_NS = "http://schemas.microsoft.com/office/powerpoint/2015/09/main";

  const visit = (
    part: string,
    el: XmlElement,
    parentScope: Map<string, string>,
    ancestors: XmlElement[],
    flags: { partStrict: boolean; partTransitional: boolean },
  ): void => {
    const scope = new Map(parentScope);
    const attrs = el.attrs;
    for (const key of Object.keys(attrs)) {
      if (key === "xmlns") {
        scope.set("", attrs[key]!);
      } else if (key.startsWith("xmlns:")) {
        scope.set(key.slice(6), attrs[key]!);
      }
    }
    const elPrefix = prefixOfName(el.name);
    if (elPrefix === "xmlns") {
      add("error", "xml/invalid-prefix", part, `element <${el.name}> uses reserved prefix "xmlns"`);
    } else if (elPrefix !== "" && elPrefix !== "xml" && !scope.has(elPrefix)) {
      add(
        "error",
        "xml/undeclared-prefix",
        part,
        `element <${el.name}> uses undeclared prefix "${elPrefix}"`,
      );
    }
    const elNs = scope.get(elPrefix) ?? "";
    if (elNs) {
      const cls = classifyNamespace(elNs);
      namespaceClassCounts[cls] = (namespaceClassCounts[cls] ?? 0) + 1;
      if (cls === "strict") {
        flags.partStrict = true;
        strict = true;
      } else if (cls === "transitional") {
        flags.partTransitional = true;
        transitional = true;
      } else if (cls === "microsoft-extension") {
        extNamespaces.add(elNs);
      }
    }
    for (const key of Object.keys(attrs)) {
      if (key === "xmlns" || key.startsWith("xmlns:")) continue;
      const ap = prefixOfName(key);
      if (ap === "" || ap === "xml" || ap === "xmlns") continue;
      if (!scope.has(ap)) {
        add(
          "error",
          "xml/undeclared-attr-prefix",
          part,
          `attribute "${key}" on <${el.name}> uses undeclared prefix "${ap}"`,
        );
        continue;
      }
      const uri = scope.get(ap)!;
      const cls = classifyNamespace(uri);
      if (cls === "strict") {
        flags.partStrict = true;
        strict = true;
      } else if (cls === "transitional") {
        flags.partTransitional = true;
        transitional = true;
      } else if (cls === "microsoft-extension") {
        extNamespaces.add(uri);
      }
    }

    // MCE attributes
    const ignorable = attrs["mc:Ignorable"];
    if (ignorable !== undefined) {
      features.mcIgnorableParts = (features.mcIgnorableParts ?? 0) + 1;
      for (const prefix of ignorable.trim().split(/\s+/).filter(Boolean)) {
        if (prefix === "xml" || prefix === "xmlns") {
          add(
            "error",
            "mce/ignorable-reserved-prefix",
            part,
            `mc:Ignorable lists reserved prefix "${prefix}"`,
          );
        } else if (!scope.has(prefix)) {
          add(
            "error",
            "mce/ignorable-undeclared-prefix",
            part,
            `mc:Ignorable lists undeclared prefix "${prefix}"`,
          );
        }
      }
    }
    const mustUnderstand = attrs["mc:MustUnderstand"];
    if (mustUnderstand !== undefined) {
      for (const prefix of mustUnderstand.trim().split(/\s+/).filter(Boolean)) {
        if (!scope.has(prefix)) {
          add(
            "error",
            "mce/mustunderstand-undeclared-prefix",
            part,
            `mc:MustUnderstand lists undeclared prefix "${prefix}"`,
          );
        }
      }
    }
    const processContent = attrs["mc:ProcessContent"];
    if (processContent !== undefined) {
      for (const token of processContent.trim().split(/\s+/).filter(Boolean)) {
        const p = token.includes(":") ? token.slice(0, token.indexOf(":")) : "";
        if (p !== "" && !scope.has(p)) {
          add(
            "error",
            "mce/processcontent-undeclared-prefix",
            part,
            `mc:ProcessContent references undeclared prefix "${p}"`,
          );
        }
      }
    }

    // MCE elements
    if (elNs === MC_NS && el.local === "AlternateContent") {
      features.alternateContent = (features.alternateContent ?? 0) + 1;
      const children = el.children.filter((c): c is XmlElement => c.kind === "element");
      const choices = children.filter((c) => c.local === "Choice");
      const fallbacks = children.filter((c) => c.local === "Fallback");
      if (choices.length === 0) {
        add(
          "error",
          "mce/alternatecontent-no-choice",
          part,
          "mc:AlternateContent has no mc:Choice",
        );
      }
      if (fallbacks.length > 1) {
        add(
          "error",
          "mce/alternatecontent-multiple-fallback",
          part,
          "mc:AlternateContent has more than one mc:Fallback",
        );
      }
      for (const c of children) {
        if (c.local !== "Choice" && c.local !== "Fallback") {
          add(
            "warning",
            "mce/alternatecontent-child",
            part,
            `unexpected child <${c.name}> in mc:AlternateContent`,
          );
        }
      }
      for (const choice of choices) {
        const requires = choice.attrs["Requires"];
        if (!requires || requires.trim() === "") {
          add(
            "error",
            "mce/choice-missing-requires",
            part,
            "mc:Choice is missing the Requires attribute",
          );
        } else {
          const localScope = new Map(scope);
          for (const key of Object.keys(choice.attrs)) {
            if (key === "xmlns") localScope.set("", choice.attrs[key]!);
            else if (key.startsWith("xmlns:")) localScope.set(key.slice(6), choice.attrs[key]!);
          }
          for (const prefix of requires.trim().split(/\s+/).filter(Boolean)) {
            if (!localScope.has(prefix)) {
              add(
                "error",
                "mce/choice-undeclared-requires",
                part,
                `mc:Choice Requires lists undeclared prefix "${prefix}"`,
              );
            }
          }
        }
      }
    }

    // Feature census
    const local = el.local;
    if (local === "custGeom") features.custGeom = (features.custGeom ?? 0) + 1;
    if (local === "prstGeom") features.prstGeom = (features.prstGeom ?? 0) + 1;
    if (local === "effectLst") features.effectLst = (features.effectLst ?? 0) + 1;
    if (local === "pattFill") features.pattFill = (features.pattFill ?? 0) + 1;
    if (local === "oleObj") features.oleObj = (features.oleObj ?? 0) + 1;
    if (local === "embeddedFont") features.embeddedFont = (features.embeddedFont ?? 0) + 1;
    if (local === "blipFill") {
      for (const c of el.children) {
        if (c.kind !== "element") continue;
        if (c.local === "tile") features.blipFillTile = (features.blipFillTile ?? 0) + 1;
        if (c.local === "stretch") {
          const fr = c.children.find(
            (g): g is XmlElement => g.kind === "element" && g.local === "fillRect",
          );
          if (fr) features.blipFillFillRect = (features.blipFillFillRect ?? 0) + 1;
        }
      }
    }
    if (local === "transition") {
      const parentLocal = ancestors[ancestors.length - 1]?.local ?? "";
      if (parentLocal === "sld" || parentLocal === "Choice" || parentLocal === "Fallback") {
        if (!el.name.startsWith("mc:")) features.transition = (features.transition ?? 0) + 1;
      }
    }
    if (local === "timing") features.timing = (features.timing ?? 0) + 1;
    if (
      local === "chart" &&
      (elNs.endsWith("/drawingml/2006/chart") ||
        elNs === "http://purl.oclc.org/ooxml/drawingml/chart")
    ) {
      features.charts = (features.charts ?? 0) + 1;
    }
    if (local === "relIds") features.diagrams = (features.diagrams ?? 0) + 1;
    if (local === "tbl") features.tables = (features.tables ?? 0) + 1;
    if (local === "zoom" && elNs === P14_NS) features.zoom = (features.zoom ?? 0) + 1;
    if (local === "sectionLst") features.sections = (features.sections ?? 0) + 1;
    if (local === "custShow") features.customShows = (features.customShows ?? 0) + 1;

    if (part.startsWith("ppt/slides/slide") && /\.xml$/i.test(part) && ancestors.length === 0) {
      const show = attrs["show"];
      if (show === "0" || show === "false") {
        features.hiddenSlides = (features.hiddenSlides ?? 0) + 1;
      }
    }
    if (part.startsWith("ppt/notesSlides/") && rootOf(part) === el)
      features.notesSlides = (features.notesSlides ?? 0) + 1;
    if (part.startsWith("ppt/comments/") && rootOf(part) === el)
      features.comments = (features.comments ?? 0) + 1;
    if (part.startsWith("ppt/handoutMasters/") && rootOf(part) === el)
      features.handoutMasters = (features.handoutMasters ?? 0) + 1;

    let sawP14 = false;
    let sawP15 = false;
    let sawP159 = false;
    for (const uri of scope.values()) {
      if (uri === P14_NS) sawP14 = true;
      else if (uri === P15_NS) sawP15 = true;
      else if (uri === P159_NS) sawP159 = true;
    }
    if (sawP14) features.p14Namespaces = (features.p14Namespaces ?? 0) + 1;
    if (sawP15) features.p15Namespaces = (features.p15Namespaces ?? 0) + 1;
    if (sawP159) features.p159Namespaces = (features.p159Namespaces ?? 0) + 1;

    for (const child of el.children) {
      if (child.kind !== "element") continue;
      ancestors.push(el);
      visit(part, child, scope, ancestors, flags);
      ancestors.pop();
    }
  };

  const rootOf = (part: string): XmlElement | undefined => parsedXml.get(part);

  for (const part of xmlParts) {
    const root = parsedXml.get(part)!;
    const flags = { partStrict: false, partTransitional: false };
    visit(part, root, new Map(), [], flags);
    if (flags.partStrict && flags.partTransitional) {
      add(
        "warning",
        "conformance/mixed-strict-transitional",
        part,
        "part mixes Strict and Transitional OOXML namespaces",
      );
    }
    if (/\.rels$/i.test(part)) relParts.push({ path: part, root });
  }

  // --- Relationships --------------------------------------------------------
  const packageRelsPath = "_rels/.rels";
  if (!parts.has(packageRelsPath)) {
    add("error", "opc/package-rels-missing", packageRelsPath, "_rels/.rels is missing");
  }
  let hasOfficeDocumentRel = false;

  for (const { path, root } of relParts) {
    if (root.local !== "Relationships") {
      add("error", "opc/rels-root", path, `root element is <${root.name}>, expected Relationships`);
    }
    if (resolvedRootNamespace(root) !== RELS_NS) {
      add(
        "error",
        "opc/rels-namespace",
        path,
        `root namespace is "${resolvedRootNamespace(root) ?? "(none)"}", expected "${RELS_NS}"`,
      );
    }
    const source = sourcePartForRels(path);
    if (source === null) {
      add("error", "opc/rels-path", path, "relationship part path is malformed");
    } else if (typeof source === "string" && source !== "") {
      if (!parts.has(source)) {
        add(
          "error",
          "opc/rels-source-missing",
          path,
          `relationship source part "${source}" does not exist`,
        );
      }
    } else if (source === undefined) {
      add("error", "opc/rels-path", path, "relationship part is not under a _rels directory");
    }
    const ids = new Set<string>();
    for (const child of root.children) {
      if (child.kind !== "element") continue;
      if (child.local !== "Relationship") {
        add("warning", "opc/rels-child", path, `unexpected child <${child.name}> in Relationships`);
        continue;
      }
      const rel: ParsedRelationship = {
        id: child.attrs["Id"],
        type: child.attrs["Type"],
        target: child.attrs["Target"],
        targetMode: child.attrs["TargetMode"],
      };
      relCount++;
      if (!rel.id) {
        add("error", "opc/rels-id-missing", path, "Relationship is missing Id");
      } else if (ids.has(rel.id)) {
        add("error", "opc/rels-id-duplicate", path, `duplicate relationship Id "${rel.id}"`);
      } else {
        ids.add(rel.id);
      }
      if (!rel.type) {
        add(
          "error",
          "opc/rels-type-missing",
          path,
          `relationship "${rel.id ?? "?"}" is missing Type`,
        );
      } else {
        const cls = classifyRelType(rel.type);
        relTypeCounts[cls] = (relTypeCounts[cls] ?? 0) + 1;
        if (cls === "strict") strict = true;
        if (cls === "transitional") transitional = true;
        if (
          (cls === "strict" || cls === "transitional") &&
          source === "" &&
          rel.type.endsWith("/officeDocument")
        ) {
          hasOfficeDocumentRel = true;
        }
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rel.type)) {
          add(
            "error",
            "opc/rels-type-uri",
            path,
            `relationship Type "${rel.type}" is not an absolute URI`,
          );
        }
      }
      if (!rel.target) {
        add(
          "error",
          "opc/rels-target-missing",
          path,
          `relationship "${rel.id ?? "?"}" is missing Target`,
        );
        continue;
      }
      const mode = rel.targetMode;
      if (mode !== undefined && mode !== "Internal" && mode !== "External") {
        add(
          "error",
          "opc/rels-target-mode",
          path,
          `relationship "${rel.id ?? "?"}" has invalid TargetMode "${mode}"`,
        );
      }
      if (mode === "External") {
        if (
          !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rel.target) &&
          !rel.target.startsWith("#") &&
          !rel.target.startsWith("//")
        ) {
          add(
            "info",
            "opc/rels-external-target-uri",
            path,
            `external relationship "${rel.id ?? "?"}" target "${rel.target}" is a relative reference`,
          );
        }
        continue;
      }
      const resolved = resolveOpcTarget(typeof source === "string" ? source : "", rel.target);
      if (resolved === null) {
        add(
          "error",
          "opc/rels-target-empty",
          path,
          `relationship "${rel.id ?? "?"}" has an empty target after resolution`,
        );
      } else if (typeof resolved === "object") {
        add(
          "error",
          "opc/rels-target-escape",
          path,
          `relationship "${rel.id ?? "?"}" target "${rel.target}" escapes the package root`,
        );
      } else if (!parts.has(resolved)) {
        add(
          "error",
          "opc/rels-target-missing",
          path,
          `relationship "${rel.id ?? "?"}" (Target="${rel.target}", Type="${rel.type ?? "?"}") resolves to missing part "${resolved}"`,
        );
      } else if (resolved.endsWith(".rels")) {
        add(
          "error",
          "opc/rels-targets-rels",
          path,
          `relationship "${rel.id ?? "?"}" targets a .rels part`,
        );
      }
    }
  }
  if (!hasOfficeDocumentRel && parts.has(packageRelsPath) && parsedXml.has(packageRelsPath)) {
    add(
      "warning",
      "opc/office-document-rel-missing",
      packageRelsPath,
      "package relationships have no officeDocument relationship",
    );
  }

  const strictRelTotal = relTypeCounts["strict"] ?? 0;
  const transitionalRelTotal = relTypeCounts["transitional"] ?? 0;
  if (strict && transitionalRelTotal > 0) {
    add(
      "warning",
      "conformance/strict-package-transitional-rel-types",
      undefined,
      `Strict package uses ${transitionalRelTotal} Transitional relationship type(s)`,
    );
  }
  if (!strict && transitional && strictRelTotal > 0) {
    add(
      "warning",
      "conformance/transitional-package-strict-rel-types",
      undefined,
      `Transitional package uses ${strictRelTotal} Strict relationship type(s)`,
    );
  }
  features.relationshipsStrict = strictRelTotal;
  features.relationshipsTransitional = transitionalRelTotal;

  // Package-level features that depend on part names / content types.
  if (parts.has("ppt/vbaProject.bin")) features.vbaProject = 1;
  if ([...parts].some((p) => p.startsWith("_xmlsignatures/"))) features.digitalSignatures = 1;
  if ([...parts].some((p) => p.startsWith("ppt/fonts/"))) features.embeddedFontParts = 1;
  if ([...parts].some((p) => p.startsWith("ppt/media/") && /\.(wmf|emf)$/i.test(p)))
    features.wmfEmfParts = 1;
  if ([...parts].some((p) => p.startsWith("ppt/embeddings/"))) features.embeddingParts = 1;
  if ([...parts].some((p) => /^docProps\/thumbnail/.test(p))) features.thumbnail = 1;
  if ([...parts].some((p) => p.startsWith("ppt/charts/"))) features.chartParts = 1;
  if ([...parts].some((p) => p.startsWith("ppt/diagrams/"))) features.diagramParts = 1;
  if ([...parts].some((p) => p.startsWith("ppt/notesSlides/"))) features.notesSlideParts = 1;
  if ([...parts].some((p) => p.startsWith("ppt/comments/"))) features.commentParts = 1;

  return finish();

  function finish(): StructuralReport {
    if (capped > 0) {
      add("info", "report/findings-capped", undefined, `${capped} further finding(s) omitted`);
    }
    findings.sort((a, b) => {
      const d = SEV_ORDER[a.severity] - SEV_ORDER[b.severity];
      return d !== 0 ? d : a.rule.localeCompare(b.rule);
    });
    const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
    for (const f of findings) counts[f.severity]++;
    return {
      strict,
      transitional,
      partCount: parts.size,
      xmlPartCount,
      relCount,
      counts,
      findings,
      features,
      extensionNamespaces: [...extNamespaces].sort(),
      namespaceClassCounts,
    };
  }
}
