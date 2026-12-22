import * as fs from 'fs';
import * as path from 'path';

import { TestStatus } from './testStatus';
import { TestScenario } from '../../helpers/testScenario';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { XpException } from '../xpException';
import { RuleBaseItem } from '../content/ruleBaseItem';
import { Configuration } from '../configuration';
import { IResultTestFiles } from '../../helpers/regExpHelper';
import { fingerprintRawEvents, NormalizationProvenance, NormalizationStage } from '../../helpers/normalizationCache';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';
import { pinOwnedRuntimePaths } from '../runtime/ownedRuntime';
import type { IntegrationExecutionTrace } from './integrationExecutionTrace';

// Observational data must not be round-tripped through the editable webview model.
const executionTraces = new WeakMap<IntegrationTest, { trace: IntegrationExecutionTrace; revision: number; inputs: string }>();
const appliedRuns = new WeakMap<IntegrationTest, IntegrationTestRunSnapshot>();

export interface IntegrationTestRunSnapshot {
  readonly test: IntegrationTest;
  readonly number: number;
  readonly ruleDirectoryPath: string;
  readonly inputsFingerprint: string;
  readonly inputRevision: number;
  readonly contentRevision: number;
}

// TODO: вынести общие методы из класс BaseUnitTest.
export class IntegrationTest {
  public setResultFiles(resultFiles: IResultTestFiles): void {
    this._resultFiles = resultFiles;
    pinOwnedRuntimePaths(this, Object.values(resultFiles || {}).filter((value): value is string => typeof value === 'string'));
  }

  public getResultFiles(): IResultTestFiles {
    return this._resultFiles;
  }

  private constructor() {
    //
  }

  public hasSameContent(other: IntegrationTest): boolean {
    return this.getRawEvents() === other.getRawEvents() && this.getTestCode() === other.getTestCode();
  }

  public static updateTestStatus(oldTest: IntegrationTest, newTest: IntegrationTest): void {
    if (oldTest.getNumber() !== newTest.getNumber() || !oldTest.hasSameContent(newTest)) return;
    const oldOwner = oldTest.getRuleDirectoryPath(), newOwner = newTest.getRuleDirectoryPath();
    const canonicalOwner = (owner: string) => process.platform === 'win32' ? path.resolve(owner).toLowerCase() : path.resolve(owner);
    if (!oldOwner || !newOwner || canonicalOwner(oldOwner) === canonicalOwner(newOwner)) {
      newTest._testStatus = oldTest._testStatus;
      newTest._resultContentRevision = oldTest._resultContentRevision;
      newTest._resultInputsFingerprint = oldTest._resultInputsFingerprint;
      newTest.setResultFiles(oldTest._resultFiles);
      newTest._output = oldTest._output;
      newTest._resultIsAssertionFailure = oldTest._resultIsAssertionFailure;
      newTest._replaceable = oldTest._replaceable;
      newTest._lastRunWithoutActual = oldTest._lastRunWithoutActual;
      const trace = executionTraces.get(oldTest);
      if (trace) executionTraces.set(newTest, trace);
    }
  }

