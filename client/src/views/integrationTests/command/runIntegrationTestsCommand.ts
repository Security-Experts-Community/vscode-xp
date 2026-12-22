import { onlyHashWarnings } from '../../../models/tests/integrationHashWarning';
import * as vscode from 'vscode';
import * as fs from 'fs';

import { Command, RuleCommandParams } from '../../../models/command/command';
import { TestHelper } from '../../../helpers/testHelper';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { RunIntegrationTestDialog } from '../../runIntegrationDialog';
import { IntegrationHistoryPreparation, IntegrationTestRunner } from '../../../models/tests/integrationTestRunner';
import { TestStatus } from '../../../models/tests/testStatus';
import { ContentItemStatus } from '../../../models/content/ruleBaseItem';
import { Log } from '../../../extension';
import { ContentTreeProvider } from '../../contentTree/contentTreeProvider';
import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { RegExpHelper } from '../../../helpers/regExpHelper';
import { VsCodeApiHelper } from '../../../helpers/vsCodeApiHelper';
import { SiemjManager } from '../../../models/siemj/siemjManager';
import { IntegrationTest } from '../../../models/tests/integrationTest';
import { captureIntegrationExecutionTrace } from '../../../models/tests/integrationTraceCapture';
import { Configuration } from '../../../models/configuration';
import { SiemjExecutionResult } from '../../../models/siemj/siemJOutputParser';
import { runWithConcurrency } from '../../../helpers/runWithConcurrency';

export function integrationExecutionFailureMessage(
  config: Pick<Configuration, 'getMessage'>, result: SiemjExecutionResult, ruleName: string
): string {
  const message = config.getMessage(result.buildSucceeded === false
    ? 'View.IntegrationTests.Message.PreparationFailed'
    : 'View.IntegrationTests.Message.ExecutionFailed', ruleName);
  const details = [...new Set([
    ...result.fileDiagnostics.flatMap(file => file.diagnostics
      .filter(diagnostic => diagnostic.severity === vscode.DiagnosticSeverity.Error)
      .map(diagnostic => diagnostic.message)),
    result.statusMessage
  ].filter((text): text is string => !!text?.trim()).map(text => text.trim()))]
    .slice(0, 3).map(text => text.length > 600 ? text.slice(0, 600) + '…' : text);
  return [message, ...details].join('\n');
}

export function integrationRunOutcome(tests:readonly Pick<IntegrationTest,'getStatus'|'hasCurrentActualResult'>[],revision:number,runRevision=revision):
  'passed'|'mixed'|'assertion-failed'|'execution-failed'|'source-changed'{
  if(runRevision!==revision)return 'source-changed';
  if(tests.every(test=>test.getStatus()===TestStatus.Success))return 'passed';
  if(tests.some(test=>test.getStatus()===TestStatus.Success))return 'mixed';
  return tests.every(test=>test.hasCurrentActualResult(revision))?'assertion-failed':'execution-failed';
}

export interface IntegrationRunProgress {
  progress: vscode.Progress<{ message?: string; increment?: number }>;
  cancellationToken: vscode.CancellationToken;
}

export class RunIntegrationTestsCommand extends Command {
  constructor(private params: RuleCommandParams) {
    super();
  }

