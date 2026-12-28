/**
 * EditableDocument: slide shape editing on top of Presentation + SceneBuilder.
 *
 * - Slide XML is parsed lazily once per edited part and cached as a mutable
 *   `XmlElement` tree; commits mutate only the tiny `xfrm` subtree, serialize
 *   the part and hand it to the OPC package via `setPart`.
 * - Built scenes are cached per slide because `previewTransform` mutates the
 *   cached scene's node transforms in place (live-drag preview). Commits,
 *   undo and redo rebuild the affected slide through `SceneBuilder` after
 *   invalidating its caches, replacing the cached scene object.
 * - Undo/redo history is document-wide (entries remember their slide). Each
 *   entry stores the serialized XML text before/after one commit.
 * - Modification tracking compares the current serialized text of a part with
 *   the text captured the first time the part was loaded for editing, so
 *   undoing every edit reports the slide as unmodified again.
 */

import { Presentation } from "../model/presentation.ts";
import { SceneBuilder, type SceneBuildOptions } from "../scene/build.ts";
import type { SceneNode, SceneTransform, SlideScene } from "../scene/types.ts";
import {
  type XmlElement,
  type XmlNamespaceScope,
  attr,
  childNamed,
  parseXml,
} from "../xml/parse.ts";
import { serializeXml } from "../xml/serialize.ts";
import { selectAlternateContentBranch } from "../xml/mce.ts";
import {
  MC_NS,
  type DocumentNamespaces,
  createElementInNamespace,
  detectDocumentNamespaces,
  elementNamespace,
} from "../xml/namespaces.ts";
import { type HitResult, hitTest as hitTestScene } from "./hit-test.ts";

export interface NodeTransformPatch {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** Degrees, clockwise. */
  rotation?: number;
  flipH?: boolean;
  flipV?: boolean;
}

export interface EditHistoryState {
  canUndo: boolean;
  canRedo: boolean;
  undoDepth: number;
  redoDepth: number;
}

/** `{ scale?, measurer? }` (same options as SceneBuilder). */
export interface EditableDocumentOptions extends SceneBuildOptions {}

interface HistoryEntry {
  slideIndex: number;
  part: string;
  beforeXml: string;
  afterXml: string;
}

const ROTATION_UNITS_PER_DEGREE = 60000;

// ---------------------------------------------------------------------------
// Validation / patch helpers
// ---------------------------------------------------------------------------

function requireFiniteNumber(value: unknown, field: string, nodeId: string, index: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `Invalid transform patch for node "${nodeId}" on slide ${index}: ${field} must be a finite number (got ${String(value)})`,
    );
  }
  return value;
}

function requireBoolean(value: unknown, field: string, nodeId: string, index: number): boolean {
  if (typeof value !== "boolean") {
    throw new Error(
      `Invalid transform patch for node "${nodeId}" on slide ${index}: ${field} must be a boolean`,
    );
  }
  return value;
}

/**
 * Applies a patch to a copy of `base` and validates the result. Width and
 * height must be strictly positive (zero or negative extents are rejected);
 * positions and rotation may be any finite number.
 */
