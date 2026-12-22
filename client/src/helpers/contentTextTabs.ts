import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { isWithinContentDirectory } from './contentDirectoryTransaction';

export interface ContentTextTab { tab: vscode.Tab; uri: vscode.Uri; column: vscode.ViewColumn; active: boolean; pinned: boolean; preview: boolean; }

export function snapshotContentTextTabs(directory: string): ContentTextTab[] {
  return vscode.window.tabGroups.all.flatMap(group => group.tabs.flatMap(tab => {
    const input = tab.input;
    return input instanceof vscode.TabInputText && input.uri.scheme === 'file' && isWithinContentDirectory(directory, input.uri.fsPath)
      ? [{ tab, uri: input.uri, column: group.viewColumn, active: tab.isActive, pinned: tab.isPinned, preview: tab.isPreview }] : [];
  }));
}

/** Clean text tabs follow the successful move instead of remaining deleted, stale source files. */
export async function retargetContentTextTabs(tabs: ContentTextTab[], source: string, target: string): Promise<void> {
  for (const snapshot of tabs) {
    if (vscode.workspace.textDocuments.some(document => document.uri.toString() === snapshot.uri.toString() && document.isDirty)) continue;
    const file = path.join(target, path.relative(source, snapshot.uri.fsPath));
    if (!fs.existsSync(file)) continue;
    if (!await vscode.window.tabGroups.close(snapshot.tab, true)) continue;
    // isPinned means sticky, not "not a preview". Reopening every ordinary tab
    // as a preview lets the next file replace it in the same editor group.
    await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: snapshot.column, preserveFocus: !snapshot.active, preview: snapshot.preview });
  }
}
