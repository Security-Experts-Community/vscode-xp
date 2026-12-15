import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { SiemJOutputParser } from '../../../models/siemj/siemJOutputParser';
import { Configuration } from '../../../models/configuration';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { SiemjManager } from '../../../models/siemj/siemjManager';
import { ViewCommand } from '../../../models/command/command';
import { Log } from '../../../extension';

/**
 * Команда выполняющая сборку формул нормализации
 */
export class BuildWldCommand extends ViewCommand {
  constructor(
    private config: Configuration,
    private outputParser: SiemJOutputParser
  ) {
    super();
  }

  public async execute(): Promise<void> {
    Log.info(this.config.getMessage('View.ObjectTree.Progress.BuildAllWlds'));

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
        title: this.config.getMessage('View.ObjectTree.Progress.BuildAllWlds')
      },
      async (progress, cancellationToken: vscode.CancellationToken) => {
        this.config.getDiagnosticCollection().clear();
        const manager = new SiemjManager(this.config, cancellationToken, this.outputParser);
        for (const rootPath of this.config.getContentRoots()) {
          const builder = manager.getConfigBuilder(rootPath);
          try {
            builder.addTablesSchemaBuilding();
            const result = await manager.executeSiemjConfig(builder);
            if (result.exitCode || result.parsed.statusMessage) {
              DialogHelper.showError(
                result.parsed.statusMessage || this.config.getMessage('Error.CommonBuilding')
              );
              return;
            }
            const rootFolder = path.basename(rootPath);
            await fs.promises.mkdir(this.config.getOutputDirectoryPath(rootFolder), {
              recursive: true
            });
            // Типовая команда выглядит так:
            // .\ptsiem-sdk\release-26.0\26.0.11839\vc150\x86_64\win\cli/rcc.exe --lang w --taxonomy=.\taxonomy\release-26.0\26.0.215\any\any\any/taxonomy.json --schema=.\gui_output/schema.json -o c:\tmp\whitelisting_graph.json .\knowledgebase\packages
            const taxonomyPath = this.config.getTaxonomyFullPath();
            const schemaPath = builder.schemaPath;
            const whitelistingPath = this.config.getWhitelistingPath(rootFolder);
            const executionResult = await this.config.getToolRunner().runTool(
              this.config.getRccCli(),
              [
                // --lang w
                '--lang',
                'w',
                // --taxonomy=.\taxonomy\release-26.0\26.0.215\any\any\any/taxonomy.json
                `--taxonomy=${taxonomyPath}`,
                // --schema=.\gui_output/schema.json
                `--schema=${schemaPath}`,
                // -o c:\tmp\whitelisting_graph.json
                '-o',
                whitelistingPath,
                rootPath
                // .\knowledgebase\packages
              ],
              {
                encoding: 'utf-8',
                outputChannel: this.config.getOutputChannel(),
                cancellationToken: cancellationToken
              }
            );

            if (cancellationToken.isCancellationRequested) {
              DialogHelper.showInfo(this.config.getMessage('OperationWasAbortedByUser'));
              return;
            }

            if (executionResult.exitCode != 0) {
              DialogHelper.showError(
                'Ошибка сборки wld-файлов. [Смотри Output](command:xp.commonCommands.showOutputChannel)'
              );
              return;
            }

            DialogHelper.showInfo(
              this.config.getMessage('View.ObjectTree.Message.BuildAllWldsCompletedSuccessfully')
            );
          } finally {
            await builder.dispose();
          }
        }
      }
    );
  }
}
