import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import type * as vscode from 'vscode';
import { runWithConcurrency } from '../helpers/runWithConcurrency';
import { isProductionRepositoryPath } from '../helpers/repositoryPaths';
import { finishIndex, buildInTurns } from '../helpers/indexProgress';
import { metadataRelationSteps } from './metadataRelations';
import { isTransientContentArtifact } from '../helpers/transientContentArtifacts';

export type ContentRelationKind =
  | 'normalization'
  | 'correlation'
  | 'enrichment'
  | 'aggregation'
  | 'macro'
  | 'table';

export interface ContentRelationItem {
  kind: ContentRelationKind;
  path: string;
  directory: string;
  name: string;
  id: string;
  packageRoot?: string;
}

export interface ContentRelationSelection {
  kind: ContentRelationKind;
  id?: string;
  path?: string;
}

export interface ContentRelationEvidence {
  path: string;
  line: number;
  text: string;
  kind: 'producer' | 'macro' | 'table' | 'normalization-fields' | 'pattern' | 'metadata';
}

export interface ContentRelationMatch {
  origin?: 'metadata' | 'code';
  item: ContentRelationItem;
  confidence: 'exact' | 'candidate';
  direct: boolean;
  chain: ContentRelationItem[];
  evidence: ContentRelationEvidence[];
}

export interface ContentRelationsResult {
  selected: ContentRelationItem[];
  correlations: ContentRelationMatch[];
  /** Reachable production test owners; correlations remains the CR-only Relations view. */
  testOwners?: ContentRelationMatch[];
  warnings: string[];
  completed: boolean;
}

export interface ContentRelationsIndex {
  root: string;
  items: ContentRelationItem[];
  warnings: string[];
  completed: boolean;
  findConsumers(
    selection: ContentRelationSelection,
    token?: vscode.CancellationToken
  ): ContentRelationsResult;
}

export interface ContentRelationsInventory {
  root: string;
  items: ContentRelationItem[];
  folders: string[];
  warnings: string[];
  completed: boolean;
}

export interface ContentRelationSource {
  path: string;
  code: string;
}

export interface ContentRelationsBuildOptions {
  /** Absolute source paths from open dirty documents; no documents are written. */
  sourceOverrides?: Map<string, string>;
  onProgress?: (progress: ContentRelationsProgress) => void;
}

export interface ContentRelationsProgress {
  phase: 'inventory' | 'sources' | 'graph';
  completedFiles: number;
  totalFiles: number;
}

type Token = { value: string; line: number; quoted: boolean };
type Literal = { value: string; token: Token; folded?: boolean };
type Reference = {
  name: string;
  kind: 'producer' | 'macro' | 'table' | 'pattern';
  token: Token;
  folded?: boolean;
};
type Node = {
  item: ContentRelationItem;
  references: Reference[];
  predicates: Map<string, Literal[]>;
  assignments: Map<string, Literal[]>;
  filters?: { parts: Token[]; first: number; last: number }[];
  lines: string[];
};
type Edge = {
  consumer: Node;
  confidence: 'exact' | 'candidate';
  evidence: ContentRelationEvidence;
};

const canonical = (file: string) => {
  const absolute = path.resolve(file);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};
const kinds: Record<string, ContentRelationKind> = {
  '.xp': 'normalization',
  '.co': 'correlation',
  '.en': 'enrichment',
  '.agr': 'aggregation',
  '.flt': 'macro',
  '.tl': 'table'
};
const ignoredDirectories = new Set([
  '.git', 'node_modules', 'out', 'dist', 'build', '.cache', '.vscode-test',
  '__pycache__', 'coverage', 'fixtures', '__fixtures__', 'testfixture', 'testfixtures',
  'tests', 'i18n'
]);
const ignoredSegment = (name: string) => {
  const lower = name.toLowerCase();
  return ignoredDirectories.has(lower) || isTransientContentArtifact(name);
};
/** Scope used by the source inventory, including directory lifecycle events. */
export function isContentRelationsInventoryPath(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  const segments = relative ? relative.split(path.sep) : [];
  return !path.isAbsolute(relative) && !segments.includes('..') &&
    !['contracts', '_extra'].includes(segments[0]?.toLowerCase()) && !segments.some(ignoredSegment);
}

export function isContentRelationsSourcePath(root: string, file: string): boolean {
  return isContentRelationsInventoryPath(root, file) &&
    (Object.prototype.hasOwnProperty.call(kinds, path.extname(file).toLowerCase()) ||
     path.basename(file).toLowerCase() === 'metainfo.yaml');
}

const producerFields = new Set(['id', 'correlation_name', 'event_src.rule']);
const discriminatorFields = new Set([
  'event_src.vendor', 'event_src.title', 'event_src.provider', 'event_src.subsys', 'msgid'
]);

