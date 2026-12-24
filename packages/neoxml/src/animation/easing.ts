/**
 * Animation easing and safe keyframe-formula evaluation.
 *
 * Pure, deterministic helpers shared by the animation sampler. Nothing in this
 * file reads the clock or mutates its inputs.
 */

/** Clamps a finite progress value into [0,1] (non-finite -> 0/1 endpoints). */
export function clamp01(value: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) return 0;
  if (value === Number.POSITIVE_INFINITY) return 1;
  if (value === Number.NEGATIVE_INFINITY) return 0;
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function clampFraction(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/**
 * Applies OOXML `accel` / `decel` timing to a normalized progress in [0,1].
 *
 * Mapping (documented approximation):
 * - `accel` (a) and `decel` (d) are fractions of the duration in [0,1].
 *   If a + d > 1 both are scaled proportionally so they sum to 1.
 * - Velocity ramps linearly from 0 to 1 during the first `a` of the time,
 *   stays constant through the middle `1 - a - d`, then ramps linearly back
 *   to 0 during the last `d`. Integrating that velocity profile and
 *   normalizing the total displacement to 1 gives:
 *     accel phase:  p' = (t^2 / (2a)) / S
 *     middle:       p' = (a/2 + (t - a)) / S
 *     decel phase:  p' = (S - ((1-t)^2 / (2d))) / S
 *   with S = 1 - (a + d) / 2.
 * - This is C1-continuous (velocity has no jumps); accel = 1 gives t^2,
 *   decel = 1 gives 1 - (1 - t)^2, and accel = decel = 0 is linear.
 */
export function applyEasing(
  progress: number,
  accel?: number,
  decel?: number,
): number {
  const p = clamp01(progress);
  let a = clampFraction(accel);
  let d = clampFraction(decel);
  if (a + d > 1) {
    const sum = a + d;
    a /= sum;
    d /= sum;
  }
  if (a === 0 && d === 0) return p;
  const total = 1 - (a + d) / 2;
  let warped: number;
  if (a > 0 && p <= a) {
    warped = (p * p) / (2 * a);
  } else if (d > 0 && p >= 1 - d) {
    const remaining = 1 - p;
    warped = total - (remaining * remaining) / (2 * d);
  } else {
    warped = a / 2 + (p - a);
  }
  const out = warped / total;
  return out <= 0 ? 0 : out >= 1 ? 1 : out;
}

/** Values available to a keyframe / motion-point formula. */
export interface FormulaContext {
  /** Bound to `#ppt_x` / `ppt_x` / `x`. */
  x?: number;
  /** Bound to `#ppt_y` / `ppt_y` / `y`. */
  y?: number;
  /** Normalized local time / progress when relevant, bound to `t` / `progress`. */
  t?: number;
  [name: string]: number | undefined;
}

type FormulaToken =
  | { kind: "num"; value: number }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: "+" | "-" | "*" | "/" }
  | { kind: "lparen" }
  | { kind: "rparen" };

function tokenizeFormula(src: string): FormulaToken[] | undefined {
  const tokens: FormulaToken[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src.charAt(i);
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(
        src.slice(i),
      );
      if (!m) return undefined;
      const n = Number(m[0]);
      if (!Number.isFinite(n)) return undefined;
      tokens.push({ kind: "num", value: n });
      i += m[0].length;
      continue;
    }
    if (ch === "#") {
      const m = /^#[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
      if (!m) return undefined;
      tokens.push({ kind: "ident", value: m[0] });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
      if (!m) return undefined;
      tokens.push({ kind: "ident", value: m[0] });
      i += m[0].length;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i++;
      continue;
    }
    return undefined;
  }
  return tokens.length > 0 ? tokens : undefined;
}

function lookupFormulaVariable(
  name: string,
  context: FormulaContext,
): number | undefined {
  const key = name.toLowerCase();
  for (const own of Object.keys(context)) {
    if (own.toLowerCase() === key) {
      const v = context[own];
      return typeof v === "number" && Number.isFinite(v) ? v : undefined;
    }
  }
  const bare = key.startsWith("#") ? key.slice(1) : key;
  let fallback: number | undefined;
  if (bare === "ppt_x" || bare === "x") fallback = context.x;
  else if (bare === "ppt_y" || bare === "y") fallback = context.y;
  else if (bare === "ppt_t" || bare === "t" || bare === "progress")
    fallback = context.t;
  return typeof fallback === "number" && Number.isFinite(fallback)
    ? fallback
    : undefined;
}

/**
 * Evaluates a trivial animation formula (`#ppt_x`, `#ppt_y`, `1-#ppt_x`,
 * `0.5`, `#ppt_x*2+1`, ...) without `eval`/`Function`. Supports numeric
 * literals, the variables listed in {@link FormulaContext}, unary `+`/`-`,
 * binary `+` `-` `*` `/` and parentheses. Returns `undefined` for
 * syntax errors, unknown variables, division by zero or non-finite results so
 * callers can warn once and fall back to linear/raw values.
 */
export function evaluateAnimationFormula(
  formula: string,
  context: FormulaContext = {},
): number | undefined {
  if (typeof formula !== "string") return undefined;
  const tokens = tokenizeFormula(formula.trim());
  if (!tokens) return undefined;
  let pos = 0;

  const peek = (): FormulaToken | undefined => tokens[pos];

  const parseExpression = (): number | undefined => {
    let left = parseTerm();
    if (left === undefined) return undefined;
    for (;;) {
      const tok = peek();
      if (!tok || tok.kind !== "op" || (tok.value !== "+" && tok.value !== "-"))
        break;
      pos++;
      const right = parseTerm();
      if (right === undefined) return undefined;
      left = tok.value === "+" ? left + right : left - right;
    }
    return left;
  };

  const parseTerm = (): number | undefined => {
    let left = parseUnary();
    if (left === undefined) return undefined;
    for (;;) {
      const tok = peek();
      if (!tok || tok.kind !== "op" || (tok.value !== "*" && tok.value !== "/"))
        break;
      pos++;
      const right = parseUnary();
      if (right === undefined) return undefined;
      if (tok.value === "*") {
        left = left * right;
      } else {
        if (right === 0) return undefined;
        left = left / right;
      }
    }
    return left;
  };

  const parseUnary = (): number | undefined => {
    const tok = peek();
    if (tok && tok.kind === "op" && (tok.value === "+" || tok.value === "-")) {
      pos++;
      const inner = parseUnary();
      if (inner === undefined) return undefined;
      return tok.value === "-" ? -inner : inner;
    }
    return parsePrimary();
  };

  const parsePrimary = (): number | undefined => {
    const tok = peek();
    if (!tok) return undefined;
    if (tok.kind === "num") {
      pos++;
      return tok.value;
    }
    if (tok.kind === "ident") {
      pos++;
      return lookupFormulaVariable(tok.value, context);
    }
    if (tok.kind === "lparen") {
      pos++;
      const inner = parseExpression();
      if (inner === undefined) return undefined;
      const close = peek();
      if (!close || close.kind !== "rparen") return undefined;
      pos++;
      return inner;
    }
    return undefined;
  };

  const result = parseExpression();
  if (result === undefined || pos !== tokens.length) return undefined;
  return Number.isFinite(result) ? result : undefined;
}
