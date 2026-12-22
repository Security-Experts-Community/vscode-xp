import type { PublishNativeSchema } from '../../tools/nativeLspSchema';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as vscode from 'vscode';

import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { ExecutionResult } from '../../helpers/processHelper';
import { Configuration } from '../configuration';
import { XpException } from '../xpException';
import { RuleBaseItem } from '../content/ruleBaseItem';
import { FileSystemException } from '../fileSystemException';
import { AbstractSiemjConfBuilder, SiemjConfBuilder } from './siemjConfigBuilder';
import { Siemj2ConfBuilder } from './siemjConfigBuilder';
import { DialogHelper } from '../../helpers/dialogHelper';
import { Localization, LocalizationExample } from '../content/localization';
import { TestHelper } from '../../helpers/testHelper';
import { IResultTestFiles, RegExpHelper } from '../../helpers/regExpHelper';
import { OperationCanceledException } from '../operationCanceledException';
import { Correlation } from '../content/correlation';
import { SiemjExecutionResult, SiemJOutputParser } from './siemJOutputParser';
import { BuildArtifactsCache, BuildArtifactType } from './buildArtifactsCache';
import { Log } from '../../extension';
import { readIntegrationOutput } from '../tests/integrationOutputIdentity';
import { inspectLocalization } from '../diagnostics/sdkLocalizationDiagnostics';
import { hasLosslessJsonNumbers } from '../../helpers/jsonNumberSafety';
import { UNSAFE_JSON_NUMBER_MESSAGE } from '../../helpers/losslessJson';
import { PerformanceTrace } from '../../helpers/performanceTrace';
import { IntegrationTest } from '../tests/integrationTest';

export class EmptyNormalizationInputException extends XpException {}

interface LocalizationCheckOptions {
  checkLocalizationBranches?: boolean;
  localizationsDirectory?: string;
}

export enum SIEMJVersion {
  First = 1,
  Second
}

/** Возвращает нормализованную версию SIEMJ в виде строки ('1' или '2'). */
export function GetNormalizedSIEMJVersion(config: Configuration): string {
  return config.getCurrentSIEMJVersion();
}

export function GetSIEMJVersion(config: Configuration): SIEMJVersion {
  const version = config.getCurrentSIEMJVersion();
  switch (version) {
    case '1':
      return SIEMJVersion.First;
    case '2':
      return SIEMJVersion.Second;
    default:
      throw new XpException(`Unexpected SIEMJ version: ${version}`);
  }
}

export class SiemjManager {
  constructor(
    private config: Configuration,
    private token?: vscode.CancellationToken,
    private outputParser?: SiemJOutputParser
  ) {}

  public getConfigBuilder(
    contentRootPath: string,
    outputFolder?: string
  ): AbstractSiemjConfBuilder {
    const siemjVersion = GetSIEMJVersion(this.config);
    switch (siemjVersion) {
      case SIEMJVersion.First:
        return new SiemjConfBuilder(this.config, contentRootPath, outputFolder);
      case SIEMJVersion.Second:
        return new Siemj2ConfBuilder(this.config, contentRootPath, outputFolder);
      default:
        vscode.window.showErrorMessage(`Ошибка определения версии SIEMJ: ${siemjVersion}`);
    }
  }

  public async withTablesSchema<T>(
    rule: RuleBaseItem,
    run: (directory: string) => Promise<T>
  ): Promise<T> {
    const root = rule.getContentRootPath(this.config);
    const builder = this.getConfigBuilder(root);
    try {
      const cache = await BuildArtifactsCache.create(this.config, root, builder.outputFolder, {
        only: BuildArtifactType.TablesSchema
      });
      if (cache.hasArtifactsToBuild()) {
        builder.addTablesSchemaBuilding();
        if (builder.buildsSchema) {
          this.checkExecution(await this.executeSiemjConfig(builder, cache));
        } else {
          await this.writeEmptyTables(builder.outputFolder);
        }
      }
      if (
        !fs.existsSync(builder.schemaPath) ||
        !fs.existsSync(
          path.join(builder.outputFolder, this.config.getCorrelationDefaultsFileName())
        )
      ) {
        throw new XpException(this.config.getMessage('Error.CommonBuilding'));
      }
      return await run(builder.outputFolder);
    } finally {
      await builder.dispose();
    }
  }

