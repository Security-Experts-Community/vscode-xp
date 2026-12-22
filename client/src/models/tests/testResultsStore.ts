import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import {unsavedTestDependency} from './testInputGuard';
import { Configuration } from '../configuration';
import { IndexedTestCase } from '../diagnostics/repositoryIndex';
import { ReplayCaseResult } from '../diagnostics/sdkTestReplay';
import { diagnosticFileHash } from '../diagnostics/diagnosticFileHash';
import { BuildArtifactsCache } from '../siemj/buildArtifactsCache';
import { createDiagnosticConfiguration, diagnosticOutputDirectory, isWithinDirectory } from '../diagnostics/diagnosticsConfiguration';
import { summarizeTestResult, TestResultSummary } from './testResultPresentation';
import { pinOwnedRuntimePaths } from '../runtime/ownedRuntime';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';
import { resolveOutputPath } from '../../helpers/outputLocation';

/** Broader source projection from the integration runner's own preparation scan. */
export interface PreparedIntegrationHistorySource {
  readonly root: string;
  readonly revision: number;
  readonly fingerprint: string;
}

interface IntegrationRestoreBoundary {
  environment?: Promise<string>;
  readonly hashes: Map<string, Promise<string>>;
}

export interface ResultBinding {
  revision: number;
  environment: string;
  files: Record<string, string>;
  sourceFingerprint?: string;
  /** SDK 2 standalone normalization inputs; absent means the complete KB dependency fence. */
  sourceScope?: string[];
}
export type TestResultSource = 'unit-editor' | 'integration-editor' | 'folder' | 'diagnostics' | 'quick-run' | 'agent';
export interface TestResultEntry {
  test: IndexedTestCase;
  result: ReplayCaseResult;
  binding?: ResultBinding;
  artifact?: { path: string; hash: string };
  /** Computed before large SDK payloads are moved to a verified artifact. */
  presentation?: TestResultSummary;
}
export interface TestResultRecord extends TestResultEntry {
  id: string;
  root: string;
  source: TestResultSource;
  label?: string;
  updatedAt: string;
  accepted?: boolean;
}
const canonical = (file: string) => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
export const testResultId = (root: string, test: IndexedTestCase): string =>
  crypto.createHash('sha256').update(`${canonical(root)}|${test.kind}|${canonical(test.testPath)}`).digest('hex');

