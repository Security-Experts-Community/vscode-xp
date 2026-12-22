import * as vscode from 'vscode';
import * as path from 'path';

import { DialogHelper } from '../../helpers/dialogHelper';
import { Configuration } from '../../models/configuration';
import { Table } from '../../models/content/table';
import { DocumentIsReadyCommand } from './commands/documentIsReadyCommand';
import { WebViewProviderBase } from './webViewProviderBase';
import { SaveTableListCommand } from './commands/saveTableListCommand';
import { getUnsupportedTableEditorReason, TableListMessage } from './commands/tableListCommandBase';
import { ContentFolder } from '../../models/content/contentFolder';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import webviewHtmlProvider from '../webviewHtmlProvider';
import { EditorDocumentSession } from '../editorDocumentSession';
import { EditorPanelRegistry } from '../editorPanelRegistry';
import { reloadRuleEditorModel } from '../reloadRuleEditorModel';
import { YamlHelper } from '../../helpers/yamlHelper';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { checkXpRegex } from '../../helpers/xpRegexChecker';
import { showWebviewLoading } from '../webviewLoading';
import { handleSourceFileMessage, sourceFileButtons, sourceFileHint } from '../../helpers/ruleCodeToggle';

export class TableListsEditorViewProvider extends WebViewProviderBase {
  private readonly editors = new EditorPanelRegistry();
  private session?: EditorDocumentSession;
  private onTableSaved?: (table: Table) => void;
  private regexCheckRunning = false;
  private draftDocument?: string;
  private creatingTable = false;
  public static readonly viewId = 'TableListsEditorView';

  constructor(private readonly _config: Configuration) {
    super();
  }

  public static init(config: Configuration): void {
    const provider = new TableListsEditorViewProvider(config);
    config.getContext().subscriptions.push(provider.editors);

    config
      .getContext()
      .subscriptions.push(
        vscode.commands.registerCommand(
          TableListsEditorViewProvider.showView,
          async (tableItem: Table) => provider.showView(tableItem)
        )
      );
    config.getContext().subscriptions.push(
      vscode.commands.registerCommand(
        TableListsEditorViewProvider.createTableList,
        async (parentItem: ContentFolder) => {
          return provider.createTableList(parentItem);
        }
      )
    );
  }

  public static showView = 'xp.tableListsEditor.show';
  public static createTableList = 'xp.tableListsEditor.create';

  public async createTableList(parentFolder: ContentFolder): Promise<void> {
    return this.openRegistered(path.join(parentFolder.getDirectoryPath(), '.new-table-draft'), async editor => {
      await editor.openDraft(parentFolder);
    });
  }

  private async openDraft(parentFolder: ContentFolder): Promise<void> {
    // Сбрасываем состояние вьюшки.
    this._parentItem = parentFolder;
    this._table = undefined;

    try {
      const title = this._config.getMessage('View.TableList.CreateTitle');
      await this.createView(title);
    } catch (error) {
      DialogHelper.showError(this._config.getMessage('View.Dialogs.TableOpenFailed'), error);
    }
  }

  public async showView(table: Table): Promise<void> {
    const source = YamlHelper.parse(await FileSystemHelper.readContentFile(table.getFilePath()));
    const unsupported = getUnsupportedTableEditorReason(source, this._config.getMessage.bind(this._config));
    if (unsupported) {
      await vscode.window.showTextDocument(vscode.Uri.file(table.getFilePath()));
      DialogHelper.showInfo(this._config.getMessage('View.Dialogs.TableTextFallback', unsupported));
      return;
    }
    return this.openRegistered(table.getFilePath(), async editor => {
      await reloadRuleEditorModel(table);
      await editor.openTable(table);
    });
  }

  private async openRegistered(file: string, open: (editor: TableListsEditorViewProvider) => Promise<void>): Promise<void> {
    return this.editors.show(file, async () => {
      const editor = new TableListsEditorViewProvider(this._config);
      let current = file;
      editor.onTableSaved = table => {
        this.editors.rekey(current, table.getFilePath());
        current = table.getFilePath();
      };
      await open(editor);
      return editor._view;
    });
  }

