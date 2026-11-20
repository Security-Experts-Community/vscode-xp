import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { Guid } from 'guid-typescript';
import { XpException as XpException } from './xpException';
import { ContentType } from '../contentType/contentType';
import { Localization } from './content/localization';
import { EDRPathHelper } from './locator/EDRPathLocator';
import { OsType, PathLocator } from './locator/pathLocator';
import { SIEMPathHelper } from './locator/SIEMPathLocator';
import { FileDiagnostics } from './siemj/siemJOutputParser';
import { LocalizationService } from '../l10n/localizationService';
import { Origin } from './content/userSettingsManager';
import { DialogHelper } from '../helpers/dialogHelper';
import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { LogLevel } from '../logger';
import { Log } from '../extension';
import {
  DockerToolRunner,
  ToolExecutionMode,
  ToolRunner,
  ToolRunnerFactory
} from '../tools/toolRunner';
import { DEFAULT_CONTAINER_KBT_BASE_DIRECTORY } from '../tools/kbtToolPaths';
import {
  isWithinHostPath,
  resolveHostPath,
  resolveKbtHostPath,
  storeHostPath
} from '../tools/hostStoragePaths';
import { ProcessHelper } from '../helpers/processHelper';

export type EncodingType = 'windows-1251' | 'utf-8' | 'utf-16';

export class Configuration {
  private SIEMJVersion: string;
  private kbtPathSettingsSnapshot: string | undefined;
  private isPersistingKbtPaths = false;

  private static readonly KBT_VERSIONS_DIRECTORY_STATE_KEY = 'KBTVersionsDirectory';
  private static readonly OUTPUT_DIRECTORY_SETTING = 'outputDirectoryPath';
  private static readonly KBT_TOOL_PATH_SETTINGS = [
    'lspServerExecutablePath',
    'formatterExecutablePath'
  ];
  public static readonly KBT_PATH_SETTINGS = [
    'kbtBaseDirectory',
    'kbtVersionsDirectory',
    ...Configuration.KBT_TOOL_PATH_SETTINGS
  ];
  private constructor(context: vscode.ExtensionContext) {
    this.context = context;

    const contentType = this.getContentType();
    this.setContentType(contentType);

    const extensionName = Configuration.getExtensionDisplayName();
    this.outputChannel = vscode.window.createOutputChannel(extensionName);
    this.localizationService = new LocalizationService(vscode.env.language, context.extensionPath);

    this.diagnosticCollection = vscode.languages.createDiagnosticCollection(extensionName);
    context.subscriptions.push(this.diagnosticCollection);
  }

  public getRulesDirFilters(): string {
    return this.pathHelper.getRulesDirFilters();
  }

  /**
   * Путь к каталогу `common/rules_filters`, вычисленный относительно корня контента
   * (директории, содержащей `packages`), а не корня воркспейса VS Code.
   *
   * `getRulesDirFilters()` строит путь от `getKbFullPath()` (корень воркспейса). Если воркспейс
   * открыт на уровень выше самой базы знаний (например, папка-родитель, содержащая
   * `knowledgebase/`), сегмент базы знаний теряется, и путь промахивается. Здесь база берётся
   * из фактического корня контента, как это делает `rules_src`.
   *
   * @param contentRootPath путь к корню контента (директория `.../packages`).
   */
  public getRulesDirFiltersByContentRoot(contentRootPath: string): string {
    return path.join(path.dirname(contentRootPath), 'common', 'rules_filters');
  }
  public getContentRoots(): string[] {
    return this.pathHelper.getContentRoots();
  }
  public getPackages(): string[] {
    return this.pathHelper.getPackages();
  }
  public isKbOpened(): boolean {
    return this.pathHelper.isKbOpened();
  }
  public getRootByPath(directory: string): string {
    return this.pathHelper.getRootByPath(directory);
  }
  public getRequiredRootDirectories(): string[] {
    return this.pathHelper.getRequiredRootDirectories();
  }

  public setContentType(contentType: ContentType): void {
    if (contentType === ContentType.EDR) {
      this.pathHelper = EDRPathHelper.get();
    } else {
      this.pathHelper = SIEMPathHelper.get();
    }
    this.context.workspaceState.update('ContentType', contentType);
  }

  public setKBTVersion(kbtVersion: string): Thenable<void> {
    // Версия SIEMJ относится к конкретной поставке KBT, поэтому её кеш надо сбросить.
    this.SIEMJVersion = undefined;
    return this.context.workspaceState.update('KBTVersion', kbtVersion);
  }

  public getCurrentSIEMJVersion(): string {
    if (this.SIEMJVersion) {
      return this.SIEMJVersion;
    }

    this.SIEMJVersion = this.detectSIEMJVersionSync();
    return this.SIEMJVersion;
  }

  public async setSIEMJVersion(): Promise<void> {
    const result = (
      await this.getToolRunner().runSiemj(['-v'], { encoding: 'utf-8' })
    ).output.trim();
    const version = Configuration.parseSIEMJVersion(result);
    if (!version) {
      throw new XpException(`Unexpected SIEMJ version: ${result}`);
    }

    this.SIEMJVersion = version;
  }

  /** Извлекает мажорную версию SIEMJ из вывода `siemj -v`. */
  private static parseSIEMJVersion(output: string): string | undefined {
    const match = output.match(/siemj(?:\.real|\.exe)?\s+(\d+)\./i);
    if (!match) {
      return undefined;
    }

    return match[1] === '1' || match[1] === '2' ? match[1] : undefined;
  }

  public getLSPMode(): 'auto' | 'legacy' | 'kbt' {
    if (this.isLocalMacOS()) {
      return 'auto';
    }

    const mode = this.getWorkspaceConfiguration().get<'auto' | 'legacy' | 'kbt'>('lspMode');
    return mode ?? 'auto';
  }

  public getLSPTaxonomyPath(): string {
    const configuration = this.getKBTLSPConfiguration();
    return configuration.get<string>('taxonomy_path');
  }

  public craftLSPTaxonomyPath(): string {
    if (this.shouldUseNativeMacLspPaths()) {
      return this.getNativeMacTaxonomyFullPath();
    }

    return this.getTaxonomyFullPath();
  }

  public getLSPi18nTaxonomyPath(): string {
    const configuration = this.getKBTLSPConfiguration();
    return configuration.get<string>('taxonomy_i18n_path');
  }

  public craftLSPi18nTaxonomyPath(): string {
    if (this.shouldUseNativeMacLspPaths()) {
      return this.getNativeMacTaxonomyI18nDirPath();
    }

    return path.join(this.getTaxonomyDirPath(), 'i18n');
  }

  public async updateLSPTaxonomyPath(): Promise<void> {
    const taxonomyPath = this.craftLSPTaxonomyPath();
    await this.updateKbtLspSetting('taxonomy_path', taxonomyPath);
  }

  public async updateLSPi18nTaxonomyPath(): Promise<void> {
    const taxonomyPath = this.craftLSPi18nTaxonomyPath();
    await this.updateKbtLspSetting('taxonomy_i18n_path', taxonomyPath);
  }

  public async updateLSPSchemaTaxonomyPath(schemaPath: string): Promise<void> {
    await this.updateKbtLspSetting('schema_path', schemaPath);
  }

  public async clearLSPSchemaPath(): Promise<void> {
    await this.updateKbtLspSetting('schema_path', '');
  }

  public async ensureLspSchemaPath(): Promise<string | undefined> {
    const configuredSchemaPath = this.getKBTLSPConfiguration().get<string>('schema_path')?.trim();
    if (configuredSchemaPath && fs.existsSync(configuredSchemaPath)) {
      return configuredSchemaPath;
    }

    const contentRoots = this.getContentRoots();
    for (const contentRoot of contentRoots) {
      const contentRootFolder = path.basename(contentRoot);
      const schemaPath = this.getSchemaFullPath(contentRootFolder);
      if (fs.existsSync(schemaPath)) {
        await this.updateKbtLspSetting('schema_path', schemaPath);
        return schemaPath;
      }
    }

    const placeholderRootFolder =
      contentRoots.length > 0 ? path.basename(contentRoots[0]) : 'packages';
    const placeholderSchemaPath = this.getSchemaFullPath(placeholderRootFolder);
    await fs.promises.mkdir(path.dirname(placeholderSchemaPath), { recursive: true });
    if (!fs.existsSync(placeholderSchemaPath)) {
      await fs.promises.writeFile(placeholderSchemaPath, '{}', 'utf-8');
    }

    await this.updateKbtLspSetting('schema_path', placeholderSchemaPath);
    return placeholderSchemaPath;
  }

