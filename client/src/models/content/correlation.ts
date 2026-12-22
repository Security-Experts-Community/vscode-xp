import * as path from 'path';
import * as fs from 'fs';
import * as fse from 'fs-extra';
import * as vscode from 'vscode';

import { MetaInfo } from '../metaInfo/metaInfo';
import { Localization } from './localization';
import { IntegrationTest } from '../tests/integrationTest';
import { RuleBaseItem } from './ruleBaseItem';
import { CorrelationUnitTest } from '../tests/correlationUnitTest';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';
import { Configuration } from '../configuration';
import { ContentHelper } from '../../helpers/contentHelper';
import { BaseUnitTest } from '../tests/baseUnitTest';
import { UnitTestRunner } from '../tests/unitTestsRunner';
import { CorrelationUnitTestsRunner } from '../tests/correlationUnitTestsRunner';
import { CorrelationUnitTestsRunnerViaEvtTests } from '../tests/correlationUnitTestsRunnerViaEvtTests';
import { UnitTestOutputParser } from '../tests/unitTestOutputParser';
import { CorrelationUnitTestOutputParser } from '../tests/correlationUnitTestOutputParser';
import { XpException } from '../xpException';
import { MetaInfoEventDescription } from '../metaInfo/metaInfoEventDescription';
import { XPObjectType } from './xpObjectType';
import { FileSystemException } from '../fileSystemException';
import { readDeclaredContentName } from '../../helpers/contentIdentityEdit';

import { GetSIEMJVersion, SIEMJVersion } from '../siemj/siemjManager';

export class CorrelationEvent {
  correlation_name: string;
  correlation_type: string;
}

export class Correlation extends RuleBaseItem {
  private parsedDirectoryName?: string;

  public getDirectoryPath(): string {
    return this.parsedDirectoryName && this.getParentPath()
      ? path.join(this.getParentPath(), this.parsedDirectoryName)
      : super.getDirectoryPath();
  }

  public getFilePath(): string {
    return this.getRuleFilePath();
  }

  public setName(newName: string): void {
    super.setName(newName);
    this.parsedDirectoryName = undefined;
  }

  public getDeclaredName(): string {
    return readDeclaredContentName(this._ruleCode || '', 'CR') || this.getName();
  }
  protected getLocalizationPrefix(): string {
    return 'corrname';
  }
  public clearUnitTests(): void {
    const testDirPath = this.getTestsPath();
    fs.readdirSync(testDirPath)
      .map((f) => path.join(testDirPath, f))
      .filter((f) => /^test_[1-9]\d*\.sc$/.test(path.basename(f)))
      .forEach((f) => fs.unlinkSync(f));
  }

  public getUnitTestOutputParser(): UnitTestOutputParser {
    return new CorrelationUnitTestOutputParser();
  }

  public getUnitTestRunner(config: Configuration): UnitTestRunner {
    const outputParser = this.getUnitTestOutputParser();

    const siemjVersion = GetSIEMJVersion(config);

    switch (siemjVersion) {
      case SIEMJVersion.First:
        return new CorrelationUnitTestsRunner(config, outputParser);
      case SIEMJVersion.Second:
        return new CorrelationUnitTestsRunnerViaEvtTests(config, outputParser);
      default:
        vscode.window.showErrorMessage(`Ошибка определения версии SIEMJ: ${siemjVersion}`);
    }
  }
  public reloadUnitTests(): void {
    const unitTests = CorrelationUnitTest.parseFromRuleDirectory(this);
    this.setUnitTests(unitTests, true);
  }
  public createNewUnitTest(): BaseUnitTest {
    return CorrelationUnitTest.create(this);
  }

  public convertUnitTestFromObject(object: any): CorrelationUnitTest {
    return Object.assign(CorrelationUnitTest.create(this), object) as CorrelationUnitTest;
  }

  constructor(name: string, parentDirectoryPath?: string) {
    super(name, parentDirectoryPath);
    this.setFileName('rule.co');
  }

