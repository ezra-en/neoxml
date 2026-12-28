/**
 * Zero-dependency, single-pass, index-scanning XML parser tuned for OOXML parts.
 *
 * Design notes:
 * - The source is scanned once, left to right, using `indexOf` / `charCodeAt`.
 *   There are no regexes on the hot path and no Node.js built-ins, so the module
 *   runs unchanged in browsers and Bun.
 * - Only elements, attributes and text allocate objects. Whitespace-only text
 *   between elements (indentation, newlines) is dropped without ever slicing it.
 * - Whitespace inside leaf text content is preserved: `<a:t>   </a:t>` keeps
 *   its text node. Whitespace is dropped only when the next token is an element
 *   start tag, or when the parent already has children and the next token is not
 *   character data.
 * - Adjacent text runs (text + CDATA + text, or text around a comment/PI) are
 *   merged into a single XmlText node.
 * - Duplicate attribute names are allowed: the last declaration wins.
 */

export interface XmlElement {
  kind: "element";
  /** Qualified name exactly as written, e.g. "p:sld". */
  name: string;
  /** Local part after the namespace prefix, e.g. "sld". */
  local: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

export interface XmlText {
  kind: "text";
  text: string;
}

export type XmlNode = XmlElement | XmlText;

// Character codes used by the scanner.
const CH_TAB = 0x09;
const CH_LF = 0x0a;
const CH_CR = 0x0d;
const CH_SPACE = 0x20;
const CH_BANG = 0x21; // !
const CH_QUOT = 0x22; // "
const CH_AMP = 0x26; // &
const CH_APOS = 0x27; // '
const CH_SLASH = 0x2f; // /
const CH_LT = 0x3c; // <
const CH_EQ = 0x3d; // =
const CH_GT = 0x3e; // >
const CH_QUESTION = 0x3f; // ?
const CH_LBRACKET = 0x5b; // [
const CH_RBRACKET = 0x5d; // ]
const CH_COLON = 0x3a; // :
const CH_BOM = 0xfeff; // UTF-8/UTF-16 byte order mark decoded to a string
const CH_HASH = 0x23; // #
const CH_LOWER_X = 0x78; // x
const CH_UPPER_X = 0x58; // X
const CH_ZERO = 0x30;
const CH_NINE = 0x39;
const CH_UPPER_A = 0x41;
const CH_UPPER_F = 0x46;
const CH_LOWER_A = 0x61;
const CH_LOWER_F = 0x66;

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";

/** XML whitespace: space, tab, LF, CR. */
function isXmlSpace(code: number): boolean {
  return (
    code === CH_SPACE || code === CH_TAB || code === CH_LF || code === CH_CR
  );
}

/** Builds a descriptive error with line/column, offset and a short context snippet. */
function fail(source: string, rawPos: number, message: string): never {
  const pos = rawPos < 0 ? 0 : rawPos > source.length ? source.length : rawPos;

  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < pos; i++) {
    if (source.charCodeAt(i) === CH_LF) {
      line++;
      lineStart = i + 1;
    }
  }
  const column = pos - lineStart + 1;

  const ctxStart = Math.max(0, pos - 24);
  const ctxEnd = Math.min(source.length, pos + 36);
  const before = source.slice(ctxStart, pos).replace(/\s+/g, " ");
  const after = source.slice(pos, ctxEnd).replace(/\s+/g, " ");
  const snippet = `${ctxStart > 0 ? "..." : ""}${before}▸${after}${ctxEnd < source.length ? "..." : ""}`;

  throw new Error(
    `XML parse error at line ${line}, column ${column} (offset ${pos}): ${message}\n  ${snippet}`,
  );
}

/** Decodes the five predefined entities plus decimal and hex character references. */
function decodeEntities(raw: string, source: string, basePos: number): string {
  // Fast path: the vast majority of attribute values and text runs have no '&'.
  let amp = raw.indexOf("&");
  if (amp === -1) return raw;

  let out = "";
  let last = 0;
  while (amp !== -1) {
    out += raw.slice(last, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi === -1) {
      fail(source, basePos + amp, "unterminated entity reference (missing ';')");
    }
    out += resolveEntity(raw, amp + 1, semi, source, basePos + amp);
    last = semi + 1;
    amp = raw.indexOf("&", last);
  }
  out += raw.slice(last);
  return out;
}

