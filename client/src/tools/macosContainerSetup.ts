import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { createHash } from 'crypto';

import { ProcessHelper } from '../helpers/processHelper';
import { Configuration } from '../models/configuration';
import { KbtInstaller } from './kbtInstaller';
import { buildLocalKbtImage } from './localKbtImage';
import { VsCodeApiHelper } from '../helpers/vsCodeApiHelper';
import { DEFAULT_CONTAINER_KBT_BASE_DIRECTORY } from './kbtToolPaths';
import { Log } from '../extension';

interface ContainerSelection {
  name: string;
  create: boolean;
  workspaceContainerPath?: string;
}

interface DockerWorkspacePaths {
  host: string;
  container: string;
  hostOutput: string;
  containerOutput: string;
}

type KbtSource =
  | { kind: 'local'; directory: string }
  | { kind: 'container'; directory: string }
  | { kind: 'latest' | 'release' | 'later' };

export class MacOSContainerSetup {
  private static readonly LOCAL_KBT_SETTING = 'docker.localKbtDirectory';
  private static readonly LOCAL_KBT_LABEL = 'org.securityexpertscommunity.xp.kbt-setup';
  private static readonly DEFERRED_KBT = 'xp.deferredDockerKbt';
  private static readonly DEFAULT_TOOLS_IMAGE = 'mcr.microsoft.com/dotnet/sdk:8.0';
  private static readonly DEFAULT_KNOWLEDGEBASE_CONTAINER_PATH = '/workspaces/knowledgebase';
  private static readonly KBT_PATH_CANDIDATES = [
    DEFAULT_CONTAINER_KBT_BASE_DIRECTORY,
    '/opt/xp-kbt',
    '/usr/local/xp-kbt',
    '/workspaces/xp-kbt'
  ];

  private static t(key: string, ...args: string[]): string {
    return Configuration.get().getMessage(key, ...args);
  }

  public static async maybePrompt(config: Configuration): Promise<void> {
    if (!config.isLocalMacOS()) {
      return;
    }

    const settings = config.getWorkspaceConfiguration();
    const source = settings.get<string>(this.LOCAL_KBT_SETTING);
    const host = settings.get<string>('docker.workspaceHostPath');
    const container = settings.get<string>('docker.workspaceContainerPath');
    if (source && host && container && config.shouldUseDockerToolRunner()) {
      try {
        await this.ensureDockerAvailable();
        if (!fs.existsSync(host)) {
          throw new Error(this.t('MacOS.ContainerSetup.Issue.HostPathDoesNotExist', host));
        }
        const name = await this.prepareLocalContainer(config, config.resolveHostPath(source), {
          host,
          container,
          hostOutput: config.getBaseOutputDirectoryPath(),
          containerOutput: config.getDockerOutputDirectoryPath()
        });
        await this.saveLocalContainer(config, name);
      } catch (error) {
        this.showLocalKbtSetting(error.message, true);
      }
      return;
    }

    const setupIssue = await this.getMacOSDockerSetupIssue(config);
    if (!config.getMacOSShowContainerSetupPrompt() && !setupIssue) {
      return;
    }

    const configureAction = this.t('MacOS.ContainerSetup.Configure');
    const showOutputAction = this.t('MacOS.ContainerSetup.ShowOutput');
    const openReadmeAction = this.t('MacOS.ContainerSetup.OpenReadme');
    const keepCurrentAction = this.t('MacOS.ContainerSetup.KeepCurrent');
    const doNotShowAgainAction = this.t('MacOS.ContainerSetup.DoNotShowAgain');

    const buttons = setupIssue
      ? [configureAction, showOutputAction, openReadmeAction, keepCurrentAction]
      : [configureAction, openReadmeAction, doNotShowAgainAction];
    const message = setupIssue
      ? this.t('MacOS.ContainerSetup.SetupIssue', setupIssue)
      : this.t('MacOS.ContainerSetup.NotNativelyAvailable');

    const answer = await vscode.window.showInformationMessage(message, ...buttons);

    switch (answer) {
      case configureAction:
        try {
          await this.configure(config);
        } catch (error) {
          vscode.window.showErrorMessage(error.message);
        }
        break;
      case openReadmeAction:
        await vscode.env.openExternal(
          vscode.Uri.parse(
            'https://github.com/Security-Experts-Community/vscode-xp#macos-hybrid-mode'
          )
        );
        break;
      case showOutputAction:
        config.getOutputChannel().show();
        break;
      case doNotShowAgainAction:
        await config.setMacOSShowContainerSetupPrompt(false);
        break;
    }
  }

