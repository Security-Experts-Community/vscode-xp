import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import * as extension from '../../extension';
import { ProcessHelper } from '../../helpers/processHelper';
import { LocalizationService } from '../../l10n/localizationService';
import { Configuration } from '../../models/configuration';
import { KbtInstaller } from '../../tools/kbtInstaller';
import { DEFAULT_CONTAINER_KBT_BASE_DIRECTORY } from '../../tools/kbtToolPaths';
import * as localKbtImage from '../../tools/localKbtImage';
import { MacOSContainerSetup } from '../../tools/macosContainerSetup';

const containerName = 'xp-tools-test';
const containerWorkspace = '/workspaces/knowledgebase';
const localKbtSetting = 'docker.localKbtDirectory';
const localImage = `sha256:${'a'.repeat(64)}`;

suite('macOS local KBT setup', () => {
  let harness: ReturnType<typeof createSetupHarness>;

  setup(() => {
    harness = createSetupHarness();
  });

  teardown(() => harness.restore());

  test('uses the configured local KBT source and starts the resulting image', async () => {
    const { config, settings, choices, dockerCommands, builds, localKbt, message, folderPrompts } =
      harness;
    settings.set(localKbtSetting, localKbt);

    await MacOSContainerSetup.configure(config);

    assert.ok(choices.some((actions) => actions.includes(message('CreateNewContainer'))));
    assert.ok(choices.every((actions) => !actions.includes(message('DeferKbt'))));
    assert.deepEqual(folderPrompts, [message('SelectKnowledgeBaseFolder')]);
    assert.deepEqual(builds, [localKbt]);
    const run = dockerCommands.find(([command]) => command === 'run');
    assert.deepEqual(run?.slice(-3), [localImage, 'sleep', 'infinity']);
    assert.equal(settings.get('docker.containerName'), containerName);
    assert.equal(settings.get('docker.kbtBaseDirectory'), DEFAULT_CONTAINER_KBT_BASE_DIRECTORY);
  });

  test('builds KBT from the folder selected in the setup wizard', async () => {
    const { config, settings, folderPrompts, builds, localKbt, message } = harness;
    harness.chooseSource('ChooseLocalKbt');

    await MacOSContainerSetup.configure(config);

    assert.deepEqual(folderPrompts, [
      message('SelectKnowledgeBaseFolder'),
      message('ChooseLocalKbt')
    ]);
    const selectedKbtPath = vscode.Uri.file(localKbt).fsPath;
    assert.deepEqual(builds, [selectedKbtPath]);
    assert.equal(config.resolveHostPath(String(settings.get(localKbtSetting))), selectedKbtPath);
  });

  test('downloads KBT only after the user selects the GitHub release', async () => {
    const { config, settings, builds } = harness;
    const downloads: string[][] = [];
    const downloadPath = '/opt/downloaded-kbt';
    KbtInstaller.installLatestIntoContainer = async (container, target) => {
      downloads.push([container, target]);
      return downloadPath;
    };
    harness.chooseSource('DownloadLatestKbt');

    await MacOSContainerSetup.configure(config);

    assert.deepEqual(downloads, [[containerName, DEFAULT_CONTAINER_KBT_BASE_DIRECTORY]]);
    assert.deepEqual(builds, []);
    assert.equal(settings.get('docker.kbtBaseDirectory'), downloadPath);
  });

  test('defers KBT but saves Docker settings and names the setting for later installation', async () => {
    const { config, settings, builds, notifications, knowledgebase, writes } = harness;
    harness.chooseSource('DeferKbt');

    await MacOSContainerSetup.configure(config);

    assert.deepEqual(builds, []);
    assert.equal(settings.get('toolExecutionMode'), 'docker');
    assert.equal(settings.get('docker.containerName'), containerName);
    assert.equal(settings.get('docker.workspaceHostPath'), vscode.Uri.file(knowledgebase).fsPath);
    assert.equal(settings.get('docker.workspaceContainerPath'), containerWorkspace);
    assert.equal(settings.get(localKbtSetting), undefined);
    assert.ok(notifications.some((notice) => notice.includes(`xpConfig.${localKbtSetting}`)));

    notifications.length = 0;
    writes.length = 0;
    await MacOSContainerSetup.maybePrompt(config);
    assert.deepEqual(notifications, []);
    assert.deepEqual(writes, []);
  });

  test('cancelling the source choice leaves Docker settings untouched', async () => {
    const { config, writes, builds, dockerCommands, choices, message, knowledgebase } = harness;

    await MacOSContainerSetup.configure(config);

    assert.ok(choices.some((actions) => actions.includes(message('DeferKbt'))));
    assert.deepEqual(writes, []);
    assert.deepEqual(builds, []);
    assert.ok(dockerCommands.every(([command]) => command !== 'run'));
    assert.ok(!fs.existsSync(path.join(knowledgebase, 'tmp', 'xp-output')));
  });

  test('installs a source added after deferral once across repeated activation', async () => {
    const { config, settings, builds, dockerCommands, localKbt, writes } = harness;
    harness.chooseSource('DeferKbt');
    await MacOSContainerSetup.configure(config);
    assert.deepEqual(builds, []);

    settings.set(localKbtSetting, localKbt);
    await MacOSContainerSetup.maybePrompt(config);
    writes.length = 0;
    await MacOSContainerSetup.maybePrompt(config);

    assert.deepEqual(builds, [localKbt]);
    const localRuns = dockerCommands.filter(
      ([command, ...args]) => command === 'run' && args.includes(localImage)
    );
    assert.equal(localRuns.length, 1);
    assert.equal(
      settings.get('docker.containerName'),
      localRuns[0][localRuns[0].indexOf('--name') + 1]
    );
    assert.equal(settings.get('docker.kbtBaseDirectory'), DEFAULT_CONTAINER_KBT_BASE_DIRECTORY);
    assert.deepEqual(writes, []);
  });
});

