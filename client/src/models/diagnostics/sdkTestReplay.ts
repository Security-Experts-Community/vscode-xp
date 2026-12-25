import { readIntegrationOutput } from '../tests/integrationOutputIdentity';
import type { NormalizationFqdnEvidence } from '../tests/normalizationEventPolicy';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { Configuration } from '../configuration';
import { Normalization } from '../content/normalization';
import { Correlation } from '../content/correlation';
import { Enrichment } from '../content/enrichment';
import { Aggregation } from '../content/aggregation';
import { RuleBaseItem } from '../content/ruleBaseItem';
import { BaseUnitTest } from '../tests/baseUnitTest';
import { CorrelationUnitTest } from '../tests/correlationUnitTest';
import { NormalizationUnitTest } from '../tests/normalizationUnitTest';
import { IntegrationTest } from '../tests/integrationTest';
import { NormalizationUnitTestsRunner } from '../tests/normalizationUnitTestRunner';
import { NormalizationUnitTestsRunnerViaEvtTests } from '../tests/normalizationUnitTestsRunnerViaEvtTests';
import { CorrelationUnitTestsRunner } from '../tests/correlationUnitTestsRunner';
import { GetSIEMJVersion, SIEMJVersion, SiemjManager } from '../siemj/siemjManager';
import {
  IntegrationTestRunner,
  IntegrationTestRunnerOptions,
  CompilationType
} from '../tests/integrationTestRunner';
import { RunIntegrationTestDialog } from '../../views/runIntegrationDialog';
import { TestStatus } from '../tests/testStatus';
import { analyzableSdkEvents, parseSdkTestResult, SdkTestExecution } from '../tests/sdkTestResult';
import { ToolRunner, ToolRunOptions } from '../../tools/toolRunner';
import { extractJsonObjects } from '../../helpers/siemj2EventsParser';
import { TestScenario } from '../../helpers/testScenario';
import { RuntimeQueue } from '../siemj/runtimeQueue';
import { IndexedTestCase } from './repositoryIndex';
import { declaredRuleName } from '../../helpers/affectedTestsIndex';
import { MetaInfo } from '../metaInfo/metaInfo';
import { applyCorrelationTestResult } from '../tests/applyCorrelationTestResult';
import { CorrelationUnitTestOutputParser } from '../tests/correlationUnitTestOutputParser';
import { SiemjExecutionResult } from '../siemj/siemJOutputParser';
import { canonicalSourcePath } from '../siemj/integrationBuildPlan';
import { createOutputRuntime } from '../runtime/configurationRuntime';
import type { IntegrationExecutionTrace } from '../tests/integrationExecutionTrace';
import { captureIntegrationExecutionTrace } from '../tests/integrationTraceCapture';
import { withSdkAssertionScenario } from '../tests/sdkAssertionScenario';

export type ReplayStatus = 'passed' | 'failed' | 'error' | 'cancelled';
export interface ReplayCaseResult {
  rulePath: string;
  testPath: string;
  kind: IndexedTestCase['kind'];
  status: ReplayStatus;
  actualEvents: Record<string, unknown>[];
  appendixFqdn?: NormalizationFqdnEvidence;
  /** Original event JSON, including numbers outside the exact JS Number range. */
  actualEventJson?: string[];
  inputHash: string;
  expected?: string;
  scenario?: string;
  output?: string;
  error?: string;
  /** Bounded execution evidence from this case's SDK report, not a new assertion result. */
  executionTrace?: IntegrationExecutionTrace;
}
export interface ReplayOptions {
  /** Do not expand selected integration cases into every test of their owners. */
  exactTestSelection?: boolean;
  /** A staged .sc with unchanged assertions, outside the source repository. */
  scenarioPathOverride?: string;
  /** JSON expectation text, not a replacement of the file on disk. */
  normalizationExpectationOverride?: string;
  useAppendix?: boolean;
}
export interface ReplayManyOptions extends ReplayOptions {
  onProgress?: (completed: number, total: number, result: ReplayCaseResult) => void;
}
export interface IntegrationPreparationOptions {
  wholeRepositoryIntegration?: boolean;
  exactTestSelection?: boolean;
  onProgress?: (message: string) => void;
}
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
function recordActualEvents(result: ReplayCaseResult, events: string[]): void {
  const parsed = analyzableSdkEvents(events);
  Object.assign(result, parsed);
  if (parsed.error && result.status !== 'cancelled') result.status = 'error';
}