  private static async getMacOSDockerSetupIssue(
    config: Configuration
  ): Promise<string | undefined> {
    const xpConfig = config.getWorkspaceConfiguration();
    const containerName = xpConfig.get<string>('docker.containerName');
    const workspaceHostPath = xpConfig.get<string>('docker.workspaceHostPath');
    const workspaceContainerPath = xpConfig.get<string>('docker.workspaceContainerPath');
    const kbtBaseDirectory = xpConfig.get<string>('docker.kbtBaseDirectory');

    if (!config.shouldUseDockerToolRunner()) {
      return containerName || workspaceHostPath || workspaceContainerPath || kbtBaseDirectory
        ? this.t('MacOS.ContainerSetup.Issue.BackendIsNotEnabled')
        : undefined;
    }

    if (!containerName) {
      return this.t('MacOS.ContainerSetup.Issue.ContainerIsNotSelected');
    }

    if (!workspaceHostPath) {
      return this.t('MacOS.ContainerSetup.Issue.HostPathIsNotSet');
    }

    if (!fs.existsSync(workspaceHostPath)) {
      return this.t('MacOS.ContainerSetup.Issue.HostPathDoesNotExist', workspaceHostPath);
    }

    if (!workspaceContainerPath) {
      return this.t('MacOS.ContainerSetup.Issue.ContainerPathIsNotSet');
    }

    if (!kbtBaseDirectory) {
      return this.t('MacOS.ContainerSetup.Issue.ContainerKbtPathIsNotSet');
    }

    if (!this.looksLikeKnowledgebaseRoot(workspaceHostPath)) {
      return this.t('MacOS.ContainerSetup.Issue.NotKnowledgeBaseRoot');
    }

    const dockerAvailable = await this.isDockerAvailable();
    if (!dockerAvailable) {
      return this.t('MacOS.ContainerSetup.Issue.DockerIsNotAvailable');
    }

    const containerRunning = await this.isContainerRunning(containerName);
    if (!containerRunning) {
      return this.t('MacOS.ContainerSetup.Issue.ContainerIsNotRunning', containerName);
    }

    if (config.getContext().workspaceState.get(this.DEFERRED_KBT) === containerName) {
      return undefined;
    }
    const kbtAvailable = await this.isKbtAvailable(containerName, kbtBaseDirectory);
    if (!kbtAvailable) {
      return this.t('MacOS.ContainerSetup.Issue.KbtIsNotFound', kbtBaseDirectory);
    }

    return undefined;
  }

  /**
   * Recovery-сценарий для ситуации, когда XP-инструменты не отработали из-за отсутствия
   * запущенного контейнера. В зависимости от состояния предлагаем пользователю поднять уже
   * существующий контейнер либо создать/настроить новый. Возвращает true, если сценарий
   * обработан (пользователю показан интерактивный диалог) и общий обработчик ошибок больше
   * ничего показывать не должен.
   */
  public static async offerContainerRecovery(config: Configuration): Promise<boolean> {
    if (!config.isLocalMacOS()) {
      return false;
    }

    // Без Docker поднимать/создавать нечего — пусть общий обработчик покажет исходную ошибку
    // (например, «Docker is not installed …»).
    if (!(await this.isDockerAvailable())) {
      return false;
    }

    const containerName = config.getWorkspaceConfiguration().get<string>('docker.containerName');

    // Контейнер не выбран в настройках — предлагаем настроить бэкенд с нуля.
    if (!containerName) {
      return this.promptConfigure(config, this.t('MacOS.ContainerSetup.NoContainerConfigured'));
    }

    // Уже запущен — значит проблема в чём-то другом, отдаём общему обработчику.
    if (await this.isContainerRunning(containerName)) {
      return false;
    }

    // Контейнер существует, но остановлен — предлагаем поднять его.
    if (await this.containerExists(containerName)) {
      return this.promptStartContainer(config, containerName);
    }

    // Контейнер из настроек больше не существует — предлагаем создать новый.
    return this.promptConfigure(
      config,
      this.t('MacOS.ContainerSetup.ContainerDoesNotExist', containerName)
    );
  }

