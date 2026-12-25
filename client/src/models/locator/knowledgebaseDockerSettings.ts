import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { applyEdits, modify, parse, ParseError } from 'jsonc-parser';
import { ToolRunnerFactory, ToolExecutionMode } from '../../tools/toolRunner';
import { getHostStorageToken } from '../../tools/hostStoragePaths';
import { overlapsContent } from '../../helpers/outputLocation';
import { isOpenWorkspacePath } from './workspaceKnowledgebase';

// Nested settings must not override host executables or MCP permissions.
const dockerKeys = [
  'containerName', 'workspaceHostPath', 'workspaceContainerPath', 'outputDirectoryPath',
  'kbtBaseDirectory', 'localKbtDirectory', 'composeFile', 'serviceName'
];
const keys = ['toolExecutionMode', 'outputDirectoryPath', ...dockerKeys.map(key => 'docker.' + key)];
type DockerSettings = Record<string, string> & { toolExecutionMode?: 'auto' | 'docker' };

function parseSettings(text: string, root: string): DockerSettings | undefined {
  const errors: ParseError[] = [];
  const data = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !data || typeof data !== 'object' || Array.isArray(data)) return;
  const values: DockerSettings = {};
  for (const key of keys) {
    const name = 'xpConfig.' + key;
    if (!Object.prototype.hasOwnProperty.call(data, name)) continue;
    const value = data[name];
    if (typeof value !== 'string') return;
    if (key === 'toolExecutionMode' && value !== 'docker' && value !== 'auto') return;
    values[key] = value;
  }
  if (!dockerKeys.some(key => values['docker.' + key] !== undefined)) return;
  const host = values['docker.workspaceHostPath'];
  if (host && (!path.isAbsolute(host) || path.relative(root, host))) return;
  const output = values.outputDirectoryPath;
  if (output && !path.isAbsolute(output) && !getHostStorageToken(output)) return;
  if (output && path.isAbsolute(output) && (overlapsContent(output, root, false) || overlapsContent(output, root, true))) return;
  return values;
}

/** VS Code does not load .vscode/settings.json for a nested, non-workspace folder. */
export class KnowledgebaseDockerSettings {
  private values?: DockerSettings;
  readonly file: string;

  constructor(private readonly root: string, subscriptions: vscode.Disposable[], private readonly changed: () => void,
    private readonly workspace = vscode.workspace) {
    this.file = path.join(root, '.vscode', 'settings.json');
    this.values = this.read();
    const watcher = workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '.vscode/settings.json'));
    const refresh = () => this.refresh();
    subscriptions.push(watcher, watcher.onDidChange(refresh), watcher.onDidCreate(refresh), watcher.onDidDelete(refresh),
      workspace.onDidGrantWorkspaceTrust(refresh), workspace.onDidChangeWorkspaceFolders(refresh),
      workspace.onDidSaveTextDocument(document => {
        if (document.uri.fsPath === this.file) refresh();
      }));
  }

  private refresh(): void {
    const current = this.read();
    if (JSON.stringify(this.values) === JSON.stringify(current)) return;
    this.values = current;
    this.changed();
  }

  private available(): boolean {
    const folders = (this.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
    return this.workspace.isTrusted && isOpenWorkspacePath(folders, this.root) &&
      !folders.some(folder => !path.relative(folder, this.root));
  }

  private read(expectedText?: string): DockerSettings | undefined {
    if (!this.available()) return;
    try {
      if (!fs.lstatSync(path.dirname(this.file)).isDirectory()) return;
      const stat = fs.lstatSync(this.file);
      if (!stat.isFile() || stat.nlink !== 1) return;
      const text = fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
      if (expectedText !== undefined && text !== expectedText) return;
      return parseSettings(text, this.root);
    } catch { return; }
  }

  private active(base: vscode.WorkspaceConfiguration): DockerSettings | undefined {
    if (!this.values || !this.available()) return;
    const mode = this.values.toolExecutionMode ?? base.get<ToolExecutionMode>('toolExecutionMode', 'auto');
    return ToolRunnerFactory.resolveMode(mode) === 'docker' ? this.values : undefined;
  }

  public source(base: vscode.WorkspaceConfiguration, section: string): string | undefined {
    return this.active(base)?.[section] !== undefined ? this.file : undefined;
  }

  public configuration(base: vscode.WorkspaceConfiguration): vscode.WorkspaceConfiguration {
    const values = this.active(base);
    if (!values) return base;
    const docker = { ...base.get<Record<string, string>>('docker') };
    for (const key of dockerKeys) {
      const value = values['docker.' + key];
      if (value !== undefined) docker[key] = value;
    }
    // get('docker') is part of SDK and test cache keys. inspect() is also used to
    // distinguish an explicit output mount from VS Code defaults.
    const overrides = new Map<string, unknown>(Object.entries(values));
    overrides.set('docker', docker);
    return {
      ...base,
      get: <T>(key: string, fallback?: T) => overrides.has(key) ? overrides.get(key) as T : base.get<T>(key, fallback),
      has: key => overrides.has(key) || base.has(key),
      inspect: <T>(key: string) => overrides.has(key)
        ? { ...base.inspect<T>(key), key: 'xpConfig.' + key, workspaceFolderValue: overrides.get(key) as T }
        : base.inspect<T>(key),
      update: (...args) => base.update(...args)
    };
  }

  async save(base: vscode.WorkspaceConfiguration, updates: Record<string, string>, message: string): Promise<boolean> {
    if (!this.active(base)) return false;
    const host = updates['docker.workspaceHostPath'];
    if (host && path.relative(this.root, host)) return false;
    const uri = vscode.Uri.file(this.file);
    if (!this.read()) throw new Error(message);
    const document = await this.workspace.openTextDocument(uri);
    const original = document.getText();
    if (document.isDirty || !this.read(original)) throw new Error(message);
    let text = original;
    const entries = Object.entries(updates);
    for (const [key, value] of entries) {
      if (!keys.includes(key)) throw new Error(message);
      text = applyEdits(text, modify(text, ['xpConfig.' + key], value, {
        formattingOptions: { insertSpaces: true, tabSize: 4, eol: document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n' }
      }));
    }
    // With duplicate keys modify() edits the first occurrence, but parse() reads the last.
    const result = parseSettings(text, this.root);
    if (!result || entries.some(([key, value]) => result[key] !== value)) throw new Error(message);
    if (text === original) return true;

    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(document.positionAt(0), document.positionAt(original.length)), text);
    if (!await this.workspace.applyEdit(edit) || !await document.save()) throw new Error(message);
    this.refresh();
    return true;
  }
}