function applyPatchToTransform(
  base: SceneTransform,
  patch: NodeTransformPatch,
  nodeId: string,
  index: number,
): SceneTransform {
  const next: SceneTransform = { ...base };
  if (patch.x !== undefined) {
    next.x = requireFiniteNumber(patch.x, "x", nodeId, index);
  }
  if (patch.y !== undefined) {
    next.y = requireFiniteNumber(patch.y, "y", nodeId, index);
  }
  if (patch.width !== undefined) {
    const width = requireFiniteNumber(patch.width, "width", nodeId, index);
    if (width <= 0) {
      throw new Error(
        `Invalid transform for node "${nodeId}" on slide ${index}: width must be > 0 (got ${width})`,
      );
    }
    next.width = width;
  }
  if (patch.height !== undefined) {
    const height = requireFiniteNumber(patch.height, "height", nodeId, index);
    if (height <= 0) {
      throw new Error(
        `Invalid transform for node "${nodeId}" on slide ${index}: height must be > 0 (got ${height})`,
      );
    }
    next.height = height;
  }
  if (patch.rotation !== undefined) {
    next.rotation = requireFiniteNumber(patch.rotation, "rotation", nodeId, index);
  }
  if (patch.flipH !== undefined) {
    next.flipH = requireBoolean(patch.flipH, "flipH", nodeId, index);
  }
  if (patch.flipV !== undefined) {
    next.flipV = requireBoolean(patch.flipV, "flipV", nodeId, index);
  }

  // Validate the resulting transform even for fields not present in the patch
  // (the cached scene node may have been mutated by previewTransform).
  if (
    !Number.isFinite(next.x) ||
    !Number.isFinite(next.y) ||
    !Number.isFinite(next.width) ||
    !Number.isFinite(next.height) ||
    !Number.isFinite(next.rotation)
  ) {
    throw new Error(
      `Invalid transform for node "${nodeId}" on slide ${index}: all transform fields must be finite`,
    );
  }
  if (next.width <= 0) {
    throw new Error(
      `Invalid transform for node "${nodeId}" on slide ${index}: width must be > 0 (got ${next.width})`,
    );
  }
  if (next.height <= 0) {
    throw new Error(
      `Invalid transform for node "${nodeId}" on slide ${index}: height must be > 0 (got ${next.height})`,
    );
  }
  return next;
}

/**
 * Synchronous preview patch: assigns finite numbers, clamps width/height to
 * >= 0 and ignores non-finite/non-boolean values. Never throws on values.
 */
function applyPreviewPatch(transform: SceneTransform, patch: NodeTransformPatch): void {
  if (typeof patch.x === "number" && Number.isFinite(patch.x)) {
    transform.x = patch.x;
  }
  if (typeof patch.y === "number" && Number.isFinite(patch.y)) {
    transform.y = patch.y;
  }
  if (typeof patch.width === "number" && Number.isFinite(patch.width)) {
    transform.width = Math.max(0, patch.width);
  }
  if (typeof patch.height === "number" && Number.isFinite(patch.height)) {
    transform.height = Math.max(0, patch.height);
  }
  if (typeof patch.rotation === "number" && Number.isFinite(patch.rotation)) {
    transform.rotation = patch.rotation;
  }
  if (typeof patch.flipH === "boolean") {
    transform.flipH = patch.flipH;
  }
  if (typeof patch.flipV === "boolean") {
    transform.flipV = patch.flipV;
  }
}

// ---------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------

function nonVisualLocalFor(shapeLocal: string): string | undefined {
  switch (shapeLocal) {
    case "sp":
      return "nvSpPr";
    case "pic":
      return "nvPicPr";
    case "cxnSp":
      return "nvCxnSpPr";
    case "graphicFrame":
      return "nvGraphicFramePr";
    case "grpSp":
      return "nvGrpSpPr";
    default:
      return undefined;
  }
}

interface FoundTopLevelShape {
  shape: XmlElement;
  /** Namespace scope chain from the slide root through the shape. */
  scopes: XmlNamespaceScope;
}

function findShapeInChildren(
  parent: XmlElement,
  parentScopes: XmlNamespaceScope,
  nodeId: string,
): FoundTopLevelShape | undefined {
  for (const child of parent.children) {
    if (child.kind !== "element") continue;
    const childScopes: XmlNamespaceScope = [...parentScopes, child.attrs];
    const nsUri = elementNamespace(child, childScopes);
    if (child.local === "AlternateContent" && (nsUri === MC_NS || nsUri === undefined)) {
      const selected = selectAlternateContentBranch(child, childScopes);
      if (selected) {
        const found = findShapeInChildren(selected.branch, selected.branchScopes, nodeId);
        if (found) return found;
      }
      continue;
    }
    const nvLocal = nonVisualLocalFor(child.local);
    if (nvLocal === undefined) continue;
    const cNvPr = childNamed(childNamed(child, nvLocal), "cNvPr");
    if (attr(cNvPr, "id") === nodeId) {
      return { shape: child, scopes: childScopes };
    }
  }
  return undefined;
}