  private static async promptStartContainer(
    config: Configuration,
    containerName: string
  ): Promise<boolean> {
    const startAction = this.t('MacOS.ContainerSetup.StartContainer');
    const outputAction = this.t('MacOS.ContainerSetup.ShowOutput');

    const selection = await vscode.window.showErrorMessage(
      this.t('MacOS.ContainerSetup.ContainerIsNotRunning', containerName),
      startAction,
      outputAction
    );

    if (selection === outputAction) {
      config.getOutputChannel().show();
      return true;
    }

    if (selection !== startAction) {
      // Пользователь закрыл диалог — считаем, что уже сообщили ему о проблеме.
      return true;
    }

    const started = await this.startContainer(containerName, config.getOutputChannel());
    if (started) {
      vscode.window.showInformationMessage(
        this.t('MacOS.ContainerSetup.ContainerIsStarted', containerName)
      );
    } else {
      this.showOutputLinkedNotification(
        this.t('MacOS.ContainerSetup.FailedToStartContainer', containerName),
        config.getOutputChannel()
      );
    }

    return true;
  }

  private static async promptConfigure(config: Configuration, reason: string): Promise<boolean> {
    const configureAction = this.t('MacOS.ContainerSetup.CreateContainer');
    const outputAction = this.t('MacOS.ContainerSetup.ShowOutput');

    const selection = await vscode.window.showErrorMessage(
      this.t('MacOS.ContainerSetup.ConfigureContainerQuestion', reason),
      configureAction,
      outputAction
    );

    if (selection === configureAction) {
      try {
        await this.configure(config);
      } catch (error) {
        vscode.window.showErrorMessage(error.message);
      }
    } else if (selection === outputAction) {
      config.getOutputChannel().show();
    }

    return true;
  }

  private static async containerExists(containerName: string): Promise<boolean> {
    // `docker inspect` завершается с кодом 0 для любого существующего контейнера — как
    // запущенного, так и остановленного, — поэтому годится для проверки существования.
    const result = await ProcessHelper.execute(
      'docker',
      ['inspect', '-f', '{{.State.Status}}', containerName],
      { encoding: 'utf-8' }
    );

    return result.exitCode === 0;
  }

