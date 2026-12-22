import * as path from 'path';
import * as vscode from 'vscode';

import { ContentTreeProvider } from '../contentTreeProvider';
import { RuleBaseItem } from '../../../models/content/ruleBaseItem';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { Configuration } from '../../../models/configuration';
import { ViewCommand } from '../../../models/command/command';
import { NameValidator } from '../../../models/nameValidator';
import { findDirtyContentDocument, mutateContentItem } from '../../../helpers/contentItemMutation';
import { contentMutationMessage } from '../../../helpers/contentMutationMessages';

export class DuplicateTreeItemCommand extends ViewCommand {
  constructor(
    private config: Configuration,
    private selectedItem: RuleBaseItem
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
        return NameValidator.validate(ruleName, this.config, path.dirname(ruleDirPath), undefined, true);
      }
    });

    if (!userInput) {
      return;
    }

    try {
      const newRuleName = userInput.trim();
      const result = await mutateContentItem(this.selectedItem, newRuleName, true);
      if (result.retainedBackup) DialogHelper.showInfo(contentMutationMessage(`Резервная копия сохранена: ${result.retainedBackup}`, `Backup retained: ${result.retainedBackup}`));

      // Обновить дерево и открыть корреляцию.
      await vscode.commands.executeCommand(ContentTreeProvider.refreshTreeCommand);
      await vscode.commands.executeCommand(ContentTreeProvider.onRuleClickCommand, result.item);
    } catch (error) {
      DialogHelper.showError(this.config.getMessage('View.Dialogs.DuplicateFailed'), error);
      return;
    }
  }
}
