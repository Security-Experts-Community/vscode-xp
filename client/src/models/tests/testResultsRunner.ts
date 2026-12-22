import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { Configuration } from '../configuration';
import { IndexedTestCase } from '../diagnostics/repositoryIndex';
import { SdkTestReplay } from '../diagnostics/sdkTestReplay';
import { createDiagnosticConfiguration, diagnosticOutputDirectory, isWithinDirectory } from '../diagnostics/diagnosticsConfiguration';
import { testResultId, TestResultsStore, TestResultSource, TestResultRecord } from './testResultsStore';
import { RuntimeQueue } from '../siemj/runtimeQueue';

export function testRepositoryRoot(file: string): string {
  let directory = path.dirname(path.resolve(file));
  while (path.dirname(directory) !== directory) {
    if (path.basename(directory).toLowerCase() === 'packages') return path.dirname(directory);
    directory = path.dirname(directory);
  }
  throw new Error('Select a rule inside knowledgebase/packages.');
}

/** Discover one owner's files, not the complete KB. The SDK still compiles against the real KB. */
export async function savedRuleTests(rulePath: string, kind?: 'unit' | 'integration'): Promise<IndexedTestCase[]> {
  const rule = path.resolve(rulePath);
  if (!/\.(xp|co|en|agr)$/i.test(rule)) throw new Error('Select a normalization, correlation, enrichment or aggregation.');
  const normalization = /\.xp$/i.test(rule);
  if (normalization && kind === 'integration') return [];
  const testsDirectory = path.join(path.dirname(rule), 'tests');
  let names: string[];
  try { names = await fs.promises.readdir(testsDirectory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const pattern = normalization ? /^norm_(\d+)\.js$/i :
    kind === 'unit' ? /^test_(\d+)\.sc$/i : /^test_conds_(\d+)\.tc$/i;
  return names.flatMap(name => {
    const match = pattern.exec(name);
    if (!match) return [];
    const number = Number(match[1]);
    const testPath = path.join(testsDirectory, name);
    const testKind = normalization ? 'normalization' : kind === 'unit' ? 'correlation-unit' : 'integration';
    return [{ rulePath: rule, testPath, expectationPath: testPath, kind: testKind,
      number, rawPath: normalization ? path.join(testsDirectory, `raw_${number}.txt`) :
        testKind === 'integration' ? path.join(testsDirectory, `raw_events_${number}.json`) : undefined } as IndexedTestCase];
  }).sort((a, b) => a.number - b.number);
}

/** Local evt-tests normalize consumes individual formulas, never the entire KB graph. */
export function localNormalizationScope(config: Configuration, tests: readonly IndexedTestCase[]): string[] | undefined {
  if (!tests.length || !tests.every(test => test.kind === 'normalization' && /\.xp$/i.test(test.rulePath))) return;
  try {
    if (config.getCurrentSIEMJVersion?.() === '2' && !config.shouldUseDockerToolRunner?.())
      return tests.map(test => test.rulePath);
  } catch { /* An unknown backend keeps the full repository binding. */ }
}

export async function runSavedTestResults(
  config: Configuration,
  root: string,
  requested: IndexedTestCase[],
  options: { source?: TestResultSource; token?: vscode.CancellationToken;
    exactTestSelection?: boolean;
    onProgress?: (message: string) => void } = {}
): Promise<TestResultRecord[]> {
  const store = TestResultsStore.get(config);
  const tests = new Map<string, IndexedTestCase>();
  // Legacy rule runs keep all owner cases; targeted diagnostics opt into an exact saved-case selection.
  for (const test of requested) {
    if (!isWithinDirectory(root, test.rulePath)) throw new Error('Test owner lies outside this repository.');
    const selected = test.kind === 'integration' && !options.exactTestSelection
      ? await savedRuleTests(test.rulePath) : [test];
    for (const candidate of selected) tests.set(candidate.testPath, candidate);
  }
  const selected = [...tests.values()];
  if (!selected.length) return [];
  const output = diagnosticOutputDirectory(config, root, 'test-results',
    crypto.createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 16), 'runs');
  return RuntimeQueue.run(output, async () => {
    const scoped = createDiagnosticConfiguration(config, root, output, options.token);
    // Construct the runner and resolve the tool directory in the same queue turn.
    // Individual tests must not start reading the next installation halfway through.
    if (config.getKbtBaseDirectory && !config.shouldUseDockerToolRunner?.()) {
      const installation = config.getKbtBaseDirectory();
      scoped.getKbtBaseDirectory = () => installation;
    }
    const ownedResults = new Map<string, TestResultRecord>();
    store.beginRun();
    const files = selected.flatMap(test => [test.rulePath, test.rawPath, test.expectationPath].filter(Boolean));
    // Local SDK 2 normalization compiles exactly the selected formula; a full
    // KB graph fingerprint adds unrelated work and unnecessary invalidations.
    // Keep all transformation/integration, legacy and Docker runs conservative.
    const sourceScope = localNormalizationScope(config, selected);
    // Capture before SDK execution. Never attach current hashes to an older actual result.
    let binding;
    try { binding = await store.capture(root, files, options.token, sourceScope ? { sourceScope } : undefined); }
    catch { /* Missing inputs must be reported by the SDK, not hide all other results. */ }
    const runner = new SdkTestReplay(scoped);
    let published = 0;
    const settled = new Set<string>();
    let failure: unknown;
    try {
      await runner.prepareIntegration(selected, options.token, {
        exactTestSelection: options.exactTestSelection, onProgress: options.onProgress
      });
      await runner.runMany(selected, {
        exactTestSelection: options.exactTestSelection,
        onProgress: (_completed, _total, result) => {
          const test = tests.get(result.testPath);
          if (!test) return;
          settled.add(test.testPath);
          const paths = new Set([test.rulePath, test.rawPath, test.expectationPath].filter(Boolean));
          store.publish({ root, source: options.source ?? 'quick-run', entries: [{ test, result,
            binding: binding ? { ...binding, files: Object.fromEntries(Object.entries(binding.files).filter(([file]) => paths.has(file))) } : undefined }] });
          const id = testResultId(root, test);
          const current = store.get(id);
          if (current) ownedResults.set(id, current);
          options.onProgress?.(`${++published}/${selected.length}: ${path.basename(path.dirname(test.rulePath))} #${test.number} - ${result.status}`);
        }
      }, options.token);
    } catch (error) { failure = error; throw error; }
    finally {
      await runner.disposeIntegration();
      const remaining = selected.filter(test => !settled.has(test.testPath));
      if (remaining.length) store.publish({ root, source: options.source ?? 'quick-run',
        entries: remaining.map(test => ({ test, result: { rulePath: test.rulePath, testPath: test.testPath,
          kind: test.kind, status: options.token?.isCancellationRequested ? 'cancelled' : 'error',
          inputHash: '', actualEvents: [], error: failure instanceof Error ? failure.message : 'SDK did not return this test.' } })) });
    }
    if (binding && ownedResults.size && binding.environment !== await store.environment()) {
      const message = vscode.env.language.startsWith('ru')
        ? 'Во время прогона изменился SDK. Повторите проверку.'
        : 'SDK changed during the run. Rerun the tests.';
      const stale = [...ownedResults.values()].filter(record => store.get(record.id) === record);
      if (stale.length) store.publish({ root, source: options.source ?? 'quick-run',
        entries: stale.map(({ test }) => ({ test, result: { rulePath: test.rulePath, testPath: test.testPath,
          kind: test.kind, status: 'error', inputHash: '', actualEvents: [], error: message } })) });
    }
    return store.list(root).filter(record => tests.has(record.test.testPath));
  });
}
