/**
 * OOXML color resolution: theme scheme colors, color-map remapping and color
 * transforms (alpha, lumMod/lumOff, tint/shade, satMod/satOff, ...).
 */
import type { RGBA } from "./types.ts";
import { type XmlElement, attr, childNamed } from "../xml/parse.ts";
import { parseOoxmlNumber, parseOoxmlPercent } from "../xml/datatypes.ts";

export interface ColorContext {
  /** Theme scheme colors keyed by dk1/lt1/dk2/lt2/accent1..6/hlink/folHlink. */
  colors: Record<string, RGBA>;
  /** Effective color map: tx1 -> dk1, bg1 -> lt1, ... */
  clrMap: Record<string, string>;
}

export const BLACK: RGBA = { r: 0, g: 0, b: 0, a: 1 };
export const WHITE: RGBA = { r: 255, g: 255, b: 255, a: 1 };

export const DEFAULT_CLR_MAP: Readonly<Record<string, string>> = {
  bg1: "lt1",
  tx1: "dk1",
  bg2: "lt2",
  tx2: "dk2",
  accent1: "accent1",
  accent2: "accent2",
  accent3: "accent3",
  accent4: "accent4",
  accent5: "accent5",
  accent6: "accent6",
  hlink: "hlink",
  folHlink: "folHlink",
};

export const DEFAULT_THEME_COLORS: Readonly<Record<string, RGBA>> = {
  dk1: { r: 0, g: 0, b: 0, a: 1 },
  lt1: { r: 255, g: 255, b: 255, a: 1 },
  dk2: { r: 68, g: 84, b: 106, a: 1 },
  lt2: { r: 231, g: 230, b: 230, a: 1 },
  accent1: { r: 68, g: 114, b: 196, a: 1 },
  accent2: { r: 237, g: 125, b: 49, a: 1 },
  accent3: { r: 165, g: 165, b: 165, a: 1 },
  accent4: { r: 255, g: 192, b: 0, a: 1 },
  accent5: { r: 91, g: 155, b: 213, a: 1 },
  accent6: { r: 112, g: 173, b: 71, a: 1 },
  hlink: { r: 5, g: 99, b: 193, a: 1 },
  folHlink: { r: 149, g: 79, b: 114, a: 1 },
};

const COLOR_LOCALS = new Set(["srgbClr", "schemeClr", "sysClr", "prstClr", "scrgbClr", "hslClr"]);

const SYS_COLORS: Readonly<Record<string, string>> = {
  window: "FFFFFF",
  windowText: "000000",
  btnFace: "F0F0F0",
  btnText: "000000",
  btnHighlight: "FFFFFF",
  btnShadow: "808080",
  grayText: "808080",
  highlight: "0078D7",
  highlightText: "FFFFFF",
  captionText: "000000",
  menuText: "000000",
  infoText: "000000",
  infoBk: "FFFFE1",
  background: "FFFFFF",
  appWorkspace: "808080",
  activeCaption: "99B4D1",
  inactiveCaption: "BFCDDB",
  scrollBar: "C8C8C8",
};

const PRESET_COLORS: Readonly<Record<string, string>> = {
  black: "000000",
  white: "FFFFFF",
  red: "FF0000",
  green: "008000",
  blue: "0000FF",
  yellow: "FFFF00",
  gray: "808080",
  grey: "808080",
  silver: "C0C0C0",
  purple: "800080",
  cyan: "00FFFF",
  magenta: "FF00FF",
  orange: "FFA500",
  ltGray: "D3D3D3",
  dkGray: "A9A9A9",
  ltBlue: "ADD8E6",
  dkBlue: "00008B",
  medBlue: "0000CD",
  ltGreen: "90EE90",
  dkGreen: "006400",
  ltYellow: "FFFFE0",
  dkRed: "8B0000",
};

const HEX_RE = /^[0-9a-fA-F]+$/;

/** Parses "RRGGBB" (or "RGB") into an opaque RGBA. */
export function parseHexColor(hex: string): RGBA | undefined {
  let s = hex.trim();
  if (s.startsWith("#")) s = s.slice(1);
  if (!HEX_RE.test(s)) return undefined;
  if (s.length === 3) {
    const r = Number.parseInt(s.slice(0, 1).repeat(2), 16);
    const g = Number.parseInt(s.slice(1, 2).repeat(2), 16);
    const b = Number.parseInt(s.slice(2, 3).repeat(2), 16);
    return { r, g, b, a: 1 };
  }
  if (s.length !== 6) return undefined;
  const r = Number.parseInt(s.slice(0, 2), 16);
  const g = Number.parseInt(s.slice(2, 4), 16);
  const b = Number.parseInt(s.slice(4, 6), 16);
  return { r, g, b, a: 1 };
}