/**
 * Finds a top-level `p:spTree` shape whose `cNvPr@id` equals `nodeId`,
 * descending into the selected mc:AlternateContent branch when present.
 */
function findTopLevelShape(root: XmlElement, nodeId: string): FoundTopLevelShape | undefined {
  const cSld = childNamed(root, "cSld");
  const spTree = childNamed(cSld, "spTree");
  if (!cSld || !spTree) return undefined;
  const scopes: XmlNamespaceScope = [root.attrs, cSld.attrs, spTree.attrs];
  return findShapeInChildren(spTree, scopes, nodeId);
}

interface ScopedElement {
  el: XmlElement;
  scopes: XmlNamespaceScope;
}

/** Returns `p:spPr`, creating it in schema position for sp/pic/cxnSp if absent. */
function ensureSpPr(
  shape: XmlElement,
  scopes: XmlNamespaceScope,
  ns: DocumentNamespaces,
): ScopedElement {
  const existing = childNamed(shape, "spPr");
  if (existing) {
    return { el: existing, scopes: [...scopes, existing.attrs] };
  }
  const created = createElementInNamespace(scopes, ns.pmlUri, "spPr", "p");
  const spPr = created.el;
  // spPr follows the non-visual props (and p:blipFill for pictures); insert
  // after the last of those so p:style / p:txBody / p:extLst stay after it.
  let insertAt = 0;
  const children = shape.children;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c === undefined || c.kind !== "element") continue;
    switch (c.local) {
      case "nvSpPr":
      case "nvPicPr":
      case "nvCxnSpPr":
      case "blipFill":
        insertAt = i + 1;
        break;
      default:
        break;
    }
  }
  children.splice(insertAt, 0, spPr);
  return { el: spPr, scopes: created.scopes };
}

/**
 * Returns the shape's `xfrm` element, creating it when missing:
 * - sp / pic / cxnSp: `spPr/xfrm` (DrawingML namespace)
 * - graphicFrame:     `xfrm` (PresentationML namespace)
 * - grpSp:            `grpSpPr/xfrm` (grpSpPr PresentationML, xfrm DrawingML)
 */
function ensureXfrm(
  shape: XmlElement,
  scopes: XmlNamespaceScope,
  ns: DocumentNamespaces,
): ScopedElement {
  switch (shape.local) {
    case "graphicFrame": {
      const existing = childNamed(shape, "xfrm");
      if (existing) {
        return { el: existing, scopes: [...scopes, existing.attrs] };
      }
      const created = createElementInNamespace(scopes, ns.pmlUri, "xfrm", "p");
      shape.children.unshift(created.el);
      return { el: created.el, scopes: created.scopes };
    }
    case "grpSp": {
      let grpSpPr = childNamed(shape, "grpSpPr");
      let grpScopes: XmlNamespaceScope;
      if (grpSpPr) {
        grpScopes = [...scopes, grpSpPr.attrs];
      } else {
        const createdPr = createElementInNamespace(scopes, ns.pmlUri, "grpSpPr", "p");
        grpSpPr = createdPr.el;
        grpScopes = createdPr.scopes;
        let insertAt = 0;
        const children = shape.children;
        for (let i = 0; i < children.length; i++) {
          const c = children[i];
          if (c !== undefined && c.kind === "element" && c.local === "nvGrpSpPr") {
            insertAt = i + 1;
            break;
          }
        }
        children.splice(insertAt, 0, grpSpPr);
      }
      const existing = childNamed(grpSpPr, "xfrm");
      if (existing) {
        return { el: existing, scopes: [...grpScopes, existing.attrs] };
      }
      const created = createElementInNamespace(grpScopes, ns.dmlUri, "xfrm", "a");
      grpSpPr.children.unshift(created.el);
      return { el: created.el, scopes: created.scopes };
    }
    default: {
      // sp, pic, cxnSp
      const spPr = ensureSpPr(shape, scopes, ns);
      const existing = childNamed(spPr.el, "xfrm");
      if (existing) {
        return { el: existing, scopes: [...spPr.scopes, existing.attrs] };
      }
      const created = createElementInNamespace(spPr.scopes, ns.dmlUri, "xfrm", "a");
      spPr.el.children.unshift(created.el);
      return { el: created.el, scopes: created.scopes };
    }
  }
}

