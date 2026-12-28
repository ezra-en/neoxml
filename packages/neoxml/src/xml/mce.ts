/**
 * ISO/IEC 29500-3 Markup Compatibility and Extensibility preprocessing.
 *
 * Scenes/model readers operate on a tree where mc:AlternateContent has been
 * resolved to one understood Choice (or Fallback) and elements in ignorable
 * unknown namespaces have been dropped. The OPC part bytes are never modified:
 * callers preprocess a freshly parsed tree only for semantic consumption, so
 * raw save and slide editing keep the original MCE XML intact.
 */
import {
  type XmlElement,
  type XmlNamespaceScope,
  type XmlNode,
  attr,
  attrWithNamespace,
  resolveNamespacePrefix,
} from "./parse.ts";
import {
  CHART_STRICT_NS,
  CHART_TRANSITIONAL_NS,
  DIAGRAM_STRICT_NS,
  DIAGRAM_TRANSITIONAL_NS,
  DML_STRICT_NS,
  DML_TRANSITIONAL_NS,
  MC_NS,
  P14_NS,
  PICTURE_STRICT_NS,
  PICTURE_TRANSITIONAL_NS,
  PML_STRICT_NS,
  PML_TRANSITIONAL_NS,
  REL_STRICT_NS,
  REL_TRANSITIONAL_NS,
  elementNamespace,
} from "./namespaces.ts";

const P159_NS = "http://schemas.microsoft.com/office/powerpoint/2015/09/main";

/**
 * Namespaces whose content this reader understands for MCE Choice selection.
 * Microsoft extension namespaces are only listed where parsing support exists
 * (p14:dur etc.); unknown extensions fall through to mc:Fallback.
 */
export const DEFAULT_UNDERSTOOD_NAMESPACES: ReadonlySet<string> = new Set([
  PML_TRANSITIONAL_NS,
  PML_STRICT_NS,
  DML_TRANSITIONAL_NS,
  DML_STRICT_NS,
  CHART_TRANSITIONAL_NS,
  CHART_STRICT_NS,
  DIAGRAM_TRANSITIONAL_NS,
  DIAGRAM_STRICT_NS,
  PICTURE_TRANSITIONAL_NS,
  PICTURE_STRICT_NS,
  REL_TRANSITIONAL_NS,
  REL_STRICT_NS,
  "http://schemas.openxmlformats.org/officeDocument/2006/sharedTypes",
  "http://purl.oclc.org/ooxml/officeDocument/sharedTypes",
  "http://schemas.openxmlformats.org/officeDocument/2006/math",
  "http://purl.oclc.org/ooxml/officeDocument/math",
  "http://schemas.openxmlformats.org/package/2006/relationships",
  "http://schemas.openxmlformats.org/package/2006/content-types",
  MC_NS,
  P14_NS,
  P159_NS,
]);

export class MceMustUnderstandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MceMustUnderstandError";
  }
}

export interface MceOptions {
  /** Overrides the set of understood namespaces for Choice selection. */
  understoodNamespaces?: ReadonlySet<string>;
  /** Optional diagnostic callback for skipped alternate content. */
  onWarning?: (message: string) => void;
}

function mceAttr(el: XmlElement, local: string, scopes: XmlNamespaceScope): string | undefined {
  return attrWithNamespace(el, local, MC_NS, scopes);
}

function splitPrefixes(value: string | undefined): string[] {
  if (value === undefined) return [];
  const trimmed = value.trim();
  if (trimmed === "") return [];
  return trimmed.split(/\s+/).filter((p) => p !== "");
}

function isMceLocal(el: XmlElement, local: string, scopes: XmlNamespaceScope): boolean {
  if (el.local !== local) return false;
  const uri = elementNamespace(el, scopes);
  return uri === MC_NS || uri === undefined;
}

function xmlnsAttrsOf(attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key in attrs) {
    if (!Object.hasOwn(attrs, key)) continue;
    if (key === "xmlns" || key.startsWith("xmlns:")) out[key] = attrs[key]!;
  }
  return out;
}

function mergeMissingAttrs(
  base: Record<string, string>,
  inherited: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = { ...base };
  for (const key in inherited) {
    if (!Object.hasOwn(inherited, key)) continue;
    if (!Object.hasOwn(out, key)) out[key] = inherited[key]!;
  }
  return out;
}

export interface MceBranchSelection {
  kind: "Choice" | "Fallback";
  branch: XmlElement;
  /** Scope chain from root down through the selected branch element. */
  branchScopes: XmlNamespaceScope;
}

/**
 * Selects the first understood mc:Choice in an AlternateContent element, or
 * its mc:Fallback. `scopes` must include the AlternateContent element itself.
 */
