import * as fs from 'fs';
import * as os from 'os';
import * as fse from 'fs-extra';
import * as path from 'path';
import * as vscode from 'vscode';

import { DialogHelper } from '../../../helpers/dialogHelper';
import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { KbHelper } from '../../../helpers/kbHelper';
import { Configuration } from '../../../models/configuration';
import { ExceptionHelper } from '../../../helpers/exceptionHelper';
import { ContentTreeBaseItem } from '../../../models/content/contentTreeBaseItem';
import { ContentTreeProvider } from '../contentTreeProvider';
import { UserSettingsManager } from '../../../models/content/userSettingsManager';
import { ViewCommand } from '../../../models/command/command';
import { Log } from '../../../extension';
import { JsHelper } from '../../../helpers/jsHelper';
import { capturePackageDestination, hasPackageDescriptor, publishPackedFile, throwIfPackingCanceled } from '../actions/packAction';
import { isTransientContentArtifact } from '../../../helpers/transientContentArtifacts';

export class PackKbCommand extends ViewCommand {
  constructor(
    private config: Configuration,
    private selectedPackage: ContentTreeBaseItem,
    private unpackKbFilePath: string,
    private readonly options: {headless?: boolean; token?: vscode.CancellationToken} = {}
  ) {
    super();
  }