  /** Prepared graph is run-local and all access ends before disposal. */
  public async withPreparedNormalization<T>(rule: RuleBaseItem,
    operation: (normalizeOne: (raw: string) => Promise<string>, prepareGraph?: () => Promise<string>) => Promise<T>
  ): Promise<T> {
    const root = rule.getContentRootPath(this.config);
    const builder = this.getConfigBuilder(root);
    const revision = this.config.getContentRevision();
    let pending = Promise.resolve();
    let active = true;
    let ready = false;
    const requireCurrent = () => {
      if (this.token?.isCancellationRequested) throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
      if (this.config.getContentRevision() !== revision) throw new XpException('Content changed during normalization.');
    };
    const prepare = async () => {
      requireCurrent();
      if (!ready) {
        const cache = await this.prepareNormalization(builder);
        builder.addTablesSchemaBuilding();
        this.checkExecution(await this.executeSiemjConfig(builder, cache));
        ready = true;
      }
      return path.join(builder.outputFolder, this.config.getNormalizationsGraphFileName());
    };
    const schedule = (run: () => Promise<string>) => {
      if (!active) return Promise.reject(new XpException('Normalization session is closed.'));
      const result = pending.then(async () => {
        if (!active) throw new XpException('Normalization session is closed.');
        const output = await run();
        requireCurrent();
        return output;
      });
      pending = result.then(() => undefined, () => undefined);
      return result;
    };
    try {
      return await operation(rawFile => schedule(async () => {
        await prepare();
        const stage = this.getConfigBuilder(root, builder.outputFolder);
        const normalized = path.join(builder.outputFolder, this.config.getNormalizedEventsFileName());
        await fs.promises.rm(normalized, { force: true });
        stage.addEventsNormalization({ rawEventsFilePath: rawFile });
        this.checkExecution(await this.executeSiemjConfig(stage));
        const text = TestHelper.removeFieldsFromJsonl(await FileSystemHelper.readContentFile(normalized), 'body');
        if (!text.trim()) throw new EmptyNormalizationInputException('Normalizer returned no events.');
        return TestHelper.sortNormalizedEventsJsonl(text);
      }), () => schedule(prepare));
    } finally {
      active = false;
      await pending;
      await builder.dispose();
    }
  }

  public async normalize(rule: RuleBaseItem, rawEventsFilePath: string): Promise<string> {
    if (!fs.existsSync(rawEventsFilePath)) {
      throw new FileSystemException(`Файл сырых событий '${rawEventsFilePath}' не существует`);
    }

    // Ограничения KBT
    if (!FileSystemHelper.isValidPath(rawEventsFilePath)) {
      throw new XpException(this.config.getMessage('Error.InvalidPath', rawEventsFilePath));
    }

    const contentFullPath = rule.getPackagePath(this.config);
    if (!FileSystemHelper.isValidPath(contentFullPath)) {
      throw new FileSystemException(`Директория контента '${contentFullPath}' не существует`);
    }

    const configBuilder = this.getConfigBuilder(rule.getContentRootPath(this.config));
    try {
      const cache = await this.prepareNormalization(configBuilder);
      configBuilder.addTablesSchemaBuilding();
      configBuilder.addEventsNormalization({ rawEventsFilePath: rawEventsFilePath });
      this.checkExecution(await this.executeSiemjConfig(configBuilder, cache));
      const normEventsFilePath = path.join(
        configBuilder.outputFolder,
        this.config.getNormalizedEventsFileName()
      );
      if (!fs.existsSync(normEventsFilePath)) {
        throw new XpException(
          'Ошибка нормализации событий. Файл с результирующим событием не создан'
        );
      }

      let normEventsContent = await FileSystemHelper.readContentFile(normEventsFilePath);
      normEventsContent = TestHelper.removeFieldsFromJsonl(normEventsContent, 'body');

      if (!normEventsContent) {
        throw new XpException(
          'Нормализатор вернул пустое событие. Проверьте наличие правильного конверта события и наличие необходимой нормализации в дереве контента'
        );
      }

      normEventsContent = TestHelper.sortNormalizedEventsJsonl(normEventsContent);
      return normEventsContent;
    } finally {
      await configBuilder.dispose();
    }
  }

