import { missingAggregate } from '../../../models/tests/aggregateHash';
import { integrationSourcesMatch, readIntegrationOutput } from '../../../models/tests/integrationOutputIdentity';
import { matchesEnrichmentStage, eventAssertionFields } from '../../../models/tests/eventAssertionPolicy';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

import { IntegrationTestParams } from '../../../models/command/command';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { RegExpHelper } from '../../../helpers/regExpHelper';
import { TestHelper } from '../../../helpers/testHelper';
import { XpException } from '../../../models/xpException';
import { FileSystemException } from '../../../models/fileSystemException';
import { FastTest } from '../../../models/tests/fastTest';
import { TestStatus } from '../../../models/tests/testStatus';
import { IntegrationTestEditorViewProvider } from '../integrationTestEditorViewProvider';
import { JsHelper } from '../../../helpers/jsHelper';
import { Correlation } from '../../../models/content/correlation';
import { Enrichment } from '../../../models/content/enrichment';
import { TestScenario } from '../../../helpers/testScenario';
import { getNormalizationCacheContext } from '../../../helpers/normalizationCache';
import { Aggregation } from '../../../models/content/aggregation';
import { hasLosslessJsonNumbers } from '../../../helpers/jsonNumberSafety';
import { captureIntegrationInputDiskSnapshot } from '../../../models/tests/integrationInputDiskSnapshot';

/** UI language for messages that previously existed only in Russian. */
const tr = (ru: string, en: string): string => vscode.env.language.startsWith('ru') ? ru : en;

/**
 * Ожидаемое событие и число его сработок для секции expect.
 */
interface ExpectedEvent {
  event: string;
  eventsCount: number;
}

export interface ExpectedEventUpdateOptions {
  /** Called before the backend model or frontend is changed; errors leave the draft untouched. */
  persist?: (testCode: string, verifyBeforeCommit?: () => Promise<void>) => Promise<void>;
  resultRawEvents?: string;
  resultTestCode?: string;
  requestToken?: string;
  canPublish?: () => boolean;
}

// TODO: вынести под общий интерфейс провайдеров
export class GetExpectedEventCommand {
  constructor(private params: IntegrationTestParams, private readonly expectedRuleCode?: string) {}

  public async execute(
    viewProvider: IntegrationTestEditorViewProvider,
    testNumber: number,
    options: ExpectedEventUpdateOptions = {}
  ): Promise<boolean> {
    const guard: { verify?: () => Promise<void> } = {};
    const testWithNewTestCode = await this.generateTestCode(guard);
    if (!testWithNewTestCode) {
      return false;
    }

    if (options.canPublish && !options.canPublish()) return false;
    if (options.persist) {
      await options.persist(TestHelper.compressTestCodePreservingLayout(testWithNewTestCode), guard.verify);
      // A committed disk change remains real even if its panel closes before the UI acknowledgement.
      this.params.test.setReplacedExpectation(TestHelper.compressTestCodePreservingLayout(testWithNewTestCode));
    }
    if (options.canPublish && !options.canPublish()) return false;
    if (!options.persist && guard.verify) {
      await guard.verify();
      if (options.canPublish && !options.canPublish()) return false;
    }
    const published = await viewProvider.updateTestCode(testWithNewTestCode, testNumber, {
      resultRawEvents: options.resultRawEvents,
      resultTestCode: options.resultTestCode,
      requestToken: options.requestToken,
      expectationSaved: !!options.persist
    });
    if (published === false || options.canPublish && !options.canPublish()) return false;
    if (!options.persist) this.params.test.setReplacedExpectation(TestHelper.compressTestCodePreservingLayout(testWithNewTestCode));

    DialogHelper.showInfo(
      this.params.config.getMessage(
        options.persist ? 'View.IntegrationTests.Message.ExpectedEventWasSaved' :
          'View.IntegrationTests.Message.ExpectedEventWasSuccessfullyUpdated'
      )
    );
    return true;
  }

