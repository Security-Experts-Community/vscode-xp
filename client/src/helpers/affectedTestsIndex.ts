import { finishIndex } from './indexProgress';
import * as path from 'path';
import { scenarioInputEvents } from './scenarioInputEvents';

export interface ImpactFile {
  path: string;
  code: string;
  packageRoot?: string;
}
export interface ImpactEntry {
  level: 'definite static' | 'candidate' | 'unknown';
  chain: string[];
  testPaths: string[];
  reason: string;
}
export interface ImpactReport {
  selected: string;
  entries: ImpactEntry[];
}
type Token = { value: string; quoted?: boolean };
type Node = { file: ImpactFile; name: string; macro: boolean; tokens: Token[] };
const canonical = (file: string) =>
  process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);

/** A bounded lexical index, not an XP evaluator or a claim of runtime provenance. */
function tokenize(code: string): Token[] {
  const result: Token[] = [];
  let index = 0;
  while (index < code.length) {
    if (/\s/.test(code[index])) {
      index++;
      continue;
    }
    if (code[index] === '#' || code.slice(index, index + 2) === '//') {
      while (index < code.length && code[index] !== '\n') index++;
      continue;
    }
    if (code.slice(index, index + 2) === '/*') {
      const end = code.indexOf('*/', index + 2);
      index = end < 0 ? code.length : end + 2;
      continue;
    }
    if (code[index] === '"' || code[index] === "'") {
      const quote = code[index++];
      let value = '';
      while (index < code.length && code[index] !== quote) {
        if (code[index] === '\\' && index + 1 < code.length) index++;
        value += code[index++];
      }
      index++;
      result.push({ value, quoted: true });
      continue;
    }
    const word = /^[\w$.]+/.exec(code.slice(index));
    if (word) {
      result.push({ value: word[0] });
      index += word[0].length;
      continue;
    }
    const pair = code.slice(index, index + 2);
    const value = ['==', '!=', '::'].includes(pair) ? pair : code[index];
    result.push({ value });
    index += value.length;
  }
  return result;
}

/** Declared producer name, ignoring comments and string contents. */
export function declaredRuleName(code: string): string | undefined {
  const parts = tokenize(code);
  const index = parts.findIndex(
    (token, position) =>
      !token.quoted &&
      /^(rule|enrichment|aggregate|aggregation)$/i.test(token.value) &&
      !parts[position + 1]?.quoted &&
      /^[A-Za-z0-9_]+$/.test(parts[position + 1]?.value || '')
  );
  return index >= 0 ? parts[index + 1].value : undefined;
}

function nodesFrom(file: ImpactFile): Node[] {
  const parts = tokenize(file.code);
  if (!/\.flt$/i.test(file.path)) {
    const declaration = parts.findIndex(
      (t) => !t.quoted && /^(rule|enrichment|aggregate|aggregation)$/i.test(t.value)
    );
    const id = parts.findIndex(
      (t, i) => !t.quoted && t.value === 'id' && parts[i + 1]?.value === '=' && parts[i + 2]?.quoted
    );
    const name =
      /\.xp$/i.test(file.path) && id >= 0
        ? parts[id + 2].value
        : declaration >= 0
          ? parts[declaration + 1]?.value
          : path.basename(path.dirname(file.path));
    return name ? [{ file, name, macro: false, tokens: parts }] : [];
  }
  const nodes: Node[] = [];
  for (let index = 0; index < parts.length; index++) {
    if (parts[index].quoted || parts[index].value !== 'filter' || parts[index + 2]?.value !== '(')
      continue;
    let start = index + 3;
    while (start < parts.length && parts[start].value !== '{') start++;
    let end = start + 1;
    let depth = 1;
    while (end < parts.length && depth > 0) {
      if (!parts[end].quoted && parts[end].value === '{') depth++;
      if (!parts[end].quoted && parts[end].value === '}') depth--;
      end++;
    }
    nodes.push({
      file,
      name: parts[index + 1].value,
      macro: true,
      tokens: parts.slice(start + 1, end - 1)
    });
    index = end - 1;
  }
  return nodes;
}

