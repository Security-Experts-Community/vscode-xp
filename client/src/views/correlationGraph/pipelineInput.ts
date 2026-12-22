import { randomUUID } from 'crypto';
import { extractJsonObjects } from '../../helpers/siemj2EventsParser';

export class PipelineInputError extends Error {
  constructor(public readonly kind: 'InvalidUuid' | 'UuidNotFound', message: string) {
    super(message);
    this.name = 'PipelineInputError';
  }
}

/** SDK feedback requires event identity. Change the temporary stream copy only. */
export function preparePipelineInput(content: string, createUuid: () => string = randomUUID): {
  content: string;
  generatedCount: number;
} {
  let cursor = 0;
  let output = '';
  let generatedCount = 0;
  for (const raw of extractJsonObjects(content, undefined, true)) {
    const start = content.indexOf(raw, cursor);
    const end = start + raw.length;
    const lineStart = content.lastIndexOf('\n', start - 1) + 1;
    const nextLine = content.indexOf('\n', end);
    const lineEnd = nextLine < 0 ? content.length : nextLine;
    const value = JSON.parse(raw);
    let prepared = raw;
    // Do not interpret JSON embedded in opaque raw text as an envelope.
    if (!content.slice(lineStart, start).trim() && !content.slice(end, lineEnd).trim() &&
      typeof value.body === 'string' && typeof value.mime === 'string' && value.mime.trim()) {
      if (value.uuid === undefined || value.uuid === null || value.uuid === '') {
        prepared = setTemporaryUuid(raw, JSON.stringify(createUuid()), value.uuid !== undefined);
        generatedCount++;
      } else if (typeof value.uuid !== 'string') {
        throw new PipelineInputError('InvalidUuid', 'The envelope uuid must be a string. Correct the input before running the event pipeline.');
      }
    }
    output += content.slice(cursor, start) + prepared;
    cursor = end;
  }
  return { content: generatedCount ? output + content.slice(cursor) : content, generatedCount };
}

/**
 * Missing evidence is different from an explicit negative normalization record.
 * Only link complete envelopes by a unique id. Never infer a match from order.
 */
export function normalizationCoverage(content: string, normalized: string[], negative: string[]): { unreported: number[]; ambiguous: number[] } {
  const unreported: number[] = [], ambiguous: number[] = [];
  if (!normalized.length) return { unreported, ambiguous };
  const accounted = new Set([...normalized, ...negative].map(event => JSON.parse(event).uuid));
  const occurrences = new Map<string, number>();
  const input: string[] = [];
  let pos = 0;
  for (const raw of extractJsonObjects(content, undefined, true)) {
    const start = content.indexOf(raw, pos);
    pos = start + raw.length;
    const end = content.indexOf('\n', pos);
    if (content.slice(content.lastIndexOf('\n', start - 1) + 1, start).trim() ||
        content.slice(pos, end < 0 ? content.length : end).trim()) continue;
    const value = JSON.parse(raw);
    if (typeof value.body !== 'string' || typeof value.mime !== 'string' ||
        !value.mime.trim() || typeof value.uuid !== 'string' || !value.uuid) continue;
    input.push(value.uuid);
    occurrences.set(value.uuid, (occurrences.get(value.uuid) ?? 0) + 1);
  }
  input.forEach((id, i) => {
    if ((occurrences.get(id) ?? 0) > 1) ambiguous.push(i + 1);
    else if (!accounted.has(id)) unreported.push(i + 1);
  });
  return { unreported, ambiguous };
}

/** Replace only a top-level empty identity; never match a nested field or escaped body text. */
function setTemporaryUuid(raw: string, uuid: string, replaceExisting: boolean): string {
  if (!replaceExisting) {
    const closingBrace = raw.lastIndexOf('}');
    return raw.slice(0, closingBrace) + ',"uuid":' + uuid + raw.slice(closingBrace);
  }
  let depth = 0, quoted = false, escaped = false, start = 0;
  let range: { start: number; end: number } | undefined;
  for (let index = 0; index < raw.length; index++) {
    const character = raw[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') {
        quoted = false;
        if (depth !== 1) continue;
        let colon = index + 1;
        while (/\s/.test(raw[colon] || 'x')) colon++;
        if (raw[colon] !== ':' || JSON.parse(raw.slice(start, index + 1)) !== 'uuid') continue;
        let valueStart = colon + 1;
        while (/\s/.test(raw[valueStart] || 'x')) valueStart++;
        if (raw.slice(valueStart, valueStart + 4) === 'null') range = { start: valueStart, end: valueStart + 4 };
        else if (raw.slice(valueStart, valueStart + 2) === '""') range = { start: valueStart, end: valueStart + 2 };
      }
    } else if (character === '"') { quoted = true; start = index; }
    else if (character === '{' || character === '[') depth++;
    else if (character === '}' || character === ']') depth--;
  }
  if (!range) throw new PipelineInputError('UuidNotFound', 'Cannot locate the empty envelope uuid. Correct the input before running the event pipeline.');
  return raw.slice(0, range.start) + uuid + raw.slice(range.end);
}
