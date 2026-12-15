import * as vscode from 'vscode';

import { SiemJOutputParser } from '../../../models/siemj/siemJOutputParser';
import { Configuration } from '../../../models/configuration';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { Log } from '../../../extension';
import { SiemjManager } from '../../../models/siemj/siemjManager';
import { ViewCommand } from '../../../models/command/command';

/**
 * Команда выполняющая сборку формул нормализации
 */
export class BuildNormalizationsCommand extends ViewCommand {
  constructor(
    private config: Configuration,
    private outputParser: SiemJOutputParser
  ) {
    super();
  }

  public async execute(): Promise<void> {
    Log.info(this.config.getMessage('View.ObjectTree.Progress.BuildAllNormalizations'));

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
        title: this.config.getMessage('View.ObjectTree.Progress.BuildAllNormalizations')
      },
      async (progress, cancellationToken: vscode.CancellationToken) => {
        this.config.getDiagnosticCollection().clear();
        const manager = new SiemjManager(this.config, cancellationToken, this.outputParser);
        for (const rootPath of this.config.getContentRoots()) {
          const builder = manager.getConfigBuilder(rootPath);
          try {
            const cache = await manager.prepareNormalization(builder, true);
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

            await manager.saveBuildOutputs(builder, true);
            DialogHelper.showInfo(
              this.config.getMessage(
                'View.ObjectTree.Message.BuildAllNormalizationsCompletedSuccessfully'
              )
            );
          } finally {
            await builder.dispose();
          }
        }
      }
    );
  }
}
