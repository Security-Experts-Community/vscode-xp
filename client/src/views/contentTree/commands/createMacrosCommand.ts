import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

import { RuleBaseItem } from '../../../models/content/ruleBaseItem';
import { ContentTreeProvider } from '../contentTreeProvider';
import { Configuration } from '../../../models/configuration';
import { NameValidator } from '../../../models/nameValidator';
import { Macros } from '../../../models/content/macros';
import { ViewCommand } from '../../../models/command/command';
import { ContentHelper } from '../../../helpers/contentHelper';
import { isWithinContentDirectory } from '../../../helpers/contentDirectoryTransaction';
import { contentMutationMessage } from '../../../helpers/contentMutationMessages';
import { withContentWriteLock } from '../../../helpers/resourceWriteCoordinator';

export class CreateMacroCommand extends ViewCommand {
  public constructor(
    private config: Configuration,
    private parentItem: RuleBaseItem
  ) {
    super();
  }

  public async execute(): Promise<void> {
    const userInput = await vscode.window.showInputBox({
      ignoreFocusOut: true,
      placeHolder: this.config.getMessage('MacrosName'),
      prompt: this.config.getMessage('MacrosName'),
      validateInput: (ruleName) => {
        return NameValidator.validate(ruleName, this.config, this.parentItem.getDirectoryPath(), undefined, true);
      }
    });

    if (!userInput) {
      return;
    }

    const macros = await this.create(userInput);
    await ContentTreeProvider.refresh(this.parentItem);
    await ContentTreeProvider.selectItem(macros);
  }

  public async create(input: string): Promise<Macros> {
    const name = input.trim();
    const selectedDirectory = this.parentItem?.getDirectoryPath();
    const knowledgebase = this.config.getKbFullPath();
    const invalidParent = () => new Error(contentMutationMessage(
      'Выберите обычный каталог внутри текущей базы знаний.',
      'Select an ordinary folder in the current knowledge base.'
    ));
    if (!selectedDirectory || !knowledgebase) throw invalidParent();
    const parentPath = path.resolve(selectedDirectory);
    const checkParent = () => {
      const currentKb = this.config.getKbFullPath();
      if (!currentKb || path.relative(knowledgebase, currentKb) ||
          !isWithinContentDirectory(knowledgebase, parentPath) ||
          !isWithinContentDirectory(fs.realpathSync(knowledgebase), parentPath) ||
          path.relative(parentPath, fs.realpathSync(parentPath))) throw invalidParent();
    };
    const validate = () => {
      const invalid = NameValidator.validate(name, this.config, parentPath, undefined, true);
      if (invalid) throw new Error(invalid);
    };
    validate();
    checkParent();
    const target = path.join(parentPath, name);

    return withContentWriteLock(target, async () => {
      checkParent();
      validate();
      fs.mkdirSync(target);
      const reserved = fs.lstatSync(target, { bigint: true });
      const isReservation = () => {
        const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
        return current?.isDirectory() && current.dev === reserved.dev && current.ino === reserved.ino &&
          current.birthtimeMs === reserved.birthtimeMs;
      };

      try {
        const macros = await Macros.create(name, parentPath);
        ContentHelper.addCreationAuthor(macros, this.config);
        const objectId = macros.generateObjectId();
        if (objectId) macros.getMetaInfo().setObjectId(objectId);
        macros.setCommand({
          command: ContentTreeProvider.onRuleClickCommand,
          title: this.config.getMessage('View.Dialogs.OpenFile'),
          arguments: [macros]
        });
        await macros.save(undefined, () => {
          checkParent();
          if (!isReservation()) throw new Error(contentMutationMessage(
            `Каталог фильтра изменился во время создания: ${target}`,
            `The filter directory changed during creation: ${target}`
          ));
        });
        return macros;
      } catch (error) {
        try {
          // Remove only this reservation. rmdir also refuses a directory populated by an external writer.
          if (reserved.ino !== BigInt(0) && isReservation()) fs.rmdirSync(target);
        } catch (cleanup) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(cleanup.code)) error.message += `\n${cleanup.message}`;
        }
        throw error;
      }
    });
  }
}
