import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as classTransformer from 'class-transformer';

import { MustacheFormatter } from '../mustacheFormatter';
import { Configuration } from '../../models/configuration';
import { BaseWebViewController, WebViewDescriptor, WebViewMessage } from '../baseWebViewController';
import { Log } from '../../extension';
import { CorrelateEventsCommand } from './correlateEventsCommand';
import { AppendEventMessage, AppendEventsCommand } from './appendEventCommand';
import { DialogHelper } from '../../helpers/dialogHelper';
import { listConvertedEventFiles } from './retroEventFiles';
import { ExceptionHelper } from '../../helpers/exceptionHelper';

export class RetroCorrelationViewController extends BaseWebViewController {
  protected onDispose(e: void): void {
    const directory = this.tmpDirPath;
    const operation = this.operation;
    operation?.cancellation.cancel();
    this.tmpDirPath = undefined;
    // Wait for converters to close before deleting the directory they own.
    void (operation?.completion ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => directory && fs.promises.rm(directory, { recursive: true, force: true }))
      .catch(error => Log.warn(`Не удалось очистить временную папку ретрокорреляции: ${error}`));
  }

  protected getTitle(): string {
    return this.descriptor.config.getMessage('View.CorrelateLogFiles.Title');
  }

  public static viewId = 'xp.retroCorrelation';
  public static showViewCommand = 'xp.retroCorrelationShow';

  private constructor(
    descriptor: WebViewDescriptor,
    private readonly formatter: MustacheFormatter
  ) {
    super(descriptor);
  }

  public static async init(config: Configuration): Promise<void> {
    // Форма создания корреляции.
    const createCorrelationTemplateFilePath = path.join(
      config.getExtensionPath(),
      'client',
      'templates',
      'RetroCorrelation.html'
    );
    const createCorrelationTemplateContent = (
      await fs.promises.readFile(createCorrelationTemplateFilePath)
    ).toString();

    const view = new RetroCorrelationViewController(
      {
        config: config,
        viewId: RetroCorrelationViewController.viewId,
        webViewOptions: {
          retainContextWhenHidden: true,
          enableCommandUris: true,
          enableScripts: true,
          enableFindWidget: true
        }
      },
      new MustacheFormatter(createCorrelationTemplateContent)
    );

    config.getContext().subscriptions.push(
      vscode.commands.registerCommand(RetroCorrelationViewController.showViewCommand, async () => {
        return view.show();
      })
    );
  }

  protected async preRender(): Promise<boolean> {
    this.tmpDirPath = this.descriptor.config.getRandTmpSubDirectoryPath();
    this.xmlEventsFilePath = path.join(
      this.tmpDirPath,
      RetroCorrelationViewController.XML_EVENTS_FILENAME
    );

    await fs.promises.mkdir(this.tmpDirPath, { recursive: true });
    return true;
  }

  protected renderHtml(): string {
    const resourcesUri = this.descriptor.config.getExtensionUri();
    const extensionBaseUri = this.webView.webview.asWebviewUri(resourcesUri);
    const templateDefaultContent = {
      ExtensionBaseUri: extensionBaseUri,
      Title: this.getTitle(),
      RawUpdateFailed: this.descriptor.config.getMessage('View.IntegrationTests.Message.RawUpdateFailed'),
      ToggleResults: this.descriptor.config.getMessage('View.CorrelateLogFiles.ToggleResults'),
      PreviousResults: this.descriptor.config.getMessage('View.CorrelateLogFiles.PreviousResults'),
      AddEventFiles: this.descriptor.config.getMessage('View.CorrelateLogFiles.AddEventFiles'),
      CorrelateEvents: this.descriptor.config.getMessage('View.CorrelateLogFiles.CorrelateEvents'),
      CorrelationEvents: this.descriptor.config.getMessage(
        'View.CorrelateLogFiles.CorrelationEvents'
      )
    };

    const htmlContent = this.formatter.format(templateDefaultContent);
    return htmlContent;
  }

  protected async receiveMessageFromWebView(message: WebViewMessage): Promise<void> {
    if (message.cmdName !== 'AppendEventsCommand' && message.cmdName !== 'CorrelateEventsCommand') {
      Log.error(`Команда ${message.cmdName} не найдена в контроллере ${RetroCorrelationViewController.name}`);
      return;
    }
    if (this.operation) {
      await DialogHelper.showInfo(this.descriptor.config.getMessage('View.CorrelateLogFiles.Message.Busy'));
      return;
    }
    const directory = this.tmpDirPath;
    if (!directory) return;
    const operation = { cancellation: new vscode.CancellationTokenSource(), completion: Promise.resolve() };
    this.operation = operation;
    operation.completion = (async () => {
      await this.postMessage({ command: 'retroBusy', busy: true });
      if (!operation.cancellation.token.isCancellationRequested) {
        await this.executeMessage(message, directory, operation.cancellation.token);
      }
    })();
    try {
      await operation.completion;
    } catch (error) {
      if (!operation.cancellation.token.isCancellationRequested) {
        await ExceptionHelper.show(error, this.descriptor.config.getMessage('View.CorrelateLogFiles.Message.CorrelationFailed'));
      }
    } finally {
      if (this.operation === operation) this.operation = undefined;
      // A reopened panel may have attempted an operation while the cancelled writer was closing.
      await this.postMessage({ command: 'retroBusy', busy: false });
      operation.cancellation.dispose();
    }
  }

  private async executeMessage(message: WebViewMessage, directory: string, token: vscode.CancellationToken): Promise<void> {
    switch (message.cmdName) {
      case 'AppendEventsCommand': {
        // TODO: подумать над улучшением представления команд.
        message.params = {
          tmpDirPath: directory,
          xmlEventsFilePath: this.xmlEventsFilePath
        };

        const typedMessage = classTransformer.plainToInstance(AppendEventMessage, message);
        const cmd = new AppendEventsCommand(typedMessage);
        return cmd.execute(this, token);
      }
      case 'CorrelateEventsCommand': {
        const jsonFiles = await listConvertedEventFiles(directory);
        if (jsonFiles.length === 0) {
          DialogHelper.showInfo(
            this.descriptor.config.getMessage('View.CorrelateLogFiles.Message.NoFiles')
          );
          return;
        }
        const cmd = new CorrelateEventsCommand(message);
        // TODO: подумать над улучшением представления команд.
        message.params = {
          tmpDirPath: directory,
          xmlEventsFilePath: this.xmlEventsFilePath
        };

        return cmd.execute(this, token);
      }
      default: {
        Log.error(
          `Команды ${message.cmdName} не найдена в контроллере ${RetroCorrelationViewController.name}`
        );
      }
    }
  }

  private xmlEventsFilePath: string;
  private tmpDirPath: string;
  private operation?: { cancellation: vscode.CancellationTokenSource; completion: Promise<void> };

  public static XML_EVENTS_FILENAME = 'events.xml';
}
