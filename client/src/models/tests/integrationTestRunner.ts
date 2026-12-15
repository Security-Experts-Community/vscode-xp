import * as path from 'path';
import * as vscode from 'vscode';

import { SiemjExecutionResult } from '../siemj/siemJOutputParser';

import { Configuration } from '../configuration';
import { Aggregation } from '../content/aggregation';
import { RuleBaseItem } from '../content/ruleBaseItem';
import { TestStatus } from './testStatus';
import { AbstractSiemjConfBuilder } from '../siemj/siemjConfigBuilder';
import { XpException } from '../xpException';
import { GetSIEMJVersion, SIEMJVersion, SiemjManager } from '../siemj/siemjManager';
import { isWithinHostPath } from '../../tools/hostStoragePaths';
import { RegExpHelper } from '../../helpers/regExpHelper';
import { BuildArtifactsCache, BuildArtifactType } from '../siemj/buildArtifactsCache';
import { Log } from '../../extension';

export enum CompilationType {
  DontCompile = 'DontCompile',
  CurrentRule = 'CurrentRule',
  CurrentPackage = 'CurrentPackage',
  AllPackages = 'AllPackages',
  Auto = 'Auto'
}

export class IntegrationTestRunnerOptions {
  tmpFilesPath?: string;
  currPackagePath?: string;
  dependentCorrelations: string[] = [];
  correlationCompilation: CompilationType = CompilationType.DontCompile;
  cancellationToken?: vscode.CancellationToken;

  public union(right: IntegrationTestRunnerOptions): IntegrationTestRunnerOptions {
    if (
      this.correlationCompilation === CompilationType.AllPackages ||
      right.correlationCompilation === CompilationType.DontCompile
    ) {
      return this;
    }
    if (right.correlationCompilation === CompilationType.AllPackages) {
      this.correlationCompilation = CompilationType.AllPackages;
      return this;
    }

    // В одной проверке могут быть и отдельные корреляции, и несколько целых пакетов.
    for (const options of [this, right]) {
      if (options.correlationCompilation === CompilationType.CurrentPackage) {
        this.dependentCorrelations.push(options.currPackagePath);
      }
    }
    this.dependentCorrelations.push(...right.dependentCorrelations);
    this.correlationCompilation = CompilationType.Auto;
    return this;
  }

  public getCorrelationSources(root: string, rule?: RuleBaseItem): string[] | undefined {
    switch (this.correlationCompilation) {
      case CompilationType.DontCompile:
        return undefined;
      case CompilationType.AllPackages:
        return [root];
      case CompilationType.CurrentRule:
        if (rule) {
          return [rule.getDirectoryPath()];
        }
        break;
      case CompilationType.CurrentPackage:
      case CompilationType.Auto: {
        const sources = new Set(this.dependentCorrelations);
        if (this.correlationCompilation === CompilationType.CurrentPackage) {
          sources.add(this.currPackagePath);
        }
        const directories = [...sources];
        if (!directories.length || directories.some((dir) => !dir)) {
          break;
        }
        // Правила из выбранного целиком пакета уже войдут в его граф.
        const packages = directories.filter((dir) => path.dirname(dir) === root);
        return directories.filter(
          (dir) => !packages.some((pkg) => dir !== pkg && isWithinHostPath(dir, pkg))
        );
      }
    }
    throw new XpException('Опции запуска интеграционных тестов неконсистентны');
  }
}

export class IntegrationTestRunner {
  private options: IntegrationTestRunnerOptions;

  constructor(
    private config: Configuration,
    private configBuilder: AbstractSiemjConfBuilder
  ) {}

  private checkTestTool(): void {
    if (GetSIEMJVersion(this.config) === SIEMJVersion.Second) {
      this.config.getEvtTestsFullPath();
    } else {
      this.config.getSiemkbTestsPath();
    }
  }

