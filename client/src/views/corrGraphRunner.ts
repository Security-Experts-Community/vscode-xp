import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { Configuration } from '../models/configuration';
import { XpException } from '../models/xpException';
import { Log } from '../extension';
import { DialogHelper } from '../helpers/dialogHelper';
import { SiemjManager } from '../models/siemj/siemjManager';
import { RuntimeQueue } from '../models/siemj/runtimeQueue';
import { OperationCanceledException } from '../models/operationCanceledException';
import { hasPipelineSdkErrors } from './correlationGraph/pipelineDiagnostics';

export class CorrGraphRunnerOptions {
  config: Configuration;
  cancellationToken?: vscode.CancellationToken;

  forceNormalizationsGraphBuilding?: boolean = false;
  forceTablesSchemaBuilding?: boolean = true;
  forceTablesDbBuilding?: boolean = true;
  forceCorrelationsGraphBuilding?: boolean = true;
  forceEnrichmentsGraphBuilding?: boolean = true;
  forceLocalizationsBuilding?: boolean = true;
}

export class CorrGraphRunner {
  constructor(private options: CorrGraphRunnerOptions) {}

  /**
   * Коррелирует события в конверте с помощью корреляционных правил
   * @param contentFullPath путь к правилам для корреляции
   * @param rawEventsFilePath путь к файлу к сырым событиям в конверте
   * @returns корреляционные события
   */
  public async run(contentFullPath: string, rawEventsFilePath: string): Promise<string> {
    return RuntimeQueue.run(this.options.config.getBaseOutputDirectoryPath(), () =>
      this.runCore(contentFullPath, rawEventsFilePath)
    );
  }

  private async runCore(contentFullPath: string, rawEventsFilePath: string): Promise<string> {
    if (this.options.cancellationToken?.isCancellationRequested) {
      throw new OperationCanceledException(this.options.config.getMessage('OperationWasAbortedByUser'));
    }
    if (!fs.existsSync(rawEventsFilePath)) {
      throw new XpException(`Файл сырых событий '${rawEventsFilePath}' недоступен`);
    }

    if (!fs.existsSync(contentFullPath)) {
      throw new XpException(`Директория контента '${contentFullPath}' не существует`);
    }

    const rootPath = this.options.config.getRootByPath(contentFullPath);

    const siemjManager = new SiemjManager(this.options.config, this.options.cancellationToken);
    const configBuilder = siemjManager.getConfigBuilder(rootPath);
    try {
      const cache = await siemjManager.prepareNormalization(
        configBuilder,
        this.options.forceNormalizationsGraphBuilding
      );
      configBuilder.addTablesSchemaBuilding(this.options.forceTablesSchemaBuilding);
      configBuilder.addTablesDbBuilding(this.options.forceTablesDbBuilding);
      configBuilder.addCorrelationsGraphBuilding(this.options.forceCorrelationsGraphBuilding);
      configBuilder.addEnrichmentsGraphBuilding(this.options.forceEnrichmentsGraphBuilding);

      // Собираем локализации для правил.
      configBuilder.addLocalizationsBuilding({
        force: this.options.forceLocalizationsBuilding
      });

      configBuilder.addEventsNormalization({ rawEventsFilePath: rawEventsFilePath });
      configBuilder.addEventsEnrichment();
      configBuilder.addCorrelateEnrichedEvents();
      configBuilder.addLocalizationForCorrelatedEvents();

      const result = await siemjManager.executeSiemjConfig(configBuilder, cache);

      const corrEventsFilePath = path.join(
        configBuilder.outputFolder,
        this.options.config.getCorrelatedEventsFileName()
      );
      if (result.isInterrupted || this.options.cancellationToken?.isCancellationRequested) {
        throw new OperationCanceledException(this.options.config.getMessage('OperationWasAbortedByUser'));
      }
      if (result.exitCode || result.parsed.statusMessage ||
          hasPipelineSdkErrors(result.output, result.parsed.fileDiagnostics) ||
          !fs.existsSync(corrEventsFilePath)) {
        throw new XpException('Ошибка корреляции событий из файлов');
      }

      const ruleLocalizationFilePath = path.join(
        configBuilder.outputFolder,
        vscode.env.language === 'ru'
          ? this.options.config.getRuRuleLocalizationFileName()
          : this.options.config.getEnRuleLocalizationFileName()
      );
      if (!fs.existsSync(ruleLocalizationFilePath)) {
        DialogHelper.showWarning(
          `Не удалось локализовать корреляционные события, они выведены без локализаций`
        );
        Log.warn(`Файл локализованных событий по пути ${ruleLocalizationFilePath} не был найден`);

        const notLocalizedEventsContent =
          await FileSystemHelper.readContentFile(corrEventsFilePath);
        return notLocalizedEventsContent;
      }

      const localizedEventsContent =
        await FileSystemHelper.readContentFile(ruleLocalizationFilePath);
      return localizedEventsContent;
    } finally {
      await configBuilder.dispose();
    }
  }
}
