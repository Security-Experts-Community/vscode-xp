import { Log } from '../../extension';
import { BaseUnitTest } from './baseUnitTest';
import { NormalizationUnitTest } from './normalizationUnitTest';
import { NormalizationUnitTestsRunner } from './normalizationUnitTestRunner';
import { UnitTestOptions, UNIT_TEST_TIMEOUT_MS } from './unitTestsRunner';
import { ExecutionResult } from '../../helpers/processHelper';

export class NormalizationUnitTestsRunnerViaEvtTests extends NormalizationUnitTestsRunner {
  protected async getNormalizerResult(
    unitTest: BaseUnitTest,
    options?: UnitTestOptions
  ): Promise<ExecutionResult> {
    const normalizationTest = unitTest as NormalizationUnitTest;
    const rule = normalizationTest.getRule();
    Log.info(
      `Запуск теста №${normalizationTest.getNumber()} формулы нормализации '${rule.getName()}' через evt-tests`
    );

    // evt-tests run normalize <formula>
    //   -t <taxonomy>
    //   -e <event>
    //   [-x <appendix>]

    const evtTestsPath = this.config.getEvtTestsFullPath();
    const formulaPath = rule.getFilePath();
    const taxonomyPath = this.config.getTaxonomyFullPath();
    const rawEventPath = normalizationTest.getTestInputDataPath();

    let params = ['run', 'normalize', formulaPath, '-t', taxonomyPath, '-e', rawEventPath];

    const appendixPath = (options?.useAppendix ?? true) ? this.config.getOptionalAppendixFullPath() : undefined;
    if (appendixPath) {
      params = params.concat(['-x', appendixPath]);
    }

    const executeResult = await this.config.getToolRunner().runTool(evtTestsPath, params, {
      encoding: 'utf-8',
      outputChannel: this.config.getOutputChannel(),
      cancellationToken: options?.cancellationToken,
      timeoutMs: UNIT_TEST_TIMEOUT_MS,
      env: { PTSIEM_SDK_ROOT: this.config.getSiemSdkDirectoryPath() }
    });

    Log.debug(`Нормализация тестового события завершена c кодом ${executeResult.exitCode}`);
    if (executeResult.exitCode !== 0) {
      Log.error(`Нормализация тестового события завершена c кодом ${executeResult.exitCode}`);
    }

    return executeResult;
  }
}