  private shouldUseNativeMacLspPaths(): boolean {
    return this.shouldRunLspOnHost();
  }

  /**
   * LSP-сервер запускается на хосте и получает хостовые пути: на локальной macOS и в Docker-режиме,
   * если путь до сервера задан в xpConfig.lspServerExecutablePath. Остальные инструменты XP при
   * этом могут выполняться в контейнере.
   */
  public shouldRunLspOnHost(): boolean {
    return (
      (this.isLocalMacOS() || this.shouldUseDockerToolRunner()) &&
      !!this.getResolvedLSPServerExecutablePath()
    );
  }

  /**
   * Гибридный режим: LSP-сервер на хосте + Docker-бэкенд с инструментами XP.
   * Выгружаем из запущенного контейнера на хост taxonomy из KBT.
   */
  public isHostLspWithDockerBackend(): boolean {
    return this.shouldUseDockerToolRunner() && !!this.getResolvedLSPServerExecutablePath();
  }

  /**
   * Хостовый staging-каталог, куда выгружается taxonomy из контейнера для LSP на хосте.
   */
  public getContainerLspInputsDirectory(): string {
    return path.join(this.getBaseOutputDirectoryPath(), 'lsp-inputs');
  }

  /**
   * Копирует каталог таксономии (`taxonomy.json` + `i18n/`) из запущенного контейнера на хост
   * и возвращает хостовые пути, пригодные для нативного LSP-сервера. Возвращает `undefined`,
   * если контейнер не настроен/недоступен или копирование не удалось — в этом случае вызывающий
   * код откатывается на обычную логику вычисления путей.
   */
  public async stageTaxonomyFromContainer(): Promise<
    { taxonomyPath: string; taxonomyI18nPath: string } | undefined
  > {
    const containerName = this.getWorkspaceConfiguration().get<string>('docker.containerName');
    if (!containerName) {
      Log.warn('Cannot stage KBT taxonomy from container: docker.containerName is not configured.');
      return undefined;
    }

    const containerTaxonomyDir = this.getDockerKbtToolPath(
      path.posix.join(
        'knowledgebase',
        Configuration.CONTRACTS_DIR_NAME,
        Configuration.TAXONOMY_DIR_NAME
      )
    );

    const hostTaxonomyDir = path.join(
      this.getContainerLspInputsDirectory(),
      Configuration.TAXONOMY_DIR_NAME
    );

    try {
      // `docker cp <container>:<dir> <dest>` создаёт <dest> как копию исходного каталога только
      // если <dest> ещё не существует; иначе копирует внутрь (получается вложенный taxonomy/).
      // Поэтому каждый раз пересоздаём целевой каталог с нуля и заодно получаем свежую taxonomy.
      await fs.promises.rm(hostTaxonomyDir, { recursive: true, force: true });
      await fs.promises.mkdir(path.dirname(hostTaxonomyDir), { recursive: true });

      const result = await ProcessHelper.execute(
        'docker',
        ['cp', `${containerName}:${containerTaxonomyDir}`, hostTaxonomyDir],
        { encoding: 'utf-8', outputChannel: this.getOutputChannel() }
      );

      if (result.exitCode !== 0) {
        Log.warn(
          `Failed to copy KBT taxonomy from container '${containerName}' ` +
            `('${containerTaxonomyDir}'): ${result.output}`
        );
        return undefined;
      }
    } catch (error) {
      Log.warn(`Failed to stage KBT taxonomy from container '${containerName}': ${error.message}`);
      return undefined;
    }

    const taxonomyPath = path.join(hostTaxonomyDir, 'taxonomy.json');
    const taxonomyI18nPath = path.join(hostTaxonomyDir, 'i18n');

    if (!fs.existsSync(taxonomyPath)) {
      Log.warn(
        `KBT taxonomy was copied from container '${containerName}', but '${taxonomyPath}' is missing.`
      );
      return undefined;
    }

    await this.updateKbtLspSetting('taxonomy_path', taxonomyPath);
    await this.updateKbtLspSetting('taxonomy_i18n_path', taxonomyI18nPath);

    Log.info(
      `Staged KBT taxonomy from container '${containerName}' to host path '${hostTaxonomyDir}'.`
    );

    return { taxonomyPath, taxonomyI18nPath };
  }

  private getNativeMacKbtBaseDirectory(): string {
    const basePath = this.getExplicitKbtPath('kbtBaseDirectory');
    if (basePath) {
      if (!fs.existsSync(basePath)) {
        throw new XpException(this.getMessage('Error.KbtDirectoryPathIsNoExist', basePath));
      }

      return basePath;
    }

    const lspServerExecutablePath = this.getResolvedLSPServerExecutablePath();
    if (lspServerExecutablePath) {
      const inferredBasePath = path.resolve(lspServerExecutablePath, '..', '..', '..');
      if (fs.existsSync(inferredBasePath)) {
        return inferredBasePath;
      }
    }

    throw new XpException(
      'Local KBT base directory is not configured. Set xpConfig.kbtBaseDirectory or point xpConfig.lspServerExecutablePath to a binary inside <kbt>/xp-sdk/cli/.'
    );
  }

  private getNativeMacContractsDirectory(): string {
    return path.join(
      this.getNativeMacKbtBaseDirectory(),
      'knowledgebase',
      Configuration.CONTRACTS_DIR_NAME
    );
  }

  private getNativeMacTaxonomyFullPath(): string {
    const fullPath = path.join(
      this.getNativeMacContractsDirectory(),
      Configuration.TAXONOMY_DIR_NAME,
      'taxonomy.json'
    );
    this.checkReadablePath(fullPath);
    return fullPath;
  }

  private getNativeMacTaxonomyI18nDirPath(): string {
    const fullPath = path.join(
      this.getNativeMacContractsDirectory(),
      Configuration.TAXONOMY_DIR_NAME,
      'i18n'
    );
    this.checkReadablePath(fullPath);
    return fullPath;
  }

  public getFirstWorkspaceFolder(): string {
    if (vscode.workspace.workspaceFolders.length === 0) {
      throw new XpException('Рабочая директория не найдена');
    }

    return vscode.workspace.workspaceFolders[0].uri.fsPath;
  }

  public getMessage(
    messageKey: string,
    ...args: (string | number | boolean | undefined | null)[]
  ): string {
    return this.localizationService.getMessage(messageKey, ...args);
  }

  public getKbFullPath(): string {
    return this.pathHelper.getKbPath();
  }

  public static getContentTypeBySubDirectories(subDirectories: string[]): ContentType | undefined {
    const EDRpathHelper = EDRPathHelper.get();
    const SIEMpathHelper = SIEMPathHelper.get();
    const EDRrequiredRootDirectories = EDRpathHelper.getRequiredRootDirectories()
      .map(function (d) {
        return d.split(path.sep)[0];
      })
      .filter((elem, index, self) => {
        return index === self.indexOf(elem);
      });
    const SIEMrequiredRootDirectories = SIEMpathHelper.getRequiredRootDirectories()
      .map(function (d) {
        return d.split(path.sep)[0];
      })
      .filter((elem, index, self) => {
        return index === self.indexOf(elem);
      });

    if (EDRrequiredRootDirectories.every((folder) => subDirectories.includes(folder))) {
      return ContentType.EDR;
    }

    if (SIEMrequiredRootDirectories.every((folder) => subDirectories.includes(folder))) {
      return ContentType.SIEM;
    }

    return undefined;
  }

  /**
   * Очищает все диагностики и добавляет новые
   * @param diagnostics
   */
  public resetDiagnostics(diagnostics: FileDiagnostics[]): void {
    this.diagnosticCollection.clear();
    for (const diagnostic of diagnostics) {
      this.diagnosticCollection.set(diagnostic.uri, diagnostic.diagnostics);
    }
  }

  /**
   * TODO: инкапсулировать доступ к диагностикам
   * @returns
   */
  public getDiagnosticCollection(): vscode.DiagnosticCollection {
    return this.diagnosticCollection;
  }

