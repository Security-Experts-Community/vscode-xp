import { ContentFileAdmission } from '../../helpers/contentFileAdmission';
import * as path from 'path';
import * as vscode from 'vscode';

import { DialogHelper } from '../../helpers/dialogHelper';
import { RuleBaseItem } from '../../models/content/ruleBaseItem';
import { MustacheFormatter } from '../mustacheFormatter';
import { MetaInfoEditorDocument } from './metaInfoEditorDocument';
import { metadataReferenceUrl } from './metadataReferenceUrl';
import { Configuration } from '../../models/configuration';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { BaseWebViewController } from '../baseWebViewController';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import webviewHtmlProvider from '../webviewHtmlProvider';
import { YamlHelper } from '../../helpers/yamlHelper';
import { MetaInfo } from '../../models/metaInfo/metaInfo';
import { ContentTreeProvider } from '../contentTree/contentTreeProvider';
import { EditorDocumentSession } from '../editorDocumentSession';
import { reloadRuleEditorModel } from '../reloadRuleEditorModel';
import {withContentActionTarget} from '../contentTree/contentActions';
import { handleSourceFileMessage, ruleSourceFiles, sourceFileButtons, sourceFileHint } from '../../helpers/ruleCodeToggle';
import { inventoryContentRelationItems, type ContentRelationKind } from '../../models/contentRelations';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';
import { MetadataEditorInputError, type MetadataValidationIssue, metadataValidationMessages } from './metadataEditorValidation';

interface AssociativeArray {
  [key: string]: MetainfoViewProvider;
}

export class MetainfoViewProvider extends BaseWebViewController {
  private session?: EditorDocumentSession;
  private dependencySearch = 0;
  private static key(rule: RuleBaseItem): string {
    const file = path.resolve(rule.getFilePath());
    return process.platform === 'win32' ? file.toLowerCase() : file;
  }
  protected onDispose(e: void): void {
    this.session?.dispose();
    const key = MetainfoViewProvider.key(this.rule);
    if (MetainfoViewProvider.Providers[key] === this) delete MetainfoViewProvider.Providers[key];
  }

  protected getTitle(): string {
    return this.config.getMessage('View.Metainfo', this.rule.getName());
  }

