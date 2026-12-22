import * as fs from 'fs';
import * as path from 'path';

import { UnitTestContentEditorViewProvider } from '../../views/unitTestEditor/unitTestEditorViewProvider';
import { BaseUnitTest } from './baseUnitTest';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { Normalization } from '../content/normalization';
import { XpException } from '../xpException';
import { Log } from '../../extension';
import { RuleBaseItem } from '../content/ruleBaseItem';

export class NormalizationUnitTest extends BaseUnitTest {
  public getDefaultExpectation(): string {
    return `{}`;
  }

  public getDefaultInputData(): string {
    return `# Здесь укажи какое сырое событие (одно) ты подаешь на вход правилу нормализации.\n`;
  }

  public static parseFromRuleDirectory(rule: Normalization): NormalizationUnitTest[] {
    const ruleDirectoryFullPath = rule.getDirectoryPath();
    const testsFullPath = path.join(ruleDirectoryFullPath, RuleBaseItem.TESTS_DIRNAME);
    if (!fs.existsSync(testsFullPath)) {
      return [];
    }
    const tests: NormalizationUnitTest[] = [];
    const used = new Set<number>();
    for (const entry of fs.readdirSync(testsFullPath, { withFileTypes: true })) {
      const regex = /^norm_([1-9]\d*)\.js$/.exec(entry.name);
      if (!regex || !entry.isFile() || entry.isSymbolicLink()) continue;
      const f = path.join(testsFullPath, entry.name);
      try {
          const index = Number(regex[1]);
          if (!Number.isSafeInteger(index) || index < 1 || used.has(index)) {
            Log.error(`Invalid or duplicate normalization test number: '${f}'`);
            continue;
          }
          used.add(index);
          const expectedNormalizedEvent = FileSystemHelper.readContentFileSync(f);

          const unitTest = NormalizationUnitTest.create(index, rule);
          unitTest.setTestExpectation(expectedNormalizedEvent);

          const rawEventFileName = `raw_${index}.txt`;
          const rawEventFilePath = path.join(unitTest.getTestsDirPath(), rawEventFileName);
          if (!fs.existsSync(rawEventFilePath) || !fs.lstatSync(rawEventFilePath).isFile() || fs.lstatSync(rawEventFilePath).isSymbolicLink()) {
            Log.error(`Повреждены файлы тестов, не найден файл '${rawEventFilePath}'`);
            continue;
          }

          const rawEvent = FileSystemHelper.readContentFileSync(rawEventFilePath);
          unitTest.setTestInputData(rawEvent);

          unitTest.command = {
            command: UnitTestContentEditorViewProvider.onTestSelectionChangeCommand,
            title: 'ModularTestEditorViewProvider.onTestSelectionChangeCommand',
            arguments: [unitTest]
          };

          tests.push(unitTest);
      } catch (error) {
        Log.error(`Cannot load normalization test '${f}': ${error.message}`);
      }
    }
    return tests.sort((a, b) => a.getNumber() - b.getNumber());
  }

  public static convertFromObject(object: any): NormalizationUnitTest {
    return Object.assign(new NormalizationUnitTest(1), object) as NormalizationUnitTest;
  }

  public static create(number: number, rule: Normalization): NormalizationUnitTest {
    const baseDirFullPath = rule.getDirectoryPath();

    const test = new NormalizationUnitTest(number);
    test.setRule(rule);
    test.setTestExpectation(test.getDefaultExpectation());
    test.setTestInputData(test.getDefaultInputData());

    test.command = {
      command: UnitTestContentEditorViewProvider.onTestSelectionChangeCommand,
      title: 'Open File',
      arguments: [test]
    };
    return test;
  }

  public static createFromExistFile(rule: Normalization): NormalizationUnitTest {
    const baseDirFullPath = rule.getDirectoryPath();
    const testsFullPath = path.join(baseDirFullPath, RuleBaseItem.TESTS_DIRNAME);

    const used = new Set(rule.getUnitTests().map(test => test.getNumber()));
    for (let testNumber = 1; ; testNumber++) {
      if (used.has(testNumber) || fs.existsSync(path.join(testsFullPath, 'raw_' + testNumber + '.txt'))) continue;
      const testFullPath = path.join(testsFullPath, `norm_${testNumber}.js`);
      if (fs.existsSync(testFullPath)) continue;

      const test = new NormalizationUnitTest(testNumber);
      test.setRule(rule);
      test.setTestExpectation(test.getDefaultExpectation());
      test.setTestInputData(test.getDefaultInputData());

      test.command = {
        command: UnitTestContentEditorViewProvider.onTestSelectionChangeCommand,
        title: 'Open File',
        arguments: [test]
      };
      return test;
    }
  }

  public async save(): Promise<void> {
    if (!this.getTestsDirPath()) {
      throw new XpException('Не задан путь для сохранения');
    }

    if (!this.getNumber()) {
      throw new XpException('Для модульного теста не задан порядковый номер');
    }

    await FileSystemHelper.writeContentFileIfChanged(
      this.getTestInputDataPath(),
      this.getTestInputData()
    );

    await FileSystemHelper.writeContentFileIfChanged(
      this.getTestExpectationPath(),
      this.getTestExpectation()
    );
  }

  public getTestExpectationPath(): string {
    return path.join(this.getTestsDirPath(), `norm_${this.getNumber()}.js`);
  }

  public getTestInputDataPath(): string {
    return path.join(this.getTestsDirPath(), `raw_${this.getNumber()}.txt`);
  }

  protected constructor(number = 0) {
    super(number);
  }

}
