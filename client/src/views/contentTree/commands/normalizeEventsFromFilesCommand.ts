import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import * as vscode from 'vscode';

import { Configuration } from '../../../models/configuration';
import { SiemJOutputParser } from '../../../models/siemj/siemJOutputParser';
import { SiemjManager } from '../../../models/siemj/siemjManager';
import { ViewCommand } from '../../../models/command/command';
import { OperationCanceledException } from '../../../models/operationCanceledException';
import { XpException } from '../../../models/xpException';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { EVENT_MIME_TYPES } from '../../../helpers/testHelper';
import { EventInput, prepareEventInput } from '../../correlationGraph/eventInput';
import { EvtxConverter } from '../../../models/content/evtxConverter';
import { Log } from '../../../extension';

interface EventsFormatItem extends vscode.QuickPickItem {
  mime?: string;
}

export interface NormalizationResult {
  raw: string;
  normalized: string;
  unmatched: string;
  normalizedCount: number;
  unmatchedCount: number;
}

/**
 * Нормализует поток событий из файлов: собирает граф формул нормализации выбранной
 * корневой директории контента и прогоняет через него события с помощью siemj.
 */
export class NormalizeEventsFromFilesCommand extends ViewCommand {
  constructor(
    private config: Configuration,
    private outputParser: SiemJOutputParser
  ) {
    super();
  }

