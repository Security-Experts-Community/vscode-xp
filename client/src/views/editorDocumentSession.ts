import { showSourceFileButtons } from '../helpers/ruleCodeToggle';
import { ContentFileAdmission } from '../helpers/contentFileAdmission';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { EditorConflictException } from '../models/xpException';
import { Configuration } from '../models/configuration';
import { runWithConcurrency } from '../helpers/runWithConcurrency';
import { withContentWriteLock } from '../helpers/resourceWriteCoordinator';

export interface EditorDocumentSessionOptions {
  /** A saved rule edit is not a conflicting edit of this test/localization form. */
  ignoreSourceChanges?: boolean;
  /** Retire dependent runtime results without replacing the editable form. Must not write files. */
  onSourceChanged?: () => void;
}

/** Optimistic disk revision + webview edit state. Never resolve a conflict by overwriting disk. */
export class EditorDocumentSession implements vscode.Disposable {
  private static readonly activeSessions = new Set<EditorDocumentSession>();
  private static readonly directoryMutations = new Set<string>();

  public static refreshSourceButtons(): void {
    const visible = showSourceFileButtons();
    for (const session of this.activeSessions) {
      if (!session.disposed && session.document) {
        void Promise.resolve(session.post({ command: 'EditorSync.sources', document: session.document, visible }))
          .catch(() => undefined);
      }
    }
  }

  private static overlaps(left: string, right: string): boolean {
    const contains = (parent: string, child: string) => {
      const relative = path.relative(path.resolve(parent), path.resolve(child));
      return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
    };
    return contains(left, right) || contains(right, left);
  }

  public static findBlockingContentEditor(directory: string): { directory: string; writing: boolean } | undefined {
    const session = [...this.activeSessions].find(candidate => !candidate.disposed && (candidate.dirty === true || candidate.writing) && this.overlaps(directory, candidate.root));
    return session && { directory: session.root, writing: session.writing };
  }

  /** Keep an already-open form from saving into the old path while a directory is moving. */
  public static lockContentDirectory(directory: string): vscode.Disposable {
    const root = path.resolve(directory);
    if ([...this.directoryMutations].some(current => this.overlaps(root, current)))
      throw new EditorConflictException(Configuration.get().getMessage('View.EditorSync.Busy'));
    this.directoryMutations.add(root);
    return new vscode.Disposable(() => this.directoryMutations.delete(root));
  }
  private baseline: string;
  private sourceBaseline?: string;
  private dirty: boolean | undefined;
  private version = 0;
  private revision = 0;
  private document: string;
  private busy = false;
  private writing = false;
  private checking = false;
  private reloadRequested = false;
  private checkPending = false;
  private observedRemoval = false;
  private conflictOutstanding = false;
  /** A failed/unstable reload may have partially replaced the model even if disk rolls back. */
  private reloadIncomplete = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout>;
  private watcher: vscode.FileSystemWatcher;
  private readonly ancestorWatchers: vscode.FileSystemWatcher[] = [];
  private primaryFiles: string[] = [];
  private reply?: (clean: boolean) => void;

  public hasUnsavedEdits(): boolean {
    return this.dirty === true;
  }

  private constructor(
    private readonly root: string,
    private readonly reload: () => Promise<void>,
    private readonly post: (message: unknown) => Thenable<boolean>,
    private readonly options: EditorDocumentSessionOptions = {}
  ) {}

