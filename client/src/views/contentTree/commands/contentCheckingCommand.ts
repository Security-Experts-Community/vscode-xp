import { onlyHashWarnings } from '../../../models/tests/integrationHashWarning';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

import { DialogHelper } from '../../../helpers/dialogHelper';
import { Correlation } from '../../../models/content/correlation';
import { ContentItemStatus, RuleBaseItem } from '../../../models/content/ruleBaseItem';
import { ContentTreeProvider } from '../contentTreeProvider';
import { Configuration } from '../../../models/configuration';
import { RunIntegrationTestDialog } from '../../runIntegrationDialog';
import { SiemjExecutionResult } from '../../../models/siemj/siemJOutputParser';
import {
  CompilationType,
  IntegrationTestRunner,
  IntegrationTestRunnerOptions
} from '../../../models/tests/integrationTestRunner';
import { ContentTreeBaseItem } from '../../../models/content/contentTreeBaseItem';
import { Enrichment } from '../../../models/content/enrichment';
import { Log } from '../../../extension';
import { Normalization } from '../../../models/content/normalization';
import { TestStatus } from '../../../models/tests/testStatus';
import { BaseUnitTest } from '../../../models/tests/baseUnitTest';
import { OperationCanceledException } from '../../../models/operationCanceledException';
import { StringHelper } from '../../../helpers/stringHelper';
import { ParserHelper } from '../../../helpers/parserHelper';
import { ViewCommand } from '../../../models/command/command';
import { SiemjManager } from '../../../models/siemj/siemjManager';
import type { AbstractSiemjConfBuilder } from '../../../models/siemj/siemjConfigBuilder';
import { TestHelper } from '../../../helpers/testHelper';
import { Aggregation } from '../../../models/content/aggregation';
import { RegExpHelper } from '../../../helpers/regExpHelper';
import { RuntimeQueue } from '../../../models/siemj/runtimeQueue';
import { XpException } from '../../../models/xpException';
import { captureIntegrationTestResult, captureUnitTestResult, completedIntegrationTestResult,
  completedUnitTestResults, createTestResultCompletionCohort, publishObservedTestResults,
  observeUnitTestResult, PublishedTestResult, UnitTestResultObservation } from '../../../models/tests/testResultAdapters';
import { TestResultsStore } from '../../../models/tests/testResultsStore';
import { runWithConcurrency } from '../../../helpers/runWithConcurrency';
import {summarizeLocalizationProblems} from '../../diagnostics/localizationProblemSummary';
import { publishOwnedDiagnostics } from '../../../models/tests/unitTestDiagnostics';

/**
 * Проверяет контент по требованиям. В настоящий момент реализована только проверка интеграционных тестов и локализаций.
 * TODO: учесть обновление дерева контента пользователем во время операции.
 * TODO: после обновления дерева статусы item-ам присваиваться не будут, нужно обновить список обрабатываемых рулей.
 */
export class ContentCheckingCommand extends ViewCommand {
  constructor(
    private readonly config: Configuration,
    private selectedItem: ContentTreeBaseItem
  ) {
    super();
  }

  // Undefined when CommandHelper skipped this invocation entirely.
  public publishedTestPaths?: string[];

