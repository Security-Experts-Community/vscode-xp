import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import type { InitializeParams } from 'vscode-languageclient/node';

import { Configuration } from '../../models/configuration';
import {
  dockerTaxonomyPaths,
  dockerUriConverters,
  prepareDockerInitializeParams,
  resolveLanguageServer
} from '../../tools/languageServer';
import { PathMapper } from '../../tools/pathMapper';
import { DockerToolRunner } from '../../tools/toolRunner';

const workspaceHostPath = vscode.Uri.file(path.resolve('/xp-test-host/База знаний')).fsPath;
const workspaceContainerPath = '/workspaces/knowledgebase';
const outputHostPath = vscode.Uri.file(path.resolve('/xp-test-host/out')).fsPath;
const outputContainerPath = '/workspaces/knowledgebase/tmp/xp-output';
const extraMappings = [{ hostPath: outputHostPath, containerPath: outputContainerPath }];

function configurationFor(options: {
  mode: ReturnType<Configuration['getLSPMode']>;
  useDocker?: boolean;
  configuredPath?: string;
  resolveHost?: Configuration['getResolvedLSPServerExecutablePath'];
  resolveRunner?: Configuration['getToolRunner'];
}): Configuration {
  const config: Configuration = Object.create(Configuration.prototype);
  return Object.assign(config, {
    getLSPMode: () => options.mode,
    getWorkspaceConfiguration: () => ({
      get: (name: string) => {
        assert.strictEqual(name, 'lspServerExecutablePath');
        return options.configuredPath;
      }
    }),
    shouldUseDockerToolRunner: () => options.useDocker ?? false,
    getResolvedLSPServerExecutablePath:
      options.resolveHost ?? (() => assert.fail('Unexpected host executable lookup')),
    getToolRunner: options.resolveRunner ?? (() => assert.fail('Unexpected tool runner lookup'))
  });
}

suite('resolveLanguageServer', () => {
  test('uses the explicit host executable in Docker mode', async () => {
    const executable = '/xp-test-host/xplang';
    const config = configurationFor({
      mode: 'auto',
      useDocker: true,
      configuredPath: executable,
      resolveHost: () => executable
    });

    assert.deepStrictEqual(await resolveLanguageServer(config), { kind: 'host', executable });
  });

  test('uses the built-in server in legacy mode even with an explicit executable', async () => {
    const config = configurationFor({
      mode: 'legacy',
      useDocker: true,
      configuredPath: '/xp-test-host/xplang'
    });

    assert.deepStrictEqual(await resolveLanguageServer(config), { kind: 'legacy' });
  });

  test('uses the executable discovered in a local KBT in auto mode', async () => {
    const executable = '/xp-test-host/kbt/xp-sdk/cli/evt-xp-language-server';
    const config = configurationFor({ mode: 'auto', resolveHost: () => executable });

    assert.deepStrictEqual(await resolveLanguageServer(config), { kind: 'host', executable });
  });

  test('reports an unavailable explicit host path without trying Docker', async () => {
    const configuredPath = '/xp-test-host/missing-xplang';
    const config = configurationFor({
      mode: 'auto',
      useDocker: true,
      configuredPath: ` ${configuredPath} `,
      resolveHost: () => undefined
    });

    assert.deepStrictEqual(await resolveLanguageServer(config), {
      kind: 'unavailable',
      configuredPath
    });
  });

  for (const [mode, missingKind] of [
    ['auto', 'legacy'],
    ['kbt', 'unavailable']
  ] as const) {
    function dockerRunner(): DockerToolRunner {
      return new DockerToolRunner({
        containerName: 'xp-kbt',
        kbtBaseDirectory: '/opt/xp-kbt',
        workspaceHostPath,
        workspaceContainerPath,
        extraMappings
      });
    }

    test(`uses the container executable in ${mode} mode`, async () => {
      const runner = dockerRunner();
      const server = {
        container: 'xp-kbt',
        executable: '/opt/xp-kbt/xp-sdk/cli/evt-xp-language-server',
        args: ['exec', '-i', 'xp-kbt', '/opt/xp-kbt/xp-sdk/cli/evt-xp-language-server']
      };
      runner.getLanguageServer = async () => server;
      const config = configurationFor({ mode, useDocker: true, resolveRunner: () => runner });

      assert.deepStrictEqual(await resolveLanguageServer(config), {
        kind: 'docker',
        ...server,
        mapper: runner.getPathMapper()
      });
    });

    test(`reports ${missingKind} in ${mode} mode when the image has no executable`, async () => {
      const runner = dockerRunner();
      runner.getLanguageServer = async () => undefined;
      const config = configurationFor({ mode, useDocker: true, resolveRunner: () => runner });

      assert.deepStrictEqual(await resolveLanguageServer(config), { kind: missingKind });
    });
  }
});