  public static async parseFromDirectory(
    directoryPath: string,
    fileName?: string
  ): Promise<Correlation> {
    if (!fs.existsSync(directoryPath)) {
      throw new FileSystemException(`Директория '${directoryPath}' не существует.`);
    }

    // Получаем имя корреляции и родительский путь.
    const correlationName = path.basename(directoryPath);
    const parentDirectoryPath = path.dirname(directoryPath);
    const correlation = new Correlation(correlationName, parentDirectoryPath);

    // Если явно указано имя файла, то сохраняем его.
    // Иначе используем заданное в конструкторе
    if (fileName) {
      correlation.setFileName(fileName);
    }

    // Парсим основные метаданные.
    const metaInfo = await MetaInfo.fromFile(directoryPath);
    correlation.setMetaInfo(metaInfo);

    const ruleFilePath = correlation.getRuleFilePath();
    if (!fs.existsSync(ruleFilePath)) {
      throw new XpException(`Файл с кодом правила '${ruleFilePath}' не существует`);
    }

    const ruleCode = await FileSystemHelper.readContentFile(ruleFilePath);
    // Parsing reads; it must never rewrite the rule file (encoding/BOM, external editors).
    await correlation.setRuleCode(ruleCode, false);

    const displayedName = correlation.getDeclaredName();
    if (displayedName !== correlationName) {
      correlation.setName(displayedName);
      correlation.parsedDirectoryName = correlationName;
    }

    // Парсим описания на разных языках.
    const ruDescription = await Localization.parseRuDescription(directoryPath);
    correlation.setRuDescription(ruDescription);

    const enDescription = await Localization.parseEnDescription(directoryPath);
    correlation.setEnDescription(enDescription);

    const localizations = await Localization.parseFromDirectory(directoryPath);
    if (!correlation.checkLocalizationConsistency(localizations, correlation.getMetaInfo())) {
      throw new XpException(
        `В правиле ${correlationName} наборы идентификаторов локализаций (LocalizationId) в файлах метаинформации и локализаций не совпадают. Необходимо их скорректировать вручную и обновить дерево контента.`
      );
    }

    correlation.setLocalizationTemplates(localizations);

    const modularTests = CorrelationUnitTest.parseFromRuleDirectory(correlation);
    correlation.setUnitTests(modularTests, true);

    const integrationTests = IntegrationTest.parseFromRuleDirectory(directoryPath);
    correlation.addIntegrationTests(integrationTests);

    const localeDescription = correlation.getLocaleDescription();
    correlation.setTooltip(localeDescription);

    // Добавляем команду на открытие.
    correlation.setCommand({
      command: ContentTreeProvider.onRuleClickCommand,
      title: 'Open File',
      arguments: [correlation]
    });

    return correlation;
  }

  public async duplicate(newName: string, newParentPath?: string): Promise<RuleBaseItem> {
    // Дублируем правило без цикличных зависимостей
    const copy: Correlation = JSON.parse(
      JSON.stringify(this, (key, value) => {
        const filterList = ['_rule', '_unitTests', 'command'];
        return filterList.indexOf(key) === -1 ? value : undefined;
      })
    );

    const duplicatedRule = Object.assign(Correlation.create(newName), copy) as Correlation;

    duplicatedRule.setCommand({
      command: ContentTreeProvider.onRuleClickCommand,
      title: 'Open File',
      arguments: [duplicatedRule]
    });

    duplicatedRule.getRuleFilePath();

    // Если задан новый родительский каталог, то обновляем соответствующий параметр
    if (!newParentPath) {
      duplicatedRule.setParentPath(this.getParentPath());
    } else {
      duplicatedRule.setParentPath(newParentPath);
    }

    const unitTests = this.getUnitTests().map(test => {
      if (!(test instanceof CorrelationUnitTest)) throw new XpException('Invalid correlation unit test.');
      return test.copyForRule(duplicatedRule);
    });
    duplicatedRule.setUnitTests(unitTests, true);

    const integrationTests = duplicatedRule.getIntegrationTests();
    const fixedIntegrationTests = integrationTests.map((test): IntegrationTest => {
      const fixedTest = Object.assign(
        IntegrationTest.create(1, duplicatedRule.getDirectoryPath()),
        test
      ) as IntegrationTest;
      return fixedTest;
    });
    duplicatedRule.setIntegrationTests(fixedIntegrationTests);

    const fixedMetainfo = Object.assign(
      MetaInfo.create(duplicatedRule),
      duplicatedRule.getMetaInfo()
    ) as MetaInfo;
    const fixedCreatedDate = Object.assign(new Date(), fixedMetainfo.getCreatedDate()) as Date;
    fixedMetainfo.setCreatedDate(fixedCreatedDate);
    const fixedUpdatedDate = Object.assign(new Date(), fixedMetainfo.getUpdatedDate()) as Date;
    fixedMetainfo.setUpdatedDate(fixedUpdatedDate);

    const eventDescriptions = fixedMetainfo.getEventDescriptions();
    const fixedEventDescriptions = eventDescriptions.map((ed): MetaInfoEventDescription => {
      const fixedED = Object.assign(new MetaInfoEventDescription(), ed) as MetaInfoEventDescription;
      return fixedED;
    });
    fixedMetainfo.setEventDescriptions(fixedEventDescriptions);
    duplicatedRule.setMetaInfo(fixedMetainfo);

    const localizations = duplicatedRule.getLocalizations();
    const fixedLocalizations = localizations.map((loc): Localization => {
      const fixedLocalization = Object.assign(Localization.create('', '', ''), loc) as Localization;
      return fixedLocalization;
    });
    duplicatedRule.setLocalizationTemplates(fixedLocalizations);

    await duplicatedRule.rename(newName);
    // ObjectId копии вычисляется по новому имени, а не имени исходного правила.
    fixedMetainfo.setObjectId(duplicatedRule.generateObjectId());
    return duplicatedRule;
  }

