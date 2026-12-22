/** Keep source offsets intact while ignoring XP comments and string literals. */
export function maskXpSource(text: string): string {
  let quote = '';
  let escaped = false;
  let comment = false;
  let copied = 0;
  let hidden = -1;
  let result = '';
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    let hide = false;
    if (character === '\n' || character === '\r') {
      comment = false;
    } else if (comment) {
      hide = true;
    } else if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = '';
      hide = true;
    } else if (character === '"' || character === "'") {
      quote = character;
      hide = true;
    } else if (character === '#') {
      comment = true;
      hide = true;
    }
    if (hide && hidden < 0) hidden = i;
    if (!hide && hidden >= 0) {
      result += text.slice(copied, hidden) + ' '.repeat(i - hidden);
      copied = i;
      hidden = -1;
    }
  }
  if (hidden >= 0) return result + text.slice(copied, hidden) + ' '.repeat(text.length - hidden);
  return copied ? result + text.slice(copied) : text;
}

/** Read only the identifier immediately before an opening parenthesis.
 * Macro and field names do not refer to built-in functions.
 */
export function xpFunctionBefore(code: string, open: number): { name: string; start: number } | undefined {
  let end = open;
  while (end > 0 && /\s/.test(code[end - 1])) end--;
  let start = end;
  while (start > 0 && /\w/.test(code[start - 1])) start--;
  if (start === end || !/[A-Za-z_]/.test(code[start]) || /[.$:]/.test(code[start - 1] ?? '')) return;
  let left = start;
  while (left && /\s/.test(code[left - 1])) left--;
  if (code.slice(Math.max(0, left - 2), left) === '::' ||
      (left < start && /\bfilter$/i.test(code.slice(Math.max(0, left - 7), left)))) return;
  return { name: code.slice(start, end), start };
}

export function getXpStringAtOffset(text: string, offset: number): { start: number; quote: string } | undefined {
  let quote = '';
  let start = -1;
  let escaped = false;
  let comment = false;
  for (let index = 0; index < Math.min(offset, text.length); index++) {
    const character = text[index];
    if (character === '\n' || character === '\r') { comment = false; continue; }
    if (comment) continue;
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = '';
    } else if (character === '#') comment = true;
    else if (character === '"' || character === "'") { quote = character; start = index; }
  }
  return quote ? { start, quote } : undefined;
}
