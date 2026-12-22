import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

import { DialogHelper } from '../../../helpers/dialogHelper';
import { ContentTreeBaseItem } from '../../../models/content/contentTreeBaseItem';
import { ContentTreeProvider } from '../contentTreeProvider';
import { Configuration } from '../../../models/configuration';
import { ViewCommand } from '../../../models/command/command';
import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { contentMutationMessage } from '../../../helpers/contentMutationMessages';
import { withContentWriteLocks } from '../../../helpers/resourceWriteCoordinator';
import { EditorDocumentSession } from '../../editorDocumentSession';

export class DeleteContentItemCommand extends ViewCommand {
  public constructor(
    private config: Configuration,
    private selectedItems: readonly ContentTreeBaseItem[]
  ) {
    super();
  }

  public async execute(): Promise<void> {
    try {
      const targets = await DeleteContentItemCommand.getDeletionTargets(
        this.config.getKbFullPath(), this.selectedItems
      );
      if (!targets.length) return;
      for (const target of targets) this.assertCanDelete(target);
      const trashAction = this.config.getMessage('View.Dialogs.TrashAction');
      const confirmed = await vscode.window.showWarningMessage(
        this.config.getMessage(targets.length === 1 ? 'View.Dialogs.TrashOne' : 'View.Dialogs.TrashMany', targets.length),
        { modal: true, detail: targets.join('\n') },
        trashAction
      );
      if (confirmed !== trashAction) return;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          cancellable: false,
          title: this.config.getMessage('View.Dialogs.Deleting')
        },
        () => this.deleteConfirmedTargets(targets)
      );
    } catch (error) {
      await DialogHelper.showError(this.config.getMessage('View.Dialogs.TrashFailed'), error);
    }

    await vscode.commands.executeCommand(ContentTreeProvider.refreshTreeCommand);
  }

  private assertCanDelete(target: string): void {
    const protectedRoots = this.config.getContentRoots().map(value => path.resolve(value));
    if (protectedRoots.some(root => DeleteContentItemCommand.samePath(root, target))) {
      throw new Error('Нельзя удалить корень контента. Выберите отдельные пакеты или правила.');
    }
    FileSystemHelper.assertNoDirtyDocuments(target, true);
    if (EditorDocumentSession.findBlockingContentEditor(target)) throw new Error(contentMutationMessage(
      'Сохраните открытую форму контента перед удалением.',
      'Save the open content form before deleting this content.'
    ));
  }

  public async deleteConfirmedTargets(
    targets: readonly string[],
    remove: (target: vscode.Uri, options: { recursive: boolean; useTrash: boolean }) => Thenable<void> =
      (target, options) => vscode.workspace.fs.delete(target, options)
  ): Promise<void> {
    await withContentWriteLocks(targets, async () => {
      const rechecked = await DeleteContentItemCommand.getDeletionTargets(
        this.config.getKbFullPath(), this.selectedItems
      );
      if (rechecked.length !== targets.length || rechecked.some((value, index) =>
        !DeleteContentItemCommand.samePath(value, targets[index]))) {
        throw new Error('Выбор изменился во время подтверждения удаления. Повторите команду.');
      }
      const sessions: vscode.Disposable[] = [];
      try {
        for (const target of rechecked) {
          this.assertCanDelete(target);
          sessions.push(EditorDocumentSession.lockContentDirectory(target));
        }
        for (const target of rechecked) {
          this.assertCanDelete(target);
          await remove(vscode.Uri.file(target), { recursive: true, useTrash: true });
        }
      } finally {
        for (const session of sessions.reverse()) session.dispose();
      }
    });
  }

  private static samePath(left: string, right: string): boolean {
    return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  }

  public static async getDeletionTargets(
    knowledgebaseRoot: string, items: readonly ContentTreeBaseItem[]
  ): Promise<string[]> {
    if (!knowledgebaseRoot || !items.length) return [];
    const root = await fs.promises.realpath(path.resolve(knowledgebaseRoot));
    const targets: string[] = [];
    for (const item of items) {
      const value = item?.getDirectoryPath();
      if (!value || item.contextValue === 'KbRoot') throw new Error('Нельзя удалить корень базы знаний.');
      const target = path.resolve(value);
      const resolved = await fs.promises.realpath(target);
      for (const candidate of [target, resolved]) {
        const relative = path.relative(root, candidate);
        if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
          throw new Error(`Путь удаления находится вне содержимого базы знаний: ${target}`);
        }
      }
      if (!targets.some(existing => this.samePath(existing, target))) targets.push(target);
    }
    // Selecting both a folder and a child must not cause a second delete of the child.
    return targets.filter(target => !targets.some(parent => {
      if (this.samePath(parent, target)) return false;
      const relative = path.relative(parent, target);
      return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    }));
  }
}
