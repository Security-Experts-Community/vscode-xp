import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import {
  ExecutionProcessOptions,
  ExecutionResult,
  ProcessHelper
} from '../helpers/processHelper';
import { XpException } from '../models/xpException';
import { ToolBackendUnavailableException } from '../models/toolBackendUnavailableException';
import { Configuration } from '../models/configuration';
import { Log } from '../extension';
import {
  DEFAULT_CONTAINER_KBT_BASE_DIRECTORY,
  getContainerToolRelativePath,
  getLocalSdkCliDirectory,
  getLocalToolRelativePath,
  getNormalizeToolPermissionsShellCommand
} from './kbtToolPaths';
import { PathMapper, PathMapping } from './pathMapper';
import { HostPathOutputChannel } from './hostPathOutputChannel';

export type ToolExecutionMode = 'auto' | 'local' | 'docker';

function t(key: string, ...args: (string | number)[]): string {
  return Configuration.get().getMessage(key, ...args);
}

export interface ToolRunOptions extends ExecutionProcessOptions {
  cwd?: string;
}

export interface ToolRunner {
  runTool(command: string, args: string[], options?: ToolRunOptions): Promise<ExecutionResult>;
  runKbt(args: string[], options?: ToolRunOptions): Promise<ExecutionResult>;
  runSiemj(args: string[], options?: ToolRunOptions): Promise<ExecutionResult>;
  runNormalizer(args: string[], options?: ToolRunOptions): Promise<ExecutionResult>;
}

export interface ToolRunnerFactoryOptions {
  mode: ToolExecutionMode;
  kbtBaseDirectory?: string;
  outputDirectoryPath?: string;
  docker: DockerToolRunnerOptions;
}

export interface DockerToolRunnerOptions {
  containerName?: string;
  composeFile?: string;
  serviceName?: string;
  workspaceHostPath?: string;
  workspaceContainerPath?: string;
  kbtBaseDirectory?: string;
  outputDirectoryPath?: string;
  extraMappings?: PathMapping[];
}

export class LocalToolRunner implements ToolRunner {
  private static readonly permissionsNormalizedFor = new Set<string>();

  constructor(private readonly kbtBaseDirectory?: string) {}

  public runTool(
    command: string,
    args: string[],
    options: ToolRunOptions = {}
  ): Promise<ExecutionResult> {
    return ProcessHelper.execute(command, args, options);
  }

  public runKbt(args: string[], options?: ToolRunOptions): Promise<ExecutionResult> {
    return this.runTool(this.resolveKbtTool(getLocalToolRelativePath('kbtools')), args, options);
  }

  public runSiemj(args: string[], options?: ToolRunOptions): Promise<ExecutionResult> {
    return this.runTool(this.resolveKbtTool(getLocalToolRelativePath('siemj')), args, options);
  }

  public runNormalizer(args: string[], options?: ToolRunOptions): Promise<ExecutionResult> {
    return this.runTool(this.resolveKbtTool(getLocalToolRelativePath('normalize')), args, options);
  }

  private resolveKbtTool(relativePath: string): string {
    if (!this.kbtBaseDirectory) {
      throw new XpException(t('ToolRunner.KbtBaseDirectoryIsNotSet'));
    }

    const fullPath = path.join(this.kbtBaseDirectory, relativePath);
    if (!fs.existsSync(fullPath)) {
      throw new XpException(t('ToolRunner.ToolIsNotFound', fullPath));
    }

    this.ensureSdkCliToolsExecutable();
    return fullPath;
  }

  /**
   * siemj сам запускает утилиты из `xp-sdk/cli`, и если у какой-то из них нет бита исполнения,
   * шаг падает с `Permission denied`. Проверяем права один раз за сессию на каждую поставку KBT.
   */
  private ensureSdkCliToolsExecutable(): void {
    if (
      process.platform === 'win32' ||
      LocalToolRunner.permissionsNormalizedFor.has(this.kbtBaseDirectory)
    ) {
      return;
    }
    LocalToolRunner.permissionsNormalizedFor.add(this.kbtBaseDirectory);

    const cliDirectory = getLocalSdkCliDirectory(this.kbtBaseDirectory);
    if (!fs.existsSync(cliDirectory)) {
      return;
    }

    try {
      for (const entry of fs.readdirSync(cliDirectory, { withFileTypes: true })) {
        if (!entry.isFile()) {
          continue;
        }

        const filePath = path.join(cliDirectory, entry.name);
        const mode = fs.statSync(filePath).mode;
        if ((mode & 0o111) !== 0o111) {
          fs.chmodSync(filePath, mode | 0o111);
          Log.info(`Made XP tool executable: '${filePath}'`);
        }
      }
    } catch (error) {
      Log.warn(`Failed to make XP tools in '${cliDirectory}' executable: ${error.message}`);
    }
  }
}

