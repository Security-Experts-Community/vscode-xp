import * as yaml from 'js-yaml';

export interface MetadataMapping { id: string; name: string; }
export interface MetadataAmbiguity { key: string; mappings: MetadataMapping[]; }
export interface MetadataMergePlan {
  after?: string;
  blocks: number;
  ambiguities: MetadataAmbiguity[];
  issues: string[];
}
export type MetadataMergeChoices = Record<string, string[]>;
export const mappingKey = (mapping: MetadataMapping): string => mapping.id + ': ' + mapping.name;
const mapping = /^([ \t]*)([A-Z][A-Z0-9]*-[A-Z]+-\d+):[ \t]+([A-Za-z_][\w.-]*)[ \t]*$/;
const marker = /^(?:<<<<<<<|=======|>>>>>>>|\|\|\|\|\|\|\|)(?: .*)?\r?$/;

/** Only flat ObjectId -> name mappings. Arbitrary YAML/scalar conflicts are never guessed. */
export function planMetadataMerge(before: string, choices: MetadataMergeChoices = {}, allowResolvedDraft = false): MetadataMergePlan {
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const lines = before.split(/\r?\n/), result: MetadataMergePlan = {blocks: 0, ambiguities: [], issues: []};
  const replacements: {start: number; end: number; lines: string[]}[] = [];
  for (let start = 0; start < lines.length; start++) {
    if (!/^<<<<<<<(?: |$)/.test(lines[start])) {
      if (marker.test(lines[start])) result.issues.push(`Unexpected conflict marker at line ${start + 1}`);
      continue;
    }
    let end = start + 1;
    for (; end < lines.length && !/^>>>>>>>(?: |$)/.test(lines[end]); end++)
      if (/^<<<<<<<(?: |$)/.test(lines[end])) break;
    if (end === lines.length || !/^>>>>>>>(?: |$)/.test(lines[end])) {
      result.issues.push(`Unclosed conflict at line ${start + 1}`); break;
    }
    result.blocks++;
    const block = lines.slice(start + 1, end), split = block.findIndex(line => line === '=======');
    const base = block.findIndex(line => /^\|{7}(?: |$)/.test(line));
    if (split < 0 || block.filter(line => line === '=======').length !== 1 || base > split) {
      result.issues.push(`Invalid conflict at line ${start + 1}`); start = end; continue;
    }
    const entries = [...block.slice(0, base < 0 ? split : base), ...block.slice(split + 1)].filter(line => line.trim());
    const parsed = entries.map(line => mapping.exec(line));
    const indent = parsed[0]?.[1];
    if (!entries.length || parsed.some(entry => !entry || entry[1] !== indent) || indent.includes('\t')) {
      result.issues.push(`Not a flat ObjectId mapping conflict at line ${start + 1}`); start = end; continue;
    }
    // Include adjacent siblings so the entire touched mapping run is ordered.
    let first = start, last = end;
    while (first > 0 && mapping.exec(lines[first - 1])?.[1] === indent) first--;
    while (last + 1 < lines.length && mapping.exec(lines[last + 1])?.[1] === indent) last++;
    const siblings = [...lines.slice(first, start), ...lines.slice(end + 1, last + 1)].map(line => mapping.exec(line));
    // Adjacent conflicts belong to the same mapping, including collisions between blocks.
    while (/^<<<<<<<(?: |$)/.test(lines[last + 1] ?? '')) {
      const nextStart = last + 1;
      let nextEnd = nextStart + 1;
      while (nextEnd < lines.length && !/^>>>>>>>(?: |$)/.test(lines[nextEnd])) nextEnd++;
      const next = lines.slice(nextStart + 1, nextEnd);
      const divider = next.indexOf('======='), ancestor = next.findIndex(line => /^\|{7}(?: |$)/.test(line));
      const rows = [...next.slice(0, ancestor < 0 ? divider : ancestor), ...next.slice(divider + 1)]
        .filter(line => line.trim()).map(line => mapping.exec(line));
      if (nextEnd === lines.length || divider < 0 || next.filter(line => line === '=======').length !== 1 ||
          ancestor > divider || !rows.length || rows.some(row => !row || row[1] !== indent)) break;
      siblings.push(...rows); result.blocks++; last = nextEnd;
      while (last + 1 < lines.length && mapping.exec(lines[last + 1])?.[1] === indent) siblings.push(mapping.exec(lines[++last]));
    }
    const unique = new Map([...parsed, ...siblings].map(entry => {
      const value = {id: entry[2], name: entry[3]}; return [mappingKey(value), value] as const;
    }));
    const pending = [...unique.values()], merged: MetadataMapping[] = [];
    while (pending.length) {
      const group = [pending.shift()];
      for (let i = 0; i < group.length; i++)
        for (let p = pending.length - 1; p >= 0; p--)
          if (pending[p].id === group[i].id || pending[p].name === group[i].name)
            group.push(...pending.splice(p, 1));
      if (group.length === 1) { merged.push(group[0]); continue; }
      const key = `${start + 1}:${group.map(mappingKey).sort().join('|')}`;
      result.ambiguities.push({key, mappings: group});
      const selected = choices[key];
      const chosen = selected && group.filter(entry => selected.includes(mappingKey(entry)));
      if (!chosen?.length || chosen.length !== new Set(selected).size ||
          new Set(chosen.map(entry => entry.id)).size !== chosen.length ||
          new Set(chosen.map(entry => entry.name)).size !== chosen.length) continue;
      merged.push(...chosen);
    }
    merged.sort((a, b) => a.id.localeCompare(b.id, 'en', {numeric: true}) || a.name.localeCompare(b.name, 'en'));
    replacements.push({start: first, end: last, lines: merged.map(entry => indent + mappingKey(entry))});
    start = last;
  }
  // Only the controller's captured, still-conflicted disk file may opt in:
  // a user can resolve its YAML in an unsaved editor before opening this UI.
  if (!result.blocks && !result.issues.length && allowResolvedDraft) {
    try { const value=yaml.load(before);if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Metadata must be a YAML mapping.');result.after = before; }
    catch(error){result.issues.push(`Merged YAML is invalid: ${error.message}`);}
    return result;
  }
  if (!result.blocks || result.issues.length || result.ambiguities.some(group => {
    const selected = choices[group.key];
    const chosen = group.mappings.filter(entry => selected?.includes(mappingKey(entry)));
    return !chosen.length || chosen.length !== new Set(selected).size ||
      new Set(chosen.map(entry => entry.id)).size !== chosen.length || new Set(chosen.map(entry => entry.name)).size !== chosen.length;
  })) return result;
  const after = [...lines];
  for (const change of replacements.reverse()) after.splice(change.start, change.end - change.start + 1, ...change.lines);
  const text = after.join(eol);
  try { yaml.load(text); result.after = text; }
  catch (error) { result.issues.push(`Merged YAML is invalid: ${error.message}`); }
  return result;
}
