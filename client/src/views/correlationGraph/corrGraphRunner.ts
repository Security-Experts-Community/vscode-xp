import * as fs from 'fs';
import type { CancellationToken } from 'vscode';
import * as path from 'path';

import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { Configuration } from '../../models/configuration';
import { OperationCanceledException } from '../../models/operationCanceledException';
import { XpException } from '../../models/xpException';
import { SiemjManager } from '../../models/siemj/siemjManager';

export class CorrGraphRunner {
  constructor(private config: Configuration) {}

  public async run(
    correlationsFullPath: string,
    rawEventsFilePath: string,
    token?: CancellationToken
  ): Promise<string> {
    if (!fs.existsSync(rawEventsFilePath)) {
      throw new XpException(`Файл сырых событий '${rawEventsFilePath}' не доступен`);
    }

    if (!fs.existsSync(correlationsFullPath)) {
      throw new XpException(`Директория контента '${correlationsFullPath}' не существует`);
    }

    const rootPath = this.config.getRootByPath(correlationsFullPath);

    // В зависимости от типа контента получаем нужную выходную директорию.
    const rootFolder = path.basename(rootPath);
    const outputFolder = this.config.getOutputDirectoryPath(rootFolder);

    if (!fs.existsSync(outputFolder)) {
      await fs.promises.mkdir(outputFolder, { recursive: true });
    }

    const siemjManager = new SiemjManager(this.config, token);
    const configBuilder = siemjManager.getConfigBuilder(rootPath);
    configBuilder.addNormalizationsGraphBuilding(false);
    configBuilder.addTablesSchemaBuilding();
    configBuilder.addTablesDbBuilding();
    configBuilder.addCorrelationsGraphBuilding();
    configBuilder.addEnrichmentsGraphBuilding();

    configBuilder.addEventsNormalization({ rawEventsFilePath: rawEventsFilePath });
    configBuilder.addEventsEnrichment();
    configBuilder.addCorrelateEnrichedEvents();

    const siemjConfContent = configBuilder.build();

    const randTmpDir = this.config.getRandTmpSubDirectoryPath(rootFolder);
    await fs.promises.mkdir(randTmpDir, { recursive: true });

    // Сохраняем конфигурационный файл для siemj.
    const siemjConfigPath = path.join(randTmpDir, Configuration.SIEMJ_CONFIG_FILENAME);
    await FileSystemHelper.writeContentFile(siemjConfigPath, siemjConfContent);

    // Без удаления базы возникали странные ошибки filler-а, но это не точно.
    const ftpaDbPath = this.config.getFptaDbFilePath(rootFolder);
    await fs.promises.rm(ftpaDbPath, { recursive: true, force: true });

    // Удаляем коррелированные события, если такие были.
    const corrEventFilePath = this.config.getCorrelatedEventsFilePath(rootFolder);
    if (fs.existsSync(corrEventFilePath)) {
      await fs.promises.unlink(corrEventFilePath);
    }

    const execution = await siemjManager.executeSiemjConfig(correlationsFullPath, siemjConfContent);
    if (execution.isInterrupted) {
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    }
    if (execution.exitCode !== 0) {
      throw new XpException(
        this.config.getMessage('View.ProcessEvents.CorrelationFailed', rootFolder)
      );
    }

    const corrEventsFilePath = this.config.getCorrelatedEventsFilePath(rootFolder);
    if (!fs.existsSync(corrEventsFilePath)) {
      throw new XpException(
        'Корреляционные события не получены. [Смотри Output](command:xp.commonCommands.showOutputChannel)'
      );
    }

    const normEventsContent = await FileSystemHelper.readContentFile(corrEventsFilePath);
    await fs.promises.unlink(siemjConfigPath);
    return normEventsContent;
  }
}