/** Comments and quoted text are tokens, never executable XP references. */
function tokenize(code: string): Token[] {
  const tokens: Token[] = [];
  let offset = 0;
  let line = 1;
  while (offset < code.length) {
    if (/\s/.test(code[offset])) {
      if (code[offset++] === '\n') line++;
      continue;
    }
    if (code[offset] === '#' || code.slice(offset, offset + 2) === '//') {
      while (offset < code.length && code[offset] !== '\n') offset++;
      continue;
    }
    if (code.slice(offset, offset + 2) === '/*') {
      offset += 2;
      while (offset < code.length && code.slice(offset, offset + 2) !== '*/') {
        if (code[offset++] === '\n') line++;
      }
      offset += 2;
      continue;
    }
    const startLine = line;
    if (code[offset] === '"' || code[offset] === "'") {
      const quote = code[offset++];
      let value = '';
      while (offset < code.length) {
        const character = code[offset++];
        if (character === '\n') line++;
        if (character === quote) {
          // XP/YAML-style doubled quotes occur in patterns and quoted values.
          if (code[offset] === quote) {
            value += quote;
            offset++;
            continue;
          }
          break;
        }
        if (character === '\\' && offset < code.length) {
          const escaped = code[offset++];
          value += escaped === quote || escaped === '\\' ? escaped : '\\' + escaped;
        } else value += character;
      }
      tokens.push({ value, quoted: true, line: startLine });
      continue;
    }
    const word = /^[\w$.]+/.exec(code.slice(offset));
    if (word) {
      tokens.push({ value: word[0], quoted: false, line: startLine });
      offset += word[0].length;
      continue;
    }
    const pair = code.slice(offset, offset + 2);
    const value = ['==', '!=', '::', '>=', '<=', '->'].includes(pair) ? pair : code[offset];
    tokens.push({ value, quoted: false, line: startLine });
    offset += value.length;
  }
  return tokens;
}

const literal = (token?: Token): token is Token =>
  !!token && (token.quoted || /^-?\d+(?:\.\d+)?$/.test(token.value));
const append = (target: Map<string, Literal[]>, field: string, value: Literal) =>
  target.set(field, [...(target.get(field) || []), value]);

function analyze(parts: Token[]): Pick<Node, 'references' | 'predicates' | 'assignments'> {
  const references: Reference[] = [];
  const predicates = new Map<string, Literal[]>();
  const assignments = new Map<string, Literal[]>();
  const addPredicate = (field: string, value: Token, folded = false) => {
    append(predicates, field, { value: value.value, token: value, folded });
    if (producerFields.has(field))
      references.push({ name: value.value, token: value, folded, kind: 'producer' });
  };
  const fieldAt = (index: number) =>
    !parts[index]?.quoted &&
    (producerFields.has(parts[index]?.value) || discriminatorFields.has(parts[index]?.value));
  const tableQueryTokens = new Set<number>();
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].quoted || parts[i].value !== 'query') continue;
    let cursor = i + 1;
    while (cursor < parts.length && parts[cursor].value !== '{') cursor++;
    let depth = 0;
    for (; cursor < parts.length; cursor++) {
      if (parts[cursor].quoted) { tableQueryTokens.add(cursor); continue; }
      if (parts[cursor].value === '{') depth++;
      if (parts[cursor].value === '}') depth--;
      tableQueryTokens.add(cursor);
      if (depth === 0) break;
    }
  }
  for (let i = 0; i < parts.length; i++) {
    const current = parts[i];
    if (current.quoted) continue;
    if (
      ['filter', 'table'].includes(current.value) && parts[i + 1]?.value === '::' &&
      parts[i + 2] && !parts[i + 2].quoted
    ) references.push({ name: parts[i + 2].value, token: current,
      kind: current.value === 'filter' ? 'macro' : 'table' });
    if (['from', 'insert_into', 'remove_from'].includes(current.value) &&
        parts[i + 1] && !parts[i + 1].quoted && /^[\w]+$/.test(parts[i + 1].value)) {
      references.push({ name: parts[i + 1].value, token: current, kind: 'table' });
    }
    if (fieldAt(i) && !tableQueryTokens.has(i)) {
      if (parts[i + 1]?.value === '=' && literal(parts[i + 2]))
        append(assignments, current.value, { value: parts[i + 2].value, token: current });
      if (parts[i + 1]?.value === '==' && literal(parts[i + 2]))
        addPredicate(current.value, parts[i + 2]);
      if (parts[i - 1]?.value === '==' && literal(parts[i - 2]))
        addPredicate(current.value, parts[i - 2]);
      if (parts[i - 2]?.value === 'lower' && parts[i - 1]?.value === '(' &&
          parts[i + 1]?.value === ')' && parts[i + 2]?.value === '==' && literal(parts[i + 3]))
        addPredicate(current.value, parts[i + 3], true);
    }
    // in_list(["A", "B"], id) and in_list([..], lower(correlation_name)).
    if (!tableQueryTokens.has(i) && current.value === 'in_list' && parts[i + 1]?.value === '(' && parts[i + 2]?.value === '[') {
      let cursor = i + 3;
      const values: Token[] = [];
      while (literal(parts[cursor])) {
        values.push(parts[cursor++]);
        if (parts[cursor]?.value !== ',') break;
        cursor++;
      }
      if (parts[cursor]?.value === ']' && parts[cursor + 1]?.value === ',') {
        let field = cursor + 2;
        const folded = parts[field]?.value === 'lower' && parts[field + 1]?.value === '(';
        if (folded) field += 2;
        if (fieldAt(field)) values.forEach((value) => addPredicate(parts[field].value, value, folded));
      }
    }
    if (!tableQueryTokens.has(i) && current.value === 'match' && parts[i + 1]?.value === '(' &&
        fieldAt(i + 2) && producerFields.has(parts[i + 2].value) &&
        parts[i + 3]?.value === ',' && parts[i + 4]?.quoted)
      references.push({ name: parts[i + 4].value, token: current, kind: 'pattern' });
  }
  return { references, predicates, assignments };
}

