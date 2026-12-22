import Moveable from "moveable";
import type {
  OnDrag,
  OnDragEnd,
  OnResize,
  OnResizeEnd,
  OnRotate,
  OnRotateEnd,
} from "moveable";
import type {
  EditableDocument,
  NodeTransformPatch,
} from "../../packages/neoxml/src/edit/document.ts";
import type { SceneNode, SceneTransform, SlideScene } from "../../packages/neoxml/src/scene/types.ts";

export interface EditorHost {
  getDocument(): EditableDocument | undefined;
  getScene(): SlideScene | undefined;
  getSlideIndex(): number;
  onSceneChanged(scene: SlideScene, reason: "preview" | "commit" | "undo" | "redo"): void;
  onStatus(message: string): void;
}

export interface EditorSelectionInfo {
  id: string;
  name: string;
  kind: string;
  transform: SceneTransform;
}

export interface ProxyRect {
  /** Viewport (client) coordinates of the proxy box. */
  left: number;
  top: number;
  width: number;
  height: number;
  rotation: number;
  scene: SceneTransform;
}

interface GestureState {
  id: string;
  slideIndex: number;
  start: SceneTransform;
  patch: NodeTransformPatch | null;
}

export class EditorOverlay {
  private readonly host: EditorHost;
  private readonly stage: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly layer: HTMLDivElement;
  private readonly proxy: HTMLDivElement;
  private readonly moveable: Moveable;

  private enabled = false;
  private selectedId: string | null = null;
  private gesture: GestureState | null = null;
  private pointerDown = false;

  constructor(host: EditorHost, stage: HTMLElement, canvas: HTMLCanvasElement) {
    this.host = host;
    this.stage = stage;
    this.canvas = canvas;

    const layer = document.createElement("div");
    layer.className = "edit-layer";
    layer.dataset.testid = "edit-layer";
    stage.append(layer);
    this.layer = layer;

    const proxy = document.createElement("div");
    proxy.className = "edit-proxy";
    proxy.dataset.testid = "edit-proxy";
    layer.append(proxy);
    this.proxy = proxy;

    this.moveable = new Moveable(layer, {
      target: null,
      container: layer,
      draggable: true,
      resizable: true,
      rotatable: true,
      origin: false,
      keepRatio: false,
      edge: false,
      throttleDrag: 0,
      throttleResize: 0,
      throttleRotate: 0,
    });

    this.moveable.on("dragStart", () => {
      this.beginGesture();
    });
    this.moveable.on("drag", (e: OnDrag) => {
      const gesture = this.beginGesture();
      if (!gesture) return;
      const s = this.scaleFactor();
      const dragX = e.dist[0] ?? 0;
      const dragY = e.dist[1] ?? 0;
      const patch: NodeTransformPatch = {
        x: gesture.start.x + dragX / s,
        y: gesture.start.y + dragY / s,
        rotation: gesture.start.rotation,
        width: gesture.start.width,
        height: gesture.start.height,
      };
      gesture.patch = patch;
      this.applyPreview(patch);
      // Keep the DOM proxy under the pointer without fighting Moveable's
      // drag-start datas (left/top stay put; translate carries the delta).
      this.proxy.style.transform = `translate(${dragX}px, ${dragY}px) rotate(${gesture.start.rotation}deg)`;
    });
    this.moveable.on("dragEnd", (e: OnDragEnd) => {
      void this.endGesture(e.isDrag);
    });

    this.moveable.on("resizeStart", () => {
      this.beginGesture();
    });
    this.moveable.on("resize", (e: OnResize) => {
      const gesture = this.beginGesture();
      if (!gesture) return;
      const s = this.scaleFactor();
      const dragDist = e.drag?.dist ?? [0, 0];
      const dragDistX = dragDist[0] ?? 0;
      const dragDistY = dragDist[1] ?? 0;
      const patch: NodeTransformPatch = {
        x: gesture.start.x + dragDistX / s,
        y: gesture.start.y + dragDistY / s,
        width: Math.max(1, e.width / s),
        height: Math.max(1, e.height / s),
        rotation: gesture.start.rotation,
      };
      gesture.patch = patch;
      this.applyPreview(patch);
      this.proxy.style.width = `${Math.max(1, e.width)}px`;
      this.proxy.style.height = `${Math.max(1, e.height)}px`;
      this.proxy.style.transform = `translate(${dragDistX}px, ${dragDistY}px) rotate(${gesture.start.rotation}deg)`;
    });
    this.moveable.on("resizeEnd", (e: OnResizeEnd) => {
      void this.endGesture(e.isDrag);
    });

    this.moveable.on("rotateStart", () => {
      this.beginGesture();
    });
    this.moveable.on("rotate", (e: OnRotate) => {
      const gesture = this.beginGesture();
      if (!gesture) return;
      const patch: NodeTransformPatch = {
        x: gesture.start.x,
        y: gesture.start.y,
        width: gesture.start.width,
        height: gesture.start.height,
        rotation: gesture.start.rotation + e.dist,
      };
      gesture.patch = patch;
      this.applyPreview(patch);
      this.proxy.style.transform = `rotate(${patch.rotation}deg)`;
    });
    this.moveable.on("rotateEnd", (e: OnRotateEnd) => {
      void this.endGesture(e.isDrag);
    });

    canvas.addEventListener("pointerdown", this.handlePointerDown);
    window.addEventListener("keydown", this.handleKeyDown);
    window.addEventListener("resize", this.handleResize);
  }

