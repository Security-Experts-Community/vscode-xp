import { ContentFileAdmission } from '../../helpers/contentFileAdmission';
import * as fs from 'fs';
import * as vscode from 'vscode';
import * as path from 'path';

import { DialogHelper } from '../../helpers/dialogHelper';
import { MustacheFormatter } from '../mustacheFormatter';
import { Localization, LocalizationExample } from '../../models/content/localization';
import { Macros } from '../../models/content/macros';
import { RuleBaseItem } from '../../models/content/ruleBaseItem';
import { Configuration } from '../../models/configuration';
import { StringHelper } from '../../helpers/stringHelper';
import { XpException } from '../../models/xpException';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { JsHelper } from '../../helpers/jsHelper';
import { ContentHelper } from '../../helpers/contentHelper';
import { CheckLocalizationCommand } from './checkLocalizationsCommand';
import { CommandHelper } from '../../helpers/commandHelper';
import { TestHelper } from '../../helpers/testHelper';
import { EditorDocumentSession } from '../editorDocumentSession';
import { EditorPanelRegistry } from '../editorPanelRegistry';
import { reloadRuleEditorModel } from '../reloadRuleEditorModel';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import {withContentActionTarget} from '../contentTree/contentActions';
import { TaxonomyHelper } from '../../helpers/taxonomyHelper';
import { inspectLocalizationDraft, LocalizationQuickCheckIssue } from '../../models/localization/localizationQuickCheck';
import { showWebviewLoading } from '../webviewLoading';
import { handleSourceFileMessage, ruleSourceFiles, sourceFileButtons, sourceFileHint } from '../../helpers/ruleCodeToggle';

/** Examples describe the templates they were checked with; other templates make them stale. */
const localizationTemplatesKey = (rule: RuleBaseItem): string => JSON.stringify(rule.getLocalizations().map(localization => [
  localization.getLocalizationId(), localization.getCriteria(),
  localization.getRuLocalizationText(), localization.getEnLocalizationText()]));

async function reloadKeepingCurrentExamples(rule: RuleBaseItem): Promise<void> {
  const before = localizationTemplatesKey(rule);
  await reloadRuleEditorModel(rule, true);
  if (localizationTemplatesKey(rule) !== before) rule.setLocalizationExamples([]);
}

export class LocalizationEditorViewProvider {
  public static readonly viewId = 'LocalizationView';
  public static provider: LocalizationEditorViewProvider;

  private view?: vscode.WebviewPanel;
  private rule: RuleBaseItem;
  private readonly editors = new EditorPanelRegistry();
  private session?: EditorDocumentSession;
  private activeCommands = 0;
  private activeEditor?: { editor: LocalizationEditorViewProvider };
  private opening?: Promise<void>;
  private readonly children = new Map<string, LocalizationEditorViewProvider>();
  private readonly previewPaths = new WeakMap<RuleBaseItem, string>();
  private checkRequest?: { message: any; document?: string; version?: number; invalidated?: boolean };
  private clientDocument?: string;
  private clientVersion?: number;
  private checkBusy = false;
  private queuedCheck?: { message: any; action: () => Promise<void> };
  private reloadGeneration = 0;

  constructor(
    private readonly config: Configuration,
    private readonly templatePath: string
  ) {}

  public static init(config: Configuration): void {
    const templateFilePath = path.join(
      config.getExtensionPath(),
      'client',
      'templates',
      'LocalizationEditor.html'
    );

    LocalizationEditorViewProvider.provider = new LocalizationEditorViewProvider(
      config,
      templateFilePath
    );
    config.getContext().subscriptions.push(LocalizationEditorViewProvider.provider.editors);

    config
      .getContext()
      .subscriptions.push(
        vscode.commands.registerCommand(
          LocalizationEditorViewProvider.showLocalizationEditorCommand,
          withContentActionTarget(LocalizationEditorViewProvider.showLocalizationEditorCommand,async (rule: RuleBaseItem) =>
            LocalizationEditorViewProvider.provider.showLocalizationEditor(rule))
        )
      );
  }