/** One latest result per saved test. Editors and batch checks never need to replay to publish. */
export class TestResultsStore implements vscode.Disposable {
  private static readonly stores = new WeakMap<Configuration, TestResultsStore>();
  public static get(config: Configuration): TestResultsStore {
    let store = this.stores.get(config);
    if (!store) {
      store = new TestResultsStore(config);
      this.stores.set(config, store);
      // Diagnostics also runs through headless/run-local configuration facades.
      config.getContext?.()?.subscriptions.push(store);
    }
    return store;
  }
  private readonly changed = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.changed.event;
  private readonly records = new Map<string, TestResultRecord>();
  private readonly fingerprints = new Map<string, Promise<string>>();
  private readonly freshFingerprints = new Map<string, Promise<string>>();
  private readonly captureTokens = new WeakMap<vscode.CancellationToken, number>();
  private captureTokenSerial = 0;
  private ordered?: TestResultRecord[];
  constructor(private readonly config: Configuration) {}
  dispose(): void { this.changed.dispose(); for(const record of this.records.values())pinOwnedRuntimePaths(record,[]); this.records.clear(); this.fingerprints.clear(); this.freshFingerprints.clear(); }
  list(root?: string): TestResultRecord[] {
    this.ordered ??= [...this.records.values()].sort((a, b) => a.test.rulePath.localeCompare(b.test.rulePath) ||
      a.test.kind.localeCompare(b.test.kind) || a.test.number - b.test.number);
    return this.ordered.filter(record => !root || canonical(record.root) === canonical(root));
  }
  get(id: string): TestResultRecord | undefined { return this.records.get(id); }
  beginRun(): void { this.fingerprints.clear(); }
  clear(root?: string): void {
    for (const record of this.list(root)) {pinOwnedRuntimePaths(record,[]);this.records.delete(record.id);}
    this.ordered = undefined;
    this.changed.fire();
  }
  /** A deleted test (or tests directory) has no current result; keeping it would recolor its rule after later runs. */
  forgetTest(deletedPath: string): void {
    const gone = canonical(deletedPath);
    let removed = false;
    for (const record of [...this.records.values()]) {
      const test = canonical(record.test.testPath);
      if (test !== gone && !test.startsWith(gone + path.sep)) continue;
      pinOwnedRuntimePaths(record, []); this.records.delete(record.id); removed = true;
    }
    if (!removed) return;
    this.ordered = undefined;
    this.changed.fire();
  }
  publish(run: { root: string; source: TestResultSource; entries: TestResultEntry[]; label?: string },
    publishedPaths?: string[]): void {
    for (const entry of run.entries) {
      if (!isWithinDirectory(run.root, entry.test.rulePath) ||
          !isWithinDirectory(run.root, entry.test.testPath)) continue;
      const id = testResultId(run.root, entry.test);
      // Clone SDK data: editors mutate their models when another test starts.
      const record = JSON.parse(JSON.stringify({ ...entry, presentation: entry.presentation ?? summarizeTestResult(entry.result), id, root: path.resolve(run.root),
        source: run.source, label: run.label, updatedAt: new Date().toISOString() })) as TestResultRecord;
      const previous=this.records.get(id);if(previous)pinOwnedRuntimePaths(previous,[]);
      pinOwnedRuntimePaths(record,record.artifact?[record.artifact.path]:[]);
      this.records.set(id, record);
      publishedPaths?.push(record.test.testPath);
    }
    this.ordered = undefined;
    this.changed.fire();
  }
  markAccepted(ids: string[]): void {
    for (const id of ids) {
      const record = this.records.get(id);
      if (record) { record.accepted = true; record.binding = undefined; }
    }
    this.changed.fire();
  }
  async environment(): Promise<string> {
    const getters = [() => this.config.getTaxonomyFullPath(), () => this.config.getAppendixFullPath(),
      () => this.config.getSiemSdkDirectoryPath(), () => this.config.getSiemjPath()];
    const stamps = await Promise.all(getters.map(async getter => {
      let file: string;
      try { file = getter(); } catch { return ['unavailable']; }
      try { const stat = await fs.promises.stat(file); return [file, stat.size, stat.mtimeMs]; }
      catch (error) { if (error.code !== 'ENOENT') throw error; return [file, 'missing']; }
    }));
    return JSON.stringify({ stamps, mode: this.config.getToolExecutionMode(),
      unitAppendix: this.config.useAppendixInUnitTests?.() ?? true,
      docker: this.config.getWorkspaceConfiguration().get('docker') });
  }
  private async sourceFingerprint(root: string, token?: vscode.CancellationToken): Promise<string> {
    // The scoped facade also avoids LSP/settings writes when a report targets another KB.
    const output = diagnosticOutputDirectory(this.config, root, 'test-results',
      crypto.createHash('sha256').update(canonical(root)).digest('hex').slice(0, 16));
    const config = createDiagnosticConfiguration(this.config, root, output);
    const packages = path.join(root, 'packages');
    return BuildArtifactsCache.sourceFingerprint(config, packages, [packages], token);
  }
  private normalizationScope(root: string, files: readonly string[]): string[] {
    if (!files.length) throw new Error('A normalization source scope must not be empty.');
    const sources = new Map<string, string>();
    for (const file of files) {
      if (!isWithinDirectory(root, file) || !/\.xp$/i.test(file))
        throw new Error('Normalization source scope lies outside the repository or is not an XP formula.');
      sources.set(canonical(file), path.resolve(file));
    }
    return [...sources.values()].sort((a, b) => canonical(a).localeCompare(canonical(b)));
  }
  /** evt-tests normalize consumes one formula, taxonomy and appendix, not other KB rules.
   * Keep the previous recursive toolchain fence: replacing a dependent DLL must
   * invalidate a result even when its parent directory and executable did not change.
   */
  private async normalizationSourceFingerprint(root: string, sources: readonly string[], token?: vscode.CancellationToken): Promise<string> {
    const config = this.config;
    const check = () => { if (token?.isCancellationRequested) throw new vscode.CancellationError(); };
    check();
    const roots = [config.getSiemSdkDirectoryPath(),
      ...(typeof config.getBuildToolsDirectoryFullPath === 'function' ? [config.getBuildToolsDirectoryFullPath()] : []),
      path.dirname(config.getSiemjPath())];
    const tools = [...new Map(roots.map(directory => [canonical(directory), path.resolve(directory)])).values()]
      .filter((directory, _index, all) => !all.some(parent => parent !== directory && isWithinDirectory(parent, directory)));
    const pending = [...tools], visited = new Set<string>(), lines: string[] = [];
    while (pending.length) {
      check();
      await runWithConcurrency(pending.splice(-16), 16, async file => {
        check();
        let stat: fs.Stats;
        try { stat = await fs.promises.stat(file); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          lines.push(`${canonical(file)}|missing`); return;
        }
        check();
        if (!stat.isDirectory()) {
          lines.push(`${canonical(file)}|${stat.size}|${stat.mtimeMs}|${stat.ctimeMs}|${stat.dev}|${stat.ino}`); return;
        }
        const physical = canonical(await fs.promises.realpath(file));
        lines.push(`directory|${canonical(file)}|${physical}`);
        if (visited.has(physical)) return;
        visited.add(physical);
        const names = await fs.promises.readdir(file);
        check();
        // Physical descendants make aliases deterministic regardless of which
        // logical junction reaches the same SDK directory first.
        pending.push(...names.map(name => path.join(physical, name)));
      });
    }
    // Exact file hashes include ctime-aware cache verification, so preserved
    // mtime/size edits to formula/contracts cannot bless an older SDK result.
    const includeAppendix = config.useAppendixInUnitTests?.() ?? true;
    const appendix = includeAppendix
      ? (config.getOptionalAppendixFullPath ? config.getOptionalAppendixFullPath() : config.getAppendixFullPath())
      : undefined;
    const dependencies = [...sources, config.getTaxonomyFullPath(), ...(appendix ? [appendix] : [])];
    const hashes = new Array<string>(dependencies.length);
    await runWithConcurrency(dependencies.map((file, index) => ({ file, index })), 16, async ({ file, index }) => {
      hashes[index] = `${canonical(file)}|${await diagnosticFileHash(file, token, { fresh: true })}`;
    });
    check();
    return crypto.createHash('sha256').update(JSON.stringify({ root: canonical(root),
      kbt: config.getKbtVersion(), mode: config.getToolExecutionMode(), sdk: canonical(config.getSiemSdkDirectoryPath()),
      tools: lines.sort(), includeAppendix, sources: hashes })).digest('hex');
  }
  async currentSource(root: string, scope?: readonly string[], token?: vscode.CancellationToken): Promise<string> {
    return scope ? this.normalizationSourceFingerprint(root, this.normalizationScope(root, scope), token)
      : this.sourceFingerprint(root, token);
  }
  async loadResult(record: TestResultRecord): Promise<ReplayCaseResult> {
    if (!record.artifact) return record.result;
    if (isWithinDirectory(record.root, record.artifact.path)) throw new Error('Untrusted test artifact path.');
    const contents = await fs.promises.readFile(record.artifact.path, 'utf8');
    if (crypto.createHash('sha256').update(contents).digest('hex') !== record.artifact.hash)
      throw new Error('SDK artifact changed after the test run.');
    const result = JSON.parse(contents) as ReplayCaseResult;
    if (canonical(result.rulePath) !== canonical(record.test.rulePath) ||
        canonical(result.testPath) !== canonical(record.test.testPath) || result.kind !== record.test.kind ||
        result.status !== record.result.status || result.inputHash !== record.result.inputHash ||
        !Array.isArray(result.actualEvents)) throw new Error('SDK artifact belongs to another test run.');
    return result;
  }
  async capture(root: string, files: string[], token?: vscode.CancellationToken,
    options?: { freshSources?: boolean; sourceScope?: readonly string[]; preparedIntegration?: PreparedIntegrationHistorySource }): Promise<ResultBinding> {
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    const inputFiles = [...new Set(files.filter(Boolean))];
    // Reject scope errors before starting any file readers, not halfway through a map.
    for (const file of inputFiles)
      if (!isWithinDirectory(root, file)) throw new Error(`Test file is outside the repository: ${file}`);
    const sourceScope = options?.sourceScope === undefined ? undefined : this.normalizationScope(root, options.sourceScope);
    if (sourceScope?.some(source => !inputFiles.some(file => canonical(file) === canonical(source))))
      throw new Error('Normalization source scope is not among the captured test inputs.');
    const revision = this.config.getContentRevision();
    // Do not let cancellation of one run abort an unrelated caller sharing this store.
    if (token && !this.captureTokens.has(token)) this.captureTokens.set(token, ++this.captureTokenSerial);
    const key = `${canonical(root)}|${revision}|${token ? this.captureTokens.get(token) : 'shared'}|${sourceScope ? JSON.stringify(sourceScope.map(canonical)) : 'repository'}`;
    const fingerprints = options?.freshSources ? this.freshFingerprints : this.fingerprints;
    const prepared = !options?.freshSources && !sourceScope && options?.preparedIntegration;
    const preparedFingerprint = prepared && prepared.revision === revision && canonical(prepared.root) === canonical(root)
      ? prepared.fingerprint : undefined;
    if (!preparedFingerprint && !fingerprints.has(key)) {
      // Coalesce captures for all cases of a run; source hashes are rechecked without this cache on use.
      if (fingerprints.size > 8) fingerprints.clear();
      const fingerprint = (sourceScope ? this.normalizationSourceFingerprint(root, sourceScope, token)
        : this.sourceFingerprint(root, token)).catch(error => {
        if (fingerprints.get(key) === fingerprint) fingerprints.delete(key);
        throw error;
      });
      fingerprints.set(key, fingerprint);
      // Post-run checks may share an in-flight scan, never a completed pre/post
      // snapshot. A watcher revision is not proof that dependency bytes stayed put.
      if (options?.freshSources) void fingerprint.finally(() => {
        if (fingerprints.get(key) === fingerprint) fingerprints.delete(key);
      }).catch(() => undefined);
    }
    let failed = false, failure: unknown;
    const observe = <T>(operation: Promise<T>): Promise<T> => operation.catch(error => {
      if (!failed) { failed = true; failure = error; }
      throw error;
    });
    const entries = new Array<readonly [string, string]>(inputFiles.length);
    const [environment, sourceFingerprint, hashes] = await Promise.allSettled([
      observe(this.environment()), observe(preparedFingerprint ? Promise.resolve(preparedFingerprint) : fingerprints.get(key)),
      observe(runWithConcurrency(inputFiles.map((file,index)=>({file,index})),16,async ({file,index})=>{
        if (failed) throw failure;
        entries[index] = [path.resolve(file), await observe(diagnosticFileHash(file, token, { fresh: true }))];
      }))
    ]);
    // Cancellation/failure must not release the caller while source/hash I/O is
    // still running. Preserve the first failure, not the allSettled array order.
    if (environment.status === 'rejected' || sourceFingerprint.status === 'rejected' || hashes.status === 'rejected')
      throw failure;
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    return { revision, environment: environment.value, sourceFingerprint: sourceFingerprint.value,
      ...(sourceScope ? { sourceScope } : {}), files: Object.fromEntries(entries) };
  }
  async assertFresh(record: TestResultRecord, verifiedSource?: string,
    published?: { readonly filePath: string; readonly after: string }): Promise<void> {
    const binding = this.requireBinding(record);
    const scope = binding.sourceScope === undefined ? undefined : this.normalizationScope(record.root, binding.sourceScope);
    if (scope && (record.test.kind !== 'normalization' || !scope.some(file => canonical(file) === canonical(record.test.rulePath))))
      throw new Error('The normalization source scope does not match this saved test.');
    const sourceFingerprint = scope ? await this.normalizationSourceFingerprint(record.root, scope)
      : (verifiedSource ?? await this.sourceFingerprint(record.root));
    if (binding.sourceFingerprint !== sourceFingerprint)
      throw new Error('Sources or SDK changed after this test run. Rerun the test.');
    await this.assertBoundInputs(record, binding, scope, published);
  }

