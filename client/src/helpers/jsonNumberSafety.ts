/** Compare decimal values, not spelling (1e2 and 100.0 represent the same value). */
function decimalIdentity(literal: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!match) return '';
  const fraction = match[3] ?? '';
  let digits = (match[2] + fraction).replace(/^0+/, '');
  if (!digits) return match[1] + '0';
  let exponent = Number(match[4] ?? 0) - fraction.length;
  if (!Number.isSafeInteger(exponent)) return '';
  const trailing = /0+$/.exec(digits)?.[0].length ?? 0;
  if (trailing) { digits = digits.slice(0, -trailing); exponent += trailing; }
  return match[1] + digits + 'e' + exponent;
}

function losslessNumber(literal: string): boolean {
  const value = Number(literal);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
    decimalIdentity(literal) === decimalIdentity(JSON.stringify(value));
}

/** Keep invalid/overprecision input as text so the cell can be marked without rounding it. */
export function readTestTableNumber(text: string): number | string {
  const literal = text.trim();
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(literal) && losslessNumber(literal)
    ? Number(literal) : text;
}

export function hasLosslessJsonNumbers(json: string): boolean {
  const withoutStrings = json.replace(/"(?:[^"\\]|\\[\s\S])*"/g, '""');
  const numbers = withoutStrings.match(/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g) ?? [];
  return numbers.every(losslessNumber);
}

/** Caller validates JSON first. Only insignificant whitespace is removed, never literal values. */
export function compactJsonLiterals(json: string): string {
  return json.replace(/"(?:[^"\\]|\\[\s\S])*"|\s+/g, token => token[0] === '"' ? token : '');
}

/** Both arguments must represent the same valid JSON before and after a
 * parse/sort/serialize round trip. A parser can discard a duplicate member
 * at any depth but cannot add members. Colons inside strings do not count.
 */
export function preservesJsonMembers(original: string, formatted: string): boolean {
  const count = (text: string) => text.replace(/"(?:[^"\\]|\\[\s\S])*"/g, '').match(/:/g)?.length ?? 0;
  return count(original) === count(formatted);
}