  public static showLocalizationEditorCommand = 'LocalizationView.showLocalizationEditor';
  public async showLocalizationEditor(rule: RuleBaseItem, keepTmpFiles = false): Promise<void> {
    if (keepTmpFiles) {
      this.view?.reveal();
      if (this.checkRequest) {
        const message = this.checkRequest.message;
        if (this.isLocalizationCheckCurrent(message)) await this.view?.webview.postMessage({
          command: 'LocalizationCheck.examples', requestId: message.requestId,
          examples: this.rule.getLocalizationExamples().map(example => this.getExampleViewModel(example))
        });
        return;
      }
      if (this.view && !this.session?.hasUnsavedEdits()) await this.updateView();
      return;
    }
    let file = rule.getDirectoryPath() ? rule.getFilePath() : this.previewPaths.get(rule);
    if (!file) { file = path.join(this.config.getRandTmpSubDirectoryPath(), 'preview'); this.previewPaths.set(rule, file); }
    const key = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
    const existing = this.children.get(key);
    if (existing && this.activeEditor?.editor !== existing) this.activeEditor = { editor: existing };
    return this.editors.show(file, async () => {
      const editor = new LocalizationEditorViewProvider(this.config, this.templatePath);
      this.activeEditor = { editor };
      this.children.set(key, editor);
      const forget = () => {
        if (this.children.get(key) === editor) this.children.delete(key);
        if (this.activeEditor?.editor === editor) this.activeEditor = undefined;
      };
      editor.opening = reloadKeepingCurrentExamples(rule).then(() => editor.openLocalizationEditor(rule));
      try {
        await editor.opening;
        editor.view?.onDidDispose(forget);
        return editor.view;
      } finally {
        editor.opening = undefined;
        if (!editor.view) forget();
      }
    });
  }

  private async openLocalizationEditor(rule: RuleBaseItem): Promise<void> {
    // Если открыта еще одна локализация, то закрываем ее перед открытием новой.
    if (this.view) {
      this.view.dispose();
      this.view = undefined;
    }

    this.rule = rule;

    // Сохраняем директорию для временных файлов, которая будет единая для вьюшки.
      this.tmpFilesPath = this.config.getRandTmpSubDirectoryPath();
      await fs.promises.mkdir(this.tmpFilesPath, { recursive: true });

    try {
      // Создать и показать панель.
      const title = this.config.getMessage('View.Localization.Title', rule.getName());
      this.view = vscode.window.createWebviewPanel(
        LocalizationEditorViewProvider.viewId,
        title,
        vscode.ViewColumn.One,
        {
          retainContextWhenHidden: true,
          enableFindWidget: true
        }
      );
      showWebviewLoading(this.view);

      this.view.onDidDispose(async (e: void) => {
        this.view = undefined;
        this.checkRequest = undefined;
        this.queuedCheck = undefined;
        this.session?.dispose();
        if (!this.activeCommands) await FileSystemHelper.recursivelyDeleteDirectory(this.tmpFilesPath);
      }, this);

      this.view.webview.options = {
        enableScripts: true
      };

      if (rule.getDirectoryPath()) {
        const session = await EditorDocumentSession.create(rule.getDirectoryPath(), async () => {
          await reloadKeepingCurrentExamples(this.rule);
          await this.updateView(true);
        }, message => this.view?.webview.postMessage(message) ?? Promise.resolve(false), { ignoreSourceChanges: true });
        if (!this.view) {
          session.dispose();
          return;
        }
        this.session = session;
      }
      this.view.webview.onDidReceiveMessage(this.receiveMessageFromWebView, this);
      await this.updateView();
    } catch (error) {
      this.view?.dispose();
      ExceptionHelper.show(error, `Не удалось отобразить правила локализации`);
    }
  }

