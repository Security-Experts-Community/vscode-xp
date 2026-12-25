import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Configuration } from '../../models/configuration';
import { RuntimeDirectories } from '../../tools/runtimeDirectories';

suite('Каталоги запусков XP', () => {
  let directory: string;
  let workspace: string;
  let output: string;
  let paths: RuntimeDirectories;
  let config: Configuration;
  let setting: string;
  const ended = '2147483646-0123456789abcdef';

  setup(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-runtime-'));
    workspace = path.join(directory, 'kb');
    output = path.join(directory, 'output');
    paths = new RuntimeDirectories(output, workspace);
    setting = undefined;
    config = Object.create(Configuration.prototype);
    Object.assign(config, {
      getKbFullPath: () => workspace,
      getContentRoots: () => [path.join(workspace, 'packages')],
      getBaseOutputDirectoryPath: () => output,
      getKBTLSPConfiguration: () => ({
        get: () => setting,
        inspect: () => ({ workspaceValue: setting }),
        update: () => assert.fail('Preparing a managed schema must not write VS Code settings.')
      })
    });
  });

  teardown(() => fs.rmSync(directory, { recursive: true, force: true }));

  function write(file: string, text = 'data') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }

  test('Один каталог вывода не смешивает две базы знаний с папками packages', async () => {
    const another = new RuntimeDirectories(output, path.join(directory, 'other'));
    assert.notEqual(paths.lsp, another.lsp);
    assert.notEqual(paths.cache, another.cache);
    assert.notEqual(paths.newRun(), paths.newRun());
    assert.equal(new RuntimeDirectories(output, workspace).lsp, paths.lsp);
    write(path.join(another.cache, 'file'));
    write(path.join(paths.cache, 'file'));
    assert.equal(await paths.clean('cache'), 1);
    assert.ok(fs.existsSync(path.join(another.cache, 'file')));
    assert.equal(await paths.clean('cache'), 0);
  });

  test('При старте удаляются только каталоги завершённых сеансов XP', async () => {
    const runs = path.dirname(paths.runs);
    const stale = path.join(runs, ended);
    const keep = [
      path.join(output, 'custom.txt'),
      path.join(output, 'packages', 'schema.json'),
      path.join(paths.lsp, 'schema.json'),
      path.join(paths.cache, 'manifest.json'),
      path.join(runs, 'personal', 'file'),
      path.join(paths.runs, 'active')
    ];
    keep.forEach((file) => write(file));
    write(path.join(stale, 'siemj.conf'));
    assert.equal(await paths.clean('runs', true), 1);
    assert.ok(!fs.existsSync(stale));
    keep.forEach((file) => assert.ok(fs.existsSync(file), file));
  });

  test('Очистка не переходит по ссылкам в чужой каталог', async () => {
    const external = path.join(directory, 'external');
    const file = path.join(external, ended, 'file');
    write(file);
    fs.mkdirSync(paths.root, { recursive: true });
    for (const kind of ['runs', 'cache', 'results'] as const) {
      fs.symlinkSync(external, path.join(paths.root, kind), 'junction');
      assert.equal(await paths.clean(kind), 0);
    }
    assert.ok(fs.existsSync(file));
  });

  test('SDK не создаёт рабочие папки и отчёты через ссылку под каталогом вывода', () => {
    fs.mkdirSync(workspace);
    fs.mkdirSync(output);
    fs.symlinkSync(workspace, paths.root, 'junction');
    assert.throws(() => paths.newRun());
    assert.throws(() => paths.newResult('integration'));
    assert.deepEqual(fs.readdirSync(workspace), []);
  });

  test('Старые результаты очищаются через неделю, открытый сеанс и свежие файлы сохраняются', async () => {
    const live = paths.newResult('correlation');
    const old = path.join(path.dirname(live), ended);
    const recent = path.join(path.dirname(paths.newResult('normalization')), ended);
    for (const dir of [live, old, recent]) write(path.join(dir, 'events'));
    for (const dir of [live, old]) fs.utimesSync(dir, new Date(0), new Date(0));
    assert.equal(await paths.clean('results', true), 1);
    assert.ok(!fs.existsSync(old));
    assert.ok(fs.existsSync(recent));
    assert.equal(await paths.clean('results'), 1);
    assert.ok(fs.existsSync(live));
  });

  test('Старая схема переносится один раз, внешняя схема остаётся по заданному пути', async () => {
    const legacy = path.join(output, 'packages', 'schema.json');
    setting = legacy;
    write(legacy, '{"old":{}}');
    const schema = await config.ensureLspSchemaPath();
    assert.equal(schema, path.join(paths.lsp, 'schema.json'));
    assert.equal(setting, legacy);
    assert.equal(config.getActiveLspSchemaPath(), schema);
    assert.equal(fs.readFileSync(schema, 'utf8'), '{"old":{}}');
    const file = path.join(paths.newRun(), 'schema.json');
    write(file, '{"new":{}}');
    await config.publishLspSchema(file);
    assert.equal(await config.ensureLspSchemaPath(), schema);
    assert.equal(fs.readFileSync(schema, 'utf8'), '{"new":{}}');
    assert.equal(fs.readFileSync(legacy, 'utf8'), '{"old":{}}');
    const external = path.join(directory, 'custom.json');
    setting = external;
    write(external, '{"external":{}}');
    assert.equal(await config.ensureLspSchemaPath(), external);
    assert.equal(config.getActiveLspSchemaPath(), external);
    await config.publishLspSchema(file);
    assert.equal(setting, external);
    assert.equal(fs.readFileSync(external, 'utf8'), '{"external":{}}');
  });

  test('При переносе схемы EDR приоритет имеет выбранный корень', async () => {
    output = path.join(workspace, 'tmp', 'xp-output');
    config.getContentRoots = () => [
      path.join(workspace, 'rules', 'windows'),
      path.join(workspace, 'rules', 'linux')
    ];
    write(path.join(output, 'windows', 'schema.json'), '{}');
    setting = path.join(output, 'linux', 'schema.json');
    write(setting, '{"Linux":{}}');
    const schema = await config.ensureLspSchemaPath();
    assert.equal(fs.readFileSync(schema, 'utf8'), '{"Linux":{}}');
  });

  test('Неполная схема или заглушка не заменяет последнюю рабочую версию', async () => {
    const schema = await config.ensureLspSchemaPath();
    assert.equal(fs.readFileSync(schema, 'utf8'), '{}');
    const file = path.join(paths.newRun(), 'schema.json');
    write(file, '{"valid":{}}');
    await config.publishLspSchema(file);
    for (const text of ['{}', '', '{"broken":', 'null', '[]']) {
      write(file, text);
      await config.publishLspSchema(file);
      assert.equal(fs.readFileSync(schema, 'utf8'), '{"valid":{}}');
    }
    assert.deepEqual(fs.readdirSync(paths.lsp), ['schema.json']);
  });
});
