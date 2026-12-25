import { readIntegrationOutput } from './integrationOutputIdentity';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { CancellationToken } from 'vscode';
import type { Configuration } from '../configuration';
import type { RuleBaseItem } from '../content/ruleBaseItem';
import type { IndexedTestCase } from '../diagnostics/repositoryIndex';
import type { ReplayCaseResult } from '../diagnostics/sdkTestReplay';
import type { BaseUnitTest } from './baseUnitTest';
import { CorrelationUnitTest } from './correlationUnitTest';
import type { IntegrationTest } from './integrationTest';
import type { SiemjExecutionResult } from '../siemj/siemJOutputParser';
import { TestScenario } from '../../helpers/testScenario';
import { parseSiemj2Events } from '../../helpers/siemj2EventsParser';
import { analyzableSdkEvents } from './sdkTestResult';
import { TestStatus } from './testStatus';
import { PreparedIntegrationHistorySource, ResultBinding, TestResultsStore, TestResultSource } from './testResultsStore';
import { OperationCanceledException } from '../operationCanceledException';
import { testRepositoryRoot, localNormalizationScope } from './testResultsRunner';
import { captureIntegrationExecutionTrace } from './integrationTraceCapture';

export interface PublishedTestResult {
  test: IndexedTestCase;
  result: ReplayCaseResult;
  binding?: ResultBinding;
}

export interface SavedTestResultSnapshot {
  test: IndexedTestCase;
  ownerName?: string;
  input: string;
  expected: string;
  scenario?: string;
  binding?: ResultBinding;
  error?: string;
}

export interface UnitTestResultObservation {
  test: BaseUnitTest;
  snapshot?: SavedTestResultSnapshot;
  executionError?: unknown;
}

/** Freeze mutable editor outcome immediately; only freshness verification is deferred. */
export function observeUnitTestResult(test: BaseUnitTest, snapshot: SavedTestResultSnapshot | undefined,
  executionError?: unknown): UnitTestResultObservation {
  const output = test.getOutput(), actual = test.getActualData(), status = test.getStatus();
  return { snapshot, executionError, test: {
    appendixFqdn: test.appendixFqdn, getOutput: () => output, getActualData: () => actual, getStatus: () => status
  } as BaseUnitTest };
}

function completionKey(root: string, scope?: readonly string[]): string {
  return scope ? JSON.stringify([canonicalPath(root), scope.map(canonicalPath)]) : canonicalPath(root);
}

export interface TestResultCompletionCohort {
  readonly config: Configuration;
  readonly captures: ReadonlyMap<string, Promise<{ binding?: ResultBinding; error?: string }>>;
}

/** Call only after every tool job in this cohort has settled (including failures).
 * A shared post-run source scan covers a union of saved inputs, not a watcher TTL.
 */
export function createTestResultCompletionCohort(config: Configuration,
  snapshots: readonly (SavedTestResultSnapshot | undefined)[], token?: CancellationToken): TestResultCompletionCohort {
  const groups = new Map<string, { root: string; sourceScope?: string[]; files: Set<string> }>();
  for (const snapshot of snapshots) {
    if (!snapshot?.binding) continue;
    try {
      const root = testRepositoryRoot(snapshot.test.rulePath), key = completionKey(root, snapshot.binding.sourceScope);
      let group = groups.get(key);
      if (!group) groups.set(key, group = { root, sourceScope: snapshot.binding.sourceScope, files: new Set() });
      Object.keys(snapshot.binding.files).forEach(file => group.files.add(file));
    } catch (error) { reportObserverError(config, error); }
  }
  const captures = new Map<string, Promise<{ binding?: ResultBinding; error?: string }>>();
  for (const [key, group] of groups) captures.set(key, (async () => ({ binding:
    await TestResultsStore.get(config).capture(group.root, [...group.files], token, { freshSources: true, sourceScope: group.sourceScope })
  }))().catch(error => ({ error: messageOf(error) })));
  return { config, captures };
}

