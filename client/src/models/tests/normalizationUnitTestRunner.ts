import * as vscode from 'vscode';

import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { Configuration } from '../configuration';
import { TestStatus } from './testStatus';
import { BaseUnitTest } from './baseUnitTest';
import { SDKUtilitiesWrappers } from '../../tools/sdkUtilitiesWrappers';
import { NormalizationUnitTest } from './normalizationUnitTest';
import { UnitTestOptions, UnitTestRunner } from './unitTestsRunner';
import { UnitTestOutputParser } from './unitTestOutputParser';
import { XpException } from '../xpException';
import { JsHelper } from '../../helpers/jsHelper';
import { EVENT_PRIORITY_FIELDS } from '../../helpers/testHelper';
import { ExecutionResult } from '../../helpers/processHelper';
import { parseSdkTestResult } from './sdkTestResult';
import { isLosslessJsonObject, losslessJsonTruthy, matchesLosslessEventSubset, parseLosslessJson } from '../../helpers/losslessJson';
import { hasLosslessJsonNumbers } from '../../helpers/jsonNumberSafety';
import { publishUnitTestDiagnostics } from './unitTestDiagnostics';
import { normalizationComparableEvent } from './normalizationEventPolicy';
import { eventAssertionFields } from './eventAssertionPolicy';
import { runInSharedOutput } from '../siemj/sharedOutputQueue';
import { Log } from '../../extension';

export class NormalizationUnitTestsRunner implements UnitTestRunner {
  constructor(
    protected config: Configuration,
    protected outputParser: UnitTestOutputParser
  ) {}

  protected async getNormalizerResult(
    unitTest: BaseUnitTest,
    options?: UnitTestOptions
  ): Promise<ExecutionResult> {
    const SDKTools = new SDKUtilitiesWrappers(this.config);
    return SDKTools.testNormalizationResult(unitTest as NormalizationUnitTest, {
      useAppendix: options?.useAppendix ?? true,
      cancellationToken: options?.cancellationToken
    });
  }

  // Unit runs write tmp/<root> and read shared graphs: queue them with builds and other SDK runs
  // (reentrant, so a replay that already holds the queue does not wait).
  public run(unitTest: BaseUnitTest, options?: UnitTestOptions): Promise<BaseUnitTest> {
    return runInSharedOutput(this.config, () => this.runCore(unitTest, options));
  }