  private async generateTestCode(guard: { verify?: () => Promise<void> } = {}): Promise<string> {
    const currentTestCode = this.params.test.getTestCode();
    const scenario = new TestScenario(currentTestCode);
    // Refuse ambiguity/negative assertions before running a tool or changing the model.
    const existingExpectedEvent = scenario.getExpectedEvent();
    if(scenario.getSinglePositiveExpectation().cardinality!=='1')
      throw new XpException(this.params.config.getMessage('View.IntegrationTests.Message.ManualCountAssertion'));
    const snapshot = this.params.test.createRunSnapshot(this.params.config.getContentRevision());
    const ruleCode = await this.params.rule.getRuleCode();
    // The backend captured this before editor admission. A disk save between
    // admission and generation must not relabel an older actual result as new.
    if(this.expectedRuleCode!==undefined&&ruleCode!==this.expectedRuleCode)throw this.staleReplacement();
    const canExecutePreparedInput = this.params.rule instanceof Correlation &&
      !TestHelper.isRuleCodeContainsSubrules(ruleCode);
    let expectedEvent: ExpectedEvent;
    let savedInputs: string;
    const pair = this.params.test.getResultFiles?.();
    let preparedContext: string | undefined;
    // Prefer a real final pipeline result: it can include post-correlation enrichment.
    // A prepared event is only INPUT for a new single-rule SDK execution, never its result.
    if (this.params.test.hasCurrentActualResult(this.params.config.getContentRevision())) {
      savedInputs = await captureIntegrationInputDiskSnapshot(this.params.rule, [snapshot],
        { allowUnselectedCases: true, ignoreExpectation: true });
      expectedEvent = await this.getExpectedEventForIntegrationTestResult();
    } else {
      let context: string | undefined;
      if (canExecutePreparedInput && this.params.test.getNormalizationStage()) {
        context = await getNormalizationCacheContext(this.params.config, this.params.rule);
      }
      if (context && this.params.test.hasCurrentPreparedEvents(context, ['normalized', 'enriched'])) {
        savedInputs = await captureIntegrationInputDiskSnapshot(this.params.rule, [snapshot],
          { allowUnselectedCases: true, ignoreExpectation: true });
        expectedEvent = { event: await this.getExpectedEventFromEcatest(), eventsCount: 1 };
        preparedContext = context;
        if (context !== await getNormalizationCacheContext(this.params.config, this.params.rule))
          throw this.staleReplacement();
      } else {
        if (canExecutePreparedInput) {
          // Say why the last run is not usable instead of always asking for a run the user just did.
          const state = this.params.test.describeActualResult(this.params.config.getContentRevision());
          const key = state === 'stale' ? 'View.IntegrationTests.Message.ResultStaleBeforeUpdate'
            : state === 'no-actual' ? 'View.IntegrationTests.Message.NoActualBeforeUpdate'
              : 'View.IntegrationTests.Message.NormalizeOrRunBeforeUpdate';
          throw new XpException(this.params.config.getMessage(key));
        }
        expectedEvent = await this.getExpectedEventForIntegrationTestResult();
      }
    }

    if (!expectedEvent?.event) {
      return;
    }

    const currentRuleCode = await this.params.rule.getRuleCode();
    let currentInputs: string;
    try {
      currentInputs = await captureIntegrationInputDiskSnapshot(this.params.rule, [snapshot],
        { allowUnselectedCases: true, ignoreExpectation: true });
    } catch { throw this.staleReplacement(); }
    if (!this.params.test.matchesRunSnapshot(snapshot, this.params.config.getContentRevision()) ||
        this.params.rule.getIntegrationTests().find(test => test.getNumber() === snapshot.number) !== this.params.test ||
        ruleCode !== currentRuleCode || savedInputs !== currentInputs)
      throw this.staleReplacement();

    // Очищаем код от технических полей, форматируем и заменяем код теста на новый с сохранением комментариев.
    const absent = missingAggregate(JSON.parse(existingExpectedEvent), JSON.parse(expectedEvent.event));
    if (absent) throw new XpException(tr(
      'В событии нет поля ' + absent + '. Ожидание сохранено.',
      'The event has no ' + absent + ' field. The expectation was kept.'
    ));
    const newExpectedEvent = TestHelper.cleanSortFormatExpectedEventTestCode(
      expectedEvent.event,
      existingExpectedEvent,
      'existing'
    );
    // The dependency can change after the run but before a delayed watcher
    // notification. Check the original scope immediately before publishing.
    guard.verify = async () => {
      const { test, config, rule } = this.params;
      if (preparedContext ? preparedContext !== await getNormalizationCacheContext(config, rule)
          : !await integrationSourcesMatch(pair)) throw this.staleReplacement();
      let inputs: string;
      try {
        inputs = await captureIntegrationInputDiskSnapshot(rule, [snapshot],
          { allowUnselectedCases: true, ignoreExpectation: true });
      } catch { throw this.staleReplacement(); }
      if (inputs !== savedInputs || ruleCode !== await rule.getRuleCode() ||
          !test.matchesRunSnapshot(snapshot, config.getContentRevision()) ||
          !preparedContext && test.getResultFiles?.() !== pair ||
          rule.getIntegrationTests().find(candidate => candidate.getNumber() === snapshot.number) !== test)
        throw this.staleReplacement();
    };
    const resultTestCode = scenario.replaceExpectedEvent(newExpectedEvent);

    return resultTestCode;
  }