function resolveEntity(
  raw: string,
  start: number,
  end: number,
  source: string,
  pos: number,
): string {
  if (end <= start) {
    fail(source, pos, "empty entity reference '&;'");
  }

  if (raw.charCodeAt(start) === CH_HASH) {
    // Numeric character reference: &#123; or &#x1F600;
    let cp = 0;
    let digits = 0;
    const nextCode = start + 1 < end ? raw.charCodeAt(start + 1) : -1;
    if (nextCode === CH_LOWER_X || nextCode === CH_UPPER_X) {
      for (let i = start + 2; i < end; i++) {
        const c = raw.charCodeAt(i);
        let d: number;
        if (c >= CH_ZERO && c <= CH_NINE) d = c - CH_ZERO;
        else if (c >= CH_LOWER_A && c <= CH_LOWER_F) d = c - CH_LOWER_A + 10;
        else if (c >= CH_UPPER_A && c <= CH_UPPER_F) d = c - CH_UPPER_A + 10;
        else {
          fail(
            source,
            pos,
            `invalid hex digit in character reference '&${raw.slice(start, end)};'`,
          );
        }
        digits++;
        cp = cp * 16 + d;
        if (cp > 0x10ffff) {
          fail(
            source,
            pos,
            `character reference '&${raw.slice(start, end)};' is out of range`,
          );
        }
      }
      if (digits === 0) {
        fail(
          source,
          pos,
          `empty hex character reference '&${raw.slice(start, end)};'`,
        );
      }
    } else {
      for (let i = start + 1; i < end; i++) {
        const c = raw.charCodeAt(i);
        if (c < CH_ZERO || c > CH_NINE) {
          fail(
            source,
            pos,
            `invalid decimal digit in character reference '&${raw.slice(start, end)};'`,
          );
        }
        digits++;
        cp = cp * 10 + (c - CH_ZERO);
        if (cp > 0x10ffff) {
          fail(
            source,
            pos,
            `character reference '&${raw.slice(start, end)};' is out of range`,
          );
        }
      }
      if (digits === 0) {
        fail(
          source,
          pos,
          `empty numeric character reference '&${raw.slice(start, end)};'`,
        );
      }
    }

    // U+0000 and UTF-16 surrogates are not valid XML character references.
    if (cp === 0 || (cp >= 0xd800 && cp <= 0xdfff)) {
      fail(
        source,
        pos,
        `character reference '&${raw.slice(start, end)};' is not a valid Unicode code point`,
      );
    }
    return String.fromCodePoint(cp);
  }

  switch (raw.slice(start, end)) {
    case "amp":
      return "&";
    case "lt":
      return "<";
    case "gt":
      return ">";
    case "quot":
      return '"';
    case "apos":
      return "'";
    default:
      fail(source, pos, `unknown entity '&${raw.slice(start, end)};'`);
  }
}

/** Appends text to a parent, merging with a trailing text node when present. */
function appendText(parent: XmlElement, text: string): void {
  if (text.length === 0) return;
  const children = parent.children;
  const last = children[children.length - 1];
  if (last !== undefined && last.kind === "text") {
    last.text += text;
  } else {
    children.push({ kind: "text", text });
  }
}

