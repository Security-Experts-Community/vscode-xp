import { hasLosslessJsonNumbers, preservesJsonMembers } from './jsonNumberSafety';
export { readTestTableNumber } from './jsonNumberSafety';

export type TestTablePhase = 'input' | 'expectation';
export interface TestTableColumn { name: string; type: string; nullable: boolean; primaryKey?: boolean }
export interface TestTableSchema { name: string; columns: TestTableColumn[]; sourcePath?: string }
export interface TestTableBlock {
  phase: TestTablePhase; negated?: boolean; start: number; end: number; jsonStart: number; jsonEnd: number;
  tables: Record<string, Record<string, unknown>[]>;
}
export interface TestTableIssue {
  phase?: TestTablePhase; blockIndex?: number; table?: string; row?: number; column?: string;
  code: string; detail?: string;
}

interface PropertySpan { name: string; keyStart: number; keyEnd: number; valueStart: number; valueEnd: number }
const tableName = /^[A-Za-z_][A-Za-z0-9_.]{0,63}$/;
const scalarTypes = new Set(['String', 'Regex', 'Number', 'Datetime', 'DateTime']);
const reservedColumns: TestTableColumn[] = [
  { name: '_id', type: 'Number', nullable: false },
  { name: '_last_changed', type: 'Datetime', nullable: false }
];
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const skipSpace = (code: string, offset: number) => offset + (/^\s*/.exec(code.slice(offset))?.[0].length ?? 0);

function maskXpSource(code: string): string {
  let quote = '', escaped = false, comment = false;
  return code.split('').map(char => {
    if (char === '\n' || char === '\r') { comment = false; return char; }
    if (comment) return ' ';
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      return ' ';
    }
    if (char === '#') { comment = true; return ' '; }
    if (char === '"' || char === "'") { quote = char; return ' '; }
    return char;
  }).join('');
}

export function isBlockingTestTableIssue(issue: TestTableIssue): boolean {
  return ['invalid-json', 'invalid-table-rows', 'invalid-table-name', 'duplicate-table-name', 'required-column', 'null-not-allowed', 'wrong-type'].includes(issue.code);
}

function valueEnd(code: string, start: number): number {
  const initial = code[start];
  let quote = false, escaped = false;
  const stack: string[] = [];
  for (let index = start; index < code.length; index++) {
    const char = code[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') {
        quote = false;
        if (initial === '"' && stack.length === 0) return index + 1;
      }
      continue;
    }
    if (char === '"') quote = true;
    else if (char === '{' || char === '[') stack.push(char);
    else if (char === '}' || char === ']') {
      if (!stack.length && initial !== '{' && initial !== '[') return index;
      const expected = char === '}' ? '{' : '[';
      if (stack.pop() !== expected) throw new Error('invalid-json');
      if (!stack.length) return index + 1;
    } else if (!stack.length && (char === ',' || /\s/.test(char))) return index;
  }
  throw new Error('invalid-json');
}

function properties(code: string, start: number, end: number): PropertySpan[] {
  const result: PropertySpan[] = [];
  let cursor = skipSpace(code, start + 1);
  while (cursor < end - 1) {
    const keyStart = cursor;
    const keyEnd = valueEnd(code, cursor);
    const name = JSON.parse(code.slice(keyStart, keyEnd)) as string;
    cursor = skipSpace(code, keyEnd);
    const valueStart = skipSpace(code, cursor + 1);
    const endOfValue = valueEnd(code, valueStart);
    result.push({ name, keyStart, keyEnd, valueStart, valueEnd: endOfValue });
    cursor = skipSpace(code, endOfValue);
    if (code[cursor] === ',') cursor = skipSpace(code, cursor + 1);
  }
  return result;
}

function topLevelLines(masked: string): Set<number> {
  const lines = new Set<number>([0]);
  let depth = 0;
  for (let index = 0; index < masked.length; index++) {
    const char = masked[index];
    if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') depth--;
    else if (char === '\n' && depth === 0) lines.add(index + 1);
  }
  return lines;
}