  public async normalizeAndEnrich(rule: RuleBaseItem, rawEventsFilePath: string): Promise<string> {
    if (!fs.existsSync(rawEventsFilePath)) {
      throw new FileSystemException(`Файл сырых событий '${rawEventsFilePath}' не существует`);
    }

    // Ограничения KBT
    if (!FileSystemHelper.isValidPath(rawEventsFilePath)) {
      throw new XpException(
        `Обнаружены недопустимые символы в пути ${rawEventsFilePath}. Для корректной работы необходимо использовать только латинские буквы, цифры и другие корректные для путей символы, исключая пробелы. Исправьте путь и повторите`
      );
    }

    const contentFullPath = rule.getPackagePath(this.config);
    if (!fs.existsSync(contentFullPath)) {
      throw new FileSystemException(`Директория контента '${contentFullPath}' не существует`);
    }

    const configBuilder = this.getConfigBuilder(rule.getContentRootPath(this.config));
    try {
      const cache = await this.prepareNormalization(configBuilder);
      configBuilder.addTablesSchemaBuilding();
      configBuilder.addTablesDbBuilding();
      configBuilder.addEnrichmentsGraphBuilding();
      configBuilder.addEventsNormalization({ rawEventsFilePath: rawEventsFilePath });
      configBuilder.addEventsEnrichment();
      this.checkExecution(await this.executeSiemjConfig(configBuilder, cache));
      const enrichEventsFilePath = path.join(
        configBuilder.outputFolder,
        this.config.getEnrichedEventsFileName()
      );
      if (!fs.existsSync(enrichEventsFilePath)) {
        throw new XpException(
          'Ошибка нормализации и обогащения событий. Файл с результирующим событием не создан'
        );
      }

      let enrichEventsContent = await FileSystemHelper.readContentFile(enrichEventsFilePath);
      enrichEventsContent = TestHelper.removeFieldsFromJsonl(enrichEventsContent, 'body');

      if (!enrichEventsContent) {
        throw new XpException(
          'Обогатитель вернул пустое событие. Проверьте наличие правильного конверта события и наличие необходимой нормализации в дереве контента'
        );
      }

      enrichEventsContent = TestHelper.sortNormalizedEventsJsonl(enrichEventsContent);
      return enrichEventsContent;
    } finally {
      await configBuilder.dispose();
    }
  }

  // Явную сборку забирают пользователь и упаковщик EDR, в том числе при выключенном кеше.
  public async saveBuildOutputs(
    builder: AbstractSiemjConfBuilder,
    normalizationsOnly = false
  ): Promise<void> {
    const target = this.config.getOutputDirectoryPath(path.basename(builder.contentRootPath));
    await fs.promises.mkdir(target, { recursive: true });
    for (const name of await fs.promises.readdir(builder.outputFolder)) {
      if (
        normalizationsOnly &&
        !name.startsWith(path.parse(this.config.getNormalizationsGraphFileName()).name + '.')
      )
        continue;
      const destination = path.join(target, name);
      if (name === this.config.getFptaDbFileName()) {
        await fs.promises.rm(destination, { recursive: true, force: true });
      } else if (!name.endsWith('.json')) {
        continue;
      }
      await fs.promises.rename(path.join(builder.outputFolder, name), destination);
    }
    Log.info(`Build outputs saved to '${target}'`);
  }

