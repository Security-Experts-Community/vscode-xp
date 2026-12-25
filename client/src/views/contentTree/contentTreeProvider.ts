import { reportedStatus } from '../../models/tests/aggregateHash';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { DialogHelper } from '../../helpers/dialogHelper';
import { Correlation } from '../../models/content/correlation';
import { ContentFolder, ContentFolderType } from '../../models/content/contentFolder';
import { Localization } from '../../models/content/localization';
import { Enrichment } from '../../models/content/enrichment';
import { Table } from '../../models/content/table';
import { Normalization } from '../../models/content/normalization';
import { Aggregation } from '../../models/content/aggregation';
import { Macros } from '../../models/content/macros';
import { ContentItemStatus, RuleBaseItem } from '../../models/content/ruleBaseItem';
import { TestResultsStore, TestResultRecord } from '../../models/tests/testResultsStore';
import { ContentTreeGitDecorations } from './contentTreeGitDecorations';
import { VsCodeApiHelper } from '../../helpers/vsCodeApiHelper';
import { Configuration } from '../../models/configuration';
import { OpenKnowledgebaseCommand } from './commands/openKnowledgebaseCommand';
// import { UnitTestsListViewProvider } from '../unitTestEditor/unitTestsListViewProvider';
import { CreateRuleViewProvider } from '../createRule/createRuleViewProvider';
import { CreateSubFolderCommand } from './commands/createSubFolderCommand';
import { RenameTreeItemCommand } from './commands/renameTreeItemCommand';
import { DeleteContentItemCommand } from './commands/deleteContentItemCommand';
import { CreatePackageCommand } from './commands/createPackageCommand';
import { SiemJOutputParser } from '../../models/siemj/siemJOutputParser';
import { BuildAllGraphsAndTableListsCommand } from './commands/buildAllGraphsAndTableListsCommand';
import { UnpackKbCommand } from './commands/unpackKbCommand';
import { ContentType } from '../../contentType/contentType';
import { SetContentTypeCommand } from '../../contentType/setContentTypeCommand';
import { InitKBRootCommand } from './commands/initKnowledgebaseRootCommand';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { ContentTreeBaseItem } from '../../models/content/contentTreeBaseItem';
import { ContentCheckingCommand } from './commands/contentCheckingCommand';
import { BuildLocalizationsCommand } from './commands/buildLocalizationsCommand';
import { BuildWldCommand } from './commands/buildWldCommand';
import { BuildNormalizationsCommand } from './commands/buildNormalizationsCommand';
import { NormalizeEventsFromFilesCommand } from './commands/normalizeEventsFromFilesCommand';
import { DuplicateTreeItemCommand } from './commands/duplicateTreeItemCommand';
import { CreateMacroCommand } from './commands/createMacrosCommand';
import { PackKbCommand } from './commands/packKbCommand';
import { OpenTableCommand } from './commands/openTableCommand';
import { CommandHelper } from '../../helpers/commandHelper';
import { SortHelper } from '../../helpers/sortHelper';
import { Log } from '../../extension';
import { GetSIEMJVersion } from '../../models/siemj/siemjManager';
import { ContentExplorerUi, decorateExplorerSearchResult, ExplorerBackend, ExplorerEntry, ExplorerFilter, explorerTypes } from './contentExplorerUi';
import { ContentSearchTree, contentPathKey, isInsideContentRoot } from './contentSearchTree';
import { ContentTreeSelection } from './contentTreeSelection';
import { ContentEditorSelection } from '../contentEditorSelection';
import { createExplorerBackend, filterExplorerEntries, filterExplorerFolders } from './contentExplorerBackend';
import { inspectContentLoad, validateContentRepairPlan, ContentLoadReport } from '../../models/content/contentLoadDiagnostics';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';
import { revealContentItem } from './commands/revealContentItem';
import { createContentRelationsIndex } from '../../models/contentRelations';
import { showContentActions, bindContentActionSelection, withContentActionTarget } from './contentActions';
import { ContentTreeDragAndDropController } from './contentTreeDragAndDropController';
import { initializeContentTreeExplorerCommands } from './contentTreeExplorerCommands';
import { createOutputPathFilter } from '../../helpers/outputPathFilter';
import { isPossibleContentDirectoryDeletion } from './contentDirectoryDeletion';
import { NativeFolderMetadata } from './nativeFolderMetadata';

class UnloadedContentItem extends ContentTreeBaseItem {
  constructor(directory: string, fileName?: string) {
    super(path.basename(directory), path.dirname(directory));
    this.setFileName(fileName);
    this.contextValue = 'contentLoadError';
    this.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'));
    this.command = {command:'xp.contentTree.loadIssues', title:'Diagnostics', arguments:[this]};
    if (!fileName) this.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
  }
  getObjectType(): string { return 'Unloaded'; }
  isFolder(): boolean { return !this.getFileName(); }
}

interface SearchSnapshot {
  tree: ContentSearchTree;
  items: Map<string, Promise<ContentTreeBaseItem>>;
  completed: boolean;
  firstFolder?: string;
}
interface NativeFolderListing { entries: fs.Dirent[]; folder: (type: ContentFolderType) => Promise<ContentFolder>; }

export class ContentTreeProvider implements vscode.TreeDataProvider<ContentTreeBaseItem> {
  static async init(config: Configuration, knowledgebaseDirectoryPath: string): Promise<void> {
    const context = config.getContext();

    const contentTreeProvider = new ContentTreeProvider(knowledgebaseDirectoryPath, config);

    const contentTree = vscode.window.createTreeView(ContentTreeProvider.KnowledgebaseTreeId, {
      treeDataProvider: contentTreeProvider,
      showCollapseAll: true,
      canSelectMany: true,
      dragAndDropController: new ContentTreeDragAndDropController(config, () => contentTreeProvider.refresh())
    });
    context.subscriptions.push(contentTree);
    if (knowledgebaseDirectoryPath) ContentTreeGitDecorations.register(context, knowledgebaseDirectoryPath);
    initializeContentTreeExplorerCommands(config, contentTree, () => contentTreeProvider.refresh());
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('xp-content-repair', {
      provideTextDocumentContent: uri => contentTreeProvider.repairPreviews.get(uri.toString()) ?? ''
    }));

