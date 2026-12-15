import * as vscode from 'vscode';

import { Configuration } from '../configuration';
import { Command } from './command';
import { Log } from '../../extension';
import type { CleanupTarget } from '../../tools/runtimeDirectories';

export class ClearRuntimeFilesCommand extends Command {
  public static readonly NAME = 'xp.commonCommands.clearRuntimeFiles';

  constructor(private config: Configuration) {
    super();
  }

  public static init(config: Configuration): vscode.Disposable {
    const command = vscode.commands.registerCommand(ClearRuntimeFilesCommand.NAME, async () => {
      await new ClearRuntimeFilesCommand(config).execute();
    });
    config.getContext().subscriptions.push(command);
    return command;
  }

  public async execute(): Promise<boolean> {
    const options: Array<{ label: string; target: CleanupTarget }> = [
      {
        label: this.config.getMessage('Command.ClearRuntimeFiles.Category.Runs'),
        target: 'runs'
      },
      {
        label: this.config.getMessage('Command.ClearRuntimeFiles.Category.Cache'),
        target: 'cache'
      },
      {
        label: this.config.getMessage('Command.ClearRuntimeFiles.Category.Results'),
        target: 'results'
      }
    ];
    const selected = await vscode.window.showQuickPick(options, {
      placeHolder: this.config.getMessage('Command.ClearRuntimeFiles.SelectCategory')
    });
    if (!selected) {
      return false;
    }

    if (selected.target === 'results') {
      const confirmation = await vscode.window.showWarningMessage(
        this.config.getMessage('Command.ClearRuntimeFiles.ConfirmResults'),
        { modal: true },
        this.config.getMessage('Command.ClearRuntimeFiles.Confirm')
      );
      if (!confirmation) {
        return false;
      }
    }

    try {
      const removedCount = await this.config.clearRuntimeFiles(selected.target);
      const messageKey =
        removedCount > 0
          ? 'Command.ClearRuntimeFiles.Success'
          : 'Command.ClearRuntimeFiles.NothingToRemove';
      await vscode.window.showInformationMessage(this.config.getMessage(messageKey, removedCount));
      return true;
    } catch (error) {
      Log.warn(`Failed to clear XP runtime files (${selected.target})`, error);
      await vscode.window.showErrorMessage(
        this.config.getMessage('Command.ClearRuntimeFiles.Error', String(error))
      );
      return false;
    }
  }
}