  public async prepareNormalization(
    builder: AbstractSiemjConfBuilder,
    force = false
  ): Promise<BuildArtifactsCache> {
    const cache = await BuildArtifactsCache.create(
      this.config,
      builder.contentRootPath,
      builder.outputFolder,
      {
        only: BuildArtifactType.Normalizations,
        force
      }
    );
    if (cache.hasArtifactsToBuild()) builder.addNormalizationsGraphBuilding();
    return cache;
  }

  private async writeEmptyTables(directory: string): Promise<void> {
    // Заглушки нужны только утилитам текущего запуска.
    await fs.promises.mkdir(directory, { recursive: true });
    for (const file of [
      this.config.getCorrelationDefaultsFileName(),
      this.config.getSchemaFileName()
    ]) {
      await fs.promises.writeFile(path.join(directory, file), '{}');
    }
  }

  public async executeSiemjConfig(
    builder: AbstractSiemjConfBuilder,
    cache?: BuildArtifactsCache,
    afterExecution?: () => Promise<void>,
    deferPublication = false,
    hasTableDeclarations?: boolean
  ): Promise<ExecutionResult & { parsed: SiemjExecutionResult }> {
    const { outputFolder, contentRootPath } = builder;
    await fs.promises.mkdir(path.join(outputFolder, 'temp'), { recursive: true });
    if (!(hasTableDeclarations ?? FileSystemHelper.checkIfFilesIsExisting(contentRootPath, /\.tl$/))) {
      await this.writeEmptyTables(outputFolder);
    }

    const siemjConfigPath = path.join(outputFolder, Configuration.SIEMJ_CONFIG_FILENAME);
    await fs.promises.writeFile(siemjConfigPath, builder.build());
    builder.validateTestRuntime();
    const result = await this.config.getToolRunner().runSiemj(['-c', siemjConfigPath, 'main'], {
      encoding: this.config.getSiemjOutputEncoding(),
      outputChannel: this.config.getOutputChannel(),
      cancellationToken: this.token,
      cwd: outputFolder
    });
    if (result.isInterrupted || this.token?.isCancellationRequested) {
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    }

    const parsed = await (this.outputParser ?? builder.getOutputParser()).parse(result.output);
    await afterExecution?.();
    const hasErrors = parsed.fileDiagnostics.some((file) =>
      file.diagnostics.some((d) => d.severity === vscode.DiagnosticSeverity.Error)
    );
    if (
      !deferPublication && !result.exitCode &&
      !parsed.statusMessage &&
      !hasErrors &&
      !this.LAUNCH_ERROR_REGEXP.test(result.output)
    ) {
      await this.publishPreparedArtifacts(builder, cache);
    }
    return { ...result, parsed };
  }

  public async publishPreparedArtifacts(builder: AbstractSiemjConfBuilder, cache?: BuildArtifactsCache,
    beforeWrite?: () => Promise<void>): Promise<void> {
    const restoreSchema = !builder.buildsSchema && cache?.hasRestoredSchema();
    // Building or committing artifacts can write immediately. A custom schema
    // publisher may also write without using the hook.
    if (beforeWrite && (builder.buildsSchema || cache?.hasArtifactsToBuild() ||
        restoreSchema && this.config.publishLspSchema !== Configuration.prototype.publishLspSchema)) {
      await beforeWrite();
      beforeWrite = undefined;
    }
    if (builder.buildsSchema) {
      try {
        if (!(await this.config.publishLspSchema(builder.schemaPath))) {
          Log.warn('Table schema is missing or incomplete. Skipping cache update.');
          return;
        }
      } catch (error) {
        Log.warn('Failed to update the table list schema for LSP', error);
      }
    }
    if (restoreSchema) {
      let verified: Promise<void> | undefined;
      try {
        await this.config.publishLspSchema(builder.schemaPath, true,
          beforeWrite && (() => (verified ??= Promise.resolve().then(beforeWrite))));
      } catch (error) {
        // A failed freshness check aborts the run. Only schema I/O is advisory.
        await verified;
        Log.warn('Failed to restore the LSP schema from the build cache', error);
      }
    }
    if (cache) await cache.commit();
  }

