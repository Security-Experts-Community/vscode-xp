import { maskXpSource } from './xpSource';

/** Folder-name components in generated IDs are separated by underscores. */
export function renameNormalizationIdentifier(value: string, oldName: string, newName: string): string {
  if (!oldName) return value;
  const escaped = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return value.replace(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'g'), () => newName);
}

/** Support formulas with several branches/IDs without inventing IDs for dynamic expressions. */
export function normalizationEventIdRenames(source: string, oldName: string, newName: string): Record<string, string> {
  const ids: Record<string, string> = Object.create(null);
  for (const {id} of eventIdSpans(source, true)) {
    if (id) {
      const renamed = renameNormalizationIdentifier(id, oldName, newName);
      if (renamed !== id) ids[id] = renamed;
    }
  }
  return ids;
}

/** Keep a literal data field that happens to contain the current id intact. */
function* eventIdSpans(text: string, declarations: boolean) {
  const code = maskXpSource(text);
  const marker = declarations ? /^\s*id\s*=(?!=)/gm : /(?<![.$\w])id\s*(?:==|!=|=(?!=))/g;
  for (const match of code.matchAll(marker)) {
    const rhs = (match.index ?? 0) + match[0].length;
    const value = /^(\s*)(["'])([^"'\r\n\\]+)\2/.exec(text.slice(rhs));
    if (!value) continue;
    const start = rhs + value[1].length + 1;
    const end = start + value[3].length;
    if (/^\s*\+/.test(code.slice(end + 1))) continue;
    yield { id: value[3], start, end };
  }
}

/** Update only a formula id assignment or a direct reference to id in Criteria. */
export function renameNormalizationLiterals(text: string, ids: Record<string, string>): string {
  let position = 0, output = '';
  for (const {id, start, end} of eventIdSpans(text, false)) {
    if (!Object.prototype.hasOwnProperty.call(ids, id)) continue;
    output += text.slice(position, start) + ids[id];
    position = end;
  }
  return output + text.slice(position);
}

/** Only an expected event's id changes; raw data and other string values are not rule identities. */
export function renameNormalizationExpected(text: string, ids: Record<string, string>): string {
  let depth = 0;
  let previous: { value: string; end: number } | undefined;
  return text.replace(/"(?:\\.|[^"\\])*"|[{}\[\]]/g, (token, offset: number) => {
    if (token[0] !== '"') {
      depth += token === '{' || token === '[' ? 1 : -1;
      previous = undefined;
      return token;
    }
    const value = JSON.parse(token) as string;
    const isIdValue = depth === 1 && previous?.value === 'id' && text.slice(previous.end, offset).trim() === ':';
    previous = { value, end: offset + token.length };
    return isIdValue && Object.prototype.hasOwnProperty.call(ids, value) ? JSON.stringify(ids[value]) : token;
  });
}
