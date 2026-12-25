import { ContentFileAdmission } from '../../helpers/contentFileAdmission';
import * as vscode from 'vscode';
import {withContentActionTarget} from '../contentTree/contentActions';
import * as fs from 'fs';

import { Configuration } from '../../models/configuration';
import { BaseUnitTest } from '../../models/tests/baseUnitTest';
import { CorrelationUnitTest } from '../../models/tests/correlationUnitTest';
import { EVENT_PRIORITY_FIELDS, TestHelper } from '../../helpers/testHelper';
import { DialogHelper } from '../../helpers/dialogHelper';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { TestScenario } from '../../helpers/testScenario';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';
import { runInSharedOutput } from '../../models/siemj/sharedOutputQueue';
import { Correlation } from '../../models/content/correlation';
import { Normalization } from '../../models/content/normalization';
import { WebViewProviderBase } from '../tableListsEditor/webViewProviderBase';
import webviewHtmlProvider from '../webviewHtmlProvider';
import { RuleBaseItem } from '../../models/content/ruleBaseItem';
import { Enrichment } from '../../models/content/enrichment';
import { TestStatus } from '../../models/tests/testStatus';
import { EditorDocumentSession } from '../editorDocumentSession';
import { reloadRuleEditorModel } from '../reloadRuleEditorModel';
import { EditorPanelRegistry } from '../editorPanelRegistry';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { replaceUnitExpectations } from './replaceUnitExpectations';
import { TestTablesService } from '../testTables/testTablesService';
import { getTestTablesTranslations } from '../testTables/testTablesTranslations';
import { captureUnitTestResult, completedUnitTestResult, completedUnitTestResults, publishObservedTestResults,
  observeUnitTestResult, SavedTestResultSnapshot, UnitTestResultObservation } from '../../models/tests/testResultAdapters';
import { TestResultsStore } from '../../models/tests/testResultsStore';
import { EditorConflictException } from '../../models/xpException';
import {unitTestFeedback, UnitTestFeedback} from '../../models/tests/unitTestFeedback';
import { toggleRuleCode, showSourceFileButtons, sourceFileHint } from '../../helpers/ruleCodeToggle';
import { showWebviewLoading } from '../webviewLoading';

interface UnitTestDraft {
  number?: number;
  inputData: string;
  expectationData: string;
  clientResultToken?: string;
}

export class UnitTestContentEditorViewProvider extends WebViewProviderBase {
  public static readonly viewId = 'ModularTestEditorView';
  public static readonly showEditorCommand = 'ModularTestEditorView.showEditor';
  public static readonly onTestSelectionChangeCommand =
    'ModularTestEditorView.onTestSelectionChange';

  private rule: RuleBaseItem;
  private toolBackendErrorShown = false;
  private readonly editors = new EditorPanelRegistry();
  private session?: EditorDocumentSession;
  private readonly actualInputs = new Map<number, {
    input: string; ruleCode: string; revision: number; environment: string; token?: string;
  }>();
  private runningTests = 0;
  /** Cancels every SDK process of the current Run all (its Cancel button or a closed panel). */
  private runCancellation?: vscode.CancellationTokenSource;
  // The pane can render a sorted, expanded copy of a compact event. Compare only
  // with the exact text sent to this panel for the same saved bytes and case ID.
  private readonly displayedExpectations = new Map<number, { source: string; display: string }>();
  private readonly feedback = new Map<number,UnitTestFeedback>();
  private operation?: { id?: string };
  private testTables?: TestTablesService;

  private getTestTablesService(): TestTablesService {
    return this.testTables ??= new TestTablesService(this.config);
  }

  public constructor(private readonly config: Configuration) {
    super();
  }

  public static init(config: Configuration): void {
    const context = config.getContext();

    const provider = new UnitTestContentEditorViewProvider(config);
    context.subscriptions.push({ dispose: () => provider.dispose() });

    context.subscriptions.push(
      vscode.commands.registerCommand(
        UnitTestContentEditorViewProvider.showEditorCommand,
        withContentActionTarget(UnitTestContentEditorViewProvider.showEditorCommand,async (rule: Correlation | Enrichment | Normalization) => {
          if (!rule) {
            DialogHelper.showError(config.getMessage('View.UnitTests.RuleIsNotLoaded'));
            return;
          }

          return provider.showEditor(rule);
        })
      )
    );

    context.subscriptions.push(
      vscode.commands.registerCommand(
        UnitTestContentEditorViewProvider.onTestSelectionChangeCommand,
        async (test: BaseUnitTest) => {
          return vscode.commands.executeCommand(
            UnitTestContentEditorViewProvider.showEditorCommand, test.getRule()
          );
        }
      )
    );
  }