  /** Native startup needs only table declarations, never DBs, graphs or LSP settings. */
  public async prepareNativeLspSchema(root: string, publish: PublishNativeSchema): Promise<boolean> {
    const builder = this.getConfigBuilder(root);
    const revision = this.config.getContentRevision();
    const current = () => {
      if (this.token?.isCancellationRequested) throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
      if (revision !== this.config.getContentRevision())
        throw new XpException('Table declarations or SDK changed during schema compilation.');
    };
    try {
      current();
      const cache = await BuildArtifactsCache.create(this.config, root, builder.outputFolder, {
        only: BuildArtifactType.TablesSchema, fenceSources: true, cancellationToken: this.token
      });
      let verified = false;
      const verify = async () => {
        current();
        const fingerprint = await BuildArtifactsCache.sourceFingerprint(this.config, root, undefined,
          this.token, BuildArtifactType.TablesSchema);
        current();
        if (fingerprint !== cache.getPreparedSourceFingerprint())
          throw new XpException('Table declarations or SDK changed during schema compilation.');
        verified = true;
      };
      current();
      const hasTables = cache.hasTableDeclarations();
      if (hasTables === false) return await publish(Buffer.from('{}'), true, verify);
      if (hasTables !== true) throw new XpException('Cannot verify table declarations for XPLang.');
      if (cache.hasRestoredSchema()) {
        const restored = await fs.promises.readFile(builder.schemaPath);
        if (await publish(restored, false, verify)) return true;
        cache.requireTablesSchema();
      }
      builder.addTablesSchemaBuilding(true, true);
      const execution = await this.executeSiemjConfig(builder, undefined, undefined, true, true);
      if (!BuildArtifactsCache.isSuccessfulBuild(execution.parsed, execution.exitCode === 0))
        throw new XpException(execution.parsed.statusMessage || this.config.getMessage('Error.CommonBuilding'));
      const contents = await fs.promises.readFile(builder.schemaPath);
      if (!await publish(contents, false, verify)) throw new XpException('The schema compiler did not produce a usable XPLang schema.');
      if (verified) await cache.commit().catch(error => Log.warn('Failed to cache the startup table schema.', error));
      return true;
    } finally { await builder.dispose(); }
  }

  public async buildSchema(rule: RuleBaseItem): Promise<string> {
    return this.buildSchemaForContentRoot(rule.getContentRootPath(this.config));
  }

  public async buildSchemaForContentRoot(root: string, publish = true): Promise<string> {
    const builder = this.getConfigBuilder(root);
    const revision = this.config.getContentRevision();
    try {
      const cache = await BuildArtifactsCache.create(this.config, root, builder.outputFolder, {
        only: BuildArtifactType.TablesSchema, fenceSources: true, cancellationToken: this.token
      });
      if (cache.hasArtifactsToBuild()) {
        builder.addTablesSchemaBuilding();
        if (builder.buildsSchema) {
          const execution = await this.executeSiemjConfig(builder, cache, async () => {
            const current = await BuildArtifactsCache.sourceFingerprint(this.config, root, undefined,
              this.token, BuildArtifactType.TablesSchema);
            if (cache.getPreparedSourceFingerprint() !== current || revision !== this.config.getContentRevision()) {
              throw new XpException('Table declarations or SDK changed during schema compilation.');
            }
          }, !publish);
          this.checkExecution(execution);
        } else {
          await this.writeEmptyTables(builder.outputFolder);
        }
      } else if (publish) {
        await this.config.publishLspSchema(builder.schemaPath, true);
      }
      return this.config.getActiveLspSchemaPath();
    } finally {
      await builder.dispose();
    }
  }

  private checkExecution(result: ExecutionResult): void {
    this.processOutput(result.output);
    if (result.exitCode) throw new XpException(this.config.getMessage('Error.CommonBuilding'));
  }

