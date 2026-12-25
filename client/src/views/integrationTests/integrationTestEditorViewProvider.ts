import { readIntegrationOutput } from '../../models/tests/integrationOutputIdentity';
import { executionHandle, ExecutionPathView, integrationExecutionReason, matchesExecutionHandle } from './executionPathView';
import type { IntegrationExecutionTrace } from '../../models/tests/integrationExecutionTrace';
import { ContentFileAdmission } from '../../helpers/contentFileAdmission';
import * as fs from 'fs';
import * as vscode from 'vscode';
import * as path from 'path';

import { DialogHelper } from '../../helpers/dialogHelper';
import { MustacheFormatter } from '../mustacheFormatter';
import { EVENT_MIME_TYPES, EventMimeType, EVENT_PRIORITY_FIELDS, TestHelper } from '../../helpers/testHelper';
import { IntegrationTest } from '../../models/tests/integrationTest';
import { Correlation } from '../../models/content/correlation';
import { Enrichment } from '../../models/content/enrichment';
import { RuleBaseItem } from '../../models/content/ruleBaseItem';
import { Configuration } from '../../models/configuration';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { TestStatus } from '../../models/tests/testStatus';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { XpException } from '../../models/xpException';
import { Enveloper } from '../../models/enveloper';
import { ExtensionState } from '../../models/applicationState';
import { Log } from '../../extension';
import { ShowTestResultsDiffCommand } from './command/showTestResultsDiffCommand';
import { IntegrationRunProgress, RunIntegrationTestsCommand } from './command/runIntegrationTestsCommand';
import { NormalizeRawEventsCommand } from './command/normalizeRawEventsCommand';
import { GetExpectedEventCommand } from './command/getExpectEventCommand';
import { StringHelper } from '../../helpers/stringHelper';
import { SaveAllCommand } from './command/saveAllCommand';
import { Aggregation } from '../../models/content/aggregation';
import { ShowActualEventCommand } from './command/showActualEventCommand';
import { GetSIEMJVersion, SIEMJVersion } from '../../models/siemj/siemjManager';
import { parseSiemj2EventsBeforeCorrelation } from '../../helpers/siemj2EventsParser';
import { transpileModule } from 'typescript';
import { match } from 'assert';
import { EditorDocumentSession } from '../editorDocumentSession';
import { EditorPanelRegistry } from '../editorPanelRegistry';
import { reloadRuleEditorModel } from '../reloadRuleEditorModel';
import { ContentTreeProvider } from '../contentTree/contentTreeProvider';
import { createIntegrationTestCode } from '../../helpers/integrationTestTemplates';
import { serializeJsonForInlineScript } from '../../helpers/inlineScriptJson';
import { TestTablesService } from '../testTables/testTablesService';
import { getTestTablesTranslations } from '../testTables/testTablesTranslations';
import { PerformanceTrace } from '../../helpers/performanceTrace';
import { captureIntegrationTestResult, completedIntegrationTestResult, createTestResultCompletionCohort, integrationHistorySnapshot,
  publishObservedTestResults, SavedTestResultSnapshot } from '../../models/tests/testResultAdapters';
import { TestResultsStore } from '../../models/tests/testResultsStore';
import { testRepositoryRoot } from '../../models/tests/testResultsRunner';
import { restoreIntegrationEditorResults } from '../../models/tests/integrationEditorResults';
import { isAggregateWarning } from '../../models/tests/aggregateHash';
import { summarizeTestResult } from '../../models/tests/testResultPresentation';
import { extractJsonObjects, parseSiemj2Events } from '../../helpers/siemj2EventsParser';
import { TestScenario } from '../../helpers/testScenario';
import { testResultsTexts } from '../testResults/testResultsTexts';
import { fingerprintIntegrationRawInput } from '../../models/tests/integrationInputDiskSnapshot';
import { ownedRuntime, createOutputRuntime } from '../../models/runtime/configurationRuntime';
import { OwnedRuntimeLease } from '../../models/runtime/ownedRuntime';
import { ensureSdkTestTempDirectory } from '../../models/siemj/siemjConfigBuilder';
import {withContentActionTarget} from '../contentTree/contentActions';
import { analyzableSdkEvents } from '../../models/tests/sdkTestResult';
import { prettyTestResultCode } from '../../models/tests/testResultPresentation';
import { ResultDifferencesClipboard } from './resultDifferencesClipboard';
import { publishContentFileSet } from '../../helpers/contentFileSetTransaction';
import { toggleRuleCode, showSourceFileButtons, sourceFileHint } from '../../helpers/ruleCodeToggle';
import { showWebviewLoading } from '../webviewLoading';

/** Both the bundled table editor and the legacy template's CSS/scripts are local resources. */
export const integrationEditorResourceRoots=(extension:vscode.Uri):vscode.Uri[]=>[
  vscode.Uri.joinPath(extension,'client','out'),vscode.Uri.joinPath(extension,'client','templates')
];

