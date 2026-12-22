import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { ContentFileAdmission } from '../../helpers/contentFileAdmission';
import { publishContentFileSet } from '../../helpers/contentFileSetTransaction';
import { contentMutationMessage } from '../../helpers/contentMutationMessages';
import { withContentWriteLock } from '../../helpers/resourceWriteCoordinator';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';
import { XpException } from '../xpException';
import { XPObjectType } from './xpObjectType';
import { FileSystemException } from '../fileSystemException';
import { RuleBaseItem } from './ruleBaseItem';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { BaseUnitTest } from '../tests/baseUnitTest';
import { UnitTestOutputParser } from '../tests/unitTestOutputParser';
import { UnitTestRunner } from '../tests/unitTestsRunner';
import { MetaInfo } from '../metaInfo/metaInfo';

export class Macros extends RuleBaseItem {
  public async save(parentFullPath?: string, assertNewDirectory?: () => void): Promise<void> {
    if (parentFullPath) this.setParentPath(parentFullPath);
    const directory = this.getDirectoryPath();
    if (!directory) throw new XpException('Не задан путь для сохранения макроса');
    const ruleFile = this.getRuleFilePath();

    await withContentWriteLock(directory, async () => {
      const metaInfo = this.getMetaInfo();
      if (assertNewDirectory) {
        assertNewDirectory();
        const metadata = await metaInfo.serializeForSave(directory);
        if (metadata.expectedBytes !== undefined) throw new FileSystemException(contentMutationMessage(
          `Метаданные появились во время создания фильтра: ${metadata.file}`,
          `Metadata appeared while creating the filter: ${metadata.file}`
        ), metadata.file);
        await publishContentFileSet({
          root: directory,
          writes: [{ file: ruleFile, content: this._ruleCode, expectedBytes: undefined }, metadata],
          assertCanReplace: assertNewDirectory
        });
        metadata.markSaved();
        return;
      }

      await fs.promises.mkdir(directory, { recursive: true });
      // Existing source is authoritative and stays byte-for-byte unchanged on a metadata save.
      if (!fs.existsSync(ruleFile)) await FileSystemHelper.writeContentFile(ruleFile, this._ruleCode, { bytes: undefined });
      await metaInfo.save(directory);
    });
  }

  public async saveMetaInfoAndLocalizations(admission?: ContentFileAdmission): Promise<void> {
    const fullPath = this.getDirectoryPath();
    const metaInfo = this.getMetaInfo();
    if (!admission) return metaInfo.save(fullPath);

    const metadata = await metaInfo.serializeForSave(fullPath);
    await publishContentFileSet({ root: fullPath, admission, writes: [metadata] });
    metadata.markSaved();
  }

  public setRuDescription(description: string): void {
    this.getMetaInfo().setRuDescription(description);
  }

  public setEnDescription(description: string): void {
    this.getMetaInfo().setEnDescription(description);
  }

  public getRuDescription(): string {
    return this.getMetaInfo().getRuDescription();
  }

  public getEnDescription(): string {
    return this.getMetaInfo().getEnDescription();
  }

  public getObjectType(): string {
    return XPObjectType.Macro;
  }

  private constructor(name: string, parentDirectoryPath?: string) {
    super(name, parentDirectoryPath);
    this.setFileName('filter.flt');
  }

  public static async parseFromDirectory(
    directoryPath: string,
    fileName?: string
  ): Promise<Macros> {
    if (!fs.existsSync(directoryPath)) {
      throw new FileSystemException(`Директория '${directoryPath}' не существует`, directoryPath);
    }

    const name = path.basename(directoryPath);
    const parentDirectoryPath = path.dirname(directoryPath);
    const marcos = new Macros(name, parentDirectoryPath);

    // Если явно указано имя файла, то сохраняем его.
    // Иначе используем заданное в конструкторе
    if (fileName) {
      marcos.setFileName(fileName);
    }

    // Добавляем команду на открытие.
    marcos.setCommand({
      command: ContentTreeProvider.onRuleClickCommand,
      title: 'Open File',
      arguments: [marcos]
    });

    // Парсим основные метаданные.
    const metaInfo = await MetaInfo.fromFile(directoryPath);
    marcos.setMetaInfo(metaInfo);

    marcos.setRuDescription(metaInfo.getRuDescription());
    marcos.setEnDescription(metaInfo.getEnDescription());

    return marcos;
  }

  public static async create(name: string, parentDirectoryPath?: string): Promise<Macros> {
    const macros = new Macros(name, parentDirectoryPath);

    // Добавляем команду на открытие.
    macros.setCommand({
      command: ContentTreeProvider.onRuleClickCommand,
      title: 'Open File',
      arguments: [macros]
    });

    await macros.setRuleCode(
      `filter ${name}(string $name) {
	filter::NotFromCorrelator()
	# and (
	# 	filter::ProcessStart_Windows($name)
	# 	or (
	# 		object == "process"
	# 		and action == "start"
	# 		and not in_list([
	# 			"windows",
	# 			"endpoint_monitor",
	# 			"sysmon"
	# 			], event_src.title)
	# 	)
	# )
	# and match(object.name, $name)
}`,
      false
    );

    const metaInfo = MetaInfo.create(macros.metadata);
    metaInfo.setName(name);
    macros.setMetaInfo(metaInfo);
    return macros;
  }

  public getRuleFilePath(): string {
    return path.join(this.getDirectoryPath(), this.getFileName());
  }

  public convertUnitTestFromObject(object: any): BaseUnitTest {
    throw new Error('Method not implemented.');
  }
  public createNewUnitTest(): BaseUnitTest {
    throw new Error('Method not implemented.');
  }
  public clearUnitTests(): void {
    throw new Error('Method not implemented.');
  }
  public getUnitTestRunner(): UnitTestRunner {
    throw new Error('Method not implemented.');
  }
  public getUnitTestOutputParser(): UnitTestOutputParser {
    throw new Error('Method not implemented.');
  }
  protected getLocalizationPrefix(): string {
    throw new Error('Method not implemented.');
  }
  public reloadUnitTests(): void {
    throw new Error('Method not implemented.');
  }
  public rename(newName: string): Promise<void> {
    throw new XpException('Method not implemented.');
  }

  metadata = {
    Filter: {
      Name: {
        ru: '',
        en: ''
      },
      Description: {
        ru: '',
        en: ''
      },
      UseAsEventName: true
    }
    // Args: {},
    // Tags: []
  };
  iconPath = new vscode.ThemeIcon('filter');
  contextValue = 'Macros';
}
