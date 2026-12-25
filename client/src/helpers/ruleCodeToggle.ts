import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const fileKey = (file: string): string => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const russian = () => /^ru(?:-|_|$)/i.test(vscode.env.language);
type ToggleResult = 'opened' | 'closed' | 'revealed';
const inFlight = new Map<string, Promise<ToggleResult>>();

/** Coalesce rapid clicks while a source editor is still opening or closing. */
export function toggleSourceFile(file: string): Promise<ToggleResult> {
  const key = fileKey(file);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const operation = toggle(key, file).finally(() => inFlight.delete(key));
  inFlight.set(key, operation);
  return operation;
}

async function toggle(key: string, file: string): Promise<ToggleResult> {
  const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs)
    .filter(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === 'file' && fileKey(tab.input.uri.fsPath) === key);
  const dirtyDocument = vscode.workspace.textDocuments?.find(document =>
    document.isDirty && document.uri.scheme === 'file' && fileKey(document.uri.fsPath) === key);
  const dirty = tabs.find(tab => tab.isDirty) ?? (dirtyDocument && tabs[0]);
  if (dirty || dirtyDocument) {
    const uri = (dirty?.input as vscode.TabInputText | undefined)?.uri ?? dirtyDocument.uri;
    await vscode.window.showTextDocument(uri, { viewColumn: dirty?.group.viewColumn, preview: false });
    vscode.window.setStatusBarMessage(russian()
      ? 'VSCode-XP: несохраненные изменения в ' + path.basename(file)
      : 'VSCode-XP: unsaved changes in ' + path.basename(file), 4000);
    return 'revealed';
  }
  if (tabs.length) {
    const closed = await vscode.window.tabGroups.close(tabs);
    return closed ? 'closed' : 'revealed';
  }
  await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside, preview: false });
  return 'opened';
}

/** Kept for the test editors' "Rule code" button. */
export const toggleRuleCode = toggleSourceFile;

export type SourceFileId = 'rule' | 'metainfo' | 'i18n_ru' | 'i18n_en' | 'table';
export type SourceFiles = Partial<Record<SourceFileId, string>>;

/** The files a rule-like editor may open; paths come from the model, never from the webview. */
export function ruleSourceFiles(rule: { getFilePath(): string; getDirectoryPath(): string }): SourceFiles {
  const directory = rule.getDirectoryPath();
  if (!directory) return {};
  return {
    rule: rule.getFilePath(),
    metainfo: path.join(directory, 'metainfo.yaml'),
    i18n_ru: path.join(directory, 'i18n', 'i18n_ru.yaml'),
    i18n_en: path.join(directory, 'i18n', 'i18n_en.yaml')
  };
}

export function showSourceFileButtons(): boolean {
  return vscode.workspace.getConfiguration('xpConfig').get<boolean>('showSourceFileButtons', false) === true;
}

const actions: Record<SourceFileId, [string, string]> = {
  metainfo: ['Открыть метаданные', 'Open metadata'],
  i18n_ru: ['Открыть перевод RU', 'Open RU translation'],
  i18n_en: ['Открыть перевод EN', 'Open EN translation'],
  table: ['Открыть таблицу', 'Open table'],
  rule: ['Открыть правило', 'Open rule']
};

export function sourceFileButtons(files: SourceFiles, ids: readonly SourceFileId[]): { id: SourceFileId; label: string; filename: string }[] {
  const language = russian() ? 0 : 1;
  return ids.filter(id => files[id] && fs.existsSync(files[id])).map(id => ({
    id, label: actions[id][language], filename: path.basename(files[id])
  }));
}

export const SOURCE_FILE_COMMAND = 'XpEditor.toggleSourceFile';

/** Handles the webview's source-file request; true when the message was one. */
export async function handleSourceFileMessage(message: { command?: string; payload?: unknown }, files: SourceFiles): Promise<boolean> {
  if (message?.command !== SOURCE_FILE_COMMAND) return false;
  if (!showSourceFileButtons()) return true;
  const id = (message.payload as { file?: unknown } | undefined)?.file;
  const file = typeof id === 'string' && Object.prototype.hasOwnProperty.call(files, id) ? files[id as SourceFileId] : undefined;
  if (!file) return true;
  if (!fs.existsSync(file)) {
    void vscode.window.showInformationMessage(russian()
      ? `Файл еще не создан: ${path.basename(file)}. Сохраните форму.` : `The file does not exist yet: ${path.basename(file)}. Save the form first.`);
    return true;
  }
  await toggleSourceFile(file);
  return true;
}

export function sourceFileHint(): string {
  return russian() ? 'Открыть рядом. Повторное нажатие закроет сохраненный файл' : 'Open beside the editor. Click again to close the saved file';
}
