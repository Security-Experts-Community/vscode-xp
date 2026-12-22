import { parseTestTables } from '../../helpers/testTableModel';

/** Presentation only: no HTML from the test is ever interpreted. */
export function highlightTestCode(element: HTMLElement, code: string): void {
  const fragment = element.ownerDocument.createDocumentFragment();
  const tokens = /#[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|\b(?:table_list|expect|default|not|any|true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;
  let offset = 0;
  for (let match: RegExpExecArray | null; (match = tokens.exec(code));) {
    fragment.append(element.ownerDocument.createTextNode(code.slice(offset, match.index)));
    const value = match[0], span = element.ownerDocument.createElement('span');
    span.className = value.startsWith('#') ? 'hljs-comment' : value.startsWith('"')
      ? /^\s*:/.test(code.slice(tokens.lastIndex)) ? 'hljs-attr' : 'hljs-string'
      : /^-?\d/.test(value) ? 'hljs-number' : 'hljs-literal';
    span.textContent = value; fragment.append(span); offset = tokens.lastIndex;
  }
  fragment.append(element.ownerDocument.createTextNode(code.slice(offset)));
  element.replaceChildren(fragment);
}

/** Format generated/changed table blocks, not unrelated inputs, comments or expect assertions. */
export function formatChangedTableBlocks(before: string, after: string): string {
  if (before === after) return after;
  const original = parseTestTables(before).blocks;
  const changed = parseTestTables(after).blocks.filter(block => !original.some(old => old.phase === block.phase &&
    before.slice(old.jsonStart, old.jsonEnd) === after.slice(block.jsonStart, block.jsonEnd)));
  const eol = after.includes('\r\n') ? '\r\n' : '\n';
  for (const block of changed.reverse()) {
    const json = JSON.stringify(block.tables, null, 4).replace(/\n/g, eol);
    after = after.slice(0, block.jsonStart) + json + after.slice(block.jsonEnd);
  }
  return after;
}