  public addDiagnosticCollection(uri: string, addedDiag: vscode.Diagnostic): void {
    const fileUri = vscode.Uri.file(uri);
    if (!this.diagnosticCollection.has(fileUri)) {
      this.diagnosticCollection.set(fileUri, [addedDiag]);
      return;
    }

    // Копируем имеющие и добавляем новые.
    const prevDiags = this.diagnosticCollection.get(fileUri);
    const newDiags: vscode.Diagnostic[] = [];
    prevDiags.forEach((d) => newDiags.push(d));
    newDiags.push(addedDiag);

    this.diagnosticCollection.set(fileUri, newDiags);
  }

  public getOutputChannel(): vscode.OutputChannel {
    return this.outputChannel;
  }

  public getExtensionMode(): vscode.ExtensionMode {
    return this.context.extensionMode;
  }

  public getToolExecutionMode(): ToolExecutionMode {
    const mode = this.getWorkspaceConfiguration().get<ToolExecutionMode>('toolExecutionMode');
    return mode ?? 'auto';
  }

  public isLocalMacOS(): boolean {
    return process.platform === 'darwin' && !vscode.env.remoteName;
  }

  public shouldUseDockerToolRunner(): boolean {
    return ToolRunnerFactory.resolveMode(this.getToolExecutionMode()) === 'docker';
  }

  public getToolRunner(): ToolRunner {
    return ToolRunnerFactory.create({
      mode: this.getToolExecutionMode(),
      kbtBaseDirectory: this.tryGetKbtBaseDirectoryForLocalRunner(),
      outputDirectoryPath: this.getBaseOutputDirectoryPath(),
      docker: {
        containerName: this.getWorkspaceConfiguration().get<string>('docker.containerName'),
        composeFile: this.getWorkspaceConfiguration().get<string>('docker.composeFile'),
        serviceName: this.getWorkspaceConfiguration().get<string>('docker.serviceName'),
        workspaceHostPath: this.getWorkspaceConfiguration().get<string>('docker.workspaceHostPath'),
        workspaceContainerPath: this.getWorkspaceConfiguration().get<string>(
          'docker.workspaceContainerPath'
        ),
        kbtBaseDirectory: this.getWorkspaceConfiguration().get<string>('docker.kbtBaseDirectory'),
        outputDirectoryPath: this.getDockerOutputDirectoryPath()
      }
    });
  }

  public getMacOSShowContainerSetupPrompt(): boolean {
    return this.getWorkspaceConfiguration().get<boolean>('macos.showContainerSetupPrompt') ?? true;
  }

  public async setMacOSShowContainerSetupPrompt(value: boolean): Promise<void> {
    await this.getWorkspaceConfiguration().update('macos.showContainerSetupPrompt', value, true);
  }

  public getContext(): vscode.ExtensionContext {
    return this.context;
  }

  public getExtensionUri(): vscode.Uri {
    return this.context.extensionUri;
  }

  public getExtensionPath(): string {
    return this.context.extensionPath;
  }

  public static getExtensionDisplayName(): string {
    return 'eXtraction and Processing';
  }

  public static getExtensionDirectoryName(): string {
    return 'eXtractionAndProcessing';
  }

  public getOsType(): OsType {
    const osType = os.platform();
    switch (osType) {
      case 'win32':
        return OsType.Windows;
      case 'linux':
        return OsType.Linux;
      case 'darwin':
        return OsType.Mac;
      default:
        throw new Error(`Платформа ${osType} не поддерживается`);
    }
  }

  public getSiemjOutputEncoding(): EncodingType {
    switch (this.getOsType()) {
      case OsType.Windows:
        return 'windows-1251';
      case OsType.Linux:
        return 'utf-8';
      case OsType.Mac:
        return 'utf-8';
      default:
        throw new XpException('Платформа не поддерживается');
    }
  }

  /**
   * Возвращает путь к директории со всеми SDK утилитами.
   * @returns путь к директории со всеми SDK утилитами.
   */
  public getKbtBaseDirectory(): string {
    if (this.shouldUseDockerToolRunner()) {
      return (
        this.getWorkspaceConfiguration().get<string>('docker.kbtBaseDirectory') ||
        DEFAULT_CONTAINER_KBT_BASE_DIRECTORY
      );
    }

    // Явно заданный пользователем путь приоритетнее пути, собранного из директории с версиями
    // KBT: иначе настройка ни на что не влияет и её правки выглядят как проигнорированные.
    const explicitBaseDirectory = this.getExplicitKbtPath('kbtBaseDirectory');
    if (explicitBaseDirectory) {
      if (!fs.existsSync(explicitBaseDirectory)) {
        throw new XpException(
          this.getMessage('Error.KbtDirectoryPathIsNoExist', explicitBaseDirectory)
        );
      }

      return explicitBaseDirectory;
    }

    const kbtVersionsDirectory = this.getKbtVersionsDirectory();
    const currentKBTVersion = this.getKbtVersion();
    if (!kbtVersionsDirectory || !currentKBTVersion) {
      throw new XpException(this.getMessage('Error.KbtDirectoryPathIsNotSet'));
    }

    const kbtBasePath = path.join(kbtVersionsDirectory, currentKBTVersion);
    if (!fs.existsSync(kbtBasePath)) {
      throw new XpException(this.getMessage('Error.KbtDirectoryPathIsNoExist', kbtBasePath));
    }

    return kbtBasePath;
  }

  /**
   * Возвращает значение настройки, заданное пользователем явно (в folder-, workspace- или
   * user-настройках). Значения по умолчанию не учитываются.
   */
  private getExplicitSetting(section: string): string | undefined {
    const setting = this.getWorkspaceConfiguration().inspect<string>(section);
    const value = setting?.workspaceFolderValue ?? setting?.workspaceValue ?? setting?.globalValue;

    return value?.trim() || undefined;
  }

  public resolveHostPath(value: string): string {
    return resolveHostPath(value, this.context.globalStorageUri.fsPath);
  }

  public storeHostPath(value: string): string {
    return storeHostPath(value, this.context.globalStorageUri.fsPath);
  }

  private resolveKbtHostPath(value: string): string {
    return resolveKbtHostPath(value, this.context.globalStorageUri.fsPath);
  }

  private getExplicitKbtPath(section: string): string | undefined {
    return this.resolveKbtHostPath(this.getExplicitSetting(section));
  }

  /**
   * Записывает значение настройки в ту область (folder/workspace/user), где она уже задана явно,
   * а если нигде не задана, то в пользовательские настройки. Так найденные расширением пути
   * становятся видны в настройках и их можно поменять.
   *
   * @returns была ли настройка изменена.
   */
  public async updateSetting(section: string, value: string): Promise<boolean> {
    const configuration = this.getWorkspaceConfiguration();
    const setting = configuration.inspect<string>(section);

    let target = vscode.ConfigurationTarget.Global;
    if (setting?.workspaceFolderValue !== undefined) {
      target = vscode.ConfigurationTarget.WorkspaceFolder;
    } else if (setting?.workspaceValue !== undefined) {
      target = vscode.ConfigurationTarget.Workspace;
    }

    if (this.getExplicitSetting(section) === value) {
      return false;
    }

    await configuration.update(section, value, target, false);
    return true;
  }

  /**
   * Возвращает актуальную версию KBT.
   *
   * Версия выбирается в директории с версиями (xpConfig.kbtVersionsDirectory): та, на которую
   * указывает xpConfig.kbtBaseDirectory, запомненная ранее или первая доступная. Если же
   * xpConfig.kbtBaseDirectory указывает за пределы директории с версиями, это отдельно
   * подложенная поставка (например, тестовая сборка), и версия берётся из неё.
   */
  public resolveKbtVersion(): string | undefined {
    const kbtVersionsDirectory = this.getKbtVersionsDirectory();
    const explicitBaseDirectory = this.getExplicitKbtPath('kbtBaseDirectory');
    if (explicitBaseDirectory) {
      if (!this.isKbtBaseDirectoryFromVersions(explicitBaseDirectory)) {
        return path.basename(explicitBaseDirectory);
      }

      if (
        this.isSamePath(path.dirname(explicitBaseDirectory), kbtVersionsDirectory) &&
        fs.existsSync(explicitBaseDirectory)
      ) {
        return path.basename(explicitBaseDirectory);
      }
    }

    if (!kbtVersionsDirectory || !fs.existsSync(kbtVersionsDirectory)) {
      Log.warn(`KBT versions directory not found: '${kbtVersionsDirectory}'`);
      return undefined;
    }

    const cachedKbtVersion = this.getKbtVersion();
    if (cachedKbtVersion && fs.existsSync(path.join(kbtVersionsDirectory, cachedKbtVersion))) {
      return cachedKbtVersion;
    }

    const kbtVersionFolders = fs
      .readdirSync(kbtVersionsDirectory)
      .filter((folder) => folder.match(/^kbt(\.\d+)+$/))
      .sort();

    if (kbtVersionFolders.length === 0) {
      Log.warn(`No KBT version folders found in '${kbtVersionsDirectory}'`);
      return undefined;
    }

    return kbtVersionFolders[0];
  }

