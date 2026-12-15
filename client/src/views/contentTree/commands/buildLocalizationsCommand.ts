import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { SiemJOutputParser } from '../../../models/siemj/siemJOutputParser';
import { Configuration } from '../../../models/configuration';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { ViewCommand } from '../../../models/command/command';
import { Log } from '../../../extension';
import { SiemjManager } from '../../../models/siemj/siemjManager';

export class BuildLocalizationsParams {
  outputParser: SiemJOutputParser;
  localizationsPath?: string;
  // TODO: добавить использования прогресса как параметра
  progress?: any;
}

/**
 * Команда выполняющая сборку локализаций
 */
export class BuildLocalizationsCommand extends ViewCommand {
  constructor(
    private config: Configuration,
    private params: BuildLocalizationsParams
  ) {
    super();
  }

  public async execute(): Promise<void> {
    Log.info(this.config.getMessage('View.ObjectTree.Progress.BuildAllLocalizations'));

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
        title: this.config.getMessage('View.ObjectTree.Progress.BuildAllLocalizations')
      },
      async (progress, cancellationToken: vscode.CancellationToken) => {
        this.config.getDiagnosticCollection().clear();
        const manager = new SiemjManager(this.config, cancellationToken, this.params.outputParser);
        for (const rootPath of this.config.getContentRoots()) {
          const builder = manager.getConfigBuilder(rootPath);
          try {
            builder.addLocalizationsBuilding({
              rulesSrcPath: this.params.localizationsPath,
              force: true
            });
            const { parsed: result, exitCode } = await manager.executeSiemjConfig(builder);
            // Выводим ошибки и замечания для тестируемого правила.
            for (const rfd of result.fileDiagnostics) {
              this.config.getDiagnosticCollection().set(rfd.uri, rfd.diagnostics);
            }

            if (result.statusMessage || exitCode) {
              Log.error(result.statusMessage);
              DialogHelper.showError(this.config.getMessage(`Error.LocalizationBuilding`));
              return;
            }

            if (cancellationToken.isCancellationRequested) {
              DialogHelper.showInfo(this.config.getMessage('OperationWasAbortedByUser'));
              return;
            }

            const source = path.join(builder.outputFolder, this.config.getLocalizationsFolder());
            const target = this.config.getResultDirectoryPath('localization');
            const files = (await fs.promises.readdir(source)).filter((name) =>
              name.endsWith('.lang')
            );
            if (!files.length) {
              DialogHelper.showError(this.config.getMessage('Error.LocalizationBuilding'));
              return;
            }
            await fs.promises.mkdir(target, { recursive: true });
            try {
              for (const file of files) {
                await fs.promises.rename(path.join(source, file), path.join(target, file));
              }
            } catch (error) {
              await fs.promises.rm(target, { recursive: true, force: true });
              throw error;
            }
            Log.info(`Localizations saved to '${target}'`);
            DialogHelper.showInfo(
              this.config.getMessage(
                'View.ObjectTree.Message.BuildAllLocalizationsCompletedSuccessfully'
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