  private requireBinding(record: TestResultRecord): ResultBinding {
    if (this.records.get(record.id) !== record) throw new Error('A newer result exists. Prepare the preview again.');
    if (!record.binding || record.accepted) throw new Error('Save the test and rerun it before updating expectations.');
    return record.binding;
  }

  private async assertBoundInputs(record: TestResultRecord, binding: ResultBinding, scope?: string[],
    published?: { readonly filePath: string; readonly after: string },
    readers?: { environment: Promise<string>; hash: (file: string) => Promise<string> }): Promise<void> {
    if (binding.environment !== await (readers?.environment ?? this.environment()))
      throw new Error('Sources or SDK changed after this test run. Rerun the test.');
    const dirty=unsavedTestDependency(this.config,record.root,scope);
    if(dirty)throw new Error(`Unsaved document: ${dirty}`);
    // Only the expectation selected by the original plan may have changed.
    // The source, SDK, raw event and every other input still use the captured hashes.
    if (published && canonical(published.filePath) !== canonical(record.test.expectationPath))
      throw new Error('The saved expectation does not belong to this result.');
    for (const [file, hash] of Object.entries(binding.files)) {
      const expected = published && canonical(file) === canonical(published.filePath)
        ? crypto.createHash('sha256').update(published.after, 'utf8').digest('hex') : hash;
      if (expected !== await (readers ? readers.hash(file) : diagnosticFileHash(file, undefined, { fresh: true }))) throw new Error(`File changed after this test run: ${file}`);
    }
    if (this.records.get(record.id) !== record) throw new Error('A newer result exists. Prepare the preview again.');
  }

