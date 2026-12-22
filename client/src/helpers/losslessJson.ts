/** Numeric tokens remain tokens: parsing must not silently round SDK int64 values. */
export class JsonNumberLiteral {
  constructor(public readonly text: string) {}
  identity(): string {
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(this.text);
    const fraction = match[3] ?? '';
    let digits = (match[2] + fraction).replace(/^0+/, '');
    if (!digits) return match[1] + '0';
    const trailing = /0+$/.exec(digits)?.[0].length ?? 0;
    digits = trailing ? digits.slice(0, -trailing) : digits;
    const exponent = BigInt(match[4] ?? '0') - BigInt(fraction.length) + BigInt(trailing);
    return match[1] + digits + 'e' + exponent.toString();
  }
}

/** JSON.parse validates grammar first; the small second pass retains number lexemes. */
export function parseLosslessJson(text: string): unknown {
  JSON.parse(text);
  let index = 0;
  const space = () => { while (/\s/.test(text[index] ?? '') && index < text.length) index++; };
  const string = (): string => {
    const start = index++;
    while (index < text.length) {
      if (text[index++] === '\\') { index++; continue; }
      if (text[index - 1] === '"') break;
    }
    return JSON.parse(text.slice(start, index));
  };
  const value = (): unknown => {
    space();
    if (text[index] === '"') return string();
    if (text[index] === '{') {
      const object: Record<string, unknown> = Object.create(null);
      index++; space();
      while (text[index] !== '}') {
        const key = string(); space(); index++;
        object[key] = value(); space();
        if (text[index] !== ',') break;
        index++; space();
      }
      index++; return object;
    }
    if (text[index] === '[') {
      const array: unknown[] = []; index++; space();
      while (text[index] !== ']') {
        array.push(value()); space();
        if (text[index] !== ',') break;
        index++;
      }
      index++; return array;
    }
    for (const [literal, parsed] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(literal, index)) { index += literal.length; return parsed; }
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index))[0];
    index += number.length; return new JsonNumberLiteral(number);
  };
  return value();
}

export function isLosslessJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof JsonNumberLiteral);
}

export function losslessJsonTruthy(value: unknown): boolean {
  return value instanceof JsonNumberLiteral ? !/^-?0$/.test(value.identity()) : !!value;
}

export function stringifyLosslessJson(value: unknown): string {
  if (value instanceof JsonNumberLiteral) return value.text;
  if (Array.isArray(value)) return '[' + value.map(stringifyLosslessJson).join(',') + ']';
  if (isLosslessJsonObject(value)) return '{' + Object.keys(value)
    .map(key => JSON.stringify(key) + ':' + stringifyLosslessJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

function equal(left: unknown, right: unknown): boolean {
  if (left instanceof JsonNumberLiteral || right instanceof JsonNumberLiteral)
    return left instanceof JsonNumberLiteral && right instanceof JsonNumberLiteral && left.identity() === right.identity();
  if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length && left.every((item, i) => equal(item, right[i]));
  if (isLosslessJsonObject(left) || isLosslessJsonObject(right)) return isLosslessJsonObject(left) && isLosslessJsonObject(right) &&
    Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(key =>
      Object.prototype.hasOwnProperty.call(right, key) && equal(left[key], right[key]));
  return Object.is(left, right);
}

/** Top-level subset only; nested structures and numeric values compare exactly. */
export function matchesLosslessEventSubset(expected: Record<string, unknown>, actual: Record<string, unknown>): boolean {
  return Object.keys(expected).every(key => Object.prototype.hasOwnProperty.call(actual, key) && equal(expected[key], actual[key]));
}

export const UNSAFE_JSON_NUMBER_MESSAGE =
  'SDK JSON contains numbers that JavaScript cannot represent exactly. Original numeric text is preserved; automatic updates and object-based analysis are unavailable for this result.';
