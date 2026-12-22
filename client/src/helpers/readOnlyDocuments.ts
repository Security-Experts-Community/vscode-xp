import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';

/** Preview documents never masquerade as new editable XP files or workspace inputs. */
export class ReadOnlyDocuments implements vscode.Disposable {
  private readonly scheme: string;
  private readonly contents = new Map<string, string>();
  private readonly opening = new Map<string, number>();
  private provider?: vscode.Disposable;
  private closed?: vscode.Disposable;
  private tabsClosed?: vscode.Disposable;
  private disposed = false;

  constructor(prefix = 'xp-preview') { this.scheme = prefix + '-' + crypto.randomBytes(8).toString('hex'); }

  async open(file: string, content: string, language: string, revision = ''): Promise<vscode.TextDocument | undefined> {
    if (this.disposed) return undefined;
    if (!this.provider) {
      this.provider = vscode.workspace.registerTextDocumentContentProvider(this.scheme, {
        provideTextDocumentContent: uri => {
          const value = this.contents.get(uri.toString());
          if (value === undefined) throw new Error('This read-only preview has expired. Open it again from its source panel.');
          return value;
        }
      });
      this.closed = vscode.workspace.onDidCloseTextDocument(document => {
        const key = document.uri.toString();
        // setTextDocumentLanguage emits a close/open pair for the same URI.
        if (document.uri.scheme === this.scheme && !this.opening.has(key)) this.contents.delete(key);
      });
      this.tabsClosed = vscode.window.tabGroups.onDidChangeTabs(event => {
        // VS Code may retain a text model after its last tab closes. Do not
        // keep our second copy until that later model-GC notification.
        const keys=(tab:vscode.Tab)=>{
          const input=tab.input;
          const uris=input instanceof vscode.TabInputText?[input.uri]:input instanceof vscode.TabInputTextDiff?[input.original,input.modified]:[];
          return uris.filter(uri=>uri.scheme===this.scheme).map(uri=>uri.toString());
        };
        const retained=new Set(vscode.window.tabGroups.all.flatMap(group=>group.tabs.flatMap(keys)));
        for(const tab of event.closed)for(const key of keys(tab))
          if(!retained.has(key)&&!this.opening.has(key))this.contents.delete(key);
      });
    }
    const uri = vscode.Uri.from({scheme: this.scheme, path: '/' + file.replace(/\\/g, '/').replace(/^\/+/, ''),
      query: crypto.createHash('sha256').update(revision + '\0' + content).digest('hex')});
    const key = uri.toString();
    this.contents.set(key, content); this.opening.set(key, (this.opening.get(key) || 0) + 1);
    let document: vscode.TextDocument | undefined;
    try {
      document = await vscode.workspace.openTextDocument(uri);
      if (this.disposed) return undefined;
      if (document.languageId !== language) document = await vscode.languages.setTextDocumentLanguage(document, language);
      return this.disposed || document.isClosed ? undefined : document;
    } catch (error) {
      this.contents.delete(key); throw error;
    } finally {
      const count = (this.opening.get(key) || 1) - 1;
      if (count) this.opening.set(key, count); else this.opening.delete(key);
      if (!count && (this.disposed || document?.isClosed)) this.contents.delete(key);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.closed?.dispose(); this.tabsClosed?.dispose(); this.provider?.dispose(); this.contents.clear(); this.opening.clear();
  }
}

export function reviewDocumentLanguage(file: string): string {
  if (/norm_\d+\.js$|\.json$/i.test(file)) return 'json';
  if (/\.(?:sc|tc)$/i.test(file)) return 'test';
  if (/\.ya?ml$/i.test(file)) return 'yaml';
  return ({'.xp': 'xp', '.co': 'co', '.en': 'en', '.agr': 'agr', '.flt': 'flt', '.js': 'javascript'} as Record<string, string>)[
    path.extname(file).toLowerCase()] || 'plaintext';
}
