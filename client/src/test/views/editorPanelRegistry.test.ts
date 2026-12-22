import * as assert from 'assert';
import * as vscode from 'vscode';
import { EditorPanelRegistry } from '../../views/editorPanelRegistry';

suite('Editor pending-open registry', () => {
  test('rapid duplicate opens share the pending panel instead of creating or losing a tab', async () => {
    const registry = new EditorPanelRegistry();
    let release: (panel: vscode.WebviewPanel) => void;
    let calls = 0, reveals = 0;
    const panel = { reveal: () => reveals++, onDidDispose: () => ({ dispose() {} }), dispose() {} } as unknown as vscode.WebviewPanel;
    const first = registry.show(__filename, () => {
      calls++; return new Promise(resolve => { release = resolve; });
    });
    const second = registry.show(__filename, async () => { calls++; return panel; });
    release(panel); await Promise.all([first, second]);
    assert.strictEqual(calls, 1); assert.strictEqual(reveals, 1);
    registry.dispose();
  });
});
