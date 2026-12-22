import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

import { TestHelper } from '../../helpers/testHelper';
import { ContentItemStatus } from '../../models/content/ruleBaseItem';
import { DialogHelper } from '../../helpers/dialogHelper';
import { ContentTreeProvider } from '../contentTree/contentTreeProvider';
import { SiemjManager } from '../../models/siemj/siemjManager';
import { XpException } from '../../models/xpException';
import { RunIntegrationTestDialog } from '../runIntegrationDialog';
import { LocalizationEditorViewProvider } from './localizationEditorViewProvider';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { OperationCanceledException } from '../../models/operationCanceledException';
import { RuleCommandParams, ViewCommand } from '../../models/command/command';
import { Localization, LocalizationExample } from '../../models/content/localization';
import { Log } from '../../extension';
import { IntegrationTestRunner } from '../../models/tests/integrationTestRunner';
import { Correlation } from '../../models/content/correlation';
import { Normalization } from '../../models/content/normalization';
import { TestStatus } from '../../models/tests/testStatus';
import { BaseUnitTest } from '../../models/tests/baseUnitTest';
import { IResultTestFiles, RegExpHelper } from '../../helpers/regExpHelper';
import { getIntegrationEventResults } from '../../models/tests/integrationEventResults';
import { IntegrationTest } from '../../models/tests/integrationTest';
import { PerformanceTrace } from '../../helpers/performanceTrace';
import { MetaInfo } from '../../models/metaInfo/metaInfo';
import type { LocalizationQuickCheckIssue } from '../../models/localization/localizationQuickCheck';
import { summarizeLocalizationProblems } from '../diagnostics/localizationProblemSummary';
import { TEST_RECEIVER_IPV4, withTestReceiverContext } from '../../models/tests/testReceiverContext';
import { hasLosslessJsonNumbers } from '../../helpers/jsonNumberSafety';
import { UNSAFE_JSON_NUMBER_MESSAGE } from '../../helpers/losslessJson';

/**
 * Команда выполняющая сборку всех графов: нормализации, агрегации, обогащения и корреляции.
 */
export class CheckLocalizationCommand extends ViewCommand {
  private snapshot?: {revision:number;model:string;files:string};
  private expectationWarnings:string[]=[];
  /** Unit events whose event_src.host came from the test envelope's recv_ipv4, as the appendix does. */
  private receiverSubstituted=0;
  constructor(
    private provider: LocalizationEditorViewProvider,
    private params: RuleCommandParams
  ) {
    super();
  }

  public async execute(): Promise<void> {
    return PerformanceTrace.measure('localization.check', () => this.executeCore(),
      { rule: this.params.rule.getName() });
  }

