import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Configuration } from '../configuration';
import { Aggregation } from '../content/aggregation';
import { RuleBaseItem } from '../content/ruleBaseItem';
import { AbstractSiemjConfBuilder, TestsRunOptions, ensureSdkTestTempDirectory } from '../siemj/siemjConfigBuilder';
import { BuildArtifactsCache, BuildArtifactType } from '../siemj/buildArtifactsCache';
import { GetSIEMJVersion, SIEMJVersion, SiemjManager } from '../siemj/siemjManager';
import { FileDiagnostics, SiemjExecutionResult } from '../siemj/siemJOutputParser';
import { canonicalSourcePath, IntegrationTestRunnerOptions } from '../siemj/integrationBuildPlan';
import { RuntimeQueue } from '../siemj/runtimeQueue';
import { XpException } from '../xpException';
import { OperationCanceledException } from '../operationCanceledException';
import { RegExpHelper } from '../../helpers/regExpHelper';
import { PerformanceTrace } from '../../helpers/performanceTrace';
import { TestStatus } from './testStatus';
import { IntegrationTest, IntegrationTestRunSnapshot } from './integrationTest';
import { parseIntegrationBatchOutput } from './integrationBatchOutput';
import { bindIntegrationOutputs } from './integrationOutputIdentity';
import { captureIntegrationInputDiskSnapshot } from './integrationInputDiskSnapshot';
import { captureIntegrationEventResults, discardIntegrationEventResults } from './integrationEventResults';
import { subprocessExitCodes } from '../siemj/subprocessExitCodes';
import type { PreparedIntegrationHistorySource } from './testResultsStore';

export { CompilationType, IntegrationTestRunnerOptions } from '../siemj/integrationBuildPlan';

export interface IntegrationHistoryPreparation {
  readonly repositoryRoot?: string;
  onPrepared(source?: PreparedIntegrationHistorySource, token?: vscode.CancellationToken): Promise<void>;
}

export interface IntegrationTestSelection {
  /** The rule models contain only explicitly selected saved cases. */
  exactTestSelection?: boolean;
  history?: IntegrationHistoryPreparation;
}

