import * as vscode from 'vscode';

/** Webview tabs have no activeTextEditor; publish their backing rule on activation. */
export class ContentEditorSelection {
  private static readonly changed = new vscode.EventEmitter<string | undefined>();
  private static active?: vscode.WebviewPanel;
  static readonly onDidActivate = this.changed.event;

  static notify(panel: vscode.WebviewPanel, file?: string): void {
    if (panel.active && file) { this.active = panel; this.changed.fire(file); }
  }

  static textEditorActivated(): void { this.active = undefined; }

  static bind(panel: vscode.WebviewPanel, file: () => string | undefined): void {
    const listener = panel.onDidChangeViewState?.(() => this.notify(panel, file()));
    panel.onDidDispose(() => {
      listener?.dispose();
      if (this.active === panel) { this.active = undefined; this.changed.fire(undefined); }
    });
    this.notify(panel, file());
  }
}
