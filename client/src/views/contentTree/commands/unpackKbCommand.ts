import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as vscode from 'vscode';

import { DialogHelper } from '../../../helpers/dialogHelper';
import { ExecutionResult } from '../../../helpers/processHelper';
import { VsCodeApiHelper } from '../../../helpers/vsCodeApiHelper';
import { Configuration } from '../../../models/configuration';
import { ContentTreeProvider } from '../contentTreeProvider';
import { ContentTreeBaseItem } from '../../../models/content/contentTreeBaseItem';
import { ContentHelper } from '../../../helpers/contentHelper';
import { ExceptionHelper } from '../../../helpers/exceptionHelper';
import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { Log } from '../../../extension';
import { ViewCommand } from '../../../models/command/command';
import { KbHelper } from '../../../helpers/kbHelper';
import {
  containedImportPath,
  decodeImportText,
  ImportValidationError,
  inspectUnpackedTree,
  readImportDestination
} from '../../../helpers/kbImportSafety';
import { ContentFileSetWrite, publishContentFileSet } from '../../../helpers/contentFileSetTransaction';

interface UnpackedImportOptions {
  assertActive?: () => void;
  confirmOverwrite?: (collisions: readonly string[]) => Promise<boolean>;
}

export class UnpackKbCommand extends ViewCommand {
  constructor(
    private config: Configuration,
    private selectedPackage: ContentTreeBaseItem
  ) {
    super();
  }