  private async executeCore(): Promise<void> {
    this.expectationWarnings = [];
    this.receiverSubstituted = 0;
    const localizations = this.params.message.localizations;
    const saved = await PerformanceTrace.measure('localization.save', () =>
      this.provider.saveLocalization(localizations, false, this.params.message));
    if (saved !== true) { this.invalidate(); return; }
    try {
      const quick = await this.provider.quickCheckLocalization(localizations, this.params.message, {saved:true});
      if (quick.stale || !this.provider.isLocalizationCheckCurrent(this.params.message)) { this.invalidate();return; }
      if (quick.issues.some(issue => issue.severity === 'error')) {
        this.params.rule.setStatus(ContentItemStatus.Unverified,
          this.params.config.getMessage('View.Dialogs.LocalizationFailedStatus', quick.issues.filter(issue => issue.severity === 'error').map(issue => issue.message).join('; ')));
        await ContentTreeProvider.refresh(this.params.rule);
        return;
      }
      if (!TestHelper.isTestedLocalizationsRule(this.params.rule)) {
        const message = this.params.config.getMessage('View.Dialogs.LocalizationUnsupportedRule');
        DialogHelper.showInfo(message);
        await this.provider.reportLocalizationRuntime(this.params.message, {status:'unavailable',messages:[message]});
        return;
      }
      const revision = this.params.config.getContentRevision();
      const model = this.modelSnapshot();
      const files = await this.savedFilesSnapshot();
      if (!this.provider.isLocalizationCheckCurrent(this.params.message) || revision !== this.params.config.getContentRevision() || model !== this.modelSnapshot()) { this.invalidate();return; }
      this.snapshot = {revision,model,files};
      this.params.rule.setStatus(ContentItemStatus.Default);
      await ContentTreeProvider.refresh(this.params.rule);
      this.assertCurrent();

      let locExamples: LocalizationExample[] = [];
      if (this.params.rule instanceof Correlation) {
        locExamples = await this.getLocalizationExamplesForCorrelation();
      }

      if (this.params.rule instanceof Normalization) {
        locExamples = await this.getLocalizationExamplesForNormalization();
      }

      this.assertCurrent();
      if (this.snapshot.files !== await this.savedFilesSnapshot()) { this.invalidate();return; }
      this.assertCurrent();
      let runtime: {status:'passed'|'warning'|'failed'|'unavailable';messages:string[];warnings?:string[];notes?:string[]};
      const warningDetails: string[] = [];
      const rowIssues: LocalizationQuickCheckIssue[] = [];

      if (locExamples.length === 0) {
        const message = this.params.config.getMessage('View.Localization.RuntimeNoExamples');
        this.params.rule.setStatus(ContentItemStatus.Unverified, message);
        runtime = {status:'unavailable',messages:[message]};
      } else {
        const isDefaultLocalization = locExamples.some(example => example.inspection
          ? example.inspection.diagnostics.some(diagnostic => diagnostic.status === 'fallback')
          : TestHelper.isDefaultLocalization(example.ruText) || TestHelper.isDefaultLocalization(example.enText));
        // A rejected builder/frontend did not establish branch coverage. Report
        // its actual failure, not an invented list of unmatched criteria.
        const inspectionIncomplete = locExamples.some(example => example.inspection && (
          example.inspection.issues.some(issue => issue.code === 'no-criteria') ||
          example.inspection.diagnostics.some(diagnostic => diagnostic.status === 'sdk-error' ||
            diagnostic.status === 'missing-text' && !diagnostic.localizationId && diagnostic.renderedText === undefined)));
        const notTriggeredLocalizations = inspectionIncomplete ? [] : TestHelper.getNotTriggeredLocalizations(
          this.params.rule.getLocalizations(),
          locExamples
        );
        const examplesWithEmptyFields = locExamples.filter((le) => le.emptyFields.length !== 0);
        const emptyLanguages = [...new Set(locExamples.flatMap(example =>
          ([['RU',example.ruText],['EN',example.enText]] as const).filter(([language,text]) => {
            if (text?.trim()) return false;
            if (!example.inspection) return true;
            const diagnostic = example.inspection.diagnostics.find(value => value.language === language.toLowerCase());
            return diagnostic && diagnostic.status !== 'sdk-error' &&
              (typeof diagnostic.renderedText === 'string' || !!diagnostic.localizationId);
          }).map(([language]) => language)))];
        const entries = this.params.rule.getLocalizations();
        const positions = new Map<string, number[]>();
        entries.forEach((entry, index) => {
          const id = entry.getLocalizationId();
          const indexes = positions.get(id) ?? [];
          indexes.push(index);
          positions.set(id, indexes);
        });
        const problems = summarizeLocalizationProblems(locExamples.flatMap(example => example.inspection?.diagnostics ?? []),
          locExamples.flatMap(example => example.inspection?.issues ?? []), vscode.env.language);
        const details: string[] = [];
        const explainedEmptyLanguages = new Set<string>();
        const sdkErrors = new Map<string, {languages:Set<string>;ids:Set<string>}>();
        for (const problem of problems) {
          if (problem.status === 'sdk-error') {
            const group = sdkErrors.get(problem.message) ?? {languages:new Set<string>(),ids:new Set<string>()};
            if (problem.language) group.languages.add(problem.language.toUpperCase());
            if (problem.localizationId) group.ids.add(problem.localizationId);
            sdkErrors.set(problem.message,group);
            continue;
          }
          const missing = [...new Set(problem.events.flatMap(event => event.missingFields))];
          const explanation = problem.status === 'empty-placeholder'
            ? this.params.config.getMessage('View.Localization.RuntimeEmptyFields', missing.join(', '))
            : problem.status === 'missing-text'
              ? this.params.config.getMessage(problem.events.length
                ? 'View.Dialogs.LocalizationEmptyRenderedError' : 'View.Localization.RuntimeMissingText')
              : problem.status === 'no-criteria'
                ? this.params.config.getMessage('View.Localization.RuntimeNoCriteria') : problem.message;
          if (problem.status === 'missing-text' && problem.events.length && problem.language)
            explainedEmptyLanguages.add(problem.language.toUpperCase());
          const matches = problem.localizationId ? positions.get(problem.localizationId) : undefined;
          if (matches?.length && problem.severity !== 'info') {
            // SDK results identify an id, not a row. Never link an ambiguous id to the first duplicate.
            rowIssues.push({
              code: 'runtime-' + problem.status, severity: problem.severity,
              index: matches.length === 1 ? matches[0] : undefined, localizationId: problem.localizationId,
              target: problem.language === 'ru' || problem.language === 'en' ? problem.language : 'criteria',
              message: problem.status === 'empty-placeholder'
                ? this.params.config.getMessage('View.Localization.RuntimeNoValues') : explanation,
              ...(missing.length ? { missingFields: missing } : {})
            });
            continue;
          }
          const prefix = [problem.language?.toUpperCase(), problem.localizationId].filter(Boolean).join(' · ');
          const detail = prefix ? prefix + ': ' + explanation : explanation;
          details.push(detail);
          if (problem.severity !== 'error') warningDetails.push(detail);
        }
        // One process failure affects both languages; keep it once without
        // changing the underlying per-event/language SDK diagnostics.
        for (const [message,group] of sdkErrors)
          details.push(`${[[...group.languages].join('/'),[...group.ids].join(', ')].filter(Boolean).join(' · ')}: ${message}`);
        // Older/default callers do not have structured SDK markers. Preserve their
        // admission but expose the affected language and fields in the same panel.
        const legacyMissingFields = new Set<string>();
        for (const example of locExamples.filter(example => !example.inspection)) {
          for (const [language,text] of [['RU',example.ruText],['EN',example.enText]])
            if (TestHelper.isDefaultLocalization(text)) details.push(`${language}: ${this.params.config.getMessage('View.Dialogs.LocalizationDefaultError')}`);
          example.emptyFields.forEach(field => legacyMissingFields.add(field));
        }
        if (legacyMissingFields.size) details.push(this.params.config.getMessage(
          'View.Dialogs.LocalizationEmptyFieldsError', [...legacyMissingFields].sort().join(', ')));
        for (const language of emptyLanguages) if (!explainedEmptyLanguages.has(language))
          details.push(language + ': ' + this.params.config.getMessage('View.Dialogs.LocalizationEmptyRenderedError'));

        for (const entry of notTriggeredLocalizations) {
          const index = entries.indexOf(entry);
          rowIssues.push({
            code: 'runtime-not-covered', severity: 'warning', target: 'criteria',
            index: index < 0 ? undefined : index, localizationId: entry.getLocalizationId(),
            message: this.params.config.getMessage('View.Localization.RuntimeNoMatchingEvents')
          });
        }

        const reasons: string[] = [];
        if (isDefaultLocalization) {
          reasons.push(this.params.config.getMessage('View.Dialogs.LocalizationDefaultReason'));
        }
        if (examplesWithEmptyFields.length !== 0) {
          reasons.push(this.params.config.getMessage('View.Dialogs.LocalizationEmptyFieldsReason'));
        }
        if (inspectionIncomplete || emptyLanguages.length || problems.some(problem => problem.severity === 'error')) {
          if (!reasons.length) reasons.push(this.params.config.getMessage(emptyLanguages.length
            ? 'View.Dialogs.LocalizationEmptyRenderedError' : 'View.Dialogs.LocalizationCheckError'));
        }

        if (reasons.length !== 0) {
          this.params.rule.setStatus(
            ContentItemStatus.Unverified,
            this.params.config.getMessage('View.Dialogs.LocalizationFailedStatus', reasons.join(', '))
          );
          runtime = {status:'failed',messages:[...new Set([...reasons,...details])],warnings:warningDetails};
        } else if (notTriggeredLocalizations.length || rowIssues.length || warningDetails.length) {
          this.params.rule.setStatus(ContentItemStatus.VerifiedWithWarnings,
            this.params.config.getMessage('View.Dialogs.LocalizationUntriggeredReason'));
          runtime = {status:'warning',messages:[...new Set(details)],warnings:warningDetails};
        } else {
          this.params.rule.setStatus(
            ContentItemStatus.Verified,
            this.params.config.getMessage('View.Dialogs.LocalizationPassedStatus')
          );
          runtime = {status:'passed',messages:[this.params.config.getMessage('View.Dialogs.LocalizationPassedStatus')]};
        }
      }

      if (quick.complete === false && runtime.status === 'passed')
        this.params.rule.setStatus(ContentItemStatus.VerifiedWithWarnings,
          this.params.config.getMessage('View.Localization.CheckIncomplete'));
      if(this.expectationWarnings.length){
        if(runtime.status==='passed'){
          runtime={status:'warning',messages:[]};
          this.params.rule.setStatus(ContentItemStatus.VerifiedWithWarnings,this.expectationWarnings.join('\n'));
        }
        runtime.messages=[...new Set([...runtime.messages,...this.expectationWarnings])];
        runtime.warnings=[...(runtime.warnings??[]),...this.expectationWarnings];
      }
      if(this.receiverSubstituted){
        // Say where the value came from, otherwise "127.0.0.1" in the examples looks like rule output.
        const note=this.params.config.getMessage('View.Dialogs.LocalizationTestReceiverHost',TEST_RECEIVER_IPV4);
        runtime.messages=[...runtime.messages,note];
        runtime.notes=[note];
      }
      await ContentTreeProvider.refresh(this.params.rule);
      this.assertCurrent();
      this.params.rule.setLocalizationExamples(locExamples);
      await this.provider.reportLocalizationRuntime(this.params.message, { ...runtime, issues: rowIssues });
      this.assertCurrent();
      await this.provider.showLocalizationEditor(this.params.rule, true);
    } catch (error) {
      if (!this.provider.isLocalizationCheckCurrent(this.params.message) || this.snapshot && !this.current()) { this.invalidate();return; }
      if (this.snapshot) {
        try { if (this.snapshot.files !== await this.savedFilesSnapshot() || !this.current()) { this.invalidate();return; } }
        catch { this.invalidate();return; }
      }
      if (error instanceof OperationCanceledException ||
          typeof vscode.CancellationError === 'function' && error instanceof vscode.CancellationError)
        await this.provider.reportLocalizationRuntime(this.params.message, {status:'cancelled',messages:[this.params.config.getMessage('OperationWasAbortedByUser')]});
      else {
        await this.provider.reportLocalizationRuntime(this.params.message, {status:'failed',messages:[error?.message || String(error)]});
        ExceptionHelper.show(error, this.params.config.getMessage('View.Dialogs.LocalizationCheckError'));
      }
      // The provider owns scratch lifetime and waits for all active commands.
    }
  }