  /**
   * Генерирует тестовые локализации для правила на основе временных файлов интеграционных тестов.
   * @param rule правило для генерации тестов
   * @param integrationTestsTmpDirPath директория с файлами интеграционного теста.
   * @returns список примеров локализаций
   */
  public async buildLocalizationExamplesFromIntegrationTestResult(
    rule: RuleBaseItem,
    integrationTestsTmpDirPath: string,
    testResultFiles: Map<string, IResultTestFiles>,
    options?: LocalizationCheckOptions
  ): Promise<LocalizationExample[]> {
    const contentFullPath = rule.getPackagePath(this.config);
    if (!fs.existsSync(contentFullPath)) {
      throw new FileSystemException(`Директория контента '${contentFullPath}' не существует`);
    }

    if (GetSIEMJVersion(this.config) === SIEMJVersion.First && !fs.existsSync(integrationTestsTmpDirPath)) {
      throw new FileSystemException(
        `Файлы интеграционных тестов по пути '${integrationTestsTmpDirPath}' не были получены`
      );
    }
    const correlateEvents: string[] = [];
    switch (GetSIEMJVersion(this.config)) {
      case SIEMJVersion.First:
        // Нужно собрать все корреляционные события в один файл, который и передать на генерацию локализаций.
        // raw_events_1_norm_enr_cor(r)?_enr.json
        const files = FileSystemHelper.getRecursiveFilesSync(integrationTestsTmpDirPath);
        const correlatedEventFilePaths = files.filter((fp) => {
          return RegExpHelper.getEnrichedCorrTestEventsFileNameV1(rule.getName()).test(fp);
        });

        if (correlatedEventFilePaths.length === 0) {
          // Возникли ошибки при генерации локализаций.
          return [];
        }

        for (const correlatedEventFilePath of correlatedEventFilePaths) {
          let correlateEventsFileContent =
            await FileSystemHelper.readContentFile(correlatedEventFilePath);
          correlateEventsFileContent = correlateEventsFileContent.trimEnd();
          if (correlateEventsFileContent) {
            correlateEvents.push(correlateEventsFileContent);
          }
        }

        return this.buildLocalizationExamples(rule, correlateEvents, integrationTestsTmpDirPath, options);

      case SIEMJVersion.Second:
        for (const [, resultFiles] of testResultFiles) {
          let correlateEventsFileContent = await readIntegrationOutput(resultFiles, resultFiles.actualEventsFilePath, this.config);
          correlateEventsFileContent = correlateEventsFileContent.trimEnd();
          if (correlateEventsFileContent) {
            correlateEvents.push(correlateEventsFileContent);
          }
        }

        return this.buildLocalizationExamples(rule, correlateEvents, integrationTestsTmpDirPath, options);
    }
  }

  public async buildLocalizationExamples(
    rule: RuleBaseItem,
    correlateEvents: string[],
    tmpDirectoryPath: string,
    options?: LocalizationCheckOptions
  ): Promise<LocalizationExample[]> {
    if (options?.checkLocalizationBranches) return this.buildCheckedLocalizationExamples(rule, correlateEvents);
    const contentFullPath = rule.getPackagePath(this.config);
    if (!fs.existsSync(contentFullPath)) {
      throw new FileSystemException(`Директория контента '${contentFullPath}' не существует`);
    }

    const configBuilder = this.getConfigBuilder(rule.getContentRootPath(this.config));
    try {
      const correlateEventsContent = correlateEvents.filter(Boolean).join(os.EOL);
      const allCorrelateEventsFilePath = path.join(configBuilder.outputFolder, this.ALL_CORR_EVENTS_FILENAME);
      await fs.promises.mkdir(configBuilder.outputFolder, { recursive: true });
      await fs.promises.writeFile(allCorrelateEventsFilePath, correlateEventsContent);
      if (options?.localizationsDirectory) {
        const name = this.config.getLangsDirName();
        await fs.promises.cp(path.join(options.localizationsDirectory, name), path.join(configBuilder.outputFolder, name), { recursive: true });
      } else {
        configBuilder.addLocalizationsBuilding({ rulesSrcPath: rule.getDirectoryPath(), force: true });
      }
      configBuilder.addLocalizationForCorrelatedEvents(allCorrelateEventsFilePath);
      this.checkExecution(await this.executeSiemjConfig(configBuilder));

      let locExamples = await this.readCurrentLocalizationExample(
        configBuilder.outputFolder,
        rule.getLocalizations()
      );
      if (rule instanceof Correlation) {
        locExamples = locExamples.filter((le) => le.correlationName == rule.getName());
      }

      return locExamples;
    } finally {
      await configBuilder.dispose();
    }
  }