  /**
   * Обновляем состояние правила и его визуализацию, если оно изменилось. Нельзя обновить одно правило другим, проверяется совпадение имен правил.
   * @param newRule новое состояние правила
   * @returns было ли обновлено правило
   */
  public async updateRule(newRule: RuleBaseItem): Promise<boolean> {
    if (this.view && this.rule && this.rule.getFilePath() === newRule.getFilePath() &&
      !this.session?.hasUnsavedEdits()) {
      // Сохраняем текущий статус правила
      const prevIcon = this.rule.iconPath;
      newRule.iconPath = prevIcon;

      // Сохраняем примеры локализаций только для тех же шаблонов и критериев: после правки
      // старые примеры (в том числе «проблемные») больше не описывают текущие тексты.
      if (localizationTemplatesKey(this.rule) === localizationTemplatesKey(newRule))
        newRule.setLocalizationExamples(this.rule.getLocalizationExamples());

      this.rule = newRule;
      if (this.view) {
        this.updateView();
      }
      return true;
    }

    return false;
  }

  /**
   * Обновляем визуализацию правила
   */
  public async updateView(forceReload = false): Promise<void> {
    const localizations = this.rule.getLocalizations();

    const plainLocalizations = localizations.map((loc) => {
      const locId = loc.getLocalizationId();
      if (!locId) {
        throw new XpException('Не задан LocalizationId');
      }

      const criteria = loc.getCriteria();
      if (!criteria) {
        throw new XpException(
          `Критерий для правила локализации не задан: LocalizationId = ${locId}`
        );
      }

      const ruLocalizationText = loc.getRuLocalizationText() ?? '';
      const enLocalizationText = loc.getEnLocalizationText() ?? '';

      return {
        Criteria: criteria,
        LocalizationId: locId,
        RuLocalization: ruLocalizationText,
        EnLocalization: enLocalizationText,
        // A missing translation is an editable draft, not an optimistic disk conflict.
        IsDraft: !ruLocalizationText.trim() && !enLocalizationText.trim()
      };
    });

    const resourcesUri = this.config.getExtensionUri();
    const extensionBaseUri = this.view.webview.asWebviewUri(resourcesUri);

    const locExamples = this.rule.getLocalizationExamples();

    let ruDescription = this.rule.getRuDescription();
    ruDescription = ruDescription || '';

    let enDescription = this.rule.getEnDescription();
    enDescription = enDescription || '';

    const templatePlainObject = {
      Language: vscode.env.language.startsWith('ru') ? 'ru' : 'en',
      RuleName: this.rule.getName(),
      RuDescription: ruDescription,
      EnDescription: enDescription,
      Localizations: plainLocalizations,
      ExtensionBaseUri: extensionBaseUri,
      LocalizationExamples: locExamples.map((example) => this.getExampleViewModel(example)),
      LocalizationExamplesEventsCount: locExamples.reduce(
        (eventsCount, example) => eventsCount + example.eventsCount,
        0
      ),
      IsLocalizableRule: ContentHelper.isLocalizableRule(this.rule),
      SourceFiles: sourceFileButtons(ruleSourceFiles(this.rule), ['metainfo', 'i18n_ru', 'i18n_en', 'rule']).map(file => ({ Id: file.id, Label: file.label, Filename: file.filename })),
      SourceFileHint: sourceFileHint(),
      SourceFilesLabel: vscode.env.language.startsWith('ru') ? 'Исходные файлы' : 'Source files',
      IsTestedLocalizationsRule: TestHelper.isTestedLocalizationsRule(this.rule),
      DefaultLocalizationCriteria: await ContentHelper.getDefaultLocalizationCriteria(this.rule),

      Locale: {
        CheckLocalizations: this.config.getMessage('View.Localization.CheckLocalizations'),
        SaveAndCheck: this.config.getMessage('View.Localization.SaveAndCheck'),
        SaveAndCheckHint: this.config.getMessage('View.Localization.SaveAndCheckHint'),
        UnknownTaxonomyField: this.config.getMessage('View.Localization.UnknownTaxonomyField'),
        RuOnly: this.config.getMessage('View.Localization.RuOnly'),
        EnOnly: this.config.getMessage('View.Localization.EnOnly'),
        CheckResults: this.config.getMessage('View.Localization.CheckResults'),
        StaticChecks: this.config.getMessage('View.Localization.StaticChecks'),
        CheckCounts: this.config.getMessage('View.Localization.CheckCounts'),
        RuntimeChecks: this.config.getMessage('View.Localization.RuntimeChecks'),
        CheckRunning: this.config.getMessage('View.Localization.CheckRunning'),
        CheckStale: this.config.getMessage('View.Localization.CheckStale'),
        NoQuickIssues: this.config.getMessage('View.Localization.NoQuickIssues'),
        CheckIncomplete: this.config.getMessage('View.Localization.CheckIncomplete'),
        SaveQueued: this.config.getMessage('View.Localization.SaveQueued'),
        Error: this.config.getMessage('View.Localization.Error'),
        Warning: this.config.getMessage('View.Localization.Warning'),
        DescriptionTarget: this.config.getMessage('View.Localization.DescriptionTarget'),
        CriterionTarget: this.config.getMessage('View.Localization.CriterionTarget'),
        RuntimePassed: this.config.getMessage('View.Localization.RuntimePassed'),
        RuntimeFailed: this.config.getMessage('View.Localization.RuntimeFailed'),
        RuntimeWarning: this.config.getMessage('View.Localization.RuntimeWarning'),
        RuntimeUnavailable: this.config.getMessage('View.Localization.RuntimeUnavailable'),
        RuntimeCancelled: this.config.getMessage('View.Localization.RuntimeCancelled'),
        RuntimeMessagesOmitted: this.config.getMessage('View.Localization.RuntimeMessagesOmitted'),
        Unsaved: this.config.getMessage('View.EditorSync.Unsaved'),
        TemplateRU: this.config.getMessage('View.Localization.TemplateRU'),
        TemplateEN: this.config.getMessage('View.Localization.TemplateEN'),
        EmptyTemplatesDraft: this.config.getMessage('View.Localization.EmptyTemplatesDraft'),
        AddLocalization: this.config.getMessage('View.Localization.AddLocalization'),
        DeleteLocalization: this.config.getMessage('View.Localization.DeleteLocalization'),
        Description: this.config.getMessage('View.Localization.Description'),
        LocalizationCriteria: this.config.getMessage('View.Localization.LocalizationCriteria'),
        Criteria: this.config.getMessage('View.Localization.Criteria'),
        LocalizationExamples: this.config.getMessage('View.Localization.LocalizationExamples'),
        EventsCount: this.config.getMessage('View.Localization.EventsCount'),
        Save: this.config.getMessage('Save')
      }
    };

    // Подгружаем шаблон и шаблонизируем данные.
    const template = (await fs.promises.readFile(this.templatePath)).toString();
    const formatter = new MustacheFormatter(template);
    const htmlContent = formatter.format(templatePlainObject);

    if (!this.view) return;
    if (this.session?.hasUnsavedEdits()) {
      // A fresh edit arriving during the reload's awaits must not be silently
      // acknowledged by EditorSync.reloaded after skipping the DOM replacement.
      if (forceReload) throw new XpException(this.config.getMessage('View.EditorSync.Conflict'));
      return;
    }
    // VS Code ignores assignments equal to the last webview.html string. DOM
    // edits do not change that string, so an explicit discard must make the
    // saved document distinct even when none of its backing bytes changed.
    if (forceReload) this.reloadGeneration++;
    this.view.webview.html = `${htmlContent}\n<!-- xp-localization-reload:${this.reloadGeneration} -->`;
  }

