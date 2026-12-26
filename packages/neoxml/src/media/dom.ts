/**
 * Optional DOM playback adapter for extracted media cues.
 *
 * Imported only by browser-oriented entry points; nothing here touches DOM
 * globals at module evaluation time. Element creation and object-URL helpers
 * are injectable so the store can be tested headlessly.
 */
import type { OpcPackage } from "../opc/package.ts";
import {
  mediaAt,
  type ActiveMediaCue,
  type SlideMediaCue,
} from "./media.ts";

export interface DomMediaStoreOptions {
  /** Injectable media element factory (defaults to document.createElement). */
  createElement?: (kind: "video" | "audio") => HTMLMediaElement;
  /** Optional fallback base URL used when object URLs are unavailable. */
  baseHref?: string;
  /** Injectable Blob URL factory (defaults to URL.createObjectURL). */
  createObjectURL?: (blob: Blob) => string;
  /** Injectable Blob URL revoker (defaults to URL.revokeObjectURL). */
  revokeObjectURL?: (url: string) => void;
  /** Seek when |element.currentTime - desired| exceeds this (default 250ms). */
  driftThresholdMs?: number;
}

interface PreparedMedia {
  cue: SlideMediaCue;
  element: HTMLMediaElement;
  url: string;
  revokeUrl?: () => void;
  posterUrl?: string;
  revokePoster?: () => void;
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class DomMediaStore {
  readonly #pkg: OpcPackage;
  readonly #options: DomMediaStoreOptions;
  readonly #driftThresholdSec: number;
  readonly #prepared = new Map<string, PreparedMedia>();

  constructor(pkg: OpcPackage, options: DomMediaStoreOptions = {}) {
    this.#pkg = pkg;
    this.#options = options;
    const thresholdMs = options.driftThresholdMs ?? 250;
    this.#driftThresholdSec =
      Number.isFinite(thresholdMs) && thresholdMs >= 0 ? thresholdMs / 1000 : 0.25;
  }

  async prepare(
    cues: readonly SlideMediaCue[],
  ): Promise<{ prepared: number; failed: { id: string; error: string }[] }> {
    const failed: { id: string; error: string }[] = [];
    let prepared = 0;

    for (const cue of cues) {
      let url: string | undefined;
      let revokeUrl: (() => void) | undefined;
      let posterUrl: string | undefined;
      let revokePoster: (() => void) | undefined;
      try {
        if (this.#prepared.has(cue.id)) {
          const previous = this.#prepared.get(cue.id);
          if (previous) this.#disposeRecord(previous);
          this.#prepared.delete(cue.id);
        }

        const bytes = await this.#pkg.bytes(cue.partName);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const blob = new Blob([copy as unknown as BlobPart], {
          type: cue.contentType ?? "",
        });
        const mediaUrl = this.#makeUrl(blob, cue.partName);
        url = mediaUrl.url;
        revokeUrl = mediaUrl.revoke;

        const element = this.#createElement(cue.kind);
        element.src = url;
        element.preload = "auto";
        element.loop = cue.loop === true;
        if (cue.volume !== undefined) {
          try {
            element.volume = clampVolume(cue.volume);
          } catch {
            // Ignore invalid volume writes on partially constructed elements.
          }
        }

        if (cue.posterPart) {
          try {
            const posterBytes = await this.#pkg.bytes(cue.posterPart);
            const posterCopy = new Uint8Array(posterBytes.byteLength);
            posterCopy.set(posterBytes);
            const posterBlob = new Blob([posterCopy as unknown as BlobPart]);
            const createdPoster = this.#makeUrl(posterBlob, cue.posterPart);
            posterUrl = createdPoster.url;
            revokePoster = createdPoster.revoke;
            (element as HTMLVideoElement).poster = posterUrl;
          } catch {
            // Poster failure is non-fatal; the media itself still plays.
            if (posterUrl && revokePoster) revokePoster();
            posterUrl = undefined;
            revokePoster = undefined;
          }
        }

        const record: PreparedMedia = {
          cue,
          element,
          url,
        };
        if (revokeUrl) record.revokeUrl = revokeUrl;
        if (posterUrl) record.posterUrl = posterUrl;
        if (revokePoster) record.revokePoster = revokePoster;
        this.#prepared.set(cue.id, record);
        prepared++;
      } catch (err) {
        if (url && revokeUrl) revokeUrl();
        if (posterUrl && revokePoster) revokePoster();
        failed.push({ id: cue.id, error: errorMessage(err) });
      }
    }

