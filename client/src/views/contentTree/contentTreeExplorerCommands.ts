import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Configuration } from '../../models/configuration';
import type { ContentTreeBaseItem } from '../../models/content/contentTreeBaseItem';
import { ContentTreeProvider } from './contentTreeProvider';
import { ContentTreeFileOperations } from './contentTreeFileOperations';
import { ExceptionHelper } from '../../helpers/exceptionHelper';

export function initializeContentTreeExplorerCommands(config: Configuration, tree: vscode.TreeView<ContentTreeBaseItem>, refresh: () => void): void {
  const subscriptions = config.getContext().subscriptions;
  let clipboard: {root: string; paths: string[]; cut: boolean} | undefined;
  const selected = (item?: ContentTreeBaseItem, items?: ContentTreeBaseItem[]) =>
    items?.length ? items : item ? [item] : [...tree.selection];
  const register = (name: string, handler: (item?: ContentTreeBaseItem, items?: ContentTreeBaseItem[]) => unknown) =>
    subscriptions.push(vscode.commands.registerCommand('xp.contentTree.' + name, async (...args) => {
      try {return await handler(args[0], args[1]);} catch (error) {await ExceptionHelper.show(error);}
    }));
  for (const cut of [true, false]) register(cut ? 'cutItemCommand' : 'copyItemCommand', (item, items) => {
    const chosen = selected(item, items).filter(ContentTreeFileOperations.isMovable);
    if (!chosen.length) return;
    clipboard = {root: fs.realpathSync(config.getKbFullPath()), paths: chosen.map(value => value.getDirectoryPath()), cut};
    void vscode.commands.executeCommand('setContext', 'xp.contentTree.hasClipboard', true);
  });
  register('pasteItemCommand', async item => {
    item ??= tree.selection.length === 1 ? tree.selection[0] : undefined;
    if (!clipboard || !item) return;
    const captured = clipboard;
    if (fs.realpathSync(config.getKbFullPath()) !== captured.root) throw new Error('The clipboard belongs to a different knowledgebase.');
    const items = await Promise.all(captured.paths.map(file => ContentTreeProvider.loadContentElement(file, captured.root)));
    const destination = ContentTreeFileOperations.getTargetDirectoryPath(item);
    if (captured.cut) await ContentTreeFileOperations.move(config, items, destination);
    else await ContentTreeFileOperations.copy(config, items, destination);
    if (clipboard === captured && captured.cut) {
      clipboard = undefined; void vscode.commands.executeCommand('setContext', 'xp.contentTree.hasClipboard', false);
    }
    refresh();
  });
  const fileOf = (item?: ContentTreeBaseItem) => {
    const chosen = item || tree.selection[0];
    const file = chosen?.getFilePath() || chosen?.getDirectoryPath();
    if (!file || !fs.existsSync(file)) throw new Error('The selected file no longer exists. Refresh the tree.');
    return file;
  };
  register('openToSideCommand', item => vscode.commands.executeCommand('vscode.open', vscode.Uri.file(fileOf(item)), {viewColumn: vscode.ViewColumn.Beside}));
  register('revealInExplorerCommand', item => vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(fileOf(item))));
  register('openInTerminalCommand', item => {const file = fileOf(item); vscode.window.createTerminal({cwd: fs.statSync(file).isDirectory() ? file : path.dirname(file)}).show();});
  for (const relative of [false, true]) register(relative ? 'copyRelativePathCommand' : 'copyPathCommand', (item, items) => {
    const values = selected(item, items).map(value => fileOf(value));
    return vscode.env.clipboard.writeText(values.map(value => relative ? path.relative(config.getKbFullPath(), value).split(path.sep).join('/') : value).join('\n'));
  });
  subscriptions.push({dispose() {clipboard = undefined; void vscode.commands.executeCommand('setContext', 'xp.contentTree.hasClipboard', false);}});
}
