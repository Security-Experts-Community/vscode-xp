import * as path from 'path';
import * as fs from 'fs';

import { RuleBaseItem } from './ruleBaseItem';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';
import { BaseUnitTest } from '../tests/baseUnitTest';
import { UnitTestOutputParser } from '../tests/unitTestOutputParser';
import { UnitTestRunner } from '../tests/unitTestsRunner';
import { XpException } from '../xpException';
import { XPObjectType } from './xpObjectType';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { ContentIdentity, readDeclaredContentName, renameAggregationCriteria, renameAggregationLocalizationId,
  renameContentSource, renameTestIdentity } from '../../helpers/contentIdentityEdit';
import { Localization } from './localization';
import { CorrelationUnitTest } from '../tests/correlationUnitTest';
import { IntegrationTest } from '../tests/integrationTest';
import { MetaInfo } from '../metaInfo/metaInfo';

export class Aggregation extends RuleBaseItem {
  protected getLocalizationPrefix(): string {
    return 'aggregation';
  }
  public clearUnitTests(): void {
    throw new XpException('Method not implemented.');
  }
  public getUnitTestRunner(): UnitTestRunner {
    throw new XpException('Method not implemented.');
  }
  public getUnitTestOutputParser(): UnitTestOutputParser {
    throw new XpException('Method not implemented.');
  }
  public reloadUnitTests(): void {
    throw new XpException('Method not implemented.');
  }
  public convertUnitTestFromObject(object: any): BaseUnitTest {
    throw new XpException('Method not implemented.');
  }
  public createNewUnitTest(): BaseUnitTest {
    throw new XpException('Method not implemented.');
  }
  public async rename(newRuleName: string): Promise<void> {
    const oldDirectoryName = this.getName();
    const parent = this.getParentPath();
    const source = parent && fs.existsSync(parent) ? await this.getRuleCode() : '';
    const identity: ContentIdentity = { kind: 'AR', oldDirectoryName,
      oldName: readDeclaredContentName(source, 'AR') ?? oldDirectoryName, newName: newRuleName };
    const newSource = source.split(/\r\n?|\n/).some(line => !/^\s*(?:#.*)?$/.test(line))
      ? renameContentSource(source, identity) : source;
    const integrationTests = this.getIntegrationTests().map(test => ({ test,
      code: renameTestIdentity(test.getTestCode() || '', identity) }));
    const unitTests = this.getUnitTests().map(test => ({ test,
      expected: renameTestIdentity(test.getTestExpectation() || '', identity) }));
    if (newSource !== source) await this.setRuleCode(newSource, false);
    const metainfo = this.getMetaInfo();
    this.setName(newRuleName);
    metainfo.setName(newRuleName);
    for (const entry of metainfo.getEventDescriptions()) {
      entry.setCriteria(renameAggregationCriteria(entry.getCriteria() || '', identity));
      entry.setLocalizationId(renameAggregationLocalizationId(entry.getLocalizationId() || '', identity));
    }
    for (const { test, code } of integrationTests) test.setTestCode(code);
    for (const { test, expected } of unitTests) test.setTestExpectation(expected);
    for (const localization of this.getLocalizations()) {
      localization.setCriteria(renameAggregationCriteria(localization.getCriteria() || '', identity));
      localization.setLocalizationId(renameAggregationLocalizationId(localization.getLocalizationId() || '', identity));
    }
  }

  private constructor(name: string, parentDirectoryPath?: string) {
    super(name, parentDirectoryPath);
    this.setFileName('rule.agr');
  }

  public getObjectType(): string {
    return XPObjectType.Aggregation;
  }

  public static async parseFromDirectory(
    directoryPath: string,
    fileName?: string
  ): Promise<Aggregation> {
    if (!fs.existsSync(directoryPath)) {
      throw new XpException(`Директория '${directoryPath}' не существует.`);
    }

    // Получаем имя корреляции и родительский путь.
    const name = path.basename(directoryPath);
    const parentDirectoryPath = path.dirname(directoryPath);

    const aggregation = new Aggregation(name, parentDirectoryPath);

    // Парсим основные метаданные.
    const metaInfo = await MetaInfo.fromFile(directoryPath);
    aggregation.setMetaInfo(metaInfo);

    const ruleFilePath = aggregation.getRuleFilePath();
    if (!fs.existsSync(ruleFilePath)) {
      throw new XpException(`Файл с кодом правила '${ruleFilePath}' не существует`);
    }

    // Если явно указано имя файла, то сохраняем его.
    // Иначе используем заданное в конструкторе
    if (fileName) {
      aggregation.setFileName(fileName);
    }

    // Добавляем команду на открытие.
    aggregation.setCommand({
      command: ContentTreeProvider.onRuleClickCommand,
      title: 'Open File',
      arguments: [aggregation]
    });

    const ruleCode = await FileSystemHelper.readContentFile(ruleFilePath);
    // Parsing reads; it must never rewrite the rule file (encoding/BOM, external editors).
    await aggregation.setRuleCode(ruleCode, false);

    // Парсим описания на разных языках.
    const ruDescription = await Localization.parseRuDescription(directoryPath);
    aggregation.setRuDescription(ruDescription);

    const enDescription = await Localization.parseEnDescription(directoryPath);
    aggregation.setEnDescription(enDescription);

    const localizations = await Localization.parseFromDirectory(directoryPath);
    if (!aggregation.checkLocalizationConsistency(localizations, aggregation.getMetaInfo())) {
      throw new XpException(
        `В правиле ${name} наборы идентификаторов локализаций (LocalizationId) в файлах метаинформации и локализаций не совпадают. Необходимо их скорректировать вручную и обновить дерево контента.`
      );
    }

    aggregation.setLocalizationTemplates(localizations);

    // const modularTests = CorrelationUnitTest.parseFromRuleDirectory(aggregation);
    // aggregation.addUnitTests(modularTests);

    const integrationTests = IntegrationTest.parseFromRuleDirectory(directoryPath);
    aggregation.addIntegrationTests(integrationTests);

    return aggregation;
  }

  public async save(parentFullPath?: string): Promise<void> {
    // Путь либо передан как параметр, либо он уже задан в правиле.
    let corrDirPath = '';
    if (parentFullPath) {
      corrDirPath = path.join(parentFullPath, this.name);
      this.setParentPath(parentFullPath);
    } else {
      const parentPath = this.getParentPath();
      if (!parentPath) {
        throw new XpException('Не задан путь для сохранения правила');
      }

      corrDirPath = this.getDirectoryPath();
    }

    await RuleBaseItem.saveRuleDirectory(this, corrDirPath);
  }

  public static create(name: string, parentPath?: string, fileName?: string): Aggregation {
    const aggregation = new Aggregation(name, parentPath);

    // Если явно указано имя файла, то сохраняем его.
    // Иначе используем заданное в конструкторе
    if (fileName) {
      aggregation.setFileName(fileName);
    }

    // Добавляем команду на открытие.
    aggregation.setCommand({
      command: ContentTreeProvider.onRuleClickCommand,
      title: 'Open File',
      arguments: [aggregation]
    });

    return aggregation;
  }

  contextValue = 'Aggregation';
}