  private modelSnapshot(): string {
    return JSON.stringify([this.params.rule.getRuDescription(),this.params.rule.getEnDescription(),
      this.params.rule.getLocalizations().map(localization => [localization.getLocalizationId(),localization.getCriteria(),
        localization.getRuLocalizationText(),localization.getEnLocalizationText()])]);
  }

  /** Exact own-rule inputs only; never scan or index the knowledgebase. */
  private async savedFilesSnapshot(): Promise<string> {
    const directory = this.params.rule.getDirectoryPath();
    const files = [this.params.rule.getFilePath(), path.join(directory,MetaInfo.METAINFO_FILENAME),
      path.join(directory,Localization.LOCALIZATIONS_DIRNAME,Localization.RU_LOCALIZATION_FILENAME),
      path.join(directory,Localization.LOCALIZATIONS_DIRNAME,Localization.EN_LOCALIZATION_FILENAME)];
    try {
      const tests = path.join(directory,'tests');
      for (const entry of await fs.promises.readdir(tests,{withFileTypes:true}))
        if (entry.isFile() && /\.(?:tc|json|txt|js)$/i.test(entry.name)) files.push(path.join(tests,entry.name));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const hash = crypto.createHash('sha256');
    for (const file of files.sort()) {
      hash.update(file+'\0');
      try { const bytes = await fs.promises.readFile(file); hash.update(String(bytes.length)+'\0');hash.update(bytes); }
      catch (error) { if (error.code !== 'ENOENT') throw error;hash.update('missing\0'); }
    }
    return hash.digest('hex');
  }

  private current(): boolean {
    return !this.snapshot || this.provider.isLocalizationCheckCurrent(this.params.message) &&
      this.snapshot.revision === this.params.config.getContentRevision() && this.snapshot.model === this.modelSnapshot();
  }

  private invalidate(): void { this.provider.invalidateLocalizationCheck(this.params.message); }

  private assertCurrent(token?: vscode.CancellationToken): void {
    if (!this.current()) {
      this.invalidate();
      throw new OperationCanceledException(this.params.config.getMessage('OperationWasAbortedByUser'));
    }
    if (token?.isCancellationRequested)
      throw new OperationCanceledException(this.params.config.getMessage('OperationWasAbortedByUser'));
  }

  private async withProgress<T>(action: (progress:vscode.Progress<{message?:string;increment?:number}>,token:vscode.CancellationToken)=>Promise<T>): Promise<T> {
    return await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,cancellable:true}, async(progress,parent) => {
      const cancellation = new vscode.CancellationTokenSource();
      const subscription = parent.onCancellationRequested?.(() => cancellation.cancel());
      const timer = this.snapshot ? setInterval(() => {if (!this.current()) cancellation.cancel();},100) : undefined;
      try {
        if (parent.isCancellationRequested) cancellation.cancel();
        this.assertCurrent(cancellation.token);
        const result = await action(progress,cancellation.token);
        this.assertCurrent(cancellation.token);
        return result;
      } catch (error) {
        // A stopped process can reject before returning its SDK result.
        this.assertCurrent(cancellation.token);
        throw error;
      } finally { clearInterval(timer);subscription?.dispose();cancellation.dispose(); }
    });
  }

  private async getLocalizationExamplesForCorrelation(): Promise<LocalizationExample[]> {
    return this.withProgress(async (progress, token) => {
        const previous = new Map(this.params.rule.getIntegrationTests().map(test => [test.getNumber(), test]));
        const current = await PerformanceTrace.measure('localization.inputs.reload', () =>
          IntegrationTest.parseFromRuleDirectoryAsync(this.params.rule.getDirectoryPath()));
        this.assertCurrent(token);
        if (!current.length) return [];
        for (const test of current) {
          const old = previous.get(test.getNumber());
          if (old) IntegrationTest.updateTestStatus(old, test);
        }
        // The UI add/set helper renumbers tests. SDK filenames may be sparse, so
        // keep the on-disk numbers and their actual-result mappings unchanged.
        this.params.rule.getIntegrationTests().splice(0, this.params.rule.getIntegrationTests().length, ...current);
        const cachedEvents = await PerformanceTrace.measure('localization.events.reuse', () =>
          getIntegrationEventResults(this.params.config, this.params.rule, token));
        this.assertCurrent(token);
        if (cachedEvents) {
          Log.info(`Localization reuses validated SDK events for ${this.params.rule.getName()}; integration replay is skipped.`);
          Log.progress(progress, this.params.config.getMessage('View.Dialogs.LocalizationGeneratingFromEvents'));
          return new SiemjManager(this.params.config, token).buildLocalizationExamples(
            this.params.rule, cachedEvents, this.params.tmpDirPath, {checkLocalizationBranches:true}
          );
        }

        {
          Log.progress(
            progress,
            this.params.config.getMessage('View.ObjectTree.Progress.ContentChecking.GetDependencies', this.params.rule.getName())
          );

          const userDialog = new RunIntegrationTestDialog(this.params.config, {
            tmpFilesPath: this.params.tmpDirPath,
            cancellationToken: token
          });
          const options = await userDialog.getIntegrationTestRunOptionsForSingleRule(
            this.params.rule
          );
          this.assertCurrent(token);
          options.cancellationToken = token;

          Log.progress(
            progress,
            this.params.config.getMessage('View.Dialogs.LocalizationGettingEvents')
          );

          const contentRoot = this.params.rule.getContentRootPath(this.params.config);
          const siemjManager = new SiemjManager(this.params.config, token);
          const configBuilder = siemjManager.getConfigBuilder(contentRoot);

          const testRunner = new IntegrationTestRunner(this.params.config, configBuilder);
          const siemjResult = await testRunner.runOnce(this.params.rule, options);
          this.assertCurrent(token);

          const testRuleFiles = RegExpHelper.getEnrichedCorrTestEventsFileNameNew(
            siemjResult.rawOutput
          );

          for (const test of this.params.rule.getIntegrationTests()) {
            const files = test.getResultFiles();
            if (files) testRuleFiles.set(String(test.getNumber()), files);
          }

          // An assertion mismatch still has real pipeline events. A compile,
          // backend or incomplete run does not and must never reuse old output.
          if (!siemjResult.testsStatus && !this.params.rule.getIntegrationTests().every(test =>
            test.hasCurrentActualResult(this.params.config.getContentRevision()))) {
            throw new XpException(
              this.params.config.getMessage('View.Dialogs.LocalizationIntegrationTestsFailed')
            );
          }
          return this.getLocalization(progress, testRuleFiles, token);
        }
    });
  }

  private async getLocalizationExamplesForNormalization(): Promise<LocalizationExample[]> {
    return this.withProgress(async (progress, token) => {
        // A localization check consumes outputs but must not overwrite another
        // editor's unit-test result or diagnostics before freshness is known.
        const tests = this.params.rule.getUnitTests().map(test =>
          Object.assign(Object.create(Object.getPrototypeOf(test)),test) as BaseUnitTest);
        if (!tests.length) return [];

        const scoped = Object.create(this.params.config);
        const diagnostics = {get:()=>[],set:()=>{}} as unknown as vscode.DiagnosticCollection;
        scoped.getDiagnosticCollection = () => diagnostics;
        const runner = this.params.config.getToolRunner();
        scoped.getToolRunner = () => new Proxy(runner, {get(target,property) {
          const value = Reflect.get(target,property);
          if (typeof value !== 'function') return value;
          if (property !== 'runNormalizer' && property !== 'runTool') return value.bind(target);
          return (...args:unknown[]) => {
            const index = property === 'runTool' ? 2 : 1;
            args[index] = {...(args[index] as object || {}),cancellationToken:token};
            return value.apply(target,args);
          };
        }});
        const originalRunner = this.params.rule.getUnitTestRunner(scoped);
        // Some legacy normalization factories still select Configuration.get().
        // Scope the returned runner too, without changing shared runner classes.
        const testRunner = Object.assign(Object.create(Object.getPrototypeOf(originalRunner)),originalRunner,{config:scoped});
        const testHandler = async (unitTest: BaseUnitTest) => {
          return testRunner.run(unitTest, {
            useAppendix: true,
            cancellationToken: token
          });
        };

        Log.progress(progress, this.params.config.getMessage('View.UnitTests.TestsAreRunning', this.params.rule.getName()));

        const testActualResultStrings: string[] = [];
        for (const test of tests) {
          this.assertCurrent(token);
          // Never let an older model actual satisfy the relaxed assertion gate.
          test.setActualEvent('');
          const testResult = await testHandler(test);
          this.assertCurrent(token);
          const actualDataString = testResult.getActualData();
          if (![TestStatus.Success,TestStatus.Failed].includes(testResult.getStatus()) || !actualDataString?.trim()) {
            throw new XpException(
              this.params.config.getMessage('View.Dialogs.LocalizationUnitTestFailed', test.getNumber())
            );
          }

          if (!hasLosslessJsonNumbers(actualDataString)) throw new XpException(UNSAFE_JSON_NUMBER_MESSAGE);
          const actualDataObject = JSON.parse(actualDataString);
          if(!actualDataObject||typeof actualDataObject!=='object'||Array.isArray(actualDataObject)||actualDataObject.normalized===false)
            throw new XpException(this.params.config.getMessage('View.Dialogs.LocalizationUnitTestFailed',test.getNumber()));
          if(testResult.getStatus()===TestStatus.Failed)this.expectationWarnings.push(
            this.params.config.getMessage('View.Dialogs.LocalizationUnitExpectationsDiffer',test.getNumber()));
          // The KB pipeline normalizes enveloped events and the appendix takes event_src.host from
          // recv_ipv4; a unit raw has no envelope, which used to fail every {event_src.host} template.
          let raw: string | undefined;
          try { raw = await fs.promises.readFile(test.getTestInputDataPath(), 'utf8'); } catch { raw = undefined; }
          const withReceiver = withTestReceiverContext(actualDataObject, raw);
          if (withReceiver) this.receiverSubstituted++;
          const actualDataOneLine = JSON.stringify(withReceiver ?? actualDataObject);
          testActualResultStrings.push(actualDataOneLine);

          // vscode.commands.executeCommand(UnitTestsListViewProvider.refreshCommand);
        }

        Log.progress(
          progress,
          this.params.config.getMessage('View.Dialogs.LocalizationGeneratingExamples', this.params.rule.getName())
        );

        const siemjManager = new SiemjManager(this.params.config, token);
        const locExamples = await siemjManager.buildLocalizationExamples(
          this.params.rule,
          testActualResultStrings,
          this.params.tmpDirPath,
          {checkLocalizationBranches:true}
        );
        return locExamples;
    });
  }

  private async getLocalization(
    progress: vscode.Progress<{ message?: string; increment?: number }>,
    results: Map<string, IResultTestFiles>,
    token?: vscode.CancellationToken
  ): Promise<LocalizationExample[]> {
    Log.progress(
      progress,
      this.params.config.getMessage('View.Dialogs.LocalizationGeneratingFromEvents')
    );

    const siemjManager = new SiemjManager(this.params.config, token);
    const locExamples = await siemjManager.buildLocalizationExamplesFromIntegrationTestResult(
      this.params.rule,
      this.params.tmpDirPath,
      results,
      {checkLocalizationBranches:true}
    );
    return locExamples;
  }

  public static readonly USE_OLD_TESTS_RESULT = 'Использовать';
  public static readonly RESTART_TESTS = 'Повторить';
}