  private async runCore(unitTest: BaseUnitTest, options?: UnitTestOptions): Promise<BaseUnitTest> {
    unitTest.setStatus(TestStatus.Unknown);
    unitTest.setActualEvent('');
    unitTest.setOutput('');
    // Нормализатор не переваривает кириллицу в пути
    // 20 May 2024 - 16:36:53.900 | ERROR | normalize | normalizer-cli returned code 1:
    // Terminated due to exception, what(): Can't cast from NIL to DICTIONARY
    // 20 May 2024 - 16:36:53.900 | ERROR | repo_tools | Must exit due to some critical errors!
    // 20 May 2024 - 16:36:53.900 | INFO | repo_tools | Removing temp directory C:\Users\User\AppData\Local\Temp\eXtractionAndProcessing\tmp\packages\240520163653_h_8qhmn5
    const testsDirPath = unitTest.getTestsDirPath();
    if (!FileSystemHelper.isValidPath(unitTest.getTestsDirPath())) {
      throw new XpException(
        `Путь к тесту '${testsDirPath}' содержит недопустимые символы. Для корректной работы необходимо использовать только латинские буквы, цифры и другие корректные для путей символы, исключая пробелы`
      );
    }

    const useAppendix = options?.useAppendix ?? this.config.useAppendixInUnitTests?.() ?? true;
    const cancelled = () => {
      unitTest.setActualEvent('');
      unitTest.setOutput('');
      unitTest.setStatus(TestStatus.Unknown);
      return unitTest;
    };
    if (options?.cancellationToken?.isCancellationRequested) return cancelled();
    const execution = await this.getNormalizerResult(unitTest, { ...options, useAppendix });
    if (options?.cancellationToken?.isCancellationRequested) return cancelled();
    const utilityOutput = execution.output || '';
    unitTest.setOutput(utilityOutput);
    const diagnostics = this.outputParser.parse(utilityOutput);

    // Выводим ошибки в нативной для VsCode форме.
    const rule = unitTest.getRule();
    await publishUnitTestDiagnostics(
      this.config.getDiagnosticCollection(),
      rule.getFilePath(),
      diagnostics
    );

    const result = parseSdkTestResult(execution, 'normalization');
    if (result.kind === 'cancelled' || options?.cancellationToken?.isCancellationRequested)
      return cancelled();
    unitTest.setStatus(TestStatus.Failed);
    if (diagnostics?.some((d) => d.severity === vscode.DiagnosticSeverity.Error)) {
      return unitTest;
    }
    if (result.kind !== 'success') {
      throw new XpException(
        `${result.message}. [Смотри Output](command:xp.commonCommands.showOutputChannel)`
      );
    }
    const actualEvent = result.events[0];

    // Проверяем ожидаемое событие
    let expectationObject: Record<string, unknown> = {};
    try {
      const parsed = parseLosslessJson(unitTest.getTestExpectation());
      if (!isLosslessJsonObject(parsed)) {
        throw new Error('Expected event must be a JSON object');
      }
      expectationObject = parsed;
      if (eventAssertionFields(expectationObject).length) {
        expectationObject = this.clearIrrelevantFields(expectationObject);
      } else expectationObject = {};
    } catch (error) {
      throw new XpException(
        'Ожидаемый результат содержит некорректный JSON. Скорректируйте его и повторите',
        error
      );
    }

    let clearActualEventObject: Record<string, unknown> = {};
    try {
      const actualEventObject = parseLosslessJson(actualEvent);
      if (!isLosslessJsonObject(actualEventObject)) throw new Error('Actual event must be a JSON object');
      // Сохраняем фактическое события для последующего обновления ожидаемого.
      const sortedActualEventObject = JsHelper.sortEventKeys(
        JSON.parse(actualEvent),
        EVENT_PRIORITY_FIELDS
      );
      const actualEventString = JsHelper.formatJsonObject(sortedActualEventObject);
      // Formatting an unsafe JS number would already change the SDK's value.
      unitTest.setActualEvent(hasLosslessJsonNumbers(actualEvent) ? actualEventString : actualEvent);

      clearActualEventObject = normalizationComparableEvent(actualEventObject, losslessJsonTruthy, expectationObject);
    } catch (error) {
      throw new XpException(
        'Возвращенное нормализатором событие не является корректным JSON. Проверьте и скорректируйте входное событие после чего повторите',
        error
      );
    }

    // A Windows-style hostname may be copied to fqdn by the appendix. Equal values
    // are not proof: a formula can explicitly assign both fields on this branch.
    const fqdn = clearActualEventObject['event_src.fqdn'];
    if (useAppendix && typeof fqdn === 'string' && fqdn &&
        fqdn === clearActualEventObject['event_src.hostname'] &&
        !Object.prototype.hasOwnProperty.call(expectationObject, 'event_src.fqdn') &&
        this.config.getOptionalAppendixFullPath?.()) {
      if (options?.cancellationToken?.isCancellationRequested) return cancelled();
      unitTest.appendixFqdn = 'unverified';
      try {
        const control = await this.getNormalizerResult(unitTest, { ...options, useAppendix: false });
        const plain = parseSdkTestResult(control, 'normalization');
        if (plain.kind === 'cancelled' || options?.cancellationToken?.isCancellationRequested) return cancelled();
        if (plain.kind === 'success') {
          const original = JSON.parse(plain.events[0]);
          if (original['event_src.fqdn'] === fqdn) unitTest.appendixFqdn = false;
          else if (original['event_src.fqdn'] == null && original['event_src.hostname'] === fqdn) unitTest.appendixFqdn = true;
        }
      } catch (error) {
        if (error instanceof vscode.CancellationError || options?.cancellationToken?.isCancellationRequested) return cancelled();
        Log.warn('Could not verify the origin of event_src.fqdn without the appendix.', error);
      }
    }

    unitTest.setStatus(
      matchesLosslessEventSubset(expectationObject, clearActualEventObject)
        ? TestStatus.Success
        : TestStatus.Failed
    );

    return unitTest;
  }

  private clearIrrelevantFields(eventObject: Record<string, unknown>): Record<string, unknown> {
    return normalizationComparableEvent(eventObject, losslessJsonTruthy, eventObject);
  }
}