  private async openTable(table: Table): Promise<void> {
    // Сбрасываем состояние вьюшки.
    this._parentItem = undefined;
    this._table = table;

    try {
      const tableName = table.getName();
      const title = this._config.getMessage('View.TableList.OpenTitle', tableName);
      await this.createView(title);
    } catch (error) {
      if (error.message != 'Webview is disposed') {
        DialogHelper.showError(this._config.getMessage('View.Dialogs.TableOpenFailed'), error);
      }
    }
  }

  private async createView(title: string) {
    if (this._view) {
      this._view.dispose();
      this._view = undefined;
    }

    this._view = vscode.window.createWebviewPanel(
      TableListsEditorViewProvider.viewId,
      title,
      vscode.ViewColumn.One,
      {
        retainContextWhenHidden: true,
        enableFindWidget: true
      }
    );
    showWebviewLoading(this._view);

    this._view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this._config.getExtensionUri(), 'client/webview/out/assets'),
        vscode.Uri.joinPath(this._config.getExtensionUri(), 'client/webview/node_modules')
      ]
    };

    this._view.webview.onDidReceiveMessage(this.receiveMessageFromWebView, this);
    this._view.onDidDispose(() => { this.session?.dispose(); this._view = undefined; });
    await this.bindSession();

    const getTranslation: (s: string) => string = this._config.getMessage.bind(this._config);

    const translations = {
      Save: getTranslation('Save'),
      Unsaved: getTranslation('View.EditorSync.Unsaved'),
      SelectChooseValue: getTranslation('View.Select.ChooseValue'),
      SelectNothingFound: getTranslation('View.Select.NothingFound'),
      SelectSearchChoices: getTranslation('View.Select.SearchChoices'),
      Name: getTranslation('Name'),
      Search: getTranslation('Search'),
      String: getTranslation('String'),
      Number: getTranslation('Number'),
      DateTime: getTranslation('DateTime'),
      Regex: getTranslation('Regex'),
      EditorTitle: getTranslation('View.TableList.EditorTitle'),
      SourceFilesJson: JSON.stringify(this._table ? sourceFileButtons({ table: this._table.getFilePath() }, ['table']) : []),
      SourceFilesLabel: vscode.env.language.startsWith('ru') ? 'Исходные файлы' : 'Source files',
      SourceFileHint: sourceFileHint(),
      GeneralTab: getTranslation('View.TableList.GeneralTab'),
      ColumnsTab: getTranslation('View.TableList.ColumnsTab'),
      DefaultValuesTab: getTranslation('View.TableList.DefaultValuesTab'),
      ...Object.fromEntries(['RegexCheckTab', 'RegexNoMatch', 'RegexMatch', 'RegexNoPatterns',
        'RegexChecking', 'RegexChanged', 'RegexHint', 'RegexHelp', 'RegexRecord', 'RegexSelectRecord',
        'RegexNoRecords', 'RegexPattern', 'RegexSample', 'RegexCheckOne', 'RegexCheckColumn',
        'RegexCheckAll', 'RegexOpenAll', 'RegexOpenAllHint', 'DeleteColumn', 'MoveColumn', 'DeleteRow', 'NullToggleHelp'].map(key => [key, getTranslation(`View.TableList.${key}`)])),
      DataType: getTranslation('View.TableList.DataType'),
      PrimaryKey: getTranslation('View.TableList.PrimaryKey'),
      Indexed: getTranslation('View.TableList.Indexed'),
      Nullable: getTranslation('View.TableList.Nullable'),
      AddColumn: getTranslation('View.TableList.AddColumn'),
      TypicalSize: getTranslation('View.TableList.TypicalSize'),
      TypicalSizeDescription: getTranslation('View.TableList.TypicalSizeDescription'),
      MaxSize: getTranslation('View.TableList.MaxSize'),
      MaxSizeDescription: getTranslation('View.TableList.MaxSizeDescription'),
      EmptyDefaultsMessage: getTranslation('View.TableList.EmptyDefaultsMessage'),
      AddRow: getTranslation('View.TableList.AddRow'),
      AddRowWithActiveSearch: getTranslation('View.TableList.AddRowWithActiveSearch'),
      DescriptionRU: getTranslation('View.TableList.DescriptionRU'),
      DescriptionEN: getTranslation('View.TableList.DescriptionEN'),
      FillType: getTranslation('View.TableList.FillType'),
      SelectRegistry: getTranslation('View.TableList.SelectRegistry'),
      SelectCorrelationRule: getTranslation('View.TableList.SelectCorrelationRule'),
      SelectEnrichmentRule: getTranslation('View.TableList.SelectEnrichmentRule'),
      TTL: getTranslation('View.TableList.TTL'),
      RestrictTTL: getTranslation('View.TableList.RestrictTTL'),
      TTLDays: getTranslation('View.TableList.TTLDays'),
      TTLHours: getTranslation('View.TableList.TTLHours'),
      TTLMinutes: getTranslation('View.TableList.TTLMinutes'),
      TTLSeconds: getTranslation('View.TableList.TTLSeconds'),
      IncorrectTTLSeconds: getTranslation('View.TableList.IncorrectTTLSeconds'),
      DefaultOriginConflict: getTranslation('View.TableList.DefaultOriginConflict'),
      SizeMustBeSmaller: getTranslation('View.TableList.SizeMustBeSmaller'),
      OmittedValue: getTranslation('View.TableList.OmittedValue'),
      OmittedValueHelp: getTranslation('View.TableList.OmittedValueHelp'),
      IncorrectTableName: getTranslation('View.TableList.IncorrectTableName'),
      IncorrectColumnName: getTranslation('View.TableList.IncorrectColumnName'),
      IncorrectTTLSize: getTranslation('View.TableList.IncorrectTTLSize'),
      IncorrectTTLDays: getTranslation('View.TableList.IncorrectTTLDays'),
      IncorrectTTLHours: getTranslation('View.TableList.IncorrectTTLHours'),
      IncorrectTTLMinutes: getTranslation('View.TableList.IncorrectTTLMinutes'),
      EmptyTTLValue: getTranslation('View.TableList.EmptyTTLValue'),
      IncorrectNumberFormat: getTranslation('View.TableList.IncorrectNumberFormat'),
      IncorrectDateFormat: getTranslation('View.TableList.IncorrectDateFormat'),
      IncorrectRegexFormat: getTranslation('View.TableList.IncorrectRegexFormat'),
      NullValueForNonNullableColumn: getTranslation('View.TableList.NullValueForNonNullableColumn'),
      DuplicatedColumnName: getTranslation('View.TableList.DuplicatedColumnName'),
      DuplicatedDefaultsPrimaryKey: getTranslation('View.TableList.DuplicatedDefaultsPrimaryKey'),
      NoPrimaryKeyColumns: getTranslation('View.TableList.NoPrimaryKeyColumns')
    };

    const webviewRootUri = this._view.webview
      .asWebviewUri(this._config.getExtensionUri())
      .toString();

    this._view.webview.html = await webviewHtmlProvider.getWebviewHtml(
      'table-list-editor',
      webviewRootUri,
      translations
    );
  }

  private async receiveMessageFromWebView(message: TableListMessage): Promise<boolean> {
    if (!this.session && message.command.startsWith('EditorSync.')) {
      // The form queues documentIsReady until it receives a binding. A new
      // table has no disk revision yet. Its first write is create-only.
      if (message.command === 'EditorSync.ready' && this._parentItem && !this._table) {
        const { document } = message as TableListMessage & { document?: string };
        if (typeof document !== 'string' || !document) return false;
        this.draftDocument = document;
        await this.postMessage({ command: 'EditorSync.bound', document, revision: -1 });
      }
      return true;
    }
    if (await this.session?.handleMessage(message)) return true;
    if (await handleSourceFileMessage(message, this._table ? { table: this._table.getFilePath() } : {})) return true;
    try {
      if (message.command === 'TableListEditor.checkRegex') {
        const payload = message.payload as unknown as { requestId: string; patterns: string[]; sample: string };
        if (!payload || typeof payload.requestId !== 'string') throw new Error(this._config.getMessage('View.TableList.RegexInvalidRequest'));
        if (this.regexCheckRunning) {
          await this.postMessage({ command: 'TableListEditor.regexResult', payload: { requestId: payload.requestId, error: this._config.getMessage('View.TableList.RegexBusy') } });
          return false;
        }
        this.regexCheckRunning = true;
        try {
          const results = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
            title: this._config.getMessage('View.TableList.RegexChecking'), cancellable: true },
            (_, token) => checkXpRegex(this._config, payload.patterns, payload.sample, token));
          await this.postMessage({ command: 'TableListEditor.regexResult', payload: { requestId: payload.requestId, results } });
        } catch (error) {
          await this.postMessage({ command: 'TableListEditor.regexResult', payload: { requestId: payload.requestId,
            error: error instanceof vscode.CancellationError ? this._config.getMessage('View.TableList.RegexCancelled') : error.message } });
        } finally { this.regexCheckRunning = false; }
        return true;
      }
      await this.executeCommand(message);
      return true;
    } catch (error) {
      ExceptionHelper.show(error);
      return false;
    }
  }

  private async executeCommand(message: TableListMessage) {
    switch (message.command) {
      case DocumentIsReadyCommand.commandName: {
        const command = new DocumentIsReadyCommand();
        command.processMessage(message);
        return this.session ? this.session.read(() => command.execute(this)) : command.execute(this);
      }
      case SaveTableListCommand.commandName: {
        const command = new SaveTableListCommand();
        command.processMessage(message);
        const previous = this._table?.getDirectoryPath();
        let saved: boolean;
        if (this.session) {
          saved = await this.session.write(message, () => command.execute(this));
        } else {
          const wire = message as TableListMessage & { editorDocument?: string; editorRevision?: number };
          if (this.creatingTable || previous || !this._parentItem || !this.draftDocument ||
              wire.editorDocument !== this.draftDocument || wire.editorRevision !== -1) return false;
          this.creatingTable = true;
          try {
            saved = await command.execute(this);
          } finally {
            this.creatingTable = false;
          }
        }
        if (saved) {
          this.onTableSaved?.(this._table);
          if (this._table?.getDirectoryPath() !== previous) {
            await this.bindSession();
            if (!previous) await this.postMessage({ command: 'EditorSync.saved',
              document: (message as any).editorDocument, version: (message as any).editorVersion });
            await this.postMessage({ command: 'EditorSync.requestState' });
          }
        }
        return saved;
      }
      default: {
        DialogHelper.showInfo(
          'Поддерживается только тип справочник. Отлеживать задачи по расширению поддержки можно [тут](https://github.com/Security-Experts-Community/vscode-xp/issues/)'
        );
      }
    }
  }

  public postMessage(message: unknown): Thenable<boolean> {
    return this._view?.webview.postMessage(message) ?? Promise.resolve(false);
  }

  private async bindSession(): Promise<void> {
    this.session?.dispose();
    if (!this._table) return;
    this.draftDocument = undefined;
    this.session = await EditorDocumentSession.create(this._table.getDirectoryPath(), async () => {
      await reloadRuleEditorModel(this._table);
      await new DocumentIsReadyCommand().execute(this);
    }, message => this.postMessage(message as TableListMessage));
  }

  public setTable(table: Table): void { this._table = table; this._parentItem = undefined; }

  public getTable(): Table {
    return this._table;
  }

  public getParentItem(): ContentFolder {
    return this._parentItem;
  }

  private _table: Table;
  private _parentItem: ContentFolder;
  private _view?: vscode.WebviewPanel;

  public static DEFAULT_TYPICAL_SIZE = 80000;
  public static DEFAULT_MAX_SIZE = 100000;
  public static DEFAULT_TTL_PER_SEC = 86400; // Сутки в секундах
}