  public static async create(
    root: string,
    reload: () => Promise<void>,
    post: (message: unknown) => Thenable<boolean>,
    options: EditorDocumentSessionOptions = {}
  ): Promise<EditorDocumentSession> {
    const session = new EditorDocumentSession(root, reload, post, options);
    session.baseline = await session.snapshot();
    if (options.ignoreSourceChanges) session.sourceBaseline = await session.snapshot('source');
    if (fs.existsSync(root))
      session.primaryFiles = (await fs.promises.readdir(root))
        .filter((name) => /\.(xp|co|en|agr|tl|flt)$/i.test(name) || name === 'metainfo.yaml')
        .map((name) => path.join(root, name));
    try {
      session.watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(root, '**/*')
      );
      const changed = () => session.scheduleCheck();
      session.watcher.onDidChange(changed);
      session.watcher.onDidCreate(changed);
      session.watcher.onDidDelete(changed);
      session.watchAncestors();
    } catch (error) {
      session.dispose();
      throw error;
    }
    EditorDocumentSession.activeSessions.add(session);
    return session;
  }

  private watchAncestors(): void {
    const root = path.resolve(this.root);
    const contains = (parent: string, child: string) => {
      const relative = path.relative(parent, child);
      return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
    };
    let boundary = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root))?.uri.fsPath;
    if (!boundary) {
      try { boundary = Configuration.get().getKbFullPath(); } catch { /* Standalone editor/test: bounded fallback below. */ }
    }
    // Never walk towards a drive/root or unrelated workspace. With no known KB,
    // protect only this directory and its immediate parent (two exact watches).
    boundary = boundary && contains(path.resolve(boundary), root) ? path.resolve(boundary) : path.dirname(root);
    for (let directory = root; ; directory = path.dirname(directory)) {
      const parent = path.dirname(directory);
      if (parent === directory) break;
      const watched = directory;
      const name = path.basename(watched).replace(/[*?[\]{}]/g, character => '[' + character + ']');
      // A recursive rule-root watcher need not receive child deletes when the
      // OS reports only a removed ancestor. Exact non-recursive watches also
      // observe later recreation without subscribing to sibling-file bursts.
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(parent, name), false, true, false);
      this.ancestorWatchers.push(watcher);
      const changed = (uri: vscode.Uri) => {
        if (path.relative(watched, path.resolve(uri.fsPath)) === '') this.scheduleCheck();
      };
      watcher.onDidCreate(changed);
      watcher.onDidDelete(changed);
      if (path.relative(boundary, directory) === '') break;
    }
  }

  private isRuleSource(file: string): boolean {
    const relative = path.relative(this.root, file);
    return !relative.includes(path.sep) && /\.(xp|co|en|agr|tl|flt)$/i.test(relative);
  }

  private recordSourceSnapshot(current: string): void {
    if (this.disposed || current === this.sourceBaseline) return;
    this.sourceBaseline = current;
    this.options.onSourceChanged?.();
  }

  private async observeSourceChanges(): Promise<string | undefined> {
    if (!this.options.ignoreSourceChanges || this.disposed) return;
    const current = await this.snapshot('source');
    if (this.disposed) return;
    // Do not rely only on the asynchronous workspace revision watcher: an
    // operation can arrive immediately after a source file was saved.
    this.recordSourceSnapshot(current);
    return current;
  }

  private async snapshot(mode: 'form' | 'source' = 'form'): Promise<string> {
    return (await this.snapshotRevision(mode)).current;
  }

  /** Project a partial save from the SAME bytes checked against the current baseline. */
  private async snapshotRevision(mode: 'form' | 'source' = 'form',
    expectedChanges?: readonly { file: string; content: Buffer }[],
    capture?: Map<string, string>): Promise<{ current: string; expected?: string }> {
    const key = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
    const replacements = new Map(expectedChanges?.map(change => [key(change.file), change.content]));
    if (expectedChanges && replacements.size !== expectedChanges.length)
      throw new EditorConflictException(this.message('Changed'));
    const observed = new Set<string>();
    const files: string[] = [];
    const walk = async (directory: string) => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith('.') || ['node_modules', 'tmp'].includes(entry.name)) continue;
        const file = path.join(directory, entry.name);
        if (entry.isDirectory() && mode !== 'source') await walk(file);
        else if (
          entry.isFile() &&
          /\.(xp|co|en|agr|tl|flt|yaml|json|js|tc|sc|txt|xml|csv|log)$/i.test(file) &&
          !/_(events|report)\.txt$/i.test(file) &&
          (mode === 'source' ? this.isRuleSource(file) :
            !this.options.ignoreSourceChanges || !this.isRuleSource(file))
        ) {
          files.push(file);
        }
      }
    };
    await walk(this.root);
    // Keep the exact traversal order in the digest, independently of completion
    // order. Every protected byte is still read before and after saves; bounded
    // I/O reduces latency without replacing conflict checks with stat metadata.
    const rows = new Array<string>(files.length);
    const projected = expectedChanges ? new Array<string>(files.length) : undefined;
    await runWithConcurrency(files.map((file, index) => ({ file, index })), 8, async ({ file, index }) => {
      try {
        const bytes = await fs.promises.readFile(file);
        const prefix = path.relative(this.root, file) + '|';
        const hash = crypto.createHash('sha256').update(bytes).digest('hex');
        rows[index] = prefix + hash;
        capture?.set(path.resolve(file), hash);
        if (projected) {
          const replacement = replacements.get(key(file));
          if (replacement !== undefined) observed.add(key(file));
          projected[index] = replacement === undefined ? rows[index] :
            prefix + crypto.createHash('sha256').update(replacement).digest('hex');
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    });
    if (expectedChanges && observed.size !== replacements.size)
      throw new EditorConflictException(this.message('Changed'));
    const digest = (values: string[]) => crypto.createHash('sha256')
      .update(values.filter(row => row !== undefined).join('\n')).digest('hex');
    return { current: digest(rows), expected: projected && digest(projected) };
  }

  private scheduleCheck(): void {
    if (this.disposed) return;
    this.checkPending = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.checkForChanges().catch((error) => this.conflict(String(error.message || error)));
    }, 100);
  }

  private conflict(text?: string): void {
    if (this.disposed) return;
    this.conflictOutstanding = true;
    void this.post({
      command: 'EditorSync.conflict',
      document: this.document, revision: this.revision,
      text: text || this.message('Conflict'),
      reloadLabel: this.message('ReloadLabel')
    });
  }

  private message(key: string): string {
    return Configuration.get().getMessage(`View.EditorSync.${key}`);
  }

  public async handleMessage(message: unknown): Promise<boolean> {
    if (!message || typeof message !== 'object' || !('command' in message) ||
        typeof message.command !== 'string' || !message.command.startsWith('EditorSync.')) return false;
    const { command } = message;
    if (!('document' in message) || typeof message.document !== 'string') return true;
    const { document } = message;
    if (command === 'EditorSync.ready' || command === 'EditorSync.state') {
      if (!('version' in message) || typeof message.version !== 'number' ||
          !('dirty' in message) || typeof message.dirty !== 'boolean') return true;
      if (command === 'EditorSync.state' && document !== this.document) return true;
      this.version = message.version;
      this.dirty = message.dirty;
      if (command === 'EditorSync.state') return true;
      this.document = document;
      await this.post({ command: 'EditorSync.bound', document: this.document, revision: this.revision, showSources: showSourceFileButtons() });
      this.scheduleCheck();
    } else if (document === this.document) {
      if (command === 'EditorSync.reloadReply') {
        this.reply?.('clean' in message && message.clean === true);
      } else if (command === 'EditorSync.reload') {
        if (this.busy || this.reloadRequested) return true;
        const document=this.document,version=this.version,revision=this.revision;
        const current=()=>!this.disposed&&this.document===document&&this.version===version&&this.revision===revision;
        this.reloadRequested=true;
        try {
          // Do not overlap a watcher refresh, and do not reinterpret an older
          // button/confirmation as consent to discard a newer document/draft.
          while(!this.disposed&&this.checking)await new Promise(resolve=>setTimeout(resolve,10));
          if(!current()||this.busy)return true;
          if(this.dirty){
            const discard=this.message('DiscardLabel');
            const answer=await vscode.window.showWarningMessage(this.message('ConfirmReload'),{modal:true},discard);
            if(answer!==discard||!current()||this.busy)return true;
          }
          await this.refresh();
        } catch (error) {
          this.conflict(String(error.message || error));
        } finally {
          this.reloadRequested=false;
          if(!this.disposed&&this.checkPending)this.scheduleCheck();
        }
      }
    }
    return true;
  }

  public async checkForChanges(): Promise<void> {
    if (this.disposed || this.dirty === undefined) return;
    if (this.busy || this.checking || this.reloadRequested) { this.checkPending = true; return; }
    this.checkPending = false;
    this.checking = true;
    try {
      const current = await this.snapshot();
      if (this.disposed) return;
      const exists = fs.existsSync(this.root) && this.primaryFiles.every(file => fs.existsSync(file));
      if (!exists) this.observedRemoval = true;
      if (exists) await this.observeSourceChanges();
      if (this.disposed) return;
      if (current === this.baseline && exists && !this.reloadIncomplete) {
        if (this.observedRemoval || this.conflictOutstanding) {
          this.observedRemoval = false;
          this.conflictOutstanding = false;
          // Disk returned to the exact saved bytes. Clear the obsolete removal
          // warning without reloading or acknowledging any unsaved frontend edit.
          await this.post({command:'EditorSync.restored',document:this.document,revision:this.revision});
        }
        return;
      }
      if (this.dirty) {
        this.conflict();
        return;
      }
      // Recheck on the frontend and freeze a clean form before replacing its state.
      let timeout: ReturnType<typeof setTimeout>;
      const clean = new Promise<boolean>((resolve) => {
        this.reply = resolve;
        timeout = setTimeout(() => resolve(false), 1500);
      });
      await this.post({ command: 'EditorSync.prepareReload', document: this.document });
      try {
        if (await clean) await this.refresh(true);
        else this.conflict();
      } finally {
        clearTimeout(timeout);
        this.reply = undefined;
        if (!this.disposed) await this.post({ command: 'EditorSync.unlock' });
      }
    } finally {
      this.checking = false;
      if (this.checkPending) this.scheduleCheck();
    }
  }

  private async refresh(automatic = false): Promise<void> {
    if (this.disposed || this.busy) return;
    if (!fs.existsSync(this.root) || this.primaryFiles.some((file) => !fs.existsSync(file))) {
      this.observedRemoval = true;
      this.conflict(this.message('RemovedRefresh'));
      return;
    }
    this.busy = true;
    try {
      const document=this.document,version=this.version;
      const before = await this.snapshot();
      if (this.disposed||this.document!==document||this.version!==version) return;
      this.revision++;
      this.dirty = false;
      this.reloadIncomplete = true;
      await this.reload();
      if (this.disposed) return;
      const after = await this.snapshot();
      if (this.disposed) return;
      if (before !== after) {
        this.conflict();
        return;
      }
      this.baseline = after;
      this.observedRemoval = false;
      this.reloadIncomplete = false;
      this.conflictOutstanding = false;
      // The replacement document may already be interactive while the final
      // disk snapshot is awaited. Adopt the verified disk baseline, but never
      // acknowledge input typed after that document was published as clean.
      if (this.dirty) return;
      this.dirty = false;
      await this.post({ command: 'EditorSync.reloaded', document:this.document, version:this.version,
        automatic, text:automatic?this.message('Reloaded'):undefined,
        reloadLabel:this.message('ReloadLabel'),dismissLabel:this.message('DismissLabel') });
    } finally {
      this.busy = false;
      if (this.checkPending) this.scheduleCheck();
    }
  }

  /** Serialize a state publication with saves and watcher refreshes. */
  public async read(action: () => Promise<boolean>): Promise<boolean> {
    // Do not lose the initial document-ready request when a no-op watcher check overlaps it.
    while (!this.disposed && (this.busy || this.checking))
      await new Promise(resolve => setTimeout(resolve, 10));
    if (this.disposed || this.dirty) return false;
    this.busy = true;
    try {
      return await action();
    } finally {
      this.busy = false;
      this.scheduleCheck();
    }
  }

  /** A Run preflight may inspect saved state, but cannot acknowledge/adopt any new disk state. */
  public async readCurrent<T>(message: unknown, action: () => Promise<T>): Promise<T> {
    return this.write(message,action,false,true);
  }

  public async write<T>(message: unknown, action: () => Promise<T>, markClean = true, readOnly = false,
    verifySaved?: () => boolean | Promise<boolean>,
    expectedChanges?: readonly { file: string; content: Buffer }[],
    admission?: ContentFileAdmission): Promise<T> {
    if (this.disposed) throw new EditorConflictException(this.message('Closed'));
    if (this.busy || this.checking || this.reloadRequested) throw new EditorConflictException(this.message('Busy'));
    if ([...EditorDocumentSession.directoryMutations].some(directory => EditorDocumentSession.overlaps(directory, this.root)))
      throw new EditorConflictException(this.message('Busy'));
    this.busy = true;
    this.writing = true;
    const data = message && typeof message === 'object' ? message : undefined;
    const requestedDocument = data && 'editorDocument' in data ? data.editorDocument : undefined;
    const requestedRevision = data && 'editorRevision' in data ? data.editorRevision : undefined;
    const document = requestedDocument || this.document;
    const version = data && 'editorVersion' in data ? data.editorVersion ?? this.version : this.version;
    try {
      return await withContentWriteLock(this.root, async () => {
      if (requestedDocument && (requestedDocument !== this.document || requestedRevision !== this.revision))
        throw new EditorConflictException(this.message('Refreshed'));
      if (this.reloadIncomplete) throw new EditorConflictException(this.message('Changed'));
      if (!fs.existsSync(this.root) || this.primaryFiles.some((file) => !fs.existsSync(file)))
        throw new EditorConflictException(this.message('Removed'));
      const root = path.resolve(this.root);
      const unsavedFile = vscode.workspace.textDocuments.find((item) => {
        const relative = path.relative(root, item.uri.fsPath);
        return item.isDirty && item.uri.scheme === 'file' && relative !== '..' &&
          !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) &&
          /\.(xp|co|en|agr|tl|flt|yaml|json|js|tc|sc|txt|xml|csv|log)$/i.test(item.uri.fsPath);
      });
      if (unsavedFile) throw new EditorConflictException(this.message('UnsavedFile'));
      const before: { current: string; expected?: string } = expectedChanges || admission
        ? await this.snapshotRevision('form', expectedChanges, admission?.expected) : { current: await this.snapshot() };
      if (before.current !== this.baseline) {
        this.conflict();
        throw new EditorConflictException(this.message('Changed'));
      }
      const observedSource = await this.observeSourceChanges();
      // Read-only run admission may use the latest saved source without reloading
      // unrelated drafts, but a source edit during admission must still fail.
      const sourceBefore = readOnly ? observedSource : undefined;
      const result = await action();
      if (result === false) return result;
      const observed = admission ? new Map<string, string>() : undefined;
      const after = observed ? (await this.snapshotRevision('form', undefined, observed)).current : await this.snapshot();
      if (admission && !admission.matches(observed)) {
        this.baseline = '';
        this.conflict();
        throw new EditorConflictException(this.message('Changed'));
      }
      if(readOnly&&after!==this.baseline){this.conflict();throw new EditorConflictException(this.message('Changed'));}
      // A selected-file save must never adopt a concurrent sibling/meta edit as
      // its own baseline: that would allow a later stale Save to overwrite it.
      if(expectedChanges && after !== before.expected){
        this.baseline='';this.conflict();throw new EditorConflictException(this.message('Changed'));
      }
      if(sourceBefore!==undefined){
        const sourceAfter=await this.snapshot('source');
        if(sourceBefore!==sourceAfter){
          this.recordSourceSnapshot(sourceAfter);
          throw new EditorConflictException(this.message('SourceChanged'));
        }
      }
      // Verify the intended saved model AFTER capturing the new revision. An external
      // rollback during the writer's final await must not become our accepted baseline.
      if(verifySaved&&!await verifySaved()){
        // The model has already changed. Even a rollback to the PRE-save bytes
        // must reload it rather than look like an unchanged baseline.
        this.baseline='';this.conflict();throw new EditorConflictException(this.message('Changed'));
      }
      if(!readOnly)this.baseline = after;
      if (markClean && document === this.document && version === this.version) {
        this.dirty = false; this.conflictOutstanding = false;
      }
      if (!this.disposed && markClean)
        await this.post({ command: 'EditorSync.saved', document, version });
      return result;
      });
    } finally {
      this.writing = false;
      this.busy = false;
      this.scheduleCheck();
    }
  }

  public dispose(): void {
    this.disposed = true;
    EditorDocumentSession.activeSessions.delete(this);
    clearTimeout(this.timer);
    this.reply?.(false);
    this.watcher?.dispose();
    for (const watcher of this.ancestorWatchers) watcher.dispose();
  }
}
