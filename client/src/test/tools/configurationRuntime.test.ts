import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Configuration } from '../../models/configuration';
import {
  createOutputRuntime, ownedRuntime, sdkExecutionRuntime
} from '../../models/runtime/configurationRuntime';

suite('Каталоги SDK в рабочей области', () => {
  let directory: string;
  let kb: string;
  let packages: string;
  let output: string;
  let docker: boolean;
  let config: Configuration;

  setup(() => {
    directory = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xp-runtime-')), 'workspace');
    kb = path.join(directory, 'knowledgebase');
    packages = path.join(kb, 'packages');
    fs.mkdirSync(packages, { recursive: true });
    output = path.join(kb, 'tmp', 'xp-output');
    docker = true;
    config = {
      getWorkspaceKbRoot: () => kb,
      getKbFullPath: () => kb,
      getContentRoots: () => [packages],
      getOutputRootDirectoryPath: () => output,
      getBaseOutputDirectoryPath: () => output,
      getContext: () => ({ globalStorageUri: { fsPath: path.join(path.dirname(directory), 'storage') } }),
      shouldUseDockerToolRunner: () => docker
    } as unknown as Configuration;
  });

  teardown(() => fs.rmSync(path.dirname(directory), { recursive: true, force: true }));

  test('Docker сохраняет результаты, конфигурацию и кэш в tmp/xp-output', async () => {
    const lease = await createOutputRuntime(config, 'integration-results', { prefix: 'it-' });
    assert.equal(path.dirname(lease.directory), path.join(output, 'runtime', 'integration-results'));
    assert.ok(lease.isOwned());
    const userFile = path.join(output, 'user.txt');
    fs.writeFileSync(userFile, 'keep');
    await lease.release(true);
    assert.ok(!fs.existsSync(lease.directory));
    assert.equal(fs.readFileSync(userFile, 'utf8'), 'keep');

    const requested = path.join(packages, 'siemj.conf');
    const run = await sdkExecutionRuntime(config, packages, requested);
    assert.equal(path.dirname(path.dirname(run.configPath)), path.join(output, 'runtime', 'sdk-config'));
    assert.equal(path.dirname(run.cwd), path.join(output, 'sdk-work'));
    await run.release();
    const next = await sdkExecutionRuntime(config, packages, requested);
    assert.equal(next.cwd, run.cwd);
    await next.release();
  });

  test('Выход рядом с KB доступен в локальном режиме и через Docker', async () => {
    output = path.join(directory, 'xp-output');
    for (docker of [false, true]) {
      const lease = await createOutputRuntime(config, 'integration-results');
      assert.equal(path.dirname(lease.directory), path.join(output, 'runtime', 'integration-results'));
      await lease.release(true);
    }
  });

  test('Docker использует настроенную папку внутри KB независимо от её имени', async () => {
    for (output of [path.join(kb, 'build', 'custom-results'), path.join(kb, 'output')]) {
      const lease = await createOutputRuntime(config, 'integration-results');
      assert.equal(path.dirname(lease.directory), path.join(output, 'runtime', 'integration-results'));
      await lease.release(true);
    }
    docker = false;
    await assert.rejects(createOutputRuntime(config, 'integration-results'));
  });

  test('Настройки не разрешают запись в исходники, индекс и посторонние каталоги', async () => {
    const registry = ownedRuntime(config);
    assert.ok(!registry.canUse(path.join(registry.root, 'index', 'runtime')));
    assert.ok(!registry.canUse(path.join(output, 'user')));
    await assert.rejects(createOutputRuntime(config, 'sdk-config', { baseDirectory: path.join(directory, 'other') }));
    const sources = ['packages/demo', 'common', 'common/rules_filters/cache', 'rules/demo', 'contracts',
      'resources', 'tests', '.git/objects', '.vscode', 'tmp'];
    for (const forbidden of [kb, packages, directory, ...sources.map(source => path.join(kb, source))]) {
      output = forbidden;
      await assert.rejects(createOutputRuntime(config, 'integration-results'));
    }
    assert.deepEqual(fs.readdirSync(packages), []);
  });

  test('Смена выхода отзывает доступ старой аренды и не удаляет её файлы', async () => {
    const lease = await createOutputRuntime(config, 'integration-results');
    const oldOutput = output;
    output = path.join(directory, 'new-output');
    assert.ok(!lease.isOwned());
    await lease.release(true);
    assert.ok(fs.existsSync(lease.directory));
    await assert.rejects(createOutputRuntime(config, 'sdk-config', { baseDirectory: oldOutput }));
  });

  test('Копия маркеров не даёт права очистить подменённую папку', async () => {
    const lease = await createOutputRuntime(config, 'integration-results');
    const original = lease.directory + '-original';
    fs.renameSync(lease.directory, original);
    fs.mkdirSync(lease.directory);
    for (const name of fs.readdirSync(original)) {
      fs.copyFileSync(path.join(original, name), path.join(lease.directory, name));
    }
    assert.ok(!lease.isOwned());
    await lease.release(true);
    assert.ok(fs.existsSync(lease.directory));
  });

  test('Диагностический снимок не получает права активной KB', async () => {
    const snapshot = Object.create(config) as Configuration;
    snapshot.getKbFullPath = () => path.join(directory, 'snapshot');
    snapshot.getContentRoots = () => [path.join(snapshot.getKbFullPath(), 'packages')];
    output = path.join(snapshot.getKbFullPath(), 'tmp', 'xp-output');
    await assert.rejects(createOutputRuntime(snapshot, 'sdk-config'));
  });

  test('Ссылка внутри выхода не позволяет записать файлы в packages', async () => {
    fs.mkdirSync(output, { recursive: true });
    fs.symlinkSync(packages, path.join(output, 'runtime'), 'junction');
    fs.symlinkSync(packages, path.join(output, 'xp-runtime'), 'junction');
    await assert.rejects(createOutputRuntime(config, 'integration-results'));
    assert.deepEqual(fs.readdirSync(packages), []);
  });
});