  public async compileArtifacts(
    options: IntegrationTestRunnerOptions
  ): Promise<SiemjExecutionResult> {
    this.options = options;
    this.checkTestTool();

    const contentRoot = this.config.getContentRoots()[0];
    const siemjManager = new SiemjManager(this.config, this.options.cancellationToken);

    const buildCache = await this.addArtifactsBuilding(
      contentRoot,
      options.getCorrelationSources(contentRoot)
    );
    if (!buildCache.hasArtifactsToBuild()) {
      Log.info('All graphs and table lists are up to date, building is skipped');
      const upToDateResult = new SiemjExecutionResult();
      upToDateResult.testsStatus = true;
      return upToDateResult;
    }

    const siemjExecutionResult = await siemjManager.executeSiemjConfig(
      this.configBuilder,
      buildCache
    );
    const siemjResult = siemjExecutionResult.parsed;
    if (siemjResult.statusMessage || siemjExecutionResult.exitCode) {
      this.config.resetDiagnostics(siemjResult.fileDiagnostics);
      throw new XpException(
        siemjResult.statusMessage || this.config.getMessage('Error.CommonBuilding')
      );
    }
    return siemjResult;
  }

  public async run(rule: RuleBaseItem): Promise<SiemjExecutionResult> {
    this.checkTestTool();

    const integrationTests = rule.getIntegrationTests();
    integrationTests.forEach((it) => it.setStatus(TestStatus.Unknown));

    if (integrationTests.length == 0) {
      throw new XpException(`У правила ${rule.getName()} не найдено интеграционных тестов`);
    }

    // Хотя бы у одного теста есть сырые события и код теста.
    const atLeastOneTestIsValid = integrationTests.some((it) => {
      if (!it.getRawEvents()) {
        return false;
      }

      if (!it.getTestCode()) {
        return false;
      }

      return true;
    });

    if (!atLeastOneTestIsValid) {
      throw new XpException('Для запуска тестов нужно добавить сырые события и код теста');
    }

    const rootPath = this.config.getContentRoots()[0];
    const siemjManager = new SiemjManager(this.config, this.options.cancellationToken);
    // В пакетной проверке правила последовательно используют сборку этого запуска.
    const builder = siemjManager.getConfigBuilder(rootPath, this.configBuilder.outputFolder);
    builder.addTestsRun(rule.getDirectoryPath(), {
      tmpFilesPath: this.options.tmpFilesPath,
      includeCorrelation:
        !(rule instanceof Aggregation) &&
        this.options.correlationCompilation !== CompilationType.DontCompile
    });

    const { parsed: siemjResult } = await siemjManager.executeSiemjConfig(builder);
    const executedTests = rule.getIntegrationTests();
    // Все тесты прошли, статусы не проверяем, все тесты зеленые.
    if (siemjResult.testsStatus) {
      executedTests.forEach((it) => it.setStatus(TestStatus.Success));

      // Убираем ошибки по текущему правилу.
      const ruleFileUri = vscode.Uri.file(rule.getRuleFilePath());
      this.config.getDiagnosticCollection().set(ruleFileUri, []);
    } else {
      // Есть ошибки, все неуспешные тесты не прошли.
      executedTests
        .filter((it) => it.getStatus() === TestStatus.Success)
        .forEach((it) => it.setStatus(TestStatus.Failed));
    }

    // Если были не прошедшие тесты, выводим статус.
    // Непрошедшие тесты могу отсутствовать, если до тестов дело не дошло.
    if (siemjResult.failedTestNumbers.length > 0) {
      for (const failedTestNumber of siemjResult.failedTestNumbers) {
        executedTests[failedTestNumber - 1].setStatus(TestStatus.Failed);
      }

      executedTests.forEach((it) => {
        if (it.getStatus() == TestStatus.Unknown) {
          it.setStatus(TestStatus.Success);
        }
      });
    }

    return siemjResult;
  }

  public async dispose(): Promise<void> {
    await this.configBuilder.dispose();
  }

  public async runOnce(
    rule: RuleBaseItem,
    options: IntegrationTestRunnerOptions
  ): Promise<SiemjExecutionResult> {
    try {
      return await this.runSingleRule(rule, options);
    } finally {
      await this.dispose();
    }
  }

