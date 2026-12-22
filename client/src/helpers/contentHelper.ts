import * as fs from 'fs';
import * as fse from 'fs-extra';
import * as path from 'path';

import { Configuration } from '../models/configuration';
import { Correlation } from '../models/content/correlation';
import { Enrichment } from '../models/content/enrichment';
import { XpException } from '../models/xpException';
import { FileSystemHelper } from './fileSystemHelper';
import { Normalization } from '../models/content/normalization';
import { YamlHelper } from './yamlHelper';
import { KbHelper } from './kbHelper';
import { RuleBaseItem } from '../models/content/ruleBaseItem';
import { Table } from '../models/content/table';
import { Macros } from '../models/content/macros';
import { Aggregation } from '../models/content/aggregation';
import { Log } from '../extension';
import { FileSystemException } from '../models/fileSystemException';
import { readDeclaredContentName, renameContentSource } from './contentIdentityEdit';
import { renameNormalizationIdentifier } from './normalizationRename';
import { XPObjectType } from '../models/content/xpObjectType';
import { createOutputRuntime } from '../models/runtime/configurationRuntime';
import { OwnedRuntimeLease, pinOwnedRuntimePaths } from '../models/runtime/ownedRuntime';

export class ContentHelper {
  private static readonly templateScratch = new WeakMap<RuleBaseItem, OwnedRuntimeLease>();
  private static async withTemplateScratch<T extends RuleBaseItem>(config: Configuration, templateName: string,
    templatesPath: string, build: (directory: string) => Promise<T>): Promise<T> {
    const lease = await createOutputRuntime(config, 'template', { prefix: 'tpl-' });
    try {
      await this.copyContentTemplateToTmpDirectory(templateName, templatesPath, lease.directory);
      const rule = await build(lease.directory);
      this.templateScratch.set(rule, lease);
      pinOwnedRuntimePaths(rule, [lease.directory]);
      await lease.release();
      return rule;
    } catch (error) {
      await lease.release(true).catch(cleanup => Log.warn('Template scratch cleanup failed', cleanup));
      throw error;
    }
  }

  /** The caller releases after save (also on failure); the returned model remains usable until then. */
  public static async releaseTemplateScratch(rule?: RuleBaseItem): Promise<void> {
    const lease = rule && this.templateScratch.get(rule);
    if (!lease) return;
    this.templateScratch.delete(rule);
    pinOwnedRuntimePaths(rule, []);
    await lease.release(true);
  }
  /**
   * Проверяет локализуемое ли правило
   * @param rule правило
   * @returns локализуемое ли правило
   */
  public static isLocalizableRule(rule: RuleBaseItem): boolean {
    if (rule instanceof Enrichment || rule instanceof Table || rule instanceof Macros) {
      return false;
    }

    return true;
  }

  /**
   * Возвращает критерий по умолчанию для правил
   * @param rule правило
   * @returns критерий по умолчанию для правила
   */
  public static async getDefaultLocalizationCriteria(rule: RuleBaseItem): Promise<string> {
    const ruleType = rule.contextValue;
    switch (ruleType) {
      case 'Correlation': {
        return `correlation_name = "${rule.getName()}"`;
      }
      case 'Normalization': {
        // Извлекаем id из кода правила
        const parseIdRegExp = /id\s+=\s+"(\w+)"/gm;
        const code = await rule.getRuleCode();
        const parseIdResult = parseIdRegExp.exec(code);
        if (parseIdResult && parseIdResult.length === 2) {
          return `id = "${parseIdResult[1]}"`;
        }

        // Если не удалось, тогда возвращаем с именем правила нормализации.
        return `id = "${rule.getName()}"`;
      }
      case 'Aggregation': {
        return `aggregation_name = "${rule.getName()}"`;
      }

      // Правила без локализации
      case 'Macros':
      case 'Table':
      case 'Enrichment': {
        return ``;
      }
      default: {
        throw new XpException('Данный тип правил не поддерживается');
      }
    }
  }

  private static getStringColumns(parsedFields: any) {
    return parsedFields.reduce((acc, currentColumn) => {
      const name = Object.getOwnPropertyNames(currentColumn)[0];
      if (currentColumn[name]['type'] === 'String') {
        acc.push(name);
      }
      return acc;
    }, []);
  }

  static fixTableYaml(parsedYaml: any): string {
    const stringColumns = this.getStringColumns(parsedYaml['fields']);

    const defaults = parsedYaml['defaults'];
    if (defaults) {
      const defaultKeys = Object.getOwnPropertyNames(defaults);
      defaultKeys.forEach((key) => {
        defaults[key].forEach((row) => {
          const rowColumns = Object.getOwnPropertyNames(row);
          rowColumns.forEach((rowColumn) => {
            if (
              stringColumns.includes(rowColumn) &&
              row[rowColumn] != null &&
              typeof row[rowColumn] !== 'string'
            ) {
              let value = row[rowColumn];
              if (typeof value.getMonth === 'function') {
                value = value.toISOString();
              }
              row[rowColumn] = `${value}`;
            }
          });
        });
      });
    }

    if (parsedYaml['fillType'] === 'CybsiGrid' && parsedYaml['itemType'] != null) {
      parsedYaml['itemType'] = parsedYaml['itemType'].toLowerCase();
    }

    return YamlHelper.stringifyTable(parsedYaml);
  }