/** Parses a complete XML document and returns its root element. */
export function parseXml(source: string): XmlElement {
  const len = source.length;
  // Tolerate a leading byte order mark (some OOXML parts carry one).
  let pos = len > 0 && source.charCodeAt(0) === CH_BOM ? 1 : 0;
  let root: XmlElement | undefined;
  const stack: XmlElement[] = [];

  while (pos < len) {
    const lt = source.indexOf("<", pos);
    const textEnd = lt === -1 ? len : lt;

    // ---- Character data before the next '<' (or EOF) ----
    if (textEnd > pos) {
      if (stack.length === 0) {
        if (!isAllXmlSpace(source, pos, textEnd)) {
          fail(
            source,
            pos,
            root === undefined
              ? "text before the root element"
              : "text after the root element",
          );
        }
      } else {
        const wsOnly = isAllXmlSpace(source, pos, textEnd);
        if (!wsOnly) {
          let text = source.slice(pos, textEnd);
          if (text.indexOf("&") !== -1) {
            text = decodeEntities(text, source, pos);
          }
          appendText(stack[stack.length - 1]!, text);
        } else {
          // Whitespace-only run: keep it only when the parent has no children
          // yet AND the next token is character data or a closing tag. That
          // preserves `<a:t>   </a:t>` while dropping inter-element indentation.
          const parent = stack[stack.length - 1]!;
          if (parent.children.length === 0 && lt !== -1) {
            const nextCode = source.charCodeAt(lt + 1);
            const isCharData =
              nextCode === CH_SLASH ||
              (nextCode === CH_BANG && source.startsWith(CDATA_OPEN, lt));
            if (isCharData) {
              appendText(parent, source.slice(pos, textEnd));
            }
          }
        }
      }
    }

    if (lt === -1) break;

    // ---- Markup starting at '<' ----
    const next = source.charCodeAt(lt + 1);
    let i: number;

    if (next === CH_SLASH) {
      // Closing tag: </name>
      i = lt + 2;
      const nameStart = i;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (isXmlSpace(c) || c === CH_GT) break;
        i++;
      }
      if (i === nameStart) {
        fail(source, lt, "expected element name in closing tag");
      }
      const closeName = source.slice(nameStart, i);
      while (i < len && isXmlSpace(source.charCodeAt(i))) i++;
      if (source.charCodeAt(i) !== CH_GT) {
        fail(source, i, `expected '>' to end closing tag </${closeName}>`);
      }
      const open = stack[stack.length - 1];
      if (open === undefined) {
        fail(source, lt, `unexpected closing tag </${closeName}> with no open element`);
      }
      if (open.name !== closeName) {
        fail(
          source,
          lt,
          `mismatched closing tag </${closeName}>, expected </${open.name}>`,
        );
      }
      stack.pop();
      pos = i + 1;
    } else if (next === CH_BANG) {
      // Comment, CDATA section or DOCTYPE declaration.
      if (source.startsWith("<!--", lt)) {
        const end = source.indexOf("-->", lt + 4);
        if (end === -1) {
          fail(source, lt, "unterminated comment (missing '-->')");
        }
        pos = end + 3;
      } else if (source.startsWith(CDATA_OPEN, lt)) {
        const end = source.indexOf(CDATA_CLOSE, lt + CDATA_OPEN.length);
        if (end === -1) {
          fail(source, lt, "unterminated CDATA section (missing ']]>')");
        }
        const parent = stack[stack.length - 1];
        if (parent === undefined) {
          fail(source, lt, "CDATA section outside the root element");
        }
        if (end > lt + CDATA_OPEN.length) {
          appendText(parent, source.slice(lt + CDATA_OPEN.length, end));
        }
        pos = end + 3;
      } else if (source.startsWith("<!DOCTYPE", lt)) {
        // Skip the declaration, respecting quoted strings and an internal
        // subset in square brackets (which may itself contain '>').
        i = lt + 9;
        let bracketDepth = 0;
        let quote = 0;
        let end = -1;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (quote !== 0) {
            if (c === quote) quote = 0;
          } else if (c === CH_QUOT || c === CH_APOS) {
            quote = c;
          } else if (
            c === CH_LT &&
            bracketDepth > 0 &&
            source.startsWith("<!--", i)
          ) {
            // Comments inside the internal subset may contain ']' and '>'.
            const commentEnd = source.indexOf("-->", i + 4);
            if (commentEnd === -1) {
              fail(
                source,
                i,
                "unterminated comment inside DOCTYPE declaration",
              );
            }
            i = commentEnd + 3;
            continue;
          } else if (c === CH_LBRACKET) {
            bracketDepth++;
          } else if (c === CH_RBRACKET) {
            if (bracketDepth > 0) bracketDepth--;
          } else if (c === CH_GT && bracketDepth === 0) {
            end = i;
            break;
          }
          i++;
        }
        if (end === -1) {
          fail(source, lt, "unterminated DOCTYPE declaration");
        }
        pos = end + 1;
      } else {
        fail(source, lt, "unsupported or malformed markup declaration");
      }
    } else if (next === CH_QUESTION) {
      // Processing instruction or XML declaration: <?...?>
      const end = source.indexOf("?>", lt + 2);
      if (end === -1) {
        fail(source, lt, "unterminated processing instruction (missing '?>')");
      }
      pos = end + 2;
    } else {
      // Start tag: <name attr="value" ...> or <name .../>
      i = lt + 1;
      const nameStart = i;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (isXmlSpace(c) || c === CH_SLASH || c === CH_GT) break;
        i++;
      }
      if (i === nameStart) {
        if (i >= len) fail(source, lt, "unexpected end of input after '<'");
        fail(
          source,
          lt,
          `expected element name after '<' (found '${source.charAt(i)}')`,
        );
      }
      const name = source.slice(nameStart, i);
      const colon = name.indexOf(":");
      const local = colon === -1 ? name : name.slice(colon + 1);

      const attrs: Record<string, string> = {};
      let selfClosing = false;

      for (;;) {
        while (i < len && isXmlSpace(source.charCodeAt(i))) i++;
        if (i >= len) {
          fail(source, lt, `unterminated start tag <${name}>`);
        }
        const c = source.charCodeAt(i);
        if (c === CH_GT) {
          i++;
          break;
        }
        if (c === CH_SLASH) {
          if (source.charCodeAt(i + 1) === CH_GT) {
            selfClosing = true;
            i += 2;
            break;
          }
          fail(source, i, `expected '>' after '/' in start tag <${name}>`);
        }

        const attrStart = i;
        while (i < len) {
          const ac = source.charCodeAt(i);
          if (
            isXmlSpace(ac) ||
            ac === CH_EQ ||
            ac === CH_GT ||
            ac === CH_SLASH
          ) {
            break;
          }
          i++;
        }
        if (i === attrStart) {
          fail(
            source,
            i,
            `unexpected character '${source.charAt(i)}' in start tag <${name}>`,
          );
        }
        const attrName = source.slice(attrStart, i);

        while (i < len && isXmlSpace(source.charCodeAt(i))) i++;
        if (source.charCodeAt(i) !== CH_EQ) {
          fail(
            source,
            i,
            `expected '=' after attribute '${attrName}' in start tag <${name}>`,
          );
        }
        i++;
        while (i < len && isXmlSpace(source.charCodeAt(i))) i++;

        const quote = source.charCodeAt(i);
        if (quote !== CH_QUOT && quote !== CH_APOS) {
          fail(
            source,
            i,
            `expected quoted value for attribute '${attrName}' in start tag <${name}>`,
          );
        }
        const valStart = i + 1;
        // indexOf keeps us inside the quotes: '>' and '<' in the value are safe.
        const valEnd = source.indexOf(quote === CH_QUOT ? '"' : "'", valStart);
        if (valEnd === -1) {
          fail(
            source,
            i,
            `unterminated attribute quote for '${attrName}' in start tag <${name}>`,
          );
        }
        let value = source.slice(valStart, valEnd);
        if (value.indexOf("&") !== -1) {
          value = decodeEntities(value, source, valStart);
        }
        // Duplicate attribute names: last declaration wins.
        if (attrName === "__proto__") {
          Object.defineProperty(attrs, attrName, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          attrs[attrName] = value;
        }
        i = valEnd + 1;
      }

      const el: XmlElement = {
        kind: "element",
        name,
        local,
        attrs,
        children: [],
      };

      const parent = stack[stack.length - 1];
      if (parent === undefined) {
        if (root !== undefined) {
          fail(source, lt, `multiple root elements (second root is <${name}>)`);
        }
        root = el;
      } else {
        parent.children.push(el);
      }
      if (!selfClosing) {
        stack.push(el);
      }
      pos = i;
    }
  }

  if (root === undefined) {
    fail(source, len, "no root element found");
  }
  if (stack.length > 0) {
    fail(source, len, `unclosed element <${stack[stack.length - 1]!.name}>`);
  }
  return root;
}