  public async execute(context?: IntegrationRunProgress, history?: IntegrationHistoryPreparation): Promise<boolean> {
    const run = async (progress: IntegrationRunProgress['progress'], cancellationToken: vscode.CancellationToken) => {
        if (cancellationToken.isCancellationRequested) return false;
        const runRevision = this.params.config.getContentRevision();
        // Сбрасываем статус правила
        this.params.rule.setStatus(ContentItemStatus.Default);
        await ContentTreeProvider.refresh(this.params.rule);

        const tests = this.params.rule.getIntegrationTests();
        const traceSnapshots = tests.map(test => test.createRunSnapshot(runRevision));
        const ruleName = this.params.rule.getName();
        const config = this.params.config;
        if (tests.length == 0) {
          DialogHelper.showInfo(
            config.getMessage('View.IntegrationTests.Message.NoTestsFound', ruleName)
          );
          return false;
        }

        // Уточняем информацию для пользователей если в правиле обнаружено использование сабрулей.
        const ruleCode = await this.params.rule.getRuleCode();
        if (TestHelper.isRuleCodeContainsSubrules(ruleCode)) {
          const progressMessage = config.getMessage(
            'View.IntegrationTests.Progress.RunAllTestsWithSubrules',
            ruleName
          );
          Log.info(progressMessage);
          progress.report({ message: progressMessage });
        } else {
          const progressMessage = config.getMessage(
            'View.IntegrationTests.Progress.RunAllTests',
            ruleName
          );
          Log.info(progressMessage);
          progress.report({ message: progressMessage });
        }

        const ritd = new RunIntegrationTestDialog(config, {
          tmpFilesPath: this.params.tmpDirPath,
          cancellationToken: cancellationToken
        });
        const testRunnerOptions = await ritd.getIntegrationTestRunOptionsForSingleRule(
          this.params.rule
        );
        testRunnerOptions.cancellationToken = cancellationToken;

        const contentRoot = this.params.rule.getContentRootPath(config);
        const siemjManager = new SiemjManager(config);
        const configBuilder = siemjManager.getConfigBuilder(contentRoot);

        const testRunner = new IntegrationTestRunner(config, configBuilder);
        const siemjResult = await testRunner.runOnce(this.params.rule, testRunnerOptions, { history });

        // Проверка необходимого набора полей.
        // await this.validateRequiredFields(siemjResult.testCount);

        const executedIntegrationTests = this.params.rule.getIntegrationTests();
        const traceRevision = siemjResult.verifiedContentRevision ?? runRevision;
        // Capture evidence while owned reports exist, on pass as well as mismatch/error.
        // This never makes an execution error eligible for expectation replacement.
        const traces = new Map<IntegrationTest, Awaited<ReturnType<typeof captureIntegrationExecutionTrace>>>();
        const traceRuleCode = traceRevision === runRevision ? ruleCode : await this.params.rule.getRuleCode();
        const snapshotsByTest = new Map(traceSnapshots.map(snapshot => [snapshot.test, snapshot]));
        await runWithConcurrency(executedIntegrationTests, 4, async test => {
          const snapshot = snapshotsByTest.get(test);
          if (!snapshot || !test.matchesRunSnapshot(snapshot, runRevision)) return;
          const currentActual = test.hasCurrentActualResult(traceRevision);
          traces.set(test, await captureIntegrationExecutionTrace(test, {
            ownerName: ruleName,
            ruleCode: traceRuleCode,
            readReport: currentActual,
            status: test.getStatus() === TestStatus.Success ? 'passed' : test.getStatus() === TestStatus.Failed ? 'failed' : 'error',
            output: currentActual ? test.getOutput() :
              (executedIntegrationTests.length === 1 ? siemjResult.rawOutput : undefined),
            error: test.getStatus() === TestStatus.Unknown ? siemjResult.statusMessage ||
              siemjResult.fileDiagnostics.flatMap(file => file.diagnostics.map(diagnostic => diagnostic.message)).slice(0, 8).join('\n') : undefined
          }));
        });
        await testRunner.refreshSingleRunResult(siemjResult);
        const hashWarning = await onlyHashWarnings(config, this.params.rule, siemjResult);
        const resultRevision = siemjResult.verifiedContentRevision ?? runRevision;
        const outcome = integrationRunOutcome(executedIntegrationTests, config.getContentRevision(), resultRevision);
        if (outcome === 'source-changed' || traceSnapshots.some(snapshot =>
            !snapshot.test.matchesRunSnapshot(snapshot, runRevision))) {
          DialogHelper.showWarning(config.getMessage('View.IntegrationTests.Message.SourceChanged',ruleName));
          await ContentTreeProvider.refresh(this.params.rule);
          return false;
        }
        for (const [test, trace] of traces) test.setExecutionTrace(trace, resultRevision);
        config.resetDiagnostics(siemjResult.fileDiagnostics);
        if (outcome==='passed') {
          // Задаем и обновляем статус элемента дерева
          this.params.rule.setStatus(
            ContentItemStatus.Verified,
            config.getMessage('View.ObjectTree.ItemStatus.TestsPassed')
          );

          DialogHelper.showInfo(
            config.getMessage('View.IntegrationTests.Message.TestsPassed', ruleName)
          );
          await ContentTreeProvider.refresh(this.params.rule);
          return true;
        }

        if (hashWarning) {
          const message = config.getMessage('View.IntegrationTests.Message.HashWarning', ruleName);
          this.params.rule.setStatus(ContentItemStatus.VerifiedWithWarnings, message);
          DialogHelper.showWarning(message);
          await ContentTreeProvider.refresh(this.params.rule);
          return true;
        }

        if (outcome==='mixed') {
          this.params.rule.setStatus(
            ContentItemStatus.Unverified,
            config.getMessage('View.ObjectTree.ItemStatus.TestsFailed')
          );

          DialogHelper.showWarning(
            config.getMessage('View.IntegrationTests.Message.NotAllTestsWereSuccessful', ruleName)
          );
          await ContentTreeProvider.refresh(this.params.rule);
          return true;
        }

        if(outcome==='assertion-failed') {
          this.params.rule.setStatus(ContentItemStatus.Unverified,config.getMessage('View.ObjectTree.ItemStatus.TestsFailed'));
          DialogHelper.showWarning(config.getMessage('View.IntegrationTests.Message.ExpectationsDiffer',ruleName));
        } else {
          const message = integrationExecutionFailureMessage(config, siemjResult, ruleName);
          this.params.rule.setStatus(ContentItemStatus.Unverified, message);
          DialogHelper.showError(message);
        }
        await ContentTreeProvider.refresh(this.params.rule);
        return true;
    };
    return context ? run(context.progress, context.cancellationToken) : vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, cancellable: true }, run);
  }

  private async validateRequiredFields(testCount: number): Promise<void> {
    [...Array(testCount).keys()]
      .map((i) => i + 1)
      .forEach(async (testNumber) => {
        const corrFilePath = TestHelper.getEnrichedCorrEventFilePath(
          this.params.config,
          this.params.tmpDirPath,
          this.params.rule.getName(),
          testNumber
        );

        if (!corrFilePath) {
          return;
        }

        if (!fs.existsSync(corrFilePath)) {
          return;
        }

        const corrEvents = await FileSystemHelper.readContentFile(corrFilePath);
        const eventStrings = RegExpHelper.parseJsonsFromMultilineString(corrEvents);
        const ruleFilePath = this.params.rule.getRuleFilePath();

        for (const eventString of eventStrings) {
          const eventObject = JSON.parse(eventString);

          // Проверяем наличие минимального набора полей
          for (const requiredCorrField of this.REQUIRED_CORRELATION_FIELDS) {
            if (eventObject[requiredCorrField]) {
              continue;
            }

            this.params.config.addDiagnosticCollection(
              ruleFilePath,
              // TODO: указывать в какое-то более разумное место.
              VsCodeApiHelper.createDiagnostic(
                0,
                0,
                0,
                0,
                this.params.config.getMessage(
                  `View.IntegrationTests.Message.NotEnoughRequiredFields`,
                  testNumber,
                  requiredCorrField
                )
              )
            );
          }
        }
        //
      });
  }

  private REQUIRED_CORRELATION_FIELDS = [
    'correlation_type',
    'importance',
    'action',
    'status',
    'object'
  ];
}