function createSetupHarness() {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-macos-kbt-'));
  const knowledgebase = path.join(temporaryDirectory, 'knowledgebase');
  const localKbt = path.join(temporaryDirectory, 'local-kbt');
  fs.mkdirSync(path.join(knowledgebase, 'packages'), { recursive: true });
  fs.mkdirSync(localKbt);

  const settings = new Map<string, string | boolean>();
  const workspaceValues = new Map<string, unknown>();
  const workspaceState = {
    get: (name: string) => workspaceValues.get(name),
    update: async (name: string, value: unknown) => {
      writes.push(name);
      workspaceValues.set(name, value);
    }
  };
  const writes: string[] = [];
  const dockerCommands: string[][] = [];
  const notifications: string[] = [];
  const choices: string[][] = [];
  const folderPrompts: string[] = [];
  const builds: string[] = [];
  const containers = new Map<string, { image: string; label?: string }>();
  let sourceAction: string | undefined;

  const localization = new LocalizationService('en', path.resolve(__dirname, '../../../..'));
  const message = (key: string) => localization.getMessage(`MacOS.ContainerSetup.${key}`);
  const config: Configuration = Object.create(Configuration.prototype);
  Object.assign(config, {
    context: { workspaceState, globalStorageUri: vscode.Uri.file(temporaryDirectory) },
    localizationService: localization,
    getWorkspaceConfiguration: () => ({
      get: (name: string) => settings.get(name),
      update: async (name: string, value: string | boolean | undefined) => {
        writes.push(name);
        if (value === undefined) {
          settings.delete(name);
        } else {
          settings.set(name, value);
        }
      }
    }),
    isLocalMacOS: () => true,
    getOutputChannel: () => ({ append() {}, appendLine() {}, show() {} }),
    shouldUseDockerToolRunner: () => settings.get('toolExecutionMode') === 'docker',
    getBaseOutputDirectoryPath: () => settings.get('outputDirectoryPath'),
    getDockerOutputDirectoryPath: () => settings.get('docker.outputDirectoryPath')
  });

  const originalGetConfiguration = Configuration.get;
  const originalExecute = ProcessHelper.execute;
  const originalWindow = {
    showOpenDialog: vscode.window.showOpenDialog,
    showInputBox: vscode.window.showInputBox,
    showQuickPick: vscode.window.showQuickPick,
    showInformationMessage: vscode.window.showInformationMessage,
    showWarningMessage: vscode.window.showWarningMessage,
    showErrorMessage: vscode.window.showErrorMessage,
    withProgress: vscode.window.withProgress
  };
  const originalGitHub = {
    installLatestIntoContainer: KbtInstaller.installLatestIntoContainer,
    installReleaseIntoContainer: KbtInstaller.installReleaseIntoContainer,
    listReleases: KbtInstaller.listReleases
  };
  const originalBuildLocalKbtImage = localKbtImage.buildLocalKbtImage;
  const originalLog = extension.Log;

  Configuration.get = () => config;
  Object.assign(extension, { Log: { info() {}, warn() {}, error() {}, progress() {} } });
  Object.assign(localKbtImage, {
    buildLocalKbtImage: async (directory: string) => {
      builds.push(directory);
      return localImage;
    }
  });
  Object.assign(KbtInstaller, {
    installLatestIntoContainer: () => assert.fail('Unexpected GitHub KBT download'),
    installReleaseIntoContainer: () => assert.fail('Unexpected GitHub KBT download'),
    listReleases: () => assert.fail('Unexpected GitHub release lookup')
  });

  const handleNotification = async (text: string, ...actions: unknown[]) => {
    notifications.push(text);
    choices.push(actions.filter((action): action is string => typeof action === 'string'));
    return sourceAction && actions.includes(sourceAction) ? sourceAction : undefined;
  };
  Object.assign(vscode.window, {
    showOpenDialog: async ({ title }: vscode.OpenDialogOptions) => {
      folderPrompts.push(title);
      return [vscode.Uri.file(title === message('ChooseLocalKbt') ? localKbt : knowledgebase)];
    },
    showInputBox: async ({ prompt, value }: vscode.InputBoxOptions) =>
      prompt === message('NewContainerName') ? containerName : value,
    showQuickPick: async (items: vscode.QuickPickItem[]) => {
      choices.push(items.map(({ label }) => label));
      return items.find(
        ({ label }) => label === message('CreateNewContainer') || label === sourceAction
      );
    },
    showInformationMessage: handleNotification,
    showWarningMessage: handleNotification,
    showErrorMessage: (text: string) => assert.fail(text),
    withProgress: async (
      _options: vscode.ProgressOptions,
      task: (
        progress: vscode.Progress<unknown>,
        token: Pick<vscode.CancellationToken, 'isCancellationRequested'>
      ) => Promise<unknown>
    ) => task({ report() {} }, { isCancellationRequested: false })
  });

  ProcessHelper.execute = async (command, args) => {
    assert.equal(command, 'docker');
    dockerCommands.push(args);
    const result = (exitCode = 0, output = '') => ({ exitCode, output, isInterrupted: false });
    switch (args[0]) {
      case 'version':
        return result();
      case 'ps':
        return result(0, [...containers.keys()].join('\n'));
      case 'run': {
        const labelIndex = args.indexOf('--label');
        containers.set(args[args.indexOf('--name') + 1], {
          image: args[args.length - 3],
          label: labelIndex === -1 ? undefined : args[labelIndex + 1].split('=')[1]
        });
        return result();
      }
      case 'inspect': {
        const container = containers.get(args[args.length - 1]);
        if (!container) {
          return result(1);
        }
        if (args.includes('{{json .Mounts}}')) {
          return result(
            0,
            JSON.stringify([{ Source: knowledgebase, Destination: containerWorkspace }])
          );
        }
        return result(
          0,
          args.includes('--type') ? `${container.label ?? '<no value>'} true` : 'true'
        );
      }
      case 'exec':
        return result(containers.get(args[1])?.image === localImage ? 0 : 1);
      default:
        return assert.fail(`Unexpected Docker command: ${args.join(' ')}`);
    }
  };

  return {
    config,
    settings,
    writes,
    dockerCommands,
    builds,
    notifications,
    choices,
    folderPrompts,
    knowledgebase,
    localKbt,
    message,
    chooseSource(key: string) {
      sourceAction = message(key);
    },
    restore() {
      Configuration.get = originalGetConfiguration;
      ProcessHelper.execute = originalExecute;
      Object.assign(vscode.window, originalWindow);
      Object.assign(KbtInstaller, originalGitHub);
      Object.assign(localKbtImage, { buildLocalKbtImage: originalBuildLocalKbtImage });
      Object.assign(extension, { Log: originalLog });
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  };
}
