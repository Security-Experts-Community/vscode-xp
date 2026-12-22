import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker.js?worker&inline';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker&inline';

/**
 * Webview workers cannot importScripts() from vscode-resource URLs. Bundle their
 * complete implementation inside a Blob instead of loading AMD worker modules.
 * The workers share Monaco 0.52's protocol with the AMD editor used by the UI.
 * Vite owns Blob creation/revocation for these inline worker constructors.
 */
export function createLocalMonacoWorker(label: string): Worker {
  return label === 'json' ? new JsonWorker({ name: label }) : new EditorWorker({ name: label });
}