  public async execute(): Promise<void> {
    if (!this.config.isKbOpened()) {
      if (this.options.headless) throw new Error('The knowledgebase is not open.');
      DialogHelper.showWarning(
        this.config.getMessage('View.ObjectTree.Message.NeedToOpenKnowledgeBase')
      );
      return;
    }

    // Проверка наличия утилиты сборки kb-файлов.
    const knowledgeBasePackagerCli = this.config.getKbPackFullPath();
    if (!this.config.shouldUseDockerToolRunner() && !fs.existsSync(knowledgeBasePackagerCli)) {
      if (this.options.headless) throw new Error('kbpack was not found: ' + knowledgeBasePackagerCli);
      DialogHelper.showError(
        this.config.getMessage('Error.UtilityPathIsIncorrect', knowledgeBasePackagerCli)
      );
      return;
    }

    const packageObjectId = this.selectedPackage.getMetaInfo().getObjectId();
    const packageContentPrefixRegExp = /^(\S+?)-/g.exec(packageObjectId);
    if (packageContentPrefixRegExp && packageContentPrefixRegExp.length == 2) {
      const packageContentPrefix = packageContentPrefixRegExp[1];
      const currentContentPrefix = this.config.getContentPrefix();

      if (packageContentPrefix !== currentContentPrefix && !this.options.headless) {
        DialogHelper.showWarning(
          this.config.getMessage(
            'View.Dialogs.ContentPrefixMismatch',
            currentContentPrefix,
            packageObjectId
          )
        );
      }
    } else if (!this.options.headless) {
      DialogHelper.showWarning(this.config.getMessage('View.Dialogs.ContentPrefixMissing'));
    }

    return this.runTask(
      async (progress, cancellationToken) => {
        const outputRoot = path.resolve(this.config.getOutputDirectoryPath());
        let scratchDirectoryPath: string | undefined;
        try {
          throwIfPackingCanceled(cancellationToken);
          const baseline = await capturePackageDestination(this.unpackKbFilePath);
          // Выводим описание задачи.
          const packageDirPath = this.selectedPackage.getDirectoryPath();
          const packageName = path.basename(packageDirPath);
          progress.report({
            message: this.config.getMessage('View.Dialogs.PackProgress', packageName)
          });

          // Полезно, если путь к директории временных файлов (в домашней директории) будет сокращен тильдой.
          const username = os.userInfo().username;
          Log.info('Username:', username);

          // Исправляем системный путь с тильдой, утилита такого пути не понимает
          await fs.promises.mkdir(outputRoot, { recursive: true });
          scratchDirectoryPath = await fs.promises.mkdtemp(path.join(outputRoot, 'pack-'));
          const tmpPackageDirectoryPath = path.join(scratchDirectoryPath, 'source');
          const stagedOutputPath = path.join(scratchDirectoryPath, 'package.kb');
          await fs.promises.mkdir(tmpPackageDirectoryPath);

          // в objects положить пакет для сборке
          const objectsPackageDirPath = path.join(
            tmpPackageDirectoryPath,
            ContentTreeProvider.PACKAGES_DIRNAME,
            packageName
          );
          await fs.promises.mkdir(objectsPackageDirPath, { recursive: true });
          // Transaction/recovery leftovers (old rule copies with their ObjectId) are not content.
          await fse.copy(packageDirPath, objectsPackageDirPath, { filter: (source) => !isTransientContentArtifact(path.basename(source)) });
          throwIfPackingCanceled(cancellationToken);

          // Validate the actual staged snapshot, including UI runs and changes after preview.
          if (!await hasPackageDescriptor(objectsPackageDirPath)) {
            const message = this.config.getMessage('View.Dialogs.MissingPackageDescriptor', packageName);
            if (this.options.headless) throw new Error(message);
            DialogHelper.showWarning(message);
            return;
          }

          // Меняем новые строки \r\n -> \n
          const contentFullPaths = FileSystemHelper.getRecursiveFilesSync(objectsPackageDirPath);
          for (const contentFullPath of contentFullPaths) {
            throwIfPackingCanceled(cancellationToken);
            let content = await fs.promises.readFile(contentFullPath, 'utf-8');
            content = KbHelper.convertWindowsEOFToLinux(content);
            await fs.promises.writeFile(contentFullPath, content);
          }

          // Создаем contracts
          const contractsDirPath = path.join(
            tmpPackageDirectoryPath,
            Configuration.CONTRACTS_DIR_NAME
          );
          await fs.promises.mkdir(contractsDirPath, { recursive: true });

          // Создаем contracts\origins
          const originsDirPath = path.join(contractsDirPath, PackKbCommand.ORIGIN_DIRNAME);
          await fs.promises.mkdir(originsDirPath, { recursive: true });

          // Проверяем путь к контрактам и копируем их.
          const taxonomyPath = path.join(contractsDirPath, Configuration.TAXONOMY_DIR_NAME);
          await fs.promises.mkdir(taxonomyPath, { recursive: true });
          const сontractsDirectoryPath = this.config.getTaxonomyDirPath();
          await fse.copy(сontractsDirectoryPath, taxonomyPath);

          // Копируем origins из настроек
          const originObject = await UserSettingsManager.getCurrentOrigin(this.config);
          const originString = JsHelper.formatJsonObject(originObject);
          const originsDstDirPath = path.join(originsDirPath, PackKbCommand.ORIGIN_FILENAME);
          await fs.promises.writeFile(originsDstDirPath, originString);
          throwIfPackingCanceled(cancellationToken);

          // Типовая команда выглядит так:
          // dotnet kbpack.dll pack -s "c:\tmp\pack" -o "c:\tmp\pack\Esc.kb"
          Log.info('TmpPackageDirectoryPath: ', tmpPackageDirectoryPath);
          const output = await this.config
            .getToolRunner()
            .runTool(
              'dotnet',
              [
                knowledgeBasePackagerCli,
                'pack',
                '-s',
                tmpPackageDirectoryPath,
                '-o',
                stagedOutputPath
              ],
              {
                encoding: 'utf-8',
                outputChannel: this.config.getOutputChannel(),
                cancellationToken, cwd: scratchDirectoryPath,
                env: {TEMP: scratchDirectoryPath, TMP: scratchDirectoryPath, TMPDIR: scratchDirectoryPath}
              }
            );

          if (output.isInterrupted) throw new vscode.CancellationError();
          throwIfPackingCanceled(cancellationToken);
          if (
            output.exitCode === 0 &&
            output.output.includes(this.successSubstring) &&
            fs.existsSync(stagedOutputPath)
          ) {
            await publishPackedFile(stagedOutputPath, this.unpackKbFilePath, cancellationToken, baseline);
            if (!this.options.headless) DialogHelper.showInfo(
              this.config.getMessage('View.Dialogs.PackSucceeded', packageName)
            );
            return;
          }

          if (this.options.headless) throw new Error(this.config.getMessage('View.Dialogs.PackFailed', packageName));
          DialogHelper.showError(this.config.getMessage('View.Dialogs.PackFailed', packageName));
          this.config.getOutputChannel().show();
        } catch (error) {
          if (this.options.headless) throw error;
          if (
            cancellationToken.isCancellationRequested ||
            error instanceof vscode.CancellationError
          ) {
            DialogHelper.showInfo(this.config.getMessage('OperationWasAbortedByUser'));
          } else {
            ExceptionHelper.show(error, this.config.getMessage('UnexpectedError'));
          }
        } finally {
          if (scratchDirectoryPath) {
            const root = await fs.promises.realpath(outputRoot);
            const target = await fs.promises.realpath(scratchDirectoryPath);
            const relative = path.relative(root, target);
            if (
              relative &&
              relative !== '..' &&
              !relative.startsWith('..' + path.sep) &&
              !path.isAbsolute(relative) &&
              !(await fs.promises.lstat(scratchDirectoryPath)).isSymbolicLink()
            ) {
              await fs.promises.rm(scratchDirectoryPath, { recursive: true, force: true });
            } else {
              Log.warn(
                `Refusing to clean an unexpected package scratch directory: ${scratchDirectoryPath}`
              );
            }
          }
        }
      }
    );
  }

  private async runTask(task: (progress: vscode.Progress<{message?: string}>, token: vscode.CancellationToken) => Promise<void>): Promise<void> {
    if (!this.options.headless) return vscode.window.withProgress({location: vscode.ProgressLocation.Notification, cancellable: true}, task);
    const cancellation = this.options.token ? undefined : new vscode.CancellationTokenSource();
    try {await task({report() {}}, this.options.token ?? cancellation!.token);}
    finally {cancellation?.dispose();}
  }

  public static ORIGIN_FILENAME = 'origins.json';
  public static ORIGIN_DIRNAME = 'origins';

  private readonly successSubstring = 'Knowledge base package creation completed successfully';
}