suite('Docker language client paths', () => {
  const mapper = new PathMapper({ workspaceHostPath, workspaceContainerPath, extraMappings });
  const converters = dockerUriConverters(mapper);

  test('reads the taxonomy from the configured KBT directory inside Docker', () => {
    assert.deepStrictEqual(dockerTaxonomyPaths('/opt/kbt/'), {
      taxonomyPath: '/opt/kbt/knowledgebase/contracts/taxonomy/taxonomy.json',
      taxonomyI18nPath: '/opt/kbt/knowledgebase/contracts/taxonomy/i18n'
    });
  });

  test('converts an encoded file URI with spaces and Cyrillic in both directions', () => {
    const hostUri = vscode.Uri.file(path.join(workspaceHostPath, 'Сетевые правила', 'тест.co'));
    const containerUri = vscode.Uri.from({
      scheme: 'file',
      path: `${workspaceContainerPath}/Сетевые правила/тест.co`
    }).toString();

    assert.strictEqual(converters.code2Protocol(hostUri), containerUri);
    assert.strictEqual(converters.protocol2Code(containerUri).toString(), hostUri.toString());
  });

  test('maps files under the separate, nested output mount in both directions', () => {
    const hostUri = vscode.Uri.file(path.join(outputHostPath, 'schema.json'));
    const containerUri = `file://${outputContainerPath}/schema.json`;

    assert.strictEqual(converters.code2Protocol(hostUri), containerUri);
    assert.strictEqual(converters.protocol2Code(containerUri).toString(), hostUri.toString());
  });

  test('preserves unmapped file URIs and non-file URIs', () => {
    const unmappedHostUri = vscode.Uri.file(`${workspaceHostPath}-other`);
    const unmappedContainerUri = `file://${workspaceContainerPath}-other/rule.co`;
    const nonFileUri = vscode.Uri.parse('untitled:Untitled-1');

    assert.strictEqual(converters.code2Protocol(unmappedHostUri), unmappedHostUri.toString());
    assert.strictEqual(
      converters.protocol2Code(unmappedContainerUri).toString(),
      unmappedContainerUri
    );
    assert.strictEqual(converters.code2Protocol(nonFileUri), nonFileUri.toString());
    assert.strictEqual(
      converters.protocol2Code(nonFileUri.toString()).toString(),
      nonFileUri.toString()
    );
  });

  test('clears the host PID, maps rootPath, and disables workspace configuration requests', () => {
    const params: InitializeParams = {
      processId: 1234,
      rootPath: workspaceHostPath,
      rootUri: `file://${workspaceContainerPath}`,
      capabilities: { workspace: { configuration: true } }
    };

    prepareDockerInitializeParams(params, mapper);

    assert.deepStrictEqual(params, {
      processId: null,
      rootPath: workspaceContainerPath,
      rootUri: `file://${workspaceContainerPath}`,
      capabilities: { workspace: { configuration: false } }
    });
  });

  test('clears an unmapped rootPath', () => {
    const params: InitializeParams = {
      processId: 1234,
      rootPath: `${workspaceHostPath}-other`,
      rootUri: null,
      capabilities: {}
    };

    prepareDockerInitializeParams(params, mapper);

    assert.strictEqual(params.rootPath, null);
  });
});