function packageRoot(root: string, file: string): string | undefined {
  const segments = path.relative(root, file).split(path.sep);
  const position = segments.findIndex((segment) => segment.toLowerCase() === 'packages');
  return position >= 0 && segments[position + 1]
    ? path.join(root, ...segments.slice(0, position + 2)) : undefined;
}

type SourceSelector = { key: string; base: string; members: string[]; lowered: boolean };

/** Deliberately small expressions: a complete variable/member selector, optionally lower(). */
function sourceSelector(parts: Token[]): SourceSelector | undefined {
  let lowered = false;
  if (parts[0]?.value === 'lower' && !parts[0].quoted && parts[1]?.value === '(' && parts[parts.length - 1]?.value === ')') {
    lowered = true; parts = parts.slice(2, -1);
  }
  if (!parts.length || parts[0].quoted || !/^\$[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(parts[0].value)) return;
  const [base, ...dotted] = parts[0].value.split('.'), members = dotted.map(value => 's:' + value);
  for (let index = 1; index < parts.length; index += 3) {
    if (parts[index].value !== '[' || parts[index].quoted || !literal(parts[index + 1]) ||
        parts[index + 2]?.value !== ']' || parts[index + 2].quoted) return;
    members.push((parts[index + 1].quoted ? 's:' : 'n:') + parts[index + 1].value);
  }
  return { key: JSON.stringify([base, ...members]), base, members, lowered };
}

function withoutOuterParens(parts: Token[]): Token[] {
  while (parts[0]?.value === '(' && !parts[0].quoted && parts[parts.length - 1]?.value === ')') {
    let depth = 0, wraps = true;
    for (let index = 0; index < parts.length; index++) {
      if (parts[index].quoted) continue;
      if (parts[index].value === '(') depth++;
      if (parts[index].value === ')' && --depth === 0 && index !== parts.length - 1) { wraps = false; break; }
    }
    if (!wraps || depth !== 0) break;
    parts = parts.slice(1, -1);
  }
  return parts;
}

/** Only guaranteed COND equalities and complete, unconditional assignments become NF facts. */
function refineNormalizationAssignments(parts: Token[], source: string, assignments: Map<string, Literal[]>): void {
  const cond = /(?:^|\n)COND\s*=([^\n]*(?:\n[ \t]+[^\n]+)*)/.exec(source)?.[1];
  const constraints = cond ? tokenize(cond) : [];
  const guaranteed = new Map<string, Literal[]>();
  const selectorKey = (selector: SourceSelector) => selector.key + ':' + selector.lowered;
  const collect = (input: Token[]) => {
    const atom = withoutOuterParens(input);
    let depth = 0, start = 0;
    for (let index = 0; index < atom.length; index++) {
      if (atom[index].quoted) continue;
      if (['(', '[', '{'].includes(atom[index].value)) depth++;
      if ([')', ']', '}'].includes(atom[index].value)) depth--;
      if (!depth && atom[index].value === 'and') { collect(atom.slice(start, index)); start = index + 1; }
    }
    if (start) { collect(atom.slice(start)); return; }
    const equal = atom.findIndex(token => !token.quoted && token.value === '==');
    if (equal < 0) return;
    for (const [expression, value] of [[atom.slice(0, equal), atom.slice(equal + 1)],
      [atom.slice(equal + 1), atom.slice(0, equal)]] as [Token[], Token[]][]) {
      const selector = sourceSelector(expression);
      if (selector && value.length === 1 && literal(value[0]))
        append(guaranteed, selectorKey(selector), {value: value[0].value, token: value[0]});
    }
  };
  // OR/NOT guarantees require a real expression evaluator; do not guess from a branch.
  if (!constraints.some(token => !token.quoted && ['or', 'not'].includes(token.value))) collect(constraints);
  const depths: number[] = [];
  let depth = 0;
  for (const [index, token] of parts.entries()) {
    if (!token.quoted && ['endif', 'endswitch', 'endsubformula'].includes(token.value)) depth = Math.max(0, depth - 1);
    depths[index] = depth;
    if (!token.quoted && ['if', 'switch', 'subformula'].includes(token.value)) depth++;
  }
  const rhs = (index: number): Token[] => {
    const first = index + 2;
    if (!parts[first]) return [];
    let end = first;
    while (end < parts.length && parts[end].line === parts[first].line) end++;
    // A line break followed by an expression continuation is not a statement boundary.
    if (parts[end] && !parts[end].quoted && ['+', '-', '*', '/', '%', '?', '[', '.', 'and', 'or'].includes(parts[end].value)) return [];
    const value = parts.slice(first, end);
    if (value[value.length - 1]?.value === ';' && !value[value.length - 1].quoted) value.pop();
    return value;
  };
  const mutatedBases = new Set<string>();
  for (let index = 0; index < parts.length; index++) {
    if (parts[index].quoted || !parts[index].value.startsWith('$')) continue;
    for (let cursor = index + 1; cursor < parts.length && parts[cursor].line === parts[index].line; cursor++)
      if (!parts[cursor].quoted && parts[cursor].value === '=') mutatedBases.add(parts[index].value.split('.')[0]);
  }
  const eventlogs = parts.map((token, index) => ({token, index})).filter(({token, index}) =>
    !token.quoted && token.value === 'EVENTLOG' && parts[index + 1]?.value === '=');
  let eventlog: { text: boolean; value: string };
  if (eventlogs.length === 1 && depths[eventlogs[0].index] === 0) {
    const expression = rhs(eventlogs[0].index);
    const match = expression.length === 1 && expression[0].quoted &&
      /^EventID(\.text)?\s*=\s*(["'])(\d+)\2$/.exec(expression[0].value.trim());
    if (match) eventlog = {text: !!match[1], value: match[3]};
  }
  const refined = new Map<string, Literal[]>(), unknown = new Set<string>();
  for (let index = 0; index < parts.length - 2; index++) {
    const token = parts[index], field = token.value;
    if (token.quoted || !discriminatorFields.has(field) || parts[index + 1].value !== '=') continue;
    const expression = rhs(index);
    if (depths[index]) { unknown.add(field); continue; }
    let values: Literal[];
    if (expression.length === 1 && literal(expression[0])) values = [{value: expression[0].value, token}];
    else {
      const selector = sourceSelector(expression);
      if (selector && !mutatedBases.has(selector.base)) {
        values = guaranteed.get(selectorKey(selector));
        if (!values && selector.lowered)
          values = guaranteed.get(selector.key + ':false')?.map(value => ({...value, value: value.value.toLowerCase()}));
        if (!values && field === 'msgid' && eventlog && selector.base === '$EventID' &&
            (eventlog.text ? selector.members.length === 1 && selector.members[0] === 's:text' : !selector.members.length))
          values = [{value: eventlog.value, token}];
      }
    }
    // An unsupported overwrite cannot leave an earlier literal advertised as guaranteed.
    if (!values?.length) unknown.add(field);
    else for (const value of values) append(refined, field, {...value, token});
  }
  for (const field of discriminatorFields) {
    if (unknown.has(field)) assignments.delete(field);
    else if (refined.has(field)) assignments.set(field, refined.get(field));
  }
}

function parseSource(root: string, source: ContentRelationSource, warnings: string[]): Node[] {
  const kind = kinds[path.extname(source.path).toLowerCase()];
  if (!kind || !isProductionRepositoryPath(root, source.path)) return [];
  const relative = path.relative(root, source.path).split(path.sep);
  if (relative.some(ignoredSegment) ||
      ['contracts', '_extra'].includes(relative[0]?.toLowerCase())) return [];
  const directory = path.dirname(source.path);
  const name = path.basename(directory);
  const item = (id: string): ContentRelationItem => ({
    path: path.resolve(source.path), directory, name, id, kind,
    packageRoot: packageRoot(root, source.path)
  });
  const lines = source.code.split(/\r?\n/);
  if (kind === 'table') {
    try {
      const schema = yaml.load(source.code) as { name?: unknown };
      const id = typeof schema?.name === 'string' && schema.name ? schema.name : name;
      if (id === name && schema?.name !== name)
        warnings.push(`Table name is missing; directory name is used for search: ${source.path}`);
      return [{ item: item(id), references: [], predicates: new Map(), assignments: new Map(), lines: [] }];
    } catch (error) {
      warnings.push(`Cannot parse table schema; directory name is used for search: ${source.path}: ${error.message}`);
      return [{ item: item(name), references: [], predicates: new Map(), assignments: new Map(), lines: [] }];
    }
  }
  const parts = tokenize(source.code);
  if (kind === 'macro') {
    const result: Node[] = [];
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].quoted || parts[i].value !== 'filter' || parts[i + 1]?.quoted ||
          parts[i + 2]?.value !== '(') continue;
      let start = i + 3;
      while (start < parts.length && parts[start].value !== '{') start++;
      if (start >= parts.length) continue;
      let end = start + 1;
      let depth = 1;
      for (; end < parts.length && depth; end++) {
        if (parts[end].quoted) continue;
        if (parts[end].value === '{') depth++;
        if (parts[end].value === '}') depth--;
      }
      const body = parts.slice(start + 1, end - 1);
      result.push({ item: item(parts[i + 1].value), ...analyze(body),
        filters: [{parts: body, first: parts[start].line, last: parts[end - 1].line}], lines });
      i = end - 1;
    }
    if (!result.length) {
      warnings.push(`No macro declaration found; directory name is used for search: ${source.path}`);
      result.push({ item: item(name), ...analyze(parts), lines });
    }
    return result;
  }
  let id: string;
  if (kind === 'normalization') {
    const at = parts.findIndex((part, i) => !part.quoted && part.value === 'id' &&
      parts[i + 1]?.value === '=' && parts[i + 2]?.quoted);
    id = at >= 0 ? parts[at + 2].value : name;
  } else {
    const at = parts.findIndex((part, i) => !part.quoted &&
      ['rule', 'enrichment', 'aggregation', 'aggregate'].includes(part.value) &&
      !parts[i + 1]?.quoted && /^[\w]+$/.test(parts[i + 1]?.value || ''));
    id = at >= 0 ? parts[at + 1].value : name;
  }
  const analysis = analyze(parts);
  if (kind === 'normalization') refineNormalizationAssignments(parts, source.code, analysis.assignments);
  const filters: NonNullable<Node['filters']> = [];
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i].quoted || parts[i].value !== 'filter' || parts[i + 1].value !== '{') continue;
    let end = i + 2, depth = 1;
    for (; end < parts.length && depth; end++) {
      if (parts[end].quoted) continue;
      if (parts[end].value === '{') depth++;
      if (parts[end].value === '}') depth--;
    }
    filters.push({parts: parts.slice(i + 2, end - 1), first: parts[i].line, last: parts[end - 1].line});
    i = end - 1;
  }
  return [{ item: item(id), ...analysis, filters, lines }];
}