  public async showEditor(
    rule: Correlation | Enrichment | Normalization
  ): Promise<void> {
    if (
      !(
        rule instanceof Correlation ||
        rule instanceof Enrichment ||
        rule instanceof Normalization
      )
    ) {
      DialogHelper.showWarning(
        this.config.getMessage('View.UnitTests.UnsupportedRule')
      );
      return;
    }

    return this.editors.show(rule.getFilePath(), async () => {
      const editor = new UnitTestContentEditorViewProvider(this.config);
      try {
        // An existing webview owns its unsaved edits and results; reload only a new editor.
        await reloadRuleEditorModel(rule);
        rule.reloadUnitTests();
        editor.actualInputs.clear();
        editor.feedback.clear();
        await editor.openEditor(rule);
        return editor.getView();
      } catch (error) { editor.dispose(); throw error; }
    });
  }

  public dispose(): void {
    this.testTables?.dispose();
    this.session?.dispose();
    this.editors.dispose();
    this.getView()?.dispose();
  }

  public postMessage(message: unknown): Thenable<boolean> {
    return this.getView() ? super.postMessage(message) : Promise.resolve(false);
  }

  private async openEditor(
    rule: Correlation | Enrichment | Normalization
  ): Promise<void> {
    this.rule = rule;

    // Создать и показать панель.
    const viewTitle = this.config.getMessage('View.UnitTests.Title', rule.getName());
    const panel = vscode.window.createWebviewPanel(
      UnitTestContentEditorViewProvider.viewId,
      viewTitle,
      vscode.ViewColumn.One,
      {
        retainContextWhenHidden: true,
        enableFindWidget: true
      }
    );
    showWebviewLoading(panel);

    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.config.getExtensionUri(), 'client/webview/out/assets'),
        vscode.Uri.joinPath(this.config.getExtensionUri(), 'client/webview/node_modules')
      ]
    };

    panel.webview.onDidReceiveMessage(this.receiveMessageFromWebView, this);
    this.setView(panel);
    this.session = await EditorDocumentSession.create(rule.getDirectoryPath(), async () => {
      await reloadRuleEditorModel(rule);
      rule.reloadUnitTests();
      this.actualInputs.clear();
      this.feedback.clear();
      await this.publishEditorState();
    }, message => this.postMessage(message), {ignoreSourceChanges:true});
    panel.onDidDispose(() => { this.runCancellation?.cancel(); this.session?.dispose(); this.testTables?.dispose(); this.setView(undefined); });
    await this.updateView();
  }

  private async updateView(): Promise<void> {
    try {
      const getTranslation: (s: string) => string = this.config.getMessage.bind(this.config);

      const translations = {
        ...getTestTablesTranslations(this.config),
        EditorTitle: getTranslation('View.UnitTests.EditorTitle'),
        TestLabel: getTranslation('View.UnitTests.TestLabel'),
        Save: getTranslation('Save'),
        SaveAll: getTranslation('SaveAll'),
        Unsaved: getTranslation('View.EditorSync.Unsaved'),
        SourceFileHint: sourceFileHint(),
        OpenRuleCode: getTranslation('View.Tests.OpenRuleCode'),
        OpenScenarioSource: getTranslation('View.UnitTests.OpenScenarioSource'),
        UnrecognizedScenario: getTranslation('View.UnitTests.UnrecognizedScenario'),
        RuleCode: getTranslation('View.Tests.RuleCode'),
        Results: getTranslation('View.Tests.OpenResults'),
        ResultLanguage: vscode.env.language,
        AllTests: getTranslation('View.UnitTests.AllTests'),
        UpdateExpected: getTranslation('View.UnitTests.UpdateExpected'),
        UpdateAllExpected: getTranslation('View.UnitTests.UpdateAllExpected'),
        UnassertedFields: vscode.env.language.startsWith('ru')
          ? `В expected отсутствуют поля результата. Чтобы добавить их, нажмите «${getTranslation('View.UnitTests.UpdateExpected')}»: `
          : `Result fields are missing from expected. To add them, click ${getTranslation('View.UnitTests.UpdateExpected')}: `,
        Run: getTranslation('Run'),
        RunAll: getTranslation('RunAll'),
        WordWrap: getTranslation('View.UnitTests.WordWrap'),
        ActualResult: getTranslation('View.UnitTests.ActualResult'),
        ConditionForPassingTheTest: getTranslation('View.UnitTests.ConditionForPassingTheTest'),
        CorrelationNormalizedEvents: getTranslation('View.UnitTests.CorrelationNormalizedEvents'),
        NormalizationRawEvents: getTranslation('View.UnitTests.NormalizationRawEvents'),
        ReplaceExpectedEventWithActual: getTranslation(
          'View.UnitTests.ReplaceExpectedEventWithActual'
        ),
        ReplaceAllExpectedEventsWithActual: vscode.env.language.startsWith('ru')
          ? 'Обновить ожидания по фактическим результатам всех тестов' : 'Update expectations from all test results',
        RunTest: getTranslation('View.UnitTests.RunTest'),
        AddTest: getTranslation('View.UnitTests.AddTest'),
        DeleteTest: getTranslation('View.UnitTests.DeleteTest'),
        TestPassed: getTranslation('View.UnitTests.TestPassed'),
        TestPassedWithWarnings: vscode.env.language.startsWith('ru')
          ? 'Тест пройден с предупреждениями'
          : 'Test passed with warnings',
        TestFailed: getTranslation('View.UnitTests.TestFailed'),
        ...Object.fromEntries(['ResultDiagnostics','FieldDifferences','ExpectedValue','ActualValue','Field','SdkOutput',
          'ShowAllChanges','NoActualResult','CopyFeedback','Copied','CopyFailed','NewFields','RunError','FailureContext'].map(key=>[key,getTranslation('View.UnitTests.'+key)]))
      };

      const webviewRootUri = this.getView()
        .webview.asWebviewUri(this.config.getExtensionUri())
        .toString();

      const htmlContent = await webviewHtmlProvider.getWebviewHtml(
        'unit-test-editor',
        webviewRootUri,
        translations
      );

      this.setHtmlContent(htmlContent);
    } catch (error) {
      DialogHelper.showError(this.config.getMessage('View.UnitTests.CouldNotOpenTheTest'), error);
    }
  }

  private async receiveMessageFromWebView(message: any) {
    // Schema RPC must stay available while a save/run is waiting for validation.
    if (await this.getTestTablesService().handleMessage(message, value => this.postMessage(value))) return;
    const isOperation = ['UnitTestEditor.saveAllTests', 'UnitTestEditor.runAllTests',
      'UnitTestEditor.runTest', 'UnitTestEditor.updateExpectation',
      'UnitTestEditor.updateAllExpectations'].includes(message.command);
    const operationId = typeof message.operationId === 'string' ? message.operationId : undefined;
    if (isOperation && this.operation) {
      // Do not let a stale/malicious second request overwrite partially published expectations.
      if (operationId && operationId !== this.operation.id)
        await this.postMessage({ command: 'UnitTestEditor.operationFinished', operationId });
      return;
    }
    if (isOperation) this.operation = { id: operationId };
    try {
    if (await this.session?.handleMessage(message)) return;
    // Schema discovery can be slow. Finish it before session.write takes its disk snapshot;
    // otherwise an external edit during discovery could be overwritten while watchers are busy.
    if (isOperation && !await this.validateTableDrafts(message.payload?.tests)) return;
    switch (message.command) {
      case 'UnitTestEditor.showResults':
        await vscode.commands.executeCommand('xp.tests.results', this.rule);
        return;
      case 'UnitTestEditor.openRuleCode':
        if (showSourceFileButtons()) await toggleRuleCode(this.rule.getFilePath());
        return;
      case 'UnitTestEditor.openScenarioSource': {
        const test = this.rule.getUnitTestByNumber(message.payload?.testNumber);
        if (test instanceof CorrelationUnitTest && test.getUnrecognizedSource() !== undefined)
          await vscode.window.showTextDocument(vscode.Uri.file(test.getTestExpectationPath()), {
            viewColumn: vscode.ViewColumn.Beside, preview: false
          });
        return;
      }
      case 'documentIsReady':
        return await this.documentIsReadyHandler();

      case 'UnitTestEditor.saveAllTests': {
        const admission = this.session ? new ContentFileAdmission() : undefined;
        const result = await this.write(message, () => this.saveTests(message.payload.tests, true, admission), true, admission);
        if (result) DialogHelper.showInfo(this.config.getMessage('View.UnitTests.TestsAreSaved'));
        return result;
      }

      case 'UnitTestEditor.runAllTests':
        await this.assertSavedForRun(message);
        return await this.runAllTests(message.payload.tests);

      case 'UnitTestEditor.runTest':
        await this.assertSavedForRun(message);
        return await this.runTest(message.payload.testNumber, this.findDraft(message.payload.tests, message.payload.testNumber));

      case 'UnitTestEditor.updateExpectation':
        return await this.write(message, () => this.updateTestExpectation(message.payload.testNumber, message.payload.tests), false);

      case 'UnitTestEditor.updateAllExpectations':
        return await this.write(message, () => this.updateAllExpectations(message.payload.tests), false);
    }
    } catch (error) { ExceptionHelper.show(error, this.config.getMessage('View.UnitTests.OperationFailed')); }
    finally {
      if (isOperation) {
        this.operation = undefined;
        await this.postMessage({ command: 'UnitTestEditor.operationFinished', operationId });
      }
    }
  }

  private write<T>(message: unknown, action: () => Promise<T>, markClean = true, admission?: ContentFileAdmission): Promise<T> {
    return this.session ? this.session.write(message, action, markClean, false, () => this.savedTestsMatchDisk(), undefined, admission) : action();
  }

  private savedTestsMatchDisk(): boolean {
    try {
      return this.rule.getUnitTests().every(test=>{
        const expected=FileSystemHelper.readContentFileSync(test.getTestExpectationPath());
        if(this.rule instanceof Normalization)return expected===test.getTestExpectation()&&
          FileSystemHelper.readContentFileSync(test.getTestInputDataPath())===test.getTestInputData();
        return test instanceof CorrelationUnitTest && test.matchesSavedScenario(expected);
      });
    } catch { return false; }
  }

  private async assertSavedForRun(message:any):Promise<void>{
    const check=async()=>this.assertFormMatches(message.payload?.tests,'View.Tests.SaveBeforeRun');
    if(this.session)await this.session.readCurrent(message,check);else await check();
  }

  private findDraft(drafts: readonly UnitTestDraft[] | undefined, number: number): UnitTestDraft | undefined {
    return drafts?.find((draft, index) => (draft.number ?? index + 1) === number);
  }

  private draftNumbers(drafts: readonly UnitTestDraft[]): number[] {
    const numbers = drafts.map((draft, index) => draft.number ?? index + 1);
    if (numbers.some(number => !Number.isSafeInteger(number) || number < 1) || new Set(numbers).size !== numbers.length)
      throw new Error('Unit test case IDs must be unique positive integers.');
    return numbers;
  }

  private assertFormMatches(testsData?: UnitTestDraft[],errorKey='View.UnitTests.UpdateUnsaved'): void {
    if (this.runningTests) throw new Error(this.config.getMessage('View.UnitTests.UpdateRunning'));
    if (!testsData) throw new Error(this.config.getMessage('View.UnitTests.UpdateFormMissing'));
    this.draftNumbers(testsData);
    const tests = this.rule.getUnitTests();
    if (tests.length !== testsData.length || tests.some(test =>
      test.getTestInputData() !== this.findDraft(testsData, test.getNumber())?.inputData ||
      // The UI formats JSON; compare its canonical form, not whitespace alone.
      TestScenario.canonical(test.getTestExpectation()) !== TestScenario.canonical(this.findDraft(testsData, test.getNumber())?.expectationData || '')
    )) {
      if(errorKey==='View.Tests.SaveBeforeRun')throw new EditorConflictException(this.config.getMessage(errorKey));
      throw new Error(this.config.getMessage(errorKey));
    }
  }

  private async assertActualIsCurrent(test: BaseUnitTest, token?: string): Promise<void> {
    const recorded = this.actualInputs.get(test.getNumber());
    if (!recorded || recorded.input !== test.getTestInputData() ||
      recorded.ruleCode !== await this.rule.getRuleCode() ||
      recorded.revision !== this.config.getContentRevision() ||
      recorded.environment !== await this.resultEnvironment() ||
      (recorded.token !== undefined && recorded.token !== token))
      throw new Error(this.config.getMessage('View.UnitTests.UpdateStale', test.getNumber()));
  }

  private async resultEnvironment(): Promise<string> {
    const paths = [() => this.config.getTaxonomyFullPath(), () => this.config.getAppendixFullPath(),
      () => this.config.getSiemSdkDirectoryPath()];
    const files = await Promise.all(paths.map(async (getPath) => {
      let file: string;
      try { file = getPath(); } catch { return ['unavailable']; }
      try {
        const stat = await fs.promises.stat(file);
        return [file, stat.size, stat.mtimeMs];
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return [file, 'missing'];
      }
    }));
    return JSON.stringify({ files, mode: this.config.getToolExecutionMode(),
      unitAppendix: this.config.useAppendixInUnitTests?.() ?? true,
      docker: this.config.getWorkspaceConfiguration().get('docker') });
  }

  private async updateAllExpectations(testsData: UnitTestDraft[]): Promise<void> {
    if (!(this.rule instanceof Normalization)) throw new Error(this.config.getMessage('View.UnitTests.UpdateNormalizationOnly'));
    this.assertFormMatches(testsData);
    const tests = this.rule.getUnitTests();
    if (!tests.length) throw new Error(this.config.getMessage('View.UnitTests.UpdateEmpty'));
    const changes = [];
    for (const test of tests) {
      await this.assertActualIsCurrent(test, this.findDraft(testsData, test.getNumber())?.clientResultToken);
      const actual = test.getActualData();
      if (!actual || JSON.parse(actual).normalized === false)
        throw new Error(this.config.getMessage('View.UnitTests.UpdateNotNormalized', test.getNumber()));
      changes.push({ test, next: TestHelper.cleanNormalizationExpectedEvent(actual, test.getTestExpectation(), test.appendixFqdn) });
    }
    // All candidates are checked before any file is changed; source is rechecked on publish.
    await replaceUnitExpectations(changes);
    for (const { test, next } of changes) {
      this.displayedExpectations?.delete(test.getNumber());
      const draft = this.findDraft(testsData, test.getNumber());
      await this._updateTestInWebview({ testNumber: test.getNumber(), expectationData: next, status: TestStatus.Unknown,
        resultInput: draft.inputData, resultExpectation: draft.expectationData, resultToken: draft.clientResultToken,expectationSaved:true });
      test.setStatus(TestStatus.Unknown);
    }
    DialogHelper.showInfo(this.config.getMessage('View.UnitTests.UpdateComplete', changes.length));
  }

  private async updateTestExpectation(testNumber: number, testsData?: UnitTestDraft[]): Promise<void> {
    this.assertFormMatches(testsData);
    const test = this.rule.getUnitTestByNumber(testNumber);
    if (!test) throw new Error(this.config.getMessage('View.UnitTests.UpdateNotFound', testNumber));
    await this.assertActualIsCurrent(test, this.findDraft(testsData, testNumber)?.clientResultToken);
    const actualEvent = test.getActualData();

    if (!actualEvent) {
      DialogHelper.showWarning(this.config.getMessage('View.UnitTests.NoActualEvent'));
      return;
    }

    let testResult: string;

    try {
      // Correlation and enrichment use the same scenario grammar. Validate before mutating.
      if (this.rule instanceof Correlation || this.rule instanceof Enrichment) {
        const scenario = new TestScenario(test.getTestExpectation());
        if (scenario.getSinglePositiveExpectation().cardinality !== '1')
          throw new Error(this.config.getMessage('View.IntegrationTests.Message.ManualCountAssertion'));
        const existingEvent = scenario.getExpectedEvent();
        const expectedEvent = this.rule instanceof Correlation
          ? TestHelper.cleanSortFormatExpectedEventTestCode(actualEvent, existingEvent)
          : TestHelper.cleanGeneratedExpectedEvent(actualEvent, existingEvent);
        testResult = scenario.replaceExpectedEvent(expectedEvent);
      } else if (this.rule instanceof Normalization) {
        testResult = TestHelper.cleanNormalizationExpectedEvent(actualEvent, test.getTestExpectation(), test.appendixFqdn);
      } else {
        throw new Error(this.config.getMessage('View.UnitTests.UpdateUnsupported'));
      }
    } catch (error) {
      ExceptionHelper.show(error, this.config.getMessage('View.UnitTests.UpdateUnchanged'));
      return;
    }

    // Обновляем ожидаемое событие на диске и во вьюшке.
    const previousExpectation = test.getTestExpectation();
    test.setTestExpectation(testResult);
    try {
      // Updating an expectation must not rewrite raw/input files.
      if (this.rule instanceof Normalization)
        await FileSystemHelper.writeContentFileIfChanged(test.getTestExpectationPath(), testResult);
      else await test.save();
    } catch (error) {
      test.setTestExpectation(previousExpectation);
      ExceptionHelper.show(error, this.config.getMessage('View.UnitTests.UpdateSaveFailed'));
      return;
    }
    test.setStatus(TestStatus.Unknown);
    this.displayedExpectations?.delete(testNumber);
    const draft = this.findDraft(testsData, testNumber);
    await this._updateTestInWebview({ testNumber, expectationData: testResult, status: TestStatus.Unknown,
      resultInput: draft.inputData, resultExpectation: draft.expectationData, resultToken: draft.clientResultToken,expectationSaved:true });

    DialogHelper.showInfo(this.config.getMessage('View.UnitTests.ExpectedEventReplacedWithActual'));
  }

  private async documentIsReadyHandler(): Promise<boolean> {
    return this.session ? this.session.read(() => this.publishEditorState()) : this.publishEditorState();
  }

  private renderedSource(test: BaseUnitTest | undefined, draft: string): string {
    if (!test) return draft;
    const rendered = this.displayedExpectations?.get(test.getNumber());
    return rendered && rendered.source === test.getTestExpectation() && rendered.display === draft
      ? rendered.source : draft;
  }

  private async publishEditorState(): Promise<boolean> {
    this.displayedExpectations.clear();
    const tests = [];
    const unitTests = this.rule.getUnitTests();
    const ruleData = await this.rule.getRuleCode();

    const templateTest = unitTests.length ? unitTests[0] : this.rule.createNewUnitTest();
    const defaultInputData = templateTest.getDefaultInputData();
    const defaultExpectationData = templateTest.getDefaultExpectation();

    for (const unitTest of unitTests) {
      const status = unitTest.getStatus();
      const inputData = unitTest.getTestInputData();
      const source = unitTest.getTestExpectation();
      const unrecognizedSource = unitTest instanceof CorrelationUnitTest ? unitTest.getUnrecognizedSource() : undefined;
      const expectationData = TestHelper.formatTestCodeAndEvents(source, EVENT_PRIORITY_FIELDS);
      if (source !== expectationData)
        this.displayedExpectations.set(unitTest.getNumber(), { source, display: expectationData });
      const actualData = unitTest.getActualData();

      tests.push({
        number: unitTest.getNumber(),
        status,
        inputData,
        expectationData,
        unrecognizedSource,
        actualData,
        feedback: status===TestStatus.Unknown?undefined:this.feedback.get(unitTest.getNumber())??unitTestFeedback(unitTest)
      });
    }

    return await this.postMessage({
      command: 'UnitTestEditor.setState',
      payload: {
        ruleType: this.rule instanceof Normalization ? 'normalization' : 'correlation',
        ruleData,
        tests,
        defaultInputData,
        defaultExpectationData,
        reservedTestNumbers: fs.existsSync(this.rule.getTestsPath())
          ? fs.readdirSync(this.rule.getTestsPath()).map(name => /^(?:norm_|raw_|test_)(\d+)\.(?:js|txt|sc)$/.exec(name))
            .filter(Boolean).map(match => Number(match[1])).filter(Number.isSafeInteger)
          : []
      }
    });
  }

  private async validateTableDrafts(testsData: UnitTestDraft[]): Promise<boolean> {
    // NF inputs and expected results are ordinary raw/JSON, not .sc directives.
    if (this.rule instanceof Normalization) return true;
    if (!Array.isArray(testsData)) throw new Error(this.config.getMessage('View.UnitTests.UpdateFormMissing'));
    const numbers = this.draftNumbers(testsData);
    const drafts = testsData.map((draft, index) => ({ number: numbers[index],
      inputData: draft.inputData, expectationData: draft.expectationData }));
    const service = this.getTestTablesService();
    const [inputs, expectations] = await Promise.all([
      service.validateDrafts(drafts.map(draft => ({ number: draft.number, code: draft.inputData }))),
      service.validateDrafts(drafts.map(draft => ({ number: draft.number, code: draft.expectationData })))
    ]);
    // Block indices are local to their pane, not to a concatenated synthetic .sc.
    await this.postMessage({ command: 'UnitTestEditor.tableIssues', payload: { drafts: drafts.map(draft => ({
      ...draft, inputIssues: inputs.find(result => result.number === draft.number)?.issues ?? [],
      expectationIssues: expectations.find(result => result.number === draft.number)?.issues ?? []
    })) } });
    const invalid = [...inputs, ...expectations];
    if (!invalid.length) return true;
    DialogHelper.showWarning(service.validationMessage(invalid));
    return false;
  }

  private async saveTests(testsData: UnitTestDraft[], alreadyValidated = false, admission?: ContentFileAdmission) {
    // Validate the complete draft set before deleting tests or touching any model/file.
    // The guarded message path already completed this preflight before entering session.write.
    if (!alreadyValidated && !await this.validateTableDrafts(testsData)) return false;
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: false
      },
      async (progress) => {
        progress.report({
          message: this.config.getMessage('View.UnitTests.TestsAreSaving')
        });

        try {
          const previous = new Map(this.rule.getUnitTests().map(test => [test.getNumber(), test]));
          const numbers = this.draftNumbers(testsData);
          const tests = testsData.map((testData, index) => {
            const testNumber = numbers[index];
            const old = previous.get(testNumber);
            // Publish a private candidate only after disk Save succeeds. Stable IDs, not
            // array positions, select an existing case; incomplete/unloaded files are not ours.
            const test: BaseUnitTest = old
              ? Object.assign(Object.create(Object.getPrototypeOf(old)), old)
              : this.rule.createNewUnitTest();
            test.setNumber(testNumber);
            test.setRule(this.rule);
            if (!old && [test.getTestInputDataPath(), test.getTestExpectationPath()].some(file => file && fs.existsSync(file)))
              throw new EditorConflictException(`Unit test #${testNumber} already has files on disk. Reload the editor before adding it.`);
            test.setTestInputData(testData.inputData);
            const savedExpectation = this.renderedSource(old, testData.expectationData);
            test.setTestExpectation(savedExpectation);
            if (!old || old.getTestInputData() !== testData.inputData || old.getTestExpectation() !== savedExpectation) {
              test.setActualEvent('');
              test.setStatus(TestStatus.Unknown);
            }
            if (test.command) test.command = { ...test.command, arguments: [test] };
            return test;
          });

          await this.rule.saveUnitTests(tests, admission);
          this.rule.setUnitTests(tests, true);
          for (const [number, rendered] of this.displayedExpectations ?? []) {
            if (!tests.some(test => test.getNumber() === number && test.getTestExpectation() === rendered.source))
              this.displayedExpectations.delete(number);
          }
          for(const number of this.feedback.keys())
            if(!tests.some(test=>test.getNumber()===number&&test.getStatus()!==TestStatus.Unknown))this.feedback.delete(number);

          return true;
        } catch (error) {
          ExceptionHelper.show(
            error,
            `Failed to save unit tests of the "${this.rule.getName()}" rule`
          );
          return false;
        }
      }
    );
  }

  private async runTest(testNumber: number, draft?: UnitTestDraft, observations?: UnitTestResultObservation[]);
  private async runTest(unitTest: BaseUnitTest, draft?: UnitTestDraft, observations?: UnitTestResultObservation[]);
  private async runTest(testOrTestNumber: number | BaseUnitTest, draft?: UnitTestDraft, observations?: UnitTestResultObservation[]) {
    let test;
    let testNumber;
    const isDirectInvocation = !(testOrTestNumber instanceof BaseUnitTest);
    if (isDirectInvocation) TestResultsStore.get(this.config).beginRun();

    if (!isDirectInvocation) {
      test = testOrTestNumber;
      testNumber = test.getNumber();
    } else {
      test = this.rule.getUnitTestByNumber(testOrTestNumber);
      testNumber = testOrTestNumber;
      this.toolBackendErrorShown = false;
    }

    if (!test) {
      DialogHelper.showError(
        this.config.getMessage(
          'View.UnitTests.NoSuchTestForTheRule',
          testNumber,
          this.rule.getName()
        )
      );
      return;
    }

    const input = test.getTestInputData();
    const expectation = test.getTestExpectation();
    const resultBinding = { resultInput: draft?.inputData ?? input,
      resultExpectation: draft?.expectationData ?? expectation, resultToken: draft?.clientResultToken };
    let provenance: { ruleCode: string; revision: number; environment: string };
    const inputsAreCurrent = () => this.rule.getUnitTestByNumber(testNumber) === test &&
      input === test.getTestInputData() && expectation === test.getTestExpectation();
    const runIsCurrent = async () => {
      if (!inputsAreCurrent()) return false;
      if (!provenance) return true;
      try {
        return provenance.ruleCode === await this.rule.getRuleCode() &&
          provenance.revision === this.config.getContentRevision() &&
          provenance.environment === await this.resultEnvironment();
      } catch { return false; }
    };

    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true
      },
      async (progress, cancelToken) => {
        // A hung ecatest/evt-tests used to hold the editor's operation until a window reload.
        const cancellation = new vscode.CancellationTokenSource();
        const stop = () => cancellation.cancel();
        const subscriptions = [cancelToken.onCancellationRequested(stop), this.runCancellation?.token.onCancellationRequested(stop)];
        if (this.runCancellation?.token.isCancellationRequested) stop();
        this.runningTests++;
        let savedResult: SavedTestResultSnapshot;
        let runError: unknown;
        try {
          this.actualInputs.delete(testNumber);
          this.feedback.delete(testNumber);
          test.setActualEvent('');
          test.setOutput('');
          test.setStatus(TestStatus.Unknown);
          await this._updateTestInWebview({ testNumber, actualData: '', feedback:undefined,status: TestStatus.Unknown, ...resultBinding });
          progress.report({
            message: this.config.getMessage('View.UnitTests.TestIsRunning', test.getNumber())
          });

          const runner = this.rule.getUnitTestRunner(this.config);
          const ruleCode = await this.rule.getRuleCode();
          const revision = this.config.getContentRevision();
          const environment = await this.resultEnvironment();
          provenance = { ruleCode, revision, environment };
          savedResult = await captureUnitTestResult(this.config, test);
          const updatedTest = await runner.run(test, { cancellationToken: cancellation.token });
          if (!await runIsCurrent()) {
            updatedTest.setActualEvent('');
            updatedTest.setStatus(TestStatus.Unknown);
          } else if (updatedTest.getActualData()) {
            this.actualInputs.set(testNumber, { input, ruleCode, revision, environment, token: draft?.clientResultToken });
          }

          const feedback=updatedTest.getStatus()===TestStatus.Unknown?undefined:unitTestFeedback(updatedTest);
          if(feedback)this.feedback.set(testNumber,feedback);
          await this._updateTestInWebview({
            testNumber,
            status: updatedTest.getStatus(),
            actualData: updatedTest.getActualData(),
            feedback,
            ...resultBinding
          });
        } catch (error) {
          runError = error;
          const current = await runIsCurrent();
          const status = current ? TestStatus.Failed : TestStatus.Unknown;
          test.setStatus(status);
          // Exceptions/logs are not JSON actuals and must never become Replace input.
          test.setActualEvent('');
          const feedback=current?unitTestFeedback(test,error):undefined;
          if(feedback)this.feedback.set(testNumber,feedback);
          await this._updateTestInWebview({
            testNumber,
            status: status,
            actualData: '',
            feedback,
            ...resultBinding
          });

          // Тест «роняем» сразу: статус выставлен, вебвью обновлено. Интерактивное сообщение
          // об ошибке (в т.ч. диалог с предложением поднять/создать контейнер) показываем ВНЕ
          // прогресса — иначе уведомление «Test is running» висит, пока пользователь не закроет
          // диалог, создавая ложное впечатление, что тест ещё выполняется.
          const isBackendError = ExceptionHelper.isToolBackendUnavailableError(error);
          if (!(isBackendError && this.toolBackendErrorShown)) {
            if (isBackendError) {
              this.toolBackendErrorShown = true;
            }
            void this.reportTestRunError(error);
          }
        } finally {
          if (savedResult) {
            if (observations) observations.push(observeUnitTestResult(test, savedResult, runError));
            else {
              const entry = await completedUnitTestResult(this.config, test, savedResult, runError);
              publishObservedTestResults(this.config, 'unit-editor', [entry], this.rule.getName());
            }
          }
          this.runningTests--;
          for (const subscription of subscriptions) subscription?.dispose();
          cancellation.dispose();
          await this._updateTestInWebview({
            testNumber,
            status: test.getStatus(),
            ...resultBinding
          });
        }
      }
    );
  }

  private async reportTestRunError(error: unknown): Promise<void> {
    const handled = await ExceptionHelper.showToolBackendUnavailableError(error, this.config);
    if (!handled) {
      ExceptionHelper.show(error as Error, this.config.getMessage('View.UnitTests.RunFailed'));
    }
  }

  private async runAllTests(drafts?: UnitTestDraft[]) {
    TestResultsStore.get(this.config).beginRun();
    const tests = this.rule.getUnitTests();
    this.toolBackendErrorShown = false;

    // The whole run holds the output queue: a build started meanwhile waits for the last test
    // instead of slipping in between two of them. The tests' own SDK calls are reentrant inside.
    return runInSharedOutput(this.config, () => vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true
      },
      async (progress, cancelToken) => {
        const observations: UnitTestResultObservation[] = [];
        const cancellation = new vscode.CancellationTokenSource();
        this.runCancellation = cancellation;
        const subscription = cancelToken.onCancellationRequested(() => cancellation.cancel());
        try {
          progress.report({
            message: this.config.getMessage('View.UnitTests.TestsAreRunning', this.rule.getName())
          });

          await runWithConcurrency(tests, 8, test => this.runTest(test, this.findDraft(drafts, test.getNumber()), observations));
        } catch (error) {
          ExceptionHelper.show(
            error,
            `Error while running modular tests of the rule "${this.rule.getName()}"`
          );
        } finally {
          subscription.dispose();
          if (this.runCancellation === cancellation) this.runCancellation = undefined;
          cancellation.dispose();
          const entries = await completedUnitTestResults(this.config, observations);
          publishObservedTestResults(this.config, 'unit-editor', entries, this.rule.getName());
        }
      }
    ));
  }

  private async _updateTestInWebview(payload: {
    testNumber: number;
    status?: 'Unknown' | 'Success' | 'Failed';
    inputData?: string;
    actualData?: string;
    feedback?: UnitTestFeedback;
    expectationData?: string;
    resultInput?: string;
    resultExpectation?: string;
    resultToken?: string;
    expectationSaved?:boolean;
  }): Promise<boolean> {
    return this.postMessage({
      command: 'UnitTestEditor.updateTest',
      payload
    });
  }
}