  static fixTables(startPath: string): void {
    const files = this.getFilesByPattern(startPath, /\.tl/);

    files.forEach((file) => {
      const content = YamlHelper.parse(fs.readFileSync(file, 'utf8'));
      const fixedContent = this.fixTableYaml(content);
      fs.writeFileSync(file, fixedContent);
    });
  }

  static getFilesByPattern(startPath: string, fileNamePattern: RegExp): string[] {
    const getFileList = (dirName): string[] => {
      let files = [];
      const items = fs.readdirSync(dirName, { withFileTypes: true });

      for (const item of items) {
        if (item.isDirectory()) {
          files = [...files, ...getFileList(path.join(dirName, item.name))];
        } else {
          if (fileNamePattern.exec(item.name) != undefined) {
            files.push(path.join(dirName, item.name));
          }
        }
      }
      return files;
    };

    return getFileList(startPath);
  }

  public static replaceAllRuleNamesWithinString(
    oldRuleName: string,
    newRuleName: string,
    ruleCode: string
  ): string {
    if (!ruleCode) {
      return '';
    }
    const escaped = oldRuleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return ruleCode.replace(new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'g'), () => newRuleName);
  }

  public static replaceRuleNameWithinIdentifier(oldName: string, newName: string, value: string): string {
    return renameNormalizationIdentifier(value || '', oldName, newName);
  }

  public static getTemplateNames(config: Configuration, contentDirectory: string): string[] {
    const templatesPath = path.join(
      config.getExtensionPath(),
      'content_templates',
      contentDirectory
    );

    if (!fs.existsSync(templatesPath)) {
      throw new FileSystemException(`The template directory doesn't exist`, templatesPath);
    }

    const templateNames = FileSystemHelper.getRecursiveDirPathSync(templatesPath).map((p) =>
      path.basename(p)
    );

    return templateNames;
  }

  public static comparerEventsByCorrelationType(a: any, b: any): number {
    // a < b
    // Сдвигаем событие а назад, относительно b.
    if (a.correlation_type === 'event' && b.correlation_type === 'incident') {
      return -1;
    }

    // a > b
    if (a.correlation_type === 'incident' && b.correlation_type === 'event') {
      return 1;
    }

    return 0;
  }

  public static async createCorrelationFromTemplate(
    ruleName: string,
    templateName: string,
    config: Configuration
  ): Promise<Correlation> {
    const templatesPath = path.join(
      config.getExtensionPath(),
      this.CONTENT_TEMPLATES_DIRECTORY_NAME,
      this.CORRELATIONS_DIRECTORY_NAME
    );
    return this.withTemplateScratch(config, templateName, templatesPath, async (tmpDirPath) => {
      // Копируем во временную директорию и переименовываем.
      const templateCorrTmpDirPath = path.join(tmpDirPath, templateName);
      const ruleFromTemplate = await Correlation.parseFromDirectory(templateCorrTmpDirPath);
      await ruleFromTemplate.rename(ruleName);
      this.addCreationAuthor(ruleFromTemplate, config);

      // Задаем ObjectID только при создании корреляции.
      const objectId = ruleFromTemplate.generateObjectId();
      if (objectId) {
        ruleFromTemplate.getMetaInfo().setObjectId(objectId);
      }

      return ruleFromTemplate;
    });
  }

  public static async createEnrichmentFromTemplate(
    ruleName: string,
    templateName: string,
    config: Configuration
  ): Promise<Enrichment> {
    const templatesPath = path.join(
      config.getExtensionPath(),
      this.CONTENT_TEMPLATES_DIRECTORY_NAME,
      this.ENRICHMENTS_DIRECTORY_NAME
    );
    return this.withTemplateScratch(config, templateName, templatesPath, async (tmpDirPath) => {
      // Копируем во временную директорию и переименовываем.
      const templateEnrTmpDirPath = path.join(tmpDirPath, templateName);
      const ruleFromTemplate = await Enrichment.parseFromDirectory(templateEnrTmpDirPath);
      await ruleFromTemplate.rename(ruleName);
      this.addCreationAuthor(ruleFromTemplate, config);

      // Задаем ObjectID только при создании обогащения.
      const objectId = ruleFromTemplate.generateObjectId();
      if (objectId) {
        ruleFromTemplate.getMetaInfo().setObjectId(objectId);
      }

      return ruleFromTemplate;
    });
  }

  public static async createNormalizationFromTemplate(
    ruleName: string,
    templateName: string,
    config: Configuration
  ): Promise<Normalization> {
    const templatesPath = path.join(
      config.getExtensionPath(),
      this.CONTENT_TEMPLATES_DIRECTORY_NAME,
      this.NORMALIZATIONS_DIRECTORY_NAME
    );
    return this.withTemplateScratch(config, templateName, templatesPath, async (tmpDirPath) => {
      // Копируем во временную директорию и переименовываем.
      const templateNormTmpDirPath = path.join(tmpDirPath, templateName);
      const ruleFromTemplate = await Normalization.parseFromDirectory(templateNormTmpDirPath);
      await ruleFromTemplate.rename(ruleName);
      this.addCreationAuthor(ruleFromTemplate, config);

      // Задаем ObjectID только при создании нормализации.
      const objectId = ruleFromTemplate.generateObjectId();
      if (objectId) {
        ruleFromTemplate.getMetaInfo().setObjectId(objectId);
      }

      return ruleFromTemplate;
    });
  }

  public static async createAggregationFromTemplate(
    ruleName: string,
    templateName: string,
    config: Configuration
  ): Promise<Aggregation> {
    const templatesPath = path.join(
      config.getExtensionPath(),
      this.CONTENT_TEMPLATES_DIRECTORY_NAME,
      this.AGGREGATIONS_DIRECTORY_NAME
    );
    return this.withTemplateScratch(config, templateName, templatesPath, async (tmpDirPath) => {
      // Копируем во временную директорию и переименовываем.
      const templateNormTmpDirPath = path.join(tmpDirPath, templateName);
      const ruleFromTemplate = await Aggregation.parseFromDirectory(templateNormTmpDirPath);
      await ruleFromTemplate.rename(ruleName);
      this.addCreationAuthor(ruleFromTemplate, config);

      // Задаем ObjectID только при создании нормализации.
      const objectId = ruleFromTemplate.generateObjectId();
      if (objectId) {
        ruleFromTemplate.getMetaInfo().setObjectId(objectId);
      }

      return ruleFromTemplate;
    });
  }

  public static addCreationAuthor(rule: RuleBaseItem, config: Configuration): void {
    // Only expert-content profiles own an Authors field. Creating a normalization
    // or aggregation must not inject correlation metadata that its editor cannot edit.
    if (![XPObjectType.Correlation, XPObjectType.Enrichment].includes(rule.getObjectType() as XPObjectType)) return;
    const author = config.getWorkspaceConfiguration().author?.trim();
    const metaInfo = rule.getMetaInfo();
    const holders = metaInfo.getKnowledgeHolders() || [];
    if (author && !holders.includes(author)) metaInfo.setKnowledgeHolders([...holders, author]);
  }

  public static async copyContentTemplateToTmpDirectory(
    templateName: string,
    templatesPath: string,
    tmpDirPath: string
  ): Promise<void> {
    // Находим путь к нужному шаблону.
    const templateDirPath = FileSystemHelper.getRecursiveDirPathSync(templatesPath).find(
      (p) => path.basename(p).toLocaleLowerCase() === templateName.toLocaleLowerCase()
    );

    if (!templateDirPath) {
      throw new XpException('Такое название шаблона не найдено');
    }

    // Копируем во временную директорию и переименовываем.
    const templateTmpDirPath = path.join(tmpDirPath, templateName);

    await fs.promises.mkdir(templateTmpDirPath, { recursive: true });
    await fse.copy(templateDirPath, templateTmpDirPath, { recursive: true });
  }

  public static replaceAllCorrelationNameWithinCode(newRuleName: string, ruleCode: string): string {
    if (!ruleCode) {
      return '';
    }

    const oldName = readDeclaredContentName(ruleCode, 'CR');
    return oldName ? renameContentSource(ruleCode, {kind: 'CR', oldName, newName: newRuleName}) : ruleCode;
  }

  public static replaceAllEnrichmentNameWithinCode(newRuleName: string, ruleCode: string): string {
    if (!ruleCode) return '';
    const oldName = readDeclaredContentName(ruleCode, 'ER');
    return oldName ? renameContentSource(ruleCode, {kind: 'ER', oldName, newName: newRuleName}) : ruleCode;
  }

  public static CORRELATIONS_DIRECTORY_NAME = 'correlation_rules';
  public static ENRICHMENTS_DIRECTORY_NAME = 'enrichment_rules';
  public static NORMALIZATIONS_DIRECTORY_NAME = 'normalization_formulas';
  public static AGGREGATIONS_DIRECTORY_NAME = 'aggregation_rules';

  public static CONTENT_TEMPLATES_DIRECTORY_NAME = 'content_templates';


  /**
   * Заменяет строковые литералы "oldRuleName" в коде правила, например id = "Rule" или вайтлистинг.
   */
  public static replaceRuleNameLiteralsWithinCode(
    oldRuleName: string,
    newRuleName: string,
    ruleCode: string
  ): string {
    if (!ruleCode) {
      return '';
    }
    return ruleCode.split(`"${oldRuleName}"`).join(`"${newRuleName}"`);
  }
}