  public async execute(): Promise<void> {
    if (!this.config.isKbOpened()) {
      DialogHelper.showWarning(
        this.config.getMessage('View.ObjectTree.Message.NeedToOpenKnowledgeBase')
      );
      return;
    }

    const eventsFileUris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      canSelectFolders: false,
      canSelectFiles: true,
      title: this.config.getMessage('View.NormalizeEventsFromFiles.SelectFiles'),
      openLabel: this.config.getMessage('View.NormalizeEventsFromFiles.Normalize')
    });
    if (!eventsFileUris || eventsFileUris.length === 0) {
      return;
    }

    const eventsFilePaths = eventsFileUris.map((u) => u.fsPath);
    let format: EventsFormatItem | undefined;
    if (eventsFilePaths.some((file) => !EvtxConverter.isEvtxFile(file))) {
      format = await this.selectEventsFormat();
      if (!format) {
        return;
      }
    }

    const result = await this.normalize({
      kind: 'files',
      paths: eventsFilePaths,
      mime: format?.mime
    });
    if (result) {
      for (const file of [result.raw, result.unmatched, result.normalized]) {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file), {
          preview: false
        });
      }
      this.showResult(result.normalizedCount, result.unmatchedCount);
    }
  }

  public async normalize(input: EventInput): Promise<NormalizationResult | undefined> {
    const contentRootPath = await this.selectContentRoot();
    if (!contentRootPath) {
      return;
    }

    const rootFolder = path.basename(contentRootPath);
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true,
        title: this.config.getMessage('View.ProcessEvents.Normalization')
      },
      async (progress, cancellationToken: vscode.CancellationToken) => {
        const siemjManager = new SiemjManager(this.config, cancellationToken, this.outputParser);
        const configBuilder = siemjManager.getConfigBuilder(contentRootPath);
        const resultDirPath = this.config.getResultDirectoryPath('normalization');
        let keepResults = false;
        try {
          const cache = await siemjManager.prepareNormalization(configBuilder);
          if (!cache.hasArtifactsToBuild()) {
            const rebuild = await this.askForceGraphBuilding(rootFolder);
            if (rebuild === undefined) return;
            if (rebuild) {
              await cache.rebuildNormalizations();
              configBuilder.addNormalizationsGraphBuilding();
            }
          }
          await fs.promises.mkdir(resultDirPath, { recursive: true });
          const rawEventsFilePath = path.join(resultDirPath, 'raw_events.jsonl');
          progress.report({
            message: this.config.getMessage(
              'View.NormalizeEventsFromFiles.Progress.PreparingEvents'
            )
          });
          await prepareEventInput(this.config, input, rawEventsFilePath, cancellationToken);

          if (cancellationToken.isCancellationRequested) {
            throw new OperationCanceledException(
              this.config.getMessage('OperationWasAbortedByUser')
            );
          }

          configBuilder.addEventsNormalization({ rawEventsFilePath });

          progress.report({
            message: this.config.getMessage('View.NormalizeEventsFromFiles.Progress.Normalization')
          });
          this.config.getDiagnosticCollection().clear();
          const siemjExecutionResult = await siemjManager.executeSiemjConfig(configBuilder, cache);

          // Выводим ошибки компиляции формул нормализации.
          const result = siemjExecutionResult.parsed;
          for (const rfd of result.fileDiagnostics) {
            this.config.getDiagnosticCollection().set(rfd.uri, rfd.diagnostics);
          }

          if (result.statusMessage || siemjExecutionResult.exitCode) {
            DialogHelper.showError(
              result.statusMessage || this.config.getMessage('Error.CommonBuilding')
            );
            return;
          }

          const normEventsFilePath = path.join(
            configBuilder.outputFolder,
            this.config.getNormalizedEventsFileName()
          );
          const notNormEventsFilePath = path.join(
            configBuilder.outputFolder,
            this.config.getNotNormalizedEventsFileName()
          );
          if (!fs.existsSync(normEventsFilePath)) {
            this.config.getOutputChannel().show();
            throw new XpException(
              this.config.getMessage('View.NormalizeEventsFromFiles.Message.NoResultFile')
            );
          }

          // Сохраняем результат рядом с исходными событиями, чтобы его не перезаписали
          // следующие запуски нормализации.
          const resultNormEventsFilePath = path.join(
            resultDirPath,
            this.config.getNormalizedEventsFileName()
          );
          await fs.promises.rename(normEventsFilePath, resultNormEventsFilePath);

          // siemj не создает файл, если все события нормализованы.
          const resultNotNormEventsFilePath = path.join(
            resultDirPath,
            this.config.getNotNormalizedEventsFileName()
          );
          if (fs.existsSync(notNormEventsFilePath)) {
            await fs.promises.rename(notNormEventsFilePath, resultNotNormEventsFilePath);
          } else {
            await fs.promises.writeFile(resultNotNormEventsFilePath, '');
          }

          const normEventsCount =
            await NormalizeEventsFromFilesCommand.countEvents(resultNormEventsFilePath);
          const notNormEventsCount = await NormalizeEventsFromFilesCommand.countEvents(
            resultNotNormEventsFilePath
          );
          Log.info(
            `Normalized events: ${normEventsCount}, not normalized events: ${notNormEventsCount}. Results are saved to '${resultDirPath}'`
          );

          keepResults = true;
          return {
            raw: rawEventsFilePath,
            normalized: resultNormEventsFilePath,
            unmatched: resultNotNormEventsFilePath,
            normalizedCount: normEventsCount,
            unmatchedCount: notNormEventsCount
          };
        } finally {
          if (!keepResults) {
            await fs.promises.rm(resultDirPath, { recursive: true, force: true });
          }
          await configBuilder.dispose();
        }
      }
    );
  }

  private showResult(normEventsCount: number, notNormEventsCount: number): void {
    const message = this.config.getMessage(
      'View.NormalizeEventsFromFiles.Message.Result',
      normEventsCount,
      notNormEventsCount
    );
    if (notNormEventsCount === 0) {
      DialogHelper.showInfo(message);
    } else {
      DialogHelper.showWarning(message);
    }
  }

  private async selectEventsFormat(): Promise<EventsFormatItem | undefined> {
    const rawEventsDescription = this.config.getMessage(
      'View.NormalizeEventsFromFiles.RawEventsDescription'
    );
    const items: EventsFormatItem[] = [
      {
        label: this.config.getMessage('View.NormalizeEventsFromFiles.EnvelopedEvents'),
        description: 'JSON Lines'
      },
      ...EVENT_MIME_TYPES.map((mime) => ({
        label: mime,
        description: rawEventsDescription,
        mime
      }))
    ];

    return vscode.window.showQuickPick(items, {
      placeHolder: this.config.getMessage('View.NormalizeEventsFromFiles.SelectFormat'),
      ignoreFocusOut: true
    });
  }

  private async selectContentRoot(): Promise<string | undefined> {
    const contentRoots = this.config.getContentRoots();
    if (contentRoots.length === 1) {
      return contentRoots[0];
    }

    const selected = await vscode.window.showQuickPick(
      contentRoots.map((rootPath) => ({ label: path.basename(rootPath), rootPath: rootPath })),
      {
        placeHolder: this.config.getMessage('View.NormalizeEventsFromFiles.SelectContentRoot'),
        ignoreFocusOut: true
      }
    );
    return selected?.rootPath;
  }

  /**
   * Если граф нормализации уже собран, спрашивает, нужно ли его пересобрать.
   * @returns `undefined`, если пользователь отказался от выбора.
   */
  private async askForceGraphBuilding(rootFolder: string): Promise<boolean | undefined> {
    const rebuild = this.config.getMessage('View.NormalizeEventsFromFiles.RebuildGraph');
    const useExisting = this.config.getMessage('View.NormalizeEventsFromFiles.UseExistingGraph');
    const userDecision = await vscode.window.showInformationMessage(
      this.config.getMessage('View.NormalizeEventsFromFiles.GraphAlreadyBuilt', rootFolder),
      { modal: true },
      rebuild,
      useExisting
    );

    switch (userDecision) {
      case rebuild:
        return true;
      case useExisting:
        return false;
      default:
        return undefined;
    }
  }

  private static async countEvents(eventsFilePath: string): Promise<number> {
    const rl = readline.createInterface({
      input: fs.createReadStream(eventsFilePath),
      crlfDelay: Infinity
    });

    let eventsCount = 0;
    for await (const line of rl) {
      if (line.trim()) {
        eventsCount++;
      }
    }
    return eventsCount;
  }
}
