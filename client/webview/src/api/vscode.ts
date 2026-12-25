import '../../../templates/js/editor-sync.js';

interface EditorSync {
  postMessage(message: unknown): void;
  reset(): void;
  track(read: () => unknown, subscribe: (changed: () => void) => () => void): () => void;
  bindDirtyIndicator(element: HTMLElement | null): () => void;
  acceptSavedChange(apply: () => boolean | void): boolean | void;
}

declare global {
  var XpEditorSync: { create(api: ReturnType<typeof acquireVsCodeApi>): EditorSync };
}

export const editorSync = globalThis.XpEditorSync.create(acquireVsCodeApi());
export const vscode = editorSync;
