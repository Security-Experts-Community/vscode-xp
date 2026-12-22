import { hasLosslessJsonNumbers } from './jsonNumberSafety';

/** Replace JSON values without reordering existing keys or normalizing their whitespace. */
interface Value { start: number; end: number; kind: string; members?: Member[]; items?: Value[]; }
interface Member { key: string; start: number; value: Value; leading: string; }

function layout(source: string): Value {
  JSON.parse(source);
  let at = 0;
  const space = () => { while (/\s/.test(source[at] ?? '') && at < source.length) at++; };
  const stringEnd = () => { at++; while (at < source.length) { const char = source[at++]; if (char === '\\') at++; else if (char === '"') break; } };
  const read = (depth: number): Value => {
    if (depth > 128) throw new Error('Expected JSON is too deeply nested for automatic replacement');
    space(); const start = at, kind = source[at];
    if (kind === '{') {
      at++; const members: Member[] = [], keys = new Set<string>();
      while (true) {
        const leadingStart = at; space(); if (source[at] === '}') { at++; break; }
        const keyStart = at; stringEnd(); const key = JSON.parse(source.slice(keyStart, at));
        if (keys.has(key)) throw new Error('Duplicate expected JSON key: ' + key);
        keys.add(key); space(); at++; const value = read(depth + 1);
        members.push({ key, start: keyStart, value, leading: source.slice(leadingStart, keyStart) });
        space(); if (source[at] === '}') { at++; break; } at++;
      }
      return { start, end: at, kind, members };
    }
    if (kind === '[') {
      at++; const items: Value[] = []; space();
      while (source[at] !== ']') { items.push(read(depth + 1)); space(); if (source[at] === ']') break; at++; }
      at++; return { start, end: at, kind, items };
    }
    if (kind === '"') stringEnd();
    else { while (at < source.length && !/[\s,}\]]/.test(source[at])) at++; }
    return { start, end: at, kind };
  };
  return read(0);
}

export function preserveJsonExpectationLayout(existing: string, replacement: string,
  options: { multilineEmptyObject?: boolean } = {}): string {
  const before = layout(existing), after = layout(replacement);
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const whitespace = (node: Value) => {
    const last = node.members?.[node.members.length - 1]?.value ?? node.items?.[node.items.length - 1];
    return existing.slice(last?.end ?? node.start + 1, node.end - 1);
  };
  const newValue = (node: Value, indent: string, unit: string, multiline: boolean, colon: string): string => {
    if (!node.members && !node.items) return replacement.slice(node.start, node.end);
    const entries = node.members ? node.members.map(member => JSON.stringify(member.key) + colon +
      newValue(member.value, indent + unit, unit, multiline, colon)) :
      (node.items ?? []).map(item => newValue(item, indent + unit, unit, multiline, colon));
    const close = node.members ? '}' : ']';
    return node.kind + (entries.length ? multiline ? eol + indent + unit + entries.join(',' + eol + indent + unit) + eol + indent : entries.join(',') : '') + close;
  };
  const render = (old: Value, next: Value): string => {
    const original = existing.slice(old.start, old.end), proposed = replacement.slice(next.start, next.end);
    if (!old.members && !old.items && !next.members && !next.items) {
      if (original === proposed || hasLosslessJsonNumbers(original) && hasLosslessJsonNumbers(proposed) &&
          JSON.parse(original) === JSON.parse(proposed)) return original;
      return proposed;
    }
    if (old.kind !== next.kind) return proposed;
    if (old.members && next.members) {
      const tail = whitespace(old), closeIndent = /(?:\r?\n)([\t ]*)$/.exec(tail)?.[1] ?? '';
      const sample = old.members.find(member => /\n/.test(member.leading)) ?? old.members[1] ?? old.members[0];
      const multiline = /\n/.test(original), leading = sample?.leading ?? (multiline ? eol + closeIndent + '  ' : '');
      const indent = /(?:^|\n)([\t ]*)$/.exec(leading)?.[1] ?? '';
      const unit = indent.startsWith(closeIndent) && indent.length > closeIndent.length ? indent.slice(closeIndent.length) : '  ';
      const colon = old.members.length ? existing.slice(old.members[0].start, old.members[0].value.start).replace(/^"(?:\\.|[^"\\])*"/, '') : ': ';
      const wanted = new Map(next.members.map(member => [member.key, member.value])), previous = new Set(old.members.map(member => member.key));
      const parts: string[] = [];
      for (const member of old.members) {
        const nextValue = wanted.get(member.key);
        if (nextValue) parts.push(member.leading + existing.slice(member.start, member.value.start) + render(member.value, nextValue));
      }
      for (const member of next.members) if (!previous.has(member.key)) parts.push((parts.length ? leading : old.members[0]?.leading ?? leading) +
        replacement.slice(member.start, member.value.start).replace(/:[\s]*$/, colon) + newValue(member.value, indent, unit, multiline, colon));
      return '{' + parts.join(',') + tail + '}';
    }
    if (old.items && next.items && old.items.length === next.items.length) {
      let result = '', cursor = old.start;
      for (let index = 0; index < old.items.length; index++) {
        result += existing.slice(cursor, old.items[index].start) + render(old.items[index], next.items[index]); cursor = old.items[index].end;
      }
      return result + existing.slice(cursor, old.end);
    }
    return proposed;
  };
  // A new NF test starts as {}: it has no established member layout to preserve.
  // Opt in only for NF generation; existing populated objects and SC/TC stay untouched.
  const result = options.multilineEmptyObject && before.members?.length === 0 && after.members?.length &&
    !/[\r\n]/.test(existing.slice(before.start, before.end))
    ? newValue(after, '', '    ', true, ': ')
    : render(before, after);
  return existing.slice(0, before.start) + result + existing.slice(before.end);
}