/** The caller drained its SDK queue before constructing this completion cohort. */
export async function completedUnitTestResults(config: Configuration,
  observations: readonly UnitTestResultObservation[]): Promise<(PublishedTestResult | undefined)[]> {
  const cohort = createTestResultCompletionCohort(config, observations.map(item => item.snapshot));
  return Promise.all(observations.map(item => completedUnitTestResult(config, item.test,
    item.snapshot, item.executionError, cohort)));
}

const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const canonicalPath = (file: string) => process.platform === 'win32'
  ? path.resolve(file).toLowerCase() : path.resolve(file);
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const reportObserverError = (config: Configuration, error: unknown) => {
  try { config.getOutputChannel?.()?.appendLine(`Test results publication skipped: ${messageOf(error)}`); }
  catch { /* Optional observers cannot replace a test's original result or failure. */ }
};

/** Result collection is optional; invalid descriptors or an unavailable view must not break tests. */
export function publishObservedTestResults(
  config: Configuration, source: TestResultSource, entries: (PublishedTestResult | undefined)[], label?: string,
  publishedPaths?: string[]
): void {
  const roots = new Map<string, PublishedTestResult[]>();
  for (const entry of entries) {
    if (!entry) continue;
    try {
      const root = testRepositoryRoot(entry.test.rulePath);
      const group = roots.get(root) ?? [];
      group.push(entry); roots.set(root, group);
    } catch (error) { reportObserverError(config, error); }
  }
  for (const [root, group] of roots) {
    try { TestResultsStore.get(config).publish({ root, source, entries: group, label }, publishedPaths); }
    catch (error) { reportObserverError(config, error); }
  }
}

/** Descriptors are the same identities used by repository diagnostics and quick runs. */
export function unitTestCase(test: BaseUnitTest): IndexedTestCase {
  const expectationPath = test.getTestExpectationPath();
  return {
    rulePath: test.getRuleFullPath(), testPath: expectationPath,
    kind: path.extname(test.getRuleFullPath()).toLowerCase() === '.xp' ? 'normalization' : 'correlation-unit',
    number: test.getNumber(), rawPath: test.getTestInputDataPath() || undefined, expectationPath
  };
}

export function integrationTestCase(rule: RuleBaseItem, test: IntegrationTest): IndexedTestCase {
  return {
    rulePath: rule.getFilePath(), testPath: test.getTestCodeFilePath(), kind: 'integration',
    number: test.getNumber(), rawPath: test.getRawEventsFilePath(),
    expectationPath: test.getTestCodeFilePath()
  };
}

async function capture(
  config: Configuration, test: IndexedTestCase, input: string, expected: string, rule: RuleBaseItem,
  token?: CancellationToken, preparedIntegration?: PreparedIntegrationHistorySource, unit?: BaseUnitTest
): Promise<SavedTestResultSnapshot> {
  const snapshot: SavedTestResultSnapshot = { test, input, expected, ownerName: rule.getName?.() };
  const files = [...new Set([test.rulePath, test.rawPath, test.expectationPath].filter(Boolean))];
  try {
    const store = TestResultsStore.get(config);
    const sourceScope = localNormalizationScope(config, [test]);
    const binding = await store.capture(testRepositoryRoot(test.rulePath), files, token,
      sourceScope ? { sourceScope } : { preparedIntegration });
    const sources = new Map(await Promise.all(files.map(async file =>
      [file, await fs.promises.readFile(file, 'utf8')] as const)));
    for (const [file, source] of sources) {
      const recorded = Object.entries(binding.files).find(([key]) => canonicalPath(key) === canonicalPath(file));
      if (recorded?.[1] !== digest(source)) throw new Error('Source changed while capturing test inputs.');
    }
    if (sources.get(test.rulePath) !== await rule.getRuleCode())
      throw new Error('The rule in the editor differs from the saved source.');
    if (test.kind === 'correlation-unit') {
      snapshot.scenario = sources.get(test.expectationPath);
      const matches = unit instanceof CorrelationUnitTest ? unit.matchesSavedScenario(snapshot.scenario) : (() => {
        const scenario = new TestScenario(snapshot.scenario, true);
        return TestScenario.canonical(scenario.getInput()) === TestScenario.canonical(input) &&
          TestScenario.canonical(scenario.getExpectation()) === TestScenario.canonical(expected);
      })();
      if (!matches)
        throw new Error('The test in the editor differs from the saved scenario.');
    } else if (sources.get(test.rawPath) !== input || sources.get(test.expectationPath) !== expected) {
      throw new Error('The test in the editor differs from the saved inputs.');
    }
    snapshot.binding = binding;
  } catch (error) {
    // Publishing is observational: inability to bind must never prevent the original test run.
    snapshot.error = messageOf(error);
  }
  return snapshot;
}