  public static parseFromRuleDirectory(ruleDirFullPath: string): IntegrationTest[] {
    const testsDirectoryFullPath = path.join(ruleDirFullPath, RuleBaseItem.TESTS_DIRNAME);

    // Тестов нет.
    if (!fs.existsSync(testsDirectoryFullPath)) {
      return [];
    }

    const tests = fs
      .readdirSync(testsDirectoryFullPath)
      .filter((f) => f.endsWith('.tc'))
      .map((testFileName, index) => {
        // Парсим номер теста, для того чтобы открыть нужный файл с сырыми событиями.
        const parseNumberResult = /^test_conds_([1-9]\d*)\.tc$/.exec(testFileName);
        if (!parseNumberResult || parseNumberResult.length != 2) {
          return;
        }
        const testNumber = Number(parseNumberResult[1]);
        if (!Number.isSafeInteger(testNumber)) throw new XpException('Invalid integration test number.');
        const test = IntegrationTest.create(testNumber, ruleDirFullPath);

        // Получаем файл с содержимым теста
        const testCodeFileName = `test_conds_${testNumber}.tc`;
        const testCodeFilePath = path.join(testsDirectoryFullPath, testCodeFileName);
        if (!fs.existsSync(testCodeFilePath)) {
          throw new XpException(
            Configuration.get().getMessage(
              'View.IntegrationTests.Message.RequiredFileWasNotFound',
              testNumber,
              testCodeFilePath
            )
          );
        }
        const testCodeContent = fs.readFileSync(testCodeFilePath, 'utf8');
        test.setTestCode(testCodeContent);

        // Получаем файл с сырыми событиями.
        const rawEventsFileName = `raw_events_${testNumber}.json`;
        const rawEventsFullPath = path.join(testsDirectoryFullPath, rawEventsFileName);
        if (!fs.existsSync(rawEventsFullPath)) {
          throw new XpException(
            Configuration.get().getMessage(
              'View.IntegrationTests.Message.RequiredFileWasNotFound',
              testNumber,
              rawEventsFullPath
            )
          );
        }
        const rawEvents = fs.readFileSync(rawEventsFullPath, 'utf8');
        test.setRawEvents(rawEvents);

        return test;
        // Проверяем, что все элементы массива имеют нужный тип.
        // Если одного из файлов нет, то элемент массива может быть неопределен
      })
      .filter((item) => {
        return item instanceof IntegrationTest;
      })
      // Сортируем тесты, ибо в противном случае сначала будет 1, потом 10 и т.д.
      .sort((a, b) => a.getNumber() - b.getNumber());

    return tests;
  }

