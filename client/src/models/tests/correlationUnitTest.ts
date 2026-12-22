import * as path from 'path';
import * as fs from 'fs';

import { UnitTestContentEditorViewProvider } from '../../views/unitTestEditor/unitTestEditorViewProvider';
import { BaseUnitTest } from './baseUnitTest';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { RuleBaseItem } from '../content/ruleBaseItem';
import { Correlation } from '../content/correlation';
import { XpException } from '../xpException';
import { Enrichment } from '../content/enrichment';
import { TestHelper } from '../../helpers/testHelper';
import { TestScenario } from '../../helpers/testScenario';

export class CorrelationUnitTest extends BaseUnitTest {
  public getDefaultExpectation(): string {
    if (this._rule instanceof Enrichment) {
      return `# Укажите в expect поля, которые должно заполнить обогащение.\ntable_list default\ntable_list {}\nexpect 1 {}\n`;
    }
    return `# Тут будет твой модульный тест.
# Пример:
## создать для теста временную БД с табличными списками
# table_list default
## ожидаемое заполнение табличных списков
# table_list {"AD_Domain_Controllers":[{"ip":"8.8.8.8","hostname":"dc.contoso.com"}]}
## ожидаеммые события
# expect <число>|not|any {<через запятую пары "поле":"значение">}
    
table_list default
table_list {}
expect 1 {"correlation_name":"${this._rule.getName()}"}\n`;
  }

  public getDefaultInputData(): string {
    const ruleType = this._rule instanceof Enrichment ? 'обогащения' : 'корреляции';
    return `# Здесь укажи какие нормализованные события (одно или несколько) ты подаешь на вход правилу ${ruleType}.\n# События отделяются друг от друга символом новой строки. Каждое их них должно быть записано в строку.\n`;
  }

  public static containsInputData(fileContent: string): boolean {
    const inputData = /(?:^\{.*?\}$)/gms.exec(fileContent);
    if (!inputData || inputData.length === 0) {
      return false;
    }
    return true;
  }

  public static containsExpectation(fileContent: string): boolean {
    const expectation = /(?:^\s*expect\s+(?:\d+|not|any)\s+\{.*?\}$)/gms.exec(fileContent);
    if (!expectation || expectation.length === 0) {
      return false;
    }
    return true;
  }

  public static fixStrings(rulePart: string): string {
    let data = rulePart.replace(/\r/gms, '');
    data = data.replace(/^\s*\n/gms, '');
    data = data.replace(/#(\S)/gms, '# $1');
    return data.trim();
  }

  public static readFromFile(filePath: string, rule: RuleBaseItem): CorrelationUnitTest {
    if (!fs.existsSync(filePath)) {
      throw new XpException(`Невозможно создать тест. Файла ${filePath} нет на диске`);
    }
    const testFileContent = FileSystemHelper.readContentFileSync(filePath);
    const number = Number(/^test_([1-9]\d*)\.sc$/.exec(path.basename(filePath))?.[1]);
    if (!Number.isSafeInteger(number)) throw new XpException('Invalid unit test file name.');
    const unitTest = new CorrelationUnitTest(number);
    unitTest.setRule(rule);

    const scenario = new TestScenario(testFileContent);
    unitTest.setTestInputData(scenario.getInput());
    unitTest.setTestExpectation(scenario.getExpectation());
    unitTest.scenario = scenario;

    unitTest.command = {
      command: UnitTestContentEditorViewProvider.onTestSelectionChangeCommand,
      title: 'ModularTestEditorViewProvider.onTestSelectionChangeCommand',
      arguments: [unitTest]
    };

    return unitTest;
  }

  public static parseFromRuleDirectory(rule: Correlation | Enrichment): CorrelationUnitTest[] {
    const ruleDirectoryFullPath = rule.getDirectoryPath();
    const testsFullPath = path.join(ruleDirectoryFullPath, RuleBaseItem.TESTS_DIRNAME);
    if (!fs.existsSync(testsFullPath)) {
      return [];
    }

    try {
      const tests = fs
        .readdirSync(testsFullPath, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^test_[1-9]\d*\.sc$/.test(entry.name))
        .map(entry => path.join(testsFullPath, entry.name))
        .map((f, _) => {
          return CorrelationUnitTest.readFromFile(f, rule);
        })
        .filter((t): t is CorrelationUnitTest => !!t)
        // Сортируем тесты, ибо в противном случае сначала будет 1, потом 10 и т.д.
        .sort((a, b) => a.getNumber() - b.getNumber());

      return tests;
    } catch (error) {
      throw new XpException('Error parsing unit tests rules', error);
    }
  }

  public static create(rule: RuleBaseItem): CorrelationUnitTest {
    const baseDirFullPath = rule.getDirectoryPath();
    let testsFullPath: string;
    if (baseDirFullPath) {
      testsFullPath = path.join(baseDirFullPath, RuleBaseItem.TESTS_DIRNAME);
    }

    const used = new Set(rule.getUnitTests().map(test => test.getNumber()));
    for (let testNumber = 1; ; testNumber++) {
      if (used.has(testNumber)) continue;
      // Если задан путь к правилу
      if (testsFullPath) {
        const testFullPath = path.join(testsFullPath, `test_${testNumber}.sc`);
        if (fs.existsSync(testFullPath)) continue;
      }

      const test = new CorrelationUnitTest(testNumber);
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
    const prepared = this.prepareSave();
    await FileSystemHelper.writeContentFileIfChanged(prepared.file, prepared.content);
    prepared.commit();
  }

  public copyForRule(rule: RuleBaseItem): CorrelationUnitTest {
    const test = new CorrelationUnitTest(this.getNumber());
    test.setRule(rule);
    test.setTestInputData(this.getTestInputData());
    test.setTestExpectation(this.getTestExpectation());
    if (this.scenario) test.scenario = new TestScenario(this.scenario.source);
    test.setCommand({
      command: UnitTestContentEditorViewProvider.onTestSelectionChangeCommand,
      title: 'Open File',
      arguments: [test]
    });
    return test;
  }

  /** The exact file of a Save, for a caller that publishes several tests as one transaction. */
  public prepareSave(): { file: string; content: string; commit: () => void } {
    if (!this.getTestsDirPath()) {
      throw new XpException('Не задан путь для сохранения');
    }

    if (!this.getNumber()) {
      throw new XpException('Для модульного теста не задан порядковый номер');
    }

    // Модульные тесты корреляций содержат условия и начальные данные в одном файле
    const minifiedTestInput = this.getTestInputData();
    const minifiedTestExpectation = TestHelper.compressTestCode(this.getTestExpectation());

    // A unit test received from the editor can carry a serialized scenario.
    const scenario = this.scenario && new TestScenario(this.scenario.source);
    const fileContent = scenario
      ? scenario.compose(minifiedTestInput, minifiedTestExpectation)
      : minifiedTestInput +
        BaseUnitTest.UNIT_TEST_NEWLINE_SYMBOL +
        BaseUnitTest.UNIT_TEST_NEWLINE_SYMBOL +
        minifiedTestExpectation;
    const filePath = this.getTestExpectationPath();
    return { file: filePath, content: fileContent, commit: () => {
      this.setTestInputData(minifiedTestInput);
      this.setTestExpectation(minifiedTestExpectation);
      this.scenario = new TestScenario(fileContent);
    } };
  }

  constructor(testNumber: number) {
    super(testNumber);
  }

  public getTestExpectationPath(): string {
    return path.join(this.getTestsDirPath(), `test_${this.getNumber()}.sc`);
  }

  public getTestInputDataPath(): string {
    return '';
  }

  private scenario: TestScenario;
}