export function parseTestTables(code: string): { blocks: TestTableBlock[]; issues: TestTableIssue[] } {
  const blocks: TestTableBlock[] = [], issues: TestTableIssue[] = [];
  const masked = maskXpSource(code);
  const top = topLevelLines(masked);
  const pattern = /^[\t \uFEFF]*(expect[\t ]*(not)[\t ]*table_list|expect[\t ]+table_list|table_list)\b/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked))) {
    if (!top.has(match.index)) continue;
    const phase: TestTablePhase = match[1].startsWith('expect') ? 'expectation' : 'input';
    const start = match.index + match[0].indexOf(match[1]);
    const jsonStart = skipSpace(code, pattern.lastIndex);
    const lineEnd = code.indexOf('\n', pattern.lastIndex);
    const headerEnd = lineEnd < 0 ? code.length : lineEnd;
    if (phase === 'input' && /^\s*default\s*$/.test(masked.slice(pattern.lastIndex, headerEnd))) continue;
    if (code[jsonStart] !== '{') {
      issues.push({ phase, code: 'unsupported-table-directive', detail: code.slice(start, headerEnd) });
      continue;
    }
    try {
      const jsonEnd = valueEnd(code, jsonStart);
      const parsed: unknown = JSON.parse(code.slice(jsonStart, jsonEnd));
      const tailEnd = code.indexOf('\n', jsonEnd);
      if (masked.slice(jsonEnd, tailEnd < 0 ? code.length : tailEnd).trim()) {
        issues.push({ phase, code: 'unsupported-table-directive', detail: code.slice(start, jsonEnd) });
        pattern.lastIndex = jsonEnd;
        continue;
      }
      const spans = properties(code, jsonStart, jsonEnd);
      const names = spans.map(property => property.name);
      for (const name of names) if (!tableName.test(name)) issues.push({ phase, table: name, code: 'invalid-table-name' });
      if (new Set(names).size !== names.length) {
        issues.push({ phase, code: 'duplicate-table-name' });
      } else if (!isObject(parsed) || Object.values(parsed).some(rows => !Array.isArray(rows) || rows.some(row => !isObject(row)))) {
        issues.push({ phase, code: 'invalid-table-rows' });
      } else if (!hasLosslessJsonNumbers(code.slice(jsonStart, jsonEnd)) ||
        !preservesJsonMembers(code.slice(jsonStart, jsonEnd), JSON.stringify(parsed))) {
        // Serializing another cell or table must not round a number or discard a repeated column.
        issues.push({ phase, code: 'unsupported-table-directive' });
      } else {
        blocks.push({ phase, ...(match[2] ? { negated: true } : {}), start, end: jsonEnd, jsonStart, jsonEnd, tables: parsed as TestTableBlock['tables'] });
      }
      pattern.lastIndex = jsonEnd;
    } catch (error) {
      issues.push({ phase, code: 'invalid-json', detail: (error as Error).message });
    }
  }
  return { blocks, issues };
}

function equal(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((value, index) => equal(value, right[index]));
  if (isObject(left) && isObject(right)) return Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(key => Object.prototype.hasOwnProperty.call(right, key) && equal(left[key], right[key]));
  return false;
}

function assertRows(rows: Record<string, unknown>[]): void {
  const seen = new Set<unknown>();
  const valid = (value: unknown): boolean => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
    if (!Array.isArray(value) && (!isObject(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))) return false;
    if (seen.has(value)) return false;
    seen.add(value);
    const result = Array.isArray(value)
      ? Object.keys(value).length === value.length && Array.from({ length: value.length }, (_, index) => Object.prototype.hasOwnProperty.call(value, index) && valid(value[index])).every(Boolean)
      : Object.values(value).every(valid);
    seen.delete(value);
    return result;
  };
  if (!Array.isArray(rows) || rows.some(row => !isObject(row)) || !valid(rows)) throw new Error('invalid-table-rows');
}

function assertName(name: string): void {
  if (!tableName.test(name)) throw new Error('invalid-table-name');
}