  public static async parseFromRuleDirectoryAsync(ruleDirFullPath: string): Promise<IntegrationTest[]> {
    const testsDirectoryFullPath = path.join(ruleDirFullPath, RuleBaseItem.TESTS_DIRNAME);
    let fileNames: string[];
    try {
      fileNames = await fs.promises.readdir(testsDirectoryFullPath);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const numbers = fileNames.filter((file) => file.endsWith('.tc'))
      .map((file) => /^test_conds_([1-9]\d*)\.tc$/.exec(file))
      .filter((match) => match?.length === 2)
      .map((match) => Number(match[1]));
    if (numbers.some(number => !Number.isSafeInteger(number))) throw new XpException('Invalid integration test number.');
    const tests = new Array<IntegrationTest>(numbers.length);
    const read = async (testNumber: number, file: string): Promise<string> => {
      try {
        return await fs.promises.readFile(file, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') {
          throw new XpException(Configuration.get().getMessage(
            'View.IntegrationTests.Message.RequiredFileWasNotFound', testNumber, file
          ));
        }
        throw error;
      }
    };
    await runWithConcurrency(numbers.map((number, index) => ({ number, index })), 8, async ({ number, index }) => {
      const test = IntegrationTest.create(number, ruleDirFullPath);
      test.setTestCode(await read(number, path.join(testsDirectoryFullPath, `test_conds_${number}.tc`)));
      test.setRawEvents(await read(number, path.join(testsDirectoryFullPath, `raw_events_${number}.json`)));
      tests[index] = test;
    });
    return tests.sort((left, right) => left.getNumber() - right.getNumber());
  }

  public static create(testNumber: number, ruleDirPath?: string): IntegrationTest {
    const test = new IntegrationTest();
    test.setNumber(testNumber);
    test.setRuleDirectoryPath(ruleDirPath);

    // Заполнение тестов пустая строка для возможности сохранения тестов без сырых событий и кода.
    test.setTestCode('');
    test.setRawEvents('');

    return test;
  }

  public static convertFromObject(object: any): IntegrationTest {
    const test = Object.assign(new IntegrationTest(), object) as IntegrationTest;
    test._inputsFingerprint = undefined;
    test.setResultFiles(test._resultFiles);
    return test;
  }

  public setStatus(status: TestStatus, contentRevision?: number): void {
    appliedRuns.delete(this);
    this._testStatus = status;
    this._resultIsAssertionFailure = false;
    this._replaceable = undefined;
    this._lastRunWithoutActual = undefined;
    if (status === TestStatus.Unknown) {
      executionTraces.delete(this);
      this._resultContentRevision = undefined;
      this._resultInputsFingerprint = undefined;
    } else {
      this._resultContentRevision = contentRevision ?? Configuration.get().getContentRevision();
      this._resultInputsFingerprint = this.getResultInputsFingerprint();
    }
  }

  public getStatus(): TestStatus {
    return this._testStatus;
  }

  public hasCurrentResult(contentRevision: number): boolean {
    return this._testStatus === TestStatus.Success &&
      this._resultContentRevision === contentRevision &&
      this._resultInputsFingerprint === this.getResultInputsFingerprint();
  }

  /** Assertion mismatches have usable actual events; compile/backend failures do not. */
  public hasCurrentActualResult(contentRevision: number): boolean {
    return this.hasCurrentResult(contentRevision) ||
      (this._testStatus === TestStatus.Failed && this._resultIsAssertionFailure === true &&
        !!(this._resultFiles?.actualEventsFilePath || this._resultFiles?.detailedReportFilePath) &&
        this._resultContentRevision === contentRevision &&
        this._resultInputsFingerprint === this.getResultInputsFingerprint()) ||
      // After Replace the outcome is pending a rerun, but the same run's events stay replaceable.
      (this._replaceable?.revision === contentRevision &&
        this._replaceable.fingerprint === this.getResultInputsFingerprint());
  }

  /** Why a Replace cannot use the last run; explanation only, never a weaker admission check. */
  public describeActualResult(contentRevision: number): 'usable' | 'not-run' | 'stale' | 'no-actual' {
    if (this.hasCurrentActualResult(contentRevision)) return 'usable';
    // A run for exactly these inputs finished without a usable actual (SDK error, interruption).
    if (this._lastRunWithoutActual?.revision === contentRevision &&
        this._lastRunWithoutActual.fingerprint === this.getResultInputsFingerprint()) return 'no-actual';
    const revision = this._resultContentRevision ?? this._replaceable?.revision ?? this._lastRunWithoutActual?.revision;
    if (revision === undefined) return 'not-run';
    return 'stale';
  }

  public createRunSnapshot(contentRevision: number): IntegrationTestRunSnapshot {
    return Object.freeze({
      test: this,
      number: this._number,
      ruleDirectoryPath: this._ruleDirectoryPath,
      inputsFingerprint: this.getResultInputsFingerprint(),
      inputRevision: this._inputRevision,
      contentRevision
    });
  }

  public matchesRunSnapshot(snapshot: IntegrationTestRunSnapshot, contentRevision: number): boolean {
    return snapshot.test === this && snapshot.number === this._number &&
      snapshot.ruleDirectoryPath === this._ruleDirectoryPath &&
      snapshot.inputsFingerprint === this.getResultInputsFingerprint() &&
      snapshot.inputRevision === this._inputRevision && snapshot.contentRevision === contentRevision;
  }

  public applyRunResult(
    snapshot: IntegrationTestRunSnapshot,
    status: TestStatus,
    contentRevision: number,
    resultFiles?: IResultTestFiles,
    assertionFailure = false
  ): boolean {
    if (!this.matchesRunSnapshot(snapshot, contentRevision)) return false;
    appliedRuns.set(this, snapshot);
    executionTraces.delete(this);
    this._testStatus = status;
    this._resultContentRevision = status === TestStatus.Unknown ? undefined : snapshot.contentRevision;
    this._resultInputsFingerprint = status === TestStatus.Unknown ? undefined : snapshot.inputsFingerprint;
    this.setResultFiles(resultFiles);
    this._resultIsAssertionFailure = status === TestStatus.Failed && assertionFailure;
    this._replaceable = undefined;
    this._lastRunWithoutActual = status === TestStatus.Unknown || (status === TestStatus.Failed && !assertionFailure)
      ? { revision: snapshot.contentRevision, fingerprint: snapshot.inputsFingerprint } : undefined;
    return true;
  }

  /** Called after the runner rechecks the same saved inputs for publication. */
  public refreshVerifiedRunRevision(snapshot: IntegrationTestRunSnapshot, previous: number, current: number): void {
    if (appliedRuns.get(this) !== snapshot) return;
    if (this._resultContentRevision === previous) this._resultContentRevision = current;
    if (this._lastRunWithoutActual?.revision === previous)
      this._lastRunWithoutActual = { ...this._lastRunWithoutActual, revision: current };
  }

  private getResultInputsFingerprint(): string {
    if (this._inputsFingerprint === undefined) {
      this._inputsFingerprint = fingerprintRawEvents(this._rawEvents) + ':' + fingerprintRawEvents(this._testCode);
    }
    return this._inputsFingerprint;
  }

  public setExecutionTrace(trace: IntegrationExecutionTrace, contentRevision: number): void {
    executionTraces.set(this, { trace, revision: contentRevision, inputs: this.getResultInputsFingerprint() });
  }

  public getExecutionTrace(contentRevision: number): IntegrationExecutionTrace | undefined {
    const entry = executionTraces.get(this);
    return entry?.revision === contentRevision && entry.inputs === this.getResultInputsFingerprint() ? entry.trace : undefined;
  }

  public setRuleDirectoryPath(ruleDirectoryPath: string) {
    if (this._ruleDirectoryPath !== ruleDirectoryPath) this.invalidateResults();
    this._ruleDirectoryPath = ruleDirectoryPath;
  }

  public getRuleDirectoryPath() {
    return this._ruleDirectoryPath;
  }

  public getRuleFullPath() {
    // TODO: подходит только для корреляции.
    return path.join(this.getRuleDirectoryPath(), `rule.co`);
  }

  public getTestCodeFilePath(): string {
    return path.join(
      this._ruleDirectoryPath,
      RuleBaseItem.TESTS_DIRNAME,
      `test_conds_${this.getNumber()}.tc`
    );
  }

  public getRawEventsFilePath(): string {
    return path.join(
      this._ruleDirectoryPath,
      RuleBaseItem.TESTS_DIRNAME,
      `raw_events_${this.getNumber()}.json`
    );
  }

  public setOutput(output: string) {
    this._output = output;
  }

  public getOutput() {
    return this._output;
  }

  public async save(): Promise<void> {
    if (!this._number) {
      throw new XpException('Для интеграционного теста не задан порядковый номер');
    }

    if (this._rawEvents == undefined) {
      throw new XpException('Сырые события не заданы');
    }

    if (!this.getRuleDirectoryPath()) {
      throw new XpException('Не задана директория правила');
    }

    if (!fs.existsSync(this._ruleDirectoryPath)) {
      await fs.promises.mkdir(this._ruleDirectoryPath, { recursive: true });
    }

    const testDirectoryPath = path.join(this._ruleDirectoryPath, RuleBaseItem.TESTS_DIRNAME);
    if (!fs.existsSync(testDirectoryPath)) {
      await fs.promises.mkdir(testDirectoryPath, { recursive: true });
    }

    // Если код теста не задан,
    // test_conds_N.tc
    if (this._testCode != undefined) {
      const testFullPath = this.getTestCodeFilePath();
      await FileSystemHelper.writeContentFileIfChanged(testFullPath, this._testCode);
    }

    // raw_events_N.json
    const rawEventFullPath = this.getRawEventsFilePath();
    if (this._rawEvents != undefined) {
      await FileSystemHelper.writeContentFileIfChanged(rawEventFullPath, this._rawEvents);
    }
  }

  public setNumber(number: number): void {
    if (this._number !== number) this.invalidateResults();
    this._number = number;
  }

  public getNumber(): number {
    return this._number;
  }

  public setNormalizedEvents(
    normalizeEvents: string,
    stage: NormalizationStage = 'normalized',
    contextFingerprint?: string
  ): void {
    this._normalizeEvents = normalizeEvents;
    this._normalizationProvenance = normalizeEvents ? {
      rawFingerprint: fingerprintRawEvents(this._rawEvents),
      stage,
      contextFingerprint
    } : undefined;
  }

  public getNormalizedEvents(): string {
    const provenance = this._normalizationProvenance;
    return provenance && provenance.rawFingerprint === fingerprintRawEvents(this._rawEvents)
      ? this._normalizeEvents
      : undefined;
  }

  public getNormalizationStage(): NormalizationStage | undefined {
    return this.getNormalizedEvents() ? this._normalizationProvenance?.stage : undefined;
  }

  public hasCurrentNormalizedEvents(contextFingerprint: string): boolean {
    return this.hasCurrentPreparedEvents(contextFingerprint, ['normalized']);
  }

  /** Callers explicitly choose the pipeline input stages they can execute safely. */
  public hasCurrentPreparedEvents(contextFingerprint: string, allowedStages: readonly NormalizationStage[]): boolean {
    return !!this.getNormalizedEvents() &&
      allowedStages.includes(this.getNormalizationStage()) &&
      this._normalizationProvenance?.contextFingerprint === contextFingerprint;
  }

  public copyNormalizedEventsFrom(test: IntegrationTest): void {
    const sourceRaw = test.getRawEvents();
    const sameText = typeof sourceRaw === 'string' && this._rawEvents === sourceRaw;
    if (!sameText && fingerprintRawEvents(this._rawEvents) !== fingerprintRawEvents(sourceRaw)) return;
    this._normalizeEvents = test.getNormalizedEvents();
    this._normalizationProvenance = test._normalizationProvenance
      ? { ...test._normalizationProvenance }
      : undefined;
  }

  public setRawEvents(rawEvent: string): void {
    if (this._rawEvents === rawEvent) return;
    this._inputsFingerprint = undefined;
    const hadContent = Boolean(this._rawEvents?.trim());
    const hasContent = Boolean(rawEvent?.trim());
    // The fingerprint treats blank text as empty, and no non-blank input
    // canonicalizes to empty. New tests do not need to parse their first raw input.
    if (hadContent !== hasContent ||
        (hadContent && fingerprintRawEvents(this._rawEvents) !== fingerprintRawEvents(rawEvent))) {
      this.setNormalizedEvents('');
      this.invalidateResults();
    }
    this._rawEvents = rawEvent;
  }

  public getRawEvents(): string {
    return this._rawEvents;
  }

  /**
   * Replace edits only the expectation, which does not influence the produced events. Keep the
   * last run's actual result usable then (Update expected followed by Replace and Save), but fall
   * back to a normal invalidating update when anything else (raw-facing inputs, table_list) differs.
   */
  public setReplacedExpectation(testCode: string): void {
    const inputs = (code: string) => {
      try { return TestScenario.canonical(new TestScenario(code).replaceExpectedEvent('{}')); } catch { return undefined; }
    };
    const fingerprint = this.getResultInputsFingerprint();
    // The run (or an earlier replacement of it) that produced usable events for the current inputs.
    const source = this._replaceable?.fingerprint === fingerprint ? this._replaceable.revision
      : (this._testStatus === TestStatus.Success ||
         (this._testStatus === TestStatus.Failed && this._resultIsAssertionFailure)) &&
        this._resultInputsFingerprint === fingerprint ? this._resultContentRevision : undefined;
    const before = inputs(this._testCode), after = inputs(testCode), files = this._resultFiles;
    this.setTestCode(testCode);
    if (source === undefined || before === undefined || before !== after) return;
    // The outcome is pending a rerun (neutral status, no stale failure details), but Replace and
    // Save may still use the same run's events.
    this.setResultFiles(files);
    this._replaceable = { revision: source, fingerprint: this.getResultInputsFingerprint() };
  }

  public setTestCode(testCode: string): void {
    if (this._testCode !== testCode) {
      this._inputsFingerprint = undefined;
      this.invalidateResults();
    }
    this._testCode = testCode;
  }

  private invalidateResults(): void {
    executionTraces.delete(this);
    this._inputRevision++;
    this.setResultFiles(undefined);
    this._testStatus = TestStatus.Unknown;
    this._resultContentRevision = undefined;
    this._resultInputsFingerprint = undefined;
    this._output = undefined;
    this._resultIsAssertionFailure = false;
    this._replaceable = undefined;
    this._lastRunWithoutActual = undefined;
  }

  public getTestCode(): string {
    return this._testCode;
  }

  private _ruleDirectoryPath: string;
  protected _resultFiles: IResultTestFiles;

  protected _number: number;
  protected _rawEvents = '';
  protected _testCode = '';

  protected _normalizeEvents: string;
  protected _normalizationProvenance?: NormalizationProvenance;
  protected _resultContentRevision?: number;
  protected _resultInputsFingerprint?: string;
  protected _resultIsAssertionFailure = false;
  /** Events of a run whose expectation was replaced since (status Unknown until the rerun). */
  protected _replaceable?: { revision: number; fingerprint: string };
  /** A run for these inputs ended without usable actual events (explanation only). */
  protected _lastRunWithoutActual?: { revision: number; fingerprint: string };
  private _inputsFingerprint?: string;
  protected _inputRevision = 0;
  protected _testStatus: TestStatus = TestStatus.Unknown;

  protected _output: string;
}
