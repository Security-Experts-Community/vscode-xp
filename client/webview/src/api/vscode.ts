import '../../../templates/js/editor-sync.js';

export const editorSync = (globalThis as any).XpEditorSync.create(acquireVsCodeApi());
export const vscode = editorSync;