/** True if source[start..end) contains only XML whitespace. */
function isAllXmlSpace(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (!isXmlSpace(source.charCodeAt(i))) return false;
  }
  return true;
}

/** Direct element children whose local name matches. Never throws on null/undefined. */
export function childrenNamed(
  el: XmlElement | undefined | null,
  local: string,
): XmlElement[] {
  const out: XmlElement[] = [];
  if (el == null) return out;
  const children = el.children;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c !== undefined && c.kind === "element" && c.local === local) {
      out.push(c);
    }
  }
  return out;
}

/** First direct element child whose local name matches. */
export function childNamed(
  el: XmlElement | undefined | null,
  local: string,
): XmlElement | undefined {
  if (el == null) return undefined;
  const children = el.children;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c !== undefined && c.kind === "element" && c.local === local) {
      return c;
    }
  }
  return undefined;
}

/** Attribute lookup by exact qualified name; returns undefined for null/undefined element. */
export function attr(
  el: XmlElement | undefined | null,
  name: string,
): string | undefined {
  if (el == null) return undefined;
  const attrs = el.attrs;
  return Object.hasOwn(attrs, name) ? attrs[name] : undefined;
}

/**
 * Namespace-agnostic lookup for PREFIXED attributes only: the first attribute
 * (in declaration order) whose qualified name contains ":" and ends with
 * ":" + local. Unprefixed attributes such as plain `id` never match.
 */