  /** Owner-local normal/marker probes only: no integration replay, graph preparation or KB discovery. */
  private async buildCheckedLocalizationExamples(rule: RuleBaseItem, correlateEvents: string[]): Promise<LocalizationExample[]> {
    const events = correlateEvents.flatMap(text => text.split(/\r?\n/).filter(line => line.trim()).map(line => {
      if (!hasLosslessJsonNumbers(line)) throw new XpException(UNSAFE_JSON_NUMBER_MESSAGE);
      const event = JSON.parse(line);
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw new XpException('Localization input is not an event.');
      return event as Record<string, unknown>;
    })).filter(event => !(rule instanceof Correlation) || event.correlation_name === rule.getDeclaredName());
    if (!events.length) return [];
    let inspection: Awaited<ReturnType<typeof inspectLocalization>>;
    try {
      inspection = await inspectLocalization(this.config, rule.getDirectoryPath(), events.map((event,eventIndex) => ({
        event, eventIndex, testPath: rule.getFilePath()
      })), this.token);
    } catch (error) {
      if (this.token?.isCancellationRequested)
        throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
      throw error;
    }
    if (this.token?.isCancellationRequested)
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    const examples = new Map<string, LocalizationExample>();
    const byEvent = new Map<number, typeof inspection.diagnostics>();
    for (const diagnostic of inspection.diagnostics) {
      const group = byEvent.get(diagnostic.eventIndex) ?? [];
      group.push(diagnostic);byEvent.set(diagnostic.eventIndex,group);
    }
    for (let index=0;index<events.length;index++) {
      const diagnostics = byEvent.get(index) ?? [];
      const example = new LocalizationExample();
      example.correlationName = events[index].correlation_name as string;
      example.ruText = diagnostics.find(diagnostic => diagnostic.language === 'ru')?.renderedText ?? '';
      example.enText = diagnostics.find(diagnostic => diagnostic.language === 'en')?.renderedText ?? '';
      example.emptyFields = [...new Set(diagnostics.flatMap(diagnostic => diagnostic.missingFields))];
      example.inspection = {diagnostics, issues:inspection.issues};
      // Keep branch identity and missing fields distinct even when visible texts coincide.
      const key = JSON.stringify([example.correlationName,example.ruText,example.enText,
        diagnostics.map(diagnostic => [diagnostic.language,diagnostic.status,diagnostic.localizationId,diagnostic.missingFields])]);
      const previous = examples.get(key);
      if (previous) previous.eventsCount++; else examples.set(key,example);
    }
    return [...examples.values()];
  }

