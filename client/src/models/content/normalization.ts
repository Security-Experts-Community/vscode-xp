import * as path from 'path';
import * as fs from 'fs';
import { withContentWriteLock } from '../../helpers/resourceWriteCoordinator';

import { RuleBaseItem } from './ruleBaseItem';
import { MetaInfo } from '../metaInfo/metaInfo';
import { Localization } from './localization';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';
import { BaseUnitTest } from '../tests/baseUnitTest';
import { NormalizationUnitTest } from '../tests/normalizationUnitTest';
import { UnitTestRunner } from '../tests/unitTestsRunner';
import { NormalizationUnitTestsRunner } from '../tests/normalizationUnitTestRunner';
import { NormalizationUnitTestsRunnerViaEvtTests } from '../tests/normalizationUnitTestsRunnerViaEvtTests';
import { Configuration } from '../configuration';
import { UnitTestOutputParser } from '../tests/unitTestOutputParser';
import { NormalizationUnitTestOutputParser } from '../tests/normalizationUnitTestOutputParser';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { XPObjectType } from './xpObjectType';
import { XpException } from '../xpException';
import { GetSIEMJVersion, SIEMJVersion } from '../siemj/siemjManager';
import { maskXpSource } from '../../helpers/xpSource';
import { normalizationEventIdRenames, renameNormalizationExpected, renameNormalizationIdentifier, renameNormalizationLiterals } from '../../helpers/normalizationRename';

export class Normalization extends RuleBaseItem {
  protected getLocalizationPrefix(): string {
    return 'normalization';
  }