export function attrNS(
  el: XmlElement | undefined | null,
  local: string,
): string | undefined {
  if (el == null) return undefined;
  const attrs = el.attrs;
  const suffixLen = local.length;
  for (const key in attrs) {
    if (!Object.hasOwn(attrs, key)) continue;
    const colonIdx = key.length - suffixLen - 1;
    if (
      colonIdx >= 0 &&
      key.charCodeAt(colonIdx) === CH_COLON &&
      key.endsWith(local)
    ) {
      return attrs[key];
    }
  }
  return undefined;
}

/** Chain of `attrs` maps from an element's root down to the element itself (outermost first). */
export type XmlNamespaceScope = ReadonlyArray<Record<string, string>>;

/**
 * Resolves a namespace prefix to its URI using an in-scope chain of xmlns
 * declarations (outermost to innermost). The innermost declaration wins.
 * Pass `""` to resolve the default namespace (`xmlns`).
 */
export function resolveNamespacePrefix(
  prefix: string,
  scopes: XmlNamespaceScope,
): string | undefined {
  const key = prefix === "" ? "xmlns" : `xmlns:${prefix}`;
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = scopes[i];
    if (scope !== undefined && Object.hasOwn(scope, key)) {
      return scope[key];
    }
  }
  return undefined;
}

/**
 * Namespace-aware lookup for prefixed attributes: the first attribute (in
 * declaration order) whose qualified name is `prefix:local` and whose prefix
 * resolves to `expectedUri` in `scopes` (chain of xmlns declaration maps
 * from root to element, inclusive; defaults to the element's own attrs).
 *
 * Unprefixed attributes never match, even when `expectedUri` is the default
 * namespace: XML default namespaces do not apply to attributes.
 */
export function attrWithNamespace(
  el: XmlElement | undefined | null,
  local: string,
  expectedUri: string,
  scopes?: XmlNamespaceScope,
): string | undefined {
  if (el == null || local.length === 0) return undefined;
  const attrs = el.attrs;
  const chain = scopes !== undefined && scopes.length > 0 ? scopes : [attrs];
  const suffixLen = local.length;
  for (const key in attrs) {
    if (!Object.hasOwn(attrs, key)) continue;
    if (key.length <= suffixLen + 1) continue;
    const colonIdx = key.length - suffixLen - 1;
    if (key.charCodeAt(colonIdx) !== CH_COLON || !key.endsWith(local)) {
      continue;
    }
    const prefix = key.slice(0, colonIdx);
    if (prefix.length === 0) continue;
    if (resolveNamespacePrefix(prefix, chain) === expectedUri) {
      return attrs[key];
    }
  }
  return undefined;
}

/** Recursively concatenates all descendant text nodes in document order. */
export function textContent(el: XmlElement | undefined | null): string {
  if (el == null) return "";
  let out = "";
  // Iterative walk so arbitrarily deep documents cannot overflow the call stack.
  const stack: XmlNode[] = [];
  const rootChildren = el.children;
  for (let i = rootChildren.length - 1; i >= 0; i--) {
    const c = rootChildren[i];
    if (c !== undefined) stack.push(c);
  }
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    if (node.kind === "text") {
      out += node.text;
    } else {
      const children = node.children;
      for (let i = children.length - 1; i >= 0; i--) {
        const c = children[i];
        if (c !== undefined) stack.push(c);
      }
    }
  }
  return out;
}