  private static async startContainer(
    containerName: string,
    outputChannel: vscode.OutputChannel
  ): Promise<boolean> {
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: false,
        title: this.t('MacOS.ContainerSetup.StartingContainer', containerName)
      },
      async () => {
        const result = await ProcessHelper.execute('docker', ['start', containerName], {
          encoding: 'utf-8',
          outputChannel
        });

        if (result.exitCode !== 0) {
          Log.error(`Failed to start XP tools container '${containerName}': ${result.output}`);
          return false;
        }

        return this.isContainerRunning(containerName);
      }
    );
  }

  public static async configure(config: Configuration): Promise<void> {
    const knowledgebaseFolder = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      title: this.t('MacOS.ContainerSetup.SelectKnowledgeBaseFolder')
    });

    if (!knowledgebaseFolder?.[0]) {
      return;
    }

    const knowledgebaseHostPath = await this.resolveKnowledgebaseHostPath(
      knowledgebaseFolder[0].fsPath
    );
    await this.ensureDockerAvailable();
    const container = await this.pickContainer(knowledgebaseHostPath);
    if (!container) {
      return;
    }

    const containerName = container.name;
    const workspaceContainerPath =
      container.workspaceContainerPath ??
      (await this.detectContainerMountPath(containerName, knowledgebaseHostPath)) ??
      (await this.askContainerPath(
        this.t('MacOS.ContainerSetup.KnowledgeBaseContainerPath'),
        this.DEFAULT_KNOWLEDGEBASE_CONTAINER_PATH
      ));

    if (!workspaceContainerPath) {
      return;
    }

    const xpConfig = config.getWorkspaceConfiguration();
    const paths: DockerWorkspacePaths = {
      host: knowledgebaseHostPath,
      container: workspaceContainerPath,
      hostOutput: path.join(knowledgebaseHostPath, 'tmp', 'xp-output'),
      containerOutput: path.posix.join(workspaceContainerPath, 'tmp', 'xp-output')
    };
    if (
      config.shouldUseDockerToolRunner() &&
      xpConfig.get('docker.workspaceHostPath') === paths.host &&
      xpConfig.get('docker.workspaceContainerPath') === paths.container
    ) {
      paths.hostOutput = config.getBaseOutputDirectoryPath();
      paths.containerOutput = config.getDockerOutputDirectoryPath();
    }

    const configuredSource = xpConfig.get<string>(this.LOCAL_KBT_SETTING);
    const source = configuredSource
      ? { kind: 'local' as const, directory: config.resolveHostPath(configuredSource) }
      : await this.selectKbtSource(container, xpConfig.get<string>('docker.kbtBaseDirectory'));
    if (!source) {
      return;
    }

    const outputChannel = config.getOutputChannel();
    let activeContainer = containerName;
    let kbtDirectory = DEFAULT_CONTAINER_KBT_BASE_DIRECTORY;
    if (source.kind === 'local') {
      activeContainer = await this.prepareLocalContainer(
        config,
        source.directory,
        paths,
        container.create ? containerName : undefined
      );
    } else {
      if (container.create) {
        await this.startToolsContainer(
          containerName,
          this.DEFAULT_TOOLS_IMAGE,
          paths,
          outputChannel
        );
      }
      if (source.kind === 'latest') {
        kbtDirectory = await KbtInstaller.installLatestIntoContainer(
          containerName,
          kbtDirectory,
          outputChannel
        );
      } else if (source.kind === 'release') {
        kbtDirectory = await this.chooseAndInstallKbtVersion(containerName, outputChannel);
        if (!kbtDirectory) {
          return;
        }
      } else if (source.kind === 'container') {
        kbtDirectory = source.directory;
      }
    }

    await fs.promises.mkdir(paths.hostOutput, { recursive: true });
    const target = this.settingsTarget();
    await xpConfig.update('docker.workspaceHostPath', paths.host, target);
    await xpConfig.update('docker.workspaceContainerPath', paths.container, target);
    await xpConfig.update('outputDirectoryPath', paths.hostOutput, target);
    await xpConfig.update('docker.outputDirectoryPath', paths.containerOutput, target);
    await xpConfig.update('docker.kbtBaseDirectory', kbtDirectory, target);
    await xpConfig.update('docker.containerName', activeContainer, target);
    await xpConfig.update('toolExecutionMode', 'docker', target);
    if (source.kind === 'local' && !configuredSource) {
      await xpConfig.update(this.LOCAL_KBT_SETTING, config.storeHostPath(source.directory), target);
    }
    await config
      .getContext()
      .workspaceState.update(
        this.DEFERRED_KBT,
        source.kind === 'later' ? activeContainer : undefined
      );
    await config.setMacOSShowContainerSetupPrompt(false);
    if (source.kind === 'later') {
      this.showLocalKbtSetting(this.t('MacOS.ContainerSetup.DeferredKbt'), false);
    } else {
      void vscode.window.showInformationMessage(
        this.t('MacOS.ContainerSetup.Configured', activeContainer)
      );
    }
  }

  private static settingsTarget(): vscode.ConfigurationTarget {
    return vscode.workspace.workspaceFile || vscode.workspace.workspaceFolders?.length
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  }

  private static showLocalKbtSetting(message: string, isError: boolean): void {
    const open = this.t('MacOS.ContainerSetup.OpenLocalKbtSetting');
    const choice = isError
      ? vscode.window.showErrorMessage(message, open)
      : vscode.window.showInformationMessage(message, open);
    void choice.then((answer) => {
      if (answer === open) {
        return VsCodeApiHelper.openSettings('@id:xpConfig.' + this.LOCAL_KBT_SETTING);
      }
    });
  }

  private static async saveLocalContainer(config: Configuration, name: string): Promise<void> {
    const settings = config.getWorkspaceConfiguration();
    if (settings.get('docker.kbtBaseDirectory') !== DEFAULT_CONTAINER_KBT_BASE_DIRECTORY) {
      await settings.update(
        'docker.kbtBaseDirectory',
        DEFAULT_CONTAINER_KBT_BASE_DIRECTORY,
        this.settingsTarget()
      );
    }
    if (settings.get('docker.containerName') !== name) {
      await settings.update('docker.containerName', name, this.settingsTarget());
    }
    if (config.getContext().workspaceState.get(this.DEFERRED_KBT)) {
      await config.getContext().workspaceState.update(this.DEFERRED_KBT, undefined);
    }
  }

  private static async prepareLocalContainer(
    config: Configuration,
    source: string,
    paths: DockerWorkspacePaths,
    newContainerName?: string
  ): Promise<string> {
    if (vscode.workspace.isTrusted === false) {
      throw new Error(this.t('MacOS.ContainerSetup.TrustWorkspace'));
    }
    for (const mount of [paths.container, paths.containerOutput]) {
      const relative = path.posix.relative(mount, DEFAULT_CONTAINER_KBT_BASE_DIRECTORY);
      if (
        (relative !== '..' && !relative.startsWith('../')) ||
        path.posix.resolve(mount).startsWith(DEFAULT_CONTAINER_KBT_BASE_DIRECTORY + '/')
      ) {
        throw new Error(this.t('MacOS.ContainerSetup.MountOverlapsKbt', mount));
      }
    }
    const signature = createHash('sha256')
      .update(
        JSON.stringify([
          source,
          paths.host,
          paths.container,
          paths.hostOutput,
          paths.containerOutput
        ])
      )
      .digest('hex');
    const labelFormat = `{{index .Config.Labels "${this.LOCAL_KBT_LABEL}"}} {{.State.Running}}`;
    const current = config.getWorkspaceConfiguration().get<string>('docker.containerName');
    const name = newContainerName || 'xp-kbt-' + signature.slice(0, 20);
    const outputChannel = config.getOutputChannel();

    const reuse = async (candidate: string): Promise<boolean> => {
      const result = await ProcessHelper.execute(
        'docker',
        ['inspect', '--type', 'container', '--format', labelFormat, candidate],
        { encoding: 'utf-8' }
      );
      const [label, running] = result.output.trim().split(/\s+/);
      if (result.exitCode !== 0 || label !== signature) {
        return false;
      }
      if (running !== 'true' && !(await this.startContainer(candidate, outputChannel))) {
        throw new Error(this.t('MacOS.ContainerSetup.FailedToStartContainer', candidate));
      }
      return true;
    };
    if (!newContainerName && current && current !== name && (await reuse(current))) {
      return current;
    }
    if (await reuse(name)) {
      return name;
    }
    const image = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: this.t('MacOS.ContainerSetup.BuildingLocalKbtImage'),
        cancellable: false
      },
      () => buildLocalKbtImage(source, this.DEFAULT_TOOLS_IMAGE, outputChannel)
    );
    try {
      await this.startToolsContainer(name, image, paths, outputChannel, signature);
    } catch (error) {
      // Another VS Code window may have started the same tools container while the image was building.
      if (!(await reuse(name))) {
        throw error;
      }
    }
    return name;
  }

  private static async ensureDockerAvailable(): Promise<void> {
    const result = await ProcessHelper.execute('docker', ['version'], {
      encoding: 'utf-8',
      checkCommandBeforeExecution: true
    });

    if (result.exitCode !== 0) {
      throw new Error(this.t('MacOS.ContainerSetup.DockerIsNotAvailable'));
    }
  }

  private static async pickContainer(
    knowledgebaseHostPath: string
  ): Promise<ContainerSelection | undefined> {
    const result = await ProcessHelper.execute('docker', ['ps', '--format', '{{.Names}}'], {
      encoding: 'utf-8'
    });

    const containerNames = result.output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line);

    const createContainerLabel = this.t('MacOS.ContainerSetup.CreateNewContainer');
    const items = [
      {
        label: createContainerLabel,
        description: this.t('MacOS.ContainerSetup.CreateNewContainerDescription')
      },
      ...containerNames.map((name) => ({
        label: name,
        description: this.t('MacOS.ContainerSetup.UseRunningContainer')
      }))
    ];

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder:
        containerNames.length === 0
          ? this.t('MacOS.ContainerSetup.NoRunningContainers')
          : this.t('MacOS.ContainerSetup.SelectOrCreateContainer')
    });

    if (!selected) {
      return undefined;
    }

    if (selected.label === createContainerLabel) {
      return this.askNewContainer(knowledgebaseHostPath);
    }

    return {
      name: selected.label,
      create: false
    };
  }

  private static async askNewContainer(
    knowledgebaseHostPath: string
  ): Promise<ContainerSelection | undefined> {
    const defaultName = this.makeDefaultContainerName(knowledgebaseHostPath);
    const containerName = await vscode.window.showInputBox({
      prompt: this.t('MacOS.ContainerSetup.NewContainerName'),
      value: defaultName,
      ignoreFocusOut: true,
      validateInput: (input) =>
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(input)
          ? undefined
          : this.t('MacOS.ContainerSetup.ContainerNameRule')
    });

    if (!containerName) {
      return undefined;
    }

    const workspaceContainerPath = await this.askContainerPath(
      this.t('MacOS.ContainerSetup.KnowledgeBaseContainerPath'),
      this.DEFAULT_KNOWLEDGEBASE_CONTAINER_PATH
    );
    return workspaceContainerPath
      ? { name: containerName, create: true, workspaceContainerPath }
      : undefined;
  }

  private static async startToolsContainer(
    containerName: string,
    image: string,
    paths: DockerWorkspacePaths,
    outputChannel: vscode.OutputChannel,
    localSignature?: string
  ): Promise<void> {
    await fs.promises.mkdir(paths.hostOutput, { recursive: true });
    const mounts = ['-v', `${paths.host}:${paths.container}`];
    const relativeOutput = path.relative(paths.host, paths.hostOutput);
    if (
      relativeOutput === '..' ||
      relativeOutput.startsWith('..' + path.sep) ||
      path.posix.resolve(paths.container, relativeOutput) !== paths.containerOutput
    ) {
      mounts.push('-v', `${paths.hostOutput}:${paths.containerOutput}`);
    }

    this.showOutputLinkedNotification(
      this.t('MacOS.ContainerSetup.CreatingContainerNotice', containerName),
      outputChannel
    );
    Log.info(`XP container setup: creating container '${containerName}'`);
    Log.info(`XP container setup: image ${image}`);
    Log.info(`XP container setup: platform linux/amd64`);
    Log.info(`XP container setup: mounting ${paths.host} -> ${paths.container}`);

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: false,
        title: this.t('MacOS.ContainerSetup.CreatingContainer', containerName)
      },
      async (progress) => {
        Log.progress(progress, `Pulling/starting Docker image ${image}`);
        const result = await ProcessHelper.execute(
          'docker',
          [
            'run',
            '-d',
            '--platform',
            'linux/amd64',
            '--name',
            containerName,
            ...mounts,
            ...(localSignature ? ['--label', `${this.LOCAL_KBT_LABEL}=${localSignature}`] : []),
            '-w',
            paths.container,
            image,
            'sleep',
            'infinity'
          ],
          {
            encoding: 'utf-8',
            outputChannel
          }
        );

        if (result.exitCode !== 0) {
          throw new Error(
            this.t(
              'MacOS.ContainerSetup.FailedToCreateContainer',
              result.output || this.t('MacOS.ContainerSetup.FailedToCreateContainerHint')
            )
          );
        }

        Log.progress(progress, `XP tools container '${containerName}' is running`);
      }
    );
  }

  private static makeDefaultContainerName(knowledgebaseHostPath: string): string {
    const folderName = path.basename(path.resolve(knowledgebaseHostPath)) || 'knowledgebase';
    const safeFolderName = folderName.replace(/[^a-zA-Z0-9_.-]/g, '-').replace(/^-+/, '');
    const suffix = new Date()
      .toISOString()
      .replace(/[-:TZ.]/g, '')
      .slice(0, 12);
    return `xp-tools-${safeFolderName || 'kb'}-${suffix}`.slice(0, 64);
  }

  private static showOutputLinkedNotification(
    message: string,
    outputChannel: vscode.OutputChannel
  ): void {
    const showOutputAction = this.t('MacOS.ContainerSetup.ShowOutput');
    void vscode.window.showInformationMessage(message, showOutputAction).then((answer) => {
      if (answer === showOutputAction) {
        outputChannel.show();
      }
    });
  }

  private static async resolveKnowledgebaseHostPath(selectedPath: string): Promise<string> {
    const detectedPath = this.findKnowledgebaseRoot(selectedPath);

    if (!detectedPath || detectedPath === selectedPath) {
      return selectedPath;
    }

    const useSelectedFolderAction = this.t('MacOS.ContainerSetup.UseSelectedFolder');
    const answer = await vscode.window.showInformationMessage(
      this.t('MacOS.ContainerSetup.KnowledgeBaseRootDetected', detectedPath),
      this.t('MacOS.ContainerSetup.UseDetectedRoot'),
      useSelectedFolderAction
    );

    return answer === useSelectedFolderAction ? selectedPath : detectedPath;
  }

  private static findKnowledgebaseRoot(startPath: string): string | undefined {
    let currentPath = path.resolve(startPath);

    while (true) {
      if (this.looksLikeKnowledgebaseRoot(currentPath)) {
        return currentPath;
      }

      const parentPath = path.dirname(currentPath);
      if (parentPath === currentPath) {
        return undefined;
      }

      currentPath = parentPath;
    }
  }

  private static looksLikeKnowledgebaseRoot(candidatePath: string): boolean {
    const packagesPath = path.join(candidatePath, 'packages');
    const contentTypesPath = path.join(candidatePath, 'content_types');
    const rulesPath = path.join(candidatePath, 'rules');
    const metadataPath = path.join(candidatePath, 'metainfo.yaml');

    return (
      fs.existsSync(packagesPath) ||
      fs.existsSync(contentTypesPath) ||
      fs.existsSync(rulesPath) ||
      fs.existsSync(metadataPath)
    );
  }

  private static async detectContainerMountPath(
    containerName: string,
    hostPath: string
  ): Promise<string | undefined> {
    const result = await ProcessHelper.execute(
      'docker',
      ['inspect', '--format', '{{json .Mounts}}', containerName],
      { encoding: 'utf-8' }
    );

    if (result.exitCode !== 0) {
      return undefined;
    }

    try {
      const mounts = JSON.parse(result.output.trim()) as Array<{
        Source?: string;
        Destination?: string;
      }>;

      const normalizedHostPath = path.resolve(hostPath);
      const matchingMount = mounts
        .filter((mount) => mount.Source && mount.Destination)
        .sort((a, b) => b.Source.length - a.Source.length)
        .find((mount) => {
          const source = path.resolve(mount.Source);
          return normalizedHostPath === source || normalizedHostPath.startsWith(source + path.sep);
        });

      if (!matchingMount) {
        return undefined;
      }

      const relativePath = path.relative(path.resolve(matchingMount.Source), normalizedHostPath);
      return relativePath
        ? path.posix.join(matchingMount.Destination, relativePath.split(path.sep).join('/'))
        : matchingMount.Destination;
    } catch {
      return undefined;
    }
  }

  private static async detectKbtBaseDirectory(
    containerName: string,
    preferredBaseDirectory?: string
  ): Promise<string | undefined> {
    // Сначала проверяем явно заданный путь (если он есть и ещё не в списке кандидатов),
    // затем — известные стандартные места установки xp-kbt.
    const trimmedPreferred = preferredBaseDirectory?.replace(/\/+$/, '');
    const candidates =
      trimmedPreferred && !this.KBT_PATH_CANDIDATES.includes(trimmedPreferred)
        ? [trimmedPreferred, ...this.KBT_PATH_CANDIDATES]
        : this.KBT_PATH_CANDIDATES;

    for (const candidate of candidates) {
      if (await this.isKbtAvailable(containerName, candidate)) {
        return candidate;
      }
    }

    return undefined;
  }

  private static async isDockerAvailable(): Promise<boolean> {
    try {
      const result = await ProcessHelper.execute('docker', ['version'], {
        encoding: 'utf-8',
        checkCommandBeforeExecution: true
      });

      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  private static async isContainerRunning(containerName: string): Promise<boolean> {
    const result = await ProcessHelper.execute(
      'docker',
      ['inspect', '-f', '{{.State.Running}}', containerName],
      { encoding: 'utf-8' }
    );

    return result.exitCode === 0 && result.output.trim() === 'true';
  }

  private static async isKbtAvailable(
    containerName: string,
    kbtBaseDirectory: string
  ): Promise<boolean> {
    const result = await ProcessHelper.execute(
      'docker',
      [
        'exec',
        containerName,
        'sh',
        '-lc',
        'test -x "$1/extra-tools/siemj/siemj" || test -x "$1/build-tools/normalize"',
        'sh',
        kbtBaseDirectory
      ],
      { encoding: 'utf-8' }
    );

    return result.exitCode === 0;
  }

  private static async selectKbtSource(
    container: ContainerSelection,
    preferredDirectory?: string
  ): Promise<KbtSource | undefined> {
    const directory = container.create
      ? undefined
      : await this.detectKbtBaseDirectory(container.name, preferredDirectory);
    const items = [
      ...(directory
        ? [
            {
              source: 'detected' as const,
              label: this.t('MacOS.ContainerSetup.UseDetectedKbt'),
              description: directory
            }
          ]
        : []),
      { source: 'local', label: this.t('MacOS.ContainerSetup.ChooseLocalKbt') },
      { source: 'latest', label: this.t('MacOS.ContainerSetup.DownloadLatestKbt') },
      {
        source: 'release',
        label: this.t('MacOS.ContainerSetup.ChooseKbtVersion'),
        description: this.t('MacOS.ContainerSetup.ChooseKbtVersionDescription')
      },
      {
        source: 'container',
        label: this.t('MacOS.ContainerSetup.EnterKbtPath'),
        description: this.t('MacOS.ContainerSetup.EnterKbtPathDescription')
      },
      {
        source: 'later',
        label: this.t('MacOS.ContainerSetup.DeferKbt'),
        description: 'xpConfig.' + this.LOCAL_KBT_SETTING
      }
    ] as const;
    const action = await vscode.window.showQuickPick(items, {
      placeHolder: this.t('MacOS.ContainerSetup.SelectKbtSource', container.name)
    });
    if (action?.source === 'detected') {
      return { kind: 'container', directory };
    }
    if (action?.source === 'local') {
      const selected = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        title: this.t('MacOS.ContainerSetup.ChooseLocalKbt')
      });
      return selected?.[0] && { kind: 'local', directory: selected[0].fsPath };
    }
    if (action?.source === 'container') {
      const selected = await this.askContainerPath(
        this.t('MacOS.ContainerSetup.KbtContainerPath'),
        preferredDirectory || DEFAULT_CONTAINER_KBT_BASE_DIRECTORY
      );
      return selected && { kind: 'container', directory: selected };
    }
    return action && { kind: action.source };
  }

  private static async chooseAndInstallKbtVersion(
    containerName: string,
    outputChannel: vscode.OutputChannel
  ): Promise<string | undefined> {
    const releases = await KbtInstaller.listReleases();
    const selectedRelease = await vscode.window.showQuickPick(
      releases.map((release) => ({
        label: release.tag_name,
        description: release.assets.map((asset) => asset.name).join(', '),
        release
      })),
      {
        placeHolder: this.t('MacOS.ContainerSetup.SelectKbtRelease')
      }
    );

    if (!selectedRelease) {
      return undefined;
    }

    const targetDirectory = await this.askContainerPath(
      this.t('MacOS.ContainerSetup.KbtInstallPath'),
      `${DEFAULT_CONTAINER_KBT_BASE_DIRECTORY}-${selectedRelease.release.tag_name}`
    );

    if (!targetDirectory) {
      return undefined;
    }

    return KbtInstaller.installReleaseIntoContainer(
      containerName,
      selectedRelease.release,
      targetDirectory,
      outputChannel
    );
  }

  private static async askContainerPath(
    prompt: string,
    value: string
  ): Promise<string | undefined> {
    const result = await vscode.window.showInputBox({
      prompt,
      value,
      ignoreFocusOut: true,
      validateInput: (input) =>
        input.startsWith('/') ? undefined : this.t('MacOS.ContainerSetup.AbsoluteLinuxPathRule')
    });

    return result?.replace(/\/+$/, '');
  }
}