/**
 * Returns `off` or `ext` inside `xfrm`, creating it in canonical order
 * (`off`, `ext`, `chOff`, `chExt`) so group child spaces stay intact.
 */
function ensureXfrmChild(
  xfrm: XmlElement,
  scopes: XmlNamespaceScope,
  local: "off" | "ext",
  ns: DocumentNamespaces,
): XmlElement {
  const existing = childNamed(xfrm, local);
  if (existing) return existing;
  const created = createElementInNamespace(scopes, ns.dmlUri, local, "a");
  const el = created.el;
  const rank = local === "off" ? 0 : 1;
  let insertAt = xfrm.children.length;
  for (let i = 0; i < xfrm.children.length; i++) {
    const c = xfrm.children[i];
    if (c === undefined || c.kind !== "element") continue;
    let childRank = -1;
    if (c.local === "off") childRank = 0;
    else if (c.local === "ext") childRank = 1;
    else if (c.local === "chOff") childRank = 2;
    else if (c.local === "chExt") childRank = 3;
    if (childRank > rank) {
      insertAt = i;
      break;
    }
  }
  xfrm.children.splice(insertAt, 0, el);
  return el;
}

function roundToInt(value: number): number {
  const rounded = Math.round(value);
  // Normalize -0 so attribute text is always "0".
  return rounded === 0 ? 0 : rounded;
}

function emuAttrValue(px: number, pixelsPerEmu: number): string {
  if (!(pixelsPerEmu > 0) || !Number.isFinite(pixelsPerEmu)) {
    throw new Error(`Invalid scene pixelsPerEmu: ${pixelsPerEmu}`);
  }
  return String(roundToInt(px / pixelsPerEmu));
}

/** Writes the full explicit transform of `nodeId` into the slide XML tree. */
function applyTransformToXml(
  root: XmlElement,
  index: number,
  nodeId: string,
  transform: SceneTransform,
  pixelsPerEmu: number,
): void {
  const found = findTopLevelShape(root, nodeId);
  if (!found) {
    throw new Error(`Unknown top-level node id "${nodeId}" on slide ${index}`);
  }
  const ns = detectDocumentNamespaces(root);
  const xfrmResult = ensureXfrm(found.shape, found.scopes, ns);
  const xfrm = xfrmResult.el;
  const off = ensureXfrmChild(xfrm, xfrmResult.scopes, "off", ns);
  const ext = ensureXfrmChild(xfrm, xfrmResult.scopes, "ext", ns);
  off.attrs["x"] = emuAttrValue(transform.x, pixelsPerEmu);
  off.attrs["y"] = emuAttrValue(transform.y, pixelsPerEmu);
  ext.attrs["cx"] = emuAttrValue(transform.width, pixelsPerEmu);
  ext.attrs["cy"] = emuAttrValue(transform.height, pixelsPerEmu);
  xfrm.attrs["rot"] = String(roundToInt(transform.rotation * ROTATION_UNITS_PER_DEGREE));
  xfrm.attrs["flipH"] = transform.flipH ? "1" : "0";
  xfrm.attrs["flipV"] = transform.flipV ? "1" : "0";
}

function findTopLevelNode(scene: SlideScene, nodeId: string, index: number): SceneNode {
  for (const node of scene.nodes) {
    if (node.id === nodeId) return node;
  }
  throw new Error(`Unknown top-level node id "${nodeId}" on slide ${index}`);
}

// ---------------------------------------------------------------------------
// EditableDocument
// ---------------------------------------------------------------------------

