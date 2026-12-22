import { ContentFileAdmission } from '../../helpers/contentFileAdmission';
import * as path from 'path';
import * as fs from 'fs';
import * as vscode from 'vscode';

import { MetaInfo } from '../metaInfo/metaInfo';
import { Localization, LocalizationExample, LocalizationLanguage } from './localization';
import { MetaInfoEventDescription } from '../metaInfo/metaInfoEventDescription';
import { IntegrationTest } from '../tests/integrationTest';
import { ContentTreeBaseItem } from './contentTreeBaseItem';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { Configuration } from '../configuration';
import { YamlHelper } from '../../helpers/yamlHelper';
import { ArgumentException } from '../argumentException';
import { XpException } from '../xpException';
import { BaseUnitTest } from '../tests/baseUnitTest';
import { UnitTestRunner } from '../tests/unitTestsRunner';
import { UnitTestOutputParser } from '../tests/unitTestOutputParser';
import { ContentFileSetWrite, publishContentFileSet } from '../../helpers/contentFileSetTransaction';
import { withContentWriteLock } from '../../helpers/resourceWriteCoordinator';

export enum ContentItemStatus {
  Default = 1,
  Verified,
  VerifiedWithWarnings,
  Unverified
}

/**
 * Базовый класс для всех правил.
 */
export abstract class RuleBaseItem extends ContentTreeBaseItem {
  constructor(name: string, parentDirectoryPath?: string) {
    super(name, parentDirectoryPath);
    this.iconPath = new vscode.ThemeIcon('file');
  }

  public abstract convertUnitTestFromObject(object: any): BaseUnitTest;
  public abstract createNewUnitTest(): BaseUnitTest;
  public abstract clearUnitTests(): void;
  public abstract getUnitTestRunner(config: Configuration): UnitTestRunner;
  public abstract getUnitTestOutputParser(): UnitTestOutputParser;

  protected abstract getLocalizationPrefix(): string;

  public addNewUnitTest(): BaseUnitTest {
    const newUnitTest = this.createNewUnitTest();
    this._unitTests.push(newUnitTest);
    return newUnitTest;
  }

  public setTooltip(tooltip: string): void {
    this.tooltip = tooltip;
  }

  public static getRuleDirectoryPath(parentDirPath: string, ruleName: string): string {
    if (!parentDirPath) {
      throw new ArgumentException(`Не задан путь к директории правила.`);
    }

    if (!ruleName) {
      throw new ArgumentException(`Не задано имя правила.`);
    }

    return path.join(parentDirPath, ruleName);
  }

  /**
   * Возвращает путь к пакету, в котором расположено правило.
   * @returns путь к пакету, в котором расположено правило.
   */
  public getPackagePath(config: Configuration): string {
    if (!this._parentPath) {
      throw new ArgumentException(`Не задан путь к директории правила '${this.getName()}'.`);
    }

    const root = this.getContentRootPath(config);
    const relative = path.relative(root, this.getDirectoryPath());
    return path.join(root, relative.split(path.sep)[0]);
  }

  public getTestsPath(): string {
    return path.join(this.getDirectoryPath(), RuleBaseItem.TESTS_DIRNAME);
  }

