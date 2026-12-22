import * as vscode from 'vscode';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import moment from 'moment';

import { Configuration } from '../../models/configuration';
import { BaseWebViewController, WebViewMessage } from '../baseWebViewController';
import { CorrGraphRunner } from '../corrGraphRunner';
import { DialogHelper } from '../../helpers/dialogHelper';
import { TestHelper } from '../../helpers/testHelper';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { WebViewCommand } from '../webViewCommands';
import { Log } from '../../extension';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { parseLosslessJson } from '../../helpers/losslessJson';
import { OperationCanceledException } from '../../models/operationCanceledException';
import { ContentHelper } from '../../helpers/contentHelper';
import { DateHelper } from '../../helpers/dateHelper';
import { prepareRetroEvents, RETRO_ENVELOPED_EVENTS_FILENAME } from './retroEventFiles';

function selectRetroResults(events: string, maximum: number) {
  const all = events.split(/\r?\n/).filter(line => line.trim()).map(line => ({
    line, event: parseLosslessJson(line) as { correlation_type?: unknown; correlation_name?: unknown }
  })).filter(({ event }) => event?.correlation_type !== 'subrule');
  const visible = all.sort((first, second) => ContentHelper.comparerEventsByCorrelationType(first.event, second.event)).slice(0, maximum);
  return {
    text: visible.map(({ line }) => line).join(os.EOL),
    total: all.length,
    count: visible.length,
    valid: all.every(({ event }) => typeof event?.correlation_name === 'string' && event.correlation_name.trim())
  };
}

export function filterRetroResults(events: string, maximum: number): string {
  return selectRetroResults(events, maximum).text;
}

export class CorrelateEventsCommand extends WebViewCommand {
  constructor(message: WebViewMessage) {
    super(CorrelateEventsCommand.name, message);
  }

