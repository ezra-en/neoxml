/**
 * Namespace URI constants and scope helpers for OOXML parts.
 *
 * Elements in the parsed tree keep only their qualified name, so namespace
 * resolution is done by walking the in-scope xmlns declaration chain.
 */
import type { XmlElement, XmlNamespaceScope } from "./parse.ts";
import { resolveNamespacePrefix } from "./parse.ts";

export const PML_TRANSITIONAL_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
export const PML_STRICT_NS = "http://purl.oclc.org/ooxml/presentationml/main";
export const DML_TRANSITIONAL_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
export const DML_STRICT_NS = "http://purl.oclc.org/ooxml/drawingml/main";
export const REL_TRANSITIONAL_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const REL_STRICT_NS = "http://purl.oclc.org/ooxml/officeDocument/relationships";
export const CHART_TRANSITIONAL_NS = "http://schemas.openxmlformats.org/drawingml/2006/chart";
export const CHART_STRICT_NS = "http://purl.oclc.org/ooxml/drawingml/chart";
export const DIAGRAM_TRANSITIONAL_NS = "http://schemas.openxmlformats.org/drawingml/2006/diagram";
export const DIAGRAM_STRICT_NS = "http://purl.oclc.org/ooxml/drawingml/diagram";
export const PICTURE_TRANSITIONAL_NS = "http://schemas.openxmlformats.org/drawingml/2006/picture";
export const PICTURE_STRICT_NS = "http://purl.oclc.org/ooxml/drawingml/picture";
export const MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006";
export const P14_NS = "http://schemas.microsoft.com/office/powerpoint/2010/main";
export const P15_NS = "http://schemas.microsoft.com/office/powerpoint/2012/main";

/** Appends an element's attribute map to a namespace scope chain. */
export function extendScope(
  scopes: XmlNamespaceScope,
  attrs: Record<string, string>,
): XmlNamespaceScope {
  return [...scopes, attrs];
}

/** Resolves the namespace URI of an element given scopes that include it. */
export function elementNamespace(el: XmlElement, scopes: XmlNamespaceScope): string | undefined {
  const colon = el.name.indexOf(":");
  const prefix = colon < 0 ? "" : el.name.slice(0, colon);
  return resolveNamespacePrefix(prefix, scopes);
}

/**
 * Finds a prefix (or "" for the default namespace) whose effective binding in
 * `scopes` is `uri`.
 */
export function prefixForNamespace(scopes: XmlNamespaceScope, uri: string): string | undefined {
  const prefixes: string[] = [];
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = scopes[i];
    if (!scope) continue;
    for (const key in scope) {
      if (!Object.hasOwn(scope, key)) continue;
      if (key === "xmlns") {
        if (!prefixes.includes("")) prefixes.push("");
      } else if (key.startsWith("xmlns:")) {
        const p = key.slice(6);
        if (p !== "" && !prefixes.includes(p)) prefixes.push(p);
      }
    }
  }
  for (const prefix of prefixes) {
    if (resolveNamespacePrefix(prefix, scopes) === uri) return prefix;
  }
  return undefined;
}

export interface QualifiedElementResult {
  el: XmlElement;
  /** Scope chain extended with the new element's attributes. */
  scopes: XmlNamespaceScope;
}

/**
 * Creates a new element in `uri`, reusing an existing prefix binding (or the
 * default namespace) when possible, otherwise declaring a fresh xmlns
 * attribute on the new element.
 */
export function createElementInNamespace(
  scopes: XmlNamespaceScope,
  uri: string,
  local: string,
  preferredPrefix: string,
): QualifiedElementResult {
  const existing = prefixForNamespace(scopes, uri);
  let prefix: string;
  let declare = false;
  if (existing !== undefined) {
    prefix = existing;
  } else {
    let candidate = preferredPrefix;
    // Avoid a prefix already bound to a different namespace in scope.
    const bound = resolveNamespacePrefix(candidate, scopes);
    if (bound !== undefined && bound !== uri) {
      let n = 1;
      while (true) {
        candidate = `${preferredPrefix}${n}`;
        const b = resolveNamespacePrefix(candidate, scopes);
        if (b === undefined || b === uri) break;
        n++;
      }
    }
    prefix = candidate;
    declare = true;
  }
  const attrs: Record<string, string> = {};
  if (declare) attrs[`xmlns:${prefix}`] = uri;
  const name = prefix === "" ? local : `${prefix}:${local}`;
  const el: XmlElement = {
    kind: "element",
    name,
    local,
    attrs,
    children: [],
  };
  return { el, scopes: [...scopes, attrs] };
}

export interface DocumentNamespaces {
  strict: boolean;
  pmlUri: string;
  dmlUri: string;
  relUri: string;
  rootScopes: XmlNamespaceScope;
}

function isPmlUri(uri: string | undefined): boolean {
  return uri === PML_TRANSITIONAL_NS || uri === PML_STRICT_NS;
}

function hasBoundUri(scope: Record<string, string>, uri: string): boolean {
  for (const key in scope) {
    if (!Object.hasOwn(scope, key)) continue;
    if ((key === "xmlns" || key.startsWith("xmlns:")) && scope[key] === uri) {
      return true;
    }
  }
  return false;
}

/** Detects the presentation/drawing namespace class of a slide/layout part. */
export function detectDocumentNamespaces(root: XmlElement): DocumentNamespaces {
  const rootScopes: XmlNamespaceScope = [root.attrs];
  const rootUri = elementNamespace(root, rootScopes);
  let pmlUri: string;
  if (isPmlUri(rootUri)) {
    pmlUri = rootUri as string;
  } else if (hasBoundUri(root.attrs, PML_STRICT_NS)) {
    pmlUri = PML_STRICT_NS;
  } else if (hasBoundUri(root.attrs, PML_TRANSITIONAL_NS)) {
    pmlUri = PML_TRANSITIONAL_NS;
  } else {
    pmlUri = PML_TRANSITIONAL_NS;
  }
  const strict = pmlUri === PML_STRICT_NS;
  let dmlUri: string;
  if (hasBoundUri(root.attrs, DML_STRICT_NS)) {
    dmlUri = DML_STRICT_NS;
  } else if (hasBoundUri(root.attrs, DML_TRANSITIONAL_NS)) {
    dmlUri = DML_TRANSITIONAL_NS;
  } else {
    dmlUri = strict ? DML_STRICT_NS : DML_TRANSITIONAL_NS;
  }
  let relUri: string;
  if (hasBoundUri(root.attrs, REL_STRICT_NS)) {
    relUri = REL_STRICT_NS;
  } else if (hasBoundUri(root.attrs, REL_TRANSITIONAL_NS)) {
    relUri = REL_TRANSITIONAL_NS;
  } else {
    relUri = strict ? REL_STRICT_NS : REL_TRANSITIONAL_NS;
  }
  return {
    strict,
    pmlUri,
    dmlUri,
    relUri,
    rootScopes: rootScopes,
  };
}
