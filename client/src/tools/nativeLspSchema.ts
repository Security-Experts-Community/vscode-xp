import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Configuration } from '../models/configuration';
import { RuntimeQueue } from '../models/siemj/runtimeQueue';
import { publishContentFileSet } from '../helpers/contentFileSetTransaction';
import { resolveOutputPath } from '../helpers/outputLocation';
import { isWithinHostPath } from './hostStoragePaths';

export type PublishNativeSchema = (contents: Buffer, noTables: boolean, verify: () => Promise<void>) => Promise<boolean>;
type BuildNativeSchema = (root: string, publish: PublishNativeSchema) => Promise<boolean>;

const samePath = (a: string, b: string): boolean => {
  const identity = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return identity(a) === identity(b);
};
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const schemaText = (contents: Buffer | undefined, allowEmpty = false): boolean => {
  if (!contents) return false;
  try {
    const decoded = contents.toString('utf8');
    if (!Buffer.from(decoded).equals(contents)) return false;
    const value: unknown = JSON.parse(decoded);
    return record(value) && (allowEmpty || Object.keys(value).length > 0) &&
      Object.values(value).every(table => record(table) && record(table.fields));
  } catch { return false; }
};

async function readFile(file: string, ordinary: boolean): Promise<Buffer | undefined> {
  try {
    if (ordinary && !(await fs.promises.lstat(file)).isFile())
      throw new Error('The managed LSP schema is not an ordinary file.');
    return await fs.promises.readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export type NativeLspPaths = Partial<Record<'taxonomy_path' | 'taxonomy_i18n_path' | 'schema_path', string>>;

/** Apply the in-memory paths to both the pull and push forms of LSP configuration. */
export function withNativeLspPaths(value: unknown, section: string | undefined, paths: NativeLspPaths): unknown {
  if (section === 'xplang_ls') return { ...(record(value) ? value : {}), ...paths };
  if (section) {
    const prefix = 'xplang_ls.';
    const key = section.slice(prefix.length) as keyof NativeLspPaths;
    return section.startsWith(prefix) && Object.prototype.hasOwnProperty.call(paths, key) ? paths[key] : value;
  }
  const settings = { ...(record(value) ? value : {}) };
  settings.xplang_ls = withNativeLspPaths(settings.xplang_ls, 'xplang_ls', paths);
  for (const [key, file] of Object.entries(paths)) {
    const flat = `xplang_ls.${key}`;
    if (Object.prototype.hasOwnProperty.call(settings, flat)) settings[flat] = file;
  }
  return settings;
}

export function readLspSchemaSelection(config: Configuration): {
  file: string;
  workspaceValue?: string;
  fromUserSettings: boolean;
} {
  const configuration = config.getKBTLSPConfiguration();
  const file = configuration.get<string>('schema_path')?.trim() || '';
  if (!file) return { file, fromUserSettings: false };
  const setting = configuration.inspect<string>('schema_path');
  const workspaceValue = setting?.workspaceFolderValue ?? setting?.workspaceValue;
  return { file, workspaceValue, fromUserSettings: workspaceValue === undefined && setting?.globalValue?.trim() === file };
}

const legacySessionSchema = /[\\/]workspace-[a-f0-9]{12}[\\/][a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}[\\/]packages[\\/]schema\.json$/i;

/** Runtime paths that were managed by this or previous versions. Keep explicit paths authoritative. */
export function isManagedLspSchemaSelection(file: string, fromUserSettings: boolean,
  target?: string, legacy: readonly string[] = []): boolean {
  const generated = /[\\/]xp-[a-f0-9]{12}[\\/]lsp[\\/]schema\.json$/i.test(file);
  if (fromUserSettings && (legacySessionSchema.test(file) || generated)) return true;
  if (!target) return false;
  if (samePath(file, target) || legacy.some(candidate => samePath(candidate, file))) return true;
  const namespace = path.basename(path.dirname(path.dirname(target)));
  const oldNamespace = path.basename(path.dirname(path.dirname(file)));
  if (generated) return namespace.toLowerCase() === oldNamespace.toLowerCase();
  return /[\\/]tmp[\\/]xp-output[\\/][^\\/]+[\\/]schema\.json$/i.test(file) &&
    legacy.some(candidate => path.basename(path.dirname(candidate)) === path.basename(path.dirname(file)));
}

/** A single startup attempt. All generated publication is bound to the workspace and settings used to prepare it. */
export async function prepareNativeLspSchema(
  config: Configuration, build: BuildNativeSchema, token?: vscode.CancellationToken
): Promise<string | undefined> {
  const settingValue = () => config.getKBTLSPConfiguration().get<string>('schema_path')?.trim() || '';
  const { file: configured, workspaceValue, fromUserSettings } = readLspSchemaSelection(config);
  const kb = config.getKbFullPath();
  if (token?.isCancellationRequested) return undefined;
  if (!kb) {
    if (!configured || isManagedLspSchemaSelection(configured, fromUserSettings)) return undefined;
    const valid = schemaText(await readFile(configured, false), true);
    if (token?.isCancellationRequested || settingValue() !== configured) return undefined;
    if (!valid) throw new Error('The configured XPLang schema is missing or invalid: ' + configured);
    return configured;
  }
  const roots = config.getContentRoots();
  const target = config.getLspSchemaPath(), output = config.getBaseOutputDirectoryPath();
  const legacy = roots.map(root => path.join(output, path.basename(root), config.getSchemaFileName()));
  const custom = configured && !isManagedLspSchemaSelection(configured, fromUserSettings, target, legacy);
  if (token?.isCancellationRequested) return undefined;
  if (custom) {
    const exists = schemaText(await readFile(configured, false), true);
    if (token?.isCancellationRequested || settingValue() !== configured) return undefined;
    if (!exists) throw new Error('The configured XPLang schema is missing or invalid: ' + configured);
    return configured;
  }
  if (!roots.length) return undefined;
  const revision = config.getContentRevision();
  const environment = () => JSON.stringify([config.getLSPMode(), config.getCurrentSIEMJVersion(),
    config.getToolExecutionMode(), config.getSiemSdkDirectoryPath(),
    config.getWorkspaceConfiguration().get('docker')]);
  const startEnvironment = environment();
  const current = () => !token?.isCancellationRequested && revision === config.getContentRevision() &&
    kb === config.getKbFullPath() && output === config.getBaseOutputDirectoryPath() &&
    target === config.getLspSchemaPath() && JSON.stringify(roots) === JSON.stringify(config.getContentRoots()) &&
    environment() === startEnvironment && settingValue() === configured;
  const admit = () => {
    if (!current() || !vscode.workspace.isTrusted) throw new vscode.CancellationError();
  };
  return RuntimeQueue.run(output, async () => {
    if (!current()) return undefined;
    const original = await readFile(target, true);
    if (schemaText(original)) return current() ? target : undefined;
    if (!vscode.workspace.isTrusted || !current()) return undefined;
    const selected = workspaceValue && legacy.find(file => samePath(file, workspaceValue));
    const publish: PublishNativeSchema = async (contents, noTables, verify) => {
      admit();
      if (!schemaText(contents, noTables)) return false;
      const before = await readFile(target, true);
      if (schemaText(before)) return true;
      if (original ? !before?.equals(original) : before !== undefined)
        throw new Error('The managed LSP schema changed during preparation.');
      const directory = path.dirname(target);
      if (!samePath(resolveOutputPath(directory), directory))
        throw new Error('The managed LSP schema directory traverses a link.');
      await fs.promises.mkdir(directory, { recursive: true });
      try {
        await publishContentFileSet({
          root: directory, writes: [{ file: target, content: contents, expectedBytes: before }],
          assertCanReplace: admit,
          verifyBeforeCommit: async () => { admit(); await verify(); admit(); }
        });
        return true;
      } catch (error) {
        // A manual build or another window can win while our bytes are staged.
        if (current() && vscode.workspace.isTrusted && schemaText(await readFile(target, true))) return true;
        throw error;
      }
    };
    const candidates = isWithinHostPath(output, kb) ? legacy : [];
    for (const candidate of selected ? [selected, ...candidates.filter(file => file !== selected)] : candidates) {
      const previous = await readFile(candidate, true);
      if (schemaText(previous) && await publish(previous, false, async () => {
        if (!previous.equals(await readFile(candidate, true) ?? Buffer.alloc(0)))
          throw new Error('The previous LSP schema changed during migration.');
      })) return current() ? target : undefined;
    }
    const root = selected ? roots[legacy.indexOf(selected)] : roots.length === 1 ? roots[0] : undefined;
    if (!root || !fs.existsSync(root)) return undefined;
    return await build(root, publish) && current() ? target : undefined;
  });
}