  /**
   * Выбирает версию KBT, если она ещё не выбрана или указывает на несуществующую директорию,
   * и прописывает в настройках найденные пути к KBT.
   */
  public async autoSelectKbtVersionIfNeeded(): Promise<void> {
    this.isPersistingKbtPaths = true;
    try {
      await this.migrateKbtHostPaths();
      if (this.shouldUseDockerToolRunner()) {
        return;
      }

      const kbtVersion = this.resolveKbtVersion();
      if (!kbtVersion) {
        return;
      }

      if (kbtVersion !== this.getKbtVersion()) {
        await this.setKBTVersion(kbtVersion);
        Log.info(`Automatically selected KBT version: ${kbtVersion}`);
      }

      await this.writeKbtPaths(kbtVersion, false);
    } catch (error) {
      Log.warn(`Failed to auto-select KBT: ${error.message}`);
    } finally {
      this.isPersistingKbtPaths = false;
      this.rememberKbtPathSettings();
    }
  }

  /**
   * Прописывает в настройках директорию с версиями KBT и директорию выбранной версии, а также
   * найденные в ней LSP-сервер и форматтер.
   *
   * Если xpConfig.kbtBaseDirectory указывает на поставку вне директории с версиями, она остаётся
   * как есть: это осознанная подмена версии, и выбор версии из списка её не затирает, пока
   * пользователь не выберет версию явно (`selectFromVersions`).
   */
  public async persistKbtPaths(kbtVersion: string, selectFromVersions = false): Promise<void> {
    this.isPersistingKbtPaths = true;
    try {
      await this.migrateKbtHostPaths();
      await this.writeKbtPaths(kbtVersion, selectFromVersions);
    } finally {
      this.isPersistingKbtPaths = false;
      this.rememberKbtPathSettings();
    }
  }

  private async migrateHostPathSetting(
    configuration: vscode.WorkspaceConfiguration,
    section: string,
    resolve: (value: string) => string
  ): Promise<void> {
    const setting = configuration.inspect<string>(section);
    if (!setting) {
      return;
    }
    const scopes: [string | undefined, vscode.ConfigurationTarget][] = [
      [setting.globalValue, vscode.ConfigurationTarget.Global],
      [setting.workspaceValue, vscode.ConfigurationTarget.Workspace],
      [setting.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder]
    ];
    for (const [value, target] of scopes) {
      if (!value) {
        continue;
      }
      const resolved = resolve(value);
      const portable = this.storeHostPath(resolved);
      if (portable !== resolved && portable !== value) {
        await configuration.update(section, portable, target, false);
      }
    }
  }

  private async migrateKbtHostPaths(): Promise<void> {
    const configuration = this.getWorkspaceConfiguration();
    for (const section of Configuration.KBT_PATH_SETTINGS) {
      await this.migrateHostPathSetting(configuration, section, (value) =>
        this.resolveKbtHostPath(value.trim())
      );
    }

    const stateKey = Configuration.KBT_VERSIONS_DIRECTORY_STATE_KEY;
    const previousDirectory = this.context.globalState.get<string>(stateKey);
    if (previousDirectory) {
      const portable = this.storeHostPath(this.resolveKbtHostPath(previousDirectory));
      if (portable !== previousDirectory) {
        await this.context.globalState.update(stateKey, portable);
      }
    }
  }

  private async writeKbtPaths(kbtVersion: string, selectFromVersions: boolean): Promise<void> {
    const kbtVersionsDirectory = this.getKbtVersionsDirectory();
    const previousBaseDirectory = this.getExplicitKbtPath('kbtBaseDirectory');

    if (fs.existsSync(kbtVersionsDirectory)) {
      await this.updateKbtPathSetting('kbtVersionsDirectory', kbtVersionsDirectory);
    }

    const isBaseDirectoryFromVersions =
      !previousBaseDirectory || this.isKbtBaseDirectoryFromVersions(previousBaseDirectory);
    const kbtBaseDirectory = path.join(kbtVersionsDirectory, kbtVersion);
    if ((selectFromVersions || isBaseDirectoryFromVersions) && fs.existsSync(kbtBaseDirectory)) {
      await this.updateKbtPathSetting('kbtBaseDirectory', kbtBaseDirectory);
      if (previousBaseDirectory) {
        await this.rebaseKbtToolSettings(previousBaseDirectory, kbtBaseDirectory);
      }
    }

    await this.persistDetectedKbtToolPaths();

    await this.context.globalState.update(
      Configuration.KBT_VERSIONS_DIRECTORY_STATE_KEY,
      this.storeHostPath(kbtVersionsDirectory)
    );
  }

