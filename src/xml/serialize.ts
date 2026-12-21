/**
 * XML serializer for the trees produced by `parseXml`.
 *
 * Design notes:
 * - No regexes on the hot path: escaping scans character codes and returns the
 *   original string unchanged when nothing needs escaping (the common case for
 *   OOXML attribute values and text runs).
 * - Output is a single line (no pretty printing); `parseXml(serializeXml(x))`
 *   is structurally equal to `x` for any tree produced by `parseXml`.
 * - Namespace declarations (`xmlns` / `xmlns:*`) are ordinary attributes and
 *   are preserved verbatim with their original prefix names and order.
 * - Attributes are emitted in `Object.entries(attrs)` insertion order.
 */

import type { XmlElement } from "./parse.ts";

export interface SerializeXmlOptions {
  /** Prepend `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`. Default: true. */
  declaration?: boolean;
}

const XML_DECLARATION =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/**
 * Escapes an attribute value for a double-quoted attribute. `\r`, `\n` and
 * `\t` are emitted as numeric character references so that compliant XML
 * parsers (which normalize literal whitespace in attribute values) restore
 * the exact value; `parseXml` decodes them back.
 */
function escapeAttrValue(value: string): string {
  let out: string | undefined;
  let last = 0;
  for (let i = 0; i < value.length; i++) {
    let replacement: string;
    switch (value.charCodeAt(i)) {
      case 0x26: // &
        replacement = "&amp;";
        break;
      case 0x3c: // <
        replacement = "&lt;";
        break;
      case 0x3e: // >
        replacement = "&gt;";
        break;
      case 0x22: // "
        replacement = "&quot;";
        break;
      case 0x0d: // \r
        replacement = "&#13;";
        break;
      case 0x0a: // \n
        replacement = "&#10;";
        break;
      case 0x09: // \t
        replacement = "&#9;";
        break;
      default:
        continue;
    }
    if (out === undefined) out = "";
    out += value.slice(last, i) + replacement;
    last = i + 1;
  }
  return out === undefined ? value : out + value.slice(last);
}

/** Escapes character data: `&`, `<`, `>` (and `\r` to keep it past parsing). */
function escapeText(value: string): string {
  let out: string | undefined;
  let last = 0;
  for (let i = 0; i < value.length; i++) {
    let replacement: string;
    switch (value.charCodeAt(i)) {
      case 0x26: // &
        replacement = "&amp;";
        break;
      case 0x3c: // <
        replacement = "&lt;";
        break;
      case 0x3e: // >
        replacement = "&gt;";
        break;
      case 0x0d: // \r
        replacement = "&#13;";
        break;
      default:
        continue;
    }
    if (out === undefined) out = "";
    out += value.slice(last, i) + replacement;
    last = i + 1;
  }
  return out === undefined ? value : out + value.slice(last);
}

function writeElement(el: XmlElement, out: string[]): void {
  out.push("<", el.name);
  const attrs = el.attrs;
  for (const key in attrs) {
    if (!Object.hasOwn(attrs, key)) continue;
    const value = attrs[key];
    if (value === undefined) continue;
    out.push(" ", key, '="', escapeAttrValue(value), '"');
  }
  const children = el.children;
  if (children.length === 0) {
    out.push("/>");
    return;
  }
  out.push(">");
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child === undefined) continue;
    if (child.kind === "text") {
      out.push(escapeText(child.text));
    } else {
      writeElement(child, out);
    }
  }
  out.push("</", el.name, ">");
}

/**
 * Serializes an `XmlElement` tree (as produced by `parseXml`) back to XML.
 * Prefixed names, attribute order and namespace attributes are preserved.
 */
export function serializeXml(
  root: XmlElement,
  options?: SerializeXmlOptions,
): string {
  const parts: string[] = [];
  if (options?.declaration ?? true) parts.push(XML_DECLARATION);
  writeElement(root, parts);
  return parts.join("");
}
