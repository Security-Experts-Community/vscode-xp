import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Configuration } from '../../models/configuration';
import { prepareNativeLspSchema, PublishNativeSchema, withNativeLspPaths } from '../../tools/nativeLspSchema';

suite('Native LSP startup schema', () => {
  let scratch: string;
  let workspace: string;
  let root: string;
  let output: string;
  let target: string;
  let workspaceSetting: string | undefined;
  let globalSetting: string | undefined;
  let revision: number;
  let configuration: Configuration;
  const schema = (name: string) => Buffer.from(JSON.stringify({ [name]: { fields: { value: { type: 'string' } } } }));
  const build = (contents: Buffer, noTables = false) => async (contentRoot: string, publish: PublishNativeSchema) => {
    assert.equal(contentRoot, root);
    return publish(contents, noTables, async () => {});
  };
  const write = async (file: string, text: Buffer | string) => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, text);
  };

  setup(async () => {
    scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-native-schema-'));
    workspace = path.join(scratch, 'kb');
    root = path.join(workspace, 'packages');
    output = path.join(scratch, 'output');
    target = path.join(output, 'xp-abcdef012345', 'lsp', 'schema.json');
    await fs.promises.mkdir(root, { recursive: true });
    workspaceSetting = undefined;
    globalSetting = undefined;
    revision = 1;
    configuration = {
      getKbFullPath: () => workspace,
      getContentRoots: () => [root],
      getBaseOutputDirectoryPath: () => output,
      getLspSchemaPath: () => target,
      getSchemaFileName: () => 'schema.json',
      getContentRevision: () => revision,
      getCurrentSIEMJVersion: () => '2',
      getToolExecutionMode: () => 'local',
      getSiemSdkDirectoryPath: () => path.join(scratch, 'sdk'),
      getLSPMode: () => 'kbt',
      getWorkspaceConfiguration: () => ({ get: () => undefined }),
      getKBTLSPConfiguration: () => ({
        get: () => workspaceSetting ?? globalSetting,
        inspect: () => ({ workspaceValue: workspaceSetting, globalValue: globalSetting }),
        update: () => assert.fail('Native LSP startup must not write workspace or user settings.')
      })
    } as unknown as Configuration;
  });
  teardown(async () => {
    if (path.dirname(await fs.promises.realpath(scratch)) === await fs.promises.realpath(os.tmpdir()))
      await fs.promises.rm(scratch, { recursive: true, force: true });
  });

  test('repairs a placeholder once for concurrent native startups and immediately uses a working target later', async () => {
    await write(target, '{}');
    workspaceSetting = target;
    let calls = 0;
    const compile = async (contentRoot: string, publish: PublishNativeSchema) => {
      calls++;
      return build(schema('Current'))(contentRoot, publish);
    };
    assert.deepEqual(await Promise.all([prepareNativeLspSchema(configuration, compile),
      prepareNativeLspSchema(configuration, compile)]), [target, target]);
    assert.equal(await prepareNativeLspSchema(configuration, compile), target);
    assert.deepEqual(await fs.promises.readFile(target), schema('Current'));
    assert.equal(calls, 1);
  });

  test('uses the workspace-selected legacy output and leaves an explicit global custom file authoritative', async () => {
    const legacy = path.join(output, 'packages', 'schema.json');
    await write(legacy, schema('Legacy'));
    workspaceSetting = legacy;
    const unavailable = async () => { throw Error('A schema compile was not needed.'); };
    assert.equal(await prepareNativeLspSchema(configuration, unavailable), target);
    assert.deepEqual(await fs.promises.readFile(target), schema('Legacy'));
    assert.equal(workspaceSetting, legacy);
    const external = path.join(scratch, 'user', 'custom.json');
    await write(external, '{}');
    globalSetting = external;
    workspaceSetting = undefined;
    assert.equal(await prepareNativeLspSchema(configuration, unavailable), external);
    assert.equal(workspaceSetting, undefined);
    assert.equal(await fs.promises.readFile(external, 'utf8'), '{}');
    globalSetting = path.join(scratch, 'missing-custom.json');
    await assert.rejects(() => prepareNativeLspSchema(configuration, unavailable), /configured XPLang schema/);
    assert.ok(!fs.existsSync(globalSetting));
  });

  test('rebuilds corrupt JSON and ignores a generated global schema of another workspace', async () => {
    globalSetting = path.join(scratch, 'workspace-abcdef012345', '6ffb171c-6ae5-4c0d-b5cf-2c4547fd5cf4', 'packages', 'schema.json');
    await write(globalSetting, schema('Foreign'));
    await write(target, '{"corrupt":');
    assert.equal(await prepareNativeLspSchema(configuration, build(schema('Current'))), target);
    assert.deepEqual(await fs.promises.readFile(target), schema('Current'));
    assert.deepEqual(await fs.promises.readFile(globalSetting), schema('Foreign'));
    assert.equal(workspaceSetting, undefined);
  });

  test('publishes an empty schema only with proof and detects the first table on the next startup', async () => {
    assert.equal(await prepareNativeLspSchema(configuration, build(Buffer.from('{}'))), undefined);
    assert.ok(!fs.existsSync(target));
    assert.equal(await prepareNativeLspSchema(configuration, build(Buffer.from('{}'), true)), target);
    await write(path.join(root, 'first.tl'), 'fixture');
    assert.equal(await prepareNativeLspSchema(configuration, build(schema('First'))), target);
    assert.deepEqual(await fs.promises.readFile(target), schema('First'));
  });

  test('keeps state on failed compilation, cancellation, and a competing valid publication', async () => {
    await write(target, '{}');
    const fail = async () => { throw Error('SDK failed'); };
    await assert.rejects(() => prepareNativeLspSchema(configuration, fail), /SDK failed/);
    assert.equal(await fs.promises.readFile(target, 'utf8'), '{}');
    const cancellation = new vscode.CancellationTokenSource();
    try {
      await assert.rejects(() => prepareNativeLspSchema(configuration, async (_root, publish) =>
        publish(schema('Cancelled'), false, async () => cancellation.cancel()), cancellation.token));
    } finally { cancellation.dispose(); }
    assert.equal(await fs.promises.readFile(target, 'utf8'), '{}');
    assert.equal(workspaceSetting, undefined);
    assert.equal(await prepareNativeLspSchema(configuration, async (_root, publish) =>
      publish(schema('Older'), false, async () => { await write(target, schema('Winner')); })), target);
    assert.deepEqual(await fs.promises.readFile(target), schema('Winner'));
  });

  test('rejects a stale revision and a custom selection made while scanning', async () => {
    await write(target, '{}');
    await assert.rejects(() => prepareNativeLspSchema(configuration, async (_root, publish) =>
      publish(schema('Older'), false, async () => { revision++; })));
    assert.equal(await fs.promises.readFile(target, 'utf8'), '{}');
    const external = path.join(scratch, 'new-custom.json');
    await write(external, schema('Custom'));
    await assert.rejects(() => prepareNativeLspSchema(configuration, async (_root, publish) =>
      publish(schema('Older'), false, async () => { workspaceSetting = external; })));
    assert.equal(workspaceSetting, external);
    assert.deepEqual(await fs.promises.readFile(external), schema('Custom'));
    assert.equal(await fs.promises.readFile(target, 'utf8'), '{}');
  });

  test('keeps a non-KB workspace independent of the table compiler and honours an explicit schema', async () => {
    workspace = '';
    const unavailable = async () => { throw Error('No KB'); };
    assert.equal(await prepareNativeLspSchema(configuration, unavailable), undefined);
    assert.ok(!fs.existsSync(target));
    globalSetting = path.join(scratch, 'other-output', 'xp-abcdef012345', 'lsp', 'schema.json');
    await write(globalSetting, schema('OtherWorkspace'));
    assert.equal(await prepareNativeLspSchema(configuration, unavailable), undefined);
    workspaceSetting = globalSetting;
    assert.equal(await prepareNativeLspSchema(configuration, unavailable), globalSetting);
    const external = path.join(scratch, 'standalone-schema.json');
    await write(external, schema('Standalone'));
    workspaceSetting = external;
    assert.equal(await prepareNativeLspSchema(configuration, unavailable), external);
    assert.equal(workspaceSetting, external);
    assert.deepEqual(await fs.promises.readFile(external), schema('Standalone'));
  });

  test('overlays current LSP paths on pull and push configuration without mutating incoming settings', () => {
    const settings = {
      xplang_ls: { schema_path: 'old', taxonomy_path: 'old', keep: true },
      'xplang_ls.taxonomy_i18n_path': 'old',
      xpConfig: { keep: true }
    };
    const actualPaths = { schema_path: 'current-schema', taxonomy_path: 'current-taxonomy', taxonomy_i18n_path: 'i18n' };
    assert.deepEqual(withNativeLspPaths(settings, undefined, actualPaths), {
      ...settings, xplang_ls: { ...settings.xplang_ls, ...actualPaths }, 'xplang_ls.taxonomy_i18n_path': 'i18n'
    });
    assert.deepEqual(withNativeLspPaths(settings.xplang_ls, 'xplang_ls', actualPaths), {
      ...settings.xplang_ls, ...actualPaths
    });
    for (const [name, file] of Object.entries(actualPaths)) {
      assert.equal(withNativeLspPaths('old', `xplang_ls.${name}`, actualPaths), file);
    }
    assert.equal(withNativeLspPaths('old', 'xplang_ls.schema_path', { schema_path: '' }), '');
    assert.equal(withNativeLspPaths('explicit', 'xplang_ls.taxonomy_path', {}), 'explicit');
    assert.equal(withNativeLspPaths('keep', 'xplang_ls.constructor', actualPaths), 'keep');
    assert.equal(withNativeLspPaths(settings.xpConfig, 'xpConfig', actualPaths), settings.xpConfig);
    assert.equal(settings.xplang_ls.schema_path, 'old');
    assert.equal(settings['xplang_ls.taxonomy_i18n_path'], 'old');
  });
});
