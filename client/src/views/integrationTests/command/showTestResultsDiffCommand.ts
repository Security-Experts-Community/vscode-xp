import { readIntegrationOutput } from '../../../models/tests/integrationOutputIdentity';
import { integrationCountLabel } from '../../../models/tests/testResultPresentation';
import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

import { Command, IntegrationTestParams } from '../../../models/command/command';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { integrationViewAssertion } from './integrationViewAssertion';
import { integrationResultFilePath } from './integrationResultFile';
import { TestHelper } from '../../../helpers/testHelper';
import { XpException } from '../../../models/xpException';
import { Log } from '../../../extension';
import { VsCodeApiHelper } from '../../../helpers/vsCodeApiHelper';
import { hasLosslessJsonNumbers } from '../../../helpers/jsonNumberSafety';
import { parseLosslessJson, stringifyLosslessJson } from '../../../helpers/losslessJson';

export class ShowTestResultsDiffCommand extends Command {
  constructor(private params: IntegrationTestParams) {
    super();
  }

  public async execute(): Promise<boolean> {
    const ruleName = this.params.rule.getName();
    Log.info(
      `Запрошено сравнение фактического и ожидаемого события правила ${ruleName} теста №${this.params.testNumber}`
    );

    // Получаем ожидаемое событие.
    const tests = this.params.rule.getIntegrationTests();
    const matches = tests.filter(test => test.getNumber() === this.params.testNumber);
    if (matches.length !== 1 || matches[0] !== this.params.test) {
      // TODO: внутренняя ошибка
      DialogHelper.showError(
        `Запрашиваемый интеграционный тест №${this.params.testNumber} правила ${ruleName} не найден`
      );
      return;
    }

    if (!fs.existsSync(this.params.tmpDirPath)) {
      DialogHelper.showError(
        this.params.config.getMessage('View.IntegrationTests.Message.NoTestResultFound')
      );
      return;
    }

    const currTest = matches[0];

    // Условие теста задает, какое именно событие проверяется, поэтому по нему же отбираем фактические.
    let condition: ReturnType<typeof integrationViewAssertion>;
    try { condition = integrationViewAssertion(currTest.getTestCode()); }
    catch (error) {
      throw new XpException(
        'Из ожидаемого события тест №' + currTest.getNumber() + ' не удалось получить JSON. Проверьте его корректность и повторите',
        error
      );
    }
    if (condition.compound) {
      DialogHelper.showError(vscode.env.language.startsWith('ru')
        ? 'У теста несколько условий или проверка таблицы. Откройте полный результат вместо сравнения одного события.'
        : 'This test has multiple assertions or a table assertion. Open the full result to review all conditions.');
      return;
    }
    const testCondition = condition.event;

    let expectedEvent = '';
    if (!condition.negative) {
      expectedEvent = testCondition;
      if (!expectedEvent) {
        // TODO: внутренняя ошибка?
        DialogHelper.showError(
          `Ожидаемое событий интеграционного теста №${this.params.testNumber} правила ${ruleName} пусто`
        );
        return;
      }
    } else {
      // Если не ожидаем событие, а получили его. Тогда хочется увидеть что мы получили, поэтому задаем заглушку для отсутствующего ожидаемого.
      expectedEvent = '{}';
    }

    let expectedKeys: string[] = [];
    try {
      // Список сработавших правил обогащения не сравниваем, поэтому убираем его из обоих событий.
      const expectedEventObject = TestHelper.removeKeys(parseLosslessJson(expectedEvent) as Record<string, unknown>, [
        TestHelper.APPLIED_ENRICHMENT_RULES_FIELD
      ]);
      expectedEvent = stringifyLosslessJson(expectedEventObject);
      expectedKeys = Object.keys(expectedEventObject);
    } catch (error) {
      throw new XpException(
        `Из ожидаемого события тест №${currTest.getNumber()} не удалось получить JSON. Проверьте его корректность и повторите`,
        error
      );
    }

    const formattedExpectedEvent = TestHelper.formatTestCodeAndEvents(expectedEvent.trim());

    // Записываем ожидаемое фактическое значение файл для последующего сравнения
    const expectedEventTestFilePath = path.join(
      this.params.tmpDirPath,
      `expectedEvents_${this.params.testNumber}.json`
    );
    await FileSystemHelper.writeContentFile(expectedEventTestFilePath, formattedExpectedEvent);

    // Получаем фактическое событие.

    const actualEventsFilePath = integrationResultFilePath(this.params, ruleName);

    if (!actualEventsFilePath) {
      throw new XpException(
        `Результаты интеграционного теста №${this.params.testNumber} правила ${ruleName} не найдены`
      );
    }

    // Событие может прилетать не одно
    const actualEventsString = await readIntegrationOutput(this.params.test.getResultFiles(), actualEventsFilePath, this.params.config);

    const actualEvents = TestHelper.extractEventsFromResultString(
      this.params.config,
      actualEventsString,
      ruleName,
      this.params.testNumber
    );

    if (!actualEvents?.length) {
      throw new XpException(
        `Фактическое событий интеграционного теста №${this.params.testNumber} правила ${ruleName} пусто`
      );
    }

    // В результаты теста попадают события всех этапов конвейера, показываем только проверяемый этап.
    // Если таких событий нет, показываем все, что отработало.
    let actualFilteredEvents = TestHelper.filterEventsByExpectedStage(
      actualEvents,
      testCondition,
      ruleName
    );
    if (actualFilteredEvents.length === 0) {
      actualFilteredEvents = actualEvents;
    }

    // Если мы не получили сработки нашей корреляции, тогда покажем те события, который отработали.
    let formattedActualEvent = '';
    if (actualFilteredEvents.length !== 0) {
      // Исключаем поля, которых нет в ожидаемом, чтобы сравнение было репрезентативным.
      if (expectedKeys.length !== 0 && actualFilteredEvents.every(hasLosslessJsonNumbers)) {
        actualFilteredEvents = actualFilteredEvents
          .map((arl) => JSON.parse(arl))
          .sort((a, b) => {
            if (a?.correlation_type === 'subrule' && b?.correlation_type !== 'subrule') {
              return 1;
            }
            return -1;
          })
          .map((aro) => TestHelper.removeAnotherObjectKeys(aro, expectedKeys))
          .map((aro) => JSON.stringify(aro));
      }
    }

    // Помимо форматирование их требуется почистить от технических полей.
    const testEvents = TestHelper.cleanJsonlEventFromTechnicalFields(actualFilteredEvents)
      .map((e) => TestHelper.removeFieldsFromJsonl(e, TestHelper.APPLIED_ENRICHMENT_RULES_FIELD))
      .join(os.EOL);
    formattedActualEvent = TestHelper.formatTestCodeAndEvents(testEvents);

    // Записываем очищенное фактическое значение файл для последующего сравнения
    const actualEventTestFilePath = path.join(
      this.params.tmpDirPath,
      `actualEvents${this.params.testNumber}.json`
    );
    await FileSystemHelper.writeContentFile(actualEventTestFilePath, formattedActualEvent);

    Log.info(
      `Фактическое событие сохранено в файле по пути ${actualEventTestFilePath}, ожидаемое - ${expectedEventTestFilePath}`
    );

    const count = integrationCountLabel(currTest.getOutput?.(), vscode.env.language);
    const title = vscode.env.language.startsWith('ru')
      ? 'Фактическое и ожидаемое события теста №' + this.params.testNumber
      : 'Actual and expected events of test #' + this.params.testNumber;
    await VsCodeApiHelper.showDifferencesBetweenTwoFiles(
      vscode.Uri.file(actualEventTestFilePath),
      vscode.Uri.file(expectedEventTestFilePath),
      count ? title + ' - ' + count : title
    );
    return true;
  }
}