  protected getId(): string {
    const source = this._ruleCode || '';
    const assignment = /^\s*id\s*=(?!=)/m.exec(maskXpSource(source));
    const literal = assignment && /^\s*"([^"\r\n]+)"/.exec(source.slice(assignment.index + assignment[0].length));
    return literal?.[1] || this.name;
  }

  /**
   * Генерирует свободный идентификатор локализации
   * @returns возвращает свободный идентификатор локализации
   */
  protected generateLocalizationId(): string {
    let id = this.getId();
    if (!id) {
      id = this.name;
      if (!id) {
        throw new XpException(
          'Проблема создания ID локализации. Не нашлось ID в правиле и задано пустое имя правила'
        );
      }
    }

    return this.getAvailableLocalizationId(id);
  }

  public clearUnitTests(): void {
    const testDirPath = this.getTestsPath();
    fs.readdirSync(testDirPath)
      .map((f) => path.join(testDirPath, f))
      .filter((f) => /^(?:norm_[1-9]\d*\.js|raw_[1-9]\d*\.txt)$/.test(path.basename(f)))
      .forEach((f) => fs.unlinkSync(f));
  }

  public getUnitTestOutputParser(): UnitTestOutputParser {
    return new NormalizationUnitTestOutputParser();
  }

  public getUnitTestRunner(config:Configuration=Configuration.get()): UnitTestRunner {
    const outputParser = this.getUnitTestOutputParser();

    if (GetSIEMJVersion(config) === SIEMJVersion.Second) {
      return new NormalizationUnitTestsRunnerViaEvtTests(config, outputParser);
    }

    return new NormalizationUnitTestsRunner(config, outputParser);
  }

  public reloadUnitTests(): void {
    const unitTests = NormalizationUnitTest.parseFromRuleDirectory(this);
    this._unitTests = unitTests;
  }

  public createNewUnitTest(): BaseUnitTest {
    return NormalizationUnitTest.createFromExistFile(this);
  }

  public convertUnitTestFromObject(object: any): NormalizationUnitTest {
    return Object.assign(
      NormalizationUnitTest.createFromExistFile(this),
      object
    ) as NormalizationUnitTest;
  }

  public async rename(newName: string): Promise<void> {
    const oldName = this.getName(), code = await this.getRuleCode();
    const ids = normalizationEventIdRenames(code || '', oldName, newName);
    this.setName(newName);
    if (code) await this.setRuleCode(renameNormalizationLiterals(code, ids), false);
    const metadata = this.getMetaInfo();
    metadata.setName(ids[metadata.getName()] ?? renameNormalizationIdentifier(metadata.getName() || '', oldName, newName));
    for (const entry of metadata.getEventDescriptions()) {
      entry.setCriteria(renameNormalizationLiterals(entry.getCriteria(), ids));
      entry.setLocalizationId(renameNormalizationIdentifier(entry.getLocalizationId(), oldName, newName));
    }
    for (const test of this.getUnitTests()) test.setTestExpectation(renameNormalizationExpected(test.getTestExpectation(), ids));
    for (const entry of this.getLocalizations()) entry.setLocalizationId(renameNormalizationIdentifier(entry.getLocalizationId(), oldName, newName));
  }

  public async save(parentFullPath: string): Promise<void> {
    // Путь либо передан как параметр, либо он уже задан в правиле.
    let rulePath = '';
    if (parentFullPath) {
      rulePath = path.join(parentFullPath, this.name);
      this.setParentPath(parentFullPath);
    } else {
      const parentPath = this.getParentPath();
      if (!parentPath) {
        throw new XpException('Не задан путь для сохранения нормализации');
      }
      rulePath = this.getDirectoryPath();
    }

    await withContentWriteLock(rulePath, async () => {
      if (!fs.existsSync(rulePath)) {
        await fs.promises.mkdir(rulePath, { recursive: true });
      }

      const ruleFullPath = path.join(rulePath, this.getFileName());
      const ruleCode = await this.getRuleCode();
      await FileSystemHelper.writeContentFile(ruleFullPath, ruleCode);

      await this.saveMetaInfoAndLocalizations();
      await this.saveIntegrationTests(rulePath);
      await this.saveUnitTests();
    });
  }

  private constructor(name: string, parentDirectoryPath?: string) {
    super(name, parentDirectoryPath);
    this.setFileName('formula.xp');
  }

  public getObjectType(): string {
    return XPObjectType.Normalization;
  }

  public static create(name: string, parentPath?: string, fileName?: string): Normalization {
    const rule = new Normalization(name, parentPath);

    // Если явно указано имя файла, то сохраняем его.
    // Иначе используем заданное в конструкторе
    if (fileName) {
      rule.setFileName(fileName);
    }

    const metainfo = rule.getMetaInfo();
    metainfo.setName(name);

    // Берем модуль, потому что crc32 может быть отрицательным.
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

  public static async parseFromDirectory(
    directoryPath: string,
    fileName?: string
  ): Promise<Normalization> {
    // Получаем имя формулы и родительский путь.
    const name = path.basename(directoryPath);
    const parentDirectoryPath = path.dirname(directoryPath);

    const normalization = new Normalization(name, parentDirectoryPath);

    // Если явно указано имя файла, то сохраняем его.
    // Иначе используем заданное в конструкторе
    if (fileName) {
      normalization.setFileName(fileName);
    }

    // Парсим основные метаданные.
    const metaInfo = await MetaInfo.fromFile(directoryPath);
    normalization.setMetaInfo(metaInfo);

    const ruleFilePath = normalization.getRuleFilePath();
    const ruleCode = await FileSystemHelper.readContentFile(ruleFilePath);
    // Parsing reads; it must never rewrite the rule file (encoding/BOM, external editors).
    await normalization.setRuleCode(ruleCode, false);

    // Парсим описания на разных языках.
    const ruDescription = await Localization.parseRuDescription(directoryPath);
    normalization.setRuDescription(ruDescription);

    const enDescription = await Localization.parseEnDescription(directoryPath);
    normalization.setEnDescription(enDescription);

    const localeDescription = normalization.getLocaleDescription();
    normalization.setTooltip(localeDescription);

    const localizations = await Localization.parseFromDirectory(directoryPath);
    if (!normalization.checkLocalizationConsistency(localizations, normalization.getMetaInfo())) {
      throw new XpException(
        `В правиле ${name} наборы идентификаторов локализаций (LocalizationId) в файлах метаинформации и локализаций не совпадают. Необходимо их скорректировать вручную и обновить дерево контента.`
      );
    }

    localizations.forEach((loc) => {
      normalization.addLocalization(loc);
    });

    const unitTests = NormalizationUnitTest.parseFromRuleDirectory(normalization);
    // Saved filenames own test identities; a missing neighbour must not renumber
    // norm_7.js into norm_1.js on the next save.
    normalization._unitTests = unitTests;

    // Добавляем команду на открытие.
    normalization.setCommand({
      command: ContentTreeProvider.onRuleClickCommand,
      title: 'Open File',
      arguments: [normalization]
    });

    return normalization;
  }

  contextValue = 'Normalization';
}