export function exactIntegrationTestIncludes(rule: RuleBaseItem, root: string): string[] {
  const owner = canonicalSourcePath(rule.getDirectoryPath());
  const includes = rule.getIntegrationTests().map(test => {
    const file = test.getTestCodeFilePath();
    const relative = path.relative(root, file);
    if (!Number.isSafeInteger(test.getNumber()) || test.getNumber() < 1 ||
        canonicalSourcePath(file) !== canonicalSourcePath(path.join(owner, 'tests', `test_conds_${test.getNumber()}.tc`)) ||
        !relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw new XpException('Selected integration test lies outside its owner or test root');
    return relative.split(path.sep).join('/');
  });
  if (!includes.length || new Set(includes).size !== includes.length)
    throw new XpException('Exact integration selection must contain distinct saved tests');
  return includes.sort();
}


interface RunSources {
  root: string;
  correlations?: string[];
  fingerprint: string;
  version: SIEMJVersion;
}

interface CaseRun {
  rule: RuleBaseItem;
  snapshots: IntegrationTestRunSnapshot[];
  disk: string;
}

export class IntegrationTestRunner {
  private prepared?: RunSources;
  private options?: IntegrationTestRunnerOptions;
  private verifyLatest?: { result: SiemjExecutionResult; verify: () => Promise<void> };
  private readonly verifiedCases = new WeakMap<SiemjExecutionResult, ReturnType<typeof parseIntegrationBatchOutput>>();
  private readonly legacyFiles = new WeakMap<SiemjExecutionResult, ReturnType<typeof RegExpHelper.getEnrichedCorrTestEventsFileNameNew>>();

  constructor(private config: Configuration, private configBuilder: AbstractSiemjConfBuilder) {}

  // A diagnostic probe can read the prepared graphs while it owns this runner.
  public get preparedArtifactsDirectory(): string {
    if (!this.prepared) throw new XpException('Integration graphs have not been prepared.');
    return this.configBuilder.outputFolder;
  }

  public async compileArtifacts(options: IntegrationTestRunnerOptions): Promise<SiemjExecutionResult> {
    return RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), async () => {
      this.prepared = undefined;
      this.options = options;
      const root = this.configBuilder.contentRootPath;
      const correlations = options.getCorrelationSources(root);
      const version = this.requireTestTool();
      const revision = this.config.getContentRevision();
      const { cache, sources } = await this.prepare(this.configBuilder, root, correlations, version, options);
      const accept = async () => {
        await this.verifySources(sources, options, revision);
      };
      let result: SiemjExecutionResult;
      if (cache.hasArtifactsToBuild()) {
        const manager = new SiemjManager(this.config, options.cancellationToken);
        const execution = await manager.executeSiemjConfig(this.configBuilder, cache, accept);
        result = execution.parsed;
        result.buildSucceeded = BuildArtifactsCache.isSuccessfulBuild(result, execution.exitCode === 0);
      } else {
        await accept();
        if (fs.existsSync(this.configBuilder.schemaPath)) await this.config.publishLspSchema(this.configBuilder.schemaPath, true);
        result = new SiemjExecutionResult();
        result.buildSucceeded = true;
        result.testsStatus = true;
      }
      if (!result.buildSucceeded) {
        this.config.resetDiagnostics(result.fileDiagnostics);
        throw new XpException(result.statusMessage || this.config.getMessage('Error.CommonBuilding'));
      }
      this.prepared = sources;
      return result;
    });
  }

  public async dispose(): Promise<void> {
    this.prepared = undefined;
    await this.configBuilder.dispose();
  }

  public async run(rule: RuleBaseItem): Promise<SiemjExecutionResult> {
    return (await this.runBatch([rule])).get(rule.getFilePath());
  }

  public async runBatch(rules: RuleBaseItem[], selection: IntegrationTestSelection = {}): Promise<Map<string, SiemjExecutionResult>> {
    return RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), async () => {
      const sources = this.prepared;
      const options = this.options;
      if (!sources || !options) throw new XpException('Integration graphs must be prepared before running tests.');
      this.assertSelection(selection, sources.version);
      const revision = this.config.getContentRevision();
      await this.verifySources(sources, options, revision);
      const runs = await Promise.all(rules.map(rule => this.observe(rule, revision, selection)));
      const results = new Map<string, { run: CaseRun; result: SiemjExecutionResult }>();
      const manager = new SiemjManager(this.config, options.cancellationToken);
      for (const [index, run] of runs.entries()) {
        this.announce(options, 'Running integration tests for ' + run.rule.getName());
        const builder = manager.getConfigBuilder(sources.root);
        try {
          const result = await this.execute(manager, builder, run, sources, options, selection, this.preparedArtifactsDirectory,
            runs.length === 1 ? options.tmpFilesPath : undefined);
          results.set(run.rule.getFilePath(), { run, result });
        } finally {
          await builder.dispose();
        }
        this.announce(options, 'Completed integration owners ' + (index + 1) + '/' + runs.length);
      }
      await this.verifySources(sources, options, revision);
      await Promise.all(runs.map(run => this.verifyDisk(run, selection)));
      this.assertCurrent(sources, options, revision);
      for (const { run, result } of results.values()) {
        this.applyTestResults(run.rule, run.snapshots, result);
        result.verifiedContentRevision = revision;
      }
      if (results.size === 1 && !selection.exactTestSelection) {
        const { run } = results.values().next().value;
        await captureIntegrationEventResults(this.config, run.rule, sources.fingerprint, sources.correlations);
      }
      return new Map([...results].map(([file, value]) => [file, value.result]));
    });
  }

  public async runOnce(rule: RuleBaseItem, options: IntegrationTestRunnerOptions,
    selection: IntegrationTestSelection = {}): Promise<SiemjExecutionResult> {
    return PerformanceTrace.measure('integration.run', () => RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), async () => {
      this.verifyLatest = undefined;
      const version = this.requireTestTool();
      this.assertSelection(selection, version);
      const revision = this.config.getContentRevision();
      const run = await this.observe(rule, revision, selection);
      const root = rule.getContentRootPath(this.config);
      const correlations = rule instanceof Aggregation ? undefined
        : options.getCorrelationSources(root, rule.getDirectoryPath(), rule.getPackagePath(this.config));
      const sourceSelection = options.sourceSelection;
      if (sourceSelection && !(rule instanceof Aggregation) && sourceSelection.revision !== revision &&
          this.sourceScopeKey(correlations) !== this.sourceScopeKey(await sourceSelection.resolve())) {
        throw new XpException('Integration dependencies changed; resolve test options again.');
      }
      try {
        const { cache, sources } = await this.prepare(this.configBuilder, root, correlations, version, options,
          selection.history?.repositoryRoot);
        if (selection.history) {
          const fingerprint = cache.getAdditionalSourceFingerprints()[0];
          await selection.history.onPrepared(fingerprint ? { root: selection.history.repositoryRoot, revision, fingerprint } : undefined,
            options.cancellationToken);
          this.assertCurrent(sources, options, revision);
        }
        const manager = new SiemjManager(this.config, options.cancellationToken);
        const verify = async (expectedRevision: number) => {
          await this.verifySources(sources, options, expectedRevision);
          await this.verifyDisk(run, selection);
          this.assertCurrent(sources, options, expectedRevision);
        };
        const result = await this.execute(manager, this.configBuilder, run, sources, options, selection,
          undefined, options.tmpFilesPath, cache, () => verify(revision));
        // Report hashing happens after SDK completion. Recheck if the watcher advanced before publication.
        this.assertCurrent(sources, options, revision);
        this.applyTestResults(rule, run.snapshots, result);
        result.verifiedContentRevision = revision;
        this.verifyLatest = { result, verify: async () => {
          const current = this.config.getContentRevision();
          if (current === result.verifiedContentRevision) return;
          await verify(current);
          if (this.verifyLatest?.result !== result || run.snapshots.some(snapshot =>
            !rule.getIntegrationTests().includes(snapshot.test) || !snapshot.test.matchesRunSnapshot(snapshot, snapshot.contentRevision))) {
            throw new XpException('Integration test inputs changed before displaying the result.');
          }
          for (const snapshot of run.snapshots) snapshot.test.refreshVerifiedRunRevision(snapshot, result.verifiedContentRevision, current);
          result.verifiedContentRevision = current;
        } };
        if (!selection.exactTestSelection) {
          const localizationFingerprint = await cache.getLocalizationEventFingerprint(rule.getFilePath()).catch(() => undefined);
          await captureIntegrationEventResults(this.config, rule, sources.fingerprint, correlations, localizationFingerprint);
        }
        return result;
      } finally {
        await this.dispose();
      }
    }), { owner: rule.getName() });
  }

  public async refreshSingleRunResult(result: SiemjExecutionResult): Promise<void> {
    if (this.verifyLatest?.result === result) await this.verifyLatest.verify();
  }

  private async observe(rule: RuleBaseItem, revision: number, selection: IntegrationTestSelection): Promise<CaseRun> {
    discardIntegrationEventResults(this.config, rule);
    const tests = rule.getIntegrationTests();
    if (!tests.some(test => test.getRawEvents() && test.getTestCode())) {
      throw new XpException('Для запуска тестов нужно добавить сырые события и код теста');
    }
    const snapshots = tests.map(test => test.createRunSnapshot(revision));
    tests.forEach(test => test.setStatus(TestStatus.Unknown));
    const disk = await captureIntegrationInputDiskSnapshot(rule, snapshots, { allowUnselectedCases: selection.exactTestSelection });
    return { rule, snapshots, disk };
  }

  private async verifyDisk(run: CaseRun, selection: IntegrationTestSelection): Promise<void> {
    const current = await captureIntegrationInputDiskSnapshot(run.rule, run.snapshots, { allowUnselectedCases: selection.exactTestSelection });
    if (current !== run.disk) throw new XpException('Integration test inputs changed on disk; save and run the tests again.');
  }

  private assertSelection(selection: IntegrationTestSelection, version: SIEMJVersion): void {
    if (selection.exactTestSelection && version !== SIEMJVersion.Second) {
      throw new XpException('Exact integration test selection requires SDK 2; no unselected tests were run.');
    }
  }

  private requireTestTool(): SIEMJVersion {
    const version = GetSIEMJVersion(this.config);
    if (version === SIEMJVersion.Second) this.config.getEvtTestsFullPath();
    else this.config.getSiemkbTestsPath();
    return version;
  }

  private assertCurrent(sources: RunSources, options: IntegrationTestRunnerOptions, revision: number): void {
    if (options.cancellationToken?.isCancellationRequested) {
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    }
    if (this.config.getContentRevision() !== revision || this.requireTestTool() !== sources.version) {
      throw new XpException('Content or SDK changed during integration tests; run the tests again.');
    }
  }

  private sourceScopeKey(sources?: string[]): string {
    return JSON.stringify(sources?.map(canonicalSourcePath).sort());
  }

  private async verifySources(sources: RunSources, options: IntegrationTestRunnerOptions, revision: number): Promise<void> {
    this.assertCurrent(sources, options, revision);
    if (sources.correlations && options.sourceSelection && options.sourceSelection.revision !== revision &&
        this.sourceScopeKey(sources.correlations) !== this.sourceScopeKey(await options.sourceSelection.resolve())) {
      throw new XpException('Integration dependencies changed; resolve test options again.');
    }
    if (sources.fingerprint !== await BuildArtifactsCache.sourceFingerprint(this.config, sources.root, sources.correlations,
      options.cancellationToken)) {
      throw new XpException('Content or SDK changed during integration tests; run the tests again.');
    }
    this.assertCurrent(sources, options, revision);
  }

  private async prepare(builder: AbstractSiemjConfBuilder, root: string, correlations: string[] | undefined,
    version: SIEMJVersion, options: IntegrationTestRunnerOptions, historyRoot?: string): Promise<{ cache: BuildArtifactsCache; sources: RunSources }> {
    this.announce(options, 'Preparing integration graphs');
    // Match the history store's repository facade before sharing its projection.
    const extraScope = historyRoot && canonicalSourcePath(path.join(historyRoot, 'packages')) === canonicalSourcePath(root) &&
      canonicalSourcePath(path.join(historyRoot, 'common', 'rules_filters')) ===
        canonicalSourcePath(this.config.getRulesDirFiltersByContentRoot(root));
    const cache = await BuildArtifactsCache.create(this.config, root, builder.outputFolder, {
      correlationsSrc: correlations, fenceSources: true, cancellationToken: options.cancellationToken,
      ...(extraScope ? { additionalCorrelationScopes: [[root]] } : {})
    });
    if (cache.needsBuild(BuildArtifactType.Normalizations)) builder.addNormalizationsGraphBuilding();
    if (cache.needsBuild(BuildArtifactType.Aggregations)) builder.addAggregationGraphBuilding();
    if (cache.needsBuild(BuildArtifactType.TablesSchema)) builder.addTablesSchemaBuilding();
    if (cache.needsBuild(BuildArtifactType.TablesDb)) builder.addTablesDbBuilding();
    if (cache.needsBuild(BuildArtifactType.Enrichments)) builder.addEnrichmentsGraphBuilding();
    if (correlations && cache.needsBuild(BuildArtifactType.Correlations)) builder.addCorrelationsGraphBuilding(true, correlations);
    return { cache, sources: { root, correlations, version, fingerprint: cache.getPreparedSourceFingerprint() } };
  }

  private async execute(manager: SiemjManager, builder: AbstractSiemjConfBuilder, run: CaseRun, sources: RunSources,
    options: IntegrationTestRunnerOptions, selection: IntegrationTestSelection, artifactsDirectory?: string, suppliedReports?: string,
    cache?: BuildArtifactsCache, verify?: () => Promise<void>): Promise<SiemjExecutionResult> {
    const rule = run.rule;
    // Starting the SDK with the owner's directory as its search root keeps AR isolated from upstream CR graphs.
    const testsRoot = rule.getDirectoryPath();
    const reportBase = suppliedReports ?? path.join(this.config.getResultDirectoryPath('integration'), 'reports');
    const runOptions: TestsRunOptions = {
      tmpFilesPath: reportBase,
      reportsDirectoryIsOwned: true,
      includeCorrelation: !!sources.correlations && !(rule instanceof Aggregation),
      testIncludes: selection.exactTestSelection ? exactIntegrationTestIncludes(rule, testsRoot) : undefined,
      artifactsDirectory
    };
    ensureSdkTestTempDirectory(this.config, reportBase, {
      inputs: [testsRoot], artifacts: [builder.outputFolder, artifactsDirectory]
    });
    await fs.promises.mkdir(reportBase, { recursive: true });
    builder.addTestsRun(testsRoot, runOptions);
    const execution = await PerformanceTrace.measure('integration.pipeline', () => manager.executeSiemjConfig(builder, undefined, undefined, !!verify),
      { owner: rule.getName(), cases: run.snapshots.length });
    const result = execution.parsed;
    result.tmpDirectoryPath = reportBase;
    if (sources.version === SIEMJVersion.First) this.validateLegacyPipelineExit(result, execution.exitCode, run);
    await this.bindOutputs(rule, run.snapshots, result, reportBase, execution.exitCode, sources);
    // For a combined run, do not publish graphs or a schema before reports and source files are verified.
    if (verify) {
      if (BuildArtifactsCache.isSuccessfulBuild(result, execution.exitCode === 0)) {
        // A fully restored cache may only check the existing LSP schema. If
        // publication writes anything, a fresh fence still precedes that write.
        await manager.publishPreparedArtifacts(builder, cache, verify);
      }
      await verify();
    }
    return result;
  }

  private announce(options: IntegrationTestRunnerOptions, message: string): void {
    try { options.onProgress?.(message); } catch { /* Progress is advisory. */ }
  }

  private verifyOutputSources(sources: { root: string; correlations?: string[]; fingerprint: string; version: SIEMJVersion }) {
    if (!sources) return async () => false;
    const { root, fingerprint, version } = sources;
    const correlations = sources.correlations?.slice(), config = this.config;
    return async () => !!fingerprint && GetSIEMJVersion(config) === version &&
      fingerprint === await BuildArtifactsCache.sourceFingerprint(config, root, correlations) &&
      GetSIEMJVersion(config) === version;
  }

  private async bindOutputs(rule: RuleBaseItem, snapshots: IntegrationTestRunSnapshot[],
    result: SiemjExecutionResult, runtime: string, exitCode: number | null, sources: RunSources): Promise<void> {
    const fresh = this.verifyOutputSources(sources);
    await PerformanceTrace.measure('integration.outputs.bind', async () => {
      if (sources.version === SIEMJVersion.Second) {
        const cases = parseIntegrationBatchOutput(result.rawOutput || '', rule.getDirectoryPath(),
          snapshots.map(snapshot => snapshot.test.getTestCodeFilePath()), exitCode, this.config.mapPathForExecution?.(runtime) ?? runtime);
        await bindIntegrationOutputs(this.config, Array.from(cases.values(), item => item.files), fresh);
        this.verifiedCases.set(result, cases);
      } else {
        const files = RegExpHelper.getEnrichedCorrTestEventsFileNameNew(result.rawOutput || '');
        await bindIntegrationOutputs(this.config, [...files.values()], fresh);
        this.legacyFiles.set(result, files);
      }
    });
  }

  private applyTestResults(
    rule: RuleBaseItem,
    snapshots: IntegrationTestRunSnapshot[],
    siemjResult: SiemjExecutionResult
  ): void {
    const currentRevision = this.config.getContentRevision();
    // Sequential owner runs need the same case-local logs as cross-owner workers.
    // The owner's combined log otherwise makes one case inherit another case's
    // counts, differences and errors in the shared results UI.
    const caseOutputs = this.verifiedCases.get(siemjResult) ?? parseIntegrationBatchOutput(siemjResult.rawOutput || '', rule.getDirectoryPath(),
      snapshots.map(snapshot => snapshot.test.getTestCodeFilePath()), 0);
    for (const [file, result] of caseOutputs) if (result.output) siemjResult.caseOutputs.set(file, result.output);
    const byTest = new Map(snapshots.map((snapshot) => [snapshot.test, snapshot]));
    const executedTests = rule.getIntegrationTests().filter((test) => {
      const snapshot = byTest.get(test);
      return snapshot && test.matchesRunSnapshot(snapshot, currentRevision);
    });
    if (GetSIEMJVersion(this.config) === SIEMJVersion.Second) {
      const backendError = siemjResult.fileDiagnostics.some(file => file.diagnostics.some(
        diagnostic => diagnostic.severity === vscode.DiagnosticSeverity.Error));
      const errors = [...caseOutputs.values()].filter(item => item.status === 'error');
      siemjResult.testsStatus = snapshots.length > 0 && !backendError &&
        [...caseOutputs.values()].every(item => item.status === 'passed');
      siemjResult.failedTestNumbers = [];
      for (const test of executedTests) {
        const item = caseOutputs.get(canonicalSourcePath(test.getTestCodeFilePath()));
        const status = backendError || !item || item.status === 'error' ? TestStatus.Unknown
          : item.status === 'passed' ? TestStatus.Success : TestStatus.Failed;
        if (status === TestStatus.Failed) siemjResult.failedTestNumbers.push(test.getNumber());
        // Assertion evidence is per case: another case's SDK error (or a backend-wide failure, which
        // already marks every case as error) must not make this mismatch's actual events unusable.
        if (test.applyRunResult(byTest.get(test), status, currentRevision, backendError ? undefined : item?.files,
          status === TestStatus.Failed && item?.status === 'failed')) test.setOutput(item?.output);
      }
      if (errors.length) {
        siemjResult.statusMessage = [...new Set(errors.map(item => item.error))].join('\n');
        const diagnostic = new FileDiagnostics();
        diagnostic.uri = vscode.Uri.file(rule.getFilePath());
        diagnostic.diagnostics = [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1),
          siemjResult.statusMessage, vscode.DiagnosticSeverity.Error)];
        siemjResult.fileDiagnostics.push(diagnostic);
      } else if (siemjResult.testsStatus && executedTests.length === snapshots.length &&
          rule.getIntegrationTests().length === snapshots.length) {
        this.config.getDiagnosticCollection().set(vscode.Uri.file(rule.getRuleFilePath()), []);
      }
      return;
    }
    const testRuleFiles = this.legacyFiles.get(siemjResult) ?? RegExpHelper.getEnrichedCorrTestEventsFileNameNew(
      siemjResult.rawOutput || ''
    );
    const applyStatus = (test: IntegrationTest, status: TestStatus) => {
      const applied = test.applyRunResult(
        byTest.get(test),
        status,
        currentRevision,
        testRuleFiles.get(test.getNumber().toString()),
        status === TestStatus.Failed && siemjResult.failedTestNumbers.includes(test.getNumber()) &&
          !siemjResult.fileDiagnostics.some((file) => file.diagnostics.some((diagnostic) =>
            diagnostic.severity === vscode.DiagnosticSeverity.Error))
      );
      if (applied) test.setOutput(siemjResult.caseOutputs.get(canonicalSourcePath(test.getTestCodeFilePath())));
      return applied;
    };
    // Все тесты прошли, статусы не проверяем, все тесты зеленые.
    if (siemjResult.testsStatus) {
      executedTests.forEach((it) => applyStatus(it, TestStatus.Success));

      // Убираем ошибки по текущему правилу.
      if (
        executedTests.length === snapshots.length &&
        rule.getIntegrationTests().length === snapshots.length
      ) {
        const ruleFileUri = vscode.Uri.file(rule.getRuleFilePath());
        this.config.getDiagnosticCollection().set(ruleFileUri, []);
      }
    } else {
      // Есть ошибки, все неуспешные тесты не прошли.
      executedTests
        .filter((it) => it.getStatus() === TestStatus.Success)
        .forEach((it) => applyStatus(it, TestStatus.Failed));
    }

    // Если были не прошедшие тесты, выводим статус.
    // Непрошедшие тесты могу отсутствовать, если до тестов дело не дошло.
    if (siemjResult.failedTestNumbers.length > 0) {
      for (const failedTestNumber of siemjResult.failedTestNumbers) {
        const failedTest = executedTests.find((test) => test.getNumber() === failedTestNumber);
        if (failedTest) applyStatus(failedTest, TestStatus.Failed);
      }

      executedTests.forEach((it) => {
        if (it.getStatus() == TestStatus.Unknown) {
          applyStatus(it, TestStatus.Success);
        }
      });
    }
  }

  private validateLegacyPipelineExit(result: SiemjExecutionResult, exitCode: number | null, run: CaseRun): void {
    const numbers = new Set(run.snapshots.map(snapshot => snapshot.number));
    const failures = new Set(result.failedTestNumbers);
    const complete = result.testCount === numbers.size && failures.size === result.failedTestNumbers.length &&
      [...failures].every(number => numbers.has(number));
    if (complete && result.testsStatus && BuildArtifactsCache.isSuccessfulBuild(result, exitCode === 0)) return;
    const codes = subprocessExitCodes(result.rawOutput);
    const assertionFailure = complete && failures.size > 0 && (exitCode === 0 || exitCode === 1) &&
      codes.every(code => code === 0 || code === 1) && !result.fileDiagnostics.some(file =>
        file.diagnostics.some(item => item.severity === vscode.DiagnosticSeverity.Error));
    if (assertionFailure) {
      result.statusMessage = undefined;
      return;
    }
    result.testsStatus = false;
    result.failedTestNumbers = [];
    const message = 'SDK did not return a complete integration test verdict (exit code ' + exitCode + ').';
    result.statusMessage = result.statusMessage || message;
    const diagnostic = new FileDiagnostics();
    diagnostic.uri = vscode.Uri.file(run.rule.getFilePath());
    diagnostic.diagnostics = [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), result.statusMessage,
      vscode.DiagnosticSeverity.Error)];
    result.fileDiagnostics.push(diagnostic);
  }

}