    return { prepared, failed };
  }

  sync(
    cues: readonly SlideMediaCue[],
    timeMs: number,
    options: { playing?: boolean; muted?: boolean } = {},
  ): ActiveMediaCue[] {
    const active = mediaAt(cues, timeMs);
    const activeById = new Map<string, ActiveMediaCue>();
    for (const entry of active) activeById.set(entry.cue.id, entry);
    const timelinePlaying = options.playing !== false;
    const muted = options.muted === true;

    for (const [id, record] of this.#prepared) {
      const entry = activeById.get(id);
      const element = record.element;
      try {
        element.muted = muted;
      } catch {
        // Ignore muted writes rejected by the element.
      }
      if (!entry) {
        this.#pause(element);
        continue;
      }

      const cue = entry.cue;
      try {
        element.loop = cue.loop === true;
      } catch {
        // Ignore read-only/locked properties on custom element fakes.
      }
      try {
        element.volume = clampVolume(entry.volume);
      } catch {
        // Ignore volume writes that are rejected by the element.
      }

      const trimStartMs =
        cue.trimStartMs !== undefined && Number.isFinite(cue.trimStartMs)
          ? Math.max(0, cue.trimStartMs)
          : 0;
      const desiredSec = Math.max(
        0,
        (trimStartMs + entry.localTimeMs) / 1000,
      );
      const current =
        typeof element.currentTime === "number" ? element.currentTime : NaN;
      if (
        !Number.isFinite(current) ||
        Math.abs(current - desiredSec) > this.#driftThresholdSec
      ) {
        try {
          element.currentTime = desiredSec;
        } catch {
          // Seeking before metadata is ready can throw; retry on a later sync.
        }
      }

      const shouldPlay =
        timelinePlaying && entry.playing && !entry.ended;
      if (shouldPlay) {
        if (element.paused) this.#play(element);
      } else {
        this.#pause(element);
      }
    }

    return active;
  }

  dispose(): void {
    for (const record of this.#prepared.values()) {
      this.#disposeRecord(record);
    }
    this.#prepared.clear();
  }

  #createElement(kind: "video" | "audio"): HTMLMediaElement {
    if (this.#options.createElement) {
      return this.#options.createElement(kind);
    }
    if (
      typeof document !== "undefined" &&
      typeof document.createElement === "function"
    ) {
      return document.createElement(kind);
    }
    throw new Error(
      "DomMediaStore requires options.createElement or a DOM document",
    );
  }

  #makeUrl(
    blob: Blob,
    partName: string,
  ): { url: string; revoke?: () => void } {
    const create = this.#options.createObjectURL;
    if (create) {
      const url = create(blob);
      const revoke = this.#options.revokeObjectURL;
      return revoke ? { url, revoke: () => revoke(url) } : { url };
    }
    if (
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      const url = URL.createObjectURL(blob);
      const revoke =
        typeof URL.revokeObjectURL === "function"
          ? () => URL.revokeObjectURL(url)
          : undefined;
      return revoke ? { url, revoke } : { url };
    }
    if (this.#options.baseHref) {
      return { url: new URL(partName, this.#options.baseHref).href };
    }
    throw new Error(
      "No object URL support; provide createObjectURL or baseHref",
    );
  }

  #play(element: HTMLMediaElement): void {
    try {
      const result = element.play();
      if (
        result &&
        typeof (result as Promise<void>).catch === "function"
      ) {
        (result as Promise<void>).catch(() => {
          // Autoplay / policy rejection: keep the poster/frame and retry later.
        });
      }
    } catch {
      // Synchronous play failure is non-fatal.
    }
  }

  #pause(element: HTMLMediaElement): void {
    if (!element.paused) {
      try {
        element.pause();
      } catch {
        // Non-fatal.
      }
    }
  }

  #disposeRecord(record: PreparedMedia): void {
    this.#pause(record.element);
    try {
      if (typeof record.element.removeAttribute === "function") {
        record.element.removeAttribute("src");
      }
    } catch {
      // Non-fatal.
    }
    if (record.revokePoster) {
      try {
        record.revokePoster();
      } catch {
        // Non-fatal.
      }
    }
    if (record.revokeUrl) {
      try {
        record.revokeUrl();
      } catch {
        // Non-fatal.
      }
    }
  }
}