interface PreparedIntegrationOwner {
  test: IndexedTestCase;
  rule?: RuleBaseItem;
  cases: IndexedTestCase[];
  observed: Map<string, string>;
}

interface PreparedIntegrationRun {
  revision: number;
  wholeRepositoryIntegration?: boolean;
  exactTestSelection?: boolean;
  owners: Map<string, PreparedIntegrationOwner>;
  remaining: Set<string>;
  runner?: IntegrationTestRunner;
  executions?: Map<string, SiemjExecutionResult>;
  dispose?: () => Promise<void>;
  failure?: { status: 'error' | 'cancelled'; message: string; output?: string };
}

/** SDK replay never saves a rule, test, expectation or profile into the source tree. */
export class SdkTestReplay {
  private integrationPreparation?: Promise<PreparedIntegrationRun>;

  constructor(private readonly config: Configuration) {}

  public async run(
    test: IndexedTestCase,
    options: ReplayOptions = {},
    token?: vscode.CancellationToken
  ): Promise<ReplayCaseResult> {
    return RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), async () => {
      // A standalone integration can replace the prepared graph scope.
      if (test.kind === 'integration') await this.disposeIntegration();
      return this.runCore(test, options, token);
    });
  }

  public async runMany(
    tests: IndexedTestCase[],
    options: ReplayManyOptions = {},
    token?: vscode.CancellationToken
  ): Promise<ReplayCaseResult[]> {
    return RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), async () => {
      try {
        await this.prepareIntegration(tests, token, { exactTestSelection: options.exactTestSelection });
        return await this.runManyCore(tests, options, token);
      } catch (error) {
        await this.disposeIntegration();
        throw error;
      }
    });
  }

  /** One graph union and SDK batch for exactly the integration owners in this scan. */
  public async prepareIntegration(
    tests: IndexedTestCase[],
    token?: vscode.CancellationToken,
    preparation?: IntegrationPreparationOptions
  ): Promise<void> {
    const integrations = tests.filter((test) => test.kind === 'integration');
    if (!integrations.length || token?.isCancellationRequested) return;
    const existing = await this.integrationPreparation;
    if (
      existing &&
      existing.revision === this.config.getContentRevision() &&
      (preparation?.wholeRepositoryIntegration === undefined ||
        existing.wholeRepositoryIntegration === preparation.wholeRepositoryIntegration) &&
      (preparation?.exactTestSelection === undefined ||
        existing.exactTestSelection === preparation.exactTestSelection) &&
      integrations.every((test) => existing.remaining.has(test.rulePath) &&
        (!existing.exactTestSelection || existing.owners.get(test.rulePath)?.cases.some(candidate =>
          canonicalSourcePath(candidate.testPath) === canonicalSourcePath(test.testPath))))
    )
      return;
    await existing?.dispose?.();
    this.integrationPreparation = RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), () =>
      this.prepareIntegrationCore(integrations, token, preparation)
    );
    await this.integrationPreparation;
  }

  public async disposeIntegration(): Promise<void> {
    const prepared = await this.integrationPreparation;
    this.integrationPreparation = undefined;
    await prepared?.dispose?.();
  }

  private async prepareIntegrationCore(
    tests: IndexedTestCase[],
    token?: vscode.CancellationToken,
    preparation?: IntegrationPreparationOptions
  ): Promise<PreparedIntegrationRun> {
    const prepared: PreparedIntegrationRun = {
      revision: this.config.getContentRevision(),
      wholeRepositoryIntegration: preparation?.wholeRepositoryIntegration ?? false,
      exactTestSelection: preparation?.exactTestSelection ?? false,
      owners: new Map(),
      remaining: new Set(tests.map((test) => test.rulePath))
    };
    for (const test of tests) {
      const owner = prepared.owners.get(test.rulePath);
      if (owner) owner.cases.push(test);
      else prepared.owners.set(test.rulePath, { test, cases: [test], observed: new Map() });
    }
    try {
      if (prepared.exactTestSelection && GetSIEMJVersion(this.config) !== SIEMJVersion.Second)
        throw new Error('Exact integration test selection requires SDK 2; no unselected tests were run');
      const scoped = await this.scopedConfiguration(token);
      prepared.dispose = scoped.dispose;
      const dialog = new RunIntegrationTestDialog(scoped.config, { cancellationToken: token });
      const options = new IntegrationTestRunnerOptions();
      options.cancellationToken = token;
      options.onProgress = preparation?.onProgress;
      if (prepared.wholeRepositoryIntegration)
        options.correlationCompilation = CompilationType.AllPackages;
      for (const owner of prepared.owners.values()) {
        if (token?.isCancellationRequested) throw new Error('SDK replay cancelled.');
        owner.rule = await this.readIntegrationOwner(owner.test, owner.observed,
          prepared.exactTestSelection ? owner.cases : undefined);
        owner.cases = this.integrationCases(owner.test, owner.rule);
        if (!prepared.wholeRepositoryIntegration)
          options.union(await dialog.getIntegrationTestRunOptionsForSingleRule(owner.rule));
      }
      const rule = prepared.owners.values().next().value.rule as RuleBaseItem;
      prepared.runner = new IntegrationTestRunner(
        scoped.config,
        new SiemjManager(scoped.config, token).getConfigBuilder(
          rule.getContentRootPath(scoped.config)
        )
      );
      prepared.dispose = async () => {
        try { await prepared.runner.dispose(); }
        finally { await scoped.dispose(); }
      };
      const execution = await prepared.runner.compileArtifacts(options);
      if (execution.buildSucceeded !== true) {
        prepared.failure = {
          status: token?.isCancellationRequested ? 'cancelled' : 'error',
          message: execution.statusMessage || 'SDK integration graph preparation failed.',
          output: execution.rawOutput
        };
      }
      for (const owner of prepared.owners.values())
        await this.verifyIntegrationInputs(owner.observed);
      if (prepared.revision !== this.config.getContentRevision())
        throw new Error('Content changed during SDK integration preparation.');
    } catch (error) {
      prepared.failure = {
        status: token?.isCancellationRequested ? 'cancelled' : 'error',
        message: error.message
      };
    }
    return prepared;
  }

  private async runManyCore(
    tests: IndexedTestCase[],
    options: ReplayManyOptions,
    token?: vscode.CancellationToken
  ): Promise<ReplayCaseResult[]> {
    const results: ReplayCaseResult[] = [];
    const integrationGroups = new Map<string, Map<number, ReplayCaseResult>>();
    for (const test of tests) {
      if (token?.isCancellationRequested) break;
      let result: ReplayCaseResult;
      if (test.kind === 'integration') {
        if (!integrationGroups.has(test.rulePath)) {
          integrationGroups.set(test.rulePath, await this.runPreparedIntegrationGroup(test, token));
        }
        result =
          integrationGroups.get(test.rulePath).get(test.number) ||
          this.empty(test, 'error', 'SDK did not return this pipeline test.');
      } else result = await this.run(test, options, token);
      results.push(result);
      options.onProgress?.(results.length, tests.length, result);
    }
    if (token?.isCancellationRequested) {
      await this.disposeIntegration();
    }
    return results;
  }

  private empty(test: IndexedTestCase, status: ReplayStatus, error?: string): ReplayCaseResult {
    return {
      rulePath: test.rulePath,
      testPath: test.testPath,
      kind: test.kind,
      status,
      actualEvents: [],
      inputHash: '',
      error
    };
  }

  private async parseRule(rulePath: string): Promise<RuleBaseItem> {
    const sourcePath = path.resolve(rulePath);
    const directory = path.dirname(sourcePath);
    const file = path.basename(sourcePath);
    const directoryName = path.basename(directory);
    const parent = path.dirname(directory);
    const code = await fs.promises.readFile(sourcePath, 'utf8');
    let rule: RuleBaseItem;
    switch (path.extname(sourcePath).toLowerCase()) {
      case '.xp':
        rule = Normalization.create(directoryName, parent, file);
        break;
      case '.co':
        rule = new Correlation(directoryName, parent);
        rule.setFileName(file);
        break;
      case '.en':
        rule = Enrichment.create(directoryName, parent, file);
        break;
      case '.agr':
        rule = Aggregation.create(directoryName, parent, file);
        break;
      default:
        throw new Error('This content type does not own executable test cases.');
    }
    // Do not call editor parseFromDirectory factories: they autosave source text,
    // renumber tests, and derive paths from a legacy rule-name regex. Diagnostic
    // models are in-memory, anchored to the indexed physical source instead.
    rule.setName(declaredRuleName(code) || directoryName);
    rule.getDirectoryPath = () => directory;
    rule.getFilePath = () => sourcePath;
    rule.getRuleFilePath = () => sourcePath;
    await rule.setRuleCode(code, false);
    try {
      rule.setMetaInfo(await MetaInfo.fromFile(directory));
    } catch {
      // Malformed metadata is separately reported by structural/localization
      // diagnostics and must not hide an independently compilable SDK test.
      rule.setMetaInfo(new MetaInfo());
    }
    return rule;
  }

  /** Add per-run cancellation/cwd without changing the global Configuration singleton. */
  private async scopedConfiguration(
    token?: vscode.CancellationToken,
    capture?: (execution: SdkTestExecution) => void
  ): Promise<{ config: Configuration; dispose: () => Promise<void> }> {
    const lease = await createOutputRuntime(this.config, 'sdk-config', {prefix: 'replay-', nativeReserve: 64}), cwd = lease.directory;
    try {
    if (process.platform === 'win32' && cwd.length >= 240)
      throw new Error('SDK replay working directory is too long for Windows. Choose a shorter XP Output Directory Path.');
    const active = new Set<Promise<unknown>>();
    let disposal: Promise<void>;
    const runner = this.config.getToolRunner();
    const wrapped = new Proxy(runner, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== 'function') return value;
        if (['runTool', 'runKbt', 'runSiemj', 'runNormalizer'].includes(String(property))) {
          return async (...args: unknown[]) => {
            if (disposal) throw new Error('SDK replay working directory has been disposed.');
            const optionIndex = property === 'runTool' ? 2 : 1;
            const options = (args[optionIndex] || {}) as ToolRunOptions;
            args[optionIndex] = {
              ...options,
              cwd: options.cwd || cwd,
              env: {TEMP: cwd, TMP: cwd, TMPDIR: cwd, ...options.env},
              cancellationToken: options.cancellationToken || token
            };
            const pending = Promise.resolve().then(() => value.apply(target, args));
            active.add(pending);
            try {
              const execution = await pending;
              capture?.(execution);
              return execution;
            } finally { active.delete(pending); }
          };
        }
        return value.bind(target);
      }
    }) as ToolRunner;
    const config = new Proxy(this.config, {
      get(target, property, receiver) {
        if (property === 'getToolRunner') return () => wrapped;
        if (property === 'updateLSPSchemaTaxonomyPath') return async () => {};
        const value = Reflect.get(target, property, receiver);
        // Derived worker/stage facades must resolve paths against their own output root.
        return typeof value === 'function' ? value.bind(receiver) : value;
      }
    });
    return { config, dispose: () => disposal ??= (async () => {
      await Promise.allSettled([...active]);
      await lease.release(true);
    })() };
    } catch (error) { await lease.release(true); throw error; }
  }

  /** evt-tests has separate parsers and option sets for each rule type. */
  private async runTransformationUnit(rule: RuleBaseItem, unit: BaseUnitTest, config: Configuration): Promise<void> {
    const aggregation = /\.agr$/i.test(rule.getFilePath());
    const mode = aggregation ? 'aggregate' : /\.en$/i.test(rule.getFilePath()) ? 'enrich' : 'correlate';
    const invoke = async (directory: string) => {
      await fs.promises.mkdir(directory, { recursive: true });
      return withSdkAssertionScenario(unit.getTestExpectationPath(), directory, (scenario) => {
        const args = ['run', mode, rule.getFilePath(), '-c', scenario, '-t', config.getTaxonomyFullPath()];
        if (!aggregation) {
          args.push('--schema', path.join(directory, config.getSchemaFileName()),
            '-f', path.join(directory, config.getCorrelationDefaultsFileName()),
            '-r', config.getRulesDirFiltersByContentRoot(rule.getContentRootPath(config)));
        }
        return config.getToolRunner().runTool(config.getEvtTestsFullPath(), args, {
          encoding: 'utf-8', outputChannel: config.getOutputChannel(), cwd: directory,
          env: { PTSIEM_SDK_ROOT: config.getSiemSdkDirectoryPath() }
        });
      });
    };
    const manager = new SiemjManager(config);
    const execution = aggregation
      ? await invoke(config.getTmpDirectoryPath(path.basename(rule.getContentRootPath(config))))
      : await manager.withTablesSchema(rule, invoke);
    await applyCorrelationTestResult(unit, execution, new CorrelationUnitTestOutputParser(), config);
  }

  private async runCore(
    test: IndexedTestCase,
    options: ReplayOptions,
    token?: vscode.CancellationToken
  ): Promise<ReplayCaseResult> {
    if (token?.isCancellationRequested) return this.empty(test, 'cancelled');
    if (test.kind === 'integration') {
      return (
        (await this.runIntegrationGroup(test, token, options.exactTestSelection)).get(test.number) ||
        this.empty(test, 'error', 'Pipeline test not returned.')
      );
    }
    const result = this.empty(test, 'error');
    let execution: SdkTestExecution;
    const observed = new Map<string, string>();
    const read = async (file: string): Promise<string> => {
      const source = await fs.promises.readFile(file, 'utf8');
      observed.set(file, source);
      return source;
    };
    const scoped = await this.scopedConfiguration(token, (value) => {
      // An optional NF provenance probe must not replace the primary SDK output.
      if (test.kind !== 'normalization' || !execution) execution = value;
    });
    try {
      await read(test.rulePath);
      const rule = await this.parseRule(test.rulePath);
      // UI rule models renumber parsed tests. Replay must retain the indexed filename,
      // especially test_10.sc, nonconsecutive cases, and staged scenario overrides.
      let unit: BaseUnitTest;
      if (test.kind === 'correlation-unit') {
        unit = new CorrelationUnitTest(test.number);
        unit.setRule(rule);
      } else unit = NormalizationUnitTest.create(test.number, rule as Normalization);
      if (!unit) throw new Error('The selected test could not be parsed from its owner rule.');
      if (test.kind === 'normalization') {
        const raw = await read(test.rawPath);
        result.inputHash = hash(raw);
        result.expected =
          options.normalizationExpectationOverride ?? (await read(test.expectationPath));
        unit.setTestExpectation(result.expected);
        unit.setTestInputData(raw);
      } else {
        const scenarioPath = options.scenarioPathOverride || test.testPath;
        result.scenario = await read(scenarioPath);
        const scenario = new TestScenario(result.scenario);
        result.inputHash = hash(scenario.getInput());
        result.expected = scenario.getExpectation();
        unit.setTestExpectation(result.expected);
        unit.setTestInputData(scenario.getInput());
        // SDK consumes this explicit staged file; the original source test is never saved.
        unit.getTestExpectationPath = () => scenarioPath;
      }
      const second = GetSIEMJVersion(scoped.config) === SIEMJVersion.Second;
      if (test.kind !== 'normalization' && second) {
        await this.runTransformationUnit(rule, unit, scoped.config);
      } else if (test.kind !== 'normalization' && /\.(en|agr)$/i.test(rule.getFilePath())) {
        throw new Error(
          'Diagnostic enrichment/aggregation unit replay requires evt-tests (SIEMJ 2); the legacy SDK mode is not supported by this diagnostic backend.'
        );
      } else {
        const runner =
          test.kind === 'normalization'
            ? second
              ? new NormalizationUnitTestsRunnerViaEvtTests(
                  scoped.config,
                  rule.getUnitTestOutputParser()
                )
              : new NormalizationUnitTestsRunner(scoped.config, rule.getUnitTestOutputParser())
            : new CorrelationUnitTestsRunner(scoped.config, rule.getUnitTestOutputParser());
        await runner.run(unit, { useAppendix: options.useAppendix, cancellationToken: token });
        if (unit.appendixFqdn !== undefined) result.appendixFqdn = unit.appendixFqdn;
      }
      for (const [file, source] of observed) {
        if ((await fs.promises.readFile(file, 'utf8')) !== source)
          throw new Error(`Source or input changed during SDK replay: ${file}`);
      }
      const parsed =
        execution &&
        parseSdkTestResult(
          execution,
          test.kind === 'normalization' ? 'normalization' : 'correlation',
          true
        );
      result.output = execution?.output || unit.getOutput();
      result.status =
        token?.isCancellationRequested || parsed?.kind === 'cancelled'
          ? 'cancelled'
          : unit.getStatus() === TestStatus.Success
            ? 'passed'
            : unit.getStatus() === TestStatus.Failed
              ? 'failed'
              : 'error';
      if (parsed?.kind === 'backend-error' || parsed?.kind === 'parse-error') {
        result.status = 'error';
        result.error = parsed.message;
      }
      recordActualEvents(result, parsed ? parsed.events : extractJsonObjects(unit.getActualData() || ''));
    } catch (error) {
      result.status =
        token?.isCancellationRequested || execution?.isInterrupted ? 'cancelled' : 'error';
      result.error = error.message;
      result.output = execution?.output;
      if (execution) {
        const parsed = parseSdkTestResult(
          execution,
          test.kind === 'normalization' ? 'normalization' : 'correlation',
          true
        );
        recordActualEvents(result, parsed.events);
      }
    } finally {
      await scoped.dispose();
    }
    return result;
  }

  private async runIntegrationGroup(
    test: IndexedTestCase,
    token?: vscode.CancellationToken,
    exactTestSelection = false
  ): Promise<Map<number, ReplayCaseResult>> {
    const results = new Map<number, ReplayCaseResult>();
    let cases: IndexedTestCase[] = [test];
    const scoped = await this.scopedConfiguration(token);
    try {
      const observed = new Map<string, string>();
      const rule = await this.readIntegrationOwner(test, observed, exactTestSelection ? [test] : undefined);
      cases = this.integrationCases(test, rule);
      const options = await new RunIntegrationTestDialog(scoped.config, {
        cancellationToken: token
      }).getIntegrationTestRunOptionsForSingleRule(rule);
      const runner = new IntegrationTestRunner(
        scoped.config,
        new SiemjManager(scoped.config, token).getConfigBuilder(
          rule.getContentRootPath(scoped.config)
        )
      );
      const execution = await runner.runOnce(rule, options, { exactTestSelection });
      await this.verifyIntegrationInputs(observed);
      const revision = this.config.getContentRevision();
      const result = await this.integrationResults(test, rule, execution, observed.get(test.rulePath));
      await this.verifyIntegrationInputs(observed);
      if (revision !== this.config.getContentRevision() || token?.isCancellationRequested)
        throw new Error('Content changed or replay cancelled while collecting integration evidence.');
      return result;
    } catch (error) {
      for (const current of cases)
        results.set(
          current.number,
          this.empty(current, token?.isCancellationRequested ? 'cancelled' : 'error', error.message)
        );
    } finally {
      await scoped.dispose();
    }
    return results;
  }

  private async readIntegrationOwner(
    test: IndexedTestCase,
    observed: Map<string, string>,
    selectedTests?: readonly IndexedTestCase[]
  ): Promise<RuleBaseItem> {
    observed.set(test.rulePath, await fs.promises.readFile(test.rulePath, 'utf8'));
    const rule = await this.parseRule(test.rulePath);
    const parsedIntegrations = selectedTests
      ? await this.readSelectedIntegrations(test.rulePath, selectedTests)
      : await IntegrationTest.parseFromRuleDirectoryAsync(path.dirname(test.rulePath));
    rule.getIntegrationTests().splice(0, rule.getIntegrationTests().length, ...parsedIntegrations);
    for (const integration of parsedIntegrations) {
      observed.set(integration.getRawEventsFilePath(), integration.getRawEvents());
      observed.set(integration.getTestCodeFilePath(), integration.getTestCode());
    }
    return rule;
  }

  private async readSelectedIntegrations(rulePath: string, tests: readonly IndexedTestCase[]): Promise<IntegrationTest[]> {
    const directory = path.dirname(rulePath), numbers = new Set<number>();
    const selected: IntegrationTest[] = [];
    for (const test of tests) {
      const testPath = path.join(directory, 'tests', `test_conds_${test.number}.tc`);
      const rawPath = path.join(directory, 'tests', `raw_events_${test.number}.json`);
      if (test.kind !== 'integration' || !Number.isSafeInteger(test.number) || test.number < 1 ||
          numbers.has(test.number) || canonicalSourcePath(test.rulePath) !== canonicalSourcePath(rulePath) ||
          canonicalSourcePath(test.testPath) !== canonicalSourcePath(testPath) ||
          test.rawPath && canonicalSourcePath(test.rawPath) !== canonicalSourcePath(rawPath))
        throw new Error('Selected integration case does not belong to this owner.');
      numbers.add(test.number);
      const integration = IntegrationTest.create(test.number, directory);
      integration.setTestCode(await fs.promises.readFile(testPath, 'utf8'));
      integration.setRawEvents(await fs.promises.readFile(rawPath, 'utf8'));
      selected.push(integration);
    }
    return selected.sort((left, right) => left.getNumber() - right.getNumber());
  }

  private integrationCases(test: IndexedTestCase, rule: RuleBaseItem): IndexedTestCase[] {
    return rule.getIntegrationTests().map((integration) => ({
      ...test,
      testPath: integration.getTestCodeFilePath(),
      expectationPath: integration.getTestCodeFilePath(),
      rawPath: integration.getRawEventsFilePath(),
      number: integration.getNumber()
    }));
  }

  private async verifyIntegrationInputs(observed: Map<string, string>): Promise<void> {
    for (const [file, source] of observed) {
      if ((await fs.promises.readFile(file, 'utf8')) !== source)
        throw new Error(`Source or input changed during SDK replay: ${file}`);
    }
  }

  private async runPreparedIntegrationGroup(
    test: IndexedTestCase,
    token?: vscode.CancellationToken
  ): Promise<Map<number, ReplayCaseResult>> {
    const prepared = await this.integrationPreparation;
    const owner = prepared?.owners.get(test.rulePath);
    if (!owner) return this.runIntegrationGroup(test, token, prepared?.exactTestSelection);
    try {
      if (token?.isCancellationRequested) throw new Error('SDK replay cancelled.');
      if (prepared.revision !== this.config.getContentRevision())
        throw new Error('Content changed after SDK integration preparation.');
      if (!prepared.failure) {
        if (!prepared.executions) {
          for (const current of prepared.owners.values())
            await this.verifyIntegrationInputs(current.observed);
          prepared.executions = await prepared.runner.runBatch(
            [...prepared.owners.values()].map((current) => current.rule),
            { exactTestSelection: prepared.exactTestSelection }
          );
          for (const current of prepared.owners.values())
            await this.verifyIntegrationInputs(current.observed);
        }
        await this.verifyIntegrationInputs(owner.observed);
        if (token?.isCancellationRequested) throw new Error('SDK replay cancelled.');
        if (prepared.revision !== this.config.getContentRevision())
          throw new Error('Content changed during SDK integration replay.');
        const execution = prepared.executions.get(owner.rule.getFilePath());
        if (!execution) throw new Error('SDK batch did not return this integration owner.');
        const results = await this.integrationResults(test, owner.rule, execution, owner.observed.get(test.rulePath));
        await this.verifyIntegrationInputs(owner.observed);
        if (prepared.revision !== this.config.getContentRevision() || token?.isCancellationRequested)
          throw new Error('Content changed or replay cancelled while collecting integration evidence.');
        return results;
      }
    } catch (error) {
      prepared.failure = {
        status: token?.isCancellationRequested ? 'cancelled' : 'error',
        message: error.message
      };
      await prepared.dispose?.();
      prepared.dispose = undefined;
    } finally {
      prepared.remaining.delete(test.rulePath);
      if (!prepared.remaining.size) {
        await prepared.dispose?.();
        prepared.dispose = undefined;
      }
    }
    return new Map(
      owner.cases.map((current) => [
        current.number,
        {
          ...this.empty(current, prepared.failure.status, prepared.failure.message),
          output: prepared.failure.output
        }
      ])
    );
  }

  private async integrationResults(
    test: IndexedTestCase,
    rule: RuleBaseItem,
    execution: SiemjExecutionResult,
    ruleCode?: string
  ): Promise<Map<number, ReplayCaseResult>> {
    const results = new Map<number, ReplayCaseResult>();
    for (const integration of rule.getIntegrationTests()) {
      const current: IndexedTestCase = {
        ...test,
        testPath: integration.getTestCodeFilePath(),
        expectationPath: integration.getTestCodeFilePath(),
        rawPath: integration.getRawEventsFilePath(),
        number: integration.getNumber()
      };
      const result = this.empty(
        current,
        integration.getStatus() === TestStatus.Success
          ? 'passed'
          : integration.getStatus() === TestStatus.Failed
            ? 'failed'
            : 'error'
      );
      result.inputHash = hash(integration.getRawEvents());
      result.expected = integration.getTestCode();
      result.scenario = integration.getTestCode();
      result.output = execution.caseOutputs.get(canonicalSourcePath(integration.getTestCodeFilePath()))
        ?? execution.rawOutput;
      const file = integration.getResultFiles()?.actualEventsFilePath;
      if (file) {
        try {
          const events = await readIntegrationOutput(integration.getResultFiles(), file, this.config);
          recordActualEvents(result, extractJsonObjects(events));
        } catch (error) {
          result.status = 'error';
          result.error = error instanceof Error ? error.message : String(error);
        }
      }
      if (
        execution.fileDiagnostics.some((item) =>
          item.diagnostics.some(
            (diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error
          )
        )
      ) {
        result.status = 'error';
        result.error = execution.statusMessage || 'SDK build diagnostics returned.';
      }
      result.executionTrace = await captureIntegrationExecutionTrace(integration, {
        ownerName: rule.getName(), ruleCode, status: result.status,
        output: execution.caseOutputs.get(canonicalSourcePath(integration.getTestCodeFilePath())) ??
          (rule.getIntegrationTests().length === 1 ? result.output : undefined),
        error: result.error, actualEvents: result.actualEvents
      });
      results.set(current.number, result);
    }
    return results;
  }
}
