import * as path from 'path';
import * as vscode from 'vscode';
import { Configuration } from '../../models/configuration';
import { DiagnosticRunOptions, RepositoryDiagnosticReport, RepositoryDiagnostics } from '../../models/diagnostics/repositoryDiagnostics';
import { readGitChanges } from '../../models/diagnostics/gitChanges';
import { withContentActionTarget } from '../contentTree/contentActions';
import { ContentChangeTestsCommands, SavedRepositoryCheck } from './contentChangeTestsCommands';
import { diagnosticsText, localizeDiagnosticProgress } from './diagnosticsTexts';
import type { TestResultRecord } from '../../models/tests/testResultsStore';

export interface DiagnosticCommandOptions extends DiagnosticRunOptions {
  root?: string;
  silent?: boolean;
}

/** VS Code passes view contexts and multi-selection arrays to menu commands. */
export function isExplicitDiagnosticCommandOptions(value: unknown): value is DiagnosticCommandOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const fields = Object.entries(value);
  if (!fields.some(([, field]) => field !== undefined)) return false;
  const booleans = new Set(['runSdk', 'checkStructure', 'localizations', 'includeUnknownInputs', 'exactTestSelection', 'silent']);
  const paths = new Set(['selectedPaths', 'changedPaths', 'testPaths']);
  return fields.every(([key, field]) => {
    if (!booleans.has(key) && !paths.has(key) && !['root', 'testKinds', 'onProgress'].includes(key)) return false;
    if (field === undefined) return true;
    if (booleans.has(key)) return typeof field === 'boolean';
    if (paths.has(key)) return Array.isArray(field) && field.every(file => typeof file === 'string' && !!file.trim());
    if (key === 'root') return typeof field === 'string' && !!field.trim();
    if (key === 'onProgress') return typeof field === 'function';
    return Array.isArray(field) && field.every(kind => ['normalization', 'correlation-unit', 'integration'].includes(kind));
  });
}

function sourcePath(item: unknown): string | undefined {
  if (typeof item === 'string') return item;
  const candidate = item as { fsPath?: unknown; getFilePath?: () => unknown } | undefined;
  if (typeof candidate?.fsPath === 'string') return candidate.fsPath;
  if (typeof candidate?.getFilePath !== 'function') return;
  const file = candidate.getFilePath();
  return typeof file === 'string' ? file : undefined;
}

/** Register one visible command and keep the original command IDs callable. */
export class RepositoryDiagnosticsCommands {
  private readonly changeTests: ContentChangeTestsCommands;
  private silentRunActive = false;
  private lastSilentReport?: SavedRepositoryCheck;

  constructor(private readonly config: Configuration, context: vscode.ExtensionContext) {
    this.changeTests = new ContentChangeTestsCommands(config, () => this.defaultRoot());
    context.subscriptions.push(this.changeTests);
    const register = (id: string, action: (...args: unknown[]) => unknown) =>
      context.subscriptions.push(vscode.commands.registerCommand(id, withContentActionTarget(id, action)));

    register('xp.diagnostics.open', () => this.changeTests.openDefault());
    register('xp.diagnostics.changeActions', () => this.changeTests.openUncommitted());
    register('xp.diagnostics.repository', (options?: unknown) =>
      isExplicitDiagnosticCommandOptions(options) ? this.run({ runSdk: true, ...options }) : this.changeTests.openRepository());
    register('xp.diagnostics.affected', (item?: unknown, options?: unknown) =>
      isExplicitDiagnosticCommandOptions(options) ? this.runAffected(item, options) :
        this.changeTests.openAffected(Array.isArray(options) && options.length ? options : item));
    register('xp.diagnostics.uncommitted', (options?: unknown) =>
      isExplicitDiagnosticCommandOptions(options) ? this.runUncommitted(options) : this.changeTests.openUncommitted());
    register('xp.diagnostics.mr', () => this.changeTests.openMr());
    register('xp.diagnostics.captureBaseline', (item?: unknown, options?: DiagnosticCommandOptions) =>
      this.capture(item, options));
    register('xp.diagnostics.preview', () => this.changeTests.repositoryAction('repository-preview',undefined,this.lastSilentReport));
    register('xp.diagnostics.apply', () => this.changeTests.repositoryAction('repository-apply'));
  }

