import * as vscode from 'vscode';
import { Log } from '../../extension';
import * as path from 'path';
import * as fs from 'fs';

import { MustacheFormatter } from '../mustacheFormatter';
import { DialogHelper } from '../../helpers/dialogHelper';
import { ContentTreeProvider } from '../contentTree/contentTreeProvider';
import { RuleBaseItem } from '../../models/content/ruleBaseItem';
import { Configuration } from '../../models/configuration';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { ContentHelper } from '../../helpers/contentHelper';
import { RegExpHelper } from '../../helpers/regExpHelper';
import { NameValidator } from '../../models/nameValidator';
import { EditorPanelRegistry } from '../editorPanelRegistry';
import { showWebviewLoading } from '../webviewLoading';

enum CreateType {
  createCorrelation = 'createCorrelation',
  createEnrichment = 'createEnrichment',
  createNormalization = 'createNormalization',
  createAggregation = 'createAggregation'
}

export class CreateRuleViewProvider {
  private readonly editors = new EditorPanelRegistry();
  public static viewId = 'CreateCorrelationView';

  public static showCreateCorrelationViewCommand = 'xp.contentTree.showCreateCorrelationView';
  public static showCreateEnrichmentViewCommand = 'xp.contentTree.showCreateEnrichmentView';
  public static showCreateNormalizationViewCommand = 'xp.contentTree.showCreateNormalizationView';
  public static showCreateAggregationViewCommand = 'xp.contentTree.showCreateAggregationView';

  private constructor(
    private readonly config: Configuration,
    private readonly formatter: MustacheFormatter
  ) {}

  public static async init(config: Configuration): Promise<void> {
    // Форма создания корреляции.
    const createCorrelationTemplateFilePath = path.join(
      config.getExtensionPath(),
      'client',
      'templates',
      'CreateRule.html'
    );
    const createCorrelationTemplateContent = await FileSystemHelper.readContentFile(
      createCorrelationTemplateFilePath
    );

    const createViewProvider = new CreateRuleViewProvider(
      config,
      new MustacheFormatter(createCorrelationTemplateContent)
    );
    config.getContext().subscriptions.push(createViewProvider.editors);

    config.getContext().subscriptions.push(
      vscode.commands.registerCommand(
        CreateRuleViewProvider.showCreateCorrelationViewCommand,
        async (selectedItem: RuleBaseItem) => {
          const parentFullPath = selectedItem.getDirectoryPath();
          return createViewProvider.showCreateCorrelationView(parentFullPath);
        }
      )
    );

    config.getContext().subscriptions.push(
      vscode.commands.registerCommand(
        CreateRuleViewProvider.showCreateEnrichmentViewCommand,
        async (selectedItem: RuleBaseItem) => {
          const parentFullPath = selectedItem.getDirectoryPath();
          return createViewProvider.showCreateEnrichmentView(parentFullPath);
        }
      )
    );

    config.getContext().subscriptions.push(
      vscode.commands.registerCommand(
        CreateRuleViewProvider.showCreateNormalizationViewCommand,
        async (selectedItem: RuleBaseItem) => {
          const parentFullPath = selectedItem.getDirectoryPath();
          return createViewProvider.showCreateNormalizationView(parentFullPath);
        }
      )
    );

    config.getContext().subscriptions.push(
      vscode.commands.registerCommand(
        CreateRuleViewProvider.showCreateAggregationViewCommand,
        async (selectedItem: RuleBaseItem) => {
          const parentFullPath = selectedItem.getDirectoryPath();
          return createViewProvider.showCreateAggregationView(parentFullPath);
        }
      )
    );
  }

  public showCreateCorrelationView(ruleFullPath: string): void {
    const templateNames = ContentHelper.getTemplateNames(
      this.config,
      ContentHelper.CORRELATIONS_DIRECTORY_NAME
    );

    this.showCreateRuleView(
      this.config.getMessage('View.CreateRule.CreateCorrelationTitle'),
      CreateType.createCorrelation,
      this.config.getMessage('View.CreateRule.CreateCorrelationHeader'),
      ruleFullPath,
      templateNames
    );
  }

  public showCreateEnrichmentView(ruleFullPath: string): void {
    const templateNames = ContentHelper.getTemplateNames(
      this.config,
      ContentHelper.ENRICHMENTS_DIRECTORY_NAME
    );

    this.showCreateRuleView(
      this.config.getMessage('View.CreateRule.CreateEnrichmentTitle'),
      CreateType.createEnrichment,
      this.config.getMessage('View.CreateRule.CreateEnrichmentHeader'),
      ruleFullPath,
      templateNames
    );
  }

  public showCreateNormalizationView(ruleFullPath: string): void {
    const templateNames = ContentHelper.getTemplateNames(
      this.config,
      ContentHelper.NORMALIZATIONS_DIRECTORY_NAME
    );

    this.showCreateRuleView(
      this.config.getMessage('View.CreateRule.CreateNormalizationTitle'),
      CreateType.createNormalization,
      this.config.getMessage('View.CreateRule.CreateNormalizationHeader'),
      ruleFullPath,
      templateNames
    );
  }

