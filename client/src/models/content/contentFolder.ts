import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { YamlHelper } from '../../helpers/yamlHelper';
import { Log } from '../../extension';
import { Configuration } from '../configuration';
import { ContentTreeBaseItem } from './contentTreeBaseItem';
import { Localization } from './localization';
import { XpException } from '../xpException';
import { MetaInfo } from '../metaInfo/metaInfo';

export enum ContentFolderType {
  KbRoot = 'KbRoot', // Корень открытой базы знаний
  ContentRoot = 'ContentRoot', // Директория с пакетами или пакеты под системы для EDR
  AuxiliaryFolder = 'AuxiliaryFolder', // Директории корня kb, в которых нет правил.
  PackageFolder = 'PackageFolder', // Директория пакета
  CorrelationsFolder = 'CorrelationsFolder', // Директория, с базовой директорией correlation_rules
  EnrichmentsFolder = 'EnrichmentsFolder', // Директория, с базовой директорией enrichment_rules
  AggregationsFolder = 'AggregationsFolder', // Директория, с базовой директорией aggregation_rules
  NormalizationsFolder = 'NormalizationsFolder', // Директория, с базовой директорией normalization_formulas
  TabularListsFolder = 'TabularListsFolder', // Директория, с базовой директорией tabular_lists
  AnotherFolder = 'AnotherFolder'
}

export class ContentFolder extends ContentTreeBaseItem {
  private static readonly guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

  public getObjectType(): string {
    throw new Error('Method not implemented.');
  }

  public isFolder(): boolean {
    return true;
  }

  public async rename(newName: string): Promise<void> {
    this.oldName ??= this.getName();
    this.setName(newName);
  }

  public getRuleFileName(): string {
    throw new XpException('Method not implemented.');
  }

  public getRuleFilePath(): string {
    return this.getDirectoryPath();
  }

  public getDirectoryPath(): string {
    if (!this.getParentPath()) {
      throw new XpException(`Не задан путь к директории правила '${this.getName()}'.`);
    }

    return path.join(this.getParentPath(), this.getName());
  }

  public async save(fullPath?: string): Promise<void> {
    if (!this.oldName) {
      throw new XpException('Не задано новое имя директории');
    }

    const oldPath = path.join(this.getParentPath(), this.oldName);
    const newName = this.getName();
    const previous = await ContentFolder.create(oldPath, this.contextValue as ContentFolderType);
    // Keep the historical two-step API on the same guarded transaction as the tree command.
    const { mutateContentItem } = await import('../../helpers/contentItemMutation');
    const result = await mutateContentItem(previous, newName);
    if (result.retainedBackup) {
      const { Log } = await import('../../extension');
      Log.warn('A backup of the folder was retained at ' + result.retainedBackup);
    }
    this.oldName = undefined;
  }

  constructor(directoryName: string, type: ContentFolderType, hasNestedElements: boolean) {
    super(directoryName, path.basename(directoryName));

    switch (type) {
      case ContentFolderType.PackageFolder:
        this.iconPath = new vscode.ThemeIcon('package');
        break;
      case ContentFolderType.ContentRoot:
        this.iconPath = new vscode.ThemeIcon('root-folder');
        break;
      default:
        this.iconPath = vscode.ThemeIcon.Folder;
    }

    this.collapsibleState = hasNestedElements
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None;
  }

  public static async create(
    directoryPath: string,
    newFolderType: ContentFolderType,
    language = vscode.env.language,
    listing?: {
      hasNestedElements: boolean;
      readMetaInfo(directory: string): Promise<MetaInfo>;
      readLabel?(directory: string): Promise<string | undefined>;
    }
  ): Promise<ContentFolder> {
    if (!fs.existsSync(directoryPath)) {
      throw new XpException(`Директория '${directoryPath}' не существует.`);
    }

    const name = path.basename(directoryPath);
    const hasNestedElements = listing?.hasNestedElements ??
      FileSystemHelper.readSubDirectoryNames(directoryPath).length > 0;
    const contentFolder = new ContentFolder(name, newFolderType, hasNestedElements);

    const parentPath = path.dirname(directoryPath);
    contentFolder.setParentPath(parentPath);

    // Парсим метаданные если это пакет
    const packageMetaInfoPath = path.join(directoryPath, ContentFolder.PACKAGE_METAINFO_DIRNAME);
    if (fs.existsSync(packageMetaInfoPath)) {
      const metaInfo = listing
        ? await listing.readMetaInfo(packageMetaInfoPath)
        : await MetaInfo.fromFile(packageMetaInfoPath);
      contentFolder.setMetaInfo(metaInfo);

      // У пакетов из старых версий SIEM системным именем может быть GUID.
      // Локализация меняет только подпись. Путь и имя для сборки берём с диска.
      if (newFolderType === ContentFolderType.PackageFolder && this.isGuidDirectory(directoryPath)) {
        const label = listing?.readLabel
          ? await listing.readLabel(directoryPath)
          : await this.readPackageLabel(directoryPath, language);
        if (label) {
          contentFolder.setLabel(label);
          contentFolder.description = metaInfo.getObjectId();
          contentFolder.tooltip = directoryPath;
        }
      }
    }

    // Задаем тип директории.
    contentFolder.contextValue = ContentFolderType[newFolderType];
    return contentFolder;
  }

  public static isGuidDirectory(directoryPath: string): boolean {
    return this.guid.test(path.basename(directoryPath));
  }

  public static isPackageLocalizationFile(filePath: string): boolean {
    const file = path.basename(filePath);
    if (
      file !== Localization.RU_LOCALIZATION_FILENAME &&
      file !== Localization.EN_LOCALIZATION_FILENAME
    ) {
      return false;
    }

    const i18n = path.dirname(filePath);
    const meta = path.dirname(i18n);
    return (
      path.basename(i18n) === Localization.LOCALIZATIONS_DIRNAME &&
      path.basename(meta) === this.PACKAGE_METAINFO_DIRNAME &&
      this.isGuidDirectory(path.dirname(meta))
    );
  }

  public static async readPackageLabel(
    directoryPath: string,
    language = vscode.env.language
  ): Promise<string | undefined> {
    const localizationPath = path.join(directoryPath, this.PACKAGE_METAINFO_DIRNAME,
      Localization.LOCALIZATIONS_DIRNAME);
    const ru = Localization.RU_LOCALIZATION_FILENAME;
    const en = Localization.EN_LOCALIZATION_FILENAME;
    const files = /^ru(?:-|$)/i.test(language) ? [ru, en] : [en, ru];

    for (const file of files) {
      const filePath = path.join(localizationPath, file);
      try {
        const value = YamlHelper.parse(await FileSystemHelper.readContentFile(filePath))?.Name;
        const label = typeof value === 'string' ? value.trim() : '';
        if (label && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(label) && !label.split(/[\\/]/).includes('..')) {
          return label;
        }
      } catch (error) {
        if (error.code === 'ENOENT') {
          continue;
        }
      }
      Log?.warn(
        Configuration.get().getMessage('View.ObjectTree.Message.InvalidPackageName', filePath)
      );
    }

    return undefined;
  }

  private oldName?: string;

  public static PACKAGE_METAINFO_DIRNAME = '_meta';
}
