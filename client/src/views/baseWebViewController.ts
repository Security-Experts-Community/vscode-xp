import * as vscode from 'vscode';

import { Configuration } from '../models/configuration';
import { ExceptionHelper } from '../helpers/exceptionHelper';
import { LogErrorCommand } from './webViewCommands';
import { ContentEditorSelection } from './contentEditorSelection';
import { showWebviewLoading } from './webviewLoading';

export interface WebViewDescriptor {
  viewId: string;
  config: Configuration;
  templatePath?: string;
  webViewOptions: vscode.WebviewPanelOptions | vscode.WebviewOptions;
  sourceFile?: () => string | undefined;
}

export class WebViewMessage {
  cmdName: string;
  message: string;
  params?: unknown;
}

export abstract class BaseWebViewController {
  private opening?: Promise<void>;
  constructor(protected descriptor: WebViewDescriptor) {}

  protected async showView(): Promise<void> {
    // Повторное открытие возвращает к существующей панели, сохраняя ввод.
    if (this.webView) {
      this.webView.reveal();
      return;
    }

    try {
      // Создать и показать панель.
      this.webView = vscode.window.createWebviewPanel(
        this.descriptor.viewId,
        this.getTitle(),
        vscode.ViewColumn.One,
        this.descriptor.webViewOptions
      );
      showWebviewLoading(this.webView);

      this.webView.webview.onDidReceiveMessage(this.receiveMessageFromWebViewDefault, this);
      if (this.descriptor.sourceFile) ContentEditorSelection.bind(this.webView, this.descriptor.sourceFile);

      this.webView.onDidDispose((e: void) => {
        this.onDispose(e);
        this.webView = undefined;
      });

      const panel = this.webView;
      const html = await this.renderHtml();
      if (this.webView === panel) panel.webview.html = html;
    } catch (error) {
      ExceptionHelper.show(error, `Не удалось открыть ${this.getTitle()}`);
    }
  }

  protected abstract onDispose(e: void): void;

  public reveal(): void {
    if (this.webView) this.webView.reveal();
    else void this.opening?.then(() => this.webView?.reveal());
  }

  /**
   * Обработчик команд от webView
   * @param message
   */
  protected abstract receiveMessageFromWebView(message: any): Promise<void>;

  /**
   * Получает верстку для отображения webView
   */
  protected abstract renderHtml(): string | Promise<string>;

  /**
   * Выполняется перед отображением вьюшки.
   */
  protected abstract preRender(): Promise<boolean>;

  public async show(): Promise<void> {
    if (this.webView) { this.webView.reveal(); return; }
    if (this.opening) return this.opening;
    this.opening = (async () => {
      if (await this.preRender()) await this.showView();
    })();
    try { await this.opening; }
    finally { this.opening = undefined; }
  }

  protected abstract getTitle(): string;

  protected async receiveMessageFromWebViewDefault(message: WebViewMessage): Promise<void> {
    if (message == null) return;

    switch (message.cmdName) {
      case 'LogErrorCommand': {
        const cmd = new LogErrorCommand(message);
        cmd.execute(this);
        break;
      }
      default: {
        await this.receiveMessageFromWebView(message);
      }
    }
  }

  public postMessage(message: any): Thenable<boolean> {
    if (!this.webView) {
      return Promise.resolve(false);
    }

    return this.webView.webview.postMessage(message);
  }

  protected webView?: vscode.WebviewPanel;
  protected title: string;
  public static END_OF_LINE = '\n';
}
