import * as vscode from 'vscode';
import moment from 'moment';
import { Configuration } from '../../models/configuration';
import { BaseWebViewController, WebViewMessage } from '../baseWebViewController';
import { DialogHelper } from '../../helpers/dialogHelper';
import { WebViewCommand } from '../webViewCommands';
import { ExecutionResult } from '../../helpers/processHelper';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { Log } from '../../extension';
import { DateHelper } from '../../helpers/dateHelper';
import { EvtxConverter } from '../../models/content/evtxConverter';
import { discoverEvtxFiles, importEvtxFiles, listConvertedEventFiles } from './retroEventFiles';

export class AppendEventMessage implements WebViewMessage {
  cmdName: string;
  message: string;
  params?: unknown;
  public get xmlEventsFilePath(): string {
    return (this.params as any).xmlEventsFilePath;
  }
  public get getTmpDir(): string {
    return (this.params as any).tmpDirPath;
  }
}

export class AppendEventsCommand extends WebViewCommand<AppendEventMessage> {
  constructor(message: AppendEventMessage) {
    super(AppendEventsCommand.name, message);
  }

  public async execute(_controller: BaseWebViewController, viewToken?: vscode.CancellationToken): Promise<void> {
    try {
      const selected = await vscode.window.showOpenDialog({
        canSelectMany: true, canSelectFolders: true, canSelectFiles: true,
        filters: { 'Windows Event Log': ['evtx'] }
      });
      if (!selected?.length || viewToken?.isCancellationRequested) return;

      const files = await discoverEvtxFiles(selected.map(uri => uri.fsPath), viewToken);
      const config = Configuration.get();
      if (!files.length) {
        await DialogHelper.showWarning(config.getMessage('View.CorrelateLogFiles.Message.NoEvtxFound'));
        return;
      }
      await new EvtxConverter(config).ensureAvailable();
      const directory = this.message.getTmpDir;
      let decision: string;
      if ((await listConvertedEventFiles(directory)).length) {
        decision = await DialogHelper.showInfo(
          config.getMessage('View.CorrelateLogFiles.Message.ImportDecision'),
          AppendEventsCommand.ADD, AppendEventsCommand.REMOVE
        );
        if (!decision) return;
      }
      if (viewToken?.isCancellationRequested) return;
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, cancellable: true },
        async (progress, progressToken) => {
          const cancellation = new vscode.CancellationTokenSource();
          const subscriptions = [progressToken.onCancellationRequested(() => cancellation.cancel()),
            viewToken?.onCancellationRequested(() => cancellation.cancel())];
          if (progressToken.isCancellationRequested || viewToken?.isCancellationRequested) cancellation.cancel();
          try {
            progress.report({ message: config.getMessage('View.CorrelateLogFiles.Progress.Importing', files.length) });
            const start = moment();
            const count = await importEvtxFiles({
              files, directory, replace: decision === AppendEventsCommand.REMOVE,
              token: cancellation.token, convert: AppendEventsCommand.processSingleEvtx,
              getMessage: (key, ...args) => config.getMessage(key, ...args)
            });
            if (!cancellation.token.isCancellationRequested) {
              if (count) await _controller.postMessage({ command: 'retroPrevious' });
              await DialogHelper.showInfo(config.getMessage('View.CorrelateLogFiles.Message.ImportComplete', count, DateHelper.formatDuration(start, moment())));
            }
          } finally {
            subscriptions.forEach(subscription => subscription?.dispose());
            cancellation.dispose();
          }
        });
    } catch (error) {
      if (error instanceof vscode.CancellationError || viewToken?.isCancellationRequested) return;
      await ExceptionHelper.show(error, Configuration.get().getMessage('View.CorrelateLogFiles.Message.ImportFailed'));
    }
  }

  private static async processSingleEvtx(
    source: string, output: string, cancellationToken?: vscode.CancellationToken
  ): Promise<ExecutionResult> {
    Log.info(`Начата обработка файла ${source}`);
    await new EvtxConverter(Configuration.get()).convertFile(source, output, cancellationToken);
    Log.info(`Завершена обработка файла ${source}`);
    return {exitCode: 0, isInterrupted: false, output: ''};
  }

  public static get REMOVE(): string { return Configuration.get().getMessage('View.CorrelateLogFiles.ReplaceFiles'); }
  public static get ADD(): string { return Configuration.get().getMessage('View.CorrelateLogFiles.AppendFiles'); }
}