export class DockerToolRunner implements ToolRunner {
  private static dockerAvailable = false;
  private static readonly containerRunningCheckedAt = new Map<string, number>();
  private static readonly CONTAINER_CHECK_TTL_MS = 10_000;
  private static readonly permissionsNormalizedFor = new Set<string>();

  private readonly pathMapper: PathMapper;

  constructor(private readonly options: DockerToolRunnerOptions) {
    this.pathMapper = new PathMapper({
      workspaceHostPath: options.workspaceHostPath,
      workspaceContainerPath: options.workspaceContainerPath,
      extraMappings: options.extraMappings
    });
  }

  private async prepareContainer(): Promise<string> {
    await this.ensureDockerAvailable();
    const containerName = await this.getContainerName();
    await this.ensureContainerRunning(containerName);
    await this.ensureSdkCliToolsExecutable(containerName);
    return containerName;
  }

  public async getLanguageServer() {
    const container = await this.prepareContainer();
    const executable = this.getContainerKbtTool(getContainerToolRelativePath('xplang'));
    const check = await ProcessHelper.execute(
      'docker',
      ['exec', container, 'test', '-x', executable],
      { encoding: 'utf-8' }
    );
    if (check.exitCode !== 0) {
      Log.warn(`XPLang is unavailable in ${container} at '${executable}': ${check.output.trim()}`);
      return undefined;
    }

    return {
      container,
      executable,
      args: this.buildDockerExecArgs(container, executable, [])
    };
  }

  public async runTool(
    command: string,
    args: string[],
    options: ToolRunOptions = {}
  ): Promise<ExecutionResult> {
    const containerName = await this.prepareContainer();

    const mappingValidation = this.pathMapper.validateMapping();
    if (!mappingValidation.isValid) {
      throw new ToolBackendUnavailableException(t('ToolRunner.PathMappingIsNotConfigured'));
    }

    const mappedCommand = this.mapCommand(command);
    const { args: mappedArgs, tempFiles } = await this.mapArgs(args);
    // Пользователю показываем хостовые пути, а в result.output оставляем контейнерные:
    // по ним вывод разбирается и файлы читаются из контейнера.
    const hostPathOutput = options.outputChannel
      ? new HostPathOutputChannel(options.outputChannel, this.pathMapper)
      : undefined;

    try {
      const dockerArgs = this.buildDockerExecArgs(containerName, mappedCommand, mappedArgs, options);

      const result = await ProcessHelper.execute('docker', dockerArgs, {
        ...options,
        outputChannel: hostPathOutput,
        encoding: options.encoding ?? 'utf-8'
      });

      // Ошибки окружения ниже означают, что утилита вообще не запустилась (нет смысла
      // разбирать её вывод), поэтому о них сообщаем всегда — в отличие от «обычных» ненулевых
      // кодов, которые может вернуть штатно не прошедший тест.
      if (result.exitCode === 127 || result.output.includes('executable file not found')) {
        throw new ToolBackendUnavailableException(
          t('ToolRunner.ToolIsNotFoundInContainer', containerName, mappedCommand)
        );
      }

      if (
        process.platform === 'darwin' &&
        !result.isInterrupted &&
        (result.exitCode === 132 || result.exitCode === 133)
      ) {
        throw new XpException(t('ToolRunner.IncompatibleArchitecture', result.exitCode));
      }

      // Прочие ненулевые коды не считаем фатальными на уровне раннера: их интерпретирует
      // вызывающий (по выводу/созданным файлам). Так поведение совпадает с LocalToolRunner.
      return result;
    } finally {
      hostPathOutput?.flush();
      await this.cleanupTempFiles(tempFiles);
    }
  }

  public runKbt(args: string[], options?: ToolRunOptions): Promise<ExecutionResult> {
    return this.runTool(this.getContainerKbtTool(getContainerToolRelativePath('kbtools')), args, options);
  }

  public runSiemj(args: string[], options?: ToolRunOptions): Promise<ExecutionResult> {
    return this.runTool(this.getContainerKbtTool(getContainerToolRelativePath('siemj')), args, options);
  }

