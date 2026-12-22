import * as path from 'path';
import type * as vscode from 'vscode';
import { declaredRuleName } from '../../helpers/affectedTestsIndex';
import { scenarioInputEvents } from '../../helpers/scenarioInputEvents';
export { scenarioInputEvents } from '../../helpers/scenarioInputEvents';
import type { IndexedTestCase, RepositoryInventory } from './repositoryIndex';

export type TestInputMembershipStatus = 'matched' | 'skipped' | 'unknown' | 'error';
export interface TestInputProducer {
  path: string;
  kind: 'normalization' | 'correlation';
  identifiers: string[];
  previousIdentifiers: string[];
  /** A non-literal ID cannot safely be ruled out by comparing known identifiers. */
  unresolvedIdentity: boolean;
}
export interface TestInputProbeResult {
  /** Actual SDK input/stage events, never assertions or static relation candidates. */
  events: readonly Record<string, unknown>[];
  /** Complete for the probed stream. Historical lost emits need a before/after probe union. */
  complete?: boolean;
  message?: string;
}
export type TestInputProbe = (
  test: IndexedTestCase,
  token?: vscode.CancellationToken
) => Promise<TestInputProbeResult>;
export interface TestInputMembershipCase {
  test: IndexedTestCase;
  status: TestInputMembershipStatus;
  producerPaths: string[];
  message?: string;
}
export interface TestInputMembershipProgress {
  phase: 'inputs';
  completed: number;
  total: number;
  test?: IndexedTestCase;
  result?: TestInputMembershipCase;
}
export interface TestInputMembershipOptions {
  inventory: RepositoryInventory;
  selectedPaths: readonly string[];
  tests: readonly IndexedTestCase[];
  /** Git HEAD source text, keyed by the current physical path; identity aliases, not a runtime baseline. */
  previousSources?: ReadonlyMap<string, string>;
  normalize?: TestInputProbe;
  /** Includes intermediate correlation emits, not only the final expected-event stream. */
  probePipeline?: TestInputProbe;
  token?: vscode.CancellationToken;
  onProgress?: (progress: TestInputMembershipProgress) => void;
}
export interface TestInputMembershipResult {
  producers: TestInputProducer[];
  cases: TestInputMembershipCase[];
  matchedTests: IndexedTestCase[];
  skippedTests: IndexedTestCase[];
  unknownTests: IndexedTestCase[];
  errors: TestInputMembershipCase[];
  warnings: string[];
  cancelled: boolean;
}

const canonical = (file: string) => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
type SourceToken = { value: string; quoted?: boolean; line: number };

/** Tokenize only enough XP to distinguish literal ID assignments from comments/expressions. */
function sourceTokens(source: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  let offset = 0;
  let line = 1;
  while (offset < source.length) {
    const character = source[offset];
    if (/\s/.test(character)) {
      if (character === '\n') line++;
      offset++;
    } else if (character === '#' || source.slice(offset, offset + 2) === '//') {
      while (offset < source.length && source[offset] !== '\n') offset++;
    } else if (source.slice(offset, offset + 2) === '/*') {
      offset += 2;
      while (offset < source.length && source.slice(offset, offset + 2) !== '*/') {
        if (source[offset++] === '\n') line++;
      }
      offset += 2;
    } else if (character === '"' || character === "'") {
      const quote = character;
      const tokenLine = line;
      let value = '';
      offset++;
      while (offset < source.length && source[offset] !== quote) {
        if (source[offset] === '\\' && offset + 1 < source.length) {
          offset++;
          value += source[offset++];
        } else {
          if (source[offset] === '\n') line++;
          value += source[offset++];
        }
      }
      const closed = source[offset] === quote;
      if (closed) offset++;
      tokens.push({ value, quoted: closed, line: tokenLine });
    } else {
      const word = /^[\w$.]+/.exec(source.slice(offset));
      const pair = source.slice(offset, offset + 2);
      const value = word?.[0] ?? (['==', '!=', '::', '>=', '<='].includes(pair) ? pair : character);
      tokens.push({ value, line });
      offset += value.length;
    }
  }
  return tokens;
}

/** Every literal branch is retained; dynamic/concatenated assignments remain unresolved. */
export function normalizationInputIdentifiers(source: string): {
  identifiers: string[];
  unresolved: boolean;
} {
  const tokens = sourceTokens(source);
  const identifiers = new Set<string>();
  let assignments = 0;
  let unresolved = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.quoted || token.value !== 'id' || tokens[index + 1]?.value !== '=') continue;
    assignments++;
    const literal = tokens[index + 2];
    const next = tokens[index + 3];
    const expressionContinues = next && (
      ['+', '-', '*', '/', '%', '?', '[', '.', '==', '!=', 'and', 'or'].includes(next.value) ||
      (literal && next.line === literal.line && ![';', '}', 'endif', 'else', 'elif'].includes(next.value))
    );
    if (!literal?.quoted || !literal.value || expressionContinues) unresolved = true;
    else identifiers.add(literal.value);
  }
  return { identifiers: [...identifiers], unresolved: unresolved || assignments === 0 };
}

