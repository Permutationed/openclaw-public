/** NaN-safe integer parser; returns `fallback` for non-numeric/NaN/Infinity/empty input. */
export function parseFiniteInt(
  value: unknown,
  fallback: number,
  opts: { min?: number; max?: number } = {},
): number {
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return fallback;
    // Decimal integers only — reject hex (0x10), scientific (1.5e1), control chars, etc.
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return fallback;
    n = Number(trimmed);
  } else {
    return fallback;
  }
  if (!Number.isFinite(n)) return fallback;
  // docstring promised non-integer floats return the fallback,
  // but the code called `Math.trunc` and silently coerced (1.9 → 1).
  // Reject non-integers explicitly so a query value that should fail
  // validation doesn't slip through as a valid-but-different integer.
  if (!Number.isInteger(n)) return fallback;
  if (typeof opts.min === "number" && n < opts.min) n = opts.min;
  if (typeof opts.max === "number" && n > opts.max) n = opts.max;
  return n;
}

export function parseFiniteFloat(
  value: unknown,
  fallback: number,
  opts: { min?: number; max?: number } = {},
): number {
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string") {
    if (value.trim() === "") return fallback;
    n = Number(value);
  } else {
    return fallback;
  }
  if (!Number.isFinite(n)) return fallback;
  if (typeof opts.min === "number" && n < opts.min) n = opts.min;
  if (typeof opts.max === "number" && n > opts.max) n = opts.max;
  return n;
}
