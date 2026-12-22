import { readIntegrationOutput } from './integrationOutputIdentity';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Configuration } from '../configuration';
import { RuleBaseItem } from '../content/ruleBaseItem';
import { BuildArtifactsCache } from '../siemj/buildArtifactsCache';
import { fingerprintRawEvents } from '../../helpers/normalizationCache';
import { PerformanceTrace } from '../../helpers/performanceTrace';
import { fingerprintIntegrationRawInput } from './integrationInputDiskSnapshot';

interface EventResults {
  root: string;
  sources?: string[];
  sourceFingerprint: string;
  localizationFingerprint?: string;
  environment: string;
  inputs: string;
  events: readonly string[];
  bytes: number;
}

// A bounded session cache owns event TEXT, not SDK scratch paths. Closing the test
// editor must not force another full pipeline just to render a different language.
const results = new Map<string, EventResults>();
// Only outstanding reads are tracked. A discard or newer capture revokes the old reader.
const activeCaptures = new Map<string, object>();
const MAX_OWNERS = 8;
const MAX_BYTES = 16 * 1024 * 1024;

const canonical = (file: string) => {
  const absolute = path.resolve(file);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};
const keyFor = (config: Configuration, rule: RuleBaseItem) =>
  canonical(rule.getContentRootPath(config)) + '\n' + canonical(rule.getFilePath());
const environment = (config: Configuration) => JSON.stringify({
  mode: config.getToolExecutionMode?.(), docker: config.getWorkspaceConfiguration?.()?.get('docker')
});

function modelInputs(rule: RuleBaseItem): string {
  return JSON.stringify(rule.getIntegrationTests().map(test => [
    test.getNumber(), fingerprintIntegrationRawInput(test.getRawEvents()), fingerprintRawEvents(test.getTestCode())
  ]));
}

async function diskInputs(rule: RuleBaseItem): Promise<string> {
  const tests = rule.getIntegrationTests();
  const files = await fs.promises.readdir(path.join(rule.getDirectoryPath(), RuleBaseItem.TESTS_DIRNAME));
  const numbers = files.map(file => /^test_conds_(\d+)\.tc$/.exec(file))
    .filter(Boolean).map(match => Number(match[1])).sort((a, b) => a - b);
  if (JSON.stringify(numbers) !== JSON.stringify(tests.map(test => test.getNumber()).sort((a, b) => a - b)))
    return '';
  const inputs = await Promise.all(tests.map(async test => [
    test.getNumber(),
    fingerprintIntegrationRawInput(await fs.promises.readFile(test.getRawEventsFilePath(), 'utf8')),
    fingerprintRawEvents(await fs.promises.readFile(test.getTestCodeFilePath(), 'utf8'))
  ]));
  return JSON.stringify(inputs);
}

function dirtyPipelineInputs(root: string): boolean {
  return vscode.workspace.textDocuments.some(document => {
    if (!document.isDirty || document.uri.scheme !== 'file') return false;
    const relative = path.relative(root, document.uri.fsPath);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
    // Localization documents are saved and independently recompiled by their editor.
    return !/(?:^|[\\/])i18n(?:[\\/]|$)/i.test(relative);
  });
}

export function discardIntegrationEventResults(config: Configuration, rule: RuleBaseItem): void {
  const key = keyFor(config, rule);
  activeCaptures.delete(key);
  results.delete(key);
}