  public static create(name: string, parentPath?: string, fileName?: string): Correlation {
    const rule = new Correlation(name, parentPath);

    // Если явно указано имя файла, то сохраняем его.
    // Иначе используем заданное в конструкторе
    if (fileName) {
      rule.setFileName(fileName);
    }

    const metainfo = rule.getMetaInfo();
    metainfo.setName(name);

    const objectId = rule.generateObjectId();
    if (objectId) {
      metainfo.setObjectId(objectId);
    }

    // Добавляем команду на открытие.
    rule.setCommand({
      command: ContentTreeProvider.onRuleClickCommand,
      title: 'Open File',
      arguments: [rule]
    });

    return rule;
  }

  public getObjectType(): string {
    return XPObjectType.Correlation;
  }

  /**
   * Копирует правило без изменений по новому пути.
   * @param dstDirectory путь по которому будет скопировано правило.
   * @returns скопированная корреляция
   */
  public async copy(dstDirectory: string): Promise<Correlation> {
    const ruleDirectory = this.getDirectoryPath();
    const ruleName = this.getName();

    // Копируем в новую директорию.
    const newRuleDirPath = path.join(dstDirectory, ruleName);
    await fs.promises.mkdir(newRuleDirPath, { recursive: true });
    await fse.copy(ruleDirectory, newRuleDirPath, { recursive: true });

    // Возвращаем скопированную корреляцию.
    const copiedCorrelation = await Correlation.parseFromDirectory(newRuleDirPath);
    return copiedCorrelation;
  }

  public async save(parentFullPath?: string): Promise<void> {
    // Путь либо передан как параметр, либо он уже задан в правиле.
    let corrDirPath = '';
    if (parentFullPath) {
      corrDirPath = path.join(parentFullPath, this.parsedDirectoryName ?? this.name);
      this.setParentPath(parentFullPath);
    } else {
      const parentPath = this.getParentPath();
      if (!parentPath) {
        throw new XpException('Не задан путь для сохранения корреляции');
      }

      corrDirPath = this.getDirectoryPath();
    }

    await RuleBaseItem.saveRuleDirectory(this, corrDirPath);
  }

  public async rename(newRuleName: string): Promise<void> {
    // Старые значения.
    const oldRuleName = this.getName();

    // Переименовываем директорию с правилом
    const parentDirectoryPath = this.getParentPath();
    if (parentDirectoryPath && fs.existsSync(parentDirectoryPath)) {
      // Переименовываем в коде правила.
      const ruleCode = await this.getRuleCode();

      // Модифицируем код, если он есть
      if (ruleCode) {
        const newRuleCode = ContentHelper.replaceAllCorrelationNameWithinCode(
          newRuleName,
          ruleCode
        );
        await this.setRuleCode(newRuleCode, false);
      }
    }

    // В метаинформации.
    const metainfo = this.getMetaInfo();
    this.setName(newRuleName);
    metainfo.setName(newRuleName);

    // Замена в критериях.
    this.getMetaInfo()
      .getEventDescriptions()
      .forEach((ed) => {
        const criteria = ed.getCriteria();
        const newCriteria = ContentHelper.replaceAllRuleNamesWithinString(
          oldRuleName,
          newRuleName,
          criteria
        );
        ed.setCriteria(newCriteria);

        const localizationId = ed.getLocalizationId();
        const newLocalizationId = ContentHelper.replaceRuleNameWithinIdentifier(
          oldRuleName,
          newRuleName,
          localizationId
        );
        ed.setLocalizationId(newLocalizationId);
      });

    // Замена в тестах.
    this.getIntegrationTests().forEach((integrationTest) => {
      const testCode = integrationTest.getTestCode();
      const newTestCode = ContentHelper.replaceAllRuleNamesWithinString(
        oldRuleName,
        newRuleName,
        testCode
      );
      integrationTest.setTestCode(newTestCode);
    });

    this.getUnitTests().forEach((unitTest) => {
      const testExpectation = unitTest.getTestExpectation();
      const newTestExpectation = ContentHelper.replaceAllRuleNamesWithinString(
        oldRuleName,
        newRuleName,
        testExpectation
      );
      unitTest.setTestExpectation(newTestExpectation);

      const testInputData = unitTest.getTestInputData();
      const newTestInputData = ContentHelper.replaceAllRuleNamesWithinString(
        oldRuleName,
        newRuleName,
        testInputData
      );
      unitTest.setTestInputData(newTestInputData);
    });

    // Замена в правилах локализации
    this.getLocalizations().forEach((loc) => {
      const localizationId = loc.getLocalizationId();
      const newLocalizationId = ContentHelper.replaceRuleNameWithinIdentifier(
        oldRuleName,
        newRuleName,
        localizationId
      );
      loc.setLocalizationId(newLocalizationId);
    });
  }

  contextValue = 'Correlation';
}
