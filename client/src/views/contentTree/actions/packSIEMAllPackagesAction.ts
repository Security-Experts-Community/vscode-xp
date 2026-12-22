import * as fs from 'fs';
import { contentMutationMessage } from '../../../helpers/contentMutationMessages';
import * as fse from 'fs-extra';
import * as path from 'path';
import * as vscode from 'vscode';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { KbHelper } from '../../../helpers/kbHelper';
import { Configuration } from '../../../models/configuration';
import { PackAction, hasPackageDescriptor, capturePackageDestination, publishPackedFile, throwIfPackingCanceled, withPackingProgress } from './packAction';
import { isTransientContentArtifact } from '../../../helpers/transientContentArtifacts';

export class PackSIEMAllPackagesAction implements PackAction {
  constructor(private config: Configuration, private readonly selected?: string) {}

  private async source(root: string): Promise<string> {
    const name = this.selected;
    if (name === undefined) return root;
    const invalid = () => new Error(contentMutationMessage(
      'Укажите имя существующего пакета из каталога packages.',
      'Specify the name of an existing package in the packages directory.'));
    if (typeof name !== 'string' || !name || name !== name.trim() ||
        name === '.' || name === '..' || /[\\/:]/.test(name) ||
        isTransientContentArtifact(name)) throw invalid();
    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    if (!entries.some(entry => entry.name === name && entry.isDirectory())) throw invalid();
    const directory = path.join(root, name);
    if (!await hasPackageDescriptor(directory))
      throw new Error(this.config.getMessage('View.Dialogs.MissingPackageDescriptor', name));
    return directory;
  }

  public async run(packagePath: string, emitter: vscode.EventEmitter<string>, taskToken?: vscode.CancellationToken): Promise<void> {
    throwIfPackingCanceled(taskToken);
    const rootName = path.basename(packagePath);
    const source = await this.source(packagePath);
    throwIfPackingCanceled(taskToken);
    const packageName = this.selected ?? rootName;
    const fileInfos = await vscode.window.showSaveDialog({
      title: this.config.getMessage('Tasks.SavePackage'),
      saveLabel: this.config.getMessage('Save'),
      filters: { [this.config.getMessage('View.Dialogs.KnowledgeBaseFiles')]: ['kb'] },
      defaultUri: vscode.Uri.file(packageName)
    });
    throwIfPackingCanceled(taskToken);
    if (!fileInfos) throw new vscode.CancellationError();

    const target = path.resolve(fileInfos.fsPath);
    const baseline = await capturePackageDestination(target);
    const packager = this.config.getKbPackFullPath();
    if (!this.config.shouldUseDockerToolRunner() && !fs.existsSync(packager))
      throw new Error(this.config.getMessage('Tasks.ToolMissing', packager));

    return withPackingProgress(this.config.getMessage('Tasks.Packing', packageName), taskToken,
      async (progress, token) => {
        const outputRoot = path.resolve(this.config.getOutputDirectoryPath());
        await fs.promises.mkdir(outputRoot, { recursive: true });
        throwIfPackingCanceled(token);
        const scratch = await fs.promises.mkdtemp(path.join(outputRoot, 'packing-'));
        try {
          const sourceRoot = path.join(scratch, 'source');
          const objects = path.join(sourceRoot, rootName);
          const destination = this.selected === undefined ? objects : path.join(objects, this.selected);
          progress.report({ message: this.config.getMessage('Tasks.Copying', packageName) });
          throwIfPackingCanceled(token);
          // Await all I/O before cleanup, including cancellation that arrived during a copy.
          if (this.selected !== undefined) await this.source(packagePath);
          throwIfPackingCanceled(token);
          await fse.copy(source, destination, { filter: file => !isTransientContentArtifact(path.basename(file)) });
          throwIfPackingCanceled(token);
          const files = FileSystemHelper.getRecursiveFilesSync(objects);
          // A successful CLI exit can still mean that one package was silently omitted.
          const names = new Set(files.filter(file => /\.(?:xp|co|en|agr|tl|flt)$/i.test(file) ||
            (path.basename(file) === 'metainfo.yaml' && path.basename(path.dirname(file)) === '_meta'))
            .map(file => path.relative(objects, file).split(path.sep)[0]));
          if (!names.size || (this.selected !== undefined && (names.size !== 1 || !names.has(this.selected))))
            throw new Error(this.config.getMessage('Tasks.PackFailed', packageName));
          for (const name of names) {
            throwIfPackingCanceled(token);
            if (!await hasPackageDescriptor(path.join(objects, name)))
              throw new Error(this.config.getMessage('View.Dialogs.MissingPackageDescriptor', name));
          }
          for (const file of files) {
            throwIfPackingCanceled(token);
            const content = await fs.promises.readFile(file, 'utf-8');
            throwIfPackingCanceled(token);
            await fs.promises.writeFile(file, KbHelper.convertWindowsEOFToLinux(content));
          }
          const taxonomy = path.join(sourceRoot, Configuration.CONTRACTS_DIR_NAME, 'taxonomy');
          throwIfPackingCanceled(token);
          await fse.copy(this.config.getTaxonomyDirPath(), taxonomy);
          throwIfPackingCanceled(token);

          const stagedResult = path.join(scratch, 'result.kb');
          const args = [packager, 'pack', '-s', sourceRoot, '-o', stagedResult];
          emitter.fire('XP:: dotnet ' + args.map(argument => JSON.stringify(argument)).join(' ') + '\r\n');
          const result = await this.config.getToolRunner().runTool('dotnet', args, {
            encoding: 'utf-8', cancellationToken: token
          });
          if (result.isInterrupted) throw new vscode.CancellationError();
          throwIfPackingCanceled(token);
          emitter.fire(result.output);
          if (result.exitCode !== 0 ||
            !result.output.includes('Knowledge base package creation completed successfully') ||
            !fs.existsSync(stagedResult))
            throw new Error(this.config.getMessage('Tasks.PackFailed', packageName));

          // Do not unlink the previous package; replace it only after a valid result is ready.
          await publishPackedFile(stagedResult, target, token, baseline);
          if (!token.isCancellationRequested)
            await DialogHelper.showInfo(this.config.getMessage('Tasks.PackSucceeded', packageName));
        } finally {
          // This exact random directory belongs to this invocation, never to the user.
          const relative = path.relative(outputRoot, path.resolve(scratch));
          if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
            await fs.promises.rm(scratch, { recursive: true, force: true });
        }
      });
  }
}