/**
 * The actual parser projection used by NF static discovery, not runtime XP
 * equivalence. Evidence locations do not affect its outgoing dependency graph.
 * Unsupported expressions retain the parser's existing unknown facts.
 */
export function normalizationRelationDependencySignature(root: string, source: ContentRelationSource): string | undefined {
  if (path.extname(source.path).toLowerCase() !== '.xp') return;
  const relative = path.relative(path.resolve(root), path.resolve(source.path));
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return;
  const nodes = parseSource(path.resolve(root), source, []);
  if (nodes.length !== 1 || nodes[0].item.kind !== 'normalization') return;
  const values = (entries: Map<string, Literal[]>) => [...entries].map(([field, literals]) =>
    [field, literals.map(value => [value.value, value.folded === true])]);
  return JSON.stringify(nodes.map(node => ({
    item: { ...node.item, path: canonical(node.item.path), directory: canonical(node.item.directory),
      packageRoot: node.item.packageRoot && canonical(node.item.packageRoot) },
    references: node.references.map(reference => [reference.kind, reference.name, reference.folded === true]),
    predicates: values(node.predicates),
    assignments: values(node.assignments),
    filters: node.filters?.map(filter => filter.parts.map(token => [token.value, token.quoted]))
  })));
}

/** Three-valued evaluation: unsupported/dynamic atoms stay unknown, not false. */
function possibleFilter(parts: Token[], values: Map<string, Literal[]>, macro: (name: string) => boolean | undefined): boolean | undefined {
  const top: number[] = [];
  let depth = 0;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].quoted) continue;
    if (['(', '[', '{'].includes(parts[i].value)) depth++;
    if ([')', ']', '}'].includes(parts[i].value)) depth--;
    if (!depth) top.push(i);
  }
  if (parts[0]?.value === '(' && !parts[0].quoted && top[0] === parts.length - 1)
    return possibleFilter(parts.slice(1, -1), values, macro);
  for (const operator of ['or', 'and']) {
    const at = top.filter(i => parts[i].value === operator);
    if (!at.length) continue;
    const ranges = [-1, ...at, parts.length];
    const answers = ranges.slice(1).map((end, i) => possibleFilter(parts.slice(ranges[i] + 1, end), values, macro));
    if (operator === 'or') return answers.includes(true) ? true : answers.every(v => v === false) ? false : undefined;
    return answers.includes(false) ? false : answers.every(v => v === true) ? true : undefined;
  }
  if (parts[0]?.value === 'not' && !parts[0].quoted) {
    const answer = possibleFilter(parts.slice(1), values, macro);
    return answer === undefined ? undefined : !answer;
  }
  if (parts[0]?.value === 'filter' && parts[1]?.value === '::' && !parts[2]?.quoted &&
      parts[3]?.value === '(' && parts[parts.length - 1]?.value === ')') {
    let nested = 0;
    for (let index = 3; index < parts.length; index++) {
      if (parts[index].quoted) continue;
      if (parts[index].value === '(') nested++;
      if (parts[index].value === ')' && --nested === 0 && index !== parts.length - 1) return undefined;
    }
    return nested === 0 ? macro(parts[2].value) : undefined;
  }
  const field = (expression: Token[]): {name: string; folded: boolean} | undefined => {
    let folded = false;
    if (expression[0]?.value === 'lower' && !expression[0].quoted && expression[1]?.value === '(' &&
        expression[expression.length - 1]?.value === ')') {
      folded = true; expression = expression.slice(2, -1);
    }
    return expression.length === 1 && !expression[0].quoted &&
      (producerFields.has(expression[0].value) || discriminatorFields.has(expression[0].value))
      ? {name: expression[0].value, folded} : undefined;
  };
  let selected: ReturnType<typeof field>, expected: Literal[];
  const equal = parts.findIndex(token => !token.quoted && token.value === '==');
  if (equal >= 0) {
    for (const [expression, constant] of [[parts.slice(0, equal), parts.slice(equal + 1)],
      [parts.slice(equal + 1), parts.slice(0, equal)]] as [Token[], Token[]][]) {
      const candidate = field(expression);
      if (candidate && constant.length === 1 && literal(constant[0])) {
        selected = candidate; expected = [{value: constant[0].value, token: constant[0], folded: candidate.folded}]; break;
      }
    }
  } else if (parts[0]?.value === 'in_list' && !parts[0].quoted && parts[1]?.value === '(' && parts[2]?.value === '[' &&
      parts[parts.length - 1]?.value === ')') {
    let cursor = 3;
    const constants: Token[] = [];
    while (literal(parts[cursor])) {
      constants.push(parts[cursor++]);
      if (parts[cursor]?.value !== ',') break;
      cursor++;
    }
    if (parts[cursor]?.value === ']' && parts[cursor + 1]?.value === ',') {
      selected = field(parts.slice(cursor + 2, -1));
      if (selected) expected = constants.map(token => ({value: token.value, token, folded: selected.folded}));
    }
  }
  // A literal prefix inside a computed RHS/function is not a whole comparison.
  if (!selected || !expected?.length) return undefined;
  const actual = values.get(selected.name);
  if (!actual?.length) return undefined;
  const matches = actual.map(value => expected.some(wanted => wanted.folded
    ? value.value.toLowerCase() === wanted.value : value.value === wanted.value));
  return matches.every(Boolean) ? true : matches.some(Boolean) ? undefined : false;
}

