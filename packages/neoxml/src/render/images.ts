/**
 * Browser image loading for 28-neoxml scenes.
 *
 * `ImageStore` decodes OPC image parts into `ImageResource`s suitable for the
 * Canvas2D renderer (`ImageProvider` is satisfied structurally: pass the store
 * as `renderSlide(ctx, scene, { images: store })`).
 *
 * Decoding uses `createImageBitmap(Blob)` when available and falls back to an
 * `HTMLImageElement` + object URL (needed for e.g. SVG in some browsers).
 * Unsupported package image formats (emf, wmf, tiff, ...) and decode failures
 * are reported per part; `load` never throws.
 *
 * Only browser/worker globals are touched when `load` is actually called, so
 * importing this module under Bun/Node is safe.
 */

import type { OpcPackage } from "../opc/package.ts";
import type { SceneNode, SlideScene } from "../scene/types.ts";
import type { ImageResource } from "./canvas2d.ts";

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};

export interface ImageLoadFailure {
  part: string;
  error: string;
}

export interface ImageLoadResult {
  loaded: string[];
  failed: ImageLoadFailure[];
}

function extensionOf(part: string): string {
  const slash = part.lastIndexOf("/");
  const base = slash >= 0 ? part.slice(slash + 1) : part;
  const dot = base.lastIndexOf(".");
  if (dot < 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  try {
    return String(error);
  } catch {
    return "Unknown error";
  }
}

/**
 * Collects unique image part names used by a scene: background image first,
 * then picture nodes and shape image fills in document order, descending into
 * groups. Order is first appearance.
 */
export function collectImageParts(scene: SlideScene): string[] {
  const parts: string[] = [];
  const seen = new Set<string>();
  const add = (part: string): void => {
    if (seen.has(part)) return;
    seen.add(part);
    parts.push(part);
  };
  if (scene.background.image) add(scene.background.image.part);
  collectFromNodes(scene.nodes, add);
  return parts;
}

function collectFromNodes(nodes: readonly SceneNode[], add: (part: string) => void): void {
  for (const node of nodes) {
    if (node.kind === "picture") {
      add(node.image.part);
    } else if (node.kind === "shape") {
      if (node.imageFill) add(node.imageFill.part);
    } else if (node.kind === "group") {
      collectFromNodes(node.children, add);
    }
  }
}

function decodeWithImageElement(blob: Blob, part: string, mime: string): Promise<ImageResource> {
  return new Promise<ImageResource>((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    const cleanup = (): void => {
      img.onload = null;
      img.onerror = null;
      URL.revokeObjectURL(url);
    };
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      cleanup();
      if (width > 0 && height > 0) {
        resolve({ source: img, width, height });
      } else {
        reject(new Error(`Image part "${part}" decoded with zero dimensions`));
      }
    };
    img.onerror = () => {
      cleanup();
      reject(new Error(`Failed to decode image part "${part}" (${mime})`));
    };
    img.decoding = "async";
    img.src = url;
  });
}

export class ImageStore {
  readonly #pkg: OpcPackage;
  readonly #cache = new Map<string, ImageResource>();
  readonly #pending = new Map<string, Promise<ImageResource>>();

  constructor(pkg: OpcPackage) {
    this.#pkg = pkg;
  }

  /**
   * Loads (or retries loading) the given parts. Duplicate part names are
   * processed once; concurrent loads of the same part share one decode.
   * Already-cached parts are reported as loaded again. Never throws.
   */
  async load(parts: readonly string[]): Promise<ImageLoadResult> {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      if (seen.has(part)) continue;
      seen.add(part);
      unique.push(part);
    }
    const outcomes = await Promise.all(
      unique.map(async (part): Promise<ImageLoadFailure | null> => {
        try {
          await this.#loadOne(part);
          return null;
        } catch (error) {
          return { part, error: errorText(error) };
        }
      }),
    );
    const loaded: string[] = [];
    const failed: ImageLoadFailure[] = [];
    for (let i = 0; i < unique.length; i++) {
      const part = unique[i];
      const failure = outcomes[i];
      if (part === undefined) continue;
      if (failure) failed.push(failure);
      else loaded.push(part);
    }
    return { loaded, failed };
  }

  /** Loads every image referenced by the scene (background + picture nodes). */
  async loadScene(scene: SlideScene): Promise<ImageLoadResult> {
    return this.load(collectImageParts(scene));
  }

  get(part: string): ImageResource | undefined {
    return this.#cache.get(part);
  }

  has(part: string): boolean {
    return this.#cache.has(part);
  }

  /** Returns the unique subset of `parts` that is not loaded yet. */
  missing(parts: readonly string[]): string[] {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      if (seen.has(part) || this.#cache.has(part)) continue;
      seen.add(part);
      result.push(part);
    }
    return result;
  }

  #loadOne(part: string): Promise<ImageResource> {
    const cached = this.#cache.get(part);
    if (cached !== undefined) return Promise.resolve(cached);
    const pending = this.#pending.get(part);
    if (pending !== undefined) return pending;
    const promise = this.#decode(part).then(
      (resource) => {
        this.#cache.set(part, resource);
        this.#pending.delete(part);
        return resource;
      },
      (error: unknown) => {
        this.#pending.delete(part);
        throw error;
      },
    );
    this.#pending.set(part, promise);
    return promise;
  }

  async #decode(part: string): Promise<ImageResource> {
    const extension = extensionOf(part);
    const mime = MIME_BY_EXTENSION[extension];
    if (mime === undefined) {
      const label = extension === "" ? "unknown" : `".${extension}"`;
      throw new Error(`Unsupported image format ${label} for part "${part}"`);
    }
    const bytes = await this.#pkg.bytes(part);
    if (bytes.byteLength === 0) {
      throw new Error(`Image part "${part}" is empty`);
    }
    // Copy into a fresh Uint8Array so the BlobPart is backed by a plain
    // ArrayBuffer (safe across TS/runtime views over shared buffers).
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy], { type: mime });

    let bitmapError: unknown;
    if (typeof createImageBitmap === "function") {
      try {
        const bitmap = await createImageBitmap(blob);
        if (bitmap.width > 0 && bitmap.height > 0) {
          return { source: bitmap, width: bitmap.width, height: bitmap.height };
        }
        bitmap.close();
        bitmapError = new Error(`Image part "${part}" decoded with zero dimensions`);
      } catch (error) {
        bitmapError = error;
      }
    }

    if (
      typeof Image !== "undefined" &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      return await decodeWithImageElement(blob, part, mime);
    }

    if (bitmapError !== undefined) {
      throw new Error(`Failed to decode image part "${part}": ${errorText(bitmapError)}`);
    }
    throw new Error(`No browser image decoder available to decode image part "${part}"`);
  }
}