  /** A short, fresh boundary per restore phase. Never reuse reads across staging. */
  createIntegrationRestoreVerifier(root: string): (record: TestResultRecord) => Promise<() => boolean> {
    const boundary: IntegrationRestoreBoundary = { hashes: new Map() };
    return record => {
      if (canonical(record.root) !== canonical(root)) throw new Error('Saved integration result is outside its restore scope.');
      return this.prepareIntegrationRestore(record, boundary);
    };
  }

  /** Prepare private restore material. A separate complete repository scan must authorize publication. */
  private async prepareIntegrationRestore(record: TestResultRecord, boundary: IntegrationRestoreBoundary): Promise<() => boolean> {
    const binding = this.requireBinding(record);
    if (record.test.kind !== 'integration' || binding.sourceScope || !binding.sourceFingerprint)
      throw new Error('The saved result has no complete integration source binding.');
    const paths = Object.keys(binding.files);
    const root = resolveOutputPath(record.root);
    const isOrdinary = (file: string, inside: boolean): string => {
      const actual = resolveOutputPath(file);
      if (!path.isAbsolute(file) || canonical(actual) !== canonical(file) || isWithinDirectory(root, actual) !== inside)
        throw new Error('Untrusted saved integration result path.');
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Untrusted saved integration result file.');
      return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
    };
    const owns = (file: string) => paths.some(input => canonical(input) === canonical(file));
    if (![record.test.rulePath, record.test.rawPath, record.test.expectationPath].every(file => file && owns(file)))
      throw new Error('The saved integration input binding is incomplete.');
    const watched = paths.map(file => ({ file, inside: true, stamp: isOrdinary(file, true) }));
    if (record.artifact) {
      const file = record.artifact.path;
      watched.push({ file, inside: false, stamp: isOrdinary(file, false) });
    }
    const stamps = new Map(watched.map(item => [item.file, item.stamp]));
    if (!boundary.environment) {
      boundary.environment = this.environment().finally(() => { boundary.environment = undefined; });
    }
    await this.assertBoundInputs(record, binding, undefined, undefined, {
      environment: boundary.environment,
      hash: file => {
        // Share concurrent exact reads only. A later case must read the bytes
        // again even when timestamps or the watcher still describe old data.
        const key = canonical(file) + '\0' + stamps.get(file);
        let pending = boundary.hashes.get(key);
        if (!pending) {
          pending = diagnosticFileHash(file, undefined, { fresh: true }).finally(() => boundary.hashes.delete(key));
          boundary.hashes.set(key, pending);
        }
        return pending;
      }
    });
    const current = () => {
      try {
        return this.records.get(record.id) === record && record.binding === binding && !record.accepted &&
          !unsavedTestDependency(this.config, record.root) &&
          watched.every(item => isOrdinary(item.file, item.inside) === item.stamp);
      } catch { return false; }
    };
    if (!current()) throw new Error('Saved integration inputs changed during restoration.');
    return current;
  }
}
