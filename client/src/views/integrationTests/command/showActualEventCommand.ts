import { readIntegrationOutput } from '../../../models/tests/integrationOutputIdentity';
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

export class ShowActualEventCommand extends Command {
  constructor(private params: IntegrationTestParams) {
    super();
  }

  public async execute(): Promise<boolean> {
    const ruleName = this.params.rule.getName();
    Log.info(
      `Запрошено фактическое событие для теста №${this.params.testNumber} правила ${ruleName}`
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

    // Получаем путь к файлу с фактическим (корреляционным) событием.
    const actualEventsFilePath = integrationResultFilePath(this.params, ruleName);
    if (!actualEventsFilePath) {
      throw new XpException(
        `Результаты интеграционного теста №${this.params.testNumber} правила ${ruleName} не найдены`
      );
    }

    // Событие может прилетать не одно
    const actualEventsString = await readIntegrationOutput(this.params.test.getResultFiles(), actualEventsFilePath, this.params.config);
    if (!actualEventsString) {
      throw new XpException(
        `Фактическое событий интеграционного теста №${this.params.testNumber} правила ${ruleName} пусто`
      );
    }
    const actualEvents = TestHelper.extractEventsFromResultString(
      this.params.config,
      actualEventsString,
      ruleName,
      this.params.test.getNumber()
    );

    // В результаты теста попадают события всех этапов конвейера, показываем только проверяемый этап.
    // Если таких событий нет, показываем все, что отработало.
    let testCondition: string | undefined;
    try { testCondition = integrationViewAssertion(this.params.test.getTestCode()).event; }
    catch { /* Without a reliable stage, display all reported events. */ }
    let stageEvents = TestHelper.filterEventsByExpectedStage(actualEvents, testCondition, ruleName);
    if (stageEvents.length === 0) {
      stageEvents = actualEvents;
    }

    // Очищаем события от технических полей и форматируем для вывода.
    const actualFilteredEvents = TestHelper.cleanJsonlEventFromTechnicalFields(stageEvents).join(
      os.EOL
    );
    const formattedActualEvent = TestHelper.formatTestCodeAndEvents(actualFilteredEvents);

    // Записываем очищенное фактическое значение файл для последующего сравнения
    const actualEventTestFilePath = path.join(
      this.params.tmpDirPath,
      `actualEvents${this.params.testNumber}.json`
    );
    await FileSystemHelper.writeContentFile(actualEventTestFilePath, formattedActualEvent);

    Log.info(`Фактическое событие сохранено в файле по пути ${actualEventTestFilePath}`);

    await VsCodeApiHelper.open(vscode.Uri.file(actualEventTestFilePath));
    return true;
  }
}
