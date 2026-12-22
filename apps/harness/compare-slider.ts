export interface CompareSliderElements {
  root: HTMLElement;
  before: HTMLElement;
  after: HTMLElement;
  handle: HTMLElement;
  labels?: HTMLElement[];
}

export interface CompareSliderOptions {
  defaultValue?: number;
  step?: number;
  onChange?: (value: number) => void;
}

const PAGE_KEYS = new Set(["PageUp", "PageDown"]);
const ARROW_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Vanilla implementation of Dice UI's CompareSlider behaviour (Base UI version):
 * pointer-drag/click with pointer capture, keyboard arrows/PageUp/PageDown/
 * Shift+arrows/Home/End, before/after clip-path layers and a handle positioned
 * at the compare value. `after` is revealed on the left, `before` on the right.
 */
export class CompareSlider {
  private readonly root: HTMLElement;
  private readonly before: HTMLElement;
  private readonly after: HTMLElement;
  private readonly handle: HTMLElement;
  private readonly labels: readonly HTMLElement[];
  private readonly step: number;
  private readonly onChange: ((value: number) => void) | undefined;

  private currentValue: number;
  private referenceVisible = false;
  private enabled = true;
  private dragging = false;

  constructor(elements: CompareSliderElements, options: CompareSliderOptions = {}) {
    this.root = elements.root;
    this.before = elements.before;
    this.after = elements.after;
    this.handle = elements.handle;
    this.labels = elements.labels ?? [];
    this.step = options.step ?? 1;
    this.onChange = options.onChange;
    this.currentValue = clamp(options.defaultValue ?? 50, 0, 100);

    this.root.setAttribute("role", "slider");
    this.root.setAttribute("aria-orientation", "horizontal");
    this.root.setAttribute("aria-valuemin", "0");
    this.root.setAttribute("aria-valuemax", "100");
    this.root.setAttribute("aria-label", "Compare our render with the reference");
    this.root.tabIndex = 0;

    this.root.addEventListener("pointerdown", this.onPointerDown);
    this.root.addEventListener("pointermove", this.onPointerMove);
    this.root.addEventListener("pointerup", this.onPointerEnd);
    this.root.addEventListener("pointercancel", this.onPointerEnd);
    this.root.addEventListener("dragstart", this.onDragStart);
    this.root.addEventListener("keydown", this.onKeyDown);

    this.update();
  }

  get value(): number {
    return this.currentValue;
  }

  setValue(next: number, emit = true): void {
    const clamped = clamp(next, 0, 100);
    if (Object.is(clamped, this.currentValue)) {
      this.update();
      return;
    }
    this.currentValue = clamped;
    this.update();
    if (emit) this.onChange?.(clamped);
  }

  setHasReference(visible: boolean): void {
    if (this.referenceVisible === visible) {
      this.update();
      return;
    }
    this.referenceVisible = visible;
    this.update();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.dragging = false;
    this.root.tabIndex = enabled && this.referenceVisible ? 0 : -1;
    this.update();
  }

  private setValueFromPointer(event: PointerEvent): void {
    const rect = this.root.getBoundingClientRect();
    if (rect.width <= 0) return;
    const percentage = ((event.clientX - rect.left) / rect.width) * 100;
    this.setValue(clamp(percentage, 0, 100));
  }

  private onPointerDown = (event: PointerEvent): void => {
    if (!this.enabled || !this.referenceVisible || event.button !== 0) return;
    event.preventDefault();
    this.root.focus({ preventScroll: true });
    try {
      this.root.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture can fail for synthetic events; dragging still works.
    }
    this.dragging = true;
    this.root.classList.add("dragging");
    this.setValueFromPointer(event);
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (!this.dragging) return;
    event.preventDefault();
    this.setValueFromPointer(event);
  };

  private onPointerEnd = (event: PointerEvent): void => {
    if (!this.dragging) return;
    this.dragging = false;
    this.root.classList.remove("dragging");
    try {
      if (this.root.hasPointerCapture(event.pointerId)) {
        this.root.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ignore
    }
  };

  private onDragStart = (event: DragEvent): void => {
    if (this.dragging) event.preventDefault();
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    if (!this.enabled || !this.referenceVisible) return;
    const key = event.key;
    let next: number | null = null;
    if (key === "Home") {
      next = 0;
    } else if (key === "End") {
      next = 100;
    } else if (ARROW_KEYS.has(key) || PAGE_KEYS.has(key)) {
      const isPage = PAGE_KEYS.has(key);
      const isSkip = isPage || event.shiftKey;
      const multiplier = isSkip ? 10 : 1;
      const isDecrease = key === "ArrowLeft" || key === "ArrowUp" || key === "PageUp";
      const direction = isDecrease ? -1 : 1;
      next = clamp(this.currentValue + this.step * multiplier * direction, 0, 100);
    }
    if (next === null) return;
    event.preventDefault();
    this.setValue(next);
  };

  private update(): void {
    const value = this.currentValue;
    this.root.setAttribute("aria-valuenow", String(Math.round(value)));
    this.root.classList.toggle("no-reference", !this.referenceVisible);
    this.root.classList.toggle("disabled", !this.enabled);
    if (!this.enabled || !this.referenceVisible) {
      this.root.setAttribute("aria-disabled", "true");
    } else {
      this.root.removeAttribute("aria-disabled");
    }

    if (!this.referenceVisible) {
      this.after.style.clipPath = "none";
      this.before.style.visibility = "hidden";
      this.handle.style.visibility = "hidden";
      for (const label of this.labels) label.style.visibility = "hidden";
      return;
    }

    this.before.style.visibility = "visible";
    this.handle.style.visibility = "visible";
    for (const label of this.labels) label.style.visibility = "visible";
    // Match Dice UI's CompareSliderBefore / After clip paths:
    // before (reference) is clipped from the left at value%, after (ours)
    // is clipped from the right at (100 - value)%.
    this.before.style.clipPath = `inset(0 0 0 ${value}%)`;
    this.after.style.clipPath = `inset(0 ${100 - value}% 0 0)`;
    this.handle.style.left = `${value}%`;
    this.handle.style.transform = "translateX(-50%)";
  }
}