  public showCreateAggregationView(ruleFullPath: string): void {
    const templateNames = ContentHelper.getTemplateNames(
      this.config,
      ContentHelper.AGGREGATIONS_DIRECTORY_NAME
    );

    this.showCreateRuleView(
      this.config.getMessage('View.CreateRule.CreateAggregationTitle'),
      CreateType.createAggregation,
      this.config.getMessage('View.CreateRule.CreateAggregationHeader'),
      ruleFullPath,
      templateNames
    );
  }

  /**
   * Создает вьюшку с нужными настройками под тип правила.
   * @param viewTitle
   * @param commandName
   * @param ruleTypeLocalization название типа правила в родительном падеже
   * @param ruleFullPath
   * @returns
   */
  private showCreateRuleView(
    viewTitle: string,
    commandName: string,
    createNewRule: string,
    ruleFullPath: string,
    templateNames?: string[]
  ) {
    return this.editors.show(path.join(ruleFullPath, '.create-' + commandName), async () => {
      const editor = new CreateRuleViewProvider(this.config, this.formatter);
      editor.openCreateRuleView(viewTitle, commandName, createNewRule, ruleFullPath, templateNames);
      return editor.view;
    });
  }

  private openCreateRuleView(
    viewTitle: string, commandName: string, createNewRule: string,
    ruleFullPath: string, templateNames?: string[]
  ) {
    // Создать и показать панель.
    this.view = vscode.window.createWebviewPanel(
      CreateRuleViewProvider.viewId,
      viewTitle,
      vscode.ViewColumn.One,
      { retainContextWhenHidden: true }
    );
    showWebviewLoading(this.view);

    this.view.webview.options = {
      enableScripts: true
    };

    this.view.webview.onDidReceiveMessage(this.receiveMessageFromWebView, this);
    this.view.onDidDispose(() => { this.view = undefined; });

    const resourcesUri = this.config.getExtensionUri();
    const extensionBaseUri = this.view.webview.asWebviewUri(resourcesUri);
    try {
      const templateDefaultContent = {
        ruleFullPath: ruleFullPath,
        commandName: commandName,

        CreateNewRule: createNewRule,
        NameLabel: this.config.getMessage('View.CreateRule.NameLabel'),
        Template: this.config.getMessage('View.CreateRule.Template'),
        Create: this.config.getMessage('Create'),
        NameHint: this.config.getMessage('View.CreateRule.NameHint'),
        Creating: this.config.getMessage('View.CreateRule.Creating'),

        extensionBaseUri: extensionBaseUri,
        templateNames: templateNames
      };

      const htmlContent = this.formatter.format(templateDefaultContent);
      this.view.webview.html = htmlContent;
    } catch (error) {
      DialogHelper.showError(this.config.getMessage('View.CreateRule.Message.DisplayFailed'), error);
    }
  }

  // Функция добавляет defaultFolder к parentPath, если последний является путем к пакету
  private getPath(parentPath: string, defaultFolder: string): string {
    // Магическая функция получения декартового произведения
    const cartesian = (...args) =>
      args.reduce((root, packs) =>
        root.flatMap((root) => packs.map((pack) => [root, pack].flat()))
      );
    const packages = this.config.getPackages();
    const packageRoots = this.config.getContentRoots();
    // Получаем векторное произведение массивов
    const array = cartesian(packageRoots, packages);
    // Объединяем элементы массивов в пути
    const packagesPaths = array.map((arr) => path.join.apply(null, arr));
    // Если текущий путь есть в списке, значит происходит создание через контекстное меню пакета
    return packagesPaths.includes(parentPath) ? path.join(parentPath, defaultFolder) : parentPath;
  }

  async receiveMessageFromWebView(message: any): Promise<void> {
    if (this.isCreating) return;
    this.isCreating = true;
    try {
      await this.createRuleFromMessage(message);
    } catch (error) {
      DialogHelper.showError(this.config.getMessage('View.CreateRule.Message.CreationFailed'), error);
    } finally {
      this.isCreating = false;
      await this.view?.webview.postMessage({ command: 'CreateRule.createFinished' });
    }
  }

