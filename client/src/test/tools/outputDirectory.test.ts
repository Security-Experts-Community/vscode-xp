import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Configuration } from '../../models/configuration';

suite('KBT output directory', () => {
  const outputSetting = 'outputDirectoryPath';
  const storageRoot = vscode.Uri.file(path.resolve('test-storage')).fsPath;
  const workspaceRoot = path.resolve('test-workspace');
  const portableOutput = '${xpGlobalStorage}/output';

  function createConfiguration(
    globalValue?: string,
    workspaceValue?: string,
    docker = false,
    storage = storageRoot
  ) {
    const values = { globalValue, workspaceValue };
    const writes: vscode.ConfigurationTarget[] = [];
    let containerOutput: string;
    const settings = {
      get(section: string) {
        if (section === outputSetting) return values.workspaceValue ?? values.globalValue;
        if (section === 'docker.workspaceHostPath') return workspaceRoot;
        if (section === 'docker.workspaceContainerPath') return '/mounted/kb';
        if (section === 'docker.outputDirectoryPath') {
          return containerOutput ?? '/workspaces/knowledgebase/tmp/xp-output';
        }
      },
      inspect(section: string) {
        if (section === outputSetting && (values.globalValue || values.workspaceValue)) {
          return { ...values };
        }
        if (section === 'docker.outputDirectoryPath') return { workspaceValue: containerOutput };
      },
      async update(section: string, value: string, target: vscode.ConfigurationTarget) {
        assert.strictEqual(section, outputSetting);
        writes.push(target);
        if (target === vscode.ConfigurationTarget.Workspace) values.workspaceValue = value;
        else values.globalValue = value;
      }
    };
    const config: Configuration = Object.create(Configuration.prototype);
    Object.assign(config, {
      context: { globalStorageUri: vscode.Uri.file(storage) },
      getWorkspaceConfiguration: () => settings,
      getMessage: (name: string) => name,
      shouldUseDockerToolRunner: () => docker
    });

    return {
      config,
      values,
      writes,
      setDocker: (value: boolean) => {
        docker = value;
      },
      setContainerOutput: (value: string) => {
        containerOutput = value;
      }
    };
  }

  test('stores the local default and uses the mounted workspace after switching to Docker', async () => {
    const { config, values, writes, setDocker } = createConfiguration();

    assert.strictEqual(config.getBaseOutputDirectoryPath(), path.join(storageRoot, 'output'));
    await config.initializeOutputDirectorySetting();
    await config.initializeOutputDirectorySetting();
    assert.strictEqual(values.globalValue, portableOutput);
    assert.deepStrictEqual(writes, [vscode.ConfigurationTarget.Global]);

    setDocker(true);
    assert.strictEqual(
      config.getBaseOutputDirectoryPath(),
      path.join(workspaceRoot, 'tmp', 'xp-output')
    );
    assert.strictEqual(config.getDockerOutputDirectoryPath(), '/mounted/kb/tmp/xp-output');
  });

  test('converts only the exact legacy default and paths in current storage in their original scopes', async () => {
    const seed = createConfiguration();
    const legacyOutput = path.join(seed.config.getExtensionTmpDirectoryPath(), 'output');
    const { config, values, writes } = createConfiguration(
      legacyOutput,
      path.join(storageRoot, 'custom')
    );

    await config.initializeOutputDirectorySetting();
    await config.initializeOutputDirectorySetting();

    assert.deepStrictEqual(values, {
      globalValue: portableOutput,
      workspaceValue: '${xpGlobalStorage}/custom'
    });
    assert.deepStrictEqual(writes, [
      vscode.ConfigurationTarget.Global,
      vscode.ConfigurationTarget.Workspace
    ]);
    assert.strictEqual(config.getBaseOutputDirectoryPath(), path.join(storageRoot, 'custom'));

    const customPath = path.join(seed.config.getExtensionTmpDirectoryPath(), 'output-custom');
    const custom = createConfiguration(customPath, `${storageRoot}-other`);
    await custom.config.initializeOutputDirectorySetting();
    assert.deepStrictEqual(custom.values, {
      globalValue: customPath,
      workspaceValue: `${storageRoot}-other`
    });
    assert.deepStrictEqual(custom.writes, []);
  });

  test('preserves a custom Docker output pair in the workspace', () => {
    const customOutput = path.join(workspaceRoot, 'docker-builds');
    const { config, setContainerOutput } = createConfiguration(portableOutput, customOutput, true);
    setContainerOutput('/mounted/kb/docker-builds');

    assert.strictEqual(config.getBaseOutputDirectoryPath(), customOutput);
    assert.strictEqual(config.getDockerOutputDirectoryPath(), '/mounted/kb/docker-builds');
  });

  test('migrates the old storage token in each scope in Docker mode', async () => {
    const { config, values, writes } = createConfiguration(
      '${globalStorage}/output',
      '${globalStorage}/custom',
      true
    );
    assert.strictEqual(config.getBaseOutputDirectoryPath(), path.join(storageRoot, 'custom'));
    await config.initializeOutputDirectorySetting();
    await config.initializeOutputDirectorySetting();
    assert.deepStrictEqual(values, {
      globalValue: portableOutput,
      workspaceValue: '${xpGlobalStorage}/custom'
    });
    assert.deepStrictEqual(writes, [
      vscode.ConfigurationTarget.Global,
      vscode.ConfigurationTarget.Workspace
    ]);
  });

  test('keeps the mounted host directory with a separately configured container path', () => {
    const { config, setContainerOutput } = createConfiguration(portableOutput, undefined, true);
    setContainerOutput('/different-mount/output');

    assert.strictEqual(
      config.getBaseOutputDirectoryPath(),
      path.join(workspaceRoot, 'tmp', 'xp-output')
    );
    assert.strictEqual(config.getDockerOutputDirectoryPath(), '/different-mount/output');
  });

  test('uses the mounted output when workspace settings are absent', () => {
    const { config } = createConfiguration(undefined, undefined, true);
    assert.strictEqual(
      config.getBaseOutputDirectoryPath(),
      path.join(workspaceRoot, 'tmp', 'xp-output')
    );
  });

  test('preserves the workspace output when the user setting is absent', async () => {
    const workspaceOutput = path.join(workspaceRoot, 'custom-output');
    const { config, writes } = createConfiguration(undefined, workspaceOutput);
    await config.initializeOutputDirectorySetting();
    assert.deepStrictEqual(writes, []);
    assert.strictEqual(config.getBaseOutputDirectoryPath(), workspaceOutput);
  });

  test('uses storage output when the workspace explicitly pairs it with a Docker mount', () => {
    const { config, setContainerOutput } = createConfiguration(
      portableOutput,
      portableOutput,
      true
    );
    setContainerOutput('/explicit-storage-mount/output');

    assert.strictEqual(config.getBaseOutputDirectoryPath(), path.join(storageRoot, 'output'));
    assert.strictEqual(config.getDockerOutputDirectoryPath(), '/explicit-storage-mount/output');
  });

  test('keeps legacy Docker output locations paired without rewriting settings', async () => {
    const legacyOutput = path.join(workspaceRoot, '.xp-output');
    const { config, writes, setContainerOutput } = createConfiguration(
      undefined,
      legacyOutput,
      true
    );
    setContainerOutput('/mounted/kb/.xp-output');

    await config.initializeOutputDirectorySetting();
    assert.deepStrictEqual(writes, []);
    assert.strictEqual(
      config.getBaseOutputDirectoryPath(),
      path.join(workspaceRoot, 'tmp', 'xp-output')
    );
    assert.strictEqual(config.getDockerOutputDirectoryPath(), '/mounted/kb/tmp/xp-output');
  });

  test('skips automatic cleanup of storage, KBT and invalid portable paths', async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-output-test-'));
    const storage = path.join(directory, 'storage');
    const { config, values, setDocker } = createConfiguration(undefined, undefined, false, storage);
    try {
      await fs.promises.mkdir(path.join(storage, 'kbt', 'test-version'), { recursive: true });
      await fs.promises.mkdir(path.join(storage, 'output'));
      const externalOutput = path.join(directory, 'external-output');
      await fs.promises.mkdir(externalOutput);
      await fs.promises.symlink(externalOutput, path.join(storage, '..cache'), 'junction');
      for (const unsafe of [
        '${xpGlobalStorage}',
        directory,
        '${xpGlobalStorage}/kbt',
        '${xpGlobalStorage}/kbt/test-version',
        '${xpGlobalStorage}/..cache',
        '${xpGlobalStorage}/../'
      ]) {
        values.globalValue = unsafe;
        assert.strictEqual(await config.getOutputDirectoryPathToClear(), undefined, unsafe);
      }

      values.globalValue = portableOutput;
      assert.strictEqual(
        await config.getOutputDirectoryPathToClear(),
        await fs.promises.realpath(path.join(storage, 'output'))
      );
      setDocker(true);
      assert.strictEqual(await config.getOutputDirectoryPathToClear(), undefined);
      setDocker(false);
      values.globalValue = '${xpGlobalStorage}/../';
      assert.throws(() => config.getBaseOutputDirectoryPath(), /IncorrectOutputDirectoryPath/);
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });
});
