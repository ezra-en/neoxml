/**
 * Shared OOXML datatype normalisation helpers.
 *
 * ISO/IEC 29500 Strict uses string percentages such as "50%" where
 * Transitional uses integers in 1/1000ths of a percent (100000 = 100%).
 * The helpers here accept both forms and return `undefined` for malformed
 * input so callers can report a diagnostic instead of silently turning the
 * value into NaN/0.
 */

const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Trims and parses an OOXML decimal/float lexical value. */
export function parseOoxmlNumber(raw: string | undefined | null): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "indefinite") {
    return undefined;
  }
  if (!DECIMAL_RE.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

/** Parses an integer-valued OOXML attribute (truncating float forms). */
export function parseOoxmlInteger(raw: string | undefined | null): number | undefined {
  const n = parseOoxmlNumber(raw);
  return n === undefined ? undefined : Math.trunc(n);
}

/**
 * Parses ST_Percentage / ST_FixedPercentage / ST_PositiveFixedPercentage and
 * related types into a 0..1 fraction (not clamped).
 *
 * - Strict/ISO: "50%" -> 0.5, "-12.5%" -> -0.125
 * - Transitional: "50000" -> 0.5 (units of 1/100000)
 *
 * Returns undefined for malformed input.
 */
export function parseOoxmlPercent(raw: string | undefined | null): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (trimmed.endsWith("%")) {
    const n = parseOoxmlNumber(trimmed.slice(0, -1));
    return n === undefined ? undefined : n / 100;
  }
  const n = parseOoxmlNumber(trimmed);
  return n === undefined ? undefined : n / 100000;
}

/** Parses an OnOff / boolean lexical value. */
export function parseOoxmlOnOff(raw: string | undefined | null): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  switch (raw.trim().toLowerCase()) {
    case "1":
    case "true":
    case "on":
      return true;
    case "0":
    case "false":
    case "off":
      return false;
    default:
      return undefined;
  }
}

/** Parses an ST_Angle / ST_PositiveFixedAngle value (1/60000 degree) to degrees. */
export function parseOoxmlAngleDegrees(raw: string | undefined | null): number | undefined {
  const n = parseOoxmlNumber(raw);
  return n === undefined ? undefined : n / 60000;
}

/** Parses an ST_PositiveCoordinate / EMU coordinate value. */
export function parseOoxmlCoordinate(raw: string | undefined | null): number | undefined {
  return parseOoxmlNumber(raw);
}

export type OoxmlTextAnchor = "top" | "middle" | "bottom" | "distributed";

/** Maps ST_TextAnchoringType (t/ctr/b/just/dist) to the scene anchor enum. */
export function mapOoxmlTextAnchor(raw: string | undefined | null): OoxmlTextAnchor | undefined {
  if (raw === undefined || raw === null) return undefined;
  switch (raw.trim()) {
    case "t":
      return "top";
    case "ctr":
      return "middle";
    case "b":
      return "bottom";
    case "just":
    case "dist":
      return "distributed";
    default:
      return undefined;
  }
}