  private handleResize = (): void => {
    if (!this.enabled) return;
    this.syncToScene();
  };

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (!this.enabled) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
    ) {
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) void this.redo();
      else void this.undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      void this.redo();
      return;
    }
    if (e.key === "Escape") {
      this.clearSelection();
    }
  };

  private handlePointerDown = (e: PointerEvent): void => {
    if (!this.enabled || e.button !== 0) return;
    const doc = this.host.getDocument();
    const scene = this.host.getScene();
    if (!doc || !scene) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const sx = ((e.clientX - rect.left) / rect.width) * scene.width;
    const sy = ((e.clientY - rect.top) / rect.height) * scene.height;
    const slide = this.host.getSlideIndex();
    void doc
      .hitTest(slide, sx, sy)
      .then((hit) => {
        if (!this.enabled) return;
        if (!hit) {
          this.clearSelection();
          return;
        }
        // Phase 1 edits top-level nodes; a hit inside a group selects the
        // group as a whole (its top-level ancestor).
        const topLevel = hit.path[0];
        if (!topLevel) {
          this.clearSelection();
          return;
        }
        this.selectById(topLevel.id);
      })
      .catch((err) => {
        this.host.onStatus(`Select failed: ${err instanceof Error ? err.message : String(err)}`);
      });
  };

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.layer.classList.toggle("active", enabled);
    if (!enabled) {
      this.clearSelection();
    } else {
      this.host.onStatus("Edit mode: click a shape to select; drag / resize / rotate handles; Ctrl+Z undo");
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private scaleFactor(): number {
    const scene = this.host.getScene();
    if (!scene || this.layer.clientWidth <= 0) return 1;
    return this.layer.clientWidth / scene.width;
  }

  private findTopLevelNode(scene: SlideScene | undefined, id: string): SceneNode | undefined {
    if (!scene) return undefined;
    return scene.nodes.find((n) => n.id === id);
  }

  selectById(id: string): boolean {
    const scene = this.host.getScene();
    const node = this.findTopLevelNode(scene, id);
    if (!node) return false;
    this.selectedId = id;
    this.styleProxyFromTransform(node.transform);
    this.moveable.target = this.proxy;
    this.moveable.updateRect();
    this.host.onStatus(`Selected ${node.kind} "${node.name || node.id}" (id ${node.id})`);
    return true;
  }

  async selectAt(x: number, y: number): Promise<EditorSelectionInfo | null> {
    const doc = this.host.getDocument();
    if (!doc) return null;
    const slide = this.host.getSlideIndex();
    const hit = await doc.hitTest(slide, x, y);
    if (!hit) {
      this.clearSelection();
      return null;
    }
    const topLevel = hit.path[0];
    if (!topLevel || !this.selectById(topLevel.id)) {
      this.clearSelection();
      return null;
    }
    return this.getSelection();
  }

  clearSelection(): void {
    this.selectedId = null;
    this.gesture = null;
    this.moveable.target = null;
    this.proxy.style.display = "none";
    this.proxy.removeAttribute("style");
    this.proxy.style.display = "none";
  }

  getSelection(): EditorSelectionInfo | null {
    if (!this.selectedId) return null;
    const scene = this.host.getScene();
    const node = this.findTopLevelNode(scene, this.selectedId);
    if (!node) return null;
    return {
      id: node.id,
      name: node.name,
      kind: node.kind,
      transform: { ...node.transform },
    };
  }

  /** Re-sync the proxy box with the current scene (e.g. after undo/redo/commit). */
  syncToScene(): void {
    if (!this.selectedId) return;
    const scene = this.host.getScene();
    const node = this.findTopLevelNode(scene, this.selectedId);
    if (!node) {
      this.clearSelection();
      return;
    }
    this.styleProxyFromTransform(node.transform);
    this.moveable.updateRect();
  }

  private styleProxyFromTransform(transform: SceneTransform): void {
    const s = this.scaleFactor();
    this.proxy.style.display = "block";
    this.proxy.style.left = `${transform.x * s}px`;
    this.proxy.style.top = `${transform.y * s}px`;
    this.proxy.style.width = `${transform.width * s}px`;
    this.proxy.style.height = `${transform.height * s}px`;
    this.proxy.style.transform = `rotate(${transform.rotation}deg)`;
    this.proxy.style.transformOrigin = "center center";
  }

  private beginGesture(): GestureState | null {
    if (this.gesture) return this.gesture;
    if (!this.enabled || !this.selectedId) return null;
    const scene = this.host.getScene();
    const node = this.findTopLevelNode(scene, this.selectedId);
    if (!node) return null;
    this.gesture = {
      id: node.id,
      slideIndex: this.host.getSlideIndex(),
      start: { ...node.transform },
      patch: null,
    };
    return this.gesture;
  }

  private applyPreview(patch: NodeTransformPatch): void {
    const doc = this.host.getDocument();
    if (!doc || !this.selectedId) return;
    const scene = doc.previewTransform(this.host.getSlideIndex(), this.selectedId, patch);
    this.host.onSceneChanged(scene, "preview");
  }

  private async endGesture(isDrag: boolean): Promise<void> {
    const gesture = this.gesture;
    this.gesture = null;
    if (!isDrag || !gesture || !gesture.patch) {
      this.syncToScene();
      return;
    }
    const patch = { ...gesture.patch };
    const doc = this.host.getDocument();
    if (!doc) return;
    try {
      const scene = await doc.updateNodeTransform(gesture.slideIndex, gesture.id, patch);
      this.host.onSceneChanged(scene, "commit");
      this.syncToScene();
      const sel = this.getSelection();
      if (sel) {
        this.host.onStatus(
          `Updated "${sel.name || sel.id}": x=${sel.transform.x.toFixed(1)} y=${sel.transform.y.toFixed(1)} w=${sel.transform.width.toFixed(1)} h=${sel.transform.height.toFixed(1)} rot=${sel.transform.rotation.toFixed(1)}°`,
        );
      }
    } catch (err) {
      this.host.onStatus(`Edit failed: ${err instanceof Error ? err.message : String(err)}`);
      this.syncToScene();
    }
  }

  private async commitPatch(patch: NodeTransformPatch): Promise<void> {
    const doc = this.host.getDocument();
    const id = this.selectedId;
    if (!doc || !id) return;
    const slide = this.host.getSlideIndex();
    const scene = await doc.updateNodeTransform(slide, id, patch);
    this.host.onSceneChanged(scene, "commit");
    this.syncToScene();
  }

  async moveSelected(dx: number, dy: number): Promise<void> {
    const sel = this.getSelection();
    if (!sel) return;
    await this.commitPatch({ x: sel.transform.x + dx, y: sel.transform.y + dy });
  }

  async updateSelected(patch: NodeTransformPatch): Promise<void> {
    if (!this.selectedId) return;
    await this.commitPatch(patch);
  }

  previewSelected(patch: NodeTransformPatch): void {
    if (!this.selectedId) return;
    this.applyPreview(patch);
    const scene = this.host.getScene();
    const node = this.findTopLevelNode(scene, this.selectedId);
    if (node) {
      this.styleProxyFromTransform(node.transform);
      this.moveable.updateRect();
    }
  }

  async undo(): Promise<boolean> {
    const doc = this.host.getDocument();
    if (!doc) return false;
    const slide = this.host.getSlideIndex();
    const scene = await doc.undo(slide);
    if (!scene) {
      this.host.onStatus("Nothing to undo");
      return false;
    }
    this.host.onSceneChanged(scene, "undo");
    this.syncToScene();
    this.host.onStatus("Undo");
    return true;
  }

  async redo(): Promise<boolean> {
    const doc = this.host.getDocument();
    if (!doc) return false;
    const slide = this.host.getSlideIndex();
    const scene = await doc.redo(slide);
    if (!scene) {
      this.host.onStatus("Nothing to redo");
      return false;
    }
    this.host.onSceneChanged(scene, "redo");
    this.syncToScene();
    this.host.onStatus("Redo");
    return true;
  }

  getProxyRect(): ProxyRect | null {
    if (!this.selectedId) return null;
    const sel = this.getSelection();
    if (!sel) return null;
    const rect = this.proxy.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      rotation: sel.transform.rotation,
      scene: sel.transform,
    };
  }

  destroy(): void {
    this.clearSelection();
    this.moveable.destroy();
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    window.removeEventListener("keydown", this.handleKeyDown);
    window.removeEventListener("resize", this.handleResize);
    this.layer.remove();
  }
}