export class EditableDocument {
  readonly presentation: Presentation;
  readonly sceneBuilder: SceneBuilder;

  /** Cache of built scenes; `previewTransform` mutates these in place. */
  private readonly sceneCache = new Map<number, SlideScene>();
  /** Mutable parsed slide roots for parts loaded for editing. */
  private readonly xmlRootCache = new Map<string, XmlElement>();
  /** Serialized text of each part when it was first loaded for editing. */
  private readonly originalTextByPart = new Map<string, string>();
  /** Parts whose current serialized text differs from the original. */
  private readonly modifiedParts = new Set<string>();
  private readonly undoStack: HistoryEntry[] = [];
  private readonly redoStack: HistoryEntry[] = [];

  private constructor(presentation: Presentation, options: EditableDocumentOptions) {
    this.presentation = presentation;
    this.sceneBuilder = new SceneBuilder(presentation, options);
  }

  static async open(
    input: Uint8Array | Blob | Presentation,
    options: EditableDocumentOptions = {},
  ): Promise<EditableDocument> {
    const presentation = input instanceof Presentation ? input : await Presentation.open(input);
    return new EditableDocument(presentation, options);
  }

  /** Validates a 1-based slide index and returns its package part name. */
  private requirePart(index: number): string {
    const count = this.presentation.slideCount;
    if (!Number.isInteger(index) || index < 1 || index > count) {
      throw new RangeError(`Slide index ${index} out of range 1..${count}`);
    }
    const part = this.presentation.slidePartNames[index - 1];
    if (part === undefined) {
      throw new RangeError(`Slide index ${index} out of range 1..${count}`);
    }
    return part;
  }

  /**
   * Built scene for slide `index`, cached per index. Rebuilt after commits,
   * undo and redo. Preview mutations are visible through this cached scene.
   */
  async scene(index: number): Promise<SlideScene> {
    const cached = this.sceneCache.get(index);
    if (cached !== undefined) return cached;
    const scene = await this.sceneBuilder.buildSlide(index);
    const existing = this.sceneCache.get(index);
    if (existing !== undefined) return existing;
    this.sceneCache.set(index, scene);
    return scene;
  }

  async hitTest(index: number, x: number, y: number): Promise<HitResult | undefined> {
    const scene = await this.scene(index);
    return hitTestScene(scene, x, y);
  }

  /**
   * Preview a transform change WITHOUT touching XML or history: mutates the
   * cached scene's node transform in place and returns the scene so a UI can
   * re-render live during a drag. Does NOT relayout text (a later commit
   * rebuilds the scene and lays text out at the new box size).
   *
   * The scene for `index` must already be loaded via `scene(index)`.
   */
  previewTransform(index: number, nodeId: string, patch: NodeTransformPatch): SlideScene {
    this.requirePart(index);
    const scene = this.sceneCache.get(index);
    if (scene === undefined) {
      throw new Error(
        `Slide ${index} scene is not loaded; await scene(${index}) before calling previewTransform`,
      );
    }
    const node = findTopLevelNode(scene, nodeId, index);
    applyPreviewPatch(node.transform, patch);
    return scene;
  }

  /**
   * Commits a transform change for a top-level slide node to the slide XML,
   * updates the OPC package, pushes an undo entry, clears redo, invalidates
   * and rebuilds the slide scene, returning the fresh scene.
   *
   * Base values come from the cached scene node, so a preceding
   * `previewTransform` is incorporated into the committed transform.
   */
  async updateNodeTransform(
    index: number,
    nodeId: string,
    patch: NodeTransformPatch,
  ): Promise<SlideScene> {
    const part = this.requirePart(index);
    const scene = await this.scene(index);
    const node = findTopLevelNode(scene, nodeId, index);
    const next = applyPatchToTransform(node.transform, patch, nodeId, index);

    const root = await this.getXmlRoot(part);
    const beforeXml = await this.presentation.pkg.text(part);
    let afterXml: string;
    try {
      applyTransformToXml(root, index, nodeId, next, scene.pixelsPerEmu);
      afterXml = serializeXml(root);
    } catch (err) {
      // The in-memory root may have been partially mutated; drop it so the
      // next access reparses the untouched package text.
      this.xmlRootCache.delete(part);
      throw err;
    }

    this.presentation.pkg.setPart(part, afterXml);
    this.undoStack.push({ slideIndex: index, part, beforeXml, afterXml });
    this.redoStack.length = 0;
    this.markModifiedByText(part, afterXml);
    return this.rebuildSlide(index, part, false);
  }