  /**
   * Готовит пример локализации к отображению: текст делится на части, проблемные части подсвечиваются.
   * Сам текст локализации при этом не меняется.
   */
  private getExampleViewModel(example: LocalizationExample) {
    const localizations = this.rule.getLocalizations();
    const getTextParts = (language: 'ru'|'en', templates: string[], text: string) => {
      const diagnostic = example.inspection?.diagnostics.find(value => value.language === language);
      if (example.inspection && (!diagnostic || diagnostic.status === 'sdk-error' ||
        diagnostic.status === 'missing-text' && !diagnostic.localizationId && diagnostic.renderedText === undefined))
        return [{text:text || this.config.getMessage('View.Localization.UnavailableRenderedValue'),isProblem:true}];
      const isDefaultLocalization = example.inspection ? diagnostic?.status === 'fallback' : TestHelper.isDefaultLocalization(text);
      if (isDefaultLocalization || !text?.trim() || diagnostic && diagnostic.status !== 'selected') {
        return [{ text: text || this.config.getMessage('View.Localization.EmptyRenderedValue'), isProblem: true }];
      }
      const selected = diagnostic?.localizationId && localizations.filter(value => value.getLocalizationId() === diagnostic.localizationId);
      if (selected && selected.length === 1) templates = [language === 'ru' ? selected[0].getRuLocalizationText() : selected[0].getEnLocalizationText()];

      return TestHelper.splitLocalizationTextByEmptyFields(
        templates,
        text,
        diagnostic?.missingFields ?? example.emptyFields
      ).map((textPart) => ({ text: textPart.text, isProblem: textPart.isEmptyField }));
    };

    return {
      eventsCount: example.eventsCount,
      ruTextParts: getTextParts(
        'ru',
        localizations.map((l) => l.getRuLocalizationText()),
        example.ruText
      ),
      enTextParts: getTextParts(
        'en',
        localizations.map((l) => l.getEnLocalizationText()),
        example.enText
      )
    };
  }