export async function captureUnitTestResult(config: Configuration, test: BaseUnitTest): Promise<SavedTestResultSnapshot | undefined> {
  try {
    const descriptor = unitTestCase(test);
    testRepositoryRoot(descriptor.rulePath);
    return await capture(config, descriptor, test.getTestInputData(), test.getTestExpectation(), test.getRule(),
      undefined, undefined, test);
  } catch (error) { reportObserverError(config, error); return undefined; }
}

export function integrationHistorySnapshot(config: Configuration, rule: RuleBaseItem, test: IntegrationTest): SavedTestResultSnapshot | undefined {
  try {
    return { test: integrationTestCase(rule, test), input: test.getRawEvents(), expected: test.getTestCode(), ownerName: rule.getName?.() };
  } catch (error) { reportObserverError(config, error); return undefined; }
}

export async function captureIntegrationTestResult(
  config: Configuration, rule: RuleBaseItem, test: IntegrationTest, token?: CancellationToken,
  preparedIntegration?: PreparedIntegrationHistorySource, snapshot?: SavedTestResultSnapshot
): Promise<SavedTestResultSnapshot | undefined> {
  try {
    const observed = snapshot ?? integrationHistorySnapshot(config, rule, test);
    if (observed) return await capture(config, observed.test, observed.input, observed.expected, rule, token, preparedIntegration);
  } catch (error) { reportObserverError(config, error); return undefined; }
}

async function finish(
  config: Configuration, snapshot: SavedTestResultSnapshot, result: ReplayCaseResult,
  cohort?: TestResultCompletionCohort
): Promise<PublishedTestResult> {
  let binding = snapshot.binding;
  let provenanceError = snapshot.error;
  if (binding) {
    try {
      const root = testRepositoryRoot(snapshot.test.rulePath);
      let after: ResultBinding;
      if (cohort) {
        if (cohort.config !== config) throw new Error('The result completion cohort belongs to another configuration.');
        const completed = await cohort.captures.get(completionKey(root, binding.sourceScope));
        if (!completed?.binding) throw new Error(completed?.error ?? 'The result is outside its completion cohort.');
        after = completed.binding;
      } else after = await TestResultsStore.get(config).capture(root, Object.keys(binding.files),
        undefined, { freshSources: true, sourceScope: binding.sourceScope });
      if (after.revision !== binding.revision || after.environment !== binding.environment ||
        after.sourceFingerprint !== binding.sourceFingerprint ||
        Object.entries(binding.files).some(([file, hash]) => after.files[file] !== hash))
        throw new Error('Source, inputs or SDK configuration changed during this run.');
    } catch (error) {
      binding = undefined;
      provenanceError = messageOf(error);
    }
  }
  if (provenanceError) result.error = [result.error, `Browse only: ${provenanceError}`].filter(Boolean).join('\n');
  return { test: snapshot.test, result, binding };
}

function replay(snapshot: SavedTestResultSnapshot): ReplayCaseResult {
  return {
    rulePath: snapshot.test.rulePath, testPath: snapshot.test.testPath, kind: snapshot.test.kind,
    status: 'error', actualEvents: [], inputHash: digest(snapshot.input),
    expected: snapshot.expected, scenario: snapshot.scenario ??
      (snapshot.test.kind === 'integration' ? snapshot.expected : undefined)
  };
}