  public async saveUnitTests(tests: readonly BaseUnitTest[] = this._unitTests, admission?: ContentFileAdmission): Promise<void> {
    const testDirPath = this.getTestsPath();
    FileSystemHelper.assertNoDirtyDocuments(testDirPath, true);
    const normalization = path.extname(this.getRuleFilePath()) === '.xp';
    const unitFilePattern = normalization ? /^(?:norm_[1-9]\d*\.js|raw_[1-9]\d*\.txt)$/ : /^test_[1-9]\d*\.sc$/;
    const numbers = tests.map(test => test.getNumber());
    if (numbers.some(number => !Number.isSafeInteger(number) || number < 1) || new Set(numbers).size !== numbers.length)
      throw new XpException('Unit test case IDs must be unique positive integers.');
    const previousNumbers = new Set(this._unitTests.map(test => test.getNumber()));
    const oldFiles = (fs.existsSync(testDirPath) ? await fs.promises.readdir(testDirPath, { withFileTypes: true }) : [])
      .filter((entry) => entry.isFile() && unitFilePattern.test(entry.name))
      // A skipped/incomplete test and arbitrary scratch files are not owned by this editor.
      .filter(entry => previousNumbers.has(Number(/_(\d+)\./.exec(entry.name)?.[1])))
      .map((entry) => entry.name);
    const newTarget = (test: BaseUnitTest) => previousNumbers.has(test.getNumber()) ? {} : { expectedBytes: undefined };
    const retainedFiles = new Set<string>();
    for (const unitTest of tests) {
      unitTest.setRule(this);
      for (const filePath of [unitTest.getTestInputDataPath(), unitTest.getTestExpectationPath()])
        if (filePath) retainedFiles.add(path.basename(filePath));
    }
    if (normalization) {
      // Each raw/expect pair is a single logical Save. Preflight all targets before
      // changing a pair or removing a deleted case, preserving sparse on-disk IDs.
      const writes: ContentFileSetWrite[] = tests.flatMap(test => [
        { file: test.getTestInputDataPath(), content: test.getTestInputData(), ...newTarget(test) },
        { file: test.getTestExpectationPath(), content: test.getTestExpectation(), ...newTarget(test) }
      ]);
      await publishContentFileSet({ root: this.getDirectoryPath(), admission, writes,
        deletes: oldFiles.filter(name => !retainedFiles.has(name)).map(name => path.join(testDirPath, name)) });
      return;
    }
    if (!fs.existsSync(testDirPath)) await fs.promises.mkdir(testDirPath, { recursive: true });
    type Prepared = { file: string; content: string; commit: () => void };
    const preparable = (test: BaseUnitTest): test is BaseUnitTest & { prepareSave(): Prepared } =>
      typeof (test as { prepareSave?: unknown }).prepareSave === 'function';
    if (tests.every(preparable)) {
      // One transaction like NF: a failed write or a concurrent edit must not leave some test_N.sc
      // replaced and deleted cases already unlinked.
      const prepared = tests.map(test => test.prepareSave());
      await publishContentFileSet({ root: this.getDirectoryPath(), admission, writes: prepared.map(({ file, content }, index) => ({ file, content, ...newTarget(tests[index]) })),
        deletes: oldFiles.filter(name => !retainedFiles.has(name)).map(name => path.join(testDirPath, name)) });
      for (const item of prepared) item.commit();
      return;
    }
    if (admission) throw new XpException('This test type cannot be saved atomically.');
    // Do not delete the previous tests before all replacement writes succeed.
    for (const unitTest of tests) {
      await unitTest.save();
    }
    FileSystemHelper.assertNoDirtyDocuments(testDirPath, true);
    for (const fileName of oldFiles) {
      if (!retainedFiles.has(fileName)) await fs.promises.unlink(path.join(testDirPath, fileName));
    }
  }

  /**
   * Добавляет модульные тесты к правилу.
   * @param tests модульные тесты
   */
  public addUnitTests(tests: BaseUnitTest[]): void {
    if (!tests) {
      return;
    }

    const startIndex = this._unitTests.length;

    tests.forEach((t, index) => {
      const newNumber = index + startIndex + 1;
      t.setNumber(newNumber);
      this._unitTests.push(t);
    });
  }

  public setUnitTests(tests: BaseUnitTest[], preserveNumbers = false): void {
    this._unitTests = [];
    tests.forEach((unitTest, index) => {
      const newNumber = index + 1;
      if (!preserveNumbers) unitTest.setNumber(newNumber);
      unitTest.setRule(this);
      this._unitTests.push(unitTest);
    });
  }

  /**
   * Получает модульные тесты правила.
   * @returns модульные тесты.
   */
  public getUnitTests(): BaseUnitTest[] {
    return this._unitTests;
  }

  /**
   * Returns unit test by its number
   */
  public getUnitTestByNumber(testNumber: number): BaseUnitTest {
    return this.getUnitTests().find((test) => test.getNumber() === testNumber);
  }

  public abstract reloadUnitTests(): void;

  public addIntegrationTests(tests: IntegrationTest[]): void {
    const ruleDirectoryPath = this.getDirectoryPath();
    const ids = new Set(this.integrationTests.map(test => test.getNumber()));
    for (const test of tests) {
      const number = test.getNumber();
      if (!Number.isSafeInteger(number) || number < 1 || ids.has(number))
        throw new XpException('Integration test case IDs must be unique positive integers.');
      ids.add(number);
    }
    for (const test of tests) test.setRuleDirectoryPath(ruleDirectoryPath);
    this.integrationTests = this.integrationTests.concat(tests).sort((a, b) => a.getNumber() - b.getNumber());
  }