function evidence(node: Node, token: Token, kind: ContentRelationEvidence['kind']): ContentRelationEvidence {
  return { path: node.item.path, line: token.line,
    text: (node.lines[token.line - 1] || '').trim().slice(0, 300), kind };
}

function wildcard(pattern: string): RegExp {
  return new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}

function* indexNodes(
  root: string, nodes: Node[], warnings: string[], completed: boolean,
  token?: vscode.CancellationToken, metadataSources: ContentRelationSource[] = []
): Generator<void, ContentRelationsIndex> {
  const metadata = yield* metadataRelationSteps(nodes.map(node => node.item), metadataSources);
  warnings.push(...metadata.warnings);
  const reverse = new Map<Node, Edge[]>();
  const identities = new Map<string, Node[]>();
  for (const node of nodes) {
    yield;
    const group = node.item.kind === 'macro' ? 'macro' : node.item.kind === 'table' ? 'table' : 'producer';
    const key = group + ':' + node.item.id.toLowerCase();
    identities.set(key, [...(identities.get(key) || []), node]);
  }
  const addEdge = (producer: Node, consumer: Node, confidence: Edge['confidence'], proof: ContentRelationEvidence) => {
    const existing = reverse.get(producer) || [];
    if (!existing.some((edge) => edge.consumer === consumer && edge.confidence === confidence &&
        edge.evidence.line === proof.line && edge.evidence.path === proof.path))
      reverse.set(producer, [...existing, { consumer, confidence, evidence: proof }]);
  };
  const resolve = (consumer: Node, reference: Reference) => {
    const matches = identities.get(reference.kind + ':' + reference.name.toLowerCase()) || [];
    const exact = matches.filter((node) => reference.folded || node.item.id === reference.name);
    const local = exact.filter((node) => node.item.packageRoot && consumer.item.packageRoot &&
      canonical(node.item.packageRoot) === canonical(consumer.item.packageRoot));
    const common = exact.filter((node) => !node.item.packageRoot);
    const preferred = local.length ? local :
      ['macro', 'table'].includes(reference.kind) && common.length ? common : exact;
    if (preferred.length === 1) addEdge(preferred[0], consumer, 'exact', evidence(consumer, reference.token, reference.kind));
    else if (preferred.length > 1)
      warnings.push(`Ambiguous ${reference.kind} ${reference.name} (${preferred.length} declarations): ${consumer.item.path}:${reference.token.line}`);
    else if (reference.kind !== 'producer')
      warnings.push(`Unresolved ${reference.kind} ${reference.name}: ${consumer.item.path}:${reference.token.line}`);
  };
  const producers = nodes.filter((node) => !['macro', 'table'].includes(node.item.kind));
  const compatible = (producer: Node, consumer: Node, line: number, seen = new Set<Node>()): boolean => {
    const evaluate = (node: Node, selectedLine?: number): boolean | undefined => {
      if (seen.has(node)) return undefined;
      seen.add(node);
      const scopes = node.filters?.filter(scope => selectedLine === undefined ||
        scope.first <= selectedLine && scope.last >= selectedLine) ?? [];
      const answers = scopes.map(scope => possibleFilter(scope.parts, producer.assignments, name => {
        const matches = identities.get('macro:' + name?.toLowerCase()) ?? [];
        const local = matches.filter(candidate => candidate.item.packageRoot === node.item.packageRoot);
        const common = matches.filter(candidate => !candidate.item.packageRoot);
        const preferred = local.length ? local : common.length ? common : matches;
        return preferred.length === 1 ? evaluate(preferred[0]) : undefined;
      }));
      seen.delete(node);
      return !answers.length || answers.some(answer => answer === undefined) ? undefined : answers.some(Boolean);
    };
    return evaluate(consumer, line) !== false;
  };
  for (const consumer of nodes) {
    yield;
    if (token?.isCancellationRequested) { completed = false; break; }
    if (consumer.item.kind === 'normalization') continue;
    for (const reference of consumer.references) {
      if (reference.kind !== 'pattern') resolve(consumer, reference);
      else {
        const pattern = wildcard(reference.name);
        for (const producer of producers.filter((node) => pattern.test(node.item.id)))
          addEdge(producer, consumer, 'candidate', evidence(consumer, reference.token, 'pattern'));
      }
    }
  }
  // Cheap inverted discriminator lookup; never NF x every correlation pair.
  const literalConsumers = new Map<string, Set<Node>>();
  for (const consumer of nodes.filter((node) => node.item.kind !== 'normalization')) {
    yield;
    for (const [field, values] of consumer.predicates) {
      if (!discriminatorFields.has(field)) continue;
      for (const value of values) {
        const key = field + ':' + value.value.toLowerCase();
        if (!literalConsumers.has(key)) literalConsumers.set(key, new Set());
        literalConsumers.get(key).add(consumer);
      }
    }
  }
  for (const producer of nodes.filter((node) => node.item.kind === 'normalization')) {
    yield;
    if (token?.isCancellationRequested) { completed = false; break; }
    const overlap = new Map<Node, Map<string, Token>>();
    for (const [field, values] of producer.assignments) {
      if (!discriminatorFields.has(field)) continue;
      for (const value of values) {
        for (const consumer of literalConsumers.get(field + ':' + value.value.toLowerCase()) || []) {
          const predicate = consumer.predicates.get(field).find((entry) => entry.folded
            ? entry.value.toLowerCase() === value.value.toLowerCase() : entry.value === value.value);
          if (!predicate) continue;
          if (!overlap.has(consumer)) overlap.set(consumer, new Map());
          overlap.get(consumer).set(field, predicate.token);
        }
      }
    }
    for (const [consumer, fields] of overlap) {
      // An equal provider alone may identify many kinds of events; require a
      // second discriminator and still label the result only as a candidate.
      if (fields.size < 2 || !['event_src.title', 'event_src.provider', 'msgid']
        .some((field) => fields.has(field))) continue;
      const proof = [...fields.values()].find(value => compatible(producer, consumer, value.line));
      if (proof) addEdge(producer, consumer, 'candidate', evidence(consumer, proof, 'normalization-fields'));
    }
  }
  const items = nodes.map((node) => node.item).sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
  const uniqueWarnings = [...new Set(warnings)].sort();
  return {
    root: path.resolve(root), items, warnings: uniqueWarnings, completed,
    findConsumers(selection, cancellation) {
      let selected = nodes.filter((node) => node.item.kind === selection.kind);
      if (selection.path) {
        const file = canonical(selection.path);
        selected = selected.filter((node) => canonical(node.item.path) === file || canonical(node.item.directory) === file);
      }
      if (selection.id) selected = selected.filter((node) =>
        node.item.id.toLowerCase() === selection.id.toLowerCase() || node.item.name.toLowerCase() === selection.id.toLowerCase());
      const result: ContentRelationsResult = {
        selected: selected.map((node) => node.item), correlations: [], testOwners: [],
        warnings: [...uniqueWarnings], completed: completed && !cancellation?.isCancellationRequested
      };
      if (!selected.length) { result.warnings.push('Selected content was not found in the index.'); return result; }
      if (selected.length > 1 && !selection.path) {
        result.warnings.push('Selection is ambiguous; choose a source path to distinguish duplicate identifiers.');
        return result;
      }
      if (selection.kind === 'normalization')
        result.warnings.push('Normalization consumers are a static approximation: field-based candidates and literal IDs do not prove that the correlation accepts the event at runtime. Dynamic predicates and field transformations may be absent from these results.');
      const queue = selected.map((node) => ({ node, chain: [node.item], evidence: [] as ContentRelationEvidence[],
        confidence: 'exact' as ContentRelationMatch['confidence'] }));
      const visited = new Map<Node, number>();
      const matches = new Map<Node, ContentRelationMatch>();
      for (let cursor = 0; cursor < queue.length; cursor++) {
        if (cancellation?.isCancellationRequested) { result.completed = false; break; }
        const current = queue[cursor];
        const score = current.confidence === 'exact' ? 2 : 1;
        if ((visited.get(current.node) || 0) >= score) continue;
        visited.set(current.node, score);
        if (current.chain.length > 1 && ['normalization', 'correlation', 'enrichment', 'aggregation'].includes(current.node.item.kind) &&
            !selected.includes(current.node)) {
          const previous = matches.get(current.node);
          if (!previous || previous.confidence === 'candidate' && current.confidence === 'exact')
            matches.set(current.node, { item: current.node.item, confidence: current.confidence,
              direct: current.chain.length === 2, chain: current.chain, evidence: current.evidence });
        }
        for (const edge of reverse.get(current.node) || []) {
          if (current.chain.some((item) => item === edge.consumer.item)) continue;
          if (selection.kind === 'normalization' && current.chain.every(item =>
            item.kind === 'normalization' || item.kind === 'macro') &&
              !compatible(selected[0], edge.consumer, edge.evidence.line)) continue;
          queue.push({ node: edge.consumer, chain: [...current.chain, edge.consumer.item],
            evidence: [...current.evidence, edge.evidence],
            confidence: current.confidence === 'candidate' || edge.confidence === 'candidate' ? 'candidate' : 'exact' });
        }
      }
      const declared = metadata.find(result.selected);
      const explicit = new Set(declared.map(match => canonical(match.item.path)));
      result.testOwners = [...declared, ...[...matches.values()].filter(match => !explicit.has(canonical(match.item.path)))
        .map(match => ({...match, origin: 'code' as const}))].sort((a, b) =>
        Number(b.origin === 'metadata') - Number(a.origin === 'metadata') ||
        Number(b.confidence === 'exact') - Number(a.confidence === 'exact') ||
        a.chain.length - b.chain.length || a.item.id.localeCompare(b.item.id));
      result.correlations = result.testOwners.filter(match => match.item.kind === 'correlation');
      return result;
    }
  };
}