  async receiveMessageFromWebView(message: any): Promise<void> {
    if (!this.rule) {
      const active = this.activeEditor;
      if (!active) return;
      const { editor } = active;
      await editor.opening;
      if (this.activeEditor === active && editor.view) return editor.receiveMessageFromWebView(message);
      return;
    }
    if (!this.view) return;
    if (['EditorSync.ready', 'EditorSync.state'].includes(message?.command)) {
      if (message.command === 'EditorSync.ready' || message.document === this.clientDocument) {
        this.clientDocument = message.document;
        this.clientVersion = message.version;
      }
    }
    if (await this.session?.handleMessage(message)) return;
    if (this.rule && await handleSourceFileMessage(message, ruleSourceFiles(this.rule))) return;
    this.activeCommands++;
    try {
    switch (message.command) {
      case 'buildLocalizations': {
        await this.runLocalizationCheck(message, async () => {
          let executed = false;
          let failure: { error: unknown } | undefined;
          const command = new CheckLocalizationCommand(this, {
            config: this.config, rule: this.rule, tmpDirPath: this.tmpFilesPath, message
          });
          await CommandHelper.singleExecutionCommand({ execute: async () => {
            executed = true;
            try { await command.execute(); }
            catch (error) { failure = { error }; }
          } });
          if (failure) throw failure.error;
          if (!executed) await this.reportLocalizationRuntime(message, {
            status: 'unavailable', messages: [this.config.getMessage('WaitForCommandToFinishExecuting')]
          });
        });
        break;
      }

      case 'quickCheckLocalizations':
      case 'saveAndQuickCheckLocalizations':
      case 'saveLocalizations': {
        await this.runLocalizationCheck(message, async () => {
          const saving = message.command !== 'quickCheckLocalizations';
          if (saving && !await this.saveLocalization(message.localizations, false, message))
            throw new XpException(this.config.getMessage('View.Localization.SaveRejected'));
          await this.quickCheckLocalization(message.localizations, message, { saved: saving });
        });
        break;
      }
    }
    } finally {
      this.activeCommands--;
      if (!this.view && !this.activeCommands)
        await FileSystemHelper.recursivelyDeleteDirectory(this.tmpFilesPath);
    }
  }

  /** Checks inspect a snapshot of this form; they never acknowledge or rewrite a draft. */
  public isLocalizationCheckCurrent(message: any): boolean {
    const request = this.checkRequest;
    return !!this.view && !!request && request.message === message && !request.invalidated &&
      (!request.document || request.document === this.clientDocument && request.version === this.clientVersion);
  }

  public invalidateLocalizationCheck(message: any): void {
    if (this.checkRequest && this.checkRequest.message === message) this.checkRequest.invalidated = true;
  }