export function addTestTable(code: string, phase: TestTablePhase, name: string, rows: Record<string, unknown>[] = []): string {
  assertName(name); assertRows(rows);
  const { blocks, issues } = parseTestTables(code);
  const existing = blocks.filter(block => !block.negated && block.phase === phase && Object.prototype.hasOwnProperty.call(block.tables, name));
  if (existing.length) {
    if (existing.length === 1 && equal(existing[0].tables[name], rows)) return code;
    throw new Error('table-already-exists');
  }
  // A positive insertion must never be merged into an exclusion.
  const target = blocks.find(block => !block.negated && block.phase === phase);
  if (target) {
    const comma = Object.keys(target.tables).length ? ',' : '';
    return code.slice(0, target.jsonEnd - 1) + comma + JSON.stringify(name) + ':' + JSON.stringify(rows) + code.slice(target.jsonEnd - 1);
  }
  if (issues.some(issue => issue.phase === phase)) throw new Error('unsupported-table-directive');
  const eol = code.includes('\r\n') ? '\r\n' : '\n';
  let offset = code.length;
  if (phase === 'input') {
    const masked = maskXpSource(code), top = topLevelLines(masked);
    const firstEvent = /^[\t \uFEFF]*(expect\b|\{)/gm;
    let match: RegExpExecArray | null;
    while ((match = firstEvent.exec(masked))) {
      if (top.has(match.index)) { offset = match.index; break; }
    }
  }
  if (offset === 0 && code[0] === '\uFEFF') offset++;
  const before = code.slice(0, offset), after = code.slice(offset);
  const prefix = before && !/[\r\n]$/.test(before) && before !== '\uFEFF' ? eol : '';
  const suffix = after || /[\r\n]$/.test(before) ? eol : '';
  return before + prefix + (phase === 'expectation' ? 'expect ' : '') + 'table_list ' + JSON.stringify({ [name]: rows }) + suffix + after;
}

export function updateTestTable(code: string, blockIndex: number, name: string, rows: Record<string, unknown>[], newName = name): string {
  assertName(newName); assertRows(rows);
  const block = parseTestTables(code).blocks[blockIndex];
  if (!block) throw new Error('table-block-not-found');
  const spans = properties(code, block.jsonStart, block.jsonEnd);
  const target = spans.find(property => property.name === name);
  if (!target) throw new Error('table-not-found');
  if (newName !== name && Object.prototype.hasOwnProperty.call(block.tables, newName)) throw new Error('table-already-exists');
  if (newName === name && equal(block.tables[name], rows)) return code;
  return code.slice(0, target.keyStart) + (newName === name ? code.slice(target.keyStart, target.keyEnd) : JSON.stringify(newName)) + code.slice(target.keyEnd, target.valueStart) + JSON.stringify(rows) + code.slice(target.valueEnd);
}

export function removeTestTable(code: string, blockIndex: number, name: string): string {
  const block = parseTestTables(code).blocks[blockIndex];
  if (!block) throw new Error('table-block-not-found');
  const spans = properties(code, block.jsonStart, block.jsonEnd);
  const index = spans.findIndex(property => property.name === name);
  if (index < 0) throw new Error('table-not-found');
  if (spans.length === 1) return code.slice(0, block.start) + code.slice(block.end);
  const start = index === spans.length - 1 ? spans[index - 1].valueEnd : spans[index].keyStart;
  const end = index === spans.length - 1 ? spans[index].valueEnd : spans[index + 1].keyStart;
  return code.slice(0, start) + code.slice(end);
}

export function validateTestTables(code: string, schemas: readonly TestTableSchema[]): TestTableIssue[] {
  const parsed = parseTestTables(code);
  const issues = [...parsed.issues];
  parsed.blocks.forEach((block, blockIndex) => {
    for (const [table, rows] of Object.entries(block.tables)) {
      const candidates = schemas.filter(schema => schema.name === table);
      const base = { phase: block.phase, blockIndex, table };
      if (candidates.length !== 1) {
        issues.push({ ...base, code: candidates.length ? 'ambiguous-schema' : 'unknown-schema' });
        continue;
      }
      const fields = new Map(candidates[0].columns.map(column => [column.name, column]));
      for (const column of candidates[0].columns) {
        if (column.type !== 'composite' && !scalarTypes.has(column.type)) issues.push({ ...base, column: column.name, code: 'unsupported-column-type', detail: column.type });
      }
      rows.forEach((row, rowIndex) => {
        const at = { ...base, row: rowIndex };
        if (block.phase === 'input') {
          for (const column of fields.values()) {
            if (scalarTypes.has(column.type) && !column.nullable && !Object.prototype.hasOwnProperty.call(row, column.name)) issues.push({ ...at, column: column.name, code: 'required-column' });
          }
        }
        for (const [columnName, value] of Object.entries(row)) {
          const column = fields.get(columnName) ?? reservedColumns.find(field => field.name === columnName);
          if (!column) { issues.push({ ...at, column: columnName, code: 'unknown-column' }); continue; }
          if (column.type === 'composite') { issues.push({ ...at, column: columnName, code: 'unsupported-virtual-column' }); continue; }
          if (!scalarTypes.has(column.type)) continue;
          if (value === null) {
            if (!column.nullable) issues.push({ ...at, column: columnName, code: 'null-not-allowed' });
            continue;
          }
          if ((column.type === 'Datetime' || column.type === 'DateTime') && typeof value === 'string') {
            issues.push({ ...at, column: columnName, code: 'unsupported-datetime-format', detail: 'Datetime test rows use numeric Unix seconds' });
          } else if ((column.type === 'String' || column.type === 'Regex') ? typeof value !== 'string' : typeof value !== 'number' || !Number.isFinite(value)) {
            issues.push({ ...at, column: columnName, code: 'wrong-type', detail: column.type });
          }
        }
      });
    }
  });
  return issues;
}