function parseTestNumber(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

export class IntegrationTestEditorViewProvider {
  public static readonly viewId = 'IntegrationTestEditorView';
  public static readonly onTestSelectionChangeCommand =
    'IntegrationTestEditorView.onTestSelectionChange';

  private view?: vscode.WebviewPanel;
  private rule: RuleBaseItem;
  private readonly editors = new EditorPanelRegistry();
  private session?: EditorDocumentSession;
  private activeCommands = 0;
  private readonly testTables: TestTablesService;
  private resultLease?: OwnedRuntimeLease;
  private readonly executionPath = new ExecutionPathView();
  private readonly invalidExecutionTraces = new WeakSet<IntegrationExecutionTrace>();
  private resultClipboard = new ResultDifferencesClipboard();

  public constructor(
    private readonly config: Configuration,
    private readonly templatePath: string
  ) { this.testTables = new TestTablesService(config); }

  public static init(config: Configuration): void {
    // Форма создания визуализации интеграционных тестов.
    const templatePath = path.join(
      config.getExtensionPath(),
      path.join('client', 'templates', 'IntegrationTestEditor.html')
    );

    const provider = new IntegrationTestEditorViewProvider(config, templatePath);
    config.getContext().subscriptions.push(provider.editors);

    // Открытие формы тестов.
    config.getContext().subscriptions.push(
      vscode.commands.registerCommand(
        IntegrationTestEditorViewProvider.showEditorCommand,
        withContentActionTarget(IntegrationTestEditorViewProvider.showEditorCommand,async (rule: Correlation | Enrichment) => {
          // Обновляем интеграционные тесты для того, чтобы можно было увидеть актуальные тесты при их модификации на ЖД.
          if (!rule) {
            DialogHelper.showError(config.getMessage('View.IntegrationTests.Message.RuleNotLoaded'));
            return;
          }

          // TODO: обновление интеграционных тестов с диска сбрасывает их статус. Можно использовать watcher для этого.
          return provider.showEditor(rule);
        })
      )
    );

    config.getContext().subscriptions.push(
      vscode.commands.registerCommand(
        IntegrationTestEditorViewProvider.onTestSelectionChangeCommand,
        async (test: IntegrationTest) => {
          const rule = await ContentTreeProvider.createContentElement(test.getRuleDirectoryPath());
          return vscode.commands.executeCommand(IntegrationTestEditorViewProvider.showEditorCommand, rule);
        }
      )
    );
  }

  public static readonly showEditorCommand = 'IntegrationTestEditorView.showEditor';
  public async showEditor(rule: Correlation | Enrichment | Aggregation): Promise<void> {
    if (!(rule instanceof Correlation || rule instanceof Enrichment || rule instanceof Aggregation)) return;
    return this.editors.show(rule.getFilePath(), async () => {
      const editor = new IntegrationTestEditorViewProvider(this.config, this.templatePath);
      await reloadRuleEditorModel(rule);
      await editor.openEditor(rule);
      return editor.view;
    });
  }

  private async openEditor(rule: Correlation | Enrichment | Aggregation): Promise<void> {
    Log.debug(`The integration test editor is open to the ${rule.getName()}`);

    if (this.view) {
      Log.debug(
        `The previously opened integration test editor for the rule ${this.rule.getName()} was automatically closed`
      );

      this.rule = null;
      this.view.dispose();
    }

    if (
      !(rule instanceof Correlation || rule instanceof Enrichment || rule instanceof Aggregation)
    ) {
      DialogHelper.showWarning(
        `The Integration test editor does not support rules other than correlations, enrichments, and aggregations`
      );
      return;
    }

    this.rule = rule;
    this.resultLease = await createOutputRuntime(this.config, 'integration-results', {prefix: 'it-', nativeReserve: 64});
    // TEST_PIPELINE clears temp before writing reports. Keep our ownership marker
    // and writer lock in the parent so SDK cleanup cannot remove deletion authority.
    this.testsTmpFilesPath = path.join(this.resultLease.directory, 't');
    try { await fs.promises.mkdir(this.testsTmpFilesPath); }
    catch (error) { await this.releaseResults(); throw error; }

    // Создать и показать панель.
    const viewTitle = this.config.getMessage('View.IntegrationTests.Title', this.rule.getName());
    this.view = vscode.window.createWebviewPanel(
      IntegrationTestEditorViewProvider.viewId,
      viewTitle,
      vscode.ViewColumn.One,
      {
        retainContextWhenHidden: true,
        enableFindWidget: true,
        enableScripts: true,
        localResourceRoots: integrationEditorResourceRoots(this.config.getExtensionUri())
      }
    );
    showWebviewLoading(this.view);

    // Очистка временных файлов после закрытия вьюшки.
    this.view.onDidDispose(async (e: void) => {
      this.view = undefined;
      this.executionPath.dispose();
      this.resultClipboard.clear();
      this.session?.dispose();
      this.testTables.dispose();
      if (!this.activeCommands) await this.releaseResults();
    }, this);

    this.activeCommands++;
    try {
      this.session = await EditorDocumentSession.create(rule.getDirectoryPath(), async () => {
        await reloadRuleEditorModel(rule);rule.reloadIntegrationTests();await this.updateView();
      }, message => this.view?.webview.postMessage(message) ?? Promise.resolve(false), {
        ignoreSourceChanges: true,
        onSourceChanged: () => {
          for (const test of rule.getIntegrationTests()) test.setStatus(TestStatus.Unknown);
          this.executionPath.invalidate();
          void Promise.resolve(this.view?.webview.postMessage({ command: 'IntegrationTests.clearExecutionPaths' }))
            .catch(() => undefined);
        }
      });
      if (!this.view) {
        this.session.dispose();
        return;
      }
      // Take the session's disk baseline before loading its model. A change
      // between the two must conflict with that baseline, never validate a stale form.
      rule.reloadIntegrationTests();
      this.view.webview.onDidReceiveMessage(this.receiveMessageFromWebView, this);
      const view = this.view, directory = this.testsTmpFilesPath;
      await restoreIntegrationEditorResults(this.config, rule, this.resultLease, () => {
        if (this.view !== view || this.rule !== rule) return false;
        try { return this.admittedTestReports(rule) === directory; } catch { return false; }
      }).catch(error=>Log.debug(`Saved integration results unavailable: ${error.message}`));
    } catch (error) {
      this.view?.dispose();
      throw error;
    } finally {
      this.activeCommands--;
      if (!this.view) await this.releaseResults();
    }
    await this.updateView();
  }

  /**
   * Удаляет директорию в с временными файлами интеграционных тестов, который нужны для выявления ошибок в тестах.
   */
  private async updateView(focusTestNumber?: number): Promise<void> {
    const panel = this.view, rule = this.rule;
    if (!panel) return;
    this.executionPath.invalidate();

    const reservedTestNumbers = rule.occupiedIntegrationNumbers();
    const cases = rule.getIntegrationTests();
    const initial = cases[0]?.getNumber() ?? rule.createIntegrationTest().getNumber();
    const resultFocusTestNumber = cases.some(test => test.getNumber() === focusTestNumber)
      ? focusTestNumber : initial;
    Log.debug(
      `The integration test webview has been uploaded/updated. Current Test #${resultFocusTestNumber ?? '1'}`
    );

    const resourcesUri = this.config.getExtensionUri();
    const extensionBaseUri = panel.webview.asWebviewUri(resourcesUri);
    const resultClipboard = new ResultDifferencesClipboard();

    const plain = {
      MimeTypes: EVENT_MIME_TYPES,
      IntegrationTests: [],
      Language: vscode.env.language.startsWith('ru') ? 'ru' : 'en',
      ExtensionBaseUri: extensionBaseUri,
      RuleName: this.rule.getName(),
      ActiveTestNumber: resultFocusTestNumber,
      TestTablesBootstrap: serializeJsonForInlineScript({
        translations: getTestTablesTranslations(this.config),
        reservedTestNumbers,
        canWhitelist: this.rule instanceof Correlation,
        defaultTestCode: createIntegrationTestCode(this.rule instanceof Enrichment ? 'enrichment'
          : this.rule instanceof Aggregation ? 'aggregation' : 'correlation', this.rule.getName()),
        testCaption: this.config.getMessage('View.IntegrationTests.Test')
      }),

      // Локализация вьюшки
      Locale: {
        Title: this.config.getMessage('View.IntegrationTests.Title', this.rule.getName()),
        RawUpdateFailed: this.config.getMessage('View.IntegrationTests.Message.RawUpdateFailed'),
        TestUpdateFailed: this.config.getMessage('View.IntegrationTests.Message.TestUpdateFailed'),
        TableListState: this.config.getMessage('View.IntegrationTests.TableListState'),
        ResultsDiff: this.config.getMessage('View.IntegrationTests.ResultsDiff'),
        MissingField: testResultsTexts(vscode.env.language).missingField,
        ResultsDiffRaw:this.config.getMessage('View.IntegrationTests.ResultsDiffRaw'),
        CopyDifferences:this.config.getMessage('View.IntegrationTests.CopyDifferences'),
        CopyDifferencesHint:this.config.getMessage('View.IntegrationTests.CopyDifferencesHint'),
        ShowAllChanges:this.config.getMessage('View.IntegrationTests.ShowAllChanges'),
        Field:this.config.getMessage('View.IntegrationTests.Field'),
        ExpectedValue:this.config.getMessage('View.IntegrationTests.ExpectedValue'),
        ActualValue:this.config.getMessage('View.IntegrationTests.ActualValue'),
        FinalEventState: this.config.getMessage('View.IntegrationTests.FinalEventState'),
        Test: this.config.getMessage('View.IntegrationTests.Test'),
        SaveAll: this.config.getMessage('View.IntegrationTests.SaveAll'),
        Unsaved: this.config.getMessage('View.EditorSync.Unsaved'),
        SourceFileHint: sourceFileHint(),
        OpenRuleCode: this.config.getMessage('View.Tests.OpenRuleCode'),
        RuleCode: this.config.getMessage('View.Tests.RuleCode'),
        RunAllTests: this.config.getMessage('View.IntegrationTests.RunAllTests'),
        StartingRun: this.config.getMessage('View.IntegrationTests.StartingRun'),
        Results: this.config.getMessage('View.Tests.OpenResults'),
        RawEvents: this.config.getMessage('View.IntegrationTests.RawEvents'),
        WordWrap: this.config.getMessage('View.IntegrationTests.WordWrap'),
        WrapRawEvents: this.config.getMessage('View.IntegrationTests.WrapRawEventsInAnEnvelope'),
        Normalize: this.config.getMessage('View.IntegrationTests.Normalize'),
        NormalizeAndEnrich: this.config.getMessage('View.IntegrationTests.NormalizeAndEnrich'),
        NormalizedEvents: this.config.getMessage('View.IntegrationTests.NormalizedEvents'),
        TestCondition: this.config.getMessage('View.IntegrationTests.ConditionForPassingTheTest'),
        ShowActualEvent: this.config.getMessage('View.IntegrationTests.ShowActualEvent'),
        ShowActualShort: this.config.getMessage('View.IntegrationTests.ShowActualShort'),
        GetExpectedEvent: this.config.getMessage('View.IntegrationTests.GetExpectedEvent'),
        CompareResults: this.config.getMessage('View.IntegrationTests.CompareYourResults'),
        CompareShort: this.config.getMessage('View.IntegrationTests.CompareShort'),
        UpdateExpectedShort: this.config.getMessage('View.UnitTests.UpdateExpected'),
        ReplaceAndSave: this.config.getMessage('View.IntegrationTests.ReplaceAndSave'),
        ReplaceAll: this.config.getMessage('View.IntegrationTests.ReplaceAll'),
        ReplaceAllHint: this.config.getMessage('View.IntegrationTests.ReplaceAllHint'),
        ReplaceAndSaveHint: this.config.getMessage('View.IntegrationTests.ReplaceAndSaveHint'),
        NewerExpectationDraftKept: this.config.getMessage('View.IntegrationTests.NewerExpectationDraftKept'),
        ClearExpectedEvent: this.config.getMessage('View.IntegrationTests.ClearExpectedEvent')
      }
    };

    try {
      // Если тестов нет, то создаем пустую форму для первого теста
      if (cases.length === 0) {
        plain['IntegrationTests'].push({
          TestNumber: initial,
          RawEvents: '',
          NormEvents: '',
          TestCode: createIntegrationTestCode(this.rule instanceof Enrichment ? 'enrichment'
            : this.rule instanceof Aggregation ? 'aggregation' : 'correlation', this.rule.getName()),
          TestOutput: '',
          JsonedTestObject: '',
          TestStatus: ''
        });
      } else {
        for (const it of cases) {
          const jsonedTestObject = JSON.stringify(it);

          const rawEvents = it.getRawEvents();
          const formattedTestCode = TestHelper.formatTestCodeAndEvents(it.getTestCode());
          const formattedNormalizedEvents = TestHelper.formatTestCodeAndEvents(
            it.getNormalizedEvents(),
            EVENT_PRIORITY_FIELDS
          );

          let diff = '';
          let events = '';
          let tlState = '';
          let actualEvents:Record<string,unknown>[]=[];
          let actualRead=false;
          let precisionError: string | undefined;

          try {
            const detailedReportFilePath = it.getResultFiles()?.detailedReportFilePath;
            if (it.getStatus() === TestStatus.Failed && detailedReportFilePath) {
              const correlateEventsFileContent =
                await readIntegrationOutput(it.getResultFiles(), detailedReportFilePath, this.config);

              const tables = this.extractDetailedReportSection(correlateEventsFileContent,
                'Contents of the table lists (EnrichmentRule, CorrelationRule, Registry from test conditions):');
              tlState = tables.startsWith('{') ? extractJsonObjects(tables, 1, true)[0] || tables : tables;

              const normalizedEvents = parseSiemj2EventsBeforeCorrelation(
                correlateEventsFileContent
              );

              for (const normalizedEvent of normalizedEvents) {
                const normState = prettyTestResultCode(normalizedEvent);
                events += normState + '\n';
              }
              events = events.trim();
              const missingSection = this.extractDetailedReportSection(
                correlateEventsFileContent,
                'Missing:'
              );
              const differentSection = this.extractDetailedReportSection(
                correlateEventsFileContent,
                'Different:'
              );
              diff = differentSection || missingSection;
            }
          } catch (e) {}
          try {
            const actualPath=it.getResultFiles()?.actualEventsFilePath;
            if(actualPath){
              const parsed=analyzableSdkEvents(parseSiemj2Events(await readIntegrationOutput(it.getResultFiles(), actualPath, this.config)));
              actualEvents=parsed.actualEvents;precisionError=parsed.error;actualRead=true;
            }
          }catch { /* The read-only summary still uses a case-local SDK log when present. */ }
          const presentation=summarizeTestResult({rulePath:this.rule.getFilePath(),testPath:it.getTestCodeFilePath(),kind:'integration',
            status:precisionError?'error':it.getStatus()===TestStatus.Success?'passed':it.getStatus()===TestStatus.Failed?'failed':'cancelled',inputHash:'',
            expected:it.getTestCode(),actualEvents,output:it.getOutput() || diff,error:precisionError},{allFields:true});
          const aggregateWarning = isAggregateWarning(presentation);
          if (aggregateWarning && tlState) {
            try {
              const state = JSON.parse(tlState);
              if (state && !Array.isArray(state) && typeof state === 'object' &&
                  Object.values(state).every(rows => Array.isArray(rows) && rows.length === 0)) tlState = '';
            } catch { /* Retain unrecognized SDK diagnostics. */ }
          }

          // TODO: extend logic for Enrichment rules tests
          const actualEventFound = actualRead?actualEvents.length>0||!!precisionError:await this.searchForActualEvent(it);
          const hasFailureDetails = Boolean(diff || events || tlState);
          const observedTrace = it.getExecutionTrace(this.config.getContentRevision());
          const trace = observedTrace && !this.invalidExecutionTraces.has(observedTrace) ? observedTrace : undefined;
          const reasonText = integrationExecutionReason(presentation, trace, vscode.env.language);
          const handle = executionHandle(trace, presentation.kind === 'warning', reasonText);
          plain['IntegrationTests'].push({
            TestNumber: it.getNumber(),
            ExecutionTraceJson: JSON.stringify(handle ?? null),
            ExecutionTraceLanguage: vscode.env.language,
            RawEvents: rawEvents,
            NormEvents: formattedNormalizedEvents,
            TestCode: formattedTestCode,
            TestOutput: it.getOutput(),
            JsonedTestObject: jsonedTestObject,
            TestStatus: presentation.kind === 'warning' ? 'warning' : this.testStatusToUiStyle(it),
            Diff: diff,
            AggregateHashWarning: aggregateWarning,
            FieldDifferences: presentation.fields.slice(0, 50).map(field => ({
              ...field, BeforeMissing: field.before === '<missing>', AfterMissing: field.after === '<missing>'
            })),
            HasMoreFieldDifferences:presentation.fields.length>50,
            FullFieldDifferencesJson:presentation.fields.length>50?JSON.stringify(presentation.fields):undefined,
            ResultClipboardToken:it.getStatus()===TestStatus.Failed||presentation.kind==='warning'?resultClipboard.add(presentation.fields,{
              expected:plain.Locale.ExpectedValue,actual:plain.Locale.ActualValue}):'',
            FieldDifferenceNotice:presentation.fields.length>50?
              this.config.getMessage('View.IntegrationTests.FieldDifferenceLimit',50,presentation.fieldCount):undefined,
            HasFieldDifferences:(it.getStatus()===TestStatus.Failed||presentation.kind==='warning')&&presentation.fields.length>0,
            FieldCoverageWarning: !handle && presentation.kind === 'warning' ? reasonText : undefined,
            ResultDescription: !handle && presentation.kind !== 'warning' ? reasonText : undefined,
            NormState: events,
            TLState: tlState,
            CanGetExpectedEvent: !aggregateWarning && this.canGetExpectedEvent(it, actualEventFound || hasFailureDetails),
            CanShowActualEvent: actualEventFound && it.hasCurrentActualResult(this.config.getContentRevision()),
            CanCompareResults: it.getStatus() === TestStatus.Failed && (actualEventFound || hasFailureDetails) &&
              it.hasCurrentActualResult(this.config.getContentRevision())
          });
        }
      }

      const template = await FileSystemHelper.readContentFile(this.templatePath);
      const formatter = new MustacheFormatter(template);
      const htmlContent = formatter.format(plain);
      if (this.view !== panel || this.rule !== rule) return;
      if (this.session?.hasUnsavedEdits()) {
        await panel.webview.postMessage({ command: 'IntegrationTests.statuses',
          tests: plain['IntegrationTests'].map(test => ({ number: test.TestNumber,
            style: test.TestStatus, executionTrace: JSON.parse(test.ExecutionTraceJson || 'null'),
            rawEvents: test.RawEvents, testCode: test.TestCode,
            canReplace: !!test.CanGetExpectedEvent, canShow: !!test.CanShowActualEvent, canCompare: !!test.CanCompareResults })) });
      } else {
        this.resultClipboard.clear();
        this.resultClipboard = resultClipboard;
        panel.webview.html = htmlContent;
      }
    } catch (error) {
      DialogHelper.showError(
        this.config.getMessage('View.IntegrationTests.Message.FailedToOpenTests'),
        error
      );
    }
  }

  private async searchForActualEvent(it: IntegrationTest): Promise<boolean> {
    const ruleName = this.rule.getName();

    const resultFiles = it.getResultFiles();
    let actualEventsFilePath = resultFiles?.actualEventsFilePath;
    if (!actualEventsFilePath) {
      actualEventsFilePath = resultFiles?.detailedReportFilePath;
    }

    try {
      if (!actualEventsFilePath) {
        if (!fs.existsSync(this.testsTmpFilesPath)) {
          return false;
        }

        actualEventsFilePath = TestHelper.getEnrichedCorrEventFilePath(
          this.config,
          this.testsTmpFilesPath,
          ruleName,
          it.getNumber()
        );
      }
    } catch (e) {
      return false;
    }

    if (!actualEventsFilePath) {
      return false;
    }

    try {
      const actualEventsString = await readIntegrationOutput(resultFiles, actualEventsFilePath, this.config);
      if (!actualEventsString) {
        return false;
      }

      const actualEvents = TestHelper.extractEventsFromResultString(
        this.config,
        actualEventsString,
        ruleName,
        it.getNumber()
      );

      return actualEvents.length > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * Функция возвращает значение, показывающее возможность получить ожидаемое событие
   * @param it интеграционный тест
   * @returns возможно ли для данного теста получить ожидаемое событие
   */
  private canGetExpectedEvent(it: IntegrationTest, actualEventFound?: boolean): boolean {
    try {
      if (new TestScenario(it.getTestCode()).getSinglePositiveExpectation().cardinality !== '1') return false;
    } catch { return false; }

    // A newly prepared input remains useful even if an older integration result is stale.
    // The backend validates its full provenance before executing or replacing anything.
    if (it.getNormalizedEvents()) return true;

    // A replaced expectation leaves the status Unknown until the rerun, yet the run stays replaceable.
    if (it.getStatus() === TestStatus.Success || it.getStatus() === TestStatus.Failed ||
        it.hasCurrentActualResult(this.config.getContentRevision())) {
      if (!it.hasCurrentActualResult(this.config.getContentRevision())) return false;
      if (actualEventFound !== undefined) {
        return actualEventFound;
      }
      return true;
    }

  }

  private extractDetailedReportSection(reportContent: string, sectionHeader: string): string {
    const escapedHeader = sectionHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sectionRegex = new RegExp(
      `^[\\t ]*${escapedHeader}[\\t ]*([\\s\\S]*?)(?=^[\\t ]*(?:Different:|Missing:|Event conditions:|Events pipeline:|Correlation statistics:|Contents of the table lists \\(|\\[From[A-Za-z]+\\])|(?![\\s\\S]))`,
      'm'
    );
    const match = reportContent.match(sectionRegex);
    if (!match || match.length < 2) {
      return '';
    }

    return match[1].trim();
  }

  private testStatusToUiStyle(it: IntegrationTest): string {
    const testStatus = it.getStatus();
    switch (testStatus) {
      case TestStatus.Unknown: {
        return '';
      }
      case TestStatus.Success: {
        return 'success';
      }
      case TestStatus.Failed: {
        return 'failure';
      }
    }
  }

  private async receiveMessageFromWebView(message: any) {
    if (message?.command !== 'RunIntegrationTestsCommand') return this.receiveEditorMessage(message);
    const view = this.view;
    try {
      // Show progress before saved-input/source checks, not only after SDK preparation starts.
      return await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, cancellable: true,
        title: this.config.getMessage('View.IntegrationTests.StartingRun')
      }, (progress, cancellationToken) => this.receiveEditorMessage(message, { progress, cancellationToken }));
    } finally {
      if (typeof message.requestToken === 'string') {
        try {
          await view?.webview.postMessage({ command: 'IntegrationTests.runFinished', requestToken: message.requestToken });
        } catch { /* A closed panel must not replace the operation's outcome with a feedback error. */ }
      }
    }
  }

  private currentExecutionTrace(number: number): IntegrationExecutionTrace | undefined {
    const test = this.rule?.getIntegrationTests().find(item => item.getNumber() === number);
    const trace = test?.getExecutionTrace(this.config.getContentRevision());
    return trace && !this.invalidExecutionTraces.has(trace) ? trace : undefined;
  }

  private async receiveEditorMessage(message: any, runProgress?: IntegrationRunProgress) {
    if (message?.command === 'openExecutionPath' || message?.command === 'invalidateExecutionPath') {
      if (!this.view || !Number.isSafeInteger(message.number) || message.number < 1) return;
      const { number, token } = message;
      const trace = this.currentExecutionTrace(number);
      if (message.command === 'invalidateExecutionPath') {
        if (trace && matchesExecutionHandle(trace, token)) {
          this.invalidExecutionTraces.add(trace);
          this.executionPath.invalidate(token);
        }
        return;
      }
      if (!trace || !this.executionPath.open(this.config.getExtensionUri(), this.rule.getName() + ' #' + number,
        trace, token, () => !!this.view && this.currentExecutionTrace(number) === trace))
        DialogHelper.showWarning(this.config.getMessage('View.IntegrationTests.Message.ResultStaleBeforeUpdate'));
      return;
    }
    if (message?.command === 'copyResultDifferences') {
      const text=this.resultClipboard.get(message.token);
      if(text!==undefined) {
        try {
          await vscode.env.clipboard.writeText(text);
          await this.view?.webview.postMessage({command:'IntegrationTests.differencesCopied',token:message.token,
            text:this.config.getMessage('View.IntegrationTests.DifferencesCopied')});
        } catch(error) {
          ExceptionHelper.show(error,this.config.getMessage('View.IntegrationTests.Message.CopyDifferencesFailed'));
        }
      }
      return;
    }
    if (message.command === 'showResults') {
      await vscode.commands.executeCommand('xp.tests.results', this.rule);
      return;
    }
    if (message.command === 'replaceAllExpectations') {
      // The shared preview applies the same Replace policy to every saved result of this rule:
      // it shows each diff, writes only after an explicit Apply and never runs the SDK.
      const testPaths = this.rule.getIntegrationTests().map(test => test.getTestCodeFilePath());
      await vscode.commands.executeCommand('xp.tests.previewExpectations',
        { root: testRepositoryRoot(this.rule.getFilePath()), testPaths });
      return;
    }
    if (await this.session?.handleMessage(message)) return;
    if (await this.testTables.handleMessage(message,
      value => this.view?.webview.postMessage(value) ?? Promise.resolve(false),
      this.rule instanceof Correlation ? this.rule.getName() : undefined)) return;
    if (message.command === 'openRuleCode') {
      if (showSourceFileButtons()) await toggleRuleCode(this.rule.getFilePath());
      return;
    }
    if (ExtensionState.get().isExecutedState()) {
      DialogHelper.showWarning(Configuration.get().getMessage('WaitForCommandToFinishExecuting'));
      return true;
    }

    try {
      this.activeCommands++;
      ExtensionState.get().startExecutionState();
      await this.executeCommand(message, runProgress);
    } catch (error) {
      ExceptionHelper.show(error, this.config.getMessage('View.IntegrationTests.Message.CommandFailed', message.command));
      return true;
    } finally {
      this.activeCommands--;
      ExtensionState.get().stopExecutionState();
      if (!this.view && !this.activeCommands)
        await this.releaseResults();
    }
  }

  private async executeCommand(message: any, runProgress?: IntegrationRunProgress) {
    // События, не требующие запуска утилит.
    switch (message.command) {
      case 'saveAllTests': {
        try {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = true;
          await this.saveAllTests(message);
        } catch (error) {
          ExceptionHelper.show(
            error,
            this.config.getMessage('View.IntegrationTests.Message.FailedToSaveTests')
          );
          return true;
        } finally {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = false;
        }

        break;
      }

      case 'addEnvelope': {
        let rawEvents = message?.rawEvents as string;
        rawEvents = StringHelper.replaceIrregularSymbols(rawEvents);
        const mimeType = message?.mimeType as EventMimeType;

        return vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            cancellable: false,
            title: this.config.getMessage('View.IntegrationTests.Progress.AddingEnvelope')
          },
          async (progress) => {
            try {
              return await this.addEnvelope(rawEvents, mimeType, {
                testNumber: message.testNumber,
                requestToken: message.requestToken
              });
            } catch (error) {
              ExceptionHelper.show(
                error,
                this.config.getMessage('View.IntegrationTests.Message.DefaultErrorAddingEnvelope')
              );
            }
          }
        );
      }

      case 'lastTest': {
        this.lastTest();
        return;
      }

      // Команды с запуском утилит.
      case 'NormalizeRawEventsCommand': {
        try {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = true;
          if (typeof message?.isEnrichmentRequired !== 'boolean') {
            DialogHelper.showInfo(this.config.getMessage('View.IntegrationTests.Message.EnrichmentParameterMissing'));
            return true;
          }
          const isEnrichmentRequired = message?.isEnrichmentRequired as boolean;

          // The SDK reads the checked, saved input. Keep all other drafts in the panel.
          const currTest = await this.saveTestFromUI(message);
          const command = new NormalizeRawEventsCommand({
            config: this.config,
            isEnrichmentRequired: isEnrichmentRequired,
            rule: this.rule,
            test: currTest
          });

          const panel = this.view;
          const updated = await command.execute();
          if (updated && this.view === panel) {
            if (!this.session?.hasUnsavedEdits()) await this.updateView(currTest.getNumber());
            if (this.session?.hasUnsavedEdits() && panel && this.view === panel && currTest.getNormalizedEvents()) {
              await panel.webview.postMessage({ command: 'IntegrationTests.normalized',
                number: currTest.getNumber(), requestToken: message.requestToken, rawEvents: message.rawEvents,
                text: TestHelper.formatTestCodeAndEvents(currTest.getNormalizedEvents(), EVENT_PRIORITY_FIELDS) });
            }
          }
          return true;
        } catch (error) {
          ExceptionHelper.show(
            error,
            this.config.getMessage('View.IntegrationTests.Message.DefaultErrorEventsNormalization')
          );
        } finally {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = false;
        }
        break;
      }

      case 'ShowTestResultsDiffCommand': {
        if (!message?.selectedTestNumber) {
          Log.error('The test number was not passed in the backend request');
          DialogHelper.showError(this.config.getMessage('UncaughtExceptionMessage'));
          return;
        }

        try {
          const selectedTestNumber = parseTestNumber(message.selectedTestNumber);
          if (!selectedTestNumber) {
            throw new XpException(
              this.config.getMessage('View.IntegrationTests.Message.InvalidTestNumber', message.selectedTestNumber)
            );
          }

          const currTest = await this.saveTestFromUI(message);

          // A diff is a projection. It must not replace the full event in another open tab.
          const files = currTest.getResultFiles();
          const comparison = files?.actualEventsFilePath || files?.detailedReportFilePath
            ? path.join(this.testsTmpFilesPath, 'compare') : this.testsTmpFilesPath;
          if (comparison !== this.testsTmpFilesPath) await fs.promises.mkdir(comparison, { recursive: true });
          const command = new ShowTestResultsDiffCommand({
            config: this.config,
            rule: this.rule,
            test: currTest,
            tmpDirPath: comparison,
            testNumber: selectedTestNumber
          });
          await command.execute();
        } catch (error) {
          ExceptionHelper.show(error, this.config.getMessage('View.IntegrationTests.Message.CompareFailed'));
        }
        break;
      }

      case 'GetExpectedEventCommand': {
        if (!message?.selectedTestNumber) {
          Log.error('The test number was not passed in the backend request');
          DialogHelper.showError(this.config.getMessage('UncaughtExceptionMessage'));
          return;
        }

        try {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = true;
          const selectedTestNumber = parseTestNumber(message.selectedTestNumber);
          if (!selectedTestNumber) {
            throw new XpException(
              this.config.getMessage('View.IntegrationTests.Message.InvalidTestNumber', message.selectedTestNumber)
            );
          }

          const expectedRuleCode = await this.rule.getRuleCode();
          const currTest = await this.saveTestFromUI(message);
          if (currTest.getNumber() !== selectedTestNumber)
            throw new XpException(this.config.getMessage('View.IntegrationTests.Message.InvalidTestNumber', message.selectedTestNumber));
          const publicationPanel = this.view, publicationRule = this.rule;
          const persist = message.saveExpectation === true
            ? await this.prepareExpectationWriter(message, currTest, expectedRuleCode) : undefined;
          const command = new GetExpectedEventCommand({
            config: this.config,
            rule: this.rule,
            test: currTest,
            testNumber: selectedTestNumber,
            tmpDirPath: this.testsTmpFilesPath
          }, expectedRuleCode);

          const published = await command.execute(this, selectedTestNumber, { persist,
            resultRawEvents: message.rawEvents, resultTestCode: message.testCode,
            requestToken: typeof message.requestToken === 'string' ? message.requestToken : undefined,
            canPublish: () => !!publicationPanel && this.view === publicationPanel && this.rule === publicationRule &&
              publicationRule.getIntegrationTests().find(test => test.getNumber() === selectedTestNumber) === currTest });
          // The replaced expectation leaves the test pending a rerun (neutral); without a full re-render
          // the tab kept its red failure marker and old differences until the next run.
          if (published && this.view === publicationPanel)
            await this.view?.webview.postMessage({ command: 'IntegrationTests.statuses',
              tests: [{ number: selectedTestNumber, style: this.testStatusToUiStyle(currTest) }] });
          return true;
        } catch (error) {
          ExceptionHelper.show(error, this.config.getMessage('View.IntegrationTests.Message.ExpectedUpdateFailed'));
        } finally {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = false;
        }
        break;
      }

      case 'ShowActualEventCommand': {
        if (!message?.selectedTestNumber) {
          Log.error('The test number was not passed in the backend request');
          DialogHelper.showError(this.config.getMessage('UncaughtExceptionMessage'));
          return;
        }

        try {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = true;
          const selectedTestNumber = parseTestNumber(message.selectedTestNumber);
          if (!selectedTestNumber) {
            throw new XpException(
              this.config.getMessage('View.IntegrationTests.Message.InvalidTestNumber', message.selectedTestNumber)
            );
          }

          const currTest = await this.saveTestFromUI(message);
          const command = new ShowActualEventCommand({
            config: this.config,
            rule: this.rule,
            test: currTest,
            testNumber: selectedTestNumber,
            tmpDirPath: this.testsTmpFilesPath
          });

          await command.execute();
          return true;
        } catch (error) {
          ExceptionHelper.show(error, this.config.getMessage('View.IntegrationTests.Message.ShowActualFailed'));
        } finally {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = false;
        }
        break;
      }

      case 'RunIntegrationTestsCommand': {
        // Run never writes raw events or assertions. Save is an explicit, separate action.
        const panel = this.view, rule = this.rule, tmpDirPath = this.testsTmpFilesPath;
        const canStart = () => panel && this.view === panel && this.rule === rule &&
          this.testsTmpFilesPath === tmpDirPath && !runProgress?.cancellationToken.isCancellationRequested;
        if (!canStart()) return true;
        try {
          await this.assertSavedTestsForRun(message);
        } catch (error) {
          if (canStart()) ExceptionHelper.show(error, this.config.getMessage('View.Tests.SaveBeforeRun'));
          return true;
        } finally {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = false;
        }

        let resultSnapshots: { test: IntegrationTest; snapshot: SavedTestResultSnapshot }[] = [];
        let runError: unknown;
        if (!canStart()) return true;
        try {
          IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = true;
          TestResultsStore.get(this.config).beginRun();

          resultSnapshots = rule.getIntegrationTests().map(test => ({ test, snapshot: integrationHistorySnapshot(this.config, rule, test) }));
          let repositoryRoot: string | undefined;
          try { repositoryRoot = testRepositoryRoot(rule.getFilePath()); }
          catch { /* A missing history root does not prevent the SDK run. */ }

          const command = new RunIntegrationTestsCommand({
            config: this.config,
            rule: rule,
            tmpDirPath
          });

          if (!canStart()) {
            // No command ran: do not republish a previous run's actual events as fresh results.
            resultSnapshots = [];
            return true;
          }
          // A cancelled preflight can leave the old reports intact. Once cleanup starts
          // their paths, results and actions must no longer describe the last run.
          const reset = rule.getIntegrationTests().map(test => {
            test.setStatus(TestStatus.Unknown);
            test.setResultFiles(undefined);
            test.setOutput('');
            return { number: test.getNumber(), style: '', cleared: true,
              canReplace: this.canGetExpectedEvent(test, false) === true, canShow: false, canCompare: false };
          });
          this.executionPath.invalidate();
          await panel.webview.postMessage({ command: 'IntegrationTests.statuses', tests: reset });
          if (!canStart()) {
            resultSnapshots = [];
            return true;
          }
          await this.clearTestReports(rule);
          if (!canStart()) {
            resultSnapshots = [];
            return true;
          }
          const shouldUpdateViewAfterTestsRunned = await PerformanceTrace.measure('integration.editor.run', () =>
            command.execute(runProgress, {
              repositoryRoot,
              onPrepared: async (source, token) => {
                resultSnapshots = await Promise.all(resultSnapshots.map(async ({ test, snapshot }) => ({
                  test, snapshot: await captureIntegrationTestResult(this.config, rule, test, token, source, snapshot)
                })));
              }
            }));
          // Обновляем только в том случае, если есть что нового показать пользователю.
          if (shouldUpdateViewAfterTestsRunned && this.view === panel && this.rule === rule) {
            await PerformanceTrace.measure('integration.editor.render', () => this.updateView(this.getSelectedTestNumber(message)));
          }
        } catch (error) {
          runError = error;
          const handled = await ExceptionHelper.showToolBackendUnavailableError(
            error,
            this.config
          );
          if (!handled) {
            ExceptionHelper.show(
              error,
              this.config.getMessage('View.IntegrationTests.Message.FailedToExecutionTests')
            );
          }
        } finally {
          try {
            const cohort = createTestResultCompletionCohort(this.config, resultSnapshots.map(item => item.snapshot),
              runProgress?.cancellationToken);
            const completed = await Promise.allSettled(resultSnapshots.map(({ test, snapshot }) =>
              completedIntegrationTestResult(this.config, test, snapshot, undefined, runError, cohort)));
            const entries = completed.flatMap(item => {
              if (item.status === 'fulfilled') return [item.value];
              Log?.warn(`Integration result could not be collected: ${item.reason}`);
              return [];
            });
            publishObservedTestResults(this.config, 'integration-editor', entries, rule.getName());
          } finally {
            IntegrationTestEditorViewProvider.SAVING_IN_PROGRESS = false;
          }
        }

        return true;
      }
      default: {
        DialogHelper.showError(this.config.getMessage('View.IntegrationTests.Message.UnknownCommand', message?.command));
      }
    }
  }

  private async assertSavedTestsForRun(message: any): Promise<void> {
    const check = async () => {
      const saved = this.rule.getIntegrationTests(), drafts = message?.tests;
      const rejectDraft = () => new XpException(this.config.getMessage('View.Tests.SaveBeforeRun'));
      if (!Array.isArray(drafts) || drafts.length !== saved.length) throw rejectDraft();
      const byNumber = new Map<number, { rawEvents: string; testCode: string }>();
      for (const draft of drafts) {
        const number = parseTestNumber(draft?.number);
        if (number === undefined || byNumber.has(number) ||
            typeof draft.rawEvents !== 'string' || typeof draft.testCode !== 'string') throw rejectDraft();
        byNumber.set(number, draft);
      }
      for (const test of saved) {
        const draft = byNumber.get(test.getNumber());
        if (!draft || fingerprintIntegrationRawInput(draft.rawEvents) !== fingerprintIntegrationRawInput(test.getRawEvents()) ||
            !TestScenario.matchesSavedRunSource(draft.testCode, test.getTestCode())) throw rejectDraft();
      }
    };
    if (this.session) await this.session.readCurrent(message, check);
    else await check();
  }

  /** Capture before the SDK starts; Replace and Save owns exactly one existing .tc file. */
  private async prepareExpectationWriter(message: any, test: IntegrationTest, ruleCode: string): Promise<(code: string, verifyBeforeCommit?: () => Promise<void>) => Promise<void>> {
    const rule = this.rule, panel = this.view;
    const snapshot = test.createRunSnapshot(this.config.getContentRevision());
    const file = test.getTestCodeFilePath(), rawFile = test.getRawEventsFilePath(), source = rule.getFilePath();
    const [before, raw, ruleBytes] = await Promise.all([
      fs.promises.readFile(file), fs.promises.readFile(rawFile), fs.promises.readFile(source)
    ]);
    // After Update expected the backend already holds the new expectation while the file still has
    // the old one; that difference is exactly what Replace and Save writes. Only inputs must match.
    if (TestScenario.canonicalInputs(before.toString('utf8')) !== TestScenario.canonicalInputs(test.getTestCode()) ||
        fingerprintIntegrationRawInput(raw.toString('utf8')) !== fingerprintIntegrationRawInput(test.getRawEvents()) ||
        ruleBytes.toString('utf8') !== ruleCode)
      throw new XpException(this.config.getMessage('View.IntegrationTests.Message.SaveAndRerunBeforeUpdate'));
    const assertCurrent = () => {
      if (!panel || this.view !== panel || this.rule !== rule ||
          !test.matchesRunSnapshot(snapshot, this.config.getContentRevision()) ||
          rule.getIntegrationTests().find(candidate => candidate.getNumber() === snapshot.number) !== test ||
          !fs.readFileSync(rawFile).equals(raw) || !fs.readFileSync(source).equals(ruleBytes))
        throw new XpException(this.config.getMessage('View.IntegrationTests.Message.SaveAndRerunBeforeUpdate'));
    };
    return async (code, verifyBeforeCommit) => {
      const save = async () => {
        assertCurrent();
        await publishContentFileSet({ root: rule.getDirectoryPath(), writes: [{ file, content: code, expectedBytes: before }],
          assertCanReplace: assertCurrent, verifyBeforeCommit });
        return true;
      };
      const verify = async () => {
        assertCurrent();
        return (await fs.promises.readFile(file)).equals(Buffer.from(code, 'utf8'));
      };
      if (this.session) await this.session.write(message, save, false, false, verify,
        [{ file, content: Buffer.from(code, 'utf8') }]);
      else { await save(); if (!await verify()) throw new XpException(this.config.getMessage('View.IntegrationTests.Message.SaveAndRerunBeforeUpdate')); }
    };
  }

  private async saveAllTests(message: any): Promise<void> {
    if (!message?.activeTestNumber) {
      Log.error('The test number was not passed in the backend request');
      DialogHelper.showError(this.config.getMessage('UncaughtExceptionMessage'));
      return;
    }

    const activeTestNumber = parseTestNumber(message.activeTestNumber);
    if (activeTestNumber === undefined) {
      throw new XpException(
        this.config.getMessage('View.IntegrationTests.Message.InvalidTestNumber', message?.activeTestNumber)
      );
    }

    const panel = this.view, rule = this.rule, session = this.session;
    const tests = message.tests;
    if (!Array.isArray(tests)) throw new XpException(this.config.getMessage('View.IntegrationTests.Message.InvalidTestNumbers'));
    const admission = session ? new ContentFileAdmission() : undefined;
    const command = new SaveAllCommand({
      admission,
      config: this.config,
      rule,
      tmpDirPath: this.testsTmpFilesPath,
      testNumber: activeTestNumber,
      tests
    });

    // The first schema lookup can be slow. Check the source revision AFTER it, not before.
    const invalid = await this.testTables.validateDrafts(tests.map(test => ({
      number: parseTestNumber(test?.number) ?? 0, code: typeof test?.testCode === 'string' ? test.testCode : ''
    })));
    if (this.view !== panel || this.rule !== rule) return;
    if (invalid.length) {
      await panel?.webview.postMessage({ command: 'TestTables.validation', drafts: invalid });
      throw new XpException(this.testTables.validationMessage(invalid));
    }
    const result = session
      ? await session.write(message, () => command.execute(), true, false, undefined, undefined, admission)
      : await command.execute();
    if (!result) return;
    Log.info(`Saved all tests for ${rule.getName()}`);
    if (this.view === panel && this.rule === rule) {
      if (admission) DialogHelper.showInfo(this.config.getMessage('View.IntegrationTests.Message.TestsSavedSuccessfully'));
      await this.updateView(activeTestNumber);
    }
  }

  private lastTest() {
    DialogHelper.showWarning(
      this.config.getMessage('View.IntegrationTests.Message.LastTestCannotBeDeleted')
    );
  }

  private async saveTestFromUI(message: any): Promise<IntegrationTest> {
    const rawEvents = message?.rawEvents;
    if (typeof rawEvents !== 'string' || !rawEvents) {
      throw new XpException(
        this.config.getMessage('View.IntegrationTests.Message.RawEventsAreNotDefined')
      );
    }

    const test = message?.test;
    if (!test) {
      throw new XpException(
        this.config.getMessage('View.IntegrationTests.Message.SaveTheTestBefore')
      );
    }

    const receivedTest = IntegrationTest.convertFromObject(test);
    const backendTest = this.rule.getIntegrationTests().find(
      (item) => item.getNumber() === receivedTest.getNumber()
    );
    if (!backendTest) {
      throw new XpException(this.config.getMessage('View.IntegrationTests.Message.SaveTheTestBefore'));
    }
    const normalize = message.command === 'NormalizeRawEventsCommand';
    const viewing = message.command === 'ShowActualEventCommand' || message.command === 'ShowTestResultsDiffCommand';
    if (message.selectedTestNumber !== undefined && parseTestNumber(message.selectedTestNumber) !== backendTest.getNumber()) {
      throw new XpException(this.config.getMessage('View.IntegrationTests.Message.InvalidTestNumber', message.selectedTestNumber));
    }
    const rawInput = fingerprintIntegrationRawInput(rawEvents);
    const rejectDraft = () => new XpException(this.config.getMessage(normalize ? 'View.Tests.SaveBeforeRun' :
      'View.IntegrationTests.Message.SaveAndRerunBeforeUpdate'));
    // A changed input can be rejected immediately. Check again under the read fence.
    if (rawInput !== fingerprintIntegrationRawInput(backendTest.getRawEvents())) throw rejectDraft();
    const saved = async () => {
      // Only Save and Replace and Save may write the source files.
      const current = this.rule.getIntegrationTests().filter(item => item.getNumber() === backendTest.getNumber());
      if (current.length !== 1 || current[0] !== backendTest ||
          rawInput !== fingerprintIntegrationRawInput(backendTest.getRawEvents()) ||
          !normalize && (viewing || typeof message.testCode === 'string') &&
            !TestScenario.matchesSavedRunSource(message.testCode, backendTest.getTestCode()) ||
          viewing && !backendTest.hasCurrentActualResult(this.config.getContentRevision())) {
        throw rejectDraft();
      }
      return backendTest;
    };
    return this.session ? this.session.readCurrent(message, saved) : saved();
  }

  private getSelectedTestNumber(message: any): number {
    const activeTestNumberString = message?.activeTestNumber;
    if (!activeTestNumberString) {
      DialogHelper.showError(this.config.getMessage('View.IntegrationTests.Message.ActiveTestMissing'));
      return;
    }

    return parseTestNumber(activeTestNumberString);
  }

  public async addEnvelope(rawEvents: string, mimeType: EventMimeType,
    request?: { testNumber: string; requestToken: string }): Promise<void> {
    let envelopedRawEventsString: string;
    try {
      const enveloper = new Enveloper(this.config);
      const envelopedEvents = enveloper.addEnvelope(rawEvents, mimeType);
      envelopedRawEventsString = envelopedEvents.join(
        IntegrationTestEditorViewProvider.TEXTAREA_END_OF_LINE
      );
    } catch (error) {
      ExceptionHelper.show(
        error,
        this.config.getMessage('View.IntegrationTests.Message.DefaultErrorAddingEnvelope')
      );
      return;
    }

    await this.updateCurrentTestRawEvent(envelopedRawEventsString, request);
  }

  public async updateTestCode(newTestCode: string, testNumber?: number, result: {
    resultRawEvents?: string; resultTestCode?: string; requestToken?: string; expectationSaved?: boolean
  } = {}): Promise<boolean> {
    return this.view?.webview.postMessage({
      command: 'updateTestCode',
      // Same presentation as the initial render: the file keeps compact SDK JSON lines,
      // the editor shows formatted table_list/expect blocks instead of one long line.
      newTestCode: TestHelper.formatTestCodeAndEvents(newTestCode),
      testNumber: testNumber,
      ...result
    }) ?? false;
  }

  public async updateCurrentTestRawEvent(rawEvents: string,
    request?: { testNumber: string; requestToken: string }): Promise<boolean> {
    return this.view?.webview.postMessage({
      command: 'updateRawEvents',
      rawEvents,
      ...request
    }) ?? false;
  }

  private testsTmpFilesPath: string;

  private admittedTestReports(rule: RuleBaseItem): string {
    const lease = this.resultLease;
    if (!lease?.isOwned()) throw new XpException(vscode.env?.language?.startsWith('ru')
      ? 'Папка отчётов больше не принадлежит этому редактору. Откройте редактор тестов заново.'
      : 'The reports directory no longer belongs to this editor. Reopen the test editor.');
    const root = rule.getContentRootPath(this.config);
    const directory = this.testsTmpFilesPath;
    ensureSdkTestTempDirectory(this.config, directory, {
      inputs: [root, rule.getDirectoryPath()],
      artifacts: [this.config.getOutputDirectoryPath(path.basename(root))],
      leaseDirectory: lease.directory
    });
    return directory;
  }

  private async clearTestReports(rule: RuleBaseItem): Promise<void> {
    await FileSystemHelper.recursivelyDeleteDirectory(this.admittedTestReports(rule));
  }

  private async releaseResults():Promise<void>{
    // The shared result store owns event text. A closed editor must not keep its
    // disposable SDK reports pinned through a tree item that outlives the pane.
    for(const test of this.rule?.getIntegrationTests() || [])test.setResultFiles(undefined);
    const lease=this.resultLease;this.resultLease=undefined;
    if (lease) { ownedRuntime(this.config); await lease.release(true); }
  }

  public static SAVING_IN_PROGRESS = false;
  public static TEXTAREA_END_OF_LINE = '\n';
}