  async execute(): Promise<void> {
    this.publishedTestPaths = undefined;
    TestResultsStore.get(this.config).beginRun();
    this.resultEntries = [];
    this.unitObservations = [];
    try {
      return await RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), () => this.executeCore());
    } finally {
      this.resultEntries.push(...(await completedUnitTestResults(this.config, this.unitObservations)).filter(Boolean));
      this.publishedTestPaths = [];
      publishObservedTestResults(this.config, 'folder', this.resultEntries,
        this.selectedItem.getName(), this.publishedTestPaths);
    }
  }

  private async executeCore(): Promise<void> {
    this.integrationTestTmpFilesPath = this.config.getRandTmpSubDirectoryPath();
    const localizationRuns: AbstractSiemjConfBuilder[] = [];
    let activeToken:vscode.CancellationToken;
    let requestedRules:RuleBaseItem[]=[];
    try{return await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true
      },
      async (progress, token) => {
        activeToken=token;
        let totalChildItems: ContentTreeBaseItem[] = [];

        // Либо выбрана директория, либо конкретное правило.
        if (this.selectedItem.isFolder()) {
          totalChildItems = await this.getChildrenRecursively(this.selectedItem, token);
        } else {
          totalChildItems.push(this.selectedItem);
        }

        const rules = totalChildItems.filter((item): item is RuleBaseItem =>
          item instanceof Normalization || item instanceof Correlation ||
          item instanceof Enrichment || item instanceof Aggregation);
        requestedRules=rules;
        if (rules.length === 0) {
          DialogHelper.showInfo(
            this.config.getMessage('View.Dialogs.NoContentToCheck', this.selectedItem.getName())
          );
          return;
        }

        for (const rule of rules) {
          rule.setStatus(ContentItemStatus.Default);
          await ContentTreeProvider.refresh(rule);
        }
        const integrationOwners: RuleBaseItem[] = [];
        for (const rule of rules) {
          if (
            !(
              rule instanceof Correlation ||
              rule instanceof Enrichment ||
              rule instanceof Aggregation
            )
          )
            continue;
          if (token.isCancellationRequested)
            throw new OperationCanceledException(
              this.config.getMessage('OperationWasAbortedByUser')
            );
          if (!(await this.checkDirectoryNameEqualRuleName(rule))) continue;
          await this.checkRuleDescription(rule);
          if (!rule.getIntegrationTests().length) {
            rule.setStatus(
              ContentItemStatus.Unverified,
              this.config.getMessage('View.Dialogs.NoIntegrationTests', rule.getName())
            );
            await ContentTreeProvider.refresh(rule);
            continue;
          }
          integrationOwners.push(rule);
        }

        const savedIntegrations = integrationOwners.flatMap(rule =>
          rule.getIntegrationTests().map(test => ({ rule, test,
            snapshot: undefined as Awaited<ReturnType<typeof captureIntegrationTestResult>> })));
        await runWithConcurrency(savedIntegrations, 8, async item => {
          item.snapshot = await captureIntegrationTestResult(this.config, item.rule, item.test);
        });
        const batchResults = new Map<string, SiemjExecutionResult>();
        let pipelineError: Error;
        try {
          const byRoot = new Map<string, RuleBaseItem[]>();
          for (const owner of integrationOwners) {
            const root = owner.getContentRootPath(this.config);
            const group = byRoot.get(root) ?? [];
            group.push(owner);
            byRoot.set(root, group);
          }
          for (const [index, [root, owners]] of [...byRoot].entries()) {
            const manager = new SiemjManager(this.config, token);
            const runner = new IntegrationTestRunner(this.config, manager.getConfigBuilder(root));
            try {
              await this.buildAllArtifacts(owners, runner, {
                progress,
                cancellationToken: token,
                reportsDirectory: path.join(this.integrationTestTmpFilesPath, String(index))
              });
              for (const [file, result] of await runner.runBatch(owners)) batchResults.set(file, result);
            } finally {
              await runner.dispose();
            }
          }
        } catch (error) {
          const cohort = createTestResultCompletionCohort(this.config, savedIntegrations.map(item => item.snapshot));
          await runWithConcurrency(savedIntegrations.filter(item => item.snapshot), 8, async ({ rule, test, snapshot }) => {
            const result = batchResults.get(rule.getFilePath());
            const entry = await completedIntegrationTestResult(this.config, test, snapshot, result, result ? undefined : error, cohort);
            if (entry) this.resultEntries.push(entry);
          });
          if(token.isCancellationRequested||error instanceof OperationCanceledException||error instanceof vscode.CancellationError)throw error;
          pipelineError=error;
          for (const rule of integrationOwners.filter(owner => !batchResults.has(owner.getFilePath()))) {
            rule.setStatus(ContentItemStatus.Unverified, error.message);
            await ContentTreeProvider.refresh(rule);
          }
        }
        if(!pipelineError){
          const cohort = createTestResultCompletionCohort(this.config, savedIntegrations.map(item => item.snapshot));
          await runWithConcurrency(savedIntegrations.filter(item => item.snapshot), 8, async ({ rule, test, snapshot }) => {
            const entry = await completedIntegrationTestResult(this.config, test, snapshot,
              batchResults.get(rule.getFilePath()), undefined, cohort);
            if (entry) this.resultEntries.push(entry);
          });
        }
        if (token.isCancellationRequested)
          throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));

        // Native NF tests do not depend on the correlation graph or localization packs.
        // Retain completed results even when an independent phase is invalid.
        for(const rule of rules.filter(rule=>rule instanceof Normalization)){
          await this.checkNormalization(rule,{progress,cancellationToken:token});
          await ContentTreeProvider.refresh(rule);
        }
        // Build the selected localization scope once after the shared pipeline;
        // owner examples below only run the frontend against these compiled packs.
        const localizationErrors:Error[]=[];
        let localizationBuildError:Error;
        let sharedLocalizations = new Map<string, string>();
        const normalizations=rules.filter(rule=>rule instanceof Normalization);
        if (normalizations.length||integrationOwners.some((rule) => rule instanceof Correlation))try{
          sharedLocalizations = await this.buildSharedLocalizations(token, localizationRuns, this.selectedItem.getDirectoryPath());
        }catch(error){
          if(token.isCancellationRequested||error instanceof OperationCanceledException||error instanceof vscode.CancellationError)throw error;
          localizationBuildError=error;
        }
        // NF validation still compiles localization syntax, but only after its tests.
        // A shared error is attributed per owner rather than discarding successful tests.
        if(localizationBuildError)for(const rule of normalizations)try{
          await this.buildSharedLocalizations(token, localizationRuns, rule.getDirectoryPath());
        }catch(error){
          if(token.isCancellationRequested||error instanceof OperationCanceledException||error instanceof vscode.CancellationError)throw error;
          rule.setStatus(ContentItemStatus.Unverified,this.config.getMessage('View.Dialogs.FolderLocalizationFailed',error.message));
          localizationErrors.push(new XpException(`${rule.getName()}: ${error.message}`));await ContentTreeProvider.refresh(rule);
        }
        if(pipelineError)throw new XpException([pipelineError.message,...localizationErrors.map(error=>error.message)].join('\n'));

        for (const rule of rules) {
          if (rule instanceof Normalization) continue;

          const batchResult = batchResults.get(rule.getFilePath());
          if (rule instanceof Correlation && integrationOwners.includes(rule)) {
            if (!batchResult)
              throw new XpException(this.config.getMessage('View.Dialogs.SdkRuleResultMissing', rule.getName()));
            // A bad locale in another selected owner must not hide this owner's result.
            let ownerLocalizationError:Error;
            const root = rule.getContentRootPath(this.config);
            let localizationsDirectory = sharedLocalizations.get(root);
            if(localizationBuildError)try{
              localizationsDirectory = (await this.buildSharedLocalizations(token, localizationRuns, rule.getDirectoryPath())).get(root);
            }
            catch(error){
              if(token.isCancellationRequested||error instanceof OperationCanceledException||error instanceof vscode.CancellationError)throw error;
              ownerLocalizationError=error;
            }
            if(ownerLocalizationError){
              rule.setLocalizationExamples([]);
              rule.setStatus(ContentItemStatus.Unverified,this.config.getMessage('View.Dialogs.FolderLocalizationFailed',ownerLocalizationError.message));
              localizationErrors.push(new XpException(`${rule.getName()}: ${ownerLocalizationError.message}`));
            }else try{await this.checkCorrelation(
              rule,
              {
                progress: progress,
                cancellationToken: token,
                prechecked: true,
                localizationsDirectory
              },
              batchResult
            );}catch(error){
              if(token.isCancellationRequested||error instanceof OperationCanceledException||error instanceof vscode.CancellationError)throw error;
              rule.setLocalizationExamples([]);rule.setStatus(ContentItemStatus.Unverified,error.message);localizationErrors.push(error);
            }
          }

          if (rule instanceof Enrichment && integrationOwners.includes(rule)) {
            if (!batchResult)
              throw new XpException(this.config.getMessage('View.Dialogs.SdkRuleResultMissing', rule.getName()));
            await this.checkEnrichment(
              rule,
              {
                progress: progress,
                cancellationToken: token,
                prechecked: true
              },
              batchResult
            );
          }

          if (rule instanceof Aggregation && integrationOwners.includes(rule)) {
            if (!batchResult)
              throw new XpException(this.config.getMessage('View.Dialogs.SdkRuleResultMissing', rule.getName()));
            await this.checkAggregation(
              rule,
              {
                progress: progress,
                cancellationToken: token,
                prechecked: true
              },
              batchResult
            );
          }

          await ContentTreeProvider.refresh(rule);
        }
        if(localizationErrors.length)throw new XpException(this.config.getMessage('View.Dialogs.FolderLocalizationFailed',
          [...new Set(localizationErrors.map(error=>error.message))].join('\n')));
      }
    );}catch(error){
      if(activeToken?.isCancellationRequested||error instanceof OperationCanceledException||error instanceof vscode.CancellationError)
        for(const rule of requestedRules){rule.setStatus(ContentItemStatus.Unverified,this.config.getMessage('OperationWasAbortedByUser'));await ContentTreeProvider.refresh(rule);}
      throw error;
    } finally {
      await Promise.all(localizationRuns.map(builder => builder.dispose()));
      await fs.promises.rm(this.integrationTestTmpFilesPath, { recursive: true, force: true });
    }
  }

  private async buildSharedLocalizations(token: vscode.CancellationToken,
    runs: AbstractSiemjConfBuilder[], source: string): Promise<Map<string, string>> {
    const directories = new Map<string, string>();
    const localizesRoot = (root: string) => {
      const inside = (parent: string, child: string) => {
        const relative = path.relative(parent, child);
        return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
      };
      return inside(root, source) || inside(source, root);
    };
    for (const root of this.config.getContentRoots().filter(localizesRoot)) {
      if (token.isCancellationRequested) {
        throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
      }
      const manager = new SiemjManager(this.config, token);
      const builder = manager.getConfigBuilder(root);
      runs.push(builder);
      builder.addLocalizationsBuilding({ rulesSrcPath: source, force: true });
      const execution = await manager.executeSiemjConfig(builder);
      const result = execution.parsed;
      publishOwnedDiagnostics(this.config.getDiagnosticCollection(), 'localization:' + source + ':' + root, result.fileDiagnostics);
      if (execution.exitCode || result.statusMessage || result.fileDiagnostics.some(file =>
        file.diagnostics.some(item => item.severity === vscode.DiagnosticSeverity.Error))) {
        throw new XpException(result.statusMessage || this.config.getMessage('Error.LocalizationBuilding'));
      }
      directories.set(root, builder.outputFolder);
    }
    return directories;
  }

  private async buildAllArtifacts(
    rules: RuleBaseItem[],
    testRunner: IntegrationTestRunner,
    options: { progress: vscode.Progress<{ message?: string; increment?: number }>; cancellationToken: vscode.CancellationToken; reportsDirectory: string }
  ): Promise<void> {
    const unionOptions = new IntegrationTestRunnerOptions();
    unionOptions.tmpFilesPath = options.reportsDirectory;
    unionOptions.cancellationToken = options.cancellationToken;
    unionOptions.onProgress = (message) => options.progress.report({ message });

    // Собираем обобщенные настройки для компиляции графа корреляции.
    let correlationBuildingConfigured = false;
    let enrichmentBuildingConfigured = false;
    let aggregationBuildingConfigured = false;
    const ritd = new RunIntegrationTestDialog(this.config, {
      cancellationToken: options.cancellationToken
    });
    for (const rule of rules) {
      if (options.cancellationToken.isCancellationRequested) {
        throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
      }

      const statusMessage = this.config.getMessage(
        'View.ObjectTree.Progress.ContentChecking.GetDependencies',
        rule.getName()
      );
      Log.info(statusMessage);
      options.progress.report({ message: statusMessage });

      if (rule instanceof Correlation) {
        const ruleRunOptions = await ritd.getIntegrationTestRunOptionsForSingleRule(rule);
        unionOptions.union(ruleRunOptions);

        correlationBuildingConfigured = true;
      }

      if (rule instanceof Enrichment) {
        const ruleRunOptions = await ritd.getIntegrationTestRunOptionsForSingleRule(rule);
        unionOptions.union(ruleRunOptions);

        enrichmentBuildingConfigured = true;
      }

      if (rule instanceof Aggregation) {
        const ruleRunOptions = await ritd.getIntegrationTestRunOptionsForSingleRule(rule);
        unionOptions.union(ruleRunOptions);

        aggregationBuildingConfigured = true;
      }
    }

    if (
      correlationBuildingConfigured ||
      enrichmentBuildingConfigured ||
      aggregationBuildingConfigured
    ) {
      const statusMessage = this.config.getMessage(
        'View.ObjectTree.Progress.ContentChecking.BuildAllArtifacts'
      );
      Log.info(statusMessage);
      options.progress.report({ message: statusMessage });

      const compiled = await testRunner.compileArtifacts(unionOptions);
      if (compiled.buildSucceeded !== true) {
        throw new XpException(
          compiled.statusMessage || this.config.getMessage('Error.CommonBuilding')
        );
      }
    }

  }

  private async enrichmentBuildingConfigurationForAllEnrichment(
    rule: Enrichment
  ): Promise<IntegrationTestRunnerOptions> {
    const testRunnerOptions = new IntegrationTestRunnerOptions();
    const result = await this.askTheUser();

    testRunnerOptions.currPackagePath = rule.getPackagePath(this.config);

    switch (result) {
      case this.config.getMessage(
        'View.ObjectTree.Message.ContentChecking.ChoosingCorrelationCompilation.CurrentPackage'
      ): {
        testRunnerOptions.correlationCompilation = CompilationType.CurrentPackage;
        break;
      }

      case this.config.getMessage(
        'View.ObjectTree.Message.ContentChecking.ChoosingCorrelationCompilation.AllPackages'
      ): {
        testRunnerOptions.correlationCompilation = CompilationType.AllPackages;
        break;
      }

      case this.config.getMessage(
        'View.ObjectTree.Message.ContentChecking.ChoosingCorrelationCompilation.DontCompile'
      ): {
        testRunnerOptions.correlationCompilation = CompilationType.DontCompile;
        break;
      }
    }

    return testRunnerOptions;
  }

  private async askTheUser(): Promise<string> {
    const result = await DialogHelper.showInfo(
      this.config.getMessage(
        'View.ObjectTree.Message.ContentChecking.ChoosingCorrelationCompilation'
      ),
      this.config.getMessage(
        'View.ObjectTree.Message.ContentChecking.ChoosingCorrelationCompilation.CurrentPackage'
      ),
      this.config.getMessage(
        'View.ObjectTree.Message.ContentChecking.ChoosingCorrelationCompilation.DontCompile'
      ),
      this.config.getMessage(
        'View.ObjectTree.Message.ContentChecking.ChoosingCorrelationCompilation.AllPackages'
      )
    );

    if (!result) {
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    }

    return result;
  }

  private async checkNormalization(
    rule: RuleBaseItem,
    options: { progress: any; cancellationToken: vscode.CancellationToken }
  ) {
    const statusMessage = this.config.getMessage(
      'View.ObjectTree.Progress.ContentChecking.NormalizationChecking',
      rule.getName()
    );
    Log.info(statusMessage);
    options.progress.report({ message: statusMessage });

    if (options.cancellationToken.isCancellationRequested) {
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    }

    const tests = rule.getUnitTests();
    if(!tests.length){
      rule.setStatus(ContentItemStatus.Unverified,this.config.getMessage('View.Dialogs.NoUnitTests',rule.getName()));
      return;
    }

    // Сбрасываем результаты предыдущих тестов.
    tests.forEach((t) => t.setStatus(TestStatus.Unknown));
    const testHandler = async (unitTest: BaseUnitTest) => {
      const rule = unitTest.getRule();
      const testRunner = rule.getUnitTestRunner(this.config);
      const snapshot = await captureUnitTestResult(this.config, unitTest);
      let runError: unknown;
      const token = options.cancellationToken;
      const cancellation = () => new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
      try {
        if (token.isCancellationRequested) throw cancellation();
        const completed = await testRunner.run(unitTest, { cancellationToken: token });
        if (token.isCancellationRequested) throw cancellation();
        return completed;
      } catch (error) {
        if (token.isCancellationRequested || error instanceof OperationCanceledException || error instanceof vscode.CancellationError) {
          unitTest.setStatus(TestStatus.Unknown);
          runError = error instanceof OperationCanceledException ? error : cancellation();
        } else runError = error;
        throw runError;
      } finally {
        this.unitObservations.push(observeUnitTestResult(unitTest, snapshot, runError));
      }
    };

    // Запускаем все тесты
    let runError: string | undefined;
    for (let test of tests) {
      if (options.cancellationToken.isCancellationRequested)
        throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
      try {
        test = await testHandler(test);
      } catch (error) {
        if (
          options.cancellationToken.isCancellationRequested ||
          error instanceof OperationCanceledException
        )
          throw error;
        test.setStatus(TestStatus.Failed);
        // An SDK/backend failure is not an assertion failure: keep its reason in the tree tooltip.
        runError ??= error instanceof Error ? error.message : String(error);
        Log.error(error);
      }
    }

    // Проверяем результаты тестов и меняем статус в UI.
    if (tests.every((t) => t.getStatus() === TestStatus.Success)) {
      const message = this.config.getMessage('View.ObjectTree.ItemStatus.TestsPassed');
      Log.debug(message);
      rule.setStatus(ContentItemStatus.Verified, message);
    } else {
      const failed = this.config.getMessage('View.ObjectTree.ItemStatus.TestsFailed');
      const message = runError ? `${failed}: ${runError}` : failed;
      Log.debug(message);
      rule.setStatus(ContentItemStatus.Unverified, message);
    }
  }

  private async checkCorrelation(
    rule: RuleBaseItem,
    options: {
      progress: any;
      cancellationToken: vscode.CancellationToken;
      prechecked?: boolean;
      localizationsDirectory?: string;
    },
    batchResult: SiemjExecutionResult
  ) {
    Log.progress(
      options.progress,
      this.config.getMessage(
        'View.ObjectTree.Progress.ContentChecking.CorrelationChecking',
        rule.getName()
      )
    );

    if (!options.prechecked && !(await this.checkDirectoryNameEqualRuleName(rule))) {
      return;
    }

    if (!options.prechecked) await this.checkRuleDescription(rule);

    if (options.cancellationToken.isCancellationRequested) {
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    }

    const siemjResult = batchResult;
    if (await onlyHashWarnings(this.config, rule, siemjResult)) {
      rule.setStatus(ContentItemStatus.VerifiedWithWarnings,
        this.config.getMessage('View.IntegrationTests.Message.HashWarning', rule.getName()));
    } else if (siemjResult.testsStatus) {
      const message = this.config.getMessage('View.ObjectTree.ItemStatus.TestsPassed');
      Log.info(message);
      rule.setStatus(ContentItemStatus.Verified, message);
    } else {
      const message = this.config.getMessage('View.ObjectTree.ItemStatus.TestsFailed');
      Log.info(message);
      rule.setStatus(ContentItemStatus.Unverified, message);
    }

    Log.progress(options.progress, this.config.getMessage('View.Dialogs.CheckingLocalization', rule.getName()));

    // TODO: убрал конкатенацию, так как получается слишком длинный путь для enrichment-cli
    // const ruleTmpFilesRuleName = path.join(this.integrationTestTmpFilesPath, rule.getName());
    // if(!fs.existsSync(ruleTmpFilesRuleName)) {
    // 	throw new XpException("Не найдены результаты выполнения интеграционных тестов");
    // }
    // const locExamples = await siemjManager.buildLocalizationExamplesFromIntegrationTestResult(rule, ruleTmpFilesRuleName);

    const siemjManager = new SiemjManager(this.config, options.cancellationToken);
    const testRuleFiles = RegExpHelper.getEnrichedCorrTestEventsFileNameNew(
      siemjResult.rawOutput || ''
    );
    for (const test of rule.getIntegrationTests()) {
      if (test.getResultFiles()) testRuleFiles.set(String(test.getNumber()), test.getResultFiles());
    }
    const locExamples = await siemjManager.buildLocalizationExamplesFromIntegrationTestResult(
      rule,
      this.integrationTestTmpFilesPath,
      testRuleFiles,
      { localizationsDirectory: options.localizationsDirectory, checkLocalizationBranches: true }
    );
    rule.setLocalizationExamples(locExamples);
    if (locExamples.length === 0) {
      rule.setStatus(ContentItemStatus.Unverified, this.config.getMessage('View.Dialogs.LocalizationsMissing'));
      return;
    }

    const problems=summarizeLocalizationProblems(locExamples.flatMap(example=>example.inspection?.diagnostics??[]),
      locExamples.flatMap(example=>example.inspection?.issues??[]),vscode.env.language);
    const fallback=locExamples.some(example=>example.inspection
      ? example.inspection.diagnostics.some(diagnostic=>diagnostic.status==='fallback')
      : TestHelper.isDefaultLocalization(example.ruText)||TestHelper.isDefaultLocalization(example.enText));
    const invalid=locExamples.some(example=>example.emptyFields?.length||!example.ruText?.trim()||!example.enText?.trim())||
      problems.some(problem=>problem.severity==='error');
    if (fallback||invalid) {
      const details=problems.map(problem=>`${problem.language?.toUpperCase()||''}: ${problem.message}`);
      for(const example of locExamples.filter(example=>!example.inspection)){
        for(const [language,text] of [['RU',example.ruText],['EN',example.enText]]){
          if(TestHelper.isDefaultLocalization(text))details.push(`${language}: ${this.config.getMessage('View.Dialogs.DefaultLocalization')}`);
          if(!text?.trim())details.push(`${language}: ${this.config.getMessage('View.Dialogs.LocalizationEmptyRenderedError')}`);
        }
        if(example.emptyFields?.length)details.push(this.config.getMessage('View.Dialogs.LocalizationEmptyFieldsError',example.emptyFields.join(', ')));
      }
      rule.setStatus(
        ContentItemStatus.Unverified,
        this.config.getMessage('View.Dialogs.LocalizationFailedStatus',[...new Set(details)].join('\n')||
          this.config.getMessage('View.Dialogs.LocalizationEmptyRenderedError'))
      );
    } else if (siemjResult.testsStatus) {
      const uncovered=TestHelper.getNotTriggeredLocalizations(rule.getLocalizations(),locExamples);
      if(uncovered.length)rule.setStatus(ContentItemStatus.VerifiedWithWarnings,
        this.config.getMessage('View.Dialogs.LocalizationUntriggeredWarning',uncovered.map(loc=>loc.getLocalizationId()).join(', ')));
      else rule.setStatus(
        ContentItemStatus.Verified,
        this.config.getMessage('View.Dialogs.TestsAndLocalizationsPassed')
      );
    }

  }
  private async checkAggregation(
    rule: RuleBaseItem,
    options: { progress: any; cancellationToken: vscode.CancellationToken; prechecked?: boolean },
    batchResult: SiemjExecutionResult
  ) {
    Log.progress(
      options.progress,
      this.config.getMessage(
        'View.ObjectTree.Progress.ContentChecking.AggregationChecking',
        rule.getName()
      )
    );

    if (!options.prechecked && !(await this.checkDirectoryNameEqualRuleName(rule))) {
      return;
    }

    if (!options.prechecked) await this.checkRuleDescription(rule);

    if (options.cancellationToken.isCancellationRequested)
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    const siemjResult = batchResult;
    if (await onlyHashWarnings(this.config, rule, siemjResult)) {
      rule.setStatus(ContentItemStatus.VerifiedWithWarnings,
        this.config.getMessage('View.IntegrationTests.Message.HashWarning', rule.getName()));
    } else if (siemjResult.testsStatus) {
      const message = this.config.getMessage('View.ObjectTree.ItemStatus.TestsPassed');
      Log.info(message);
      rule.setStatus(ContentItemStatus.Verified, message);
    } else {
      const message = this.config.getMessage('View.ObjectTree.ItemStatus.TestsFailed');
      Log.info(message);
      rule.setStatus(ContentItemStatus.Unverified, message);
    }
  }

  private async checkEnrichment(
    rule: RuleBaseItem,
    options: { progress: any; cancellationToken: vscode.CancellationToken; prechecked?: boolean },
    batchResult: SiemjExecutionResult
  ) {
    Log.progress(
      options.progress,
      this.config.getMessage(
        'View.ObjectTree.Progress.ContentChecking.EnrichmentChecking',
        rule.getName()
      )
    );

    if (!options.prechecked && !(await this.checkDirectoryNameEqualRuleName(rule))) {
      return;
    }

    if (!options.prechecked) await this.checkRuleDescription(rule);

    if (options.cancellationToken.isCancellationRequested) {
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    }

    const siemjResult = batchResult;
    if (await onlyHashWarnings(this.config, rule, siemjResult)) {
      rule.setStatus(ContentItemStatus.VerifiedWithWarnings,
        this.config.getMessage('View.IntegrationTests.Message.HashWarning', rule.getName()));
    } else if (siemjResult.testsStatus) {
      const message = this.config.getMessage('View.ObjectTree.ItemStatus.TestsPassed');
      Log.info(message);
      rule.setStatus(ContentItemStatus.Verified, message);
    } else {
      const message = this.config.getMessage('View.ObjectTree.ItemStatus.TestsFailed');
      Log.info(message);
      rule.setStatus(ContentItemStatus.Unverified, message);
    }
  }

  private async getChildrenRecursively(
    parentItem: ContentTreeBaseItem,
    cancellationToken: vscode.CancellationToken
  ): Promise<ContentTreeBaseItem[]> {
    if (cancellationToken.isCancellationRequested) {
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    }

    if (!parentItem.isFolder()) return [];
    const items: ContentTreeBaseItem[] = [];
    for (const entry of await fs.promises.readdir(parentItem.getDirectoryPath(), {
      withFileTypes: true
    })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === '_meta') continue;
      items.push(
        await ContentTreeProvider.createContentElement(
          path.join(parentItem.getDirectoryPath(), entry.name),
          this.config.getKbFullPath()
        )
      );
    }
    const totalItems: ContentTreeBaseItem[] = [];

    totalItems.push(...items);
    for (const item of items) {
      const childItems = await this.getChildrenRecursively(item, cancellationToken);
      totalItems.push(...childItems);
    }
    return totalItems;
  }

  private async checkDirectoryNameEqualRuleName(rule: RuleBaseItem): Promise<boolean> {
    const parentPath = rule.getDirectoryPath();
    const directoryName = path.basename(parentPath);
    const ruleNameFromCode = ParserHelper.parseRuleName(await rule.getRuleCode());
    if (!ruleNameFromCode) {
      return true;
    }

    const result = StringHelper.crossPlatformPathCompare(
      directoryName,
      ruleNameFromCode,
      this.config.getOsType()
    );

    if (!result) {
      const message = this.config.getMessage('View.Dialogs.DirectoryNameMismatch', ruleNameFromCode, directoryName);
      Log.info(message);
      rule.setStatus(ContentItemStatus.Unverified, message);
      return false;
    }

    return true;
  }

  private async checkRuleDescription(rule: RuleBaseItem): Promise<void> {
    if (!rule.getRuDescription() && !rule.getEnDescription()) {
      DialogHelper.showWarning(
        this.config.getMessage('View.Dialogs.DescriptionsMissing', rule.getName())
      );
    }
  }

  private integrationTestTmpFilesPath: string;
  private resultEntries: PublishedTestResult[] = [];
  private unitObservations: UnitTestResultObservation[] = [];
}