  private async createRuleFromMessage(message: any): Promise<void> {
    // Парсим и проверяем полученные параметры.
    const parsed = this.parseMessageFromFrontEnd(message);
    if (!parsed) return;
    const [ruleName, templateName, ruleParentPath] = parsed;

    if (!ruleName) {
      DialogHelper.showError(this.config.getMessage('EmptyName'));
      return;
    }

    if (!templateName) {
      DialogHelper.showError(
        this.config.getMessage('View.CreateRule.Message.TemplateRequired')
      );
      return;
    }

    if (!fs.existsSync(ruleParentPath)) {
      DialogHelper.showError(
        this.config.getMessage('View.CreateRule.Message.ParentMissing')
      );
      return;
    }

    // Валидация на допустимые символы.
    const validationResult = NameValidator.validate(ruleName, this.config, ruleParentPath);
    if (validationResult) {
      DialogHelper.showError(validationResult);
      return;
    }

    // Проверка пути родительской директории и директории корреляции.
    const directories = {
      [CreateType.createCorrelation]: ContentHelper.CORRELATIONS_DIRECTORY_NAME,
      [CreateType.createEnrichment]: ContentHelper.ENRICHMENTS_DIRECTORY_NAME,
      [CreateType.createNormalization]: ContentHelper.NORMALIZATIONS_DIRECTORY_NAME,
      [CreateType.createAggregation]: ContentHelper.AGGREGATIONS_DIRECTORY_NAME
    };
    if (!directories[message.command]) return;
    const ruleFullPath = RuleBaseItem.getRuleDirectoryPath(
      this.getPath(ruleParentPath, directories[message.command]), ruleName
    );
    if (fs.existsSync(ruleFullPath)) {
      DialogHelper.showError(this.config.getMessage('View.CreateRule.Message.AlreadyExists', ruleName));
      return;
    }
    // Reserve the directory exclusively (like Create macros): a rule that appeared meanwhile
    // (another window, git pull) must not be overwritten by the template, ObjectId included.
    try {
      await fs.promises.mkdir(path.dirname(ruleFullPath), { recursive: true });
      await fs.promises.mkdir(ruleFullPath);
    } catch (error) {
      if (error.code === 'EEXIST') {
        DialogHelper.showError(this.config.getMessage('View.CreateRule.Message.AlreadyExists', ruleName));
        return;
      }
      throw error;
    }

    // Создаем шаблон нужного правила.
    let rule: RuleBaseItem;
    try {
      switch (message.command) {
        case CreateType.createCorrelation: {
          rule = await ContentHelper.createCorrelationFromTemplate(
            ruleName,
            templateName,
            this.config
          );
          const newRuleFullPath = this.getPath(
            ruleParentPath,
            ContentHelper.CORRELATIONS_DIRECTORY_NAME
          );
          await rule.save(newRuleFullPath);
          break;
        }
        case CreateType.createEnrichment: {
          rule = await ContentHelper.createEnrichmentFromTemplate(
            ruleName,
            templateName,
            this.config
          );
          const newRuleFullPath = this.getPath(
            ruleParentPath,
            ContentHelper.ENRICHMENTS_DIRECTORY_NAME
          );
          await rule.save(newRuleFullPath);
          break;
        }
        case CreateType.createNormalization: {
          rule = await ContentHelper.createNormalizationFromTemplate(
            ruleName,
            templateName,
            this.config
          );
          const newRuleFullPath = this.getPath(
            ruleParentPath,
            ContentHelper.NORMALIZATIONS_DIRECTORY_NAME
          );
          await rule.save(newRuleFullPath);
          break;
        }
        case CreateType.createAggregation: {
          rule = await ContentHelper.createAggregationFromTemplate(
            ruleName,
            templateName,
            this.config
          );
          const newRuleFullPath = this.getPath(
            ruleParentPath,
            ContentHelper.AGGREGATIONS_DIRECTORY_NAME
          );
          await rule.save(newRuleFullPath);
          break;
        }
      }
    } catch (error) {
      // Release the reservation only if nothing was written into it.
      await fs.promises.rmdir(ruleFullPath).catch(() => undefined);
      DialogHelper.showError(this.config.getMessage('View.CreateRule.Message.SaveFailed', ruleName), error);
      return;
    } finally {
      await ContentHelper.releaseTemplateScratch(rule).catch(error => Log.warn('Template scratch cleanup failed', error));
    }

    // Обновить дерево и открыть в редакторе созданную корреляцию.
    await vscode.commands.executeCommand(ContentTreeProvider.refreshTreeCommand);
    await ContentTreeProvider.selectItem(rule);

    DialogHelper.showInfo(this.config.getMessage('View.CreateRule.Message.RuleCreated', ruleName));
    this.view?.dispose();
  }

  private parseMessageFromFrontEnd(message: any): [string, string, string] | undefined {
    if (typeof message?.rule?.Name !== 'string' || typeof message.rule.Path !== 'string') {
      DialogHelper.showError(this.config.getMessage('EmptyName'));
      return;
    }
    // Проверка имени корреляции.
    let ruleName = message.rule.Name as string;
    ruleName = ruleName.trim();

    // Проверка пути родительской директории и директории корреляции.
    const ruleParentPath = message.rule.Path;
    const validationResult = NameValidator.validate(ruleName, this.config, ruleParentPath);
    if (validationResult) {
      DialogHelper.showError(validationResult);
      return;
    }

    // Имя шаблона.
    const templateType = message.rule.TemplateType;

    return [ruleName, templateType, ruleParentPath];
  }

  private view: vscode.WebviewPanel;
  private isCreating = false;
}