  /**
   * Пути к LSP-серверу и форматтеру, заданные внутри прежней версии KBT, переносятся в новую.
   * Пути вне KBT заданы пользователем отдельно и не меняются.
   */
  private async rebaseKbtToolSettings(
    previousBaseDirectory: string,
    kbtBaseDirectory: string
  ): Promise<void> {
    for (const section of Configuration.KBT_TOOL_PATH_SETTINGS) {
      const toolPath = this.getExplicitKbtPath(section);
      if (!toolPath) {
        continue;
      }

      const relativePath = path.relative(previousBaseDirectory, toolPath);
      if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        continue;
      }

      const newToolPath = path.join(kbtBaseDirectory, relativePath);
      if (fs.existsSync(newToolPath)) {
        await this.updateKbtPathSetting(section, newToolPath);
      }
    }
  }

  /**
   * Прописывает в настройках найденные в KBT LSP-сервер и форматтер. На macOS в KBT нет нативных
   * сборок, а в Docker-режиме утилиты лежат в контейнере, поэтому там пути не ищутся.
   */
  private async persistDetectedKbtToolPaths(): Promise<void> {
    if (this.isLocalMacOS() || this.shouldUseDockerToolRunner()) {
      return;
    }

    const detectors: [string, () => string | undefined][] = [
      [
        'lspServerExecutablePath',
        () => (this.getLSPMode() === 'legacy' ? undefined : this.getKBTLSPFullPath())
      ],
      ['formatterExecutablePath', () => this.getResolvedFormatterExecutablePath()]
    ];

    for (const [section, detect] of detectors) {
      if (this.getExplicitSetting(section)) {
        continue;
      }

      try {
        const toolPath = detect();
        if (toolPath) {
          await this.updateKbtPathSetting(section, toolPath);
        }
      } catch (error) {
        Log.warn(`Failed to detect xpConfig.${section}: ${error.message}`);
      }
    }
  }

  private async updateKbtPathSetting(section: string, value: string): Promise<void> {
    if (await this.updateSetting(section, this.storeHostPath(value))) {
      Log.info(`Updated xpConfig.${section} to: ${value}`);
    }
  }

  /**
   * Директория KBT выбрана из директории с версиями: текущей или той, что была задана при
   * прошлом выборе версии (после смены директории с версиями выбор нужно сделать заново).
   */
  private isKbtBaseDirectoryFromVersions(kbtBaseDirectory: string): boolean {
    const parentDirectory = path.dirname(kbtBaseDirectory);
    return [
      this.getKbtVersionsDirectory(),
      this.resolveKbtHostPath(
        this.context.globalState.get<string>(Configuration.KBT_VERSIONS_DIRECTORY_STATE_KEY)
      )
    ].some(
      (versionsDirectory) =>
        versionsDirectory && this.isSamePath(parentDirectory, versionsDirectory)
    );
  }

  private isSamePath(first: string, second: string): boolean {
    const normalize = (value: string) => {
      const resolved = path.resolve(value);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };

    return normalize(first) === normalize(second);
  }

  /**
   * Запоминает текущие значения путей к KBT, чтобы отличать записи расширения от правок
   * пользователя (см. {@link haveKbtPathSettingsChanged}).
   */
  public rememberKbtPathSettings(): void {
    this.kbtPathSettingsSnapshot = this.getKbtPathSettingsSnapshot();
  }

  /**
   * Изменились ли пути к KBT с момента последнего {@link rememberKbtPathSettings}. События смены
   * настроек от собственных записей расширения так отсеиваются и не предлагают перезагрузку.
   */
  public haveKbtPathSettingsChanged(): boolean {
    if (this.isPersistingKbtPaths) {
      return false;
    }

    return this.getKbtPathSettingsSnapshot() !== this.kbtPathSettingsSnapshot;
  }

  private getKbtPathSettingsSnapshot(): string {
    return JSON.stringify(
      Configuration.KBT_PATH_SETTINGS.map((section) => this.getExplicitSetting(section) ?? null)
    );
  }

  /**
   * Сбрасывает запомненные значения, производные от путей к KBT, чтобы после смены настроек
   * они не переиспользовались.
   */
  public async resetKbtCaches(): Promise<void> {
    this.SIEMJVersion = undefined;
    await this.context.workspaceState.update('KBTVersion', undefined);
  }

  public getKbtVersionsDirectory(): string {
    const kbtVersionsDirectory = this.getExplicitKbtPath('kbtVersionsDirectory');
    if (kbtVersionsDirectory) {
      return kbtVersionsDirectory;
    }

    const globalStorageUri = this.context.globalStorageUri;
    return vscode.Uri.joinPath(globalStorageUri, 'kbt').fsPath;
  }

  /**
   * Возвращает внутреннее имя расширения.
   * @returns внутреннее имя расширения.
   */
  public getExtensionSettingsPrefix(): string {
    return this.CONFIGURATION_PREFIX;
  }

  /**
   * Возвращает полный идентификатор расширения вида publisher.name.
   * @returns идентификатор расширения.
   */
  public getExtensionId(): string {
    return this.context.extension.id;
  }

  public getResourcesUri(): vscode.Uri {
    const templatesUri = vscode.Uri.joinPath(this.getExtensionUri(), 'templates');
    return templatesUri;
  }

  public getContentType(): ContentType {
    const contentTypeString = this.context.workspaceState.get<string>('ContentType');
    const contentType: ContentType = ContentType[contentTypeString];
    return contentType;
  }

  public getKbtVersion(): string {
    return this.context.workspaceState.get<string>('KBTVersion');
  }

  public getSiemjPath(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('extra-tools/siemj/siemj');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'siemj.exe';
        break;
      case OsType.Linux:
        appName = 'siemj';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'extra-tools', 'siemj', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getSiemkbTestsPath(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('build-tools/siemkb_tests');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'siemkb_tests.exe';
        break;
      case OsType.Linux:
        appName = 'siemkb_tests';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), this.BUILD_TOOLS_DIR_NAME, appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getRccCli(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('xp-sdk/cli/rcc');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'rcc.exe';
        break;
      case OsType.Linux:
        appName = 'rcc';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'xp-sdk', 'cli', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getMkTablesPath(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('build-tools/mktables');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'mktables.exe';
        break;
      case OsType.Linux:
        appName = 'mktables';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'build-tools', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getFPTAFillerPath(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('xp-sdk/fpta_filler');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'fpta_filler.exe';
        break;
      case OsType.Linux:
        appName = 'fpta_filler';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'xp-sdk', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getLocalizationBuilder(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('build-tools/build_l10n_rules');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'build_l10n_rules.exe';
        break;
      case OsType.Linux:
        appName = 'build_l10n_rules';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'build-tools', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getSiemKBTests(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('build-tools/siemkb_tests');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'siemkb_tests.exe';
        break;
      case OsType.Linux:
        appName = 'siemkb_tests';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'build-tools', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getNormalizerCli(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('xp-sdk/cli/normalizer-cli');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'normalizer-cli.exe';
        break;
      case OsType.Linux:
        appName = 'normalizer-cli';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'xp-sdk', 'cli', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getNormalizer(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('build-tools/normalize');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'normalize.exe';
        break;
      case OsType.Linux:
        appName = 'normalize';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'build-tools', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getKbPackFullPath(): string {
    const appName = 'kbpack.dll';
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath(path.posix.join('extra-tools', 'kbpack', appName));
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'extra-tools', 'kbpack', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getEvtxToJsonToolFullPath(): string {
    // В Docker-режиме конвертер запускается в Linux-контейнере с инструментами XP.
    if (this.shouldUseDockerToolRunner()) {
      return path.join(this.getExtensionPath(), 'tools', 'linux_gnu', 'evtx_converter');
    }

    let appPath = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appPath = path.join('win32', 'evtx_converter.exe');
        break;
      case OsType.Linux:
        appPath = path.join('linux_gnu', 'evtx_converter');
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }
    const fullPath = path.join(this.getExtensionPath(), 'tools', appPath);
    return fullPath;
  }

  public getEcatestFullPath(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('build-tools/ecatest');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'ecatest.exe';
        break;
      case OsType.Linux:
        appName = 'ecatest';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getKbtBaseDirectory(), 'build-tools', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getEvtTestsFullPath(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath('xp-sdk/cli/evt-tests');
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'evt-tests.exe';
        break;
      case OsType.Linux:
        appName = 'evt-tests';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    const fullPath = path.join(this.getSiemSdkDirectoryPath(), 'cli', appName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getKBTLSPFullPath(): string {
    if (this.shouldUseDockerToolRunner()) {
      return null;
    }

    let appName = '';
    switch (this.getOsType()) {
      case OsType.Windows:
        appName = 'evt-xp-language-server.exe';
        break;
      case OsType.Linux:
        appName = 'evt-xp-language-server';
        break;
      case OsType.Mac:
        throw new XpException(this.getMessage('Error.MacOsIsNotNativelySupported'));

      default:
        throw new XpException('Платформа не поддерживается');
    }

    let fullPath = path.join(this.getSiemSdkDirectoryPath(), 'cli', appName);
    if (!fs.existsSync(fullPath)) {
      Log.warn(`Can't find LSP server executable in KBT directory: '${fullPath}'.`);
      return null;
    }

    return fullPath;
  }

  public getOutputDirectoryPath(rootFolder?: string): string {
    if (rootFolder) {
      return path.join(this.getBaseOutputDirectoryPath(), rootFolder);
    } else {
      return this.getBaseOutputDirectoryPath();
    }
  }

  public getCorrelationDefaultsFileName(): string {
    return 'correlation_defaults.json';
  }

  public getCorrelationDefaultsFilePath(rootFolder: string): string {
    return path.join(
      this.getOutputDirectoryPath(rootFolder),
      this.getCorrelationDefaultsFileName()
    );
  }

  public getSchemaFileName(): string {
    return 'schema.json';
  }

  public getSchemaFullPath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getSchemaFileName());
  }

  public getWhitelistingPath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getWhitelistingFileName());
  }

  public getWhitelistingFileName(): string {
    return 'whitelisting_graph.json ';
  }

  public getNormalizedEventsFileName(): string {
    return 'norm_events.json';
  }

  public getNormalizedEventsFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getNormalizedEventsFileName());
  }

  public getNotNormalizedEventsFileName(): string {
    return 'not_normalized.json';
  }

  public getEnrichedEventsFileName(): string {
    return 'enrich_events.json';
  }

  public getEnrichedEventsFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getEnrichedEventsFileName());
  }

  public getCorrelatedEventsFileName(): string {
    return 'corr_events.json';
  }

  public getCorrelatedEventsFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getCorrelatedEventsFileName());
  }

  public getRuleLocaleLocalizationFilePath(rootFolder: string): string {
    switch (vscode.env.language) {
      case 'ru': {
        return this.getRuRuleLocalizationFilePath(rootFolder);
      }
      case 'en': {
        return this.getEnRuleLocalizationFilePath(rootFolder);
      }
      // English by default.
      default: {
        return this.getEnRuleLocalizationFilePath(rootFolder);
      }
    }
  }

  public getRuRuleLocalizationFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getRuRuleLocalizationFileName());
  }

  public getEnRuleLocalizationFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getEnRuleLocalizationFileName());
  }

  public getRuRuleLocalizationFileName(): string {
    return 'ru_events.json';
  }

  public getEnRuleLocalizationFileName(): string {
    return 'en_events.json';
  }

  public getLangsDirName(): string {
    return 'langs';
  }

  public getRuLangFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getLangsDirName(), 'ru.lang');
  }

  public getEnLangFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getLangsDirName(), 'en.lang');
  }

  // Пути к файлам зависят от текущего режима работы
  // При смене режима SIEM/EDR заменяется реализация _pathHelper

  public getNormalizationsGraphFileName(): string {
    return this.pathHelper.getNormalizationsGraphFileName();
  }

  public getAggregationGraphFileName(): string {
    return this.pathHelper.getAggregationsGraphFileName();
  }

  public getEnrichmentsGraphFileName(): string {
    return this.pathHelper.getEnrichmentsGraphFileName();
  }

  public getCorrelationsGraphFileName(): string {
    return this.pathHelper.getCorrelationsGraphFileName();
  }

  public getNormalizationsGraphFilePath(rootFolder: string): string {
    return path.join(
      this.getOutputDirectoryPath(rootFolder),
      this.pathHelper.getNormalizationsGraphFileName()
    );
  }

  public getTestPipelineConfigName(): string {
    return 'test_pipeline_config_file.json';
  }

  public getEnrichmentsGraphFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getEnrichmentsGraphFileName());
  }

  public getCorrelationsGraphFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getCorrelationsGraphFileName());
  }

  public getAggregationsGraphFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getAggregationGraphFileName());
  }

  public getLocalizationsFolder(): string {
    return this.pathHelper.getLocalizationsFolder();
  }

  public getFptaDbFileName(): string {
    return 'fpta_db.db';
  }

  public getFptaDbFilePath(rootFolder: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), this.getFptaDbFileName());
  }

  public getExtensionTmpDirectoryPath(rootFolder?: string): string {
    let systemTmpPath: string;
    if (rootFolder) {
      systemTmpPath = path.join(os.tmpdir(), Configuration.getExtensionDirectoryName(), rootFolder);
    } else {
      systemTmpPath = path.join(os.tmpdir(), Configuration.getExtensionDirectoryName());
    }

    return systemTmpPath;
  }

  public getTmpDirectoryPath(rootFolder?: string): string {
    const tmpDirName = 'tmp';
    if (rootFolder) {
      return path.join(
        os.tmpdir(),
        Configuration.getExtensionDirectoryName(),
        tmpDirName,
        rootFolder
      );
    } else {
      return path.join(os.tmpdir(), Configuration.getExtensionDirectoryName(), tmpDirName);
    }
  }

  public getTmpSiemjConfigPath(rootFolder: string): string {
    return path.join(
      this.getRandTmpSubDirectoryPath(rootFolder),
      Configuration.SIEMJ_CONFIG_FILENAME
    );
  }

  public getRandTmpSubDirectoryPath(rootFolder?: string): string {
    return path.join(this.getOutputDirectoryPath(rootFolder), Guid.create().toString());
  }

  public getSiemSdkDirectoryPath(): string {
    const dirName = 'xp-sdk';
    const fullPath = path.join(this.getKbtBaseDirectory(), dirName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  public getBuildToolsDirectoryFullPath(): string {
    const dirName = 'build-tools';
    const fullPath = path.join(this.getKbtBaseDirectory(), dirName);
    this.checkKbtSingleToolPath(fullPath);

    return fullPath;
  }

  /**
   * Возвращает путь к папке с директориями контрактов из KBT.
   * @returns путь к папке с директориями контрактов.
   */
  private getContractsDirectory(): string {
    if (this.shouldUseDockerToolRunner()) {
      return this.getDockerKbtToolPath(
        path.posix.join('knowledgebase', Configuration.CONTRACTS_DIR_NAME)
      );
    }

    return path.join(this.getKbtBaseDirectory(), 'knowledgebase', Configuration.CONTRACTS_DIR_NAME);
  }

  /**
   * Возвращает путь к файлу описания таксономии.
   * @returns путь к файлу описания таксономии.
   */
  public getTaxonomyFullPath(): string {
    const taxonomyFileName = 'taxonomy.json';
    const fullPath = path.join(
      this.getContractsDirectory(),
      Configuration.TAXONOMY_DIR_NAME,
      taxonomyFileName
    );
    this.checkReadablePath(fullPath);

    return fullPath;
  }

  /**
   * Возвращает путь к директории с таксономией.
   * @returns путь к директории с таксономией.
   */
  public getTaxonomyDirPath(): string {
    const fullPath = path.join(this.getContractsDirectory(), Configuration.TAXONOMY_DIR_NAME);
    this.checkReadablePath(fullPath);

    return fullPath;
  }

  public getOriginsFilePath(): string {
    const fullPath = path.join(this.getExtensionPath(), 'content_templates', 'origins', 'sec.json');
    return fullPath;
  }

  /**
   * Возвращает путь к файлу дополнения формул нормализации.
   * @returns путь к файлу дополнения формул нормализации.
   */
  public getAppendixFullPath(): string {
    const appendixFileName = 'appendix.xp';
    const fullPath = path.join(this.getContractsDirectory(), 'xp_appendix', appendixFileName);
    this.checkReadablePath(fullPath);

    return fullPath;
  }

  /**
   * Возвращает путь к файлу описания контрактов табличных списков.
   * @returns путь к файлу описания контрактов табличных списков.
   */
  public getTablesContract(): string {
    const tabularContractsFileName = 'tables_contract.yaml';
    const fullPath = path.join(
      this.getContractsDirectory(),
      'tabular_lists',
      tabularContractsFileName
    );
    this.checkReadablePath(fullPath);

    return fullPath;
  }

  /**
   * Префикс ObjectId, определяющий тип создаваемого контента.
   * @returns префикс создаваемого контента.
   */
  public getContentPrefix(): string {
    const configuration = this.getWorkspaceConfiguration();
    const contentPrefix = configuration.get<string>('origin.contentPrefix');
    return contentPrefix;
  }

  public async setContentPrefix(prefix: string): Promise<void> {
    const configuration = this.getWorkspaceConfiguration();
    const origin = configuration.get<Origin>('origin');
    origin.contentPrefix = prefix;
    await configuration.update('origin', origin, true, false);
  }

  public getWorkspaceConfiguration(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(this.CONFIGURATION_PREFIX);
  }

  public getKBTLSPConfiguration(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(this.LSP_CONFIGURATION_PREFIX);
  }

  private async updateKbtLspSetting(
    section: 'taxonomy_path' | 'taxonomy_i18n_path' | 'schema_path',
    value: string
  ): Promise<void> {
    const configuration = this.getKBTLSPConfiguration();
    await configuration.update(section, value, vscode.ConfigurationTarget.Global, false);
    await configuration.update(section, value, vscode.ConfigurationTarget.Workspace, false);
  }

  /**
   * Возвращает таймаут работы коррелятора.
   * @returns
   */
  public getСorrelatorTimeoutPerSecond(): number {
    const configuration = this.getWorkspaceConfiguration();
    const correlatorTimeout = configuration.get<number>('correlatorTimeout');
    return correlatorTimeout;
  }

  public getDirectLSPServerExecutablePath(): string {
    const configuration = this.getWorkspaceConfiguration();
    const lspServerExecutablePath = configuration.get<string>('lspServerExecutablePath');
    return this.resolveKbtHostPath(lspServerExecutablePath);
  }

  /**
   * Внешний LSP-сервер: явно заданный в xpConfig.lspServerExecutablePath (даже если файла по этому
   * пути нет) или найденный в каталоге KBT. Если он есть, встроенный LSP не запускается.
   */
  public getExternalLSPServerPath(): string | undefined {
    if (this.getLSPMode() === 'legacy') {
      return undefined;
    }

    return (
      this.getExplicitKbtPath('lspServerExecutablePath') ??
      this.getResolvedLSPServerExecutablePath()
    );
  }

  public getDirectFormatterExecutablePath(): string {
    const configuration = this.getWorkspaceConfiguration();
    const formatterExecutablePath = configuration.get<string>('formatterExecutablePath');
    return this.resolveKbtHostPath(formatterExecutablePath);
  }

  public getResolvedLSPServerExecutablePath(): string | undefined {
    if (this.getLSPMode() === 'legacy') {
      return undefined;
    }

    const configuredPath = this.getDirectLSPServerExecutablePath();
    if (configuredPath) {
      if (!fs.existsSync(configuredPath)) {
        Log.warn(`Configured LSP server executable was not found: '${configuredPath}'.`);
        return undefined;
      }

      // На macOS/Linux скачанный бинарь часто приходит без бита исполнения (или под
      // карантином Gatekeeper). Без этой проверки путь считается валидным, spawn падает
      // с EACCES уже внутри LSP-клиента, и пользователь видит невнятное
      // «Cannot call write after a stream was destroyed». Проверяем исполнимость заранее.
      if (process.platform !== 'win32') {
        try {
          fs.accessSync(configuredPath, fs.constants.X_OK);
        } catch {
          Log.warn(
            `Configured LSP server executable is not runnable: '${configuredPath}'. ` +
              `Make it executable (chmod +x '${configuredPath}') and, on macOS, clear the ` +
              `quarantine attribute (xattr -dr com.apple.quarantine '${path.dirname(configuredPath)}').`
          );
          return undefined;
        }
      }

      return configuredPath;
    }

    if (this.isLocalMacOS()) {
      return undefined;
    }

    if (this.shouldUseDockerToolRunner()) {
      return undefined;
    }

    return this.getKBTLSPFullPath() ?? undefined;
  }

  public getResolvedFormatterExecutablePath(): string | undefined {
    const configuredPath = this.getDirectFormatterExecutablePath();
    if (configuredPath) {
      if (!fs.existsSync(configuredPath)) {
        Log.warn(`Configured formatter executable was not found: '${configuredPath}'.`);
        return undefined;
      }

      return configuredPath;
    }

    const kbtBaseDirectory = this.getKbtBaseDirectory();
    const formatterName =
      process.platform === 'win32' ? 'evt-xp-formatter.exe' : 'evt-xp-formatter';
    const formatterPath = path.join(kbtBaseDirectory, 'xp-sdk', 'cli', formatterName);

    if (!this.shouldUseDockerToolRunner() && !fs.existsSync(formatterPath)) {
      Log.warn(`Can't find formatter executable in KBT directory: '${formatterPath}'.`);
      return undefined;
    }

    return formatterPath;
  }

  /**
   * Проверяет, что LSP-сервер удаётся найти, и пишет об этом в лог.
   *
   * Найденный путь намеренно не сохраняется в настройки: он производный от версии KBT, и
   * сохранённое значение продолжает указывать на прежнюю поставку после её смены.
   */
  public autoSetLspServerExecutablePath(): void {
    if (!this.isLocalMacOS() && this.getLSPMode() === 'legacy') {
      Log.info('Skipping KBT LSP auto-detection because xpConfig.lspMode=legacy.');
      return;
    }

    if (this.isLocalMacOS()) {
      Log.info(
        'Skipping KBT LSP auto-detection on macOS. Set xpConfig.lspServerExecutablePath to use a native XPLang language server.'
      );
      return;
    }

    if (this.shouldUseDockerToolRunner()) {
      Log.info(
        'Skipping local KBT LSP auto-detection in Docker tool execution mode. Set xpConfig.lspServerExecutablePath to run an XPLang language server on the host; the containerized KBT LSP is not launched because host file URIs are not mapped into the LSP protocol yet.'
      );
      return;
    }

    if (this.getExplicitKbtPath('lspServerExecutablePath')) {
      return;
    }

    try {
      const fullPath = this.getResolvedLSPServerExecutablePath();
      if (fullPath) {
        Log.info(`Detected LSP server executable: ${fullPath}`);
      } else {
        Log.warn('LSP server executable not found');
      }
    } catch (error) {
      Log.warn(`Failed to detect the LSP server executable: ${error.message}`);
    }
  }

  public getLogLevel(): LogLevel {
    const configuration = this.getWorkspaceConfiguration();
    const logLevel = configuration.get<string>('logLevel');
    switch (logLevel) {
      case LogLevel[LogLevel.Error]: {
        return LogLevel.Error;
      }
      case LogLevel[LogLevel.Warn]: {
        return LogLevel.Warn;
      }
      case LogLevel[LogLevel.Info]: {
        return LogLevel.Info;
      }
      case LogLevel[LogLevel.Debug]: {
        return LogLevel.Debug;
      }
      case LogLevel[LogLevel.Trace]: {
        return LogLevel.Trace;
      }
      default: {
        // По умолчанию
        return LogLevel.Info;
      }
    }
  }

  public getBaseOutputDirectoryPath(): string {
    const outputPath = this.getConfiguredOutputDirectoryPath();
    if (/^\$\{globalStorage\}[/\\]/.test(outputPath)) {
      throw new XpException(this.getMessage('Error.IncorrectOutputDirectoryPath', outputPath));
    }
    const localPath = this.mapLegacyLocalOutputDirectory(outputPath);
    return this.shouldUseDockerToolRunner()
      ? this.getDockerHostOutputDirectoryPath(localPath)
      : localPath;
  }

  private getConfiguredOutputDirectoryPath(): string {
    const configuredPath = this.getWorkspaceConfiguration().get<string>(
      Configuration.OUTPUT_DIRECTORY_SETTING
    );
    return configuredPath ? this.resolveHostPath(configuredPath) : '';
  }

  private mapLegacyLocalOutputDirectory(outputPath: string): string {
    return !outputPath || this.isLegacyOutputDirectoryPath(outputPath)
      ? this.getDefaultLocalOutputDirectoryPath()
      : outputPath;
  }

  private getDockerHostOutputDirectoryPath(localPath: string): string {
    const workspaceHostPath =
      this.getDockerWorkspaceHostPath() || this.getExtensionTmpDirectoryPath();
    const usesLocalDefault = this.isSamePath(localPath, this.getDefaultLocalOutputDirectoryPath());
    const usesDockerDefault =
      (usesLocalDefault && !this.hasWorkspaceOutputMount(localPath)) ||
      this.isSamePath(localPath, path.join(workspaceHostPath, '.xp-output'));
    return usesDockerDefault ? path.join(workspaceHostPath, 'tmp', 'xp-output') : localPath;
  }

  private hasWorkspaceOutputMount(localPath: string): boolean {
    const setting = this.getWorkspaceConfiguration().inspect<string>(
      Configuration.OUTPUT_DIRECTORY_SETTING
    );
    const workspaceValue = setting?.workspaceFolderValue ?? setting?.workspaceValue;
    return (
      !!workspaceValue &&
      !!this.getExplicitSetting('docker.outputDirectoryPath') &&
      this.isSamePath(this.resolveHostPath(workspaceValue), localPath)
    );
  }

  public async initializeOutputDirectorySetting(): Promise<void> {
    const section = Configuration.OUTPUT_DIRECTORY_SETTING;
    const configuration = this.getWorkspaceConfiguration();
    await this.migrateHostPathSetting(configuration, section, (value) =>
      this.mapLegacyLocalOutputDirectory(value)
    );
    if (this.shouldUseDockerToolRunner()) {
      return;
    }

    const setting = configuration.inspect<string>(section);
    const { globalValue, workspaceValue, workspaceFolderValue } = setting ?? {};
    if (!(globalValue || workspaceValue || workspaceFolderValue)) {
      const defaultValue = this.storeHostPath(this.getDefaultLocalOutputDirectoryPath());
      await configuration.update(section, defaultValue, vscode.ConfigurationTarget.Global);
    }
  }

  public async getOutputDirectoryPathToClear(): Promise<string | undefined> {
    const outputPath = this.getConfiguredOutputDirectoryPath();
    if (
      !path.isAbsolute(outputPath) ||
      !this.isSamePath(outputPath, this.getBaseOutputDirectoryPath())
    ) {
      return;
    }

    const realOutputPath = await fs.promises.realpath(outputPath).catch(() => undefined);
    if (!realOutputPath || (await this.isProtectedOutputPath(outputPath, realOutputPath))) {
      return;
    }
    return realOutputPath;
  }

  private async isProtectedOutputPath(outputPath: string, realOutputPath: string): Promise<boolean> {
    const storagePath = this.context.globalStorageUri.fsPath;
    const realStoragePath = await fs.promises.realpath(storagePath).catch(() => storagePath);
    const portablePathEscapesStorage =
      isWithinHostPath(outputPath, storagePath) &&
      !isWithinHostPath(realOutputPath, realStoragePath);
    if (portablePathEscapesStorage || isWithinHostPath(realStoragePath, realOutputPath)) {
      return true;
    }

    const kbtPaths = [
      path.join(storagePath, 'kbt'),
      this.getExplicitKbtPath('kbtVersionsDirectory'),
      this.getExplicitKbtPath('kbtBaseDirectory')
    ];
    for (const kbtPath of kbtPaths) {
      if (!kbtPath) {
        continue;
      }
      const realKbtPath = await fs.promises.realpath(kbtPath).catch(() => kbtPath);
      if (
        isWithinHostPath(realKbtPath, realOutputPath) ||
        isWithinHostPath(realOutputPath, realKbtPath)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Возвращает путь к файлу русской локализации таксономии.
   * @returns путь к файлу русской локализации таксономии.
   */
  public getTaxonomyRuLocalizationFullPath(): string {
    const taxonomyFullPath = this.getTaxonomyFullPath();

    const taxonomyDirectoryPath = path.dirname(taxonomyFullPath);
    const ruLocalizationFilePath = path.join(
      taxonomyDirectoryPath,
      Localization.LOCALIZATIONS_DIRNAME,
      Localization.RU_LOCALIZATION_FILENAME
    );

    return ruLocalizationFilePath;
  }

  public async readTextFile(fullPath: string): Promise<string> {
    if (this.shouldUseDockerToolRunner() && this.isDockerContainerPath(fullPath)) {
      return (
        await this.getToolRunner().runTool('cat', [fullPath], {
          encoding: 'utf-8'
        })
      ).output;
    }

    return FileSystemHelper.readContentFile(fullPath);
  }

  public mapPathForExecution(fullPath: string): string {
    if (!this.shouldUseDockerToolRunner()) {
      return fullPath;
    }

    const toolRunner = this.getToolRunner();
    if (toolRunner instanceof DockerToolRunner) {
      return toolRunner.getPathMapper().mapCommandArgument(fullPath);
    }

    return fullPath;
  }

  public getDockerOutputDirectoryPath(): string {
    const configuredPath = this.getExplicitSetting('docker.outputDirectoryPath');
    return this.normalizeLegacyDockerOutputDirectoryPath(
      configuredPath || this.getDefaultDockerOutputDirectoryPath()
    );
  }

  private checkKbtSingleToolPath(fullPath: string): void {
    if (this.shouldUseDockerToolRunner() && this.isDockerContainerPath(fullPath)) {
      return;
    }

    if (!fs.existsSync(fullPath)) {
      throw new XpException(this.getMessage('Error.UtilityPathIsIncorrect', fullPath));
    }
  }

  private checkReadablePath(fullPath: string): void {
    if (this.shouldUseDockerToolRunner() && this.isDockerContainerPath(fullPath)) {
      return;
    }

    if (!fs.existsSync(fullPath)) {
      throw new XpException(`Required XP file was not found: ${fullPath}`);
    }
  }

  private getDockerKbtToolPath(relativePath: string): string {
    const dockerKbtBaseDirectory =
      this.getWorkspaceConfiguration().get<string>('docker.kbtBaseDirectory') ||
      DEFAULT_CONTAINER_KBT_BASE_DIRECTORY;
    return path.posix.join(dockerKbtBaseDirectory, relativePath.replace(/\\/g, '/'));
  }

  private getDockerWorkspaceHostPath(): string | undefined {
    const configuredPath = this.getWorkspaceConfiguration().get<string>('docker.workspaceHostPath');
    if (configuredPath) {
      return configuredPath;
    }

    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  private getDefaultLocalOutputDirectoryPath(): string {
    return path.join(this.context.globalStorageUri.fsPath, 'output');
  }

  private getDefaultDockerOutputDirectoryPath(): string {
    const workspaceContainerPath =
      this.getWorkspaceConfiguration().get<string>('docker.workspaceContainerPath') ||
      '/workspaces/knowledgebase';
    return path.posix.join(workspaceContainerPath, 'tmp', 'xp-output');
  }

  private isLegacyOutputDirectoryPath(outputDirectoryPath: string): boolean {
    return (
      path.isAbsolute(outputDirectoryPath) &&
      this.isSamePath(outputDirectoryPath, path.join(this.getExtensionTmpDirectoryPath(), 'output'))
    );
  }

  private normalizeLegacyDockerOutputDirectoryPath(outputDirectoryPath: string): string {
    const workspaceContainerPath =
      this.getWorkspaceConfiguration().get<string>('docker.workspaceContainerPath') ||
      '/workspaces/knowledgebase';
    const legacyPath = path.posix.join(workspaceContainerPath, '.xp-output');
    if (outputDirectoryPath.replace(/\\/g, '/') === legacyPath) {
      return this.getDefaultDockerOutputDirectoryPath();
    }

    return outputDirectoryPath;
  }

  public isDockerContainerPath(fullPath: string): boolean {
    const workspaceHostPath = this.getDockerWorkspaceHostPath();
    if (workspaceHostPath && fullPath.startsWith(workspaceHostPath)) {
      return false;
    }

    return fullPath.startsWith('/');
  }

  private tryGetKbtBaseDirectoryForLocalRunner(): string | undefined {
    if (this.shouldUseDockerToolRunner()) {
      return undefined;
    }

    try {
      return this.getKbtBaseDirectory();
    } catch (error) {
      Log.warn(`Failed to resolve local KBT directory: ${error.message}`);
      return undefined;
    }
  }

  private detectSIEMJVersionSync(): string {
    if (this.shouldUseDockerToolRunner()) {
      return '2';
    }

    // От версии siemj зависит формат siemj.conf (в первой версии — ptsiem_sdk, во второй — sdk),
    // поэтому спрашиваем версию у самой утилиты, а не выводим её по составу поставки KBT.
    try {
      const output = ProcessHelper.executeSync(this.getSiemjPath(), ['-v']).trim();
      const version = Configuration.parseSIEMJVersion(output);
      if (version) {
        return version;
      }

      Log.warn(`Unexpected SIEMJ version output: '${output}'`);
    } catch (error) {
      Log.warn(`Failed to get SIEMJ version from the utility: ${error.message}`);
    }

    try {
      const evtTestsPath = this.getEvtTestsFullPath();
      if (evtTestsPath && fs.existsSync(evtTestsPath)) {
        return '2';
      }
    } catch (error) {
      Log.warn(`Failed to infer SIEMJ version from evt-tests: ${error.message}`);
    }

    try {
      const lspPath = this.getKBTLSPFullPath();
      if (lspPath && fs.existsSync(lspPath)) {
        return '2';
      }
    } catch (error) {
      Log.warn(`Failed to infer SIEMJ version from KBT LSP path: ${error.message}`);
    }

    Log.warn(
      'Failed to detect the SIEMJ version, assuming the first one. If the KBT utilities are of the second version, building the content will fail'
    );
    return '1';
  }

  public async checkUserSetting(): Promise<void> {
    const outputDirectoryPath = this.getBaseOutputDirectoryPath();

    try {
      await fs.promises.mkdir(outputDirectoryPath, { recursive: true });
    } catch (error) {
      throw new XpException(
        this.getMessage(`Error.IncorrectOutputDirectoryPath`, outputDirectoryPath)
      );
    }
  }

  public static get(): Configuration {
    if (!this._instance) {
      throw new XpException(
        'The extension configuration has not been received. It may not have been initialized.'
      );
    }
    return this._instance;
  }

  public static async init(context: vscode.ExtensionContext): Promise<Configuration> {
    this._instance = new Configuration(context);
    return this._instance;
  }

  private static _instance: Configuration;

  private pathHelper: PathLocator;
  private outputChannel: vscode.OutputChannel;
  private context: vscode.ExtensionContext;
  private diagnosticCollection: vscode.DiagnosticCollection;
  private localizationService: LocalizationService;

  private readonly CONFIGURATION_PREFIX = 'xpConfig';
  private readonly LSP_CONFIGURATION_PREFIX = 'xplang_ls';
  private readonly BUILD_TOOLS_DIR_NAME = 'build-tools';

  private readonly MAC_OS_MESSAGE_ABOUT_MAC_OS_SUPPORT =
    'Платформа поддерживается только с использованием веб-версии VSCode Workspace. С документацией можно ознакомится [тут](https://vscode-xp.readthedocs.io/ru/latest/gstarted.html#vscode-xp-workspace)';

  public static readonly TAXONOMY_DIR_NAME = 'taxonomy';
  public static readonly CONTRACTS_DIR_NAME = 'contracts';
  public static readonly SIEMJ_CONFIG_FILENAME = 'siemj.conf';
}
