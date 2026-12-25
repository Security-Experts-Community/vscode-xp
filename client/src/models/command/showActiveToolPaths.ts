import * as vscode from 'vscode';
import type { Configuration } from '../configuration';
import { VsCodeApiHelper } from '../../helpers/vsCodeApiHelper';

interface ToolPathItem extends vscode.QuickPickItem {
  setting?: string;
  value?: string;
}

export function showActiveToolPaths(config: Configuration): void {
  const docker = config.shouldUseDockerToolRunner();
  const edit = {
    iconPath: new vscode.ThemeIcon('gear'),
    tooltip: config.getMessage('ActivePaths.edit')
  };
  const items: ToolPathItem[] = [];
  const add = (label: string, getValue: () => string | undefined, setting?: string) => {
    const item: ToolPathItem = {
      label: config.getMessage('ActivePaths.' + label),
      setting,
      buttons: setting ? [edit] : []
    };
    try {
      item.value = getValue();
      item.detail = item.value || config.getMessage('ActivePaths.unset');
    } catch (error) {
      item.detail = error.message;
    }
    items.push(item);
  };

  add('storage', () => config.getContext().globalStorageUri.fsPath);
  if (docker) {
    const settings = config.getWorkspaceConfiguration();
    add('container', () => settings.get<string>('docker.containerName'), 'docker.containerName');
    add(
      'localDockerKbt',
      () => config.resolveHostPath(settings.get<string>('docker.localKbtDirectory')),
      'docker.localKbtDirectory'
    );
    add('dockerKbt', () => config.getKbtBaseDirectory(), 'docker.kbtBaseDirectory');
    add(
      'hostWorkspace',
      () => settings.get<string>('docker.workspaceHostPath'),
      'docker.workspaceHostPath'
    );
    add(
      'dockerWorkspace',
      () => settings.get<string>('docker.workspaceContainerPath'),
      'docker.workspaceContainerPath'
    );
  } else {
    add('versions', () => config.getKbtVersionsDirectory(), 'kbtVersionsDirectory');
    add('localKbt', () => config.getKbtBaseDirectory(), 'kbtBaseDirectory');
  }

  add('hostOutput', () => config.getBaseOutputDirectoryPath(), 'outputDirectoryPath');
  if (docker) {
    add('dockerOutput', () => config.getDockerOutputDirectoryPath(), 'docker.outputDirectoryPath');
  }

  const picker = vscode.window.createQuickPick<ToolPathItem>();
  picker.title = config.getMessage(
    'ActivePaths.title',
    docker ? 'Docker' : 'local',
    config.getToolExecutionMode()
  );
  picker.placeholder = config.getMessage('ActivePaths.copy');
  picker.items = items;
  picker.onDidHide(() => picker.dispose());
  picker.onDidTriggerItemButton(async ({ item }) => {
    picker.hide();
    const file = config.getNestedDockerSettingsFile(item.setting);
    if (file) {
      await vscode.window.showTextDocument(vscode.Uri.file(file));
      return;
    }
    await VsCodeApiHelper.openSettings('@id:xpConfig.' + item.setting);
  });
  picker.onDidAccept(async () => {
    const value = picker.selectedItems[0]?.value;
    if (value) {
      picker.hide();
      await vscode.env.clipboard.writeText(value);
    }
  });
  picker.show();
}