/** Literal references are evidence of a static edge only. Unsupported predicates remain visible. */
function references(parts: Token[]): { names: string[]; macros: string[]; unknown: boolean } {
  const names = new Set<string>();
  const macros = new Set<string>();
  const handled = new Set<number>();
  const fields = new Set(['id', 'correlation_name', 'event_src.rule']);
  const isField = (i: number) => !parts[i]?.quoted && fields.has(parts[i]?.value);
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i].quoted && parts[i].value === 'filter' && parts[i + 1]?.value === '::') {
      if (parts[i + 2] && !parts[i + 2].quoted) macros.add(parts[i + 2].value);
    }
    if (isField(i)) {
      if (parts[i + 1]?.value === '=') {
        handled.add(i);
        continue;
      }
      const literal =
        parts[i + 1]?.value === '=='
          ? parts[i + 2]
          : parts[i - 1]?.value === '=='
            ? parts[i - 2]
            : undefined;
      if (literal?.quoted) {
        names.add(literal.value);
        handled.add(i);
      }
      if (
        parts[i - 2]?.value === 'lower' &&
        parts[i - 1]?.value === '(' &&
        parts[i + 1]?.value === ')' &&
        parts[i + 2]?.value === '==' &&
        parts[i + 3]?.quoted
      ) {
        names.add(parts[i + 3].value);
        handled.add(i);
      }
    }
    if (
      !parts[i].quoted &&
      parts[i].value === 'in_list' &&
      parts[i + 1]?.value === '(' &&
      parts[i + 2]?.value === '['
    ) {
      let end = i + 3;
      const values: string[] = [];
      while (end < parts.length && parts[end].value !== ']') {
        if (parts[end].quoted) values.push(parts[end].value);
        else if (parts[end].value !== ',') break;
        end++;
      }
      let field = end + 2;
      if (parts[field]?.value === 'lower' && parts[field + 1]?.value === '(') field += 2;
      if (parts[end]?.value === ']' && parts[end + 1]?.value === ',' && isField(field)) {
        values.forEach((value) => names.add(value));
        handled.add(field);
      }
    }
  }
  return {
    names: [...names],
    macros: [...macros],
    unknown: parts.some((_, i) => isField(i) && !handled.has(i))
  };
}

/** Only the parsed NF name/references influence this lexical index's edges. */
export function normalizationLexicalDependencySignature(file: ImpactFile): string | undefined {
  if (!/\.xp$/i.test(file.path)) return;
  const nodes = nodesFrom(file);
  if (nodes.length !== 1 || nodes[0].macro) return;
  return JSON.stringify(nodes.map(node => ({
    path: canonical(node.file.path),
    packageRoot: node.file.packageRoot && canonical(node.file.packageRoot),
    name: node.name,
    macro: node.macro,
    references: references(node.tokens)
  })));
}

export interface AffectedTestsOptions {
  /** Explicit broad fallback; unrelated unknown routing is not a targeted dependency. */
  includeUnroutedTests?: boolean;
  relatedConsumers?: {path: string; chain: string[]; reason: string}[];
}
export interface AffectedTestsIndex {
  find(selected: string, options?: AffectedTestsOptions): ImpactReport;
}

/** One source snapshot can serve many producer selections without reparsing every source/SC. */
export function createAffectedTestsIndex(files: ImpactFile[]): AffectedTestsIndex {
  return finishIndex(affectedTestSteps(files));
}