export function selectAlternateContentBranch(
  alt: XmlElement,
  scopes: XmlNamespaceScope,
  options: MceOptions = {},
): MceBranchSelection | undefined {
  const understood = options.understoodNamespaces ?? DEFAULT_UNDERSTOOD_NAMESPACES;
  let fallback: { branch: XmlElement; branchScopes: XmlNamespaceScope } | undefined;
  for (const child of alt.children) {
    if (child.kind !== "element") continue;
    const childScopes: XmlNamespaceScope = [...scopes, child.attrs];
    if (isMceLocal(child, "Choice", childScopes)) {
      const requires = splitPrefixes(attr(child, "Requires"));
      if (requires.length === 0) continue;
      let ok = true;
      for (const prefix of requires) {
        const uri = resolveNamespacePrefix(prefix, childScopes);
        if (uri === undefined || !understood.has(uri)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        return {
          kind: "Choice",
          branch: child,
          branchScopes: childScopes,
        };
      }
    } else if (isMceLocal(child, "Fallback", childScopes) && fallback === undefined) {
      fallback = { branch: child, branchScopes: childScopes };
    }
  }
  if (fallback) {
    return {
      kind: "Fallback",
      branch: fallback.branch,
      branchScopes: fallback.branchScopes,
    };
  }
  return undefined;
}

function checkMustUnderstand(
  el: XmlElement,
  scopes: XmlNamespaceScope,
  understood: ReadonlySet<string>,
): void {
  const raw = mceAttr(el, "MustUnderstand", scopes);
  if (raw === undefined) return;
  for (const prefix of splitPrefixes(raw)) {
    const uri = resolveNamespacePrefix(prefix, scopes);
    if (uri === undefined) {
      throw new MceMustUnderstandError(
        `mc:MustUnderstand prefix "${prefix}" is not declared in scope`,
      );
    }
    if (!understood.has(uri)) {
      throw new MceMustUnderstandError(
        `mc:MustUnderstand namespace "${uri}" (prefix "${prefix}") is not understood`,
      );
    }
  }
}

interface ProcessState {
  options: MceOptions;
  understood: ReadonlySet<string>;
}

function filterIgnorableAttrs(
  attrs: Record<string, string>,
  scopes: XmlNamespaceScope,
  ignorable: ReadonlySet<string>,
  understood: ReadonlySet<string>,
): Record<string, string> {
  let out: Record<string, string> | undefined;
  for (const key of Object.keys(attrs)) {
    if (key === "xmlns" || key.startsWith("xmlns:")) continue;
    const colon = key.indexOf(":");
    if (colon <= 0) continue;
    const prefix = key.slice(0, colon);
    if (!ignorable.has(prefix)) continue;
    const uri = resolveNamespacePrefix(prefix, scopes);
    if (uri !== undefined && !understood.has(uri)) {
      if (out === undefined) out = { ...attrs };
      delete out[key];
    }
  }
  return out ?? attrs;
}

function processChildren(
  children: readonly XmlNode[],
  parentScopes: XmlNamespaceScope,
  ignorable: ReadonlySet<string>,
  inheritedNs: Record<string, string>,
  state: ProcessState,
): XmlNode[] {
  const out: XmlNode[] = [];
  for (const child of children) {
    if (child.kind === "text") {
      out.push({ kind: "text", text: child.text });
      continue;
    }
    const rawAttrs = mergeMissingAttrs(child.attrs, inheritedNs);
    const scopes: XmlNamespaceScope = [...parentScopes, rawAttrs];

    // Resolve mc:AlternateContent before ordinary element processing.
    const ns = elementNamespace(child, scopes);
    if (child.local === "AlternateContent" && (ns === MC_NS || ns === undefined)) {
      checkMustUnderstand(child, scopes, state.understood);
      const selection = selectAlternateContentBranch(child, scopes, state.options);
      const extraNs: Record<string, string> = {
        ...xmlnsAttrsOf(child.attrs),
      };
      if (!selection) {
        state.options.onWarning?.(
          "mc:AlternateContent has no understood Choice or Fallback (skipped)",
        );
        continue;
      }
      Object.assign(extraNs, xmlnsAttrsOf(selection.branch.attrs));
      const branchIgnorable = new Set(ignorable);
      const branchRaw = mceAttr(selection.branch, "Ignorable", selection.branchScopes);
      for (const p of splitPrefixes(branchRaw)) branchIgnorable.add(p);
      const chosen = processChildren(
        selection.branch.children,
        selection.branchScopes,
        branchIgnorable,
        { ...inheritedNs, ...extraNs },
        state,
      );
      out.push(...chosen);
      continue;
    }

    // Unknown namespace listed in mc:Ignorable is dropped from the semantic
    // tree (raw XML is preserved separately).
    const prefix = child.name.includes(":") ? child.name.slice(0, child.name.indexOf(":")) : "";
    if (prefix !== "" && ns !== undefined && !state.understood.has(ns) && ignorable.has(prefix)) {
      continue;
    }

    checkMustUnderstand(child, scopes, state.understood);

    const nextIgnorable = new Set(ignorable);
    for (const p of splitPrefixes(mceAttr(child, "Ignorable", scopes))) {
      nextIgnorable.add(p);
    }
    const outputAttrs = filterIgnorableAttrs(rawAttrs, scopes, nextIgnorable, state.understood);
    const processedChildren = processChildren(child.children, scopes, nextIgnorable, {}, state);
    out.push({
      kind: "element",
      name: child.name,
      local: child.local,
      attrs: outputAttrs,
      children: processedChildren,
    });
  }
  return out;
}

/**
 * Returns a copy of `root` with mc:AlternateContent expanded and ignorable
 * unknown-namespace elements removed. Throws MceMustUnderstandError when an
 * unknown namespace is marked mc:MustUnderstand.
 */
export function preprocessMce(root: XmlElement, options: MceOptions = {}): XmlElement {
  const state: ProcessState = {
    options,
    understood: options.understoodNamespaces ?? DEFAULT_UNDERSTOOD_NAMESPACES,
  };
  const rootScopes: XmlNamespaceScope = [root.attrs];
  checkMustUnderstand(root, rootScopes, state.understood);
  const ignorable = new Set<string>();
  for (const p of splitPrefixes(mceAttr(root, "Ignorable", rootScopes))) {
    ignorable.add(p);
  }
  return {
    kind: "element",
    name: root.name,
    local: root.local,
    attrs: { ...root.attrs },
    children: processChildren(root.children, rootScopes, ignorable, {}, state),
  };
}