/** Pure production-code index; test fixtures and translations are not dependency evidence. */
export function createContentRelationsIndex(
  root: string, files: ContentRelationSource[], token?: vscode.CancellationToken
): ContentRelationsIndex {
  return finishIndex(contentRelationSteps(root, files, token));
}

export function* contentRelationSteps(
  root: string, files: ContentRelationSource[], token?: vscode.CancellationToken
): Generator<void, ContentRelationsIndex> {
  const warnings: string[] = [];
  const nodes: Node[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    yield;
    if (token?.isCancellationRequested) break;
    const key = canonical(file.path);
    if (seen.has(key)) continue;
    seen.add(key);
    nodes.push(...parseSource(path.resolve(root), file, warnings));
  }
  return yield* indexNodes(root, nodes, warnings, !token?.isCancellationRequested, token, files);
}

/** Fast name/path inventory for tree search. IDs are folder placeholders, not parsed declarations. */
export async function inventoryContentRelationItems(
  root: string, token?: vscode.CancellationToken,
  onProgress?: ContentRelationsBuildOptions['onProgress']
): Promise<ContentRelationsInventory> {
  root = path.resolve(root);
  const warnings: string[] = [];
  let completed = true;
  const result = (): ContentRelationsInventory => ({ root, completed: completed && !token?.isCancellationRequested,
    folders: directories.sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})),
    warnings, items: sourceFiles.map((file) => {
      const directory = path.dirname(file), name = path.basename(directory);
      return { kind: kinds[path.extname(file).toLowerCase()], path: file, directory, name, id: name,
        packageRoot: packageRoot(root, file) };
    }).sort((a, b) => a.path.localeCompare(b.path)) });
  const sourceFiles: string[] = [];
  const directories: string[] = [];
  try {
    const realRoot = await fs.promises.realpath(root);
    if (canonical(realRoot) !== canonical(root)) {
      warnings.push(`Root resolves through a symbolic link/junction; indexing was not started: ${root}`);
      completed = false; return result();
    }
  } catch (error) {
    warnings.push(`${root}: ${error.message}`); completed = false; return result();
  }
  const pending = [root];
  let lastProgress = 0;
  onProgress?.({ phase: 'inventory', completedFiles: 0, totalFiles: 0 });
  while (pending.length && !token?.isCancellationRequested) {
    await runWithConcurrency(pending.splice(-64), 8, async (directory) => {
      if (token?.isCancellationRequested) return;
      try {
        const entries = await fs.promises.readdir(directory, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        if (!entries.some(entry=>entry.isFile() && kinds[path.extname(entry.name).toLowerCase()]) &&
            !path.relative(root,directory).split(path.sep).some(segment=>segment.startsWith('.') || segment.toLowerCase()==='_meta'))
          directories.push(directory);
        for (const entry of entries) {
          const file = path.join(directory, entry.name);
          if (ignoredSegment(entry.name) ||
              directory === root && ['contracts', '_extra'].includes(entry.name.toLowerCase())) continue;
          if (entry.isSymbolicLink()) {
            warnings.push(`Skipped symbolic link/junction: ${file}`);
            completed = false;
          } else if (entry.isDirectory()) pending.push(file);
          else if (entry.isFile() && kinds[path.extname(entry.name).toLowerCase()]) sourceFiles.push(file);
        }
      } catch (error) { completed = false; warnings.push(`${directory}: ${error.message}`); }
    });
    if (Date.now() - lastProgress >= 150) {
      lastProgress = Date.now();
      onProgress?.({ phase: 'inventory', completedFiles: 0, totalFiles: sourceFiles.length });
    }
  }
  return result();
}

