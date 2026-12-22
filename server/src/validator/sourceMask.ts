import type { TextDocument } from 'vscode-languageserver-textdocument';

export interface PreparedSource {
  version: number;
  text: string;
  visible: string;
  code: string;
  whitelist?: SourceCall[];
  delimiters?: Map<number, number>;
  actions?: SourceBlock[];
  literals?: SourceRange[];
}
const prepared = new WeakMap<TextDocument, PreparedSource>();

export function createSource(text: string, version: number): PreparedSource {
  return { version, text, visible: maskComments(text), code: maskCommentsAndStrings(text) };
}
export function sourceFor(document: TextDocument): PreparedSource {
  const prior = prepared.get(document);
  const text = document.getText();
  if (prior && prior.version === document.version && prior.text === text) return prior;
  const result = createSource(text, document.version);
  prepared.set(document, result);
  return result;
}

export function whitelistCalls(source: PreparedSource): SourceCall[] {
  return source.whitelist ??= findCalls(source, /(?<![\w.:$])filter::CheckWL_[A-Za-z_]\w*\s*\(/g);
}
/** Mask inactive text without changing UTF-16 offsets or line endings. */
function maskSource(text: string, strings: boolean): string {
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
      hide = strings;
    } else if (character === '"' || character === "'") {
      quote = character;
      hide = strings;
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

export function maskComments(text: string): string {
  return maskSource(text, false);
}

export function maskCommentsAndStrings(text: string): string {
  return maskSource(text, true);
}

export interface SourceRange {
  start: number;
  end: number;
  text: string;
}

export interface SourceCall extends SourceRange {
  name: string;
  arguments: SourceRange[];
}


export function sourceRange(text: string, start: number, end: number): SourceRange {
  start = Math.min(end, nextNonspace(text, start));
  end = Math.max(start, previousNonspace(text, end) + 1);
  return { start, end, text: text.slice(start, end) };
}

export function nextNonspace(text: string, pos: number): number {
  while (pos < text.length && /\s/.test(text[pos])) pos++;
  return pos;
}

export function previousNonspace(text: string, pos: number): number {
  while (--pos >= 0 && /\s/.test(text[pos])) { /* skip whitespace */ }
  return pos;
}

function pairedDelimiters(source: PreparedSource): Map<number, number> {
  if (source.delimiters) return source.delimiters;
  const result = new Map<number, number>();
  const stack: number[] = [];
  const { code } = source;
  for (let i = 0; i < code.length; i++) {
    if ('([{'.includes(code[i])) stack.push(i);
    const closing = ')]}'.indexOf(code[i]);
    if (closing < 0) continue;
    const opening = stack.pop();
    if (opening === undefined) continue;
    if (code[opening] === '([{'[closing]) result.set(opening, i);
    else stack.length = 0;
  }
  return source.delimiters = result;
}

export function closingOffset(source: PreparedSource, opening: number): number | undefined {
  return pairedDelimiters(source).get(opening);
}

/** Split a call at top-level commas using the document's shared delimiter offsets. */
export function findCalls(source: PreparedSource, namePattern: RegExp): SourceCall[] {
  const { code, visible } = source;
  const result: SourceCall[] = [];
  for (const match of code.matchAll(namePattern)) {
    const startOfCall = match.index;
    const open = startOfCall + match[0].length - 1;
    const close = closingOffset(source, open);
    if (close === undefined) continue;
    const args: SourceRange[] = [];
    let start = open + 1;
    for (let pos = start; pos < close; pos++) {
      const nestedClose = closingOffset(source, pos);
      if (nestedClose !== undefined) pos = nestedClose;
      else if (code[pos] === ',') {
        args.push(sourceRange(visible, start, pos));
        start = pos + 1;
      }
    }
    if (start < close) args.push(sourceRange(visible, start, close));
    result.push({
      start: startOfCall, end: close + 1, text: source.text.slice(startOfCall, close + 1),
      name: code.slice(startOfCall, open).trim(), arguments: args
    });
  }
  return result;
}

export interface SourceBlock {
  name: string;
  bodyStart: number;
  bodyEnd: number;
}

export function findBlocks(source: PreparedSource, headerPattern: RegExp, incomplete = false): SourceBlock[] {
  const blocks: SourceBlock[] = [];
  let previousEnd = 0;
  for (const match of source.code.matchAll(headerPattern)) {
    if (match.index < previousEnd) continue;
    const open = match.index + match[0].length - 1;
    const close = closingOffset(source, open);
    if (close === undefined && !incomplete) continue;
    previousEnd = close ?? source.code.length;
    blocks.push({
      name: source.code.slice(match.index, open).trim().replace(/\s+/g, ' '),
      bodyStart: open + 1,
      bodyEnd: previousEnd
    });
  }
  return blocks;
}

export function actionBlocks(source: PreparedSource): SourceBlock[] {
  return source.actions ??= findBlocks(source, /(?<![\w.:$])(?:on\s+[A-Za-z_]\w*|emit|init)\s*\{/g);
}

export const conditionToken = /(?<![\w.$:])(?:if|elif|else|endif)\b(?![.:])/g;
const statement = /(?:if|elif|else|endif)\b(?![.:])|\$[A-Za-z_]\w*(?:\.\w+)*\s*=(?!=)|copy_fields\s*\(/y;

/** Continuations keep their delimiter groups and top-level concatenation. */
export function readExpression(source: PreparedSource, from: number, limit = source.code.length): SourceRange {
  const { code, visible } = source;
  const start = Math.min(limit, nextNonspace(visible, from));
  let end = start;
  for (; end < limit; end++) {
    const c = code[end];
    if ('([{'.includes(c)) {
      const close = closingOffset(source, end);
      if (close === undefined || close >= limit) return sourceRange(visible, start, start);
      end = close;
    } else if (')]}'.includes(c)) {
      break;
    } else if ((c === '\r' || c === '\n') && end > start) {
      const next = nextNonspace(visible, end);
      if (visible[previousNonspace(visible, end)] !== '+' && visible[next] !== '+') break;
      end = next - 1;
    } else if (end > start && /\s/.test(code[end - 1]) && /[cei$]/.test(c)) {
      statement.lastIndex = end;
      if (statement.test(code)) break;
    }
  }
  return sourceRange(visible, start, end);
}

const literalToken = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;

export function stringLiterals(source: PreparedSource): SourceRange[] {
  return source.literals ??= Array.from(source.visible.matchAll(literalToken), (match) => ({
    start: match.index, end: match.index + match[0].length, text: match[0]
  }));
}

export function quotedValue(text: string): string | undefined {
  const match = /^(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')$/.exec(text);
  return match?.[0].slice(1, -1);
}

/** Expand grouping around an operand, without consuming its enclosing call. */
export function groupedSpan(source: PreparedSource, start: number, end: number): Pick<SourceRange, 'start' | 'end'> {
  while (start > 0) {
    const l = previousNonspace(source.visible, start);
    const r = nextNonspace(source.visible, end);
    if (source.code[l] !== '(' || closingOffset(source, l) !== r) break;
    const last = previousNonspace(source.visible, l);
    let pos = last;
    while (pos >= 0 && /[\w.$:]/.test(source.code[pos])) pos--;
    if (pos < last && !/^(?:not|and|or|if|then|elif)$/.test(source.code.slice(pos + 1, last + 1))) break;
    start = l;
    end = r + 1;
  }
  return { start, end };
}

export function ungroup(source: PreparedSource, operand: SourceRange): SourceRange {
  let { start, end } = operand;
  while (source.code[start] === '(' && closingOffset(source, start) === end - 1) {
    start = nextNonspace(source.visible, start + 1);
    end = previousNonspace(source.visible, end - 1) + 1;
  }
  return { start, end, text: source.visible.slice(start, end) };
}