  /** Convenience: `updateNodeTransform` with `x += dx`, `y += dy`. */
  async translateNode(index: number, nodeId: string, dx: number, dy: number): Promise<SlideScene> {
    this.requirePart(index);
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      throw new Error(`translateNode(${index}, "${nodeId}"): dx and dy must be finite numbers`);
    }
    const scene = await this.scene(index);
    const node = findTopLevelNode(scene, nodeId, index);
    return this.updateNodeTransform(index, nodeId, {
      x: node.transform.x + dx,
      y: node.transform.y + dy,
    });
  }

  /**
   * Undoes the most recent commit in the document-wide history, restores the
   * previous slide XML, invalidates caches, rebuilds the affected slide and
   * returns its scene. Returns `undefined` if there is nothing to undo.
   */
  async undo(index: number): Promise<SlideScene | undefined> {
    this.requirePart(index);
    const entry = this.undoStack.pop();
    if (entry === undefined) return undefined;
    this.presentation.pkg.setPart(entry.part, entry.beforeXml);
    this.redoStack.push(entry);
    this.markModifiedByText(entry.part, entry.beforeXml);
    return this.rebuildSlide(entry.slideIndex, entry.part, true);
  }

  /**
   * Re-applies the most recently undone commit (document-wide). Returns
   * `undefined` if there is nothing to redo.
   */
  async redo(index: number): Promise<SlideScene | undefined> {
    this.requirePart(index);
    const entry = this.redoStack.pop();
    if (entry === undefined) return undefined;
    this.presentation.pkg.setPart(entry.part, entry.afterXml);
    this.undoStack.push(entry);
    this.markModifiedByText(entry.part, entry.afterXml);
    return this.rebuildSlide(entry.slideIndex, entry.part, true);
  }

  history(): EditHistoryState {
    return {
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      undoDepth: this.undoStack.length,
      redoDepth: this.redoStack.length,
    };
  }

  /**
   * Without an argument: true if any slide has been edited. With `index`:
   * true if that slide's current XML differs from its original XML.
   */
  isModified(index?: number): boolean {
    if (index === undefined) return this.modifiedParts.size > 0;
    const part = this.requirePart(index);
    return this.modifiedParts.has(part);
  }

  /** Serializes the package; untouched parts stay raw-compressed/identical. */
  save(): Promise<Uint8Array> {
    return this.presentation.save();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async getXmlRoot(part: string): Promise<XmlElement> {
    const cached = this.xmlRootCache.get(part);
    if (cached !== undefined) return cached;
    const text = await this.presentation.pkg.text(part);
    if (!this.originalTextByPart.has(part)) {
      this.originalTextByPart.set(part, text);
    }
    const root = parseXml(text);
    this.xmlRootCache.set(part, root);
    return root;
  }

  private markModifiedByText(part: string, text: string): void {
    const original = this.originalTextByPart.get(part);
    if (original !== undefined && text === original) {
      this.modifiedParts.delete(part);
    } else {
      this.modifiedParts.add(part);
    }
  }

  private async rebuildSlide(
    slideIndex: number,
    part: string,
    discardXmlRoot: boolean,
  ): Promise<SlideScene> {
    if (discardXmlRoot) this.xmlRootCache.delete(part);
    this.sceneBuilder.invalidateSlide(slideIndex);
    this.sceneCache.delete(slideIndex);
    const scene = await this.sceneBuilder.buildSlide(slideIndex);
    this.sceneCache.set(slideIndex, scene);
    return scene;
  }
}