  protected async receiveMessageFromWebView(message: any): Promise<void> {
    if (await this.session?.handleMessage(message)) return;
    if (this.rule && await handleSourceFileMessage(message, ruleSourceFiles(this.rule))) return;
    switch (message.command) {
      case 'documentIsReady':
        await this.session.read(() => this.publishEditorState());
        break;

      case 'MetaInfoEditor.saveMetaInfo': {
        let saved = false;
        let validationIssue: MetadataValidationIssue | undefined;
        try {
          // Обновление метаданных.
          const admission = new ContentFileAdmission();
          let savedMetadata: string;
          await this.session.write(message, async () => {
            savedMetadata = await MetaInfoEditorDocument.save(this.rule.getDirectoryPath(), message.payload, this.rule.getObjectType(), undefined, undefined, admission, true);
            await reloadRuleEditorModel(this.rule);
          }, true, false, async () => await FileSystemHelper.readContentFile(
            path.join(this.rule.getDirectoryPath(), MetaInfo.METAINFO_FILENAME)) === savedMetadata, undefined, admission);
          saved = true;
        } catch (error) {
          if (error instanceof MetadataEditorInputError) {
            validationIssue = error.issue;
            return;
          }
          return ExceptionHelper.show(
            error,
            this.config.getMessage('View.Metainfo.Message.DefaultErrorMetaInfoSave')
          );
        } finally {
          await this.postMessage({ command: 'MetaInfoEditor.saveFinished', payload: { saved, validationIssue } });
        }

        DialogHelper.showInfo(this.config.getMessage('View.Metainfo.Message.MetadataIsSaved'));

        break;
      }

      case 'MetaInfoEditor.pickDependency':
        await this.pickDependency(message.payload);
        break;

      case 'MetaInfoEditor.copyReference': {
        const value = message.payload?.value;
        if (typeof value !== 'string' || !value.trim()) break;
        try {
          await vscode.env.clipboard.writeText(value);
        } catch {
          void DialogHelper.showError(this.config.getMessage('View.Metainfo.CopyReferenceFailed'));
        }
        break;
      }

      case 'MetaInfoEditor.openReference': {
        const url = metadataReferenceUrl(message.payload?.value);
        if (!url) break;
        try {
          // The string form keeps escape sequences that Uri.parse would decode.
          await vscode.commands.executeCommand('vscode.open', url);
        } catch {
          void DialogHelper.showError(this.config.getMessage('View.Metainfo.OpenReferenceFailed'));
        }
        break;
      }

      case 'MetaInfoEditor.openFileByObjectId':
        const { objectId, name } = message.payload;
        if (typeof objectId !== 'string' || typeof name !== 'string') break;
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            cancellable: true
          },
          async (progress, token) => {
            progress.report({
              message: `${this.config.getMessage('View.Metainfo.SearchingForTheFile')}..`
            });
            try {
              if (token.isCancellationRequested) return;
              const metaInfoFiles = await vscode.workspace.findFiles(
                `**/${MetaInfo.METAINFO_FILENAME}`, '**/.git/**', undefined, token
              );
              const decoder = new TextDecoder('utf-8');
              for (const fileUri of metaInfoFiles) {
                if (token.isCancellationRequested) return;
                const fileContent = await vscode.workspace.fs.readFile(fileUri);
                if (token.isCancellationRequested) return;
                const text = decoder.decode(fileContent);
                if (!text.includes(objectId)) continue;
                const metaInfo = YamlHelper.parse(text);
                if (metaInfo?.ObjectId !== objectId || ![metaInfo.Name, metaInfo.ContentAutoName].includes(name)) continue;
                const ruleDirectoryPath = FileSystemHelper.ruleFilePathToDirectory(fileUri.fsPath);
                const rule = await ContentTreeProvider.createContentElement(ruleDirectoryPath);
                if (token.isCancellationRequested) return;
                if (rule instanceof RuleBaseItem && rule.command) await vscode.commands.executeCommand(rule.command.command, rule);
                else await vscode.window.showTextDocument(fileUri, { preview: true });
                return;
              }
            } catch (error) {
              if (token.isCancellationRequested) return;
              ExceptionHelper.show(
                error,
                this.config.getMessage('View.Metainfo.FailedToOpenTheFile')
              );
              return;
            }
            if (token.isCancellationRequested) return;
            DialogHelper.showError(
              this.config.getMessage('View.Metainfo.NoFileWithSuchObjectIdFound', objectId)
            );
          }
        );
        break;
    }
  }

  private async pickDependency(payload: { category?: unknown; query?: unknown; previousId?: unknown }): Promise<void> {
    const { category, query, previousId } = payload ?? {};
    if (typeof category !== 'string' || typeof query !== 'string' || query.length > 200 || typeof previousId !== 'string') return;
    const root = this.config.getKbFullPath();
    if (!root || !this.webView) return;
    const state = MetaInfoEditorDocument.state(this.rule.getMetaInfo().toObject().AsInFile, this.rule.getObjectType());
    const option = state.profile.manualCategories.find(value => value.category === category);
    if (!option) return;
    const kinds: Record<string, ContentRelationKind> = {
      NormalizationRules: 'normalization', CorrelationRules: 'correlation', EnrichmentRules: 'enrichment',
      RulesFilters: 'macro', TabularLists: 'table'
    };
    const identity = ++this.dependencySearch;
    const revision = this.config.getContentRevision();
    const current = () => this.webView && identity === this.dependencySearch && revision === this.config.getContentRevision();
    try {
      const search = query.trim().length >= 2 ? query : await vscode.window.showInputBox({
        title: this.config.getMessage('View.Metainfo.FindDependency'), value: query,
        prompt: this.config.getMessage('View.Metainfo.FindDependencyPrompt'),
        validateInput: value => value.trim().length < 2 || value.length > 200
          ? this.config.getMessage('View.Metainfo.FindDependencyLength') : undefined
      });
      if (!search || !current()) return;
      const term = search.trim().toLowerCase();
      const matches = (file: string) => {
        const leaf = path.basename(path.dirname(file)).toLowerCase();
        return leaf.includes(term) || term.endsWith('_' + leaf);
      };
      const options = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: this.config.getMessage('View.Metainfo.FindDependency'), cancellable: true }, async (_progress, token) => {
        const files = category === 'EventSources'
          ? await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/metainfo.yaml'), '**/{.git,node_modules}/**', undefined, token)
          : (await inventoryContentRelationItems(root, token)).items.filter(item => item.kind === kinds[category])
            .map(item => vscode.Uri.file(path.join(item.directory, MetaInfo.METAINFO_FILENAME)));
        const candidates = [...new Map(files.filter(file => matches(file.fsPath)).map(file => [file.fsPath, file])).values()].slice(0, 60);
        const rows: { label: string; description: string; detail: string }[] = [];
        await runWithConcurrency(candidates, 8, async file => {
          if (token.isCancellationRequested || !current()) return;
          try {
            const metadata = YamlHelper.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(file)));
            const id = metadata?.ObjectId, name = metadata?.ContentAutoName ?? metadata?.Name;
            if (typeof id !== 'string' || !id.startsWith(option.prefix) || !/^\d+$/.test(id.slice(option.prefix.length)) ||
                typeof name !== 'string' || !name || id === state.metaInfo.ObjectId) return;
            rows.push({ label: name, description: id, detail: path.relative(root, path.dirname(file.fsPath)) });
          } catch { /* An unreadable candidate cannot identify a dependency. */ }
        });
        return token.isCancellationRequested ? undefined : rows.sort((a, b) => a.label.localeCompare(b.label) || a.detail.localeCompare(b.detail));
      });
      if (!options || !current()) return;
      if (!options.length) { DialogHelper.showInfo(this.config.getMessage('NothingFound')); return; }
      const picked = await vscode.window.showQuickPick(options, { matchOnDescription: true, matchOnDetail: true,
        placeHolder: this.config.getMessage('View.Metainfo.FindDependency') });
      if (picked && current()) await this.postMessage({ command: 'MetaInfoEditor.dependencyPicked',
        payload: { query, previousId, dependency: { category, objectId: picked.description, name: picked.label } } });
    } catch (error) {
      if (current()) ExceptionHelper.show(error, this.config.getMessage('View.Metainfo.FailedToOpenTheFile'));
    }
  }

  public async renderHtml(): Promise<string> {
    const translations = {
      EditorTitle: this.getTitle(),
      SourceFilesJson: JSON.stringify(this.rule ? sourceFileButtons(ruleSourceFiles(this.rule), ['metainfo', 'rule']) : []),
      SourceFilesLabel: vscode.env.language.startsWith('ru') ? 'Исходные файлы' : 'Source files',
      SourceFileHint: sourceFileHint(),
      GeneralTab: this.config.getMessage('View.Metainfo.GeneralTab'),
      SourcesAndTacticsTab: this.config.getMessage('View.Metainfo.SourcesAndTacticsTab'),
      DependenciesTab: this.config.getMessage('View.Metainfo.DependenciesTab'),
      NothingFound: this.config.getMessage('NothingFound'),
      Selected: this.config.getMessage('Selected'),
      Add: this.config.getMessage('Add'),
      Delete: this.config.getMessage('Delete'),
      Save: this.config.getMessage('Save'),
      Unsaved: this.config.getMessage('View.EditorSync.Unsaved'),
      SelectChooseValue: this.config.getMessage('View.Select.ChooseValue'),
      SelectNothingFound: this.config.getMessage('View.Select.NothingFound'),
      SelectSearchChoices: this.config.getMessage('View.Select.SearchChoices'),
      SaveValidationHint: this.config.getMessage('View.Metainfo.SaveValidationHint'),
      OpenReference: this.config.getMessage('View.Metainfo.OpenReference'),
      CopyReference: this.config.getMessage('View.Metainfo.CopyReference'),
      OpenReferenceInBrowser: this.config.getMessage('View.Metainfo.OpenReferenceInBrowser'),
      ReferenceUrlRequired: this.config.getMessage('View.Metainfo.ReferenceUrlRequired'),
      DeleteEntry: this.config.getMessage('View.Metainfo.DeleteEntry'),
      DeleteDataSource: this.config.getMessage('View.Metainfo.DeleteDataSource'),
      DeleteTactic: this.config.getMessage('View.Metainfo.DeleteTactic'),
      KnowledgeHolders: this.config.getMessage('View.Metainfo.KnowledgeHolders'),
      AuthorFromSettings: this.config.getMessage('View.Metainfo.AuthorFromSettings'),
      Created: this.config.getMessage('View.Metainfo.Created'),
      Updated: this.config.getMessage('View.Metainfo.Updated'),
      Id: this.config.getMessage('View.Metainfo.Id'),
      Usecases: this.config.getMessage('View.Metainfo.Usecases'),
      Falsepositives: this.config.getMessage('View.Metainfo.Falsepositives'),
      Improvements: this.config.getMessage('View.Metainfo.Improvements'),
      References: this.config.getMessage('View.Metainfo.References'),
      ContentLabels: this.config.getMessage('View.Metainfo.ContentLabels'),
      Tags: this.config.getMessage('View.Metainfo.Tags'),
      InlineLocalization: this.config.getMessage('View.Metainfo.InlineLocalization'),
      FilterName: this.config.getMessage('View.Metainfo.FilterName'),
      FilterDescription: this.config.getMessage('View.Metainfo.FilterDescription'),
      UseAsEventName: this.config.getMessage('View.Metainfo.UseAsEventName'),
      Arguments: this.config.getMessage('View.Metainfo.Arguments'),
      ReadOnly: this.config.getMessage('View.Metainfo.ReadOnly'),
      LocalizationCriteria: this.config.getMessage('View.Metainfo.LocalizationCriteria'),
      EventCategories: this.config.getMessage('View.Metainfo.EventCategories'),
      Criteria: this.config.getMessage('View.Metainfo.Criteria'),
      LocalizationId: this.config.getMessage('View.Metainfo.LocalizationId'),
      RawEvents: this.config.getMessage('View.Metainfo.RawEvents'),
      DateFormat: this.config.getMessage('View.Metainfo.DateFormat'),
      AutomaticDependencies: this.config.getMessage('View.Metainfo.AutomaticDependencies'),
      ManualDependencies: this.config.getMessage('View.Metainfo.ManualDependencies'),
      DependencyCategory: this.config.getMessage('View.Metainfo.DependencyCategory'),
      DependencyName: this.config.getMessage('View.Metainfo.DependencyName'),
      FindDependency: this.config.getMessage('View.Metainfo.FindDependency'),
      ...Object.fromEntries(Object.keys(metadataValidationMessages).map(key => [key, this.config.getMessage('View.Metainfo.' + key)])),
      DataSources: this.config.getMessage('View.Metainfo.DataSources'),
      MITRE: this.config.getMessage('View.Metainfo.MITRE'),
      MitreAttackLoading: this.config.getMessage('View.Metainfo.MitreAttackLoading'),
      MitreAttackLoadError: this.config.getMessage('View.Metainfo.MitreAttackLoadError'),
      MitreAttackInvalidData: this.config.getMessage('View.Metainfo.MitreAttackInvalidData'),
      MitreAttackPreserved: this.config.getMessage('View.Metainfo.MitreAttackPreserved'),
      MitreAttackRetry: this.config.getMessage('View.Metainfo.MitreAttackRetry'),
      MitreAttackTechniqueUnavailable: this.config.getMessage('View.Metainfo.MitreAttackTechniqueUnavailable'),
      AddEvent: this.config.getMessage('View.Metainfo.AddEvent'),
      AddTechnique: this.config.getMessage('View.Metainfo.AddTechnique'),
      EmptyValue: this.config.getMessage('View.Metainfo.EmptyValue'),
      EmptyEventValue: this.config.getMessage('View.Metainfo.EmptyEventValue'),
      DuplicatedEventValue: this.config.getMessage('View.Metainfo.DuplicatedEventValue'),
      NoDependencies: this.config.getMessage('View.Metainfo.NoDependencies'),
      GoToFile: this.config.getMessage('View.Metainfo.GoToFile')
    };

    const webviewRootUri = this.webView.webview
      .asWebviewUri(this.config.getExtensionUri())
      .toString();

    return await webviewHtmlProvider.getWebviewHtml(
      'meta-info-editor',
      webviewRootUri,
      translations
    );
  }

  protected async preRender(): Promise<boolean> {
    await reloadRuleEditorModel(this.rule);
    this.session = await EditorDocumentSession.create(this.rule.getDirectoryPath(), async () => {
      await reloadRuleEditorModel(this.rule);
      await this.publishEditorState();
    }, message => this.postMessage(message));
    return true;
  }

  private async publishEditorState(): Promise<boolean> {
    const metaInfo = this.rule.getMetaInfo().toObject();
    const author = this.config.getWorkspaceConfiguration().get<string>('author')?.trim() ?? '';
    const state = MetaInfoEditorDocument.state(metaInfo.AsInFile, this.rule.getObjectType());
    return await this.postMessage({
      command: 'MetaInfoEditor.setState',
      payload: { ...state, author }
    });
  }

  public static readonly viewId = 'MetaInfoView';
  public static showMetaInfoEditorCommand = 'MetaInfoView.showMetaInfoEditor';

  constructor(
    private readonly rule: RuleBaseItem,
    private readonly config: Configuration,
    private readonly formatter: MustacheFormatter
  ) {
    super({
      config: config,
      viewId: MetainfoViewProvider.viewId,
      sourceFile: () => rule.getFilePath(),
      webViewOptions: {
        enableScripts: true,
        enableFindWidget: true,
        retainContextWhenHidden: true
      }
    });
  }

  public static async init(config: Configuration): Promise<void> {
    const metaInfoTemplateFilePath = path.join(
      config.getExtensionPath(),
      'client',
      'templates',
      'MetaInfo.html'
    );
    const metainfoTemplateContent =
      await FileSystemHelper.readContentFile(metaInfoTemplateFilePath);

    config.getContext().subscriptions.push(
      vscode.commands.registerCommand(
        MetainfoViewProvider.showMetaInfoEditorCommand,
        withContentActionTarget(MetainfoViewProvider.showMetaInfoEditorCommand,async (rule: RuleBaseItem) => {
          const ruleName = MetainfoViewProvider.key(rule);
          if (MetainfoViewProvider.Providers[ruleName]) {
            MetainfoViewProvider.Providers[ruleName].reveal();
            return;
          }

          const provider = new MetainfoViewProvider(
            rule,
            config,
            new MustacheFormatter(metainfoTemplateContent)
          );
          MetainfoViewProvider.Providers[ruleName] = provider;

          await provider.show();
        })
      )
    );
  }

  public static Providers: AssociativeArray[] = [];
}
