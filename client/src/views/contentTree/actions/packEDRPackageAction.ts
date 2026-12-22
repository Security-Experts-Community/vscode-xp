import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { DialogHelper } from '../../../helpers/dialogHelper';
import { ProcessHelper } from '../../../helpers/processHelper';
import { Configuration } from '../../../models/configuration';
import { PackAction, throwIfPackingCanceled, withPackingProgress } from './packAction';

export class PackEDRAllPackagesAction implements PackAction {
  constructor(private config: Configuration) {}

  public async run(packagePath: string, emitter: vscode.EventEmitter<string>, taskToken?: vscode.CancellationToken): Promise<void> {
    throwIfPackingCanceled(taskToken);
    const packageName = path.basename(packagePath);
    const platform = packageName.charAt(0).toUpperCase() + packageName.slice(1);
    const selected = await vscode.window.showOpenDialog({
      title: this.config.getMessage('Tasks.SelectEdrModule', platform),
      canSelectMany: false,
      canSelectFolders: true,
      canSelectFiles: false,
      openLabel: this.config.getMessage('Tasks.SelectDirectory'),
      defaultUri: vscode.Uri.file(packagePath)
    });
    throwIfPackingCanceled(taskToken);
    if (!selected?.length) throw new vscode.CancellationError();
    const moduleDirectory = selected[0].fsPath;
    const expectedFolder = { windows: 'correlator', linux: 'correlator_linux' }[packageName];
    if (!expectedFolder)
      throw new Error(this.config.getMessage('Tasks.UnsupportedMode', packageName));
    if (!moduleDirectory.split(path.sep).some(part => part.toLowerCase() === expectedFolder))
      throw new Error(this.config.getMessage('Tasks.InvalidEdrModule', platform));

    const metainfoPath = path.join(packagePath, 'metainfo.json');
    if (!fs.existsSync(metainfoPath))
      throw new Error(this.config.getMessage('Tasks.FileMissing', metainfoPath));
    const packager = path.join(this.config.getBuildToolsDirectoryFullPath(), 'soldr-build', 'gen_correlator_config.exe');
    if (!fs.existsSync(packager))
      throw new Error(this.config.getMessage('Tasks.ToolMissing', packager));

    return withPackingProgress(this.config.getMessage('Tasks.Packing', packageName), taskToken,
      async (_progress, token) => {
        throwIfPackingCanceled(token);
        const args = [
          '--mvdir', moduleDirectory,
          '--crdir', this.config.getOutputDirectoryPath(packageName),
          '--taxonomy', this.config.getTaxonomyFullPath(),
          '--metainfo', metainfoPath
        ];
        emitter.fire('XP:: ' + [packager, ...args].map(argument => JSON.stringify(argument)).join(' ') + '\r\n');
        const result = await ProcessHelper.execute(packager, args, {
          encoding: 'utf-8', cancellationToken: token
        });
        if (result.isInterrupted) throw new vscode.CancellationError();
        throwIfPackingCanceled(token);
        // Do not publish a cancelled child's partial output as successful results.
        emitter.fire(result.output);
        if (result.exitCode !== 0 || !result.output.includes('done'))
          throw new Error(this.config.getMessage('Tasks.PackFailed', packageName));
        await DialogHelper.showInfo(this.config.getMessage('Tasks.PackSucceeded', packageName));
      });
  }
}
