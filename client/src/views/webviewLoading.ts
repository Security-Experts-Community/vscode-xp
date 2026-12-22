import * as vscode from 'vscode';

/**
 * A panel is created first and filled after its model loads (rule files, Git, SDK leases); until
 * then VS Code shows a blank page and the click looks ignored. Show a themed loading placeholder
 * at once; the real content replaces it. No scripts: the placeholder needs none.
 */
export function webviewLoadingHtml(title?: string): string {
  const ru = vscode.env.language.startsWith('ru');
  const text = ru ? 'Загрузка…' : 'Loading…';
  const escape = (value: string) => value.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char]));
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:var(--vscode-editor-background);
  color:var(--vscode-descriptionForeground);font:var(--vscode-font-size) var(--vscode-font-family)}
.loading{display:flex;align-items:center;gap:10px}
.spinner{width:16px;height:16px;border-radius:50%;border:2px solid var(--vscode-progressBar-background,#0e70c0);
  border-right-color:transparent;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.spinner{animation-duration:2.4s}}
</style></head><body><div class="loading" role="status" aria-live="polite" aria-busy="true" data-xp-loading>
<span class="spinner" aria-hidden="true"></span><span>${escape(title ? `${title} - ${text}` : text)}</span></div></body></html>`;
}

export function showWebviewLoading(panel: vscode.WebviewPanel | undefined, title?: string): void {
  if (panel) panel.webview.html = webviewLoadingHtml(title);
}