    const backend = createExplorerBackend(knowledgebaseDirectoryPath, config);
    const explorer = new ContentExplorerUi(knowledgebaseDirectoryPath, backend, filter => {
      contentTreeProvider.filter = filter;
      contentTreeProvider.refresh(undefined,true);
    }, context.workspaceState);
    contentTreeProvider.filter = explorer.getFilter();
    contentTreeProvider.backend = backend;
    contentTreeProvider.explorer = explorer;
    contentTreeProvider.selection = new ContentTreeSelection(
      file => contentTreeProvider.itemForFile(file),
      (item, select) => contentTree.reveal(item, {focus: false, expand: false, select}),
      error => Log.warn(`Object Tree selection: ${String(error instanceof Error ? error.message : error)}`),
      () => contentTreeProvider.firstSearchItem(),
      () => contentTreeProvider.refresh(),
      item => {
        const selected = () => contentTree.selection.some(current =>
          contentPathKey(current.getDirectoryPath()) === contentPathKey(item.getDirectoryPath()));
        if(selected())return true;
        // Selection arrives through a separate VS Code RPC. Only a missing
        // selection needs this bounded settlement; ordinary navigation is free.
        return new Promise<boolean>(resolve=>{
          let listener:vscode.Disposable, timer:ReturnType<typeof setTimeout>,done=false;
          const finish=()=>{if(done)return;done=true;clearTimeout(timer);listener?.dispose();resolve(selected());};
          listener=contentTree.onDidChangeSelection(()=>{if(selected())finish();});
          timer=setTimeout(finish,50);
          if(selected())finish();
        });
      }
    );
    const selectFile = (file?: string) => {
      contentTreeProvider.setActiveFile(file);
      return contentTreeProvider.selection.request(file);
    };
    context.subscriptions.push(ContentEditorSelection.onDidActivate(file => { void selectFile(file); }));
    context.subscriptions.push(explorer, vscode.window.registerWebviewViewProvider('xp.contentSearch', explorer));
    context.subscriptions.push(vscode.commands.registerCommand('xp.contentTree.search', () => explorer.focusSearch()));
    context.subscriptions.push(bindContentActionSelection(()=>contentTree.selection));
    context.subscriptions.push(
      vscode.commands.registerCommand('xp.contentTree.revealFile', withContentActionTarget('xp.contentTree.revealFile', revealContentItem)),
      vscode.commands.registerCommand('xp.contentTree.revealInOSCommand', (item?: ContentTreeBaseItem) => {
        const target = item ?? contentTree.selection[0];
        if (target) return vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target.getDirectoryPath()));
      })
    );
    context.subscriptions.push(vscode.commands.registerCommand('xp.contentTree.actions',withContentActionTarget('xp.contentTree.actions',(item?:ContentTreeBaseItem)=>
      showContentActions(item ?? (contentTree.selection.length===1?contentTree.selection[0]:undefined)))));
    context.subscriptions.push(vscode.commands.registerCommand('xp.contentTree.relations', withContentActionTarget('xp.contentTree.relations',async (item: ContentTreeBaseItem) => {
      if (!item?.getFilePath()) return;
      // Opening a menu must not wait for a repository-wide source scan.
      const openDocument = vscode.workspace.textDocuments.find(document=>document.uri.scheme==='file' &&
        path.resolve(document.uri.fsPath).toLowerCase()===path.resolve(item.getFilePath()).toLowerCase());
      const code = openDocument?.isDirty ? openDocument.getText() : await fs.promises.readFile(item.getFilePath(),'utf8');
      const entries = createContentRelationsIndex(knowledgebaseDirectoryPath,[{path:item.getFilePath(),code}]).items;
      if(entries.length===1) explorer.openRelations(entries[0]);
      else if(entries.length>1) {
        const choice=await vscode.window.showQuickPick(entries.map(entry=>({label:entry.id,entry})),{
          placeHolder:vscode.env.language.startsWith('ru')?'Выберите объявление':'Choose a declaration'
        });
        if(choice)explorer.openRelations(choice.entry);
      }
    })));
    context.subscriptions.push(vscode.commands.registerCommand('xp.contentTree.loadIssues', withContentActionTarget('xp.contentTree.loadIssues',(item: ContentTreeBaseItem) => contentTreeProvider.showLoadIssues(item))));
    context.subscriptions.push({dispose:()=>{contentTreeProvider.selection.dispose();contentTreeProvider.searchCancellation?.cancel();contentTreeProvider.searchCancellation?.dispose();}});

    contentTreeProvider.watchKnowledgebase(context);
    // Generated output (branch snapshots, SDK stages) may live inside the KB folder; it is not content.
    const inOutput = contentTreeProvider.inOutput;
    const testInputsWatcher=vscode.workspace.createFileSystemWatcher('**/tests/*.{js,json,txt,tc,sc}');
    context.subscriptions.push(testInputsWatcher);
    for(const event of [testInputsWatcher.onDidCreate,testInputsWatcher.onDidChange,testInputsWatcher.onDidDelete])
      context.subscriptions.push(event(uri=>{
        if(inOutput(uri.fsPath))return;
        contentTreeProvider.invalidateNativeReads(uri.fsPath);
        contentTreeProvider.invalidateRuleStatus(uri.fsPath);
      }));

    const store=TestResultsStore.get(config);
    context.subscriptions.push(store.onDidChange(()=>contentTreeProvider.updateResultStatuses(store.list())));
    contentTreeProvider.updateResultStatuses(store.list());
    // SDK diagnostics of a deleted/renamed file or folder (including a branch switch) stayed in Problems
    // until the next build. Clear them once the path is still gone after an atomic save settles.
    const deletionWatcher=vscode.workspace.createFileSystemWatcher('**',true,true,false);
    const deleted=new Set<string>(); let sweep:NodeJS.Timeout|undefined;
    context.subscriptions.push(deletionWatcher,deletionWatcher.onDidDelete(uri=>{
      if(inOutput(uri.fsPath))return;
      // Code may send only the removed directory, without per-file events.
      // Keep tests, output, workspace settings and Git internals out of the source inventory.
      if (knowledgebaseDirectoryPath && isPossibleContentDirectoryDeletion(path.relative(knowledgebaseDirectoryPath, uri.fsPath))) {
        contentTreeProvider.onKnowledgebaseChanged(uri, true);
      }
      // A branch switch deletes many files at once: sweep the collection once per burst.
      deleted.add(path.resolve(uri.fsPath).toLowerCase());
      if(sweep)clearTimeout(sweep);
      sweep=setTimeout(()=>{
        sweep=undefined;
        const gone=[...deleted].filter(file=>!fs.existsSync(file)); deleted.clear();
        if(!gone.length)return;
        const collection=config.getDiagnosticCollection(), stale:vscode.Uri[]=[];
        collection.forEach(target=>{const file=path.resolve(target.fsPath).toLowerCase();
          if(gone.some(root=>file===root||file.startsWith(root+path.sep))&&!fs.existsSync(target.fsPath))stale.push(target);});
        for(const target of stale)collection.delete(target);
      },1500);
    }),{dispose:()=>{if(sweep)clearTimeout(sweep);}});
    if (knowledgebaseDirectoryPath) {
      const gitListeners = new Map<unknown, vscode.Disposable>();
      const subscriptions: vscode.Disposable[] = [];
      let disposed = false;
      context.subscriptions.push(new vscode.Disposable(() => {
        disposed = true;
        for (const listener of [...subscriptions, ...gitListeners.values()]) listener.dispose();
      }));
      // Git-state tracking is useful after startup, but cannot delay command registration.
      void VsCodeApiHelper.getGitExtension().then(gitApi => {
        if (!gitApi || disposed) return;
        const watchGit = () => {
          const repo = gitApi.getRepository(vscode.Uri.file(knowledgebaseDirectoryPath));
          if (!repo || gitListeners.has(repo)) return;
          let head = repo.state.HEAD?.commit;
          gitListeners.set(repo, repo.state.onDidChange(() => {
            const current = repo.state.HEAD?.commit;
            if (head === current) return;
            head = current;
            config.invalidateContent();
            contentTreeProvider.invalidateNativeReads();
            contentTreeProvider.scheduleContentRefresh(knowledgebaseDirectoryPath, true);
          }));
        };
        watchGit();
        subscriptions.push(gitApi.onDidOpenRepository(watchGit), gitApi.onDidCloseRepository(repo => {
          gitListeners.get(repo)?.dispose();
          gitListeners.delete(repo);
        }));
      }).catch(error => Log.warn('Failed to watch Git changes in the object tree.', error));
    }

    // Ручное или автоматическое обновление дерева контента
    vscode.commands.registerCommand(ContentTreeProvider.refreshTreeCommand, async () => {
      if (knowledgebaseDirectoryPath) {
        contentTreeProvider.invalidate([knowledgebaseDirectoryPath]);
        contentTreeProvider._onDidChangeTreeData.fire(undefined);
      } else {
        contentTreeProvider.refresh();
      }
    });

    vscode.commands.registerCommand(
      ContentTreeProvider.refreshItemCommand,
      async (item: ContentTreeBaseItem) => {
        contentTreeProvider.refresh(item);
      }
    );

    context.subscriptions.push(
      vscode.commands.registerCommand(
        ContentTreeProvider.verifyFolderCommand,
        withContentActionTarget(ContentTreeProvider.verifyFolderCommand,async (item: ContentTreeBaseItem) => {
          const command = new ContentCheckingCommand(config, item);
          await CommandHelper.singleExecutionCommand(command);
          if (command.publishedTestPaths) {
            await vscode.commands.executeCommand('xp.tests.results', item,
              { folderRun: true, testPaths: command.publishedTestPaths });
          }
        })
      )
    );

    context.subscriptions.push(
      vscode.commands.registerCommand(ContentTreeProvider.openKnowledgebaseCommand, async () => {
        const command = new OpenKnowledgebaseCommand(config);
        await CommandHelper.singleExecutionCommand(command);
      })
    );

    // Изменение выбора правила с открытием визуализации нужных данных.
    vscode.commands.registerCommand(
      ContentTreeProvider.onRuleClickCommand,
      async (item: RuleBaseItem | Table | Macros): Promise<boolean> => {
        try {
          // Открываем код правила.
          const ruleFilePath = item.getFilePath();

          if (ruleFilePath && !fs.existsSync(ruleFilePath)) {
            // Попытка открыть несуществующий item
            // Возможно при переключении веток репозитория или ручной модификации репозитория.
            ContentTreeProvider.setSelectedItem(null);
            // await vscode.commands.executeCommand(UnitTestsListViewProvider.refreshCommand);

            contentTreeProvider.refresh();
            return false;
          }

          ContentTreeProvider.setSelectedItem(item);

          // Открываем код правила
          if (ruleFilePath) {
            const elementUri = vscode.Uri.file(ruleFilePath);
            const contentDocument = await vscode.workspace.openTextDocument(elementUri);
            await vscode.window.showTextDocument(contentDocument, vscode.ViewColumn.One);
            // await vscode.commands.executeCommand(UnitTestsListViewProvider.refreshCommand);
          }
        } catch (error) {
          ExceptionHelper.show(error, config.getMessage('View.Dialogs.FileProcessingFailed', item.getFilePath()));
          return false;
        }

        return true;
      }
    );

    vscode.commands.registerCommand(
      ContentTreeProvider.onTableClickCommand,
      withContentActionTarget(ContentTreeProvider.onTableClickCommand,async (table: Table): Promise<boolean> => {
        const command = new OpenTableCommand(config, table);
        await command.execute();
        return true;
      })
    );

    // Форма создания правил.
    await CreateRuleViewProvider.init(config);

    // Создание поддиректории.
    context.subscriptions.push(
      vscode.commands.registerCommand(
        ContentTreeProvider.createSubFolderCommand,
        async (item: RuleBaseItem) => {
          const command = new CreateSubFolderCommand(config, item);
          await command.execute();
        },
        this
      )
    );

    // Создание макроса
    context.subscriptions.push(
      vscode.commands.registerCommand(
        ContentTreeProvider.createMacroCommand,
        async (item: RuleBaseItem) => {
          const command = new CreateMacroCommand(config, item);
          await command.execute();
        },
        this
      )
    );

    // Переименование правила.
    context.subscriptions.push(
      vscode.commands.registerCommand(
        ContentTreeProvider.renameItemCommand,
        withContentActionTarget(ContentTreeProvider.renameItemCommand,async (item?: ContentTreeBaseItem) => {
          const target = item ?? contentTree.selection[0];
          if (!target || !['Correlation', 'Normalization', 'Enrichment', 'Aggregation', 'Macros', 'Table',
            'PackageFolder', 'AuxiliaryFolder', 'ContentRoot', 'AnotherFolder'].includes(target.contextValue)) return;
          const command = new RenameTreeItemCommand(config, target);
          await command.execute();
        }),
        this
      )
    );

    // Дублирование правила.
    context.subscriptions.push(
      vscode.commands.registerCommand(
        ContentTreeProvider.duplicateTreeItemCommand,
        withContentActionTarget(ContentTreeProvider.duplicateTreeItemCommand,async (item?: RuleBaseItem) => {
          const target = item ?? (contentTree.selection.length === 1 ? contentTree.selection[0] : undefined);
          if (target?.contextValue !== 'Correlation') return;
          const command = new DuplicateTreeItemCommand(config, target as RuleBaseItem);
          await command.execute();
        }),
        this
      )
    );

    // Удаление сущности.
    context.subscriptions.push(
      vscode.commands.registerCommand(
        ContentTreeProvider.deleteItemCommand,
        withContentActionTarget(ContentTreeProvider.deleteItemCommand,async (item?: ContentTreeBaseItem, selected?: ContentTreeBaseItem[]) => {
          const selection = selected?.length ? selected :
            (item && !contentTree.selection.includes(item) ? [item] : contentTree.selection);
          const command = new DeleteContentItemCommand(config, selection);
          await command.execute();
        }),
        this
      )
    );

    // Удаление пакета.
    context.subscriptions.push(
      vscode.commands.registerCommand(
        ContentTreeProvider.createPackageCommand,
        async (item: RuleBaseItem) => {
          const command = new CreatePackageCommand(config, item);
          await command.execute();
        },
        this
      )
    );

    context.subscriptions.push(
      vscode.commands.registerCommand(
        ContentTreeProvider.unpackKbPackageCommand,
        async (selectedItem: RuleBaseItem) => {
          const command = new UnpackKbCommand(config, selectedItem);
          await CommandHelper.singleExecutionCommand(
            command,
            config.getMessage('View.ObjectTree.Message.UnpackKbFile.DefaultErrorAddingEnvelope')
          );
        }
      )
    );

    context.subscriptions.push(
      vscode.commands.registerCommand(ContentTreeProvider.buildAllCommand, async () => {
        const parser = new SiemJOutputParser(config, GetSIEMJVersion(config));
        const command = new BuildAllGraphsAndTableListsCommand(config, parser);
        await CommandHelper.singleExecutionCommand(command);
      })
    );

    context.subscriptions.push(
      vscode.commands.registerCommand(ContentTreeProvider.buildLocalizationsCommand, async () => {
        const parser = new SiemJOutputParser(config, GetSIEMJVersion(config));
        const command = new BuildLocalizationsCommand(config, { outputParser: parser });
        await CommandHelper.singleExecutionCommand(command);
      })
    );

    context.subscriptions.push(vscode.commands.registerCommand(ContentTreeProvider.normalizeEventsFromFilesCommand, async () => {
      const parser = new SiemJOutputParser(config, GetSIEMJVersion(config));
      await CommandHelper.singleExecutionCommand(new NormalizeEventsFromFilesCommand(config, parser));
    }));
    context.subscriptions.push(
      vscode.commands.registerCommand(ContentTreeProvider.buildNormalizationsCommand, async () => {
        const parser = new SiemJOutputParser(config, GetSIEMJVersion(config));
        const command = new BuildNormalizationsCommand(config, parser);
        await CommandHelper.singleExecutionCommand(command);
      })
    );

    context.subscriptions.push(
      vscode.commands.registerCommand(ContentTreeProvider.buildWldCommand, async () => {
        const parser = new SiemJOutputParser(config, GetSIEMJVersion(config));
        const command = new BuildWldCommand(config, parser);
        await CommandHelper.singleExecutionCommand(command);
      })
    );

    context.subscriptions.push(
      vscode.commands.registerCommand(
        ContentTreeProvider.buildKbPackageCommand,
        async (selectedPackage: RuleBaseItem) => {
          if (!config.isKbOpened()) {
            DialogHelper.showInfo(
              config.getMessage('View.ObjectTree.Message.NeedToOpenKnowledgeBase')
            );
            return;
          }

          // Выбираем директорию для выгрузки пакета.
          const packageName = selectedPackage.getName();
          const fileInfos = await vscode.window.showSaveDialog({
            filters: { [config.getMessage('View.Dialogs.KnowledgeBaseFiles')]: ['kb'] },
            defaultUri: vscode.Uri.file(packageName)
          });

          if (!fileInfos) {
            return;
          }

          const unpackKbFilePath = fileInfos.fsPath;
          const command = new PackKbCommand(config, selectedPackage, unpackKbFilePath);
          await command.execute();
        }
      )
    );

    // Связка перехвата двух событий ниже позволяет организовать синхронизацию работы в Explorer и дереве контента.
    // Если дерево открыто, то при переключении вкладок меняем выделенное правило в дереве.
    // Если дерева не видно, тогда сохраняем редактор в переменную.
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(te => contentTreeProvider.activeTextEditorChanged(te,selectFile))
    );

    // Дерево снова видно, значит на основе сохраненного выше редактора показываем нужный узел в дереве контента.
    context.subscriptions.push(
      contentTree.onDidChangeVisibility(e => { void contentTreeProvider.selection.setVisible(e.visible); })
    );
    void contentTreeProvider.selection.setVisible(contentTree.visible);
    if (vscode.window.activeTextEditor?.document.uri.scheme === 'file') void selectFile(vscode.window.activeTextEditor.document.fileName);

    // TreeItem.command already runs on a native click. Executing it again from
    // onDidChangeSelection opened duplicate editors/dialogs and raced mutations.
    //
  }

  constructor(
    private knowledgebaseDirectoryPath: string | undefined,
    private _config: Configuration
  ) {
    this.inOutput = createOutputPathFilter(_config);
  }

  private activeTextEditorChanged(editor:vscode.TextEditor|undefined,selectFile:(file?:string)=>unknown,
    hasActiveTab=!!vscode.window.tabGroups.activeTabGroup.activeTab):void {
    // A named read-only preview is a real editor, but not a workspace owner.
    // Retire the old webview lease without selecting its synthetic URI. Closing
    // that now-inactive panel must not clear the currently pinned rule.
    if(editor)ContentEditorSelection.textEditorActivated();
    if(editor?.document.uri.scheme==='file')void selectFile(editor.document.fileName);
    else if(!hasActiveTab)void selectFile(undefined);
  }

  private filter: ExplorerFilter = {query:'',types:[...explorerTypes],layout:'tree'};
  private backend?: ExplorerBackend;
  private explorer?: ContentExplorerUi;
  private searchCancellation?: vscode.CancellationTokenSource;
  private searchSnapshot?: Promise<SearchSnapshot | undefined>;
  private searchGeneration = 0;
  private activeDirectory?: string;
  private selection?: ContentTreeSelection<ContentTreeBaseItem>;
  private readonly knownItems = new Map<string, ContentTreeBaseItem>();
  private readonly nativeFolderMetadata = new NativeFolderMetadata();
  private readonly searchPackageLabels = new Map<string, Promise<string | undefined>>();
  private nativeGeneration = 0;
  private readonly itemStatuses=new Map<string,{status:ContentItemStatus;tooltip?:string}>();
  private observedResults = new Map<string, TestResultRecord[]>();
  private readonly inOutput: (file: string) => boolean;
  private readonly pendingChangedPaths = new Set<string>();
  private pendingInventoryChange = false;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private repairPreviews = new Map<string,string>();
  private static loadReports = new WeakMap<ContentTreeBaseItem, ContentLoadReport>();

  refresh(item?: ContentTreeBaseItem, revealActive=false): void {
    if(item&&!item.isFolder()){
      const key=contentPathKey(item.getDirectoryPath());
      if(item instanceof RuleBaseItem){
        if(item.getStatus()===ContentItemStatus.Default)this.itemStatuses.delete(key);
        else this.itemStatuses.set(key,{status:item.getStatus(),tooltip:typeof item.tooltip==='string'?item.tooltip:undefined});
      }
      const visible=this.knownItems.get(key)??item;
      this.applyItemStatus(visible);
      this._onDidChangeTreeData.fire(visible);
      return;
    }
    this.invalidateTreeReads();
    if (item && !this.usesSearchProjection()) {
      this._onDidChangeTreeData.fire(item);
    } else {
      this._onDidChangeTreeData.fire(undefined);
    }
    if(revealActive)void this.selection?.refresh();
  }

  /** Re-read affected paths on the next access, even without a watcher notification. */
  public invalidate(changedPaths: string[]): void {
    this.invalidatePaths(changedPaths.filter(file => this.knowledgebaseDirectoryPath &&
      isInsideContentRoot(this.knowledgebaseDirectoryPath, file)), true);
  }

  private invalidatePaths(changedPaths: readonly string[], inventoryChanged: boolean): void {
    if (!changedPaths.length) return;
    if (inventoryChanged) this.backend?.invalidateEntries?.();
    this.invalidateTreeReads();
    if (!this.searchPackageLabels.size) return;

    const root = contentPathKey(this.knowledgebaseDirectoryPath);
    const changed = new Set(changedPaths.map(file => contentPathKey(
      ContentFolder.isPackageLocalizationFile(file) ? path.resolve(file, '..', '..', '..') : file
    )));
    if (changed.has(root)) {
      this.searchPackageLabels.clear();
      return;
    }
    for (const directory of this.searchPackageLabels.keys()) {
      const meta = path.join(directory, ContentFolder.PACKAGE_METAINFO_DIRNAME);
      if (changed.has(meta) || changed.has(path.join(meta, Localization.LOCALIZATIONS_DIRNAME))) {
        this.searchPackageLabels.delete(directory);
        continue;
      }
      for (let ancestor = directory; ancestor !== root && ancestor !== path.dirname(ancestor); ancestor = path.dirname(ancestor)) {
        if (changed.has(ancestor)) {
          this.searchPackageLabels.delete(directory);
          break;
        }
      }
    }
  }

  private invalidateTreeReads(): void {
    this.searchCancellation?.cancel();
    this.searchGeneration++;
    this.searchSnapshot = undefined;
    this.knownItems.clear();
    this.invalidateNativeReads();
  }

  getTreeItem(element: ContentTreeBaseItem | RuleBaseItem): vscode.TreeItem {
    const directory = path.resolve(element.getDirectoryPath());
    element.id = directory;
    this.knownItems.set(contentPathKey(directory), element);
    this.applyItemStatus(element);
    element.resourceUri = element.isFolder() ? vscode.Uri.file(directory) : ContentTreeGitDecorations.ruleUri(directory);
    return element;
  }

  private applyItemStatus(item:ContentTreeBaseItem):void{
    if(!(item instanceof RuleBaseItem)||item.contextValue==='contentLoadError')return;
    const state=this.itemStatuses.get(contentPathKey(item.getDirectoryPath()));
    if(state)item.setStatus(state.status,state.tooltip);
    else if(item.getStatus()!==ContentItemStatus.Default)item.setStatus(ContentItemStatus.Default);
  }

  private invalidateRuleStatus(file:string):void{
    const directory=FileSystemHelper.ruleFilePathToDirectory(file);if(!directory)return;
    const key=contentPathKey(directory);if(!this.itemStatuses.delete(key))return;
    const item=this.knownItems.get(key);if(item){this.applyItemStatus(item);this._onDidChangeTreeData.fire(item);}
  }

  private updateResultStatuses(records:TestResultRecord[]):void{
    const groups = new Map<string, TestResultRecord[]>();
    for(const record of records){
      if(!isInsideContentRoot(this.knowledgebaseDirectoryPath,record.test.rulePath))continue;
      const key=contentPathKey(path.dirname(record.test.rulePath));
      if(!groups.has(key))groups.set(key,[]);groups.get(key).push(record);
    }
    const previous = this.observedResults;
    this.observedResults = groups;
    for (const key of new Set([...groups.keys(), ...previous.keys()])) {
      const results = groups.get(key) ?? [];
      const old = previous.get(key) ?? [];
      if (results.length === old.length && results.every((record, index) => record === old[index])) continue;
      if (!results.length) {
        this.itemStatuses.delete(key);
        this.notifyItemStatus(key);
        continue;
      }
      // Folder validation also checks localization/structure; don't replace its richer status with SDK-only success.
      if(results.every(record=>record.source==='folder')&&this.itemStatuses.has(key))continue;
      const failed=results.filter(record=>['failed','error'].includes(reportedStatus(record))).length;
      const passed=results.filter(record=>record.result.status==='passed').length;
      // A passing NF without the mandatory status (or with unasserted fields) is a Warning, not a green rule.
      const hashWarnings=results.filter(record=>reportedStatus(record)==='warning').length;
      const warnings=hashWarnings+results.filter(record=>record.result.status==='passed'&&(record.presentation?.statusIssue||record.presentation?.kind==='warning')).length;
      const ru=vscode.env.language.startsWith('ru');
      this.itemStatuses.set(key,{status:failed?ContentItemStatus.Unverified:passed+hashWarnings===results.length?(warnings?ContentItemStatus.VerifiedWithWarnings:ContentItemStatus.Verified):ContentItemStatus.Default,
        tooltip:(ru?`Пройдено тестов: ${passed} из ${results.length}, ошибок: ${failed}`:`Tests passed: ${passed} of ${results.length}, failures: ${failed}`)+
          (warnings?(ru?`, предупреждений ${warnings}`:`, warnings ${warnings}`):'')});
      this.notifyItemStatus(key);
    }
  }

  private notifyItemStatus(key: string): void {
    const item = this.knownItems.get(key);
    if (item) {
      this.applyItemStatus(item);
      this._onDidChangeTreeData.fire(item);
    }
  }

  private usesSearchProjection(): boolean {
    if(this.filter.target==='folders')return !!this.backend && !!this.filter.query.trim();
    return !!this.backend && (!!this.filter.query.trim() || this.filter.types.length !== explorerTypes.length || this.filter.layout === 'list');
  }

  private setActiveFile(file?: string): void {
    if (!this.knowledgebaseDirectoryPath) return;
    const directory = file && FileSystemHelper.ruleFilePathToDirectory(file);
    const next = directory && isInsideContentRoot(this.knowledgebaseDirectoryPath, directory) ? directory : undefined;
    if ((next && contentPathKey(next)) === (this.activeDirectory && contentPathKey(this.activeDirectory))) return;
    this.activeDirectory = next;
    if (this.usesSearchProjection()) this.refresh();
  }

  private async itemForFile(file: string): Promise<ContentTreeBaseItem | undefined> {
    return this.currentGeneration(() => this.loadItemForFile(file));
  }

  private async loadItemForFile(file: string): Promise<ContentTreeBaseItem | undefined> {
    if (!this.knowledgebaseDirectoryPath) return;
    const directory = FileSystemHelper.ruleFilePathToDirectory(file);
    if (!directory || !isInsideContentRoot(this.knowledgebaseDirectoryPath, directory)) return;
    if (this.usesSearchProjection()) {
      const snapshot = await this.getSearchSnapshot();
      if (!snapshot?.tree.nodes.has(contentPathKey(directory))) return;
      return this.searchItem(snapshot, contentPathKey(directory));
    }
    const item = this.knownItems.get(contentPathKey(directory)) ??
      await ContentTreeProvider.loadContentElement(directory, this.knowledgebaseDirectoryPath);
    return item.isFolder() ? undefined : item;
  }

  private async firstSearchItem(): Promise<ContentTreeBaseItem | undefined> {
    return this.currentGeneration(() => this.loadFirstSearchItem());
  }

  private async loadFirstSearchItem(): Promise<ContentTreeBaseItem | undefined> {
    if (!this.usesSearchProjection()) return;
    const snapshot = await this.getSearchSnapshot();
    if (!snapshot) return;
    const first = snapshot.firstFolder ?? [...snapshot.tree.nodes].find(([, node]) => !!node.entry)?.[0];
    return first ? this.searchItem(snapshot, first) : undefined;
  }

  private getSearchSnapshot(): Promise<SearchSnapshot | undefined> {
    if (!this.knowledgebaseDirectoryPath) return Promise.resolve(undefined);
    if (this.searchSnapshot) return this.searchSnapshot;
    const generation = this.searchGeneration, filter = {...this.filter, types:[...this.filter.types]}, active = this.activeDirectory;
    this.searchCancellation?.cancel(); this.searchCancellation?.dispose();
    const cancellation = this.searchCancellation = new vscode.CancellationTokenSource();
    this.explorer?.setStatus(vscode.env.language.startsWith('ru') ? 'Поиск…' : 'Searching…');
    this.searchSnapshot = (async () => {
      try {
        const inventory = await this.backend.entries(cancellation.token);
        if (cancellation.token.isCancellationRequested || generation !== this.searchGeneration) return;
        const folderMode=filter.target==='folders';
        const matches = folderMode
          ? await this.matchExplorerFolders(inventory.folders ?? [], filter.query, cancellation.token)
          : filterExplorerEntries(inventory.items, filter, this.knowledgebaseDirectoryPath);
        if (cancellation.token.isCancellationRequested || generation !== this.searchGeneration) return;
        const visibleFolders=folderMode ? (matches as string[]).slice(0,200) : [];
        const visible=folderMode ? [...inventory.items] : (matches as ExplorerEntry[]).slice(0,200);
        const activeEntry = active && inventory.items.find(entry => contentPathKey(path.dirname(entry.path)) === contentPathKey(active));
        const pinned = activeEntry && (folderMode ? !visibleFolders.some(folder=>isInsideContentRoot(folder,active)) :
          !(matches as ExplorerEntry[]).some(entry => contentPathKey(path.dirname(entry.path)) === contentPathKey(active)));
        if (activeEntry && !visible.some(entry => contentPathKey(path.dirname(entry.path)) === contentPathKey(active))) {
          if (!pinned && visible.length === 200) visible.pop();
          visible.push(activeEntry);
        }
        const summary = matches.length > 200
          ? (vscode.env.language.startsWith('ru') ? `Показано 200 из ${matches.length}. Уточните поиск.` : `Showing 200 of ${matches.length}. Refine the search.`)
          : (vscode.env.language.startsWith('ru') ? `Найдено: ${matches.length}` : `Found: ${matches.length}`);
        this.explorer?.setStatus(summary + (pinned ? (vscode.env.language.startsWith('ru')?' · Открытое правило вне фильтра':' · Open rule is outside the filter') : '') +
          (!inventory.completed ? (vscode.env.language.startsWith('ru')?' · Индекс неполный':' · Incomplete index') : '') +
          (inventory.warnings.length ? (vscode.env.language.startsWith('ru')?` · Предупреждений: ${inventory.warnings.length}`:` · Warnings: ${inventory.warnings.length}`):''));
        return {tree:new ContentSearchTree(this.knowledgebaseDirectoryPath, visible, filter.layout ?? 'tree', pinned ? active : undefined,
          folderMode ? {matches:visibleFolders,directories:inventory.folders??[]} : undefined), items:new Map(), completed:inventory.completed,
          firstFolder: visibleFolders.length ? contentPathKey(visibleFolders[0]) : undefined};
      } catch (error) {
        if (!cancellation.token.isCancellationRequested && generation === this.searchGeneration) this.explorer?.setStatus(String(error.message ?? error));
      }
    })().then(snapshot => {
      // A transient rename/revert or cancelled inventory must not become a permanent empty search.
      if(generation===this.searchGeneration && !snapshot?.completed)this.searchSnapshot=undefined;
      return snapshot;
    });
    return this.searchSnapshot;
  }

  private async matchExplorerFolders(
    directories: readonly string[], query: string, token: vscode.CancellationToken
  ): Promise<string[]> {
    const labels = new Map<string, string>();
    const root = this.knowledgebaseDirectoryPath;
    const contentRootNames = new Set(this._config.getContentRoots().map(directory => path.basename(directory)));
    const packageDirectories = directories.filter(directory => ContentFolder.isGuidDirectory(directory) &&
      !contentRootNames.has(path.basename(directory)) && contentPathKey(directory) !== contentPathKey(root));
    await runWithConcurrency(packageDirectories, 8, async directory => {
      if (token.isCancellationRequested) return;
      const label = await this.readSearchPackageLabel(directory);
      if (label) labels.set(directory, label);
    });

    const matches = new Set(filterExplorerFolders(directories, query));
    const term = query.trim().replace(/\\/g, '/').toLocaleLowerCase();
    for (const [directory, label] of labels) {
      if (label.toLocaleLowerCase().includes(term)) matches.add(directory);
    }
    if (term.includes('/')) {
      const absolute = path.isAbsolute(query.trim());
      for (const directory of directories) {
        const candidate = absolute ? directory : path.relative(root, directory);
        if (candidate.replace(/\\/g, '/').toLocaleLowerCase().includes(term)) matches.add(directory);
      }
    }
    const labelOf = (directory: string) => labels.get(directory) ?? path.basename(directory);
    return [...matches].sort((a, b) => labelOf(a).localeCompare(labelOf(b), undefined, { numeric: true }) ||
      a.localeCompare(b));
  }

  private readSearchPackageLabel(directory: string): Promise<string | undefined> {
    const key = contentPathKey(directory);
    let label = this.searchPackageLabels.get(key);
    if (!label) {
      label = ContentFolder.readPackageLabel(directory).catch(error => {
        if (this.searchPackageLabels.get(key) === label) this.searchPackageLabels.delete(key);
        throw error;
      });
      this.searchPackageLabels.set(key, label);
    }
    return label;
  }

  private searchItem(snapshot: SearchSnapshot, key: string): Promise<ContentTreeBaseItem> {
    if (!snapshot.items.has(key)) snapshot.items.set(key, (async () => {
      const node = snapshot.tree.nodes.get(key);
      const item = key === contentPathKey(this.knowledgebaseDirectoryPath)
        ? await ContentFolder.create(node.directory, this.isContentRoot(path.basename(node.directory)) ? ContentFolderType.ContentRoot : ContentFolderType.KbRoot)
        : this.isContentRoot(path.basename(node.directory)) && !node.entry
          ? await ContentFolder.create(node.directory, ContentFolderType.ContentRoot)
          : await this.nativeItem(node.directory, { cachedLabel: true });
      if (node.entry) {
        decorateExplorerSearchResult(item, node.entry);
        const outside = snapshot.tree.pinned === key ? (vscode.env.language.startsWith('ru') ? 'Открыто: вне фильтра' : 'Open: outside filter') : '';
        item.description = [outside, this.filter.layout === 'list' ? path.relative(this.knowledgebaseDirectoryPath, node.directory) : ''].filter(Boolean).join(' · ');
      } else {
        if(node.folderMatch) {
          item.description = [item.description, path.relative(this.knowledgebaseDirectoryPath, node.directory)]
            .filter(Boolean).join(' · ');
          item.tooltip=node.directory;
          item.accessibilityInformation = {
            label: `${vscode.env.language.startsWith('ru') ? 'Папка' : 'Folder'}: ${typeof item.label === 'string' ? item.label : item.getName()}`
          };
        }
        if(!node.folderContent)item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
      }
      return item;
    })());
    return snapshot.items.get(key);
  }

  async getChildren(element?: ContentTreeBaseItem | RuleBaseItem): Promise<ContentTreeBaseItem[]> {
    return this.currentGeneration(current => this.loadChildren(element, current));
  }

  /** Never publish a cancelled generation as an empty (or stale) native subtree. */
  private async currentGeneration<T>(load: (current: () => boolean) => Promise<T>): Promise<T> {
    while (true) {
      const generation = this.searchGeneration;
      const nativeGeneration = this.nativeGeneration;
      const native = !this.usesSearchProjection();
      const revision = native ? this._config.getContentRevision?.() : undefined;
      const current = () => generation === this.searchGeneration && (!native ||
        nativeGeneration === this.nativeGeneration && revision === this._config.getContentRevision?.());
      try {
        const value = await load(current);
        if (current()) return value;
      } catch (error) {
        if (current()) throw error;
      }
    }
  }

  private invalidateNativeReads(file?: string): void {
    if (file && (!this.knowledgebaseDirectoryPath || !isInsideContentRoot(this.knowledgebaseDirectoryPath, file))) return;
    this.nativeGeneration++;
  }

  private async nativeItem(directory: string, options: {
    type?: ContentFolderType;
    entries?: fs.Dirent[];
    cachedLabel?: boolean;
  } = {}): Promise<ContentTreeBaseItem> {
    const entries = options.entries ?? await fs.promises.readdir(directory, {withFileTypes: true});
    const folder = (type: ContentFolderType) => ContentFolder.create(directory, type, vscode.env.language, {
      hasNestedElements: entries.some(entry => entry.isDirectory()),
      readMetaInfo: metadata => this.nativeFolderMetadata.read(metadata),
      readLabel: options.cachedLabel ? directory => this.readSearchPackageLabel(directory) : undefined
    });
    return options.type ? folder(options.type) :
      ContentTreeProvider.loadContentElement(directory, this.knowledgebaseDirectoryPath, {entries, folder});
  }

  private async loadChildren(element: ContentTreeBaseItem | RuleBaseItem | undefined, current: () => boolean): Promise<ContentTreeBaseItem[]> {
    if(element && ContentTreeProvider.loadReports.get(element)?.issues.some(issue=>issue.code==='unsafe-path')) return [];
    if (!this.knowledgebaseDirectoryPath) {
      return Promise.resolve([]);
    }

    if (this.usesSearchProjection()) {
      const snapshot = await this.getSearchSnapshot();
      if (!snapshot) return [];
      const children = snapshot.tree.childKeys(element?.getDirectoryPath());
      const items = new Array<ContentTreeBaseItem>(children.length);
      await runWithConcurrency(children.map((key,index)=>({key,index})), 8, async ({key,index}) => {
        items[index] = await this.searchItem(snapshot, key);
      });
      // The projection already orders rules by directory and groups folders first.
      // Package labels are known only after loading models, so sort the folders again by display name.
      const firstRule = children.findIndex(key => !!snapshot.tree.nodes.get(key)?.entry);
      const folders = firstRule === -1 ? items : items.slice(0, firstRule);
      folders.sort((a, b) => {
        const left = typeof a.label === 'string' ? a.label : a.getName();
        const right = typeof b.label === 'string' ? b.label : b.getName();
        return left.localeCompare(right, undefined, { numeric: true }) ||
          contentPathKey(a.getDirectoryPath()).localeCompare(contentPathKey(b.getDirectoryPath()));
      });
      if (firstRule !== -1) return [...folders, ...items.slice(firstRule)];
      return items;
    }
    if (!element) {
      this.explorer?.setStatus('');
      const entries = await fs.promises.readdir(this.knowledgebaseDirectoryPath, {withFileTypes: true});
      if (!current()) return [];
      this.initializeRootIfNeeded(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));

      // В случае штатной директории пакетов будет возможности создавать и собирать пакеты.
      const dirName = path.basename(this.knowledgebaseDirectoryPath);
      return [await this.nativeItem(this.knowledgebaseDirectoryPath, {
        type: this.isContentRoot(dirName) ? ContentFolderType.ContentRoot : ContentFolderType.KbRoot, entries
      })];
    }

    // Получаем список поддиректорий.
    const subFolderPath = element.getDirectoryPath();
    const childrenItems: ContentTreeBaseItem[] = [];

    const entries = await fs.promises.readdir(subFolderPath, {withFileTypes: true});
    if (!current()) return [];
    const subDirectories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
    if (contentPathKey(subFolderPath) === contentPathKey(this.knowledgebaseDirectoryPath)) {
      void this.notifyIfContentTypeIsSelectedIncorrectly(subDirectories);
    }

    const visible = subDirectories.filter(name =>
      !name.startsWith('.') && name.toLocaleLowerCase() !== ContentFolder.PACKAGE_METAINFO_DIRNAME
    );
    const contentRoots = new Set(this._config.getContentRoots().map(directory => path.basename(directory)));
    // Bound disk operations. Preserve discovery order even for identical sort keys.
    await runWithConcurrency(visible.map((dirName,index) => ({dirName,index})), 8, async ({dirName,index}) => {
      if (!current()) return;
      const directoryPath = path.join(subFolderPath, dirName);
      if (contentRoots.has(dirName)) {
        childrenItems[index] = await this.nativeItem(directoryPath, { type: ContentFolderType.ContentRoot });
        return;
      }

      // Если ошибка в текущем элементе, продолжаем парсить остальные
      try {
        childrenItems[index] = await this.nativeItem(directoryPath);
      } catch (error) {
        const item = new UnloadedContentItem(directoryPath);
        item.tooltip = String(error.message ?? error);
        childrenItems[index] = item;
        Log.warn(`Content tree: ${directoryPath}: ${error.message ?? error}`);
      }
    });

    if (!current()) return [];
    childrenItems.sort(SortHelper.contentItemComparer);
    element.setChildren(childrenItems);

    return childrenItems;
  }

  watchKnowledgebase(
    context: Pick<vscode.ExtensionContext, 'subscriptions'>,
    workspace: Pick<
      typeof vscode.workspace,
      'createFileSystemWatcher' | 'onDidSaveTextDocument'
    > = vscode.workspace
  ): void {
    if (!this.knowledgebaseDirectoryPath) {
      return;
    }

    const watcher = workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(this.knowledgebaseDirectoryPath), '**/*')
    );
    const onStructureChanged = (uri: vscode.Uri) => this.onKnowledgebaseChanged(uri, true);

    // Для новых каталогов файловый наблюдатель может пропустить изменение локализации.
    context.subscriptions.push(
      watcher,
      watcher.onDidCreate(onStructureChanged),
      watcher.onDidDelete(onStructureChanged),
      watcher.onDidChange(uri => {
        if (/\.(co|en|xp|agr|tl|flt|yaml|yml)$/i.test(uri.fsPath)) this.onKnowledgebaseChanged(uri);
      }),
      workspace.onDidSaveTextDocument(({ uri }) => {
        if (uri.scheme === 'file' && ContentFolder.isPackageLocalizationFile(uri.fsPath)) {
          this.onKnowledgebaseChanged(uri);
        }
      }),
      { dispose: () => clearTimeout(this.refreshTimer) }
    );
  }

  private onKnowledgebaseChanged(uri: vscode.Uri, structureChanged = false): void {
    if (uri.scheme !== 'file' || !this.knowledgebaseDirectoryPath || this.inOutput(uri.fsPath) ||
      !isInsideContentRoot(this.knowledgebaseDirectoryPath, uri.fsPath)) return;
    const relativePath = path.relative(this.knowledgebaseDirectoryPath, uri.fsPath);
    if (relativePath.split(path.sep).some(entry => entry.startsWith('.'))) return;

    this.invalidateNativeReads(uri.fsPath);
    this.invalidateRuleStatus(uri.fsPath);
    this.scheduleContentRefresh(uri.fsPath, structureChanged);
  }

  private scheduleContentRefresh(file: string, inventoryChanged: boolean): void {
    this.pendingChangedPaths.add(file);
    this.pendingInventoryChange ||= inventoryChanged;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.invalidatePaths([...this.pendingChangedPaths], this.pendingInventoryChange);
      this.pendingChangedPaths.clear();
      this.pendingInventoryChange = false;
      this._onDidChangeTreeData.fire(undefined);
    }, 150);
  }

  private isContentRoot(dirName: string) {
    const rootFolders = this._config.getContentRoots().map((dir) => {
      return path.basename(dir);
    });
    return rootFolders.includes(dirName);
  }

  private async initializeRootIfNeeded(subDirectories: string[]): Promise<void> {
    // Проверяем тип контента фактический и выбранный и уведомляем если что-то не так.
    const actualContentType = Configuration.getContentTypeBySubDirectories(subDirectories);
    const configContentType = this._config.getContentType();

    if (!actualContentType) {
      const answer = await DialogHelper.showWarning(
        this._config.getMessage(
          'View.ObjectTree.Message.TheKnowledgeBaseIsNotInitialized',
          configContentType
        ),
        this._config.getMessage('View.ObjectTree.Message.Create'),
        this._config.getMessage('View.ObjectTree.Message.Cancel')
      );

      if (answer === this._config.getMessage('View.ObjectTree.Message.Create')) {
        return vscode.commands.executeCommand(
          InitKBRootCommand.Name,
          this._config,
          this.knowledgebaseDirectoryPath
        );
      }
    }
  }

  private async notifyIfContentTypeIsSelectedIncorrectly(subDirectories: string[]): Promise<void> {
    // Проверяем тип контента фактический и выбранный и уведомляем если что-то не так.
    const actualContentType = Configuration.getContentTypeBySubDirectories(subDirectories);
    const configContentType = this._config.getContentType();

    if (actualContentType == ContentType.EDR && configContentType == ContentType.SIEM) {
      const answer = await DialogHelper.showWarning(
        this._config.getMessage(
          'View.ObjectTree.Message.TheCurrentKbFormatEDRDoesNotMatchTargetSIEM'
        ),
        this._config.getMessage('Yes'),
        this._config.getMessage('No')
      );

      if (answer === this._config.getMessage('Yes')) {
        return vscode.commands.executeCommand(SetContentTypeCommand.Name, ContentType.EDR);
      }
    }

    if (actualContentType == ContentType.SIEM && configContentType == ContentType.EDR) {
      const answer = await DialogHelper.showInfo(
        this._config.getMessage(
          'View.ObjectTree.Message.TheCurrentKbFormatSIEMDoesNotMatchTargetEDR'
        ),
        this._config.getMessage('Yes'),
        this._config.getMessage('No')
      );

      if (answer === this._config.getMessage('Yes')) {
        return vscode.commands.executeCommand(SetContentTypeCommand.Name, ContentType.SIEM);
      }
    }
  }

  public async getParent(element: ContentTreeBaseItem): Promise<ContentTreeBaseItem> {
    return this.currentGeneration(() => this.loadParent(element));
  }

  private async loadParent(element: ContentTreeBaseItem): Promise<ContentTreeBaseItem> {
    const directory = element.getDirectoryPath();
    if (this.usesSearchProjection()) {
      const snapshot = await this.getSearchSnapshot();
      const parent = snapshot?.tree.nodes.get(contentPathKey(directory))?.parent;
      return parent ? this.searchItem(snapshot, parent) : null;
    }
    if (!isInsideContentRoot(this.knowledgebaseDirectoryPath, directory) || contentPathKey(directory) === contentPathKey(this.knowledgebaseDirectoryPath)) return null;
    const parent = path.dirname(directory), cached = this.knownItems.get(contentPathKey(parent));
    if (cached) return cached;
    if (contentPathKey(parent) === contentPathKey(this.knowledgebaseDirectoryPath))
      return ContentFolder.create(parent, this.isContentRoot(path.basename(parent)) ? ContentFolderType.ContentRoot : ContentFolderType.KbRoot);
    if (this.isContentRoot(path.basename(parent))) return ContentFolder.create(parent, ContentFolderType.ContentRoot);
    return ContentTreeProvider.loadContentElement(parent, this.knowledgebaseDirectoryPath);
  }

  public static async createContentElement(
    elementDirectoryPath: string,
    knowledgebaseDirectoryPath?: string,
    native?: NativeFolderListing
  ): Promise<RuleBaseItem | ContentFolder | Table | Aggregation | Macros> {
    // Маппинг типов файлов на функции создания экземпляра
    const entityCreators = {
      '.co': Correlation.parseFromDirectory,
      '.en': Enrichment.parseFromDirectory,
      '.tl': Table.parseFromDirectory,
      '.xp': Normalization.parseFromDirectory,
      '.agr': Aggregation.parseFromDirectory,
      '.flt': Macros.parseFromDirectory
    };

    const files = native?.entries.map(entry => entry.name) ?? await fs.promises.readdir(elementDirectoryPath);
    // Перебираем все интересующие нас расширения и проверяем есть ли в текущем списке файлы с таким расширением
    for (const extension in entityCreators) {
      const createEntityFunction = entityCreators[extension];
      // Если в списке файлов есть файл с текущим расширением, то создаем из него нужный объект
      const entityFile = files.find((filename) => filename.endsWith(extension));
      if (entityFile) {
        return createEntityFunction(elementDirectoryPath, entityFile);
      }
    }

    // У пакетов есть поддиректория _meta для метаинформации.
    const packageMetainfoDirPath = path.join(
      elementDirectoryPath,
      ContentFolder.PACKAGE_METAINFO_DIRNAME
    );
    if (fs.existsSync(packageMetainfoDirPath)) {
      return native ? native.folder(ContentFolderType.PackageFolder) :
        ContentFolder.create(elementDirectoryPath, ContentFolderType.PackageFolder);
    }

    // TODO: переделать логику так, чтобы если базовая директория Auxiliary, то и ее дочерний узел такой же.
    // TODO: учесть структуру контента EDR.
    // Вспомогательные директории в корне базы знаний кроме директории с пакетами.
    // const baseDirPath = path.dirname(elementDirectoryPath);
    // const dirName = path.basename(elementDirectoryPath);
    // if(knowledgebaseDirectoryPath && knowledgebaseDirectoryPath === baseDirPath && dirName != ContentTreeProvider.MACRO_DIRNAME) {
    // 	return await ContentFolder.create(elementDirectoryPath, ContentFolderType.AuxiliaryFolder);
    // }

    // Любая другая директория внутри экспертизы
    return native ? native.folder(ContentFolderType.AnotherFolder) :
      ContentFolder.create(elementDirectoryPath, ContentFolderType.AnotherFolder);
  }

  /** Parsing failures are tree data, not a reason to make a rule disappear. */
  public static async loadContentElement(directory: string, root?: string, native?: NativeFolderListing): Promise<ContentTreeBaseItem> {
    let item: ContentTreeBaseItem;
    let failure: unknown;
    try { item = await this.createContentElement(directory,root,native); }
    catch(error) {
      failure = error;
      const files = await fs.promises.readdir(directory);
      const primary = files.find(file => /\.(co|en|xp|agr|tl|flt)$/i.test(file));
      item = new UnloadedContentItem(directory,primary);
    }
    // VS Code uses identity independently of labels; a renamed declaration must
    // never create a second virtual folder or collide with a different rule.
    item.id = path.resolve(directory);
    item.resourceUri = vscode.Uri.file(item.getFilePath() ?? directory);
    if (!item.isFolder() || failure) {
      const metadataFile = fs.existsSync(path.join(directory,'_meta','metainfo.yaml')) ? path.join('_meta','metainfo.yaml') : 'metainfo.yaml';
      const report = await inspectContentLoad(directory,item.getFileName() ?? metadataFile,failure);
      if (report.issues.length) {
        this.loadReports.set(item,report);
        const blocking = report.issues.some(issue => issue.severity === 'error');
        item.tooltip = (blocking
          ? vscode.env.language.startsWith('ru') ? 'Ошибки загрузки\n' : 'Load errors\n'
          : vscode.env.language.startsWith('ru') ? 'Предупреждения черновика\n' : 'Draft warnings\n') +
          report.issues.map(issue => `${path.basename(issue.path)}${issue.line?':'+issue.line:''}: ${this.loadIssueLabel(issue.code)}${issue.localizationId?' ('+issue.localizationId+')':''}\n${issue.message}`).join('\n');
        // Opening code remains safe; model-writing editors are deliberately not
        // offered until malformed/inconsistent source is repaired.
        // Warning-only translation drafts retain their real content type/actions.
        if (blocking) {
          item.iconPath = new vscode.ThemeIcon('error',new vscode.ThemeColor('errorForeground'));
          item.contextValue = 'contentLoadError';
          item.command = {command:'xp.contentTree.loadIssues',title:'Diagnostics',arguments:[item]};
        }
      }
    }
    return item;
  }

  private async showLoadIssues(item: ContentTreeBaseItem): Promise<void> {
    const report = ContentTreeProvider.loadReports.get(item) ?? await inspectContentLoad(item.getDirectoryPath(),item.getFileName() ?? 'metainfo.yaml');
    const russian = vscode.env.language.startsWith('ru');
    const open = russian ? 'Открыть файл' : 'Open file';
    const repair = russian ? 'Показать исправление' : 'Preview repair';
    const choices: (vscode.QuickPickItem & {file?:string;line?:number;repair?:boolean})[] = report.issues.map(issue=>({
      label:`$(error) ${ContentTreeProvider.loadIssueLabel(issue.code)}`,description:path.basename(issue.path),detail:issue.message,file:issue.path,line:issue.line
    }));
    if (!choices.length && item.getFilePath()) choices.push({label:open,file:item.getFilePath()});
    if (report.repairPlan) choices.unshift({label:`$(wrench) ${repair}`,detail:russian ? 'Посмотреть, какие повторы будут удалены' : 'See which duplicate entries will be removed',repair:true});
    const selected = await vscode.window.showQuickPick(choices,{title:item.getName(),placeHolder:russian ? 'Выберите замечание или исправление' : 'Choose an issue or repair'});
    if (!selected) return;
    if (!selected.repair) {
      if (selected.file) await vscode.window.showTextDocument(vscode.Uri.file(selected.file),{selection:new vscode.Range(Math.max(0,(selected.line??1)-1),0,Math.max(0,(selected.line??1)-1),0)});
      return;
    }
    const plan = report.repairPlan;
    const dirty = () => vscode.workspace.textDocuments.filter(d=>d.isDirty).map(d=>d.uri.fsPath);
    let validation = await validateContentRepairPlan(plan,dirty());
    if (!validation.valid) { await vscode.window.showWarningMessage(validation.reason); return; }
    // VS Code preserves the UTF-8 BOM separately from TextDocument.getText().
    // Review and edit the text only. validateContentRepairPlan still verifies the full bytes.
    const editorRepairText = (text: string) => text.replace(/^\uFEFF/, '');
    for (const change of plan.changes) {
      const uri = vscode.Uri.parse(`xp-content-repair:/${Date.now()}-${this.repairPreviews.size}/${path.basename(change.path)}`);
      this.repairPreviews.set(uri.toString(),editorRepairText(change.after));
      if(this.repairPreviews.size>256)this.repairPreviews.delete(this.repairPreviews.keys().next().value);
      await vscode.commands.executeCommand('vscode.diff',vscode.Uri.file(change.path),uri,
        `${repair}: ${path.basename(change.path)}`,{preview:true});
    }
    const apply = russian ? 'Удалить повторы' : 'Remove duplicates';
    const answer = await vscode.window.showInformationMessage(russian ? 'Удалить повторы, показанные в окне предварительного просмотра?' : 'Remove the identical duplicate entries shown in the preview?',apply,russian?'Отмена':'Cancel');
    if (answer !== apply) return;
    validation = await validateContentRepairPlan(plan,dirty());
    if (!validation.valid) { await vscode.window.showWarningMessage(validation.reason); return; }
    const documents = await Promise.all(plan.changes.map(change=>vscode.workspace.openTextDocument(vscode.Uri.file(change.path))));
    validation = await validateContentRepairPlan(plan,dirty());
    if(!validation.valid){await vscode.window.showWarningMessage(validation.reason);return;}
    const edit = new vscode.WorkspaceEdit();
    for (let i=0;i<plan.changes.length;i++) {
      const change = plan.changes[i], document = documents[i];
      if (document.isDirty || document.getText() !== editorRepairText(change.before)) {
        await vscode.window.showWarningMessage(russian?'Файл изменился после предпросмотра. Повторите проверку.':'The file changed after preview. Run the check again.');
        return;
      }
      edit.replace(document.uri,new vscode.Range(document.positionAt(0),document.positionAt(document.getText().length)),editorRepairText(change.after));
    }
    // WorkspaceEdit is undoable and never saves over other open editors.
    if (await vscode.workspace.applyEdit(edit)) void vscode.window.showInformationMessage(russian ? 'Исправление внесено в редактор. Проверьте и сохраните файл.' : 'Repair applied in the editor. Review and save the file.');
  }

  private static loadIssueLabel(code: string): string {
    const labels: Record<string, [string, string]> = {
      'load-error': ['Ошибка загрузки', 'Load error'],
      'file-unreadable': ['Не удалось прочитать файл', 'Could not read the file'],
      'unsafe-path': ['Неподдерживаемый путь', 'Unsupported path'],
      'yaml-invalid': ['Ошибка YAML', 'YAML error'],
      'document-shape': ['Некорректная структура YAML', 'Invalid YAML structure'],
      'event-descriptions-shape': ['EventDescriptions должен быть массивом', 'EventDescriptions must be an array'],
      'entry-shape': ['Некорректная запись EventDescriptions', 'Invalid EventDescriptions entry'],
      'missing-localization-id': ['Не задан LocalizationId', 'Missing LocalizationId'],
      'missing-criteria': ['Не задан Criteria', 'Missing Criteria'],
      'missing-event-description': ['Не задан EventDescription', 'Missing EventDescription'],
      'duplicate-localization-id': ['Одинаковые записи с LocalizationId', 'Identical LocalizationId entries'],
      'conflicting-localization-id': ['Различающиеся записи с одним LocalizationId', 'Conflicting entries with the same LocalizationId'],
      'localization-id-mismatch': ['ID отсутствует в метаданных', 'ID is missing from metadata'],
      'missing-localization': ['Для ID нет текста RU или EN', 'RU or EN text is missing for the ID']
    };
    return labels[code]?.[vscode.env.language.startsWith('ru') ? 0 : 1] ?? code;
  }

  public static setSelectedItem(selectedItem: RuleBaseItem | Table | Macros): void {
    this.selectedItem = selectedItem;
  }

  public static getSelectedItem(): RuleBaseItem | Table | Macros {
    return this.selectedItem;
  }

  public static async refresh(item?: ContentTreeBaseItem): Promise<void> {
    if (item) {
      return vscode.commands.executeCommand(ContentTreeProvider.refreshItemCommand, item);
    }
    return vscode.commands.executeCommand(ContentTreeProvider.refreshTreeCommand);
  }

  public static async selectItem(item: ContentTreeBaseItem): Promise<boolean> {
    return vscode.commands.executeCommand(ContentTreeProvider.onRuleClickCommand, item);
  }


  public static readonly PACKAGES_DIRNAME = 'packages';
  public static readonly ROOT_USERS_CONTENT_UNPACKED_DIRNAME = 'objects';
  public static readonly MACRO_DIRNAME = 'common';

  public static readonly KnowledgebaseTreeId = 'KnowledgebaseTree';

  public static readonly onRuleClickCommand = 'KnowledgebaseTree.onElementSelectionChange';
  public static readonly onTableClickCommand = 'xp.contentTree.onTableSelectionChange';

  public static readonly buildAllCommand = 'xp.contentTree.buildAll';
  public static readonly buildLocalizationsCommand = 'xp.contentTree.buildLocalizations';
  public static readonly buildNormalizationsCommand = 'xp.contentTree.buildNormalizations';
  public static readonly normalizeEventsFromFilesCommand = 'xp.contentTree.normalizeEventsFromFiles';
  public static readonly buildWldCommand = 'xp.contentTree.buildWld';
  public static readonly buildKbPackageCommand = 'KnowledgebaseTree.buildKbPackage';

  public static readonly unpackKbPackageCommand = 'KnowledgebaseTree.unpackKbPackage';
  public static readonly verifyFolderCommand = 'xp.contentTree.verifyFolder';

  public static readonly openKnowledgebaseCommand = 'xp.contentTree.openKnowledgebaseCommand';
  public static readonly createMacroCommand = 'xp.contentTree.createMacroCommand';
  public static readonly createPackageCommand = 'xp.contentTree.createPackageCommand';
  public static readonly createSubFolderCommand = 'xp.contentTree.createSubFolderCommand';
  public static readonly deleteItemCommand = 'xp.contentTree.deleteItemCommand';
  public static readonly duplicateTreeItemCommand = 'xp.contentTree.duplicateItemCommand';
  public static readonly renameItemCommand = 'xp.contentTree.renameItemCommand';

  private static selectedItem: RuleBaseItem | Table | Macros;

  public static readonly refreshTreeCommand = 'xp.contentTree.refreshTree';
  public static readonly refreshItemCommand = 'xp.contentTree.refreshItem';

  private _onDidChangeTreeData: vscode.EventEmitter<ContentTreeBaseItem | undefined> =
    new vscode.EventEmitter<ContentTreeBaseItem | undefined>();
  readonly onDidChangeTreeData: vscode.Event<ContentTreeBaseItem | undefined> =
    this._onDidChangeTreeData.event;
}