  private defaultRoot(): string {
    const packages = this.config.getContentRoots()[0];
    return path.basename(packages).toLowerCase() === 'packages' ? path.dirname(packages) : packages;
  }

  private async chooseSources(item: unknown, options: DiagnosticCommandOptions): Promise<string[]> {
    if (options.selectedPaths?.length) return options.selectedPaths;
    const paths = (Array.isArray(item) ? item : [item]).map(sourcePath).filter(Boolean);
    if (paths.length) return paths;
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active?.scheme === 'file' && /\.(xp|co|en|agr|flt|tl)$/i.test(active.fsPath)) return [active.fsPath];
    const selected = await vscode.window.showOpenDialog({
      canSelectMany: true,
      defaultUri: vscode.Uri.file(options.root ?? this.defaultRoot()),
      openLabel: diagnosticsText(vscode.env.language, 'chooseRules'),
      filters: { XP: ['xp', 'co', 'en', 'agr', 'flt', 'tl'] }
    });
    return selected?.map(uri => uri.fsPath) ?? [];
  }

  public async run(options: DiagnosticCommandOptions = {}): Promise<RepositoryDiagnosticReport> {
    const root = options.root ?? this.defaultRoot();
    if (!options.silent) return this.changeTests.runRepository(root, options);
    return this.withSilentProgress('scanning', async (token, progress) => {
      this.lastSilentReport=undefined;
      const service=new RepositoryDiagnostics(this.config,root);
      const records:TestResultRecord[]=[];
      const report=await service.scan({...options,onProgress:message=>{
        progress(message);
        options.onProgress?.(message);
      }},token,record=>records.push(record));
      this.lastSilentReport={service, report, options, records};
      return report;
    });
  }

  private async runAffected(item: unknown, options: DiagnosticCommandOptions) {
    const selectedPaths = await this.chooseSources(item, options);
    if (selectedPaths.length) return this.run({ runSdk: true, ...options, selectedPaths });
  }

  private async runUncommitted(options: DiagnosticCommandOptions) {
    const root = options.root ?? this.defaultRoot();
    const changes = await readGitChanges(root);
    if (changes.length) return this.run({ ...options, root, runSdk: options.runSdk ?? true, changedPaths: changes.map(change => change.path) });
    if (!options.silent) void vscode.window.showInformationMessage(diagnosticsText(vscode.env.language, 'noChanges'));
  }

  private async capture(item: unknown, options: DiagnosticCommandOptions = {}) {
    const selected = await this.chooseSources(item, options);
    if (!selected.length) return;
    if (!options.silent && !options.root) return this.changeTests.repositoryAction('repository-capture', selected);
    return this.withSilentProgress('capturing', (token, progress) =>
      new RepositoryDiagnostics(this.config, options.root ?? this.defaultRoot()).captureBaseline(selected, token, progress));
  }

  private async withSilentProgress<T>(
    title: 'scanning' | 'capturing',
    action: (token: vscode.CancellationToken, progress: (message: string) => void) => Promise<T>
  ): Promise<T> {
    if (this.silentRunActive) throw new Error(diagnosticsText(vscode.env.language, 'busy'));
    this.silentRunActive = true;
    try {
      return await vscode.window.withProgress({
        title: diagnosticsText(vscode.env.language, title),
        location: vscode.ProgressLocation.Notification,
        cancellable: true
      }, (progress, token) => action(token, message => progress.report({
        message: localizeDiagnosticProgress(message, vscode.env.language)
      })));
    } finally { this.silentRunActive = false; }
  }
}