/** Reuses an editor/folder run; never executes an SDK utility or saves source files. */
export async function completedUnitTestResult(
  config: Configuration, test: BaseUnitTest, snapshot: SavedTestResultSnapshot | undefined, executionError?: unknown,
  cohort?: TestResultCompletionCohort
): Promise<PublishedTestResult | undefined> {
  if (!snapshot) return undefined;
  try {
  const result = replay(snapshot);
  result.output = test.getOutput();
  if (test.appendixFqdn !== undefined) result.appendixFqdn = test.appendixFqdn;
  if (executionError) {
    if (executionError instanceof OperationCanceledException) result.status = 'cancelled';
    result.error = messageOf(executionError);
  } else {
    try {
      const parsed = analyzableSdkEvents(parseSiemj2Events(test.getActualData() || ''));
      Object.assign(result, parsed);
      result.status = test.getStatus() === TestStatus.Success ? 'passed'
        : test.getStatus() === TestStatus.Failed ? 'failed' : 'cancelled';
      if (parsed.error) result.status = 'error';
      if (result.status === 'failed' && snapshot.test.kind === 'normalization' && !result.actualEvents.length) {
        result.status = 'error';
        result.error = 'The normalization run did not produce a usable actual event.';
      }
    } catch (error) { result.error = messageOf(error); }
  }
  return await finish(config, snapshot, result, cohort);
  } catch (error) { reportObserverError(config, error); return undefined; }
}

export async function completedIntegrationTestResult(
  config: Configuration, test: IntegrationTest, snapshot: SavedTestResultSnapshot | undefined,
  execution?: SiemjExecutionResult, executionError?: unknown, cohort?: TestResultCompletionCohort
): Promise<PublishedTestResult | undefined> {
  if (!snapshot) return undefined;
  try {
  const result = replay(snapshot);
  const current = test.hasCurrentActualResult(config.getContentRevision());
  const observedTrace = test.getExecutionTrace?.(config.getContentRevision());
  result.output = execution?.caseOutputs.get(canonicalPath(snapshot.test.testPath)) ??
    test.getOutput() ?? execution?.rawOutput;
  if (executionError) {
    if (executionError instanceof OperationCanceledException) result.status = 'cancelled';
    result.error = messageOf(executionError);
  }
  else if (!current) {
    result.status = observedTrace?.outcome === 'error' || execution?.fileDiagnostics.some(item =>
      item.diagnostics.some(diagnostic => diagnostic.severity === 0)) ? 'error' :
      test.getStatus() === TestStatus.Unknown ? 'cancelled' : 'error';
    result.error = 'No current assertion result is available; the run failed or its inputs changed.';
  } else {
    result.status = test.getStatus() === TestStatus.Success ? 'passed' : 'failed';
    const files = test.getResultFiles();
    const file = files?.actualEventsFilePath || files?.detailedReportFilePath;
    if (file) {
      try {
        const parsed = analyzableSdkEvents(parseSiemj2Events(await readIntegrationOutput(files, file, config)));
        Object.assign(result, parsed);
        if (parsed.error) result.status = 'error';
      }
      catch (error) { result.status = 'error'; result.error = messageOf(error); }
    }
    if (execution?.fileDiagnostics.some(item => item.diagnostics.some(diagnostic => diagnostic.severity === 0))) {
      result.status = 'error';
      result.error = execution.statusMessage || 'SDK build diagnostics returned.';
    }
  }
  result.executionTrace = !executionError && observedTrace?.outcome === result.status ? observedTrace :
    await captureIntegrationExecutionTrace(test, {
      ownerName: snapshot.ownerName ?? path.basename(path.dirname(snapshot.test.rulePath)), status: result.status,
      readReport: !executionError && current,
      output: execution?.caseOutputs.get(canonicalPath(snapshot.test.testPath)) ?? (!executionError && current ? test.getOutput() : undefined),
      error: result.error, actualEvents: result.actualEvents
    });
  const completed = await finish(config, snapshot, result, cohort);
  if (completed.binding && test.getRawEvents() === snapshot.input && test.getTestCode() === snapshot.expected &&
      completed.binding.revision === config.getContentRevision())
    test.setExecutionTrace?.(result.executionTrace, completed.binding.revision);
  return completed;
  } catch (error) { reportObserverError(config, error); return undefined; }
}
