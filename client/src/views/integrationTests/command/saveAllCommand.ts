import * as os from 'os';

import { ContentFileAdmission } from '../../../helpers/contentFileAdmission';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { TestHelper } from '../../../helpers/testHelper';
import { Command, RuleCommandParams } from '../../../models/command/command';
import { XpException } from '../../../models/xpException';
import { IntegrationTest } from '../../../models/tests/integrationTest';

export interface SaveAllCommandParams extends RuleCommandParams {
  testNumber: number;
  tests: any[];
  skipUnchanged?: boolean;
}

export class SaveAllCommand extends Command {
  constructor(private params: SaveAllCommandParams) {
    super();
  }

  public async execute(): Promise<boolean> {
    const config = this.params.config;

    // Номер активного теста.
    const activeTestNumberString = this.params.testNumber;
    if (!activeTestNumberString) {
      // TODO: внутренняя ошибка
      throw new XpException(`Не задан номер активного теста`);
    }

    const rule = this.params.rule;
    const oldTests = new Map(rule.getIntegrationTests().map(test => [test.getNumber(), test]));
    const newTests = this.getNewTests(oldTests);

    if (
      this.params.skipUnchanged &&
      newTests.length === oldTests.size &&
      newTests.every(test => {
        const oldTest = oldTests.get(test.getNumber());
        return oldTest && test.hasSameContent(oldTest);
      })
    ) {
      return false;
    }

    const admission = new ContentFileAdmission();
    for (const test of oldTests.values()) {
      admission.plan(test.getTestCodeFilePath(), undefined, Buffer.from(test.getTestCode(), 'utf8'));
      admission.plan(test.getRawEventsFilePath(), undefined, Buffer.from(test.getRawEvents(), 'utf8'));
    }
    // The writer uses the current model's case IDs to distinguish updates from additions.
    await rule.saveIntegrationTests(undefined, newTests, admission);
    rule.setIntegrationTests(newTests);

    DialogHelper.showInfo(
      config.getMessage('View.IntegrationTests.Message.TestsSavedSuccessfully')
    );
    return true;
  }

  private getNewTests(oldTests: ReadonlyMap<number, IntegrationTest>): IntegrationTest[] {
    const seen = new Set<number>();
    return this.params.tests.map((plainTest) => {
      // The legacy webview sends the case ID as a DOM attribute.
      const id = String(plainTest?.number);
      const number = Number(id);
      if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(number) || seen.has(number)) {
        throw new XpException(
          this.params.config.getMessage('View.IntegrationTests.Message.InvalidTestNumbers')
        );
      }
      seen.add(number);

      let rawEvents = plainTest.rawEvents;
      if (typeof rawEvents !== 'string' || !rawEvents.trim()) {
        throw new XpException(
          this.params.config.getMessage(
            'View.IntegrationTests.Message.SaveWithoutRawEvents',
            number
          )
        );
      }

      let testCode = plainTest.testCode;
      if (typeof testCode !== 'string' || !testCode) {
        throw new XpException(
          this.params.config.getMessage(
            'View.IntegrationTests.Message.SaveWithoutTestCode',
            number
          )
        );
      }

      const newTest = IntegrationTest.create(number, this.params.rule.getDirectoryPath());
      const oldTest = oldTests.get(number);

      // Из textarea новые строки только \n, поэтому надо их поправить под систему.
      rawEvents = this.normalizeLineEndings(rawEvents).replace(/(?<!\\)\n/gm, os.EOL);
      if (oldTest && this.areTextContentsEqual(rawEvents, oldTest.getRawEvents())) {
        rawEvents = oldTest.getRawEvents();
      }
      newTest.setRawEvents(rawEvents);

      // Проверяем наличие проверки ожидаемых событий
      if (
        !/(\bexpect\b\s+(\d+|not|any))|(\bexpect\b\s+\btable_list\b)\s+{[\s\S]*?}$/gm.test(testCode)
      ) {
        throw new XpException(
          this.params.config.getMessage('View.IntegrationTests.Message.InvalidTestCode', number)
        );
      }

      // Из textarea новые строки только \n, поэтому надо их поправить под систему.
      testCode = this.normalizeLineEndings(testCode).replace(/(?<!\\)\n/gm, os.EOL);
      let compressedCode: string;
      try {
        compressedCode = TestHelper.compressTestCode(testCode);
      } catch (error) {
        throw new XpException(
          this.params.config.getMessage('View.IntegrationTests.Message.InvalidJsonInTestCode'),
          error
        );
      }

      // Редактор сортирует поля JSON и меняет отступы. Сравниваем с тем,
      // что показали пользователю, а для записи оставляем исходный текст.
      if (
        oldTest &&
        this.areTestCodesSemanticallyEqual(
          compressedCode,
          TestHelper.formatTestCodeAndEvents(oldTest.getTestCode())
        )
      ) {
        compressedCode = oldTest.getTestCode();
      }
      newTest.setTestCode(compressedCode);

      if (oldTest) {
        newTest.copyNormalizedEventsFrom(oldTest);
        IntegrationTest.updateTestStatus(oldTest, newTest);
      }

      return newTest;
    });
  }

  private areTextContentsEqual(left?: string, right?: string): boolean {
    return this.normalizeLineEndings(left) === this.normalizeLineEndings(right);
  }

  private areTestCodesSemanticallyEqual(left?: string, right?: string): boolean {
    if (!left || !right) {
      return left === right;
    }

    return (
      this.normalizeLineEndings(TestHelper.compressTestCode(left)) ===
      this.normalizeLineEndings(TestHelper.compressTestCode(right))
    );
  }

  private normalizeLineEndings(value?: string): string {
    return (value ?? '').replace(/\r\n/g, '\n');
  }
}
