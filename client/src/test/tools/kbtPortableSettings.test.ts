import { strict as assert } from 'assert';
import fs from 'node:fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as extension from '../../extension';
import { ResetKbtSettingsCommand } from '../../models/command/resetKbtSettingsCommand';
import { Configuration } from '../../models/configuration';
import { OsType } from '../../models/locator/pathLocator';
import { SetKBTVersionCommand } from '../../models/siemj/setKBTVersionCommand';
import { listInstalledKbtVersions } from '../../tools/kbtVersions';

suite('portable KBT settings', () => {
  test('discovers installed KBT versions in lexical order and keeps a valid remembered choice', async () => {
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-kbt-versions-'));
    const previousLog = extension.Log;
    Object.assign(extension, { Log: { info() {}, warn() {} } });
    try {
      const { config, state, writes } = createConfiguration(storage, {});
      const { config: freshConfig } = createConfiguration(storage, {});
      const directory = config.getKbtVersionsDirectory();
      const first = 'kbt.10.2';
      const second = 'kbt.2.3';
      const prerelease = 'kbt.1.0.1-rc.2';
      const unexpectedPrefix = 'prefix-kbt.0.0.0-suffix';
      const versionFile = 'kbt.0.0.1';
      for (const name of [second, prerelease, first, unexpectedPrefix]) {
        fs.mkdirSync(path.join(directory, name), { recursive: true });
      }
      fs.writeFileSync(path.join(directory, versionFile), '');

      await freshConfig.autoSelectKbtVersionIfNeeded();
      assert.equal(freshConfig.getKbtVersion(), first);

      assert.equal(config.resolveKbtVersion(), first);
      for (const remembered of [second, prerelease]) {
        state.set('KBTVersion', remembered);
        assert.equal(config.resolveKbtVersion(), remembered);
      }
      const differentCase = prerelease.toUpperCase();
      state.set('KBTVersion', differentCase);
      assert.equal(config.resolveKbtVersion(), process.platform === 'win32' ? differentCase : first);
      for (const remembered of [unexpectedPrefix, versionFile]) {
        state.set('KBTVersion', remembered);
        assert.equal(config.resolveKbtVersion(), first);
        assert.equal(config.getKbtVersion(), remembered);
      }
      assert.deepEqual(writes, []);

      fs.rmdirSync(path.join(directory, first));
      fs.rmdirSync(path.join(directory, second));
      const { config: suffixConfig } = createConfiguration(storage, {});
      await suffixConfig.autoSelectKbtVersionIfNeeded();
      assert.equal(suffixConfig.getKbtVersion(), prerelease);
    } finally {
      Object.assign(extension, { Log: previousLog });
      fs.rmSync(storage, { recursive: true, force: true });
    }
  });

  test('shows only installed KBT versions in the picker and leaves state and settings on cancel', async () => {
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-kbt-picker-'));
    const previousLog = extension.Log;
    const previousRegisterCommand = vscode.commands.registerCommand;
    const previousWindow = {
      createStatusBarItem: vscode.window.createStatusBarItem,
      showQuickPick: vscode.window.showQuickPick
    };
    Object.assign(extension, { Log: { warn() {} } });
    try {
      const values: Settings = {};
      const { config, state, writes } = createConfiguration(storage, values);
      const versions = ['kbt.28.0.658-b', 'kbt.1.2', 'kbt.28.0.658-a'];
      const directory = config.getKbtVersionsDirectory();
      for (const name of [...versions, 'prefix-kbt.0.0.0-suffix']) {
        fs.mkdirSync(path.join(directory, name), { recursive: true });
      }
      fs.writeFileSync(path.join(directory, 'kbt.8.8.8'), '');

      let runCommand: (() => Promise<void>) | undefined;
      Object.assign(vscode.commands, {
        registerCommand(name: string, callback: () => Promise<void>) {
          assert.equal(name, SetKBTVersionCommand.Name);
          runCommand = callback;
          return { dispose() {} };
        }
      });
      let shownVersions: string[] | undefined;
      Object.assign(vscode.window, {
        createStatusBarItem: () => ({ hide() {}, dispose() {} }),
        async showQuickPick(items: string[]) {
          shownVersions = items;
          return undefined;
        }
      });

      const resolveKbtVersion = config.resolveKbtVersion;
      config.resolveKbtVersion = () => undefined;
      await SetKBTVersionCommand.init(config);
      config.resolveKbtVersion = resolveKbtVersion;

      state.set('KBTVersion', 'kbt.1.2');
      assert.ok(runCommand);
      await runCommand();
      assert.deepEqual(
        shownVersions,
        fs.readdirSync(directory).filter((name) => versions.includes(name))
      );
      assert.deepEqual([...state], [['KBTVersion', 'kbt.1.2']]);
      assert.deepEqual(writes, []);
      assert.deepEqual(values, {});
    } finally {
      Object.assign(extension, { Log: previousLog });
      Object.assign(vscode.commands, { registerCommand: previousRegisterCommand });
      Object.assign(vscode.window, previousWindow);
      fs.rmSync(storage, { recursive: true, force: true });
    }
  });

  test('keeps KBT links to directories and omits inaccessible, missing and file targets', () => {
    const { readdirSync, statSync } = fs;
    const directory = 'versions';
    Object.assign(fs, {
      readdirSync: (currentDirectory: string, options: { withFileTypes: boolean }) => {
        assert.equal(currentDirectory, directory);
        assert.deepEqual(options, { withFileTypes: true });
        return ['kbt.1.0', 'kbt.2.0', 'kbt.3.0', 'kbt.4.0-local'].map((name) => ({
          name,
          isDirectory: () => false,
          isSymbolicLink: () => true
        }));
      },
      statSync: (target: string) => {
        const name = path.basename(target);
        assert.equal(target, path.join(directory, name));
        if (name === 'kbt.1.0' || name === 'kbt.2.0') {
          throw Object.assign(new Error('Cannot read link target'), {
            code: name === 'kbt.1.0' ? 'ENOENT' : 'EACCES'
          });
        }
        return { isDirectory: () => name === 'kbt.4.0-local' };
      }
    });
    try {
      assert.deepEqual(listInstalledKbtVersions(directory), [
        { name: 'kbt.4.0-local', hasSuffix: true }
      ]);
    } finally {
      Object.assign(fs, { readdirSync, statSync });
    }
  });

  test('clears KBT paths before one reload and handles the next explicit setting change', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-kbt-reset-'));
    const priorLog = extension.Log;
    const priorShowWarning = vscode.window.showWarningMessage;
    const priorExecuteCommand = vscode.commands.executeCommand;
    Object.assign(extension, { Log: { info() {}, warn() {} } });
    let releaseRefresh: () => void;
    const refreshPaused = new Promise<void>((resolve) => (releaseRefresh = resolve));
    try {
      const storage = path.join(directory, 'storage');
      const previousVersions = path.join(directory, 'versions');
      const first = path.join(previousVersions, 'kbt.1.0-a');
      const second = path.join(previousVersions, 'kbt.1.0-b');
      const stockVersion = 'kbt.2.0';
      for (const root of [first, second, path.join(storage, 'kbt', stockVersion)]) {
        fs.mkdirSync(root, { recursive: true });
      }
      const values: Settings = {
        kbtBaseDirectory: { globalValue: first, workspaceValue: second },
        kbtVersionsDirectory: { workspaceFolderValue: previousVersions },
        lspServerExecutablePath: { globalValue: path.join(second, 'lsp') },
        formatterExecutablePath: { workspaceValue: path.join(second, 'formatter') },
        outputDirectoryPath: { globalValue: path.join(directory, 'output') }
      };
      const { config, state, writes } = createConfiguration(storage, values);
      config.getMessage = (key) => key;
      state.set('KBTVersion', 'kbt.1.0-b');
      state.set('KBTVersionsDirectory', previousVersions);
      config.rememberKbtPathSettings();

      const configuration = config.getWorkspaceConfiguration();
      const update = configuration.update.bind(configuration);
      const settingsEvents: Promise<boolean>[] = [];
      Object.assign(configuration, {
        update: async (...args: Parameters<typeof update>) => {
          await update(...args);
          settingsEvents.push(config.refreshKbtPathsAfterSettingsChange());
        }
      });

      let markRefreshStarted: () => void;
      const refreshStarted = new Promise<void>((resolve) => (markRefreshStarted = resolve));
      const workspaceState = config.getContext().workspaceState;
      const updateState = workspaceState.update.bind(workspaceState);
      Object.assign(workspaceState, {
        update: async (key: string, value: string) => {
          if (key === 'KBTVersion' && state.get(key) === 'kbt.1.0-b') {
            markRefreshStarted();
            await refreshPaused;
          }
          await updateState(key, value);
        }
      });

      let confirmed = false;
      Object.assign(vscode.window, {
        showWarningMessage: async () => confirmed && 'Command.ResetKbtSettings.Confirm'
      });
      const commands: string[] = [];
      Object.assign(vscode.commands, {
        executeCommand: async (command: string) => commands.push(command)
      });
      assert.equal(await new ResetKbtSettingsCommand(config).execute(), false);
      assert.deepEqual(commands, []);
      assert.deepEqual(writes, []);

      values.kbtBaseDirectory.workspaceValue = first;
      const pendingRefresh = config.refreshKbtPathsAfterSettingsChange();
      await refreshStarted;
      confirmed = true;
      const reset = new ResetKbtSettingsCommand(config).execute();
      const competingReset = new ResetKbtSettingsCommand(config).execute();
      await Promise.resolve();
      releaseRefresh();
      assert.equal(await pendingRefresh, false);
      assert.equal(await reset, true);
      assert.equal(await competingReset, false);

      assert.deepEqual(commands, ['workbench.action.reloadWindow']);
      assert.equal(writes.length, 12);
      assert.deepEqual(await Promise.all(settingsEvents), Array(12).fill(false));
      for (const key of Configuration.KBT_PATH_SETTINGS) {
        assert.ok(Object.values(values[key]).every((value) => value === undefined));
      }
      assert.equal(values.outputDirectoryPath.globalValue, path.join(directory, 'output'));
      assert.equal(state.get('KBTVersion'), undefined);
      assert.equal(state.get('KBTVersionsDirectory'), undefined);
      assert.equal(await config.refreshKbtPathsAfterSettingsChange(), false);

      values.kbtBaseDirectory.globalValue = first;
      assert.deepEqual(
        await Promise.all([
          config.refreshKbtPathsAfterSettingsChange(),
          config.refreshKbtPathsAfterSettingsChange()
        ]),
        [true, false]
      );
      assert.equal(config.getKbtVersion(), 'kbt.1.0-a');
      assert.equal(config.getKbtBaseDirectory(), first);
      await config.setKBTVersion(stockVersion);
      await config.persistKbtPaths(stockVersion, true);
      assert.equal(config.getKbtVersion(), stockVersion);
      assert.equal(values.kbtBaseDirectory.globalValue, '${xpGlobalStorage}/kbt/' + stockVersion);

      const { config: restarted } = createConfiguration(storage, {});
      await restarted.autoSelectKbtVersionIfNeeded();
      assert.equal(restarted.getKbtVersion(), stockVersion);
    } finally {
      releaseRefresh();
      Object.assign(extension, { Log: priorLog });
      Object.assign(vscode.window, { showWarningMessage: priorShowWarning });
      Object.assign(vscode.commands, { executeCommand: priorExecuteCommand });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('migrates host paths in place and keeps Docker KBT paths separate', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-kbt-settings-'));
    try {
      const storage = path.join(
        temporaryDirectory,
        'current',
        'globalStorage',
        'securityexpertscommunity.xp'
      );
      const oldStorage = path.join(
        temporaryDirectory,
        'previous',
        'globalStorage',
        'securityexpertscommunity.xp'
      );
      const version = 'kbt.1.2';
      const executable = ['kbt', version, 'xp-sdk', 'cli', 'evt-xp-language-server'];
      const storageFsPath = vscode.Uri.file(storage).fsPath;
      const hostServer = path.join(storage, ...executable);
      fs.mkdirSync(path.dirname(hostServer), { recursive: true });
      fs.writeFileSync(hostServer, '', { mode: 0o755 });
      const customFormatter = path.join(temporaryDirectory, 'custom', 'formatter');

      const values: Settings = {
        kbtVersionsDirectory: { globalValue: path.join(oldStorage, 'kbt') },
        kbtBaseDirectory: {
          globalValue: path.join(temporaryDirectory, 'custom-kbt'),
          workspaceValue: path.join(oldStorage, 'kbt', version)
        },
        lspServerExecutablePath: {
          globalValue: '${globalStorage}/' + executable.join('/'),
          workspaceFolderValue: path.join(oldStorage, ...executable)
        },
        formatterExecutablePath: { workspaceValue: customFormatter },
        'docker.kbtBaseDirectory': { globalValue: '/container/kbt' }
      };
      const { config, state, writes, setDocker, reportedPathChanges } = createConfiguration(
        storage,
        values,
        true
      );
      state.set('KBTVersionsDirectory', '${globalStorage}/kbt');
      config.rememberKbtPathSettings();

      await config.autoSelectKbtVersionIfNeeded();
      await config.autoSelectKbtVersionIfNeeded();
      assert.deepEqual(writes, [
        ['kbtBaseDirectory', vscode.ConfigurationTarget.Workspace],
        ['kbtVersionsDirectory', vscode.ConfigurationTarget.Global],
        ['lspServerExecutablePath', vscode.ConfigurationTarget.Global],
        ['lspServerExecutablePath', vscode.ConfigurationTarget.WorkspaceFolder]
      ]);
      assert.equal(
        values.kbtBaseDirectory.globalValue,
        path.join(temporaryDirectory, 'custom-kbt')
      );
      assert.equal(values.kbtBaseDirectory.workspaceValue, '${xpGlobalStorage}/kbt/' + version);
      assert.equal(
        values.lspServerExecutablePath.workspaceFolderValue,
        '${xpGlobalStorage}/' + executable.join('/')
      );
      assert.equal(state.get('KBTVersionsDirectory'), '${xpGlobalStorage}/kbt');
      assert.equal(
        config.getResolvedLSPServerExecutablePath(),
        path.join(storageFsPath, ...executable)
      );
      assert.equal(config.getDirectFormatterExecutablePath(), customFormatter);
      assert.equal(config.getKbtBaseDirectory(), '/container/kbt');
      assert.deepEqual(reportedPathChanges, [false, false, false, false]);
      values.formatterExecutablePath.workspaceValue = path.join(temporaryDirectory, 'new-formatter');
      assert.equal(config.haveKbtPathSettingsChanged(), true);

      setDocker(false);
      assert.equal(config.getKbtVersionsDirectory(), path.join(storageFsPath, 'kbt'));
      assert.equal(config.getKbtBaseDirectory(), path.join(storageFsPath, 'kbt', version));
      assert.equal(config.resolveKbtVersion(), version);
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  test('refreshes both LSP paths when the selected taxonomy moves', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-lsp-taxonomy-'));
    try {
      const values: Settings = {
        kbtBaseDirectory: {},
        taxonomy_i18n_path: { globalValue: '' }
      };
      const { config, writes } = createConfiguration(directory, values);
      for (const version of ['kbt.1', 'kbt.2']) {
        const base = path.join(directory, version);
        const taxonomy = path.join(base, 'knowledgebase', 'contracts', 'taxonomy', 'taxonomy.json');
        const translations = path.join(path.dirname(taxonomy), 'i18n');
        fs.mkdirSync(translations, { recursive: true });
        fs.writeFileSync(taxonomy, '{}');
        values.kbtBaseDirectory.globalValue = base;

        assert.deepEqual(await config.updateLspTaxonomyPaths(), {
          taxonomyPath: taxonomy,
          taxonomyI18nPath: translations
        });
        assert.equal(values.taxonomy_path.globalValue, taxonomy);
        assert.equal(values.taxonomy_i18n_path.globalValue, translations);
        const hasWorkspace = !!(
          vscode.workspace.workspaceFile || vscode.workspace.workspaceFolders?.length
        );
        assert.equal(values.taxonomy_path.workspaceValue, hasWorkspace ? taxonomy : undefined);
        assert.equal(
          values.taxonomy_i18n_path.workspaceValue,
          hasWorkspace ? translations : undefined
        );
        writes.length = 0;
        await config.updateLspTaxonomyPaths();
        assert.deepEqual(writes, []);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('persists first discovery and rebases the managed LSP on manual version selection', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-kbt-versions-'));
    const previousLog = extension.Log;
    Object.assign(extension, { Log: { info() {}, warn() {} } });
    try {
      const storage = path.join(temporaryDirectory, 'storage');
      const values: Settings = {};
      const { config, state } = createConfiguration(storage, values);
      const executableSuffix = process.platform === 'win32' ? '.exe' : '';
      const lsp = 'evt-xp-language-server' + executableSuffix;
      const formatter = 'evt-xp-formatter' + executableSuffix;

      const first = 'kbt.1.2';
      const firstBin = path.join(storage, 'kbt', first, 'xp-sdk', 'cli');
      fs.mkdirSync(firstBin, { recursive: true });
      fs.writeFileSync(path.join(firstBin, lsp), '', { mode: 0o755 });
      fs.writeFileSync(path.join(firstBin, formatter), '');

      await config.autoSelectKbtVersionIfNeeded();

      assert.equal(config.getKbtVersion(), first);
      assert.equal(values.kbtVersionsDirectory.globalValue, '${xpGlobalStorage}/kbt');
      assert.equal(values.kbtBaseDirectory.globalValue, '${xpGlobalStorage}/kbt/' + first);
      assert.equal(
        values.lspServerExecutablePath.globalValue,
        '${xpGlobalStorage}/kbt/' + first + '/xp-sdk/cli/' + lsp
      );
      assert.equal(
        values.formatterExecutablePath.globalValue,
        '${xpGlobalStorage}/kbt/' + first + '/xp-sdk/cli/' + formatter
      );
      assert.equal(state.get('KBTVersionsDirectory'), '${xpGlobalStorage}/kbt');
      const firstBinFsPath = vscode.Uri.file(firstBin).fsPath;
      assert.equal(config.getResolvedLSPServerExecutablePath(), path.join(firstBinFsPath, lsp));
      assert.equal(config.getResolvedFormatterExecutablePath(), path.join(firstBinFsPath, formatter));

      const second = 'kbt.2.3';
      const secondBin = path.join(storage, 'kbt', second, 'xp-sdk', 'cli');
      fs.mkdirSync(secondBin, { recursive: true });
      fs.writeFileSync(path.join(secondBin, lsp), '', { mode: 0o755 });
      const externalFormatter = path.join(temporaryDirectory, formatter);
      fs.writeFileSync(externalFormatter, '');
      values.formatterExecutablePath.workspaceValue = externalFormatter;

      await config.setKBTVersion(second);
      await config.persistKbtPaths(second, true);

      assert.equal(config.getKbtVersion(), second);
      assert.equal(values.kbtBaseDirectory.globalValue, '${xpGlobalStorage}/kbt/' + second);
      assert.equal(
        values.lspServerExecutablePath.globalValue,
        '${xpGlobalStorage}/kbt/' + second + '/xp-sdk/cli/' + lsp
      );
      assert.equal(
        config.getResolvedLSPServerExecutablePath(),
        path.join(vscode.Uri.file(secondBin).fsPath, lsp)
      );
      assert.equal(config.getResolvedFormatterExecutablePath(), externalFormatter);
    } finally {
      Object.assign(extension, { Log: previousLog });
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  test('keeps a custom KBT installation even if storage contains a version with the same name', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-custom-kbt-'));
    const previousLog = extension.Log;
    Object.assign(extension, { Log: { info() {}, warn() {} } });
    try {
      const storage = path.join(temporaryDirectory, 'storage');
      const version = 'kbt.1.2';
      const customBase = path.join(temporaryDirectory, 'custom', version);
      const values: Settings = { kbtBaseDirectory: { globalValue: customBase } };
      const { config } = createConfiguration(storage, values);
      fs.mkdirSync(path.join(storage, 'kbt', version), { recursive: true });
      const customBin = path.join(customBase, 'xp-sdk', 'cli');
      fs.mkdirSync(customBin, { recursive: true });
      const suffix = process.platform === 'win32' ? '.exe' : '';
      fs.writeFileSync(path.join(customBin, 'evt-xp-language-server' + suffix), '', { mode: 0o755 });
      fs.writeFileSync(path.join(customBin, 'evt-xp-formatter' + suffix), '');

      await config.autoSelectKbtVersionIfNeeded();

      assert.equal(config.getKbtVersion(), version);
      assert.equal(config.getKbtBaseDirectory(), customBase);
      assert.equal(values.kbtBaseDirectory.globalValue, customBase);
    } finally {
      Object.assign(extension, { Log: previousLog });
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });
});

type Settings = Record<
  string,
  { globalValue?: string; workspaceValue?: string; workspaceFolderValue?: string }
>;

function createConfiguration(storage: string, values: Settings, docker = false) {
  const fields = {
    [vscode.ConfigurationTarget.Global]: 'globalValue',
    [vscode.ConfigurationTarget.Workspace]: 'workspaceValue',
    [vscode.ConfigurationTarget.WorkspaceFolder]: 'workspaceFolderValue'
  } as const;
  const writes: [string, vscode.ConfigurationTarget][] = [];
  const reportedPathChanges: boolean[] = [];
  const settings = {
    inspect: (section: string) => values[section],
    get: (section: string) =>
      values[section]?.workspaceFolderValue ??
      values[section]?.workspaceValue ??
      values[section]?.globalValue,
    async update(
      section: string,
      value: string,
      target: vscode.ConfigurationTarget,
      overrideInLanguage: boolean
    ) {
      assert.equal(overrideInLanguage, false);
      writes.push([section, target]);
      const scopes = values[section] ?? (values[section] = {});
      scopes[fields[target]] = value;
      reportedPathChanges.push(config.haveKbtPathSettingsChanged());
    }
  };
  const state = new Map<string, string>();
  const configurationState = {
    get: (key: string) => state.get(key),
    update: async (key: string, value: string) => {
      state.set(key, value);
    }
  };
  const config: Configuration = Object.create(Configuration.prototype);
  Object.assign(config, {
    context: {
      globalStorageUri: vscode.Uri.file(storage),
      globalState: configurationState,
      workspaceState: configurationState,
      subscriptions: []
    },
    getWorkspaceConfiguration: () => settings,
    getKBTLSPConfiguration: () => settings,
    shouldUseDockerToolRunner: () => docker,
    isLocalMacOS: () => false,
    getOsType: () => (process.platform === 'win32' ? OsType.Windows : OsType.Linux)
  });
  return {
    config,
    state,
    writes,
    reportedPathChanges,
    setDocker: (value: boolean) => {
      docker = value;
    }
  };
}