  private async readCurrentLocalizationExample(
    outputFolder: string,
    localizations: Localization[]
  ): Promise<LocalizationExample[]> {
    // Читаем события с русской локализацией.
    const ruLocalizationFilePath = path.join(
      outputFolder,
      this.config.getRuRuleLocalizationFileName()
    );
    if (!fs.existsSync(ruLocalizationFilePath)) {
      return [];
    }
    const ruLocalizationEvents = await FileSystemHelper.readContentFile(ruLocalizationFilePath);

    // Читаем события с английской локализацией.
    const enLocalizationFilePath = path.join(
      outputFolder,
      this.config.getEnRuleLocalizationFileName()
    );
    if (!fs.existsSync(enLocalizationFilePath)) {
      return [];
    }
    const enLocalizationEvents = await FileSystemHelper.readContentFile(enLocalizationFilePath);

    // Пустые файлы могут быть, если ничего не попало под критерий.
    if (!ruLocalizationEvents || !enLocalizationEvents) {
      return [];
    }

    const locExamples: LocalizationExample[] = [];
    try {
      const enEvents = enLocalizationEvents.split(os.EOL).filter((s) => s);
      const ruEvents = ruLocalizationEvents.split(os.EOL).filter((s) => s);

      for (let index = 0; index < ruEvents.length; index++) {
        // Разделяем несколько корреляционных событий.
        const currRuEventString = ruEvents?.[index];
        if (!currRuEventString) {
          continue;
        }

        const currRuEventObject = JSON.parse(currRuEventString);
        if (!currRuEventObject?.text) {
          continue;
        }

        // Добавляем русскую локализацию.
        const currLocExample = new LocalizationExample();
        currLocExample.correlationName = currRuEventObject?.correlation_name;
        currLocExample.ruText = currRuEventObject?.text;

        // Добавляем соответствующую английскую.
        const currEnEventString = enEvents?.[index];
        if (!currEnEventString) {
          continue;
        }
        const currEnEventObject = JSON.parse(currEnEventString);
        currLocExample.enText = currEnEventObject?.text;

        // Утилита локализации возвращает событие целиком, поэтому пустые значения ищем в его полях.
        currLocExample.emptyFields = TestHelper.getEmptyLocalizationFields(
          localizations,
          currRuEventObject,
          currLocExample.ruText,
          currLocExample.enText
        );

        // Проверяем наличие дубликатов. Локализация по умолчанию у событий разных правил может совпадать,
        // поэтому учитываем имя корреляции, иначе пример тестируемого правила будет отброшен при фильтрации.
        const duplicate = locExamples.find(
          (le) =>
            le.correlationName === currLocExample.correlationName &&
            le.ruText === currLocExample.ruText &&
            le.enText === currLocExample.enText
        );
        if (duplicate) {
          duplicate.eventsCount++;
          duplicate.emptyFields = Array.from(
            new Set([...duplicate.emptyFields, ...currLocExample.emptyFields])
          );
        } else if (currLocExample.ruText && currLocExample.enText) {
          locExamples.push(currLocExample);
        }
      }
    } catch (error) {
      DialogHelper.showError(`Ошибка разбора локализации из теста`, error);
      return null;
    }

    return locExamples;
  }

  private processOutput(siemjOutput: string): void {
    // Если siemj не смог запустить утилиту (нет прав на исполнение, нет файла), кода возврата
    // подпроцесса в выводе нет. Без этой проверки шаг молча пропускался бы, а вызывающий код
    // делал выводы по отсутствующему результату.
    const launchError = this.LAUNCH_ERROR_REGEXP.exec(siemjOutput);
    if (launchError) {
      this.config.getOutputChannel().show();
      throw new XpException(
        `Ошибка запуска утилиты KBT: ${launchError[1]}. [Смотри Output](command:xp.commonCommands.showOutputChannel)`
      );
    }

    if (siemjOutput.includes(this.ERROR_SUBSTRING)) {
      this.config.getOutputChannel().show();
      throw new XpException(
        'Ошибка выполнения siemj. [Смотри Output](command:xp.commonCommands.showOutputChannel)'
      );
    }
  }

  public ALL_CORR_EVENTS_FILENAME = 'all_corr_events.json';

  public ERROR_SUBSTRING = 'SUBPROCESS EXIT CODE: 1';

  // SIEMJ :: [Errno 13] Permission denied: '/home/coder/xp-kbt/xp-sdk/cli/frontend-cli'
  private LAUNCH_ERROR_REGEXP = /^SIEMJ :: (\[Errno \d+\][^\r\n]*)/m;
}
