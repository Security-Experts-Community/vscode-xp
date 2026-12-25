import * as fs from 'fs';
import * as fse from 'fs-extra';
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
        'Путь к утилите сборке kb-файла задан не верно. Измените его в настройках и повторите попытку'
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
      filters: { 'Knowledge base (*.kb)': ['kb'] }
    });

    if (!kbUris) {
      return;
    }

    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true
      },
      async (progress, cancellationToken) => {
        Log.progress(progress, this.config.getMessage('View.ObjectTree.Progress.UnpackKbFile'));
        const kbFilePath = kbUris[0].fsPath;

        // Получаем путь к директории пакетов.
        const packageDirPath = this.selectedPackage.getContentRootPath(Configuration.get());

        if (!fs.existsSync(packageDirPath)) {
          DialogHelper.showError(`Не существует такой папки для пакетов`);
          return;
        }

        // Полезно, если путь к директории временных файлов (в домашней директории) будет сокращен тильдой.
        const username = os.userInfo().username;
        Log.debug('Username:', username);

        const unpackPackagePath = this.config.getRandTmpSubDirectoryPath();
        await fs.promises.mkdir(unpackPackagePath, { recursive: true });

        const kbFileName = path.parse(kbFilePath).name;
        const outputDirPath = path.join(unpackPackagePath, kbFileName);
        Log.debug('OutputDirPath: ', outputDirPath);

        // Типовая команда выглядит так:
        // dotnet kbpack.dll unpack -s c:\tmp\pack\esc.kb -o c:\tmp\pack\unpack\doesn_t_exist_folder
        // doesn_t_exist_folder создается самим kbtools

        const params = [knowledgeBasePackagerCli, 'unpack', '-s', kbFilePath, '-o', outputDirPath];

        const cmd = 'dotnet';
        let executeResult: ExecutionResult;
        try {
          executeResult = await this.config.getToolRunner().runTool(cmd, params, {
            encoding: 'utf-8',
            outputChannel: this.config.getOutputChannel(),
            checkCommandBeforeExecution: true,
            cancellationToken: cancellationToken
          });
        } catch (error) {
          ExceptionHelper.show(
            error,
            `Ошибка выполнения команды ${cmd}. Возможно, не был установлены [.NET Runtime](https://dotnet.microsoft.com/en-us/download/dotnet/6.0) или не добавлен путь к нему в переменную PATH`
          );
          return;
        }

        if (!executeResult.output.includes(this.SUCCESS_SUBSTRING)) {
          DialogHelper.showError(
            this.config.getMessage(
              'View.ObjectTree.Message.UnpackKbFile.DefaultErrorAddingEnvelope'
            )
          );
          return;
        }

        await UnpackKbCommand.importUnpackedContent(outputDirPath, packageDirPath);
        ContentTreeProvider.refresh();
        DialogHelper.showInfo(
          this.config.getMessage('View.ObjectTree.Message.UnpackKbFile.CompletedSuccessfully')
        );
      }
    );
  }

  public static async importUnpackedContent(
    outputDirPath: string,
    packageDirPath: string
  ): Promise<void> {
    // TODO: Убрать этот фикс, когда починят экспорт из PTKB
    ContentHelper.fixTables(outputDirPath);

    // Меняем новые строки \n для текущей ОС
    Log?.info('Converting new lines to the current OS');
    const contentFullPaths = FileSystemHelper.getRecursiveFilesSync(outputDirPath);
    for (const contentFullPath of contentFullPaths) {
      let content = await FileSystemHelper.readContentFile(contentFullPath);
      content = KbHelper.convertEOLToCurrOs(content);
      await fs.promises.writeFile(contentFullPath, content);
    }

    // Сохраняем системные имена каталогов, в том числе GUID.
    const packagesPath = path.join(outputDirPath, ContentTreeProvider.PACKAGES_DIRNAME);
    if (fs.existsSync(packagesPath)) {
      Log?.info('Copying the unpacked package to the target directory');
      await fse.copy(packagesPath, packageDirPath, { overwrite: true });
    }

    // Пользовательские правила и директории, которые просто лежат в корне KB.
    const objectsPackagePath = path.join(
      outputDirPath,
      ContentTreeProvider.ROOT_USERS_CONTENT_UNPACKED_DIRNAME
    );
    if (fs.existsSync(objectsPackagePath)) {
      await fse.copy(objectsPackagePath, packageDirPath, { overwrite: true });
    }

    // Обновляем макросы
    const macroPackagePath = path.join(outputDirPath, ContentTreeProvider.MACRO_DIRNAME);
    if (fs.existsSync(macroPackagePath)) {
      Log?.info('Unpacking macros from a package');
      const macroDirPath = path.join(
        path.dirname(packageDirPath),
        ContentTreeProvider.MACRO_DIRNAME
      );
      await fse.copy(macroPackagePath, macroDirPath);
    }
  }

  private readonly SUCCESS_SUBSTRING = 'Knowledge base unpacking completed successfully';
}
