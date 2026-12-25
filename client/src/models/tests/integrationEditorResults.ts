import { bindRestoredOutputs } from './integrationOutputIdentity';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { containsOutputPath, resolveOutputPath } from '../../helpers/outputLocation';
import { Configuration } from '../configuration';
import { RuleBaseItem } from '../content/ruleBaseItem';
import { TestResultsStore } from './testResultsStore';
import { TestStatus } from './testStatus';
import { TestScenario } from '../../helpers/testScenario';
import { PerformanceTrace } from '../../helpers/performanceTrace';
import { testRepositoryRoot } from './testResultsRunner';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';
import type { OwnedRuntimeLease } from '../runtime/ownedRuntime';
import { workspaceDockerOutput } from '../runtime/configurationRuntime';

const canonical = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const normalizeDriveLetter = (file: string) => process.platform === 'win32'
  ? file.replace(/^[a-z]:/i, drive => drive.toUpperCase()) : file;
const stamp = (stat: fs.Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

/** Restore verified event TEXT, not deleted SDK paths, after closing/reopening a test editor. */
export async function restoreIntegrationEditorResults(config: Configuration, rule: RuleBaseItem, destination: string | OwnedRuntimeLease,
  isOpen: () => boolean = () => true): Promise<void> {
  const owner = rule.getFilePath(), root = testRepositoryRoot(owner);
  const directory = typeof destination === 'string' ? destination : path.join(destination.directory, 't');
  const safeDirectory = () => {
    try {
      if (canonical(resolveOutputPath(directory)) !== canonical(directory) || containsOutputPath(directory, [root])) return false;
      if (typeof destination === 'string') return !containsOutputPath(root, [directory]);
      if (!destination.isOwned()) return false;
      if (!containsOutputPath(root, [directory])) return true;
      const output = workspaceDockerOutput(config, root);
      return !!output && containsOutputPath(output, [directory]);
    }
    catch { return false; }
  };
  if (!safeDirectory()) throw new Error('The integration results directory is unsafe or no longer owned by this editor.');
  const store = TestResultsStore.get(config), revision = config.getContentRevision();
  const records = new Map(store.list(root).filter(record => record.test.kind === 'integration' &&
    canonical(record.test.rulePath) === canonical(owner) && record.binding && !record.accepted &&
    ['passed','failed','error','cancelled'].includes(record.result.status)).map(record => [canonical(record.test.testPath), record]));
  const targets = rule.getIntegrationTests().map(test => ({test,snapshot:test.createRunSnapshot(revision),
    record:records.get(canonical(test.getTestCodeFilePath()))}))
    .filter(item => item.record);
  const backend = () => JSON.stringify([config.getCurrentSIEMJVersion?.(), config.getKbtBaseDirectory?.(), config.getToolExecutionMode?.()]);
  if (!targets.length || !isOpen()) return;
  const startBackend = backend();
  const current = () => isOpen() && revision === config.getContentRevision() && backend() === startBackend &&
    canonical(rule.getFilePath()) === canonical(owner);
  await PerformanceTrace.measure('integration.editor.restore', async () => {
    const candidates: { target: typeof targets[number]; inputsCurrent: () => boolean; actual?: string; output: string;
      trace?: import('./integrationExecutionTrace').IntegrationExecutionTrace }[] = new Array(targets.length);
    const verifyInitialInputs = store.createIntegrationRestoreVerifier(root);
    await runWithConcurrency(targets.map((target, index) => ({ target, index })), 8, async ({ target, index }) => {
      const {test,record} = target;
      try {
        const inputsCurrent = await verifyInitialInputs(record);
        const result = await store.loadResult(record);
        const expected = result.scenario ?? result.expected;
        if (!inputsCurrent() || !expected || !TestScenario.matchesSavedRunSource(expected, test.getTestCode())) return;
        const restoreActual = result.status === 'passed' || result.status === 'failed';
        if (!restoreActual && !result.executionTrace) return;
        candidates[index] = {target, inputsCurrent, actual: restoreActual ? result.actualEvents.map(event => JSON.stringify(event)).join('\n') : undefined,
          output: result.output || '', trace: result.executionTrace};
      } catch { /* A stale or missing result is not permission to rerun SDK or overwrite inputs. */ }
    });
    const ready = candidates.filter(Boolean);
    if (!ready.length || !current() || !safeDirectory()) return;
    const nonce = crypto.randomBytes(6).toString('hex');
    const copies = new Map<string, string>();
    const unchangedCopy = (file: string) => {
      try { return copies.get(file) === stamp(fs.lstatSync(file)); } catch { return false; }
    };
    const copy = async (name: string, text: string) => {
      if (!current() || !safeDirectory()) throw new Error('Integration result restore is no longer current.');
      const file = path.join(directory, `saved_${nonce}_${name}`);
      const handle = await fs.promises.open(file, 'wx');
      try { await handle.writeFile(text); }
      finally {
        try { copies.set(file, stamp(await handle.stat())); }
        finally { await handle.close(); }
      }
      return file;
    };
    try {
      if (ready.some(item => item.actual !== undefined)) await fs.promises.mkdir(directory, {recursive:true});
      const staged: { item: typeof ready[number];
        files?: { actualEventsFilePath: string; detailedReportFilePath: string } }[] = [];
      for (const item of ready) {
        const number = item.target.snapshot.number;
        const files = item.actual === undefined ? undefined : {
          actualEventsFilePath: await copy(`${number}_events.jsonl`, item.actual),
          detailedReportFilePath: await copy(`${number}_report.txt`, item.output)
        };
        staged.push({ item, files });
      }
      if (!current()) return;
      const verifyPublishedInputs = store.createIntegrationRestoreVerifier(root);
      const publicationChecks = new Array<() => boolean>(staged.length);
      await runWithConcurrency(staged.map(({ item }, index) => ({ record: item.target.record, index })), 8,
        async ({ record, index }) => { publicationChecks[index] = await verifyPublishedInputs(record); });
      // Fingerprints include the root spelling from the run. A Windows drive
      // letter is an alias, but the directories beneath it can be case-sensitive.
      const sourceRoot = (savedRoot: string) => normalizeDriveLetter(savedRoot) === normalizeDriveLetter(root) ? savedRoot : root;
      const sourceRoots = new Set(staged.map(({ item }) => sourceRoot(item.target.record.root)));
      const sources = new Map<string, string>();
      await runWithConcurrency([...sourceRoots], 2, async verifyRoot => {
        sources.set(verifyRoot, await store.currentSource(verifyRoot));
      });
      if (!current() || !safeDirectory() || staged.some(({ item, files }, index) => !item.inputsCurrent() || !publicationChecks[index]() ||
          !rule.getIntegrationTests().includes(item.target.test) || !item.target.test.matchesRunSnapshot(item.target.snapshot, revision) ||
          files && !Object.values(files).every(unchangedCopy))) return;
      for (const {item, files} of staged) {
        const {test,record,snapshot} = item.target;
        const verifyRoot = sourceRoot(record.root);
        const source = sources.get(verifyRoot);
        if (!source || record.binding.sourceFingerprint !== source) continue;
        if (!files) { if (item.trace) test.setExecutionTrace(item.trace, revision); continue; }
        const failed = record.result.status === 'failed';
        bindRestoredOutputs(files, item.actual, item.output, async () => source === await store.currentSource(verifyRoot));
        if (!test.applyRunResult(snapshot, failed ? TestStatus.Failed : TestStatus.Success, revision, files, failed)) continue;
        for (const file of Object.values(files)) copies.delete(file);
        test.setOutput(item.output);
        if (item.trace) test.setExecutionTrace(item.trace, revision);
      }
    } finally {
      // Remove only ordinary files still matching this attempt's exclusive copies.
      for (const file of copies.keys()) if (safeDirectory() && unchangedCopy(file))
        await fs.promises.unlink(file).catch(() => undefined);
    }
  },{owner:rule.getName(),cases:targets.length});
}
