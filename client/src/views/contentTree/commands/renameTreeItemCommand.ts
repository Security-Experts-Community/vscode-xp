import * as path from 'path';
import * as vscode from 'vscode';

import { ContentTreeProvider } from '../contentTreeProvider';
import { ContentTreeBaseItem } from '../../../models/content/contentTreeBaseItem';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { Configuration } from '../../../models/configuration';
import { ViewCommand } from '../../../models/command/command';
import { NameValidator } from '../../../models/nameValidator';
import { findDirtyContentDocument, mutateContentItem } from '../../../helpers/contentItemMutation';
import { contentMutationMessage } from '../../../helpers/contentMutationMessages';
import { snapshotContentTextTabs, retargetContentTextTabs } from '../../../helpers/contentTextTabs';

export class RenameTreeItemCommand extends ViewCommand {
  constructor(
    private config: Configuration,
    private selectedItem: ContentTreeBaseItem
  ) {
    super();
  }

  public async execute(): Promise<void> {
    const ruleDirPath = this.selectedItem.getDirectoryPath();

    const dirty = findDirtyContentDocument(ruleDirPath);
    if (dirty) {
      DialogHelper.showInfo(this.config.getMessage('View.Dialogs.UnsavedFile', path.basename(dirty.fileName)));
      return;
    }

    const oldRuleName = this.selectedItem.getName();
    const userInput = await vscode.window.showInputBox({
      ignoreFocusOut: true,
      value: oldRuleName,
      placeHolder: this.config.getMessage('NameOfNewRule'),
      prompt: this.config.getMessage('NameOfNewRule'),
      validateInput: (ruleName) => {
        return NameValidator.validate(ruleName, this.config, path.dirname(ruleDirPath), ruleDirPath,
          !this.selectedItem.isFolder() && this.selectedItem.getObjectType() !== 'NF');
      }
    });

    if (!userInput) {
      return;
    }

    try {
      const newRuleName = userInput.trim();
      if (newRuleName === oldRuleName) return;
      const tabs = snapshotContentTextTabs(ruleDirPath);
      const result = await mutateContentItem(this.selectedItem, newRuleName);
      if (result.retainedBackup) DialogHelper.showInfo(contentMutationMessage(`Резервная копия сохранена: ${result.retainedBackup}`, `Backup retained: ${result.retainedBackup}`));
      try { await retargetContentTextTabs(tabs, ruleDirPath, result.item.getDirectoryPath()); }
      catch (error) {
        DialogHelper.showInfo(contentMutationMessage(
          `Правило переименовано, но не все открытые вкладки удалось обновить: ${error.message}`,
          `The rule was renamed, but some open tabs could not be updated: ${error.message}`
        ));
      }

      // Обновить дерево и открыть корреляцию.
      await vscode.commands.executeCommand(ContentTreeProvider.refreshTreeCommand);
      if (!result.item.isFolder()) await vscode.commands.executeCommand(
        result.item.contextValue === 'Table' ? ContentTreeProvider.onTableClickCommand : ContentTreeProvider.onRuleClickCommand,
        result.item
      );
    } catch (error) {
      DialogHelper.showError(this.config.getMessage('View.Dialogs.RenameFailed'), error);
      return;
    }
  }
}