  public async execute(): Promise<void> {
    // Проверка наличия утилиты сборки kb-файлов.
    const knowledgeBasePackagerCli = this.config.getKbPackFullPath();
    if (!this.config.shouldUseDockerToolRunner() && !fs.existsSync(knowledgeBasePackagerCli)) {
      DialogHelper.showError(
        this.config.getMessage('Error.UtilityPathIsIncorrect', knowledgeBasePackagerCli)
      );
      await VsCodeApiHelper.openExtensionSettings(this.config.getExtensionId());
      return;
    }

    if (!this.config.isKbOpened()) {
      DialogHelper.showWarning(
        this.config.getMessage('View.ObjectTree.Message.NeedToOpenKnowledgeBase')
      );
      return;
    }

    // Выбираем kb-файл.
    const kbUris = await vscode.window.showOpenDialog({
      canSelectFolders: false,
      canSelectMany: false,
      filters: { [this.config.getMessage('View.Dialogs.KnowledgeBaseFiles')]: ['kb'] }
    });

    if (!kbUris?.length) {
      return;
    }

    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true
      },
      async (progress, cancellationToken) => {
        const assertActive = () => {
          if (cancellationToken.isCancellationRequested) throw new vscode.CancellationError();
        };
        if (cancellationToken.isCancellationRequested) return;
        Log.progress(progress, this.config.getMessage('View.ObjectTree.Progress.UnpackKbFile'));
        const kbFilePath = kbUris[0].fsPath;

        // Получаем путь к директории пакетов.
        const packageDirPath = this.selectedPackage.getContentRootPath(this.config);

        if (!fs.existsSync(packageDirPath)) {
          DialogHelper.showError(this.config.getMessage('View.Dialogs.PackageDirectoryMissing'));
          return;
        }

        // Полезно, если путь к директории временных файлов (в домашней директории) будет сокращен тильдой.
        const username = os.userInfo().username;
        Log.debug('Username:', username);

        const unpackPackagePath = this.config.getRandTmpSubDirectoryPath();
        await fs.promises.mkdir(path.dirname(unpackPackagePath), { recursive: true });
        // Exclusive ownership: an existing directory/junction is never reused as a new run.
        await fs.promises.mkdir(unpackPackagePath);

        const outputDirPath = path.join(unpackPackagePath, 'content');
        Log.debug('OutputDirPath: ', outputDirPath);

        // Типовая команда выглядит так:
        // dotnet kbpack.dll unpack -s c:\tmp\pack\esc.kb -o c:\tmp\pack\unpack\doesn_t_exist_folder
        // doesn_t_exist_folder создается самим kbtools

        const params = [knowledgeBasePackagerCli, 'unpack', '-s', kbFilePath, '-o', outputDirPath];

        const cmd = 'dotnet';
        let toolCompleted = false;
        try {
          const executeResult: ExecutionResult = await this.config
            .getToolRunner()
            .runTool(cmd, params, {
              encoding: 'utf-8',
              outputChannel: this.config.getOutputChannel(),
              checkCommandBeforeExecution: true,
              cancellationToken: cancellationToken
            });
          toolCompleted = true;
          assertActive();
          if (executeResult.isInterrupted) throw new vscode.CancellationError();
          if (
            executeResult.exitCode !== 0 ||
            !executeResult.output.includes(this.SUCCESS_SUBSTRING)
          ) {
            DialogHelper.showError(
              this.config.getMessage(
                'View.ObjectTree.Message.UnpackKbFile.DefaultErrorAddingEnvelope'
              )
            );
            return;
          }

          const imported = await UnpackKbCommand.importUnpackedContent(outputDirPath, packageDirPath, {
            assertActive,
            confirmOverwrite: async (collisions) => {
              const replace = this.config.getMessage('View.TestTables.Replace');
              const decision = await vscode.window.showWarningMessage(
                this.config.getMessage(
                  'View.ObjectTree.Message.UnpackKbFile.ConfirmOverwrite',
                  collisions.length
                ),
                { modal: true, detail: collisions.join('\n') },
                // A modal warning already gets VS Code's own Cancel action.
                replace
              );
              return decision === replace;
            }
          });
          if (!imported) return;
          // The transaction has committed. A late Cancel cannot make that committed import disappear.
          ContentTreeProvider.refresh();
          DialogHelper.showInfo(
            this.config.getMessage('View.ObjectTree.Message.UnpackKbFile.CompletedSuccessfully')
          );
        } catch (error) {
          if (
            error instanceof vscode.CancellationError ||
            (cancellationToken.isCancellationRequested && !toolCompleted)
          )
            return;
          await ExceptionHelper.show(
            error,
            toolCompleted
              ? this.config.getMessage('View.ObjectTree.Message.UnpackKbFile.ProcessingFailed')
              : this.config.getMessage('View.Dialogs.DotnetFailed', cmd)
          );
        } finally {
          // The tool promise settles only after close. This run exclusively owns the scratch root.
          await fs.promises
            .rm(unpackPackagePath, { recursive: true, force: true })
            .catch((error) =>
              Log.warn(
                `Could not remove import staging directory '${unpackPackagePath}': ${error.message}`
              )
            );
        }
      }
    );
  }

  /** Shared UI/MCP staging. Package directory names come from kbpack, including GUIDs. */
  public static async prepareUnpackedContent(
    outputDirPath: string,
    packageDirPath: string,
    assertActive?: () => void
  ): Promise<{ source: string; target: string }[]> {
    await inspectUnpackedTree(outputDirPath, assertActive);
    assertActive?.();
    // TODO: Убрать этот фикс, когда починят экспорт из PTKB
    ContentHelper.fixTables(outputDirPath);

    const destinations = new Map([
      [ContentTreeProvider.PACKAGES_DIRNAME, packageDirPath],
      [ContentTreeProvider.ROOT_USERS_CONTENT_UNPACKED_DIRNAME, packageDirPath],
      [ContentTreeProvider.MACRO_DIRNAME, path.join(path.dirname(packageDirPath), ContentTreeProvider.MACRO_DIRNAME)]
    ]);
    const files: { source: string; target: string }[] = [];
    const seen = new Set<string>();
    for (const source of await inspectUnpackedTree(outputDirPath, assertActive)) {
      assertActive?.();
      const [rootName, ...relative] = path.relative(outputDirPath, source).split(path.sep);
      const destination = destinations.get(rootName.toLowerCase());
      if (!destination) continue;
      const target = containedImportPath(destination, relative.join(path.sep));
      const key = target.toLowerCase();
      if (seen.has(key)) {
        throw new ImportValidationError(
          'unsafe-path', `Imported entries have the same destination: ${target}`
        );
      }
      seen.add(key);
      files.push({ source, target });
    }
    if (!files.length) {
      throw new ImportValidationError('empty-content', 'The unpacked package contains no importable content');
    }

    Log?.info('Converting new lines to the current OS');
    for (const { source } of files) {
      assertActive?.();
      const text = decodeImportText(await fs.promises.readFile(source));
      if (text === undefined) continue;
      const normalized = KbHelper.convertEOLToCurrOs(text);
      if (normalized !== text) {
        assertActive?.();
        await fs.promises.writeFile(source, normalized, 'utf8');
      }
    }
    assertActive?.();
    return files;
  }

  public static async importUnpackedContent(
    outputDirPath: string,
    packageDirPath: string,
    { assertActive, confirmOverwrite }: UnpackedImportOptions = {}
  ): Promise<boolean> {
    const rootContentDirPath = path.dirname(packageDirPath);
    const files = await UnpackKbCommand.prepareUnpackedContent(outputDirPath, packageDirPath, assertActive);
    const writes: ContentFileSetWrite[] = [];
    const collisions: string[] = [];
    for (const { source, target } of files) {
      assertActive?.();
      FileSystemHelper.assertNoDirtyDocuments(target);
      const content = await fs.promises.readFile(source);
      const expectedBytes = await readImportDestination(rootContentDirPath, target);
      if (expectedBytes && !expectedBytes.equals(content)) {
        collisions.push(path.relative(rootContentDirPath, target));
      }
      writes.push({ file: target, content, expectedBytes });
    }
    assertActive?.();
    if (collisions.length) {
      const approved = await confirmOverwrite?.(collisions);
      assertActive?.();
      if (!approved) return false;
    }
    await publishContentFileSet({
      root: rootContentDirPath,
      writes,
      assertCanReplace: () => {
        assertActive?.();
        for (const write of writes) FileSystemHelper.assertNoDirtyDocuments(write.file);
      }
    });
    return true;
  }

  private readonly SUCCESS_SUBSTRING = 'Knowledge base unpacking completed successfully';
}