  public setIntegrationTests(tests: IntegrationTest[]): void {
    const previous = this.integrationTests;
    this.integrationTests = [];
    try { this.addIntegrationTests(tests); }
    catch (error) { this.integrationTests = previous; throw error; }
  }

  public occupiedIntegrationNumbers(): number[] {
    const ids = new Set(this.integrationTests.map(test => test.getNumber()));
    if (this.getDirectoryPath() && fs.existsSync(this.getTestsPath())) {
      for (const file of fs.readdirSync(this.getTestsPath())) {
        const match = /^(?:test_conds_([1-9]\d*)\.tc|raw_events_([1-9]\d*)\.json)$/.exec(file);
        if (match) ids.add(Number(match[1] ?? match[2]));
      }
    }
    return [...ids].filter(Number.isSafeInteger);
  }

  public createIntegrationTest(): IntegrationTest {
    const occupied = new Set(this.occupiedIntegrationNumbers());
    let newItTestNumber = 1;
    while (occupied.has(newItTestNumber)) newItTestNumber++;
    if (this.getDirectoryPath()) {
      return IntegrationTest.create(newItTestNumber, this.getDirectoryPath());
    }

    return IntegrationTest.create(newItTestNumber);
  }

  public async clearIntegrationTests(): Promise<void> {
    this.integrationTests = [];
  }

  public getIntegrationTests(): IntegrationTest[] {
    return this.integrationTests;
  }

  public reloadIntegrationTests(): void {
    const reloadedIntegrationTests = IntegrationTest.parseFromRuleDirectory(
      this.getDirectoryPath()
    );

    const previous = new Map(this.integrationTests.map(test => [test.getNumber(), test]));
    for (const reloaded of reloadedIntegrationTests) {
      const existing = previous.get(reloaded.getNumber());
      if (existing) IntegrationTest.updateTestStatus(existing, reloaded);
    }
    // Disk filenames, not array positions, own saved case identities (including sparse numbers).
    this.integrationTests = reloadedIntegrationTests;
  }

  public async saveIntegrationTests(ruleDirPath?: string, tests: readonly IntegrationTest[] = this.integrationTests, form?: ContentFileAdmission): Promise<void> {
    const root = ruleDirPath || this.getDirectoryPath();
    const testDirectoryPath = path.join(root, RuleBaseItem.TESTS_DIRNAME);
    const writes: ContentFileSetWrite[] = [];
    const editing = tests !== this.integrationTests;
    const previous = new Set(this.integrationTests.map(test => test.getNumber()));
    const seen = new Set<number>();
    for (const test of tests) {
      if (!Number.isSafeInteger(test.getNumber()) || test.getNumber() < 1 || seen.has(test.getNumber()))
        throw new XpException('Для интеграционного теста не задан корректный порядковый номер');
      if (test.getRawEvents() === undefined) throw new XpException('Сырые события не заданы');
      seen.add(test.getNumber());
      test.setRuleDirectoryPath(root);
      // A new draft may not claim an orphan or a case created by another writer.
      const admission = editing && !previous.has(test.getNumber()) ? { expectedBytes: undefined } : {};
      if (test.getTestCode() !== undefined) writes.push({ file: test.getTestCodeFilePath(), content: test.getTestCode(), ...admission });
      writes.push({ file: test.getRawEventsFilePath(), content: test.getRawEvents(), ...admission });
    }
    const actual = new Set(writes.map(write => path.resolve(write.file)));
    const files = new Set(fs.existsSync(testDirectoryPath)
      ? (await fs.promises.readdir(testDirectoryPath, { withFileTypes: true }))
        .filter(entry => entry.isFile()).map(entry => entry.name) : []);
    const obsolete: string[] = [];
    for (const file of files) {
      const match = /^test_conds_([1-9]\d*)\.tc$/.exec(file);
      if (!match || !Number.isSafeInteger(Number(match[1])) || (editing && !previous.has(Number(match[1])))) continue;
      const raw = 'raw_events_' + match[1] + '.json';
      if (!files.has(raw)) continue;
      const pair = [file, raw].map(name => path.join(testDirectoryPath, name));
      if (pair.every(file => !actual.has(path.resolve(file)))) obsolete.push(...pair);
    }
    // Prepare and preflight every TC/raw replacement before deleting any obsolete case.
    await publishContentFileSet({ root, admission: form, writes, deletes: obsolete });
  }

