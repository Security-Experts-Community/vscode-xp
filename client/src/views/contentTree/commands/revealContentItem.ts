import * as fs from 'fs';
import * as vscode from 'vscode';

export async function revealContentItem(item?: {getFilePath?():string;getDirectoryPath?():string}): Promise<void> {
  const file=item?.getFilePath?.() || item?.getDirectoryPath?.() || vscode.window.activeTextEditor?.document.uri.fsPath;
  if(!file || !fs.existsSync(file)) {
    void vscode.window.showWarningMessage(vscode.env.language.startsWith('ru')?'Файл или папка больше не существует. Обновите дерево.':'The file or folder no longer exists. Refresh the tree.');
    return;
  }
  await vscode.commands.executeCommand('revealFileInOS',vscode.Uri.file(file));
}