  public runNormalizer(args: string[], options?: ToolRunOptions): Promise<ExecutionResult> {
    return this.runTool(
      this.getContainerKbtTool(getContainerToolRelativePath('normalize')),
      args,
      options
    );
  }

  public getPathMapper(): PathMapper {
    return this.pathMapper;
  }

  public buildDockerExecArgs(
    containerName: string,
    command: string,
    args: string[],
    options: ToolRunOptions = {}
  ): string[] {
    const dockerArgs = ['exec', '-i'];

    if (options.cwd) {
      dockerArgs.push('-w', this.pathMapper.hostToContainer(options.cwd));
    }

    // Пробрасываем переменные окружения внутрь контейнера, транслируя host-пути в container-пути.
    for (const [name, value] of Object.entries(options.env ?? {})) {
      dockerArgs.push('-e', `${name}=${this.pathMapper.hostToContainer(value)}`);
    }

    dockerArgs.push(containerName, command, ...args);
    return dockerArgs;
  }

  private async ensureDockerAvailable(): Promise<void> {
    // `docker version` — сравнительно медленная команда, а доступность Docker в рамках сессии
    // практически не меняется. Кэшируем успешную проверку на уровне класса, чтобы не гонять её
    // перед каждым `docker exec` (новый экземпляр раннера создаётся на каждую операцию).
    if (DockerToolRunner.dockerAvailable) {
      return;
    }

    const result = await ProcessHelper.execute('docker', ['version'], {
      encoding: 'utf-8',
      checkCommandBeforeExecution: true
    });

    if (result.exitCode !== 0) {
      throw new ToolBackendUnavailableException(t('ToolRunner.DockerIsNotInstalled'));
    }

    DockerToolRunner.dockerAvailable = true;
  }

  private async ensureContainerRunning(containerName: string): Promise<void> {
    // Кэшируем результат проверки на короткое время, чтобы серия последовательных вызовов
    // (например, инициализация LSP или прогон теста) не порождала по `docker inspect` на каждый
    // вызов. TTL небольшой, поэтому остановленный контейнер будет замечен достаточно быстро.
    const lastCheck = DockerToolRunner.containerRunningCheckedAt.get(containerName);
    if (lastCheck !== undefined && Date.now() - lastCheck < DockerToolRunner.CONTAINER_CHECK_TTL_MS) {
      return;
    }

    const result = await ProcessHelper.execute(
      'docker',
      ['inspect', '-f', '{{.State.Running}}', containerName],
      { encoding: 'utf-8' }
    );

    if (result.exitCode !== 0 || !result.output.trim().includes('true')) {
      DockerToolRunner.containerRunningCheckedAt.delete(containerName);
      throw new ToolBackendUnavailableException(
        t('ToolRunner.ContainerIsNotRunning', containerName),
        true
      );
    }

    DockerToolRunner.containerRunningCheckedAt.set(containerName, Date.now());
  }

  /**
   * siemj сам запускает утилиты из `xp-sdk/cli`, и если у какой-то из них нет бита исполнения,
   * шаг падает с `Permission denied`. Мастер установки нормализует права, но KBT может попасть
   * в контейнер и в обход него, поэтому проверяем права один раз за сессию на каждую поставку.
   */
  private async ensureSdkCliToolsExecutable(containerName: string): Promise<void> {
    const kbtBaseDirectory = this.options.kbtBaseDirectory || DEFAULT_CONTAINER_KBT_BASE_DIRECTORY;
    const cacheKey = `${containerName}:${kbtBaseDirectory}`;
    if (DockerToolRunner.permissionsNormalizedFor.has(cacheKey)) {
      return;
    }
    DockerToolRunner.permissionsNormalizedFor.add(cacheKey);

    const result = await ProcessHelper.execute(
      'docker',
      ['exec', containerName, 'sh', '-c', getNormalizeToolPermissionsShellCommand(kbtBaseDirectory)],
      { encoding: 'utf-8' }
    );

    if (result.exitCode !== 0) {
      Log.warn(
        `Failed to make XP tools in '${containerName}:${kbtBaseDirectory}' executable: ${result.output.trim()}`
      );
    }
  }

  private async getContainerName(): Promise<string> {
    if (this.options.containerName) {
      return this.options.containerName;
    }

    const discovered = await this.discoverContainer();
    if (discovered) {
      return discovered;
    }

    throw new ToolBackendUnavailableException(t('ToolRunner.ContainerIsNotSelected'), true);
  }