export function* affectedTestSteps(files: ImpactFile[]): Generator<void, AffectedTestsIndex> {
  const nodes: Node[] = [];
  const tests: ImpactFile[] = [];
  for (const file of files) {
    yield;
    if (/\.(co|en|agr|xp|flt)$/i.test(file.path)) {
      for (const node of nodesFrom(file)) nodes.push(node);
    }
    if (/[\\/](test_\d+\.sc|test_conds_\d+\.tc|norm_\d+\.js)$/i.test(file.path)) tests.push(file);
  }
  const testsByOwner = new Map<string, string[]>();
  for (const test of tests) {
    yield;
    const owner = canonical(path.dirname(path.dirname(test.path)));
    testsByOwner.set(owner, [...(testsByOwner.get(owner) || []), test.path]);
  }
  const ownTests = (node: Node) => testsByOwner.get(canonical(path.dirname(node.file.path))) || [];
  const reverse = new Map<Node, Node[]>();
  const unresolved = new Map<Node, string[]>();
  const byName = new Map<string, Node[]>();
  const byPath = new Map<string, Node[]>();
  for (const node of nodes) {
    yield;
    const key = `${node.macro}:${node.name.toLowerCase()}`;
    byName.set(key, [...(byName.get(key) || []), node]);
    const file = canonical(node.file.path);
    byPath.set(file, [...(byPath.get(file) || []), node]);
  }
  for (const consumer of nodes) {
    yield;
    const refs = references(consumer.tokens);
    const warn = (message: string) =>
      unresolved.set(consumer, [...(unresolved.get(consumer) || []), message]);
    if (refs.unknown)
      warn('Dynamic or unsupported producer predicate; static dependency closure is incomplete.');
    for (const ref of [
      ...refs.names.map((name) => ({ name, macro: false })),
      ...refs.macros.map((name) => ({ name, macro: true }))
    ]) {
      const matches = byName.get(`${ref.macro}:${ref.name.toLowerCase()}`) || [];
      const local = matches.filter(
        (node) =>
          node.file.packageRoot &&
          consumer.file.packageRoot &&
          canonical(node.file.packageRoot) === canonical(consumer.file.packageRoot)
      );
      const common = matches.filter((node) => !node.file.packageRoot);
      const preferred = local.length ? local : ref.macro && common.length ? common : matches;
      if (preferred.length !== 1) {
        if (ref.macro || preferred.length > 1)
          warn(
            `${preferred.length ? 'Ambiguous' : 'Missing'} ${ref.macro ? 'macro' : 'producer'} ${ref.name}.`
          );
        continue;
      }
      const producer = preferred[0];
      reverse.set(producer, [...(reverse.get(producer) || []), consumer]);
    }
  }
  // A producer can be identifiable only in a consumer's normalized fixture, not
  // in its filter. Preserve that weaker edge and propagate it transitively as a
  // candidate: N -> C input fixture -> C -> M is not runtime provenance.
  const nodesByOwner = new Map<string, Node[]>();
  for (const node of nodes.filter((node) => !node.macro)) {
    yield;
    const owner = canonical(path.dirname(node.file.path));
    nodesByOwner.set(owner, [...(nodesByOwner.get(owner) || []), node]);
  }
  const candidateReverse = new Map<Node, { consumer: Node; testPath: string }[]>();
  const scenarioInputs = new Map<ImpactFile, {names: Set<string>; malformed: boolean}>();
  for (const test of tests.filter((test) => /\.sc$/i.test(test.path))) {
    yield;
    const consumers = nodesByOwner.get(canonical(path.dirname(path.dirname(test.path)))) || [];
    try {
      const names = new Set<string>();
      for (const event of scenarioInputEvents(test.code)) {
        for (const field of ['id', 'event_src.rule', 'correlation_name']) {
          if (typeof event?.[field] === 'string') names.add(event[field].toLowerCase());
        }
      }
      scenarioInputs.set(test, {names, malformed: false});
      for (const consumer of consumers) {
        for (const name of names) {
          const matches = byName.get(`false:${name}`) || [];
          const local = matches.filter(
            (producer) =>
              producer.file.packageRoot &&
              consumer.file.packageRoot &&
              canonical(producer.file.packageRoot) === canonical(consumer.file.packageRoot)
          );
          for (const producer of local.length ? local : matches) {
            candidateReverse.set(producer, [
              ...(candidateReverse.get(producer) || []),
              { consumer, testPath: test.path }
            ]);
          }
        }
      }
    } catch {
      scenarioInputs.set(test, {names:new Set(), malformed:true});
    }
  }
  return {find(selected, options = {includeUnroutedTests:true}) {
  const entries: ImpactEntry[] = [];
  const selectedNodes = byPath.get(canonical(selected)) || [];
  if (!selectedNodes.length)
    return {
      selected,
      entries: [
        {
          level: 'unknown',
          chain: [selected],
          testPaths: [],
          reason: 'Selected source has no indexed declaration.'
        }
      ]
    };
  const visited = new Set<Node>();
  const visitedConfidence = new Map<Node, number>();
  const candidateReasons = new Map<Node, string>();
  const pending = selectedNodes.map((node) => ({
    node,
    chain: [node.file.path],
    level: 'definite static' as ImpactEntry['level']
  }));
  for (const hint of options.relatedConsumers ?? []) {
    for (const node of byPath.get(canonical(hint.path)) || []) {
      pending.push({node, chain: hint.chain, level: 'candidate'});
      candidateReasons.set(node,hint.reason);
    }
  }
  for (let cursor = 0; cursor < pending.length; cursor++) {
    const { node, chain, level } = pending[cursor];
    const confidence = level === 'definite static' ? 2 : 1;
    // A short fixture-hint path must not hide a later, stronger literal/macro
    // path. Each node can be processed at most once per confidence level.
    if ((visitedConfidence.get(node) || 0) >= confidence) continue;
    visitedConfidence.set(node, confidence);
    visited.add(node);
    const testPaths = ownTests(node);
    if (testPaths.length)
      entries.push({
        level,
        chain,
        testPaths,
        reason:
          level === 'candidate'
            ? candidateReasons.get(node) ?? 'Dependency chain includes a producer identifier from normalized test input; transitive impact remains a candidate, not runtime provenance.'
            : 'Test owner is linked by a literal static dependency; runtime impact is not established.'
      });
    for (const reason of unresolved.get(node) || [])
      entries.push({ level: 'unknown', chain, testPaths, reason });
    for (const consumer of reverse.get(node) || [])
      pending.push({ node: consumer, chain: [...chain, consumer.file.path], level });
    for (const edge of candidateReverse.get(node) || [])
      pending.push({
        node: edge.consumer,
        chain: [...chain, edge.testPath, edge.consumer.file.path],
        level: 'candidate'
      });
  }
  const names = new Set([...visited].map((node) => node.name.toLowerCase()));
  const definite = new Set(entries.flatMap((entry) => entry.testPaths));
  for (const test of tests) {
    if (definite.has(test.path) || !/\.sc$/i.test(test.path)) continue;
    const input = scenarioInputs.get(test);
    if (!input?.malformed) {
      if ([...(input?.names || [])].some(name => names.has(name))) {
        entries.push({
          level: 'candidate',
          chain: [selected, test.path],
          testPaths: [test.path],
          reason:
            'Input producer identifier matches an affected source; this is not runtime provenance.'
        });
      }
    } else {
      if (!options.includeUnroutedTests) continue;
      entries.push({
        level: 'unknown',
        chain: [test.path],
        testPaths: [test.path],
        reason: 'Scenario could not be indexed.'
      });
    }
  }
  // Raw routing cannot be inferred from body event IDs. Include integrations as unknown,
  // but do not read every raw export or mark its output as a proven affected event.
  if (options.includeUnroutedTests && [...visited].some((node) => /\.(xp|en|agr)$/i.test(node.file.path))) {
    for (const test of tests.filter(
      (test) => /\.tc$/i.test(test.path) && !definite.has(test.path)
    )) {
      entries.push({
        level: 'unknown',
        chain: [selected, test.path],
        testPaths: [test.path],
        reason:
          'Pipeline routing may use the changed normalization/enrichment/aggregation; requires SDK replay.'
      });
    }
  }
  for (const [node, reasons] of unresolved) {
    if (!options.includeUnroutedTests) break;
    if (visited.has(node)) continue;
    const testPaths = ownTests(node);
    if (testPaths.length)
      entries.push({
        level: 'unknown',
        chain: [node.file.path],
        testPaths,
        reason: reasons.join(' ')
      });
  }
  return { selected, entries };
  }};
}

export function findAffectedTests(files: ImpactFile[], selected: string, options: AffectedTestsOptions = {includeUnroutedTests:true}): ImpactReport {
  return createAffectedTestsIndex(files).find(selected, options);
}

export function formatAffectedTestsReport(report: ImpactReport): string {
  return [
    '# Find Affected Tests - static candidates',
    '',
    `Selected: ${report.selected}`,
    '',
    'Static dependencies are not runtime proof. No files were changed.',
    '',
    ...report.entries.flatMap((entry) => [
      `## ${entry.level}`,
      entry.reason,
      `Chain: ${entry.chain.join(' -> ')}`,
      ...entry.testPaths,
      ''
    ])
  ].join('\n');
}