function num(value: string | undefined): number | undefined {
  return parseOoxmlNumber(value);
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

function clampByte(value: number): number {
  return Math.round(clamp(value, 0, 255));
}

/** RGB (0..255) -> HSL (h 0..1, s 0..1, l 0..1). */
export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

/** HSL (h 0..1, s 0..1, l 0..1) -> RGB (0..255). */
export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hh = ((h % 1) + 1) % 1;
  if (s <= 0) {
    const v = l * 255;
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hueToChannel = (t: number): number => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [hueToChannel(hh + 1 / 3) * 255, hueToChannel(hh) * 255, hueToChannel(hh - 1 / 3) * 255];
}

function isColorLocal(local: string): boolean {
  return COLOR_LOCALS.has(local);
}

/** First direct child element that is a DrawingML color element. */
export function findColorElement(parent: XmlElement | undefined): XmlElement | undefined {
  if (!parent) return undefined;
  for (const child of parent.children) {
    if (child.kind === "element" && isColorLocal(child.local)) return child;
  }
  return undefined;
}

/** Resolves a scheme color name through the effective color map. */
export function resolveSchemeColor(name: string, ctx: ColorContext, placeholderColor?: RGBA): RGBA {
  if (name === "phClr") {
    return placeholderColor ? { ...placeholderColor } : { r: 0, g: 0, b: 0, a: 1 };
  }
  const mapped = ctx.clrMap[name];
  const key = mapped ?? name;
  const found = ctx.colors[key] ?? ctx.colors[name];
  if (found) return { ...found };
  return { r: 0, g: 0, b: 0, a: 1 };
}

/** Base color of a color element, before transformations. */
function baseColorOf(el: XmlElement, ctx: ColorContext, placeholderColor?: RGBA): RGBA | undefined {
  switch (el.local) {
    case "srgbClr":
      return parseHexColor(attr(el, "val") ?? "");
    case "schemeClr": {
      const val = attr(el, "val");
      if (!val) return undefined;
      return resolveSchemeColor(val, ctx, placeholderColor);
    }
    case "sysClr": {
      const last = attr(el, "lastClr");
      if (last) {
        const parsed = parseHexColor(last);
        if (parsed) return parsed;
      }
      const val = attr(el, "val");
      if (val !== undefined) {
        const mapped = SYS_COLORS[val];
        if (mapped) {
          const parsed = parseHexColor(mapped);
          if (parsed) return parsed;
        }
      }
      return { r: 0, g: 0, b: 0, a: 1 };
    }
    case "prstClr": {
      const val = attr(el, "val");
      if (val !== undefined) {
        const mapped = PRESET_COLORS[val];
        if (mapped) {
          const parsed = parseHexColor(mapped);
          if (parsed) return parsed;
        }
      }
      return { r: 0, g: 0, b: 0, a: 1 };
    }
    case "scrgbClr": {
      const r = parseOoxmlPercent(attr(el, "r")) ?? 0;
      const g = parseOoxmlPercent(attr(el, "g")) ?? 0;
      const b = parseOoxmlPercent(attr(el, "b")) ?? 0;
      // scRGB is linear; approximate with a gamma 2.2 encode to sRGB.
      const enc = (v: number) => Math.pow(clamp(v, 0, 1), 1 / 2.2) * 255;
      return { r: enc(r), g: enc(g), b: enc(b), a: 1 };
    }
    case "hslClr": {
      const hue = (num(attr(el, "hue")) ?? 0) / 21600000;
      const sat = parseOoxmlPercent(attr(el, "sat")) ?? 0;
      const lum = parseOoxmlPercent(attr(el, "lum")) ?? 0;
      const [r, g, b] = hslToRgb(hue, sat, lum);
      return { r, g, b, a: 1 };
    }
    default:
      return undefined;
  }
}

/**
 * Resolves a DrawingML color element (srgbClr/schemeClr/sysClr/...) plus its
 * transform children (alpha, lumMod/lumOff, tint/shade, satMod/...) to RGBA.
 */
export function resolveColorElement(
  el: XmlElement | undefined,
  ctx: ColorContext,
  placeholderColor?: RGBA,
): RGBA | undefined {
  if (!el) return undefined;
  const base = baseColorOf(el, ctx, placeholderColor);
  if (!base) return undefined;

  let r = base.r;
  let g = base.g;
  let b = base.b;
  let a = base.a;

  for (const child of el.children) {
    if (child.kind !== "element") continue;
    const rawVal = attr(child, "val");
    const factor = (): number | undefined => parseOoxmlPercent(rawVal);
    switch (child.local) {
      case "alpha":
      case "alphaMod": {
        const f = factor();
        if (f !== undefined) a = clamp(a * f, 0, 1);
        break;
      }
      case "alphaOff": {
        const f = factor();
        if (f !== undefined) a = clamp(a + f, 0, 1);
        break;
      }
      case "lumMod": {
        const f = factor();
        if (f === undefined) break;
        const [h, s, l] = rgbToHsl(r, g, b);
        const [nr, ng, nb] = hslToRgb(h, s, clamp(l * f, 0, 1));
        r = nr;
        g = ng;
        b = nb;
        break;
      }
      case "lumOff": {
        const f = factor();
        if (f === undefined) break;
        const [h, s, l] = rgbToHsl(r, g, b);
        const [nr, ng, nb] = hslToRgb(h, s, clamp(l + f, 0, 1));
        r = nr;
        g = ng;
        b = nb;
        break;
      }
      case "satMod": {
        const f = factor();
        if (f === undefined) break;
        const [h, s, l] = rgbToHsl(r, g, b);
        const [nr, ng, nb] = hslToRgb(h, clamp(s * f, 0, 1), l);
        r = nr;
        g = ng;
        b = nb;
        break;
      }
      case "satOff": {
        const f = factor();
        if (f === undefined) break;
        const [h, s, l] = rgbToHsl(r, g, b);
        const [nr, ng, nb] = hslToRgb(h, clamp(s + f, 0, 1), l);
        r = nr;
        g = ng;
        b = nb;
        break;
      }
      case "hueMod": {
        const f = factor();
        if (f === undefined) break;
        const [h, s, l] = rgbToHsl(r, g, b);
        const [nr, ng, nb] = hslToRgb(h * f, s, l);
        r = nr;
        g = ng;
        b = nb;
        break;
      }
      case "hueOff": {
        const angle = parseOoxmlNumber(rawVal);
        if (angle === undefined) break;
        const [h, s, l] = rgbToHsl(r, g, b);
        const [nr, ng, nb] = hslToRgb(h + angle / 60000 / 360, s, l);
        r = nr;
        g = ng;
        b = nb;
        break;
      }
      case "tint": {
        const f = factor();
        if (f === undefined) break;
        r = r * f + 255 * (1 - f);
        g = g * f + 255 * (1 - f);
        b = b * f + 255 * (1 - f);
        break;
      }
      case "shade": {
        const f = factor();
        if (f === undefined) break;
        r *= f;
        g *= f;
        b *= f;
        break;
      }
      case "redMod": {
        const f = factor();
        if (f !== undefined) r *= f;
        break;
      }
      case "redOff": {
        const f = factor();
        if (f !== undefined) r += f * 255;
        break;
      }
      case "greenMod": {
        const f = factor();
        if (f !== undefined) g *= f;
        break;
      }
      case "greenOff": {
        const f = factor();
        if (f !== undefined) g += f * 255;
        break;
      }
      case "blueMod": {
        const f = factor();
        if (f !== undefined) b *= f;
        break;
      }
      case "blueOff": {
        const f = factor();
        if (f !== undefined) b += f * 255;
        break;
      }
      case "gray": {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray;
        g = gray;
        b = gray;
        break;
      }
      case "inv":
      case "comp":
        r = 255 - r;
        g = 255 - g;
        b = 255 - b;
        break;
      case "gamma":
        r = Math.pow(clamp(r, 0, 255) / 255, 1 / 2.2) * 255;
        g = Math.pow(clamp(g, 0, 255) / 255, 1 / 2.2) * 255;
        b = Math.pow(clamp(b, 0, 255) / 255, 1 / 2.2) * 255;
        break;
      case "invGamma":
        r = Math.pow(clamp(r, 0, 255) / 255, 2.2) * 255;
        g = Math.pow(clamp(g, 0, 255) / 255, 2.2) * 255;
        b = Math.pow(clamp(b, 0, 255) / 255, 2.2) * 255;
        break;
      default:
        break;
    }
  }

  return { r: clampByte(r), g: clampByte(g), b: clampByte(b), a: clamp(a, 0, 1) };
}

/**
 * Resolves the first color inside a wrapper element: either a solidFill's
 * color child, or a direct color element child (fillRef/lnRef/bgRef/buClr).
 */
export function resolveColorContainer(
  container: XmlElement | undefined,
  ctx: ColorContext,
  placeholderColor?: RGBA,
): RGBA | undefined {
  if (!container) return undefined;
  const solid = childNamed(container, "solidFill");
  if (solid) {
    const el = findColorElement(solid);
    if (el) return resolveColorElement(el, ctx, placeholderColor);
  }
  const direct = findColorElement(container);
  if (direct) return resolveColorElement(direct, ctx, placeholderColor);
  return undefined;
}
