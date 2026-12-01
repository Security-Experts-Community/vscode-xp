import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Configuration } from '../../models/configuration';
import { OsType } from '../../models/locator/pathLocator';

suite('portable KBT settings', () => {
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
      assert.equal(config.getResolvedLSPServerExecutablePath(), hostServer);
      assert.equal(config.getDirectFormatterExecutablePath(), customFormatter);
      assert.equal(config.getKbtBaseDirectory(), '/container/kbt');
      assert.deepEqual(reportedPathChanges, [false, false, false, false]);
      values.formatterExecutablePath.workspaceValue = path.join(temporaryDirectory, 'new-formatter');
      assert.equal(config.haveKbtPathSettingsChanged(), true);

      setDocker(false);
      assert.equal(config.getKbtVersionsDirectory(), path.join(storage, 'kbt'));
      assert.equal(config.getKbtBaseDirectory(), path.join(storage, 'kbt', version));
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
    const extension = require('../../extension');
    const previousLog = extension.Log;
    extension.Log = { info() {}, warn() {} };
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
      assert.equal(config.getResolvedLSPServerExecutablePath(), path.join(firstBin, lsp));
      assert.equal(config.getResolvedFormatterExecutablePath(), path.join(firstBin, formatter));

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
      assert.equal(config.getResolvedLSPServerExecutablePath(), path.join(secondBin, lsp));
      assert.equal(config.getResolvedFormatterExecutablePath(), externalFormatter);
    } finally {
      extension.Log = previousLog;
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  test('keeps a custom KBT installation even if storage contains a version with the same name', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-custom-kbt-'));
    const extension = require('../../extension');
    const previousLog = extension.Log;
    extension.Log = { info() {}, warn() {} };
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
      extension.Log = previousLog;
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
      workspaceState: configurationState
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