  public getLocaleDescription(): string {
    let localeDescription = '';
    switch (vscode.env.language) {
      case 'ru': {
        localeDescription = this.getRuDescription();
        break;
      }
      case 'en': {
        localeDescription = this.getEnDescription();
        break;
      }
      default: {
        // English description by default
        localeDescription = this.getEnDescription();
      }
    }

    if (!localeDescription) {
      localeDescription = this.getName();
    }

    return localeDescription;
  }

  public getLocalizations(): Localization[] {
    return this._localizations;
  }

  public setLocalizationTemplates(localizations: Localization[]): void {
    this._localizations = [];
    this.getMetaInfo().setEventDescriptions([]);
    localizations.forEach((loc) => {
      this.addLocalization(loc);
    });
  }

  public setLocalizationExamples(localizations: LocalizationExample[]): void {
    this._localizationExamples = localizations;
  }

  public getLocalizationExamples(): LocalizationExample[] {
    return this._localizationExamples;
  }

  /// Описания правила.
  public setRuDescription(description: string): void {
    this._ruDescription = description;
  }

  public setEnDescription(description: string): void {
    this._enDescription = description;
  }

  public getRuDescription(): string {
    return this._ruDescription;
  }

  public getEnDescription(): string {
    return this._enDescription;
  }

  public async saveMetaInfoAndLocalizations(admission?: ContentFileAdmission): Promise<void> {
    const fullPath = this.getDirectoryPath();
    const metadata = await this.getMetaInfo().serializeForSave(fullPath);
    const localizations = await this.buildLocalizationWrites(fullPath);
    await publishContentFileSet({ root: fullPath, admission, writes: [metadata, ...localizations] });
    metadata.markSaved();
  }

  protected async saveLocalization(fullPath: string): Promise<void> {
    await publishContentFileSet({ root: fullPath, writes: await this.buildLocalizationWrites(fullPath) });
  }

  private async buildLocalizationWrites(fullPath: string): Promise<ContentFileSetWrite[]> {
    // TODO: check that empty descriptions are allowed
    // if (!this.getRuDescription() && !this.getEnDescription()) {
    //   return;
    // }

    // Русские локализации
    const ruLocFullPath = this.getLocalizationPath(LocalizationLanguage.Ru, fullPath);
    const ruEventDescriptions = this._localizations.map(function (loc) {
      const locId = loc.getLocalizationId();
      if (!locId) {
        throw new XpException(
          `Ошибка целостности локализаций правила ${fullPath}, не задан localizationId`
        );
      }

      let ruText = loc.getRuLocalizationText();
      if (!ruText) {
        ruText = '';
      }

      return {
        LocalizationId: locId,
        EventDescription: ruText
      };
    });

    const writeRuLocalization = () => this.buildLocalizationFile(
      ruLocFullPath,
      ruEventDescriptions,
      this.getRuDescription(),
      this.getRuWhitelistingDescriptions()
    );

    // Английские локализации
    const enLocFullPath = this.getLocalizationPath(LocalizationLanguage.En, fullPath);
    const enEventDescriptions = this._localizations.map(function (loc) {
      const locId = loc.getLocalizationId();
      if (!locId) {
        throw new XpException('Ошибка целостности локализации, не задан localizationId');
      }

      let enText = loc.getEnLocalizationText();
      if (!enText) {
        enText = '';
      }

      return {
        LocalizationId: locId,
        EventDescription: enText
      };
    });

    const writeEnLocalization = () => this.buildLocalizationFile(
      enLocFullPath,
      enEventDescriptions,
      this.getEnDescription(),
      this.getEnWhitelistingDescriptions()
    );

    const results = await Promise.allSettled([writeRuLocalization(), writeEnLocalization()]);
    const failure = results.find(result => result.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failure) throw failure.reason;
    return results.map(result => (result as PromiseFulfilledResult<ContentFileSetWrite>).value);
  }

  private async buildLocalizationFile(
    localizationFullPath: string,
    eventDescriptions: readonly { LocalizationId: string; EventDescription?: string | null }[],
    description: string | null | undefined,
    whitelistingDescriptions: unknown
  ): Promise<ContentFileSetWrite> {
    const localizationYamlObject: Record<string, unknown> = {};
    if (description !== undefined) localizationYamlObject.Description = description;

    if (eventDescriptions.length != 0) {
      localizationYamlObject['EventDescriptions'] = eventDescriptions;
    }

    if (whitelistingDescriptions) {
      localizationYamlObject['WhitelistingDescriptions'] = whitelistingDescriptions;
    }

    const expectedBytes = fs.existsSync(localizationFullPath)
      ? await fs.promises.readFile(localizationFullPath)
      : undefined;
    const currentYamlContent = expectedBytes?.toString('utf8');
    const localizationYamlContent = await YamlHelper.localizationsStringify(
      localizationYamlObject,
      currentYamlContent,
      true
    );

    return { file: localizationFullPath, content: localizationYamlContent, expectedBytes };
  }