  private async runSingleRule(
    rule: RuleBaseItem,
    options: IntegrationTestRunnerOptions
  ): Promise<SiemjExecutionResult> {
    this.checkTestTool();

    const integrationTests = rule.getIntegrationTests();
    integrationTests.forEach((it) => it.setStatus(TestStatus.Unknown));

    if (integrationTests.length == 0) {
      throw new XpException(`У правила ${rule.getName()} не найдено интеграционных тестов`);
    }

    // Хотя бы у одного теста есть сырые события и код теста.
    const atLeastOneTestIsValid = integrationTests.some((it) => {
      if (!it.getRawEvents()) {
        return false;
      }

      if (!it.getTestCode()) {
        return false;
      }

      return true;
    });

    if (!atLeastOneTestIsValid) {
      throw new XpException(
        'Для запуска тестов нужно добавить сырые события и условия выполнения теста'
      );
    }

    const rootPath = rule.getContentRootPath(this.config);
    const correlationsSrc = options.getCorrelationSources(rootPath, rule);
    const buildCache = await this.addArtifactsBuilding(rootPath, correlationsSrc);

    this.configBuilder.addTestsRun(rule.getDirectoryPath(), {
      tmpFilesPath: options.tmpFilesPath,
      includeCorrelation: !!correlationsSrc
    });
    const siemjManager = new SiemjManager(this.config, options.cancellationToken);
    const { parsed: siemjResult } = await siemjManager.executeSiemjConfig(
      this.configBuilder,
      buildCache
    );
    const executedTests = rule.getIntegrationTests();
    var testRuleFiles = RegExpHelper.getEnrichedCorrTestEventsFileNameNew(siemjResult.rawOutput);
    executedTests.forEach((test) =>
      test.setResultFiles(testRuleFiles.get(test.getNumber().toString()))
    );
    // Все тесты прошли, статусы не проверяем, все тесты зеленые.
    if (siemjResult.testsStatus) {
      executedTests.forEach((it) => it.setStatus(TestStatus.Success));

      // Убираем ошибки по текущему правилу.
      const ruleFileUri = vscode.Uri.file(rule.getRuleFilePath());
      this.config.getDiagnosticCollection().set(ruleFileUri, []);
    } else {
      // Есть ошибки, все неуспешные тесты не прошли.
      executedTests
        .filter((it) => it.getStatus() === TestStatus.Success)
        .forEach((it) => it.setStatus(TestStatus.Failed));
    }

    // Если были не прошедшие тесты, выводим статус.
    // Непрошедшие тесты могу отсутствовать, если до тестов дело не дошло.
    if (siemjResult.failedTestNumbers.length > 0) {
      for (const failedTestNumber of siemjResult.failedTestNumbers) {
        executedTests[failedTestNumber - 1].setStatus(TestStatus.Failed);
      }

      executedTests.forEach((it) => {
        if (it.getStatus() == TestStatus.Unknown) {
          it.setStatus(TestStatus.Success);
        }
      });
    }

    return siemjResult;
  }

  /**
   * Добавляет в конфиг siemj сборку только тех графов и табличных списков,
   * исходные файлы которых изменились с момента предыдущей сборки.
   * @param correlationsSrc пути для сборки графа корреляций, undefined — граф корреляций не собирается.
   */
  private async addArtifactsBuilding(
    rootPath: string,
    correlationsSrc?: string[]
  ): Promise<BuildArtifactsCache> {
    const buildCache = await BuildArtifactsCache.create(
      this.config,
      rootPath,
      this.configBuilder.outputFolder,
      { correlationsSrc }
    );

    if (buildCache.needsBuild(BuildArtifactType.Normalizations)) {
      this.configBuilder.addNormalizationsGraphBuilding();
    }
    if (buildCache.needsBuild(BuildArtifactType.Aggregations)) {
      this.configBuilder.addAggregationGraphBuilding();
    }
    if (buildCache.needsBuild(BuildArtifactType.TablesSchema)) {
      this.configBuilder.addTablesSchemaBuilding();
    }
    if (buildCache.needsBuild(BuildArtifactType.TablesDb)) {
      this.configBuilder.addTablesDbBuilding();
    }
    if (buildCache.needsBuild(BuildArtifactType.Enrichments)) {
      this.configBuilder.addEnrichmentsGraphBuilding();
    }
    if (correlationsSrc && buildCache.needsBuild(BuildArtifactType.Correlations)) {
      this.configBuilder.addCorrelationsGraphBuilding(true, correlationsSrc);
    }

    return buildCache;
  }
}
