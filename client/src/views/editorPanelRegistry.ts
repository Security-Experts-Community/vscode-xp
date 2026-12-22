import * as path from 'path';
import * as vscode from 'vscode';
import { ContentEditorSelection } from './contentEditorSelection';

/** One panel per canonical backing path, including while its asynchronous open is pending. */
export class EditorPanelRegistry implements vscode.Disposable {
  private readonly panels = new Map<string, Promise<vscode.WebviewPanel>>();
  private readonly opened = new Set<vscode.WebviewPanel>();
  private readonly owners = new WeakMap<vscode.WebviewPanel, string>();
  private disposed = false;

  public async show(file: string, open: () => Promise<vscode.WebviewPanel>): Promise<void> {
    const resolved = path.resolve(file);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const existing = this.panels.get(key);
    if (existing) {
      (await existing)?.reveal();
      return;
    }
    if (this.disposed) return;
    const opening = open();
    this.panels.set(key, opening);
    try {
      const panel = await opening;
      if (!panel) {
        this.panels.delete(key);
        return;
      }
      if (this.disposed) {
        panel.dispose();
        return;
      }
      this.opened.add(panel);
      this.owners.set(panel, file);
      ContentEditorSelection.bind(panel, () => this.owners.get(panel));
      panel.onDidDispose(() => {
        this.opened.delete(panel);
        for (const [entry, value] of this.panels) if (value === opening) this.panels.delete(entry);
      });
    } catch (error) {
      if (this.panels.get(key) === opening) this.panels.delete(key);
      throw error;
    }
  }

  public rekey(previous: string, next: string): void {
    const canonical = (file: string) =>
      process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
    const value = this.panels.get(canonical(previous));
    if (!value) return;
    this.panels.delete(canonical(previous));
    this.panels.set(canonical(next), value);
    void value.then(panel => {
      if (!panel || !this.opened.has(panel)) return;
      this.owners.set(panel, next);
      ContentEditorSelection.notify(panel, next);
    });
  }

  public dispose(): void {
    this.disposed = true;
    for (const panel of this.opened) panel.dispose();
    this.opened.clear();
    this.panels.clear();
  }
}