  private staleReplacement(): XpException {
    return new XpException(tr('Входные данные или исходные файлы изменились во время получения ожидаемого события. ' +
      'Повторите нормализацию или интеграционный тест. Ожидание не изменено.',
      'Inputs or source files changed while the expected event was being obtained. ' +
      'Repeat normalization or the integration test. The expectation remains unchanged.'));
  }

  /**
   * Получает ожидаемое событие из результатов ecatest. Работает с простыми правилами без subrules. Требует наличия нормализованных событий.
   * @returns ожидаемое событие
   */
  private async getExpectedEventFromEcatest() {
    let integrationTestSimplifiedContent = '';
    let normalizedEvents = '';
    try {
      normalizedEvents = this.params.test.getNormalizedEvents();
      if (!normalizedEvents) {
        throw new XpException(
          tr('Нормализуйте сырые события перед запуском быстрого теста. Требуется хотя бы одно нормализованное событие.',
            'Normalize the raw events before running the quick test. At least one normalized event is required.')
        );
      }

      // Временно создать модульный тест путем добавления к интеграционному нормализованного события в конец файла.
      // Убираем фильтр по полям в тесте, так как в модульном тесте нет обогащения, поэтому проверяем только сработку теста.
      const integrationTestContent = this.params.test.getTestCode();

      integrationTestSimplifiedContent = new TestScenario(integrationTestContent).replaceExpectedEvent('{}');
    } catch (error) {
      DialogHelper.showError(tr('Не удалось подготовить условия для получения ожидаемого события', 'Could not prepare the expected-event request'), error);
      return;
    }

    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: false,
        title: tr(`Получение ожидаемого события для теста №${this.params.test.getNumber()}`, `Obtaining the expected event for test #${this.params.test.getNumber()}`)
      },
      async (progress) => {
        const expectDirective = new TestScenario(integrationTestSimplifiedContent).getSinglePositiveExpectation();
        const inputSection = integrationTestSimplifiedContent
          .slice(0, expectDirective.start)
          .trimEnd();
        const remainingScenario = integrationTestSimplifiedContent.slice(expectDirective.start);
        const modularTestContent = `${inputSection}\n${normalizedEvents}\n\n${remainingScenario}`;
        const modularTestContentForRunner = TestHelper.compressTestCode(modularTestContent);

        // Сохраняем модульный тест во временный файл.
        const rootPath = this.params.config.getRootByPath(this.params.test.getRuleDirectoryPath());
        const rootFolder = path.basename(rootPath);
        const randTmpPath = this.params.config.getRandTmpSubDirectoryPath(rootFolder);
        await fs.promises.mkdir(randTmpPath, { recursive: true });
        try {
          const fastTestFilePath = path.join(
            randTmpPath,
            GetExpectedEventCommand.EXPECT_EVENT_FILENAME
          );
          await FileSystemHelper.writeContentFile(fastTestFilePath, modularTestContentForRunner);

          // Создаем временный модульный тест для быстрого тестирования.
          const fastTest = new FastTest(this.params.test.getNumber());
          fastTest.setTestExpectationPath(fastTestFilePath);
          fastTest.setRule(this.params.rule);

          // Специальный тест быстрого теста.
          const testRunner = this.params.rule.getUnitTestRunner(this.params.config);
          const resultTest = await testRunner.run(fastTest);

          if (resultTest.getStatus() !== TestStatus.Success &&
            !(resultTest.getStatus() === TestStatus.Failed && resultTest.getActualData())) {
            throw new XpException(
              tr(`Не удалось обновить ожидание теста №${resultTest.getNumber()}. Проверьте вывод SDK и запустите тест снова.`,
                `Could not update the expectation for test #${resultTest.getNumber()}. Check the SDK output and rerun the test.`)
            );
          }

          // Проверка, что не было ошибки и нам вернулся json, исключение поля time и форматируем.
          let testOutput = resultTest.getActualData() || resultTest.getOutput();
          let testObject: Record<string, unknown>;
          try {
            const actualEvents = RegExpHelper.parseJsonsFromMultilineString(testOutput);
            if (actualEvents.length !== 1) {
              throw new XpException(tr('Для автоматической замены требуется одно фактическое событие', 'Automatic replacement requires exactly one actual event'));
            }
            testOutput = actualEvents[0];
            // Let the common expectation generator reject exact unsafe numbers
            // before this legacy fast path can round them through JSON.parse.
            if (!hasLosslessJsonNumbers(testOutput)) return testOutput;
            testObject = JSON.parse(testOutput);
            testObject = TestHelper.removeKeys(testObject, ['time']);
            testOutput = JsHelper.formatJsonObject(testObject);
          } catch (error) {
            throw new XpException(
              tr('Проверьте вывод теста. Для замены требуется одно событие в формате JSON.',
                'Check the test output. Replacing the expectation requires exactly one JSON event.'),
              error
            );
          }
          if (this.params.rule instanceof Correlation && testObject.correlation_name !== this.params.rule.getName())
            throw new XpException(tr('SDK не вернул результирующее событие проверяемого правила', 'The SDK returned no resulting event of the tested rule'));

          // Получаем имеющийся код теста и заменяем секцию expect {}
          const tests = this.params.rule.getIntegrationTests();
          const ruleTestIndex = tests.findIndex((it) => it.getNumber() == resultTest.getNumber());
          if (ruleTestIndex == -1) {
            throw this.staleReplacement();
          }

          return testOutput;
        } finally {
          await fs.promises.rm(randTmpPath, { recursive: true, force: true });
        }
      }
    );
  }

  /**
   * Получает фактическое событие завершённого теста, включая несовпадение ожиданий.
   * Ошибки компиляции/выполнения и устаревшие результаты не используются.
   * @returns ожидаемое событие и число его сработок
   */
  private async getExpectedEventForIntegrationTestResult(): Promise<ExpectedEvent> {
    const rule = this.params.rule;
    const ruleName = rule.getName();
    if (!this.params.test.hasCurrentActualResult(this.params.config.getContentRevision())) {
      throw new XpException(tr('Для обновления ожидаемого события запустите интеграционный тест с текущими сырыми событиями и условиями. Можно использовать результат с несовпадением expect, если SDK завершил выполнение теста без ошибок.',
        'To update the expected event, run the integration test with the current raw events and conditions. An expect mismatch is acceptable if the SDK completed the test without execution errors.'));
    }

    const ruleCode = await rule.getRuleCode();
    const isSubrule = TestHelper.isRuleCodeContainsSubrules(ruleCode);

    if (!fs.existsSync(this.params.tmpDirPath)) {
      if (isSubrule) {
        throw new XpException(
          tr(`Для правил со вспомогательными правилами (subrule) требуется результат интеграционного теста. Запустите тест и убедитесь, что SDK сформировал фактическое событие.`,
            'Rules with subrules require an integration test result. Run the test and check that the SDK returns an actual event.')
        );
      }

      throw new XpException(
        tr(`Результаты интеграционного теста №${this.params.test.getNumber()} правила ${ruleName} не найдены. Запустите тест снова и проверьте, что SDK сформировал фактическое событие.`,
          `Results of integration test #${this.params.test.getNumber()} of rule ${ruleName} were not found. Rerun the test and check that the SDK returns an actual event.`)
      );
    }

    const actualEventsFilePath = this.getActualEventsFilePath();
    if (!actualEventsFilePath) {
      if (isSubrule) {
        throw new XpException(
          tr(`Для правил со вспомогательными правилами (subrule) требуется результат интеграционного теста. Запустите тест и убедитесь, что SDK сформировал фактическое событие.`,
            'Rules with subrules require an integration test result. Run the test and check that the SDK returns an actual event.')
        );
      }
      throw new XpException(
        tr(`Результаты интеграционного теста №${this.params.test.getNumber()} правила ${ruleName} не найдены. Запустите тест снова и проверьте, что SDK сформировал фактическое событие.`,
          `Results of integration test #${this.params.test.getNumber()} of rule ${ruleName} were not found. Rerun the test and check that the SDK returns an actual event.`)
      );
    }

    if (!fs.existsSync(actualEventsFilePath)) {
      throw new FileSystemException(
        tr(`Файл результатов тестов ${actualEventsFilePath} не найден`, `Test results file ${actualEventsFilePath} was not found`),
        actualEventsFilePath
      );
    }

    // Событие может прилетать не одно
    const actualEventsString = await readIntegrationOutput(this.params.test.getResultFiles(), actualEventsFilePath, {
      readTextFile: file => FileSystemHelper.readContentFile(file)
    });
    if (!actualEventsString) {
      throw new XpException(
        tr(`Фактическое событие интеграционного теста №${this.params.test.getNumber()} правила ${ruleName} пусто`,
          `The actual event of integration test #${this.params.test.getNumber()} of rule ${ruleName} is empty`)
      );
    }

    const actualEvents = TestHelper.extractEventsFromResultString(
      this.params.config,
      actualEventsString,
      ruleName,
      this.params.test.getNumber()
    );

    // Условие теста задает, какое именно событие проверяется, поэтому по нему же отбираем фактическое.
    const testCondition = new TestScenario(this.params.test.getTestCode()).getExpectedEvent();

    let expectedFilteredEvents: string[];
    if (rule instanceof Correlation) {
      // Отбираем ожидаемое событие по имени правила, так как сюда могут попасть сабрули.
      expectedFilteredEvents = TestHelper.filterCorrelationEvents(actualEvents, ruleName);
    }

    if (rule instanceof Enrichment) {
      const expected = JSON.parse(testCondition) as Record<string, unknown>;
      if (!eventAssertionFields(expected).length && actualEvents.length > 1)
        throw new XpException(tr('Укажите в expect поля, по которым можно выбрать одно событие обогащения.',
          'Specify fields in expect that identify a single enrichment event.'));
      expectedFilteredEvents = actualEvents.filter(event => matchesEnrichmentStage(JSON.parse(event), expected));
    }
    if(rule instanceof Aggregation)expectedFilteredEvents=actualEvents.filter(event=>JSON.parse(event).aggregation_name===ruleName);

    if (!expectedFilteredEvents) {
      throw new XpException(tr(`Не удалось получить события для правила ${ruleName}`, `Could not obtain events for rule ${ruleName}`));
    }

    if (expectedFilteredEvents.length === 0) {
      throw new XpException(
        tr(`Нет результирующих событий правила ${ruleName}. Проверьте вывод интеграционного теста и условие expect.`,
          `No resulting events for rule ${ruleName}. Review the integration test output and the expect condition.`)
      );
    }

    // Не выбираем «ближайшее» событие: неоднозначный multi-emit требует ручной проверки.

    if (expectedFilteredEvents.length === 1) {
      return { event: expectedFilteredEvents[0], eventsCount: 1 };
    }

    throw new XpException(
      tr(`Получено несколько подходящих событий (${expectedFilteredEvents.length}). Уточните условие expect, чтобы выбрать одно проверяемое событие, и повторите тест.`,
        `Multiple matching events received (${expectedFilteredEvents.length}). Refine the expect condition to identify one tested event and rerun the test.`)
    );
  }

  private getActualEventsFilePath(): string | undefined {
    const rule = this.params.rule;
    const ruleName = rule.getName();

    if (!(rule instanceof Correlation) && !(rule instanceof Enrichment) && !(rule instanceof Aggregation)) {
      throw new XpException(tr(`Правило ${ruleName} не поддерживает получение ожидаемого события`, `Rule ${ruleName} does not support obtaining an expected event`));
    }

    // Пути, полученные из вывода siemj при прогоне тестов, приоритетнее поиска по файловой системе.
    // При запуске утилит в Docker siemj печатает пути внутри контейнера, которых на хосте нет,
    // поэтому такие пути пропускаем и ищем файл в директории с результатами на хосте.
    const resultFiles = this.params.test.getResultFiles();
    const reportedFilePath = [
      resultFiles?.actualEventsFilePath,
      resultFiles?.detailedReportFilePath
    ].find((filePath) => filePath && fs.existsSync(filePath));
    if (reportedFilePath) {
      return reportedFilePath;
    }

    // Может быть обогащено нормализованное событие, либо корреляция
    const enrichedCorrFilePath = TestHelper.getEnrichedCorrEventFilePath(
      this.params.config,
      this.params.tmpDirPath,
      ruleName,
      this.params.test.getNumber()
    );

    if (enrichedCorrFilePath) {
      return enrichedCorrFilePath;
    }

    // Если обогащенной корреляции нет, тогда будет обогащенное нормализованное событие.
    if (rule instanceof Enrichment) {
      return TestHelper.getEnrichedNormEventFilePath(
        this.params.config,
        this.params.tmpDirPath,
        ruleName,
        this.params.test.getNumber()
      );
    }

    return undefined;
  }

  public static EXPECT_EVENT_FILENAME = 'expected_event_test.sc';
}