  protected getLocalizationPath(
    localizationLanguage: LocalizationLanguage,
    fullPath: string
  ): string {
    const localizationDirPath = path.join(fullPath, Localization.LOCALIZATIONS_DIRNAME);
    switch (localizationLanguage) {
      case LocalizationLanguage.En: {
        return path.join(localizationDirPath, Localization.EN_LOCALIZATION_FILENAME);
      }

      case LocalizationLanguage.Ru: {
        return path.join(localizationDirPath, Localization.RU_LOCALIZATION_FILENAME);
      }
    }
  }

  private alreadyHaveSuchALocalization(localization: Localization): boolean {
    const localizations = this.getLocalizations();
    for (const loc of localizations) {
      if (loc.getCriteria() === localization.getCriteria()) {
        return true;
      }
    }
    return false;
  }

  protected checkLocalizationConsistency(
    localizations: Localization[],
    metaInfo: MetaInfo
  ): boolean {
    const metaLocIds = metaInfo.getEventDescriptions().map((ed) => {
      return ed.getLocalizationId();
    });

    const localizationLocIds = localizations.map((loc) => {
      return loc.getLocalizationId();
    });

    return metaLocIds.sort().join('_') === localizationLocIds.sort().join('_');
  }

  /**
   * Добавляет локализацию и нужную метаинформацию.
   * @param localization новая локализация
   */
  public addLocalization(localization: Localization): void {
    const metaInfo = this.getMetaInfo();

    // Если уже есть такая локализация
    if (this.alreadyHaveSuchALocalization(localization)) {
      throw new XpException('Не могу добавить локализацию. Такой критерий уже присутствует');
    }

    let locId = localization.getLocalizationId();

    // Локализация без идентификатора локализации - новая локализация.
    if (locId) {
      // Если есть LocalizationId, тогда добавляем как есть.
      this._localizations.push(localization);
    } else {
      // Добавляем связку в виде LocalizationId
      locId = this.generateLocalizationId();
      localization.setLocalizationId(locId);

      // Дублируем описание в локализацию и добавляем ее в новый список.
      localization.setRuDescription(this.getRuDescription());
      localization.setEnDescription(this.getEnDescription());
      this._localizations.push(localization);
    }

    // Добавляем в метаинформацию связку localizationId и criteria
    const eventDesc = new MetaInfoEventDescription();
    eventDesc.setCriteria(localization.getCriteria());
    eventDesc.setLocalizationId(locId);
    metaInfo.addEventDescriptions([eventDesc]);
  }

  /**
   * Генерирует свободный идентификатор локализации
   * @returns возвращает свободный идентификатор локализации
   */
  protected generateLocalizationId(): string {
    let name = this.getName();
    if (!name) {
      name = 'name';
    }

    return this.getAvailableLocalizationId(`${this.getLocalizationPrefix()}_${name}`,
      this.getLocalizations().length > 0);
  }

  protected getAvailableLocalizationId(base: string, numbered = false): string {
    const existing = new Set(this.getLocalizations().map((loc) => loc.getLocalizationId()));
    if (!existing.has(base) && !numbered) return base;
    let suffix = existing.has(base) ? 2 : 1;
    while (existing.has(`${base}_${suffix}`)) suffix++;
    return `${base}_${suffix}`;
  }

  /**
   * Возвращает путь к файлу правила, либо undefined.
   * @returns возвращает путь к файлу правила.
   */
  public getRuleFilePath(): string {
    const directoryPath = this.getDirectoryPath();
    const fileName = this.getFileName();
    if (!directoryPath || !fileName) {
      return undefined;
    }

    return path.join(directoryPath, fileName);
  }

  /**
   * Возвращает код правила из файла с диска или из памяти.
   * @returns код правила.
   */
  public async getRuleCode(): Promise<string> {
    const rulePath = this.getRuleFilePath();
    if (fs.existsSync(rulePath)) {
      this._ruleCode = await fs.promises.readFile(rulePath, this.getRuleEncoding());
      return this._ruleCode;
    }

    if (this._ruleCode) {
      return this._ruleCode;
    }

    return '';
  }