  private async discoverContainer(): Promise<string | undefined> {
    const containers = await ProcessHelper.execute(
      'docker',
      ['ps', '--format', '{{.Names}}'],
      { encoding: 'utf-8' }
    );

    if (containers.exitCode !== 0) {
      return undefined;
    }

    const names = containers.output
      .split(/\r?\n/)
      .map((name) => name.trim())
      .filter((name) => name);

    const xpNamed = names.find((name) => /vscode.*xp|xp.*workspace|knowledgebase|kbt/i.test(name));
    if (xpNamed) {
      return xpNamed;
    }

    const mounted = await this.discoverContainerByInspect(names);
    if (mounted) {
      return mounted;
    }

    return undefined;
  }

  private async discoverContainerByInspect(names: string[]): Promise<string | undefined> {
    for (const name of names) {
      const result = await ProcessHelper.execute(
        'docker',
        [
          'inspect',
          '--format',
          '{{json .Config.Labels}} {{json .Mounts}}',
          name
        ],
        { encoding: 'utf-8' }
      );

      if (result.exitCode !== 0) {
        continue;
      }

      if (this.containerMatchesConfiguration(result.output)) {
        return name;
      }
    }

    return undefined;
  }

  private containerMatchesConfiguration(inspectOutput: string): boolean {
    const workspaceHostPath = this.options.workspaceHostPath;
    const workspaceContainerPath = this.options.workspaceContainerPath;

    if (!workspaceHostPath && !workspaceContainerPath) {
      return false;
    }

    return [workspaceHostPath, workspaceContainerPath]
      .filter((value) => value)
      .some((value) => inspectOutput.includes(value));
  }

  private mapCommand(command: string): string {
    return this.pathMapper.hostToContainer(command);
  }

  private async mapArgs(args: string[]): Promise<{ args: string[]; tempFiles: string[] }> {
    const mappedArgs: string[] = [];
    const tempFiles: string[] = [];

    for (const arg of args) {
      if (arg.endsWith('.conf') && fs.existsSync(arg)) {
        const mapped = await this.createMappedConfig(arg);
        mappedArgs.push(mapped.containerPath);
        tempFiles.push(mapped.hostTempPath);
      } else {
        mappedArgs.push(this.pathMapper.mapCommandArgument(arg));
      }
    }

    return { args: mappedArgs, tempFiles };
  }

  private async createMappedConfig(
    configPath: string
  ): Promise<{ containerPath: string; hostTempPath: string }> {
    const content = await fs.promises.readFile(configPath, 'utf-8');
    const mappedContent = this.pathMapper.mapText(content);
    const mappedConfigPath = `${configPath}.container`;
    await fs.promises.writeFile(mappedConfigPath, mappedContent, 'utf-8');
    return {
      containerPath: this.pathMapper.hostToContainer(mappedConfigPath),
      hostTempPath: mappedConfigPath
    };
  }

  private async cleanupTempFiles(tempFiles: string[]): Promise<void> {
    for (const tempFile of tempFiles) {
      try {
        await fs.promises.rm(tempFile, { force: true });
      } catch (error) {
        // Очистка временного файла не должна ронять запуск утилиты.
      }
    }
  }

  private getContainerKbtTool(relativePath: string): string {
    const baseDirectory = this.options.kbtBaseDirectory || DEFAULT_CONTAINER_KBT_BASE_DIRECTORY;
    return path.posix.join(baseDirectory, relativePath);
  }
}

export class ToolRunnerFactory {
  public static create(options: ToolRunnerFactoryOptions): ToolRunner {
    const mode = this.resolveMode(options.mode);

    if (mode === 'docker') {
      const extraMappings: PathMapping[] = [...(options.docker.extraMappings ?? [])];
      if (options.outputDirectoryPath && options.docker.outputDirectoryPath) {
        extraMappings.push({
          hostPath: options.outputDirectoryPath,
          containerPath: options.docker.outputDirectoryPath
        });
      }

      return new DockerToolRunner({
        ...options.docker,
        extraMappings
      });
    }

    return new LocalToolRunner(options.kbtBaseDirectory);
  }

  public static resolveMode(mode: ToolExecutionMode): 'local' | 'docker' {
    if (mode === 'docker') {
      return 'docker';
    }

    if (mode === 'local') {
      return 'local';
    }

    return process.platform === 'darwin' && !vscode.env.remoteName ? 'docker' : 'local';
  }
}