  private async runLocalizationCheck(message: any, action: () => Promise<void>): Promise<void> {
    if (!this.view) return;
    if (this.checkBusy) {
      const active = this.checkRequest;
      const queued = this.queuedCheck?.message;
      if ([active?.message, queued].some(other => other && other.requestId === message.requestId &&
        other.editorDocument === message.editorDocument)) return;
      const saving = message.command === 'saveLocalizations' || message.command === 'saveAndQuickCheckLocalizations' ||
        message.command === 'buildLocalizations';
      // Each accepted click carries its own EditorSync version and disk revision.
      // Keep the latest explicit save from the same page while the SDK drains.
      if (saving && active?.document && message.editorDocument === active.document &&
        message.editorDocument === this.clientDocument && message.editorVersion <= this.clientVersion &&
        message.editorVersion > (queued?.editorVersion ?? active.version)) {
        this.queuedCheck = { message, action };
        return;
      }
      if (!message.requestId || (message.editorDocument && message.editorDocument !== this.clientDocument)) return;
      await this.postCheckMessage({ command: 'LocalizationCheck.error', requestId: message.requestId,
        text: this.config.getMessage('WaitForCommandToFinishExecuting') });
      await this.postCheckMessage({ command: 'LocalizationCheck.finished', requestId: message.requestId, stale: false });
      return;
    }
    this.checkBusy = true;
    try {
      let next: { message: any; action: () => Promise<void> } | undefined = { message, action };
      while (next && this.view) {
        const { message, action } = next;
        const document = message.editorDocument;
        this.checkRequest = { message, document, version: message.editorVersion };
        const belongsToPage = () => this.view && (!document || document === this.clientDocument);
        try {
          const sent = await this.postCheckMessage({ command: 'LocalizationCheck.started', requestId: message.requestId });
          // A newer unsaved edit does not cancel the user's previous explicit Save.
          // EditorSync acknowledges only the saved snapshot's original version.
          if (sent && belongsToPage()) await action();
        } catch (error) {
          if (this.isLocalizationCheckCurrent(message)) await this.postCheckMessage({
            command: 'LocalizationCheck.error', requestId: message.requestId, text: error instanceof Error ? error.message : String(error)
          });
        } finally {
          const stale = !this.isLocalizationCheckCurrent(message);
          await this.postCheckMessage({
            command: 'LocalizationCheck.finished', requestId: message.requestId, stale
          });
        }
        next = this.queuedCheck;
        this.queuedCheck = undefined;
      }
    } finally {
      this.checkRequest = this.queuedCheck = undefined;
      this.checkBusy = false;
    }
  }

  private async postCheckMessage(message: unknown): Promise<boolean> {
    try { return (await this.view?.webview.postMessage(message)) !== false && !!this.view; }
    catch { return false; }
  }

  public async quickCheckLocalization(localization: any, message?: any, options?: { saved?: boolean }):
    Promise<{ issues: LocalizationQuickCheckIssue[]; stale?: boolean; complete?: boolean }> {
    if (!this.view || (!options?.saved && !this.isLocalizationCheckCurrent(message))) return { issues: [], stale: true };
    let taxonomy: Record<string, { type?: string }> | undefined;
    let taxonomyError: string | undefined;
    try {
      taxonomy = await TaxonomyHelper.getTaxonomySignaturesPlain(this.config);
      if (!taxonomy || typeof taxonomy !== 'object' || Array.isArray(taxonomy)) throw new Error('Invalid taxonomy object');
    }
    catch { taxonomy = undefined; taxonomyError = this.config.getMessage('View.Localization.TaxonomyUnavailable'); }
    if (!this.view || (!options?.saved && !this.isLocalizationCheckCurrent(message))) return { issues: [], stale: true };
    const result = inspectLocalizationDraft(localization, {
      language: vscode.env.language, taxonomy, localizable: ContentHelper.isLocalizableRule(this.rule)
    });
    if (taxonomyError) {
      result.complete = false;
      result.issues.push({ code: 'taxonomy-unavailable', severity: 'warning', target: 'description', message: taxonomyError });
    }
    if (!this.isLocalizationCheckCurrent(message)) return { ...result, stale: true };
    await this.view?.webview.postMessage({ command: 'LocalizationCheck.result', requestId: message.requestId,
      issues: result.issues, checkedEntries: result.checkedEntries, complete: result.complete });
    return result;
  }