  /**
   * Изменяет код правила в памяти и на диске, если правило уже сохранено.
   * @param code новый код правила
   */
  public setRuleCode(code: string, autosave = true): Promise<void> {
    if (code === undefined) {
      throw new XpException('Код правила не задан');
    }

    this._ruleCode = code;

    // Меняем код правила на диске, если он там есть.
    const ruleFilePath = this.getRuleFilePath();
    if (fs.existsSync(ruleFilePath) && autosave) {
      return FileSystemHelper.writeContentFileIfChanged(ruleFilePath, code);
    }
  }

  public async save(fullPath?: string): Promise<void> {
    throw new XpException('Сохранение данного типа контента не реализовано');
  }

  protected static async saveRuleDirectory(rule: RuleBaseItem, directory: string): Promise<void> {
    await withContentWriteLock(directory, async () => {
      if (!fs.existsSync(directory)) await fs.promises.mkdir(directory, { recursive: true });

      const ruleFile = rule.getRuleFilePath();
      const ruleCode = await rule.getRuleCode();
      await FileSystemHelper.writeContentFile(ruleFile, ruleCode);

      // Wait for every sibling before releasing the shared owner lease, including failure.
      const results = await Promise.allSettled([
        rule.saveMetaInfoAndLocalizations(),
        rule.saveIntegrationTests(directory),
        rule.saveUnitTests()
      ]);
      const failure = results.find(result => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    });
  }

  /**
   * Создает копию правила с новым именем и ObjectId.
   * @param newName новое имя правила
   * @param newParentPath новый путь
   */
  public async duplicate(newName: string, newParentPath?: string): Promise<RuleBaseItem> {
    throw new XpException('Дублирование данного типа контента не реализовано');
  }

  public getStatus(): ContentItemStatus { return this._status ?? ContentItemStatus.Default; }

  public setStatus(status: ContentItemStatus, tooltip?: string): void {
    this._status = status;
    const config = Configuration.get();
    const extensionResources = path.join(config.getExtensionPath(), 'resources');

    if (tooltip) {
      this.tooltip = tooltip;
    } else {
      // Задаем дефолтное значение подсказки, которая показывается при наведении.
      this.tooltip = this.getLocaleDescription();
    }

    switch (this._status) {
      case ContentItemStatus.Default: {
        this.iconPath = vscode.ThemeIcon.File;
        return;
      }

      case ContentItemStatus.Verified: {
        const iconPath = vscode.Uri.file(path.join(extensionResources, 'test-passed.svg'));
        this.iconPath = { light: iconPath, dark: iconPath };
        return;
      }

      case ContentItemStatus.VerifiedWithWarnings: {
        this.iconPath = new vscode.ThemeIcon('warning',new vscode.ThemeColor('list.warningForeground'));
        return;
      }

      case ContentItemStatus.Unverified: {
        const iconPath = vscode.Uri.file(path.join(extensionResources, 'test-failed.svg'));
        this.iconPath = { light: iconPath, dark: iconPath };
        return;
      }
      default: {
        throw new XpException(`Поддержка значения ${status} еще не реализована`);
      }
    }
  }

  public setRuWhitelistingDescriptions(whitelistingDescriptions: any): void {
    this._ruWhitelistingDescriptions = whitelistingDescriptions;
  }

  public setEnWhitelistingDescriptions(whitelistingDescriptions: any): void {
    this._enWhitelistingDescriptions = whitelistingDescriptions;
  }

  public getRuWhitelistingDescriptions(): any {
    return this._ruWhitelistingDescriptions;
  }

  public getEnWhitelistingDescriptions(): any {
    return this._enWhitelistingDescriptions;
  }

  private _ruWhitelistingDescriptions: any;
  private _enWhitelistingDescriptions: any;

  private _localizations: Localization[] = [];
  private _localizationExamples: LocalizationExample[] = [];

  protected _unitTests: BaseUnitTest[] = [];
  protected integrationTests: IntegrationTest[] = [];

  private _ruDescription: string;
  private _enDescription: string;

  private _status: ContentItemStatus;
  protected _ruleCode = '';

  contextValue = 'BaseRule';

  public static TESTS_DIRNAME = `tests`;
}
