import { TestScenario } from './testScenario';
import { compactJsonLiterals, hasLosslessJsonNumbers, preservesJsonMembers } from './jsonNumberSafety';

/** JSON objects at the start of a raw-event line or after a test directive.
 * Unlike SDK log extraction, input validation must never skip a malformed block.
 */
export function compressJsonTestBlocks(input: string, testCode: boolean, strict = false, allowInvalidSingleLine = false, preserveBoundarySpace = false): string {
  const starts = testCode
    ? /^[\t \uFEFF]*(?:(?:expect[\t ]*not[\t ]*table_list\b\s*|(?:expect\s+(?:\d+|not|any|table_list)|table_list)\s+))?(?=\{)/gm
    : /^[\t \uFEFF]*(?=\{)/gm;
  let cursor = 0;
  let output = '';
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = starts.exec(input))) {
    const start = match.index + match[0].length;
    const firstLineEnd = input.indexOf('\n', start);
    const firstLine = input.slice(start, firstLineEnd < 0 ? input.length : firstLineEnd).trimEnd();
    // Raw text can merely resemble JSON (including an invalid embedded envelope).
    // Keep opaque single-line raw data intact; never weaken assertions or strict JSON input.
    if (allowInvalidSingleLine && !strict &&
      (firstLineEnd < 0 || !input.slice(firstLineEnd).trim() || firstLine.endsWith('}'))) {
      try { JSON.parse(firstLine); }
      catch {
        starts.lastIndex = firstLineEnd < 0 ? input.length : firstLineEnd + 1;
        continue;
      }
    }
    const stack: string[] = [];
    let quoted = false;
    let escaped = false;
    let end = start;
    for (; end < input.length; end++) {
      const character = input[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === '{' || character === '[') stack.push(character);
      else if (character === '}' || character === ']') {
        const opening = stack.pop();
        if ((character === '}' && opening !== '{') || (character === ']' && opening !== '[')) {
          throw jsonError(input, end, 'несогласованные скобки');
        }
        if (!stack.length) {
          end++;
          break;
        }
      }
    }
    if (stack.length || quoted) throw jsonError(input, start, 'незавершённое значение');
    const text = input.slice(start, end);
    let object: unknown;
    try {
      object = testCode && !strict ? TestScenario.parseScenarioObject(text).parsed : JSON.parse(text);
    } catch (error) {
      throw jsonError(input, start, error.message);
    }
    // A valid prefix followed by accidental punctuation is not a valid event.
    const lineEnd = input.indexOf('\n', end);
    const tail = input.slice(end, lineEnd < 0 ? input.length : lineEnd);
    if (tail.trim() && !/^\s*#/.test(tail)) {
      throw jsonError(input, end, 'лишние символы после значения');
    }
    // Validate single-line values too, but do not gratuitously reformat an existing test.
    let rendered = text;
    if (text.includes('\n')) {
      const serialized = hasLosslessJsonNumbers(text) ? JSON.stringify(object) : undefined;
      rendered = serialized && preservesJsonMembers(text, serialized) ? serialized : compactJsonLiterals(text);
    }
    output += input.slice(cursor, start) + rendered;
    cursor = end;
    starts.lastIndex = end;
    count++;
  }
  if (strict && !count)
    throw new Error('Не удалось обнаружить JSON. Проверьте данные и выбранный конверт.');
  const rendered = output + input.slice(cursor);
  return preserveBoundarySpace ? rendered : rendered.trim();
}

function jsonError(input: string, offset: number, detail: string): Error {
  const before = input.slice(0, offset);
  const line = before.split('\n').length;
  const column = offset - before.lastIndexOf('\n');
  return new Error(`Некорректный JSON (строка ${line}, столбец ${column}): ${detail}`);
}