/** Read-only, bounded source-only index. Callers cache by their content revision. */
export async function buildContentRelationsIndex(
  root: string, token?: vscode.CancellationToken, options: ContentRelationsBuildOptions = {}
): Promise<ContentRelationsIndex> {
  const inventory = await inventoryContentRelationItems(root, token, options.onProgress);
  root = inventory.root;
  const warnings = inventory.warnings;
  const nodes: Node[] = [];
  let completed = inventory.completed;
  const sources: ContentRelationSource[] = [];
  const sourceFiles = [...inventory.items.map(item => item.path), ...new Set(inventory.items.map(item => path.join(item.directory, 'metainfo.yaml')))];
  const overrides = new Map([...options.sourceOverrides || []].map(([file, code]) => [canonical(file), code]));
  let lastProgress = 0;
  const progress = (phase: ContentRelationsProgress['phase'], completedFiles: number, force = false) => {
    if (!force && Date.now() - lastProgress < 150) return;
    lastProgress = Date.now();
    options.onProgress?.({ phase, completedFiles, totalFiles: sourceFiles.length });
  };
  // Enumerate first, then one global reader queue. Reading after every tiny
  // directory batch accidentally ran most KB reads with only one or two workers.
  progress('sources', 0, true);
  let completedFiles = 0;
  const abort = new AbortController();
  if (token?.isCancellationRequested) abort.abort();
  const cancellation = token?.onCancellationRequested?.(() => abort.abort());
  try {
    await runWithConcurrency(sourceFiles, 16, async (file) => {
      if (token?.isCancellationRequested) return;
      try {
        const stat = await fs.promises.lstat(file);
        if (stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) {
          completed = false; warnings.push(`Source was not indexed (symlink or larger than 16 MiB): ${file}`); return;
        }
        const code = overrides.get(canonical(file)) ?? await fs.promises.readFile(file, {
          encoding: 'utf8', signal: abort.signal
        });
        if (!token?.isCancellationRequested) {
          if (path.basename(file).toLowerCase() === 'metainfo.yaml') sources.push({path: file, code});
          else nodes.push(...parseSource(root, { path: file, code }, warnings));
        }
      } catch (error) {
        if (!token?.isCancellationRequested && !(error.code === 'ENOENT' && path.basename(file).toLowerCase() === 'metainfo.yaml')) {
          completed = false; warnings.push(`${file}: ${error.message}`);
        }
      } finally { progress('sources', ++completedFiles); }
    });
  } finally { cancellation?.dispose(); }
  progress('graph', completedFiles, true);
  const graph = await buildInTurns(indexNodes(root, nodes, warnings, completed, token, sources), token);
  return graph ?? finishIndex(indexNodes(root, [], warnings, false, token));
}