function selectedProducers(options: TestInputMembershipOptions, warnings: string[]): TestInputProducer[] {
  const sources = new Map(options.inventory.files.map((file) => [canonical(file.path), file.code]));
  const previous = new Map([...(options.previousSources ?? [])].map(([file, source]) => [canonical(file), source]));
  const selected = [...new Set(options.selectedPaths.map(canonical))];
  return selected.flatMap<TestInputProducer>((file) => {
    const rule = options.inventory.rules.find((item) => canonical(item.path) === file);
    if (!rule || !['normalization', 'correlation'].includes(rule.kind)) {
      warnings.push(`Нельзя установить входные события для выбранного источника: ${file}`);
      return [];
    }
    const source = sources.get(file) ?? '';
    const old = previous.get(file);
    if (rule.kind === 'normalization') {
      const current = normalizationInputIdentifiers(source);
      const before = old === undefined ? undefined : normalizationInputIdentifiers(old);
      return [{
        path: rule.path, kind: 'normalization' as const,
        identifiers: current.identifiers, previousIdentifiers: before?.identifiers ?? [],
        unresolvedIdentity: current.unresolved || (before?.unresolved ?? false)
      }];
    }
    const name = declaredRuleName(source);
    const oldName = old === undefined ? undefined : declaredRuleName(old);
    return [{
      path: rule.path, kind: 'correlation' as const,
      identifiers: name ? [name] : [], previousIdentifiers: oldName ? [oldName] : [],
      unresolvedIdentity: !name || (old !== undefined && !oldName)
    }];
  });
}

function matches(producer: TestInputProducer, events: readonly Record<string, unknown>[]): boolean {
  const identifiers = new Set([...producer.identifiers, ...producer.previousIdentifiers]);
  const field = producer.kind === 'normalization' ? 'id' : 'correlation_name';
  return events.some((event) => typeof event?.[field] === 'string' && identifiers.has(event[field] as string));
}

/** Relations choose candidates; only actual input/stage evidence chooses runnable test cases. */
export async function evaluateTestInputMembership(
  options: TestInputMembershipOptions
): Promise<TestInputMembershipResult> {
  const warnings: string[] = [];
  const producers = selectedProducers(options, warnings);
  const files = new Map(options.inventory.files.map((file) => [canonical(file.path), file.code]));
  const tests = [...new Map(options.tests.map((test) => [canonical(test.testPath), test])).values()];
  const cases: TestInputMembershipCase[] = [];
  let cancelled = !!options.token?.isCancellationRequested;
  const progress = (test?: IndexedTestCase, result?: TestInputMembershipCase) =>
    options.onProgress?.({ phase: 'inputs', completed: cases.length, total: tests.length, test, result });
  progress();
  for (const test of tests) {
    if (options.token?.isCancellationRequested) { cancelled = true; break; }
    progress(test);
    let result: TestInputMembershipCase;
    try {
      const matched = new Set<string>();
      const unknown: string[] = [...warnings];
      if (!producers.length) unknown.push('Нет поддерживаемых источников для проверки входных событий.');
      if (test.kind === 'correlation-unit') {
        const source = files.get(canonical(test.testPath));
        if (source === undefined) throw new Error(`Сценарий отсутствует в индексе: ${test.testPath}`);
        const events = scenarioInputEvents(source);
        for (const producer of producers) {
          if (matches(producer, events)) matched.add(producer.path);
          else if (producer.unresolvedIdentity) unknown.push(`Не определён ID источника: ${producer.path}`);
        }
      } else if (test.kind === 'integration') {
        const normalizations = producers.filter((producer) => producer.kind === 'normalization');
        const correlations = producers.filter((producer) => producer.kind === 'correlation');
        const check = async (selected: TestInputProducer[], probe: TestInputProbe | undefined, unavailable: string) => {
          if (!selected.length) return;
          if (!probe) { unknown.push(unavailable); return; }
          const actual = await probe(test, options.token);
          for (const producer of selected) {
            if (matches(producer, actual.events)) matched.add(producer.path);
            else if (actual.complete === false || producer.unresolvedIdentity)
              unknown.push(actual.message || `SDK не установил полный состав входов: ${producer.path}`);
          }
        };
        await check(normalizations, options.normalize, 'Для сырых входов нужна проверка SDK-нормализации.');
        if (!options.token?.isCancellationRequested)
          await check(correlations, options.probePipeline, 'Для корреляций нужны промежуточные события SDK-конвейера.');
      } else {
        unknown.push('Модульный тест нормализации относится к прямой проверке, а не к тестам связей.');
      }
      result = {
        test, producerPaths: [...matched],
        status: matched.size ? 'matched' : unknown.length ? 'unknown' : 'skipped',
        ...(unknown.length ? { message: [...new Set(unknown)].join('\n') } : {})
      };
    } catch (error) {
      if (options.token?.isCancellationRequested) { cancelled = true; break; }
      result = { test, status: 'error', producerPaths: [], message: error.message };
    }
    if (options.token?.isCancellationRequested) { cancelled = true; break; }
    cases.push(result);
    progress(test, result);
  }
  return {
    producers, cases, warnings, cancelled: cancelled || !!options.token?.isCancellationRequested,
    matchedTests: cases.filter((item) => item.status === 'matched').map((item) => item.test),
    skippedTests: cases.filter((item) => item.status === 'skipped').map((item) => item.test),
    unknownTests: cases.filter((item) => item.status === 'unknown').map((item) => item.test),
    errors: cases.filter((item) => item.status === 'error')
  };
}
