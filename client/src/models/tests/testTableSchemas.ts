import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as yaml from 'js-yaml';
import { Configuration } from '../configuration';
import { TestTableColumn, TestTableIssue, TestTableSchema } from '../../helpers/testTableModel';

interface Entry { file: string; real: string; name: string }
interface Index { root: string; realRoot: string; entries: Entry[]; issues: TestTableIssue[] }
const MAX_BYTES = 8 * 1024 * 1024;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const canonical = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const inside = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

/** Names are indexed once from YAML headers; complete column schemas are parsed only on demand. */
export class TestTableSchemaCatalog {
  private index?: Promise<Index>;
  private key = '';
  private watcher?: vscode.FileSystemWatcher;
  private localWatcher?: fs.FSWatcher;
  private watchedRoot = '';
  private disposed = false;
  private readonly parsed = new Map<string, { stamp: string; schema?: TestTableSchema; issues: TestTableIssue[] }>();

  public constructor(private readonly config: Configuration) {}

  public dispose(): void {
    this.disposed = true;
    this.watcher?.dispose();
    this.localWatcher?.close();
    this.index = undefined;
    this.parsed.clear();
  }

  private invalidate(): void { this.index = undefined; this.parsed.clear(); }

  private async snapshot(): Promise<Index> {
    if (this.disposed) return { root: '', realRoot: '', entries: [], issues: [{ code: 'schema-catalog-unavailable', detail: 'disposed' }] };
    let root: string;
    let key: string;
    try {
      const configured = this.config.getKbFullPath();
      if (!configured) throw new Error('No knowledgebase root');
      root = path.resolve(configured);
      // Rules change much more often than table definitions. Source-tree watches
      // own this cache; an ordinary normalization edit must not reread every
      // table header in the KB. Dirty table buffers are still applied on demand.
      key = canonical(root);
    } catch (error) {
      return { root: '', realRoot: '', entries: [], issues: [{ code: 'schema-catalog-unavailable', detail: (error as Error).message }] };
    }
    if (!this.index || key !== this.key) {
      this.key = key;
      this.parsed.clear();
      if (this.watchedRoot !== root) {
        this.watcher?.dispose();
        this.localWatcher?.close();
        this.localWatcher = undefined;
        this.watchedRoot = root;
        // Outside a workspace, VS Code registers a recursive watch over IPC.
        // The first lookup can finish before registration and miss an immediate
        // table edit. A local watch is registered synchronously before inventory;
        // do not add another recursive watcher for an already-covered workspace.
        if (!vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(root))) {
          try {
            const local = fs.watch(root, { recursive: true, persistent: false }, (event, filename) => {
              if (this.disposed || this.watchedRoot !== root) return;
              const file = filename && path.resolve(root, String(filename));
              if (!file || (event === 'rename' ? this.sourceTreePath(root, file) : this.validSource(root, file))) this.invalidate();
            });
            local.on('error', () => {
              local.close();
              if (this.localWatcher === local) { this.localWatcher = undefined; this.invalidate(); }
            });
            this.localWatcher = local;
          } catch { /* The VS Code watcher remains the fallback on unsupported file systems/platforms. */ }
        }
        // A moved directory produces a directory event, not one event for each
        // contained .tl. Structural changes need the wider scope; ordinary file
        // modifications still invalidate only table sources.
        this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '{common,packages}/**'));
        const current = () => !this.disposed && this.watchedRoot === root;
        const structural = (uri: vscode.Uri) => { if (current() && this.sourceTreePath(root, uri.fsPath)) this.invalidate(); };
        this.watcher.onDidCreate(structural);
        this.watcher.onDidChange(uri => { if (current() && this.validSource(root, uri.fsPath)) this.invalidate(); });
        this.watcher.onDidDelete(structural);
      }
      this.index = this.buildIndex(root);
    }
    const pending = this.index;
    const result = await pending;
    if (pending !== this.index) return this.snapshot();
    return result;
  }

  private sourceTreePath(root: string, file: string): boolean {
    if (!inside(root, file)) return false;
    const first = path.relative(root, file).split(path.sep)[0];
    return first === 'common' || first === 'packages';
  }

  private validSource(root: string, file: string): boolean {
    return this.sourceTreePath(root, file) && path.extname(file).toLowerCase() === '.tl';
  }

  private async source(root: string, realRoot: string, file: string, header = false): Promise<{ text: string; stamp: string; real: string }> {
    if (!this.validSource(root, file)) throw new Error('schema-source-outside-root');
    const real = await fs.promises.realpath(file);
    if (!inside(realRoot, real)) throw new Error('schema-source-outside-root');
    const stat = await fs.promises.stat(real);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('schema-source-too-large-or-unavailable');
    const document = vscode.workspace.textDocuments.find(value => value.isDirty && value.uri.scheme === 'file' && canonical(value.uri.fsPath) === canonical(file));
    if (document) {
      const text = document.getText();
      if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new Error('schema-source-too-large-or-unavailable');
      return { text, stamp: `document:${document.version}`, real };
    }
    const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (!header) return { text: this.parsed.get(canonical(file))?.stamp === stamp ? '' : await fs.promises.readFile(real, 'utf8'), stamp, real };
    const handle = await fs.promises.open(real, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, 64 * 1024));
      const read = await handle.read(buffer, 0, buffer.length, 0);
      const text = buffer.toString('utf8', 0, read.bytesRead);
      const name = /^\uFEFF?name\s*:[^\r\n]*$/m.exec(text)?.[0];
      return { text: name ?? await fs.promises.readFile(real, 'utf8'), stamp, real };
    } finally { await handle.close(); }
  }

  private async buildIndex(root: string): Promise<Index> {
    const result: Index = { root, realRoot: '', entries: [], issues: [] };
    try {
      result.realRoot = await fs.promises.realpath(root);
      const files = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '{common,packages}/**/*.tl'), '**/{.git,node_modules,output,tmp}/**');
      let next = 0, unreadable = 0;
      await Promise.all(Array.from({ length: Math.min(8, files.length) }, async () => {
        while (next < files.length) {
          const file = files[next++].fsPath;
          try {
            const source = await this.source(root, result.realRoot, file, true);
            const document: unknown = yaml.load(source.text);
            if (!isObject(document) || typeof document.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.]{0,63}$/.test(document.name)) throw new Error('invalid-schema-name');
            result.entries.push({ file, real: source.real, name: document.name });
          } catch { unreadable++; }
        }
      }));
      result.entries.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
      if (unreadable) result.issues.push({ code: 'schema-index-incomplete', detail: `${unreadable} table sources could not be indexed` });
    } catch (error) {
      result.issues.push({ code: 'schema-catalog-unavailable', detail: (error as Error).message });
    }
    return result;
  }

  private entriesWithDirtyNames(index: Index): Entry[] {
    const entries = new Map(index.entries.map(entry => [canonical(entry.file), entry]));
    for (const document of vscode.workspace.textDocuments) {
      if (!document.isDirty || document.uri.scheme !== 'file' || !this.validSource(index.root, document.uri.fsPath)) continue;
      const previous = entries.get(canonical(document.uri.fsPath));
      // Only indexed sources have passed the physical-root/symlink boundary check.
      if (!previous) continue;
      try {
        const text = document.getText();
        if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) continue;
        const value: unknown = yaml.load(text);
        if (isObject(value) && typeof value.name === 'string') {
          entries.set(canonical(document.uri.fsPath), { ...previous, name: value.name });
        }
      } catch { /* Keep the indexed name so selecting the source reports its parse error. */ }
    }
    return [...entries.values()];
  }

  public async listNames(): Promise<string[]> {
    const index = await this.snapshot();
    return [...new Set(this.entriesWithDirtyNames(index).map(entry => entry.name))].sort();
  }

  public async getSchemas(names: readonly string[]): Promise<{ schemas: TestTableSchema[]; issues: TestTableIssue[] }> {
    if (!names.length) return { schemas: [], issues: [] };
    const index = await this.snapshot();
    const schemas: TestTableSchema[] = [], issues = [...index.issues];
    const entries = this.entriesWithDirtyNames(index);
    for (const name of new Set(names)) {
      const candidates = entries.filter(entry => entry.name === name);
      const unique = [...new Map(candidates.map(entry => [canonical(entry.real), entry])).values()];
      if (unique.length !== 1) {
        issues.push({ table: name, code: unique.length ? 'ambiguous-schema' : 'unknown-schema', detail: unique.map(entry => entry.file).join('\n') || undefined });
        continue;
      }
      const entry = unique[0];
      try {
        const source = await this.source(index.root, index.realRoot, entry.file);
        let parsed = this.parsed.get(canonical(entry.file));
        if (!parsed || parsed.stamp !== source.stamp) {
          parsed = { stamp: source.stamp, issues: [] };
          const value: unknown = yaml.load(source.text);
          if (!isObject(value) || value.name !== name || !Array.isArray(value.fields)) throw new Error('invalid-schema');
          const columns: TestTableColumn[] = [];
          const seen = new Set<string>();
          for (const field of value.fields) {
            if (!isObject(field) || Object.keys(field).length !== 1) throw new Error('invalid-schema-field');
            const columnName = Object.keys(field)[0], definition = field[columnName];
            if (!isObject(definition) || typeof definition.type !== 'string' || seen.has(columnName) ||
                (definition.nullable !== undefined && typeof definition.nullable !== 'boolean') ||
                (definition.primaryKey !== undefined && typeof definition.primaryKey !== 'boolean')) throw new Error('invalid-schema-field');
            seen.add(columnName);
            columns.push({ name: columnName, type: definition.type, nullable: definition.nullable === true, primaryKey: definition.primaryKey === true });
          }
          parsed.schema = { name, columns, sourcePath: entry.file };
          this.parsed.set(canonical(entry.file), parsed);
        }
        if (parsed.schema) schemas.push({ ...parsed.schema, columns: parsed.schema.columns.map(column => ({ ...column })) });
        issues.push(...parsed.issues);
      } catch (error) {
        issues.push({ table: name, code: 'schema-unavailable', detail: `${entry.file}: ${(error as Error).message}` });
      }
    }
    return { schemas, issues };
  }
}
