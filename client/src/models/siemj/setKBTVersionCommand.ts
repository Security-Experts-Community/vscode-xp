import * as vscode from 'vscode';
import * as fs from 'fs';

import { Configuration, LspTaxonomyPaths } from '../../models/configuration';
import { join } from 'path';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { Log } from '../../extension';
import { listInstalledKbtVersions } from '../../tools/kbtVersions';

export class SetKBTVersionCommand {
  static Name = 'xpContentEditor.setKBTVersion';

  static async init(config: Configuration, updateLsp?: (paths: LspTaxonomyPaths) => Promise<void>): Promise<void> {
    if (config.shouldUseDockerToolRunner()) {
      return;
    }

    const context = config.getContext();
    const setKBTVersionCommand = new SetKBTVersionCommand();

    const kbtVersionStatusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      11
    );
    kbtVersionStatusBarItem.command = this.Name;
    context.subscriptions.push(kbtVersionStatusBarItem);

    const command = vscode.commands.registerCommand(this.Name, async (kbtVersion?: string) => {
      if (kbtVersion) {
        return await setKBTVersionCommand.updateKBTVersionStatusBarItem(
          kbtVersionStatusBarItem,
          config,
          kbtVersion,
          updateLsp
        );
      }

      const kbtVersionsFolders = listInstalledKbtVersions(config.getKbtVersionsDirectory()).map(
        ({ name }) => name
      );

      const selectedKBTVersion = await vscode.window.showQuickPick(kbtVersionsFolders, {
        placeHolder: 'Select KBT version'
      });

      if (!selectedKBTVersion) {
        return;
      }

      await setKBTVersionCommand.updateKBTVersionStatusBarItem(
        kbtVersionStatusBarItem,
        config,
        selectedKBTVersion,
        updateLsp
      );
    });
    context.subscriptions.push(command);

    await setKBTVersionCommand.updateKBTVersionStatusBarItem(kbtVersionStatusBarItem, config);
  }

  /**
   * @param kbtVersion версия, выбранная пользователем. Если её нет, то версия определяется по
   * настройкам и запомненному состоянию, а отдельно подложенная в kbtBaseDirectory поставка
   * остаётся выбранной.
   */
  private async updateKBTVersionStatusBarItem(
    item: vscode.StatusBarItem,
    config: Configuration,
    kbtVersion?: string,
    updateLsp?: (paths: LspTaxonomyPaths) => Promise<void>
  ): Promise<void> {
    const isExplicitlySelected = !!kbtVersion;
    if (!kbtVersion) {
      kbtVersion = config.resolveKbtVersion();
      if (!kbtVersion) {
        Log.warn('Failed to determine the KBT version, the status bar item is hidden');
        item.hide();
        return;
      }
    }

    // Все обновления состояния и настроек ждём: иначе следующие шаги (в том числе определение
    // версии SIEMJ) читают пути ещё от предыдущей версии KBT.
    await config.setKBTVersion(kbtVersion);
    Log.info(`Current KBT version: ${kbtVersion}`);

    await config.persistKbtPaths(kbtVersion, isExplicitlySelected);

    Log.debug('-= Updating LSP configuration =-');

    const paths = await config.prepareLspTaxonomyPaths();
    Log.debug(`New LSP taxonomy path: ${paths.taxonomyPath}`);
    Log.debug(`New LSP i18n taxonomy path: ${paths.taxonomyI18nPath}`);
    await updateLsp?.(paths);

    const propertiesFile = join(config.getKbtBaseDirectory(), 'properties');

    if (fs.existsSync(propertiesFile)) {
      const kbtProperties = await FileSystemHelper.readContentFile(propertiesFile);
      if (kbtProperties) {
        Log.info(`Selected KBT tool versions:\n${kbtProperties.trim()}`);
      }
    }

    try {
      await config.setSIEMJVersion();
    } catch (error) {
      // Версия определится повторно и по требованию, ронять из-за этого выбор версии KBT незачем.
      Log.warn(`Failed to determine SIEMJ version: ${error.message}`);
    }

    item.text = kbtVersion;
    // Подсказка при наведении.
    item.tooltip = `Choose KBT version from availible.\n${config.getKbtBaseDirectory()}`;
    item.show();
  }
}