  public async reportLocalizationRuntime(message: any, result: {
    status: 'passed' | 'warning' | 'failed' | 'unavailable' | 'cancelled'; messages: string[];
    /** Messages that are warnings even in a failed run, and neutral notes (shown without a colour). */
    warnings?: string[]; notes?: string[];
    issues?: LocalizationQuickCheckIssue[];
  }): Promise<void> {
    if (this.isLocalizationCheckCurrent(message)) await this.view?.webview.postMessage({
      command: 'LocalizationCheck.runtime', requestId: message.requestId, ...result
    });
  }

  public async saveLocalization(localization: any, informUser: boolean, message?: unknown): Promise<boolean> {
    const admission = this.session ? new ContentFileAdmission() : undefined;
    const action = async () => { await this.saveLocalizationCore(localization, admission); return true; };
    const saved = this.session ? await this.session.write(message, action, true, false, undefined, undefined, admission) : await action();
    if (saved && informUser) DialogHelper.showInfo(this.config.getMessage('View.Dialogs.LocalizationsSaved', this.rule.getName()));
    return saved;
  }

  private async saveLocalizationCore(localization: any, admission?: ContentFileAdmission): Promise<void> {
    // Получаем описание на русском
    let ruDescription = localization.RuDescription as string;
    ruDescription = ruDescription.trim();

    // Получаем описание на английском
    let enDescription = localization.EnDescription as string;
    enDescription = enDescription.trim();

    // Получаем нужные данные из вебвью и тримим их.
    const criteria = (localization.Criteria as string[]).map((c) => c.trim());
    const ruLocalizations = (localization.RuLocalizations as string[]).map((c) =>
      StringHelper.textToOneLineAndTrim(c)
    );
    const enLocalizations = (localization.EnLocalizations as string[]).map((c) =>
      StringHelper.textToOneLineAndTrim(c)
    );
    const localizationIds = (localization.LocalizationIds as string[]).map((c) => c.trim());

    const firstDuplicate = JsHelper.findDuplicates(criteria);
    if (firstDuplicate != null) {
      throw new XpException(this.config.getMessage('View.Dialogs.DuplicateLocalizationCriterion', firstDuplicate));
    }

    // Преобразуем полученные данные в нужный формат.
    const localizations = criteria.map((cr, index) => {
      const ruLoc = ruLocalizations[index];
      const enLoc = enLocalizations[index];
      const loc = Localization.create(cr, ruLoc, enLoc);

      const locId = localizationIds[index];
      if (locId) {
        loc.setLocalizationId(locId);
      }

      return loc;
    });

    // Build a private candidate: a failed save must not leave the shared backend model
    // describing unsaved drafts while tests/other panels still consume saved files.
    const rule = this.rule;
    // Source edits do not change this form's fields, but a new localization still
    // needs the current saved formula id instead of the model's cached source.
    await rule.getRuleCode();
    const candidate = Object.assign(Object.create(Object.getPrototypeOf(rule)), rule) as RuleBaseItem;
    candidate.setMetaInfo(rule.getMetaInfo().copyForEdit());
    candidate.setRuDescription(ruDescription);
    candidate.setEnDescription(enDescription);
    if (!(candidate instanceof Macros)) candidate.setLocalizationTemplates(localizations);

    await candidate.saveMetaInfoAndLocalizations(admission);
    rule.setMetaInfo(candidate.getMetaInfo());
    rule.setRuDescription(candidate.getRuDescription());
    rule.setEnDescription(candidate.getEnDescription());
    if (rule instanceof Macros) return;
    const templatesBefore = localizationTemplatesKey(rule);
    rule.setLocalizationTemplates(candidate.getLocalizations());
    if (localizationTemplatesKey(rule) !== templatesBefore) rule.setLocalizationExamples([]);
  }

  private tmpFilesPath: string;
}