/** Call only after the runner verified its complete source snapshot and applied results. */
export async function captureIntegrationEventResults(
  config: Configuration,
  rule: RuleBaseItem,
  sourceFingerprint: string,
  correlationsSrc?: string[],
  localizationFingerprint?: string
): Promise<void> {
  const key = keyFor(config, rule);
  const identity = {};
  activeCaptures.set(key, identity);
  results.delete(key);
  try {
    const revision = config.getContentRevision();
    const tools = environment(config);
    const tests = rule.getIntegrationTests().slice();
    if (!sourceFingerprint || !tests.length || tests.some(test =>
      !test.hasCurrentActualResult(revision) || !test.getResultFiles()?.actualEventsFilePath)) return;
    const outputs = tests.map(test => test.getResultFiles());
    const paths = outputs.map(files => files.actualEventsFilePath);
    const inputs = modelInputs(rule);
    const current = () => activeCaptures.get(key) === identity && revision === config.getContentRevision() &&
      tools === environment(config) && modelInputs(rule) === inputs &&
      rule.getIntegrationTests().length === tests.length && tests.every((test, index) =>
        rule.getIntegrationTests()[index] === test && test.hasCurrentActualResult(revision) &&
        test.getResultFiles() === outputs[index] && test.getResultFiles().actualEventsFilePath === paths[index]);
    const outputSizes = await Promise.all(paths.map(file => fs.promises.stat(file).then(stat => stat.size)));
    if (outputSizes.reduce((total, size) => total + size, 0) > MAX_BYTES) return;
    const events = await Promise.all(paths.map((file, index) => readIntegrationOutput(outputs[index], file, config)));
    const bytes = events.reduce((total, event) => total + Buffer.byteLength(event, 'utf8'), 0);
    if (bytes > MAX_BYTES || !current() || await diskInputs(rule) !== inputs || !current()) return;
    results.set(key, {
      root: rule.getContentRootPath(config), sources: correlationsSrc?.slice(),
      sourceFingerprint, localizationFingerprint, environment: tools, inputs, events: Object.freeze(events), bytes
    });
    let total = [...results.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    while (results.size > MAX_OWNERS || total > MAX_BYTES) {
      const oldest = results.keys().next().value as string;
      total -= results.get(oldest).bytes;
      results.delete(oldest);
    }
  } catch {
    // Missing actual files must never turn a completed SDK run into a failure.
  } finally {
    if (activeCaptures.get(key) === identity) activeCaptures.delete(key);
  }
}

/** Revalidates sources/SDK and both on-disk and editor-model test inputs, across panels. */
export async function getIntegrationEventResults(
  config: Configuration,
  rule: RuleBaseItem,
  token?: vscode.CancellationToken
): Promise<string[] | undefined> {
  const key = keyFor(config, rule);
  const entry = results.get(key);
  if (!entry || token?.isCancellationRequested) return undefined;
  const revision = config.getContentRevision();
  try {
    if (entry.environment !== environment(config) || dirtyPipelineInputs(config.getKbFullPath()) || entry.inputs !== modelInputs(rule) ||
      entry.inputs !== await PerformanceTrace.measure('localization.events.inputs.verify', () => diskInputs(rule)))
      return undefined;
    const fingerprint = await PerformanceTrace.measure('localization.events.sources.verify', () =>
      entry.localizationFingerprint
        ? BuildArtifactsCache.localizationEventFingerprint(config, entry.root, entry.sources, rule.getFilePath(), token)
        : BuildArtifactsCache.sourceFingerprint(config, entry.root, entry.sources, token));
    if (fingerprint !== (entry.localizationFingerprint ?? entry.sourceFingerprint) || token?.isCancellationRequested ||
      results.get(key) !== entry || entry.environment !== environment(config) || dirtyPipelineInputs(config.getKbFullPath()) ||
      revision !== config.getContentRevision() || entry.inputs !== modelInputs(rule) ||
      entry.inputs !== await diskInputs(rule)) return undefined;
    // The final disk reads also yield to webview edits/cancellation and a new run.
    if (token?.isCancellationRequested || revision !== config.getContentRevision() || results.get(key) !== entry ||
      entry.inputs !== modelInputs(rule) || entry.environment !== environment(config) || dirtyPipelineInputs(config.getKbFullPath()))
      return undefined;
    results.delete(key);
    results.set(key, entry);
    return entry.events.slice();
  } catch {
    return undefined;
  }
}