  public async execute(controller: BaseWebViewController, viewToken?: vscode.CancellationToken): Promise<void> {
    const params = this.message.params as any;
    const tmpDirPath = params.tmpDirPath;
    const config = Configuration.get();

    if (!fs.existsSync(tmpDirPath)) {
      DialogHelper.showWarning(config.getMessage('View.CorrelateLogFiles.Message.NoFiles'));
      return;
    }

    const rootPaths = config.getContentRoots();

    // Прогоняем событие по графам для каждой из корневых директорий текущего режима
    for (const rootPath of rootPaths) {
      if (viewToken?.isCancellationRequested) return;
      let canceled = false;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          cancellable: true
        },
        async (progress, progressToken) => {
          const cancellation = new vscode.CancellationTokenSource();
          const subscriptions = [progressToken.onCancellationRequested(() => cancellation.cancel()),
            viewToken?.onCancellationRequested(() => cancellation.cancel())];
          if (progressToken.isCancellationRequested || viewToken?.isCancellationRequested) cancellation.cancel();
          const cancellationToken = cancellation.token;
          try {
            progress.report({
              message: config.getMessage('View.CorrelateLogFiles.Progress.Preparing')
            });

            Log.info(
              `Для корреляции событий используется json-файлы сырых событий из директории ${tmpDirPath}`
            );

            const envelopedEventsFilePath = path.join(
              tmpDirPath,
              CorrelateEventsCommand.ENVELOPED_EVENTS_FILENAME
            );

            // Удаляем файл для результирующих событий в конверте.
            let envelopedEventsCounter = 0;
            let userDecision: string;
            if (fs.existsSync(envelopedEventsFilePath)) {
              userDecision = await DialogHelper.showInfo(
                config.getMessage('View.CorrelateLogFiles.Message.CacheDecision'),
                this.USE_OLD,
                this.RECREATE_NEW
              );

              if (!userDecision) {
                throw new OperationCanceledException(
                  config.getMessage('OperationWasAbortedByUser')
                );
              }

              switch (userDecision) {
                case this.RECREATE_NEW: {
                  break;
                }

                case this.USE_OLD: {
                  envelopedEventsCounter =
                    await FileSystemHelper.getLinesCount(envelopedEventsFilePath);
                  break;
                }
              }
            }

            // Если сохраненных событий еще нет или их надо перезаписать.
            if (!userDecision || userDecision === this.RECREATE_NEW) {
              const startEnveloping = moment();

              envelopedEventsCounter = await prepareRetroEvents(tmpDirPath, cancellationToken);

              // Фиксируем сколько времени ушло на корреляцию.
              const endEnveloping = moment();
              Log.info(
                `Добавление конверта заняло ${DateHelper.formatDuration(startEnveloping, endEnveloping)}`
              );
              Log.info(`Всего подготовлено ${envelopedEventsCounter} событий для корреляции`);
            }

            if (cancellationToken.isCancellationRequested) {
              throw new OperationCanceledException(config.getMessage('OperationWasAbortedByUser'));
            }

            progress.report({
              message: config.getMessage('View.CorrelateLogFiles.Progress.Correlating', envelopedEventsCounter)
            });

            const startCorrelation = moment();
            const runner = new CorrGraphRunner({
              config: config,
              cancellationToken: cancellationToken,

              forceNormalizationsGraphBuilding: true,
              forceTablesSchemaBuilding: true,
              forceTablesDbBuilding: true,
              forceCorrelationsGraphBuilding: true,
              forceEnrichmentsGraphBuilding: true,
              forceLocalizationsBuilding: true
            });
            const output = await runner.run(rootPath, envelopedEventsFilePath);

            if (cancellationToken.isCancellationRequested) throw new vscode.CancellationError();
            const results = selectRetroResults(output, this.MAX_NUMBER_OF_OUTPUT_CORRELATION);
            const correlatedEventsString = results.text;

            // Фиксируем сколько времени ушло на корреляцию.
            const endCorrelation = moment();

            if (!correlatedEventsString) {
              await controller.postMessage({ command: 'correlatedEvents', events: '' });
              DialogHelper.showInfo(
                config.getMessage('View.CorrelateLogFiles.Message.NoResults', DateHelper.formatDuration(startCorrelation, endCorrelation))
              );
              return;
            }

            if (!results.valid) {
              await controller.postMessage({ command: 'retroPrevious' });
              DialogHelper.showError(
                config.getMessage('View.CorrelateLogFiles.Message.ResultsMissing', DateHelper.formatDuration(startCorrelation, endCorrelation))
              );
              return;
            }

            // Очищаем от лишних полей и форматируем для вывода на FE.
            const cleanedEvents = TestHelper.removeFieldsFromJsonl(
              correlatedEventsString,
              'generator.version',
              'incident.name',
              'siem_id',
              'labels',
              '_rule',
              '_subjects',
              '_objects'
            );
            const formattedEvents = TestHelper.formatTestCodeAndEvents(cleanedEvents);

            const limit = results.total > results.count
              ? config.getMessage('View.CorrelateLogFiles.ResultLimit', results.count, results.total)
              : '';
            await controller.postMessage({ command: 'correlatedEvents', events: formattedEvents, limit });
            DialogHelper.showInfo(
              config.getMessage('View.CorrelateLogFiles.Message.CorrelationComplete', results.total, DateHelper.formatDuration(startCorrelation, endCorrelation))
            );
          } catch (error) {
            if (cancellationToken.isCancellationRequested || error instanceof vscode.CancellationError || error instanceof OperationCanceledException) {
              canceled = true;
              return;
            }
            await controller.postMessage({ command: 'retroPrevious' });
            ExceptionHelper.show(error, config.getMessage('View.CorrelateLogFiles.Message.CorrelationFailed'));
          } finally {
            subscriptions.forEach(subscription => subscription?.dispose());
            cancellation.dispose();
          }
        }
      );
      if (canceled) return;
    }
  }

  public static readonly ENVELOPED_EVENTS_FILENAME = RETRO_ENVELOPED_EVENTS_FILENAME;

  public get USE_OLD(): string { return Configuration.get().getMessage('View.CorrelateLogFiles.UseCache'); }
  public get RECREATE_NEW(): string { return Configuration.get().getMessage('View.CorrelateLogFiles.RebuildCache'); }

  public readonly MAX_NUMBER_OF_OUTPUT_CORRELATION = 100;
}
