import * as fs from 'fs';
import type { CancellationToken } from 'vscode';
import * as path from 'path';

import { Configuration } from '../../models/configuration';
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

    const siemjManager = new SiemjManager(this.config, token);
    const configBuilder = siemjManager.getConfigBuilder(rootPath);
    const resultDirPath = this.config.getResultDirectoryPath('correlation');
    let keepResults = false;
    try {
      await fs.promises.mkdir(resultDirPath, { recursive: true });
      const cache = await siemjManager.prepareNormalization(configBuilder);
      configBuilder.addTablesSchemaBuilding();
      configBuilder.addTablesDbBuilding();
      configBuilder.addCorrelationsGraphBuilding();
      configBuilder.addEnrichmentsGraphBuilding();

      configBuilder.addEventsNormalization({ rawEventsFilePath: rawEventsFilePath });
      configBuilder.addEventsEnrichment();
      configBuilder.addCorrelateEnrichedEvents();

      const execution = await siemjManager.executeSiemjConfig(configBuilder, cache);
      if (execution.exitCode !== 0) {
        throw new XpException(
          this.config.getMessage('View.ProcessEvents.CorrelationFailed', path.basename(rootPath))
        );
      }

      const corrEventFilePath = path.join(
        configBuilder.outputFolder,
        this.config.getCorrelatedEventsFileName()
      );
      if (!fs.existsSync(corrEventFilePath)) {
        throw new XpException(
          'Корреляционные события не получены. [Смотри Output](command:xp.commonCommands.showOutputChannel)'
        );
      }

      const resultFile = path.join(resultDirPath, this.config.getCorrelatedEventsFileName());
      await fs.promises.rename(corrEventFilePath, resultFile);
      keepResults = true;
      return resultFile;
    } finally {
      if (!keepResults) await fs.promises.rm(resultDirPath, { recursive: true, force: true });
      await configBuilder.dispose();
    }
  }
}
