import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

import { TestHelper } from '../../helpers/testHelper';
import { DialogHelper } from '../../helpers/dialogHelper';
import { Configuration } from '../configuration';
import { TestStatus } from './testStatus';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { BaseUnitTest } from './baseUnitTest';
import { UnitTestOptions, UnitTestRunner } from './unitTestsRunner';
import { UnitTestOutputParser } from './unitTestOutputParser';
import { SiemjManager } from '../siemj/siemjManager';
import { Log } from '../../extension';
import { XpException } from '../xpException';
import { RegExpHelper } from '../../helpers/regExpHelper';

export class CorrelationUnitTestsRunner implements UnitTestRunner {
  constructor(
    private config: Configuration,
    private _outputParser: UnitTestOutputParser
  ) {}

  public async run(test: BaseUnitTest, options?: UnitTestOptions): Promise<BaseUnitTest> {
    if (!this.config.isKbOpened()) {
      DialogHelper.showError('Не выбрана база знаний');
      return;
    }

    const rule = test.getRule();
    const ruleFilePath = test.getRuleFullPath();

    // const ecaTestParam = `C:\\Tools\\0.22.774\\any\\any\\win\\ecatest.exe`;
    const sdkDirPath = this.config.getSiemSdkDirectoryPath();
    const taxonomyFilePath = this.config.getTaxonomyFullPath();
    const testFilepath = test.getTestExpectationPath();
    const ruleFiltersDirPath = this.config.getRulesDirFiltersByContentRoot(
      rule.getContentRootPath(this.config)
    );

    const manager = new SiemjManager(this.config);
    const output = await manager.withTablesSchema(rule, async (workingDirPath) => {
      const fptDefaults = path.join(workingDirPath, this.config.getCorrelationDefaultsFileName());
      const schemaFilePath = path.join(workingDirPath, this.config.getSchemaFileName());
      const tmpDirPath = path.join(workingDirPath, 'temp');
      await fs.promises.mkdir(tmpDirPath, { recursive: true });
      return this.config
        .getToolRunner()
        .runTool(
          this.config.getEcatestFullPath(),
          [
            '--sdk',
            sdkDirPath,
            '--taxonomy',
            taxonomyFilePath,
            '--temp',
            tmpDirPath,
            '-s',
            ruleFilePath,
            '-c',
            testFilepath,
            '--schema',
            schemaFilePath,
            '--fpta-defaults',
            fptDefaults,
            '--rules-filters',
            ruleFiltersDirPath
          ],
          {
            encoding: 'utf-8',
            outputChannel: this.config.getOutputChannel(),
            cwd: workingDirPath
          }
        );
    });

    if (!output.output) {
      DialogHelper.showError(
        'Не удалось запустить модульные тесты, команда запуска не вернула ожидаемые данные. Проверьте путь до утилит KBT [в настройках расширения](command:workbench.action.openSettings?["xpConfig.kbtBaseDirectory"]).'
      );
      test.setStatus(TestStatus.Unknown);
      return test;
    }

    // Заполняем вывод как есть. Далее он будет обновлен в зависимости от ситуации.
    test.setOutput(output.output);

    // Получаем путь к правилу для которого запускали тест
    const ruleFileUri = vscode.Uri.file(ruleFilePath);

    // Если ничего не ожидали (expect not) и ничего не получили, то все хорошо.
    if (output.output.includes(this.EMPTY_EXPECTED_RESULT)) {
      test.setStatus(TestStatus.Success);
      return test;
    }

    if (output.output.includes(this.SUCCESS_TEST_SUBSTRING)) {
      // Обновление статуса теста.
      test.setStatus(TestStatus.Success);

      // TODO: кажется, лишний метод. Разобраться.
      // const expectedResult = this._outputParser.parseSuccessOutput(output.output);

      // Вывод теста содержит событие, подходящее под expect секцию, поэтому извлекаем его и очищаем, как код теста.
      const jsons = RegExpHelper.parseJsonsFromMultilineString(output.output);
      if (jsons.length != 1) {
        throw new XpException('The actual event could not be parsed');
      }

      const clearedResult = TestHelper.cleanModularTestResult(jsons[0]);

      // Так как тест успешный, то можно сохранить отформатированный результат.
      test.setOutput(clearedResult);

      // Сохраняем фактическое события для последующего обновления ожидаемого.
      test.setActualEvent(clearedResult);

      // Добавляем отформатированный результат в окно вывода.
      Log.debug('\n\nFormatted result:\n' + clearedResult);

      // Очищаем ранее выявленные ошибки, если такие были.
      this.config.getDiagnosticCollection().set(ruleFileUri, []);
      return test;
    }

    test.setStatus(TestStatus.Failed);
    const expectation = test.getTestExpectation();
    const failedOutput = this._outputParser.parseFailedOutput(output.output, expectation);
    if (failedOutput) {
      test.setActualEvent(failedOutput);
      test.setOutput(failedOutput);
    }

    // Парсим ошибки из вывода.
    let diagnostics = this._outputParser.parse(output.output);
    if (diagnostics.length === 0) {
      throw new XpException(
        'Ошибка выполнения теста. [Смотри Output](command:xp.commonCommands.showOutputChannel)'
      );
    }

    // Коррекция вывода.
    const ruleContent = await FileSystemHelper.readContentFile(ruleFilePath);
    diagnostics = TestHelper.correctWhitespaceCharacterFromErrorLines(ruleContent, diagnostics);

    // Выводим ошибки в нативной для VsCode форме.
    this.config.getDiagnosticCollection().set(ruleFileUri, diagnostics);

    return test;
  }

  private readonly SUCCESS_TEST_SUBSTRING = 'SUCCESS!';

  private readonly EMPTY_EXPECTED_RESULT = "You wanted nothing and you've got nothing!";
}
