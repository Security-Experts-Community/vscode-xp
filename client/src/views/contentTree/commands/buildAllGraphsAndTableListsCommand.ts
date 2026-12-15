import * as vscode from 'vscode';

import { BuildArtifactsCache } from '../../../models/siemj/buildArtifactsCache';
import { SiemJOutputParser } from '../../../models/siemj/siemJOutputParser';
import { Configuration } from '../../../models/configuration';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { Log } from '../../../extension';
import { SiemjManager } from '../../../models/siemj/siemjManager';
import { ViewCommand } from '../../../models/command/command';

/**
 * Команда выполняющая сборку всех графов: нормализации, агрегации, обогащения и корреляции.
 */
export class BuildAllGraphsAndTableListsCommand extends ViewCommand {
  constructor(
    private config: Configuration,
    private outputParser: SiemJOutputParser
  ) {
    super();
  }

  public async execute(): Promise<void> {
    Log.info(this.config.getMessage('View.ObjectTree.Progress.BuildAllGraphs'));

    if (!this.config.isKbOpened()) {
      DialogHelper.showWarning(
        this.config.getMessage('View.ObjectTree.Message.NeedToOpenKnowledgeBase')
      );
      return;
    }

    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true,
        title: this.config.getMessage('View.ObjectTree.Progress.BuildAllGraphs')
      },
      async (progress, cancellationToken: vscode.CancellationToken) => {
        this.config.getDiagnosticCollection().clear();
        const manager = new SiemjManager(this.config, cancellationToken, this.outputParser);
        for (const rootPath of this.config.getContentRoots()) {
          const builder = manager.getConfigBuilder(rootPath);
          try {
            builder.addNormalizationsGraphBuilding();
            builder.addAggregationGraphBuilding();
            builder.addTablesSchemaBuilding();
            builder.addTablesDbBuilding();
            builder.addEnrichmentsGraphBuilding();
            builder.addCorrelationsGraphBuilding();
            const cache = await BuildArtifactsCache.create(
              this.config,
              rootPath,
              builder.outputFolder,
              { correlationsSrc: [rootPath], force: true }
            );
            const { parsed: result, exitCode } = await manager.executeSiemjConfig(builder, cache);
            // Выводим ошибки и замечания для тестируемого правила.
            for (const rfd of result.fileDiagnostics) {
              this.config.getDiagnosticCollection().set(rfd.uri, rfd.diagnostics);
            }

            if (result.statusMessage || exitCode) {
              DialogHelper.showError(
                result.statusMessage || this.config.getMessage('Error.CommonBuilding')
              );
              return;
            }

            if (cancellationToken.isCancellationRequested) {
              DialogHelper.showInfo(this.config.getMessage('OperationWasAbortedByUser'));
              return;
            }

            await manager.saveBuildOutputs(builder);
            DialogHelper.showInfo(
              this.config.getMessage('View.ObjectTree.Message.BuildAllGraphsCompletedSuccessfully')
            );
          } finally {
            await builder.dispose();
          }
        }
      }
    );
  }
}
