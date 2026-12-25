import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Configuration } from '../../models/configuration';
import { createDiagnosticConfiguration, diagnosticOutputDirectory, testResultsRuntime } from '../../models/diagnostics/diagnosticsConfiguration';
import { createOutputRuntime, sdkExecutionRuntime } from '../../models/runtime/configurationRuntime';
import { checkedOutputChild } from '../../helpers/outputLocation';
import type { ToolRunOptions } from '../../tools/toolRunner';

suite('Run rule tests с каталогом Docker в активной базе', () => {
  let directory: string;
  let kb: string;
  let output: string;
  let config: Configuration;
  let options: ToolRunOptions;

  setup(() => {
    directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xp-rule-run-'));
    kb = path.join(directory, 'kb');
    fs.mkdirSync(path.join(kb, 'packages'), {recursive: true});
    output = path.join(kb, 'tmp', 'xp-output');
    config = Object.assign(Object.create(Configuration.prototype), {
      getWorkspaceKbRoot: () => kb,
      getKbFullPath: () => kb,
      getContentRoots: () => [path.join(kb, 'packages')],
      getBaseOutputDirectoryPath: () => output,
      getContext: () => ({ globalStorageUri: { fsPath: path.join(directory, 'storage') } }),
      shouldUseDockerToolRunner: () => true,
      getMessage: (key: string) => key,
      getToolRunner: () => ({
        runTool: async (_command: string, _args: string[], provided: ToolRunOptions) => { options = provided; }
      })
    });
  });

  teardown(() => fs.rmSync(directory, { recursive: true, force: true }));

  test('Пути к базам, отличающиеся регистром, совпадают только в Windows', () => {
    output = path.join(directory, 'shared-output');
    const first = testResultsRuntime(config, kb, true).output;
    const second = testResultsRuntime(config, path.join(directory, 'KB'), true).output;
    assert.equal(first === second, process.platform === 'win32');
  });

  test('Диагностика не создаёт каталоги под ссылкой за пределами базы', () => {
    const target = path.join(directory, 'target');
    const link = path.join(directory, 'link');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, 'junction');
    assert.throws(() => createDiagnosticConfiguration(config, kb, path.join(link, 'runs')));
    assert.deepEqual(fs.readdirSync(target), []);
  });

  test('Запуск и повтор используют один каталог, кэш и настройки Docker', async () => {
    for (output of [output, path.join(kb, 'build', 'custom-results')]) {
      const runtime = testResultsRuntime(config, kb, true);
      assert.equal(path.dirname(path.dirname(runtime.output)), path.join(output, 'test-results'));
      const scoped = runtime.create();
      const lease = await createOutputRuntime(scoped, 'sdk-config', {prefix: 'replay-'});
      assert.equal(path.dirname(lease.directory), path.join(runtime.output, 'runtime', 'sdk-config'));
      await scoped.getToolRunner().runTool('stat', [], {env: {TEMP: kb}});
      assert.equal(options.cwd, runtime.output);
      assert.equal(options.env.TEMP, runtime.output);
      const run = await sdkExecutionRuntime(scoped, path.join(kb, 'packages'), path.join(kb, 'siemj.conf'));
      assert.equal(path.dirname(run.cwd), path.join(runtime.output, 'sdk-work'));
      await run.release();
      await lease.release(true);
      const repeat = testResultsRuntime(config, kb, true).create();
      assert.equal(repeat.getBuildArtifactsCacheDirectoryPath(), scoped.getBuildArtifactsCacheDirectoryPath());
      assert.equal(config.getBaseOutputDirectoryPath(), output);
    }
  });

  test('Снимки, диагностика и другая база не получают доступ к выводу активной базы', () => {
    assert.throws(() => diagnosticOutputDirectory(config, kb, 'diagnostics'), /Error\.DockerDiagnosticsOutput/);
    assert.throws(() => createDiagnosticConfiguration(config, kb, output));
    assert.throws(() => testResultsRuntime(config, kb));
    assert.throws(() => testResultsRuntime(config, path.join(directory, 'another'), true));
    assert.ok(!fs.existsSync(output));
  });

  test('Смена настроек до начала запуска и закрытие базы отзывают доступ', () => {
    const queued = testResultsRuntime(config, kb, true);
    output = path.join(kb, 'different-output');
    assert.throws(() => queued.create());
    assert.ok(!fs.existsSync(queued.output));
    const scoped = testResultsRuntime(config, kb, true).create();
    config.getWorkspaceKbRoot = () => undefined;
    assert.throws(() => scoped.getBaseOutputDirectoryPath());
    assert.throws(() => testResultsRuntime(config, kb, true));
  });

  test('Ссылки на исходники в каталоге запуска и в кэше блокируются до записи', () => {
    const packages = path.join(kb, 'packages');
    fs.mkdirSync(output, {recursive: true});
    fs.symlinkSync(packages, path.join(output, 'test-results'), 'junction');
    assert.throws(() => testResultsRuntime(config, kb, true).create());
    output = path.join(kb, 'other');
    const cache = testResultsRuntime(config, kb, true).create().getBuildArtifactsCacheDirectoryPath();
    fs.mkdirSync(cache);
    fs.symlinkSync(packages, path.join(cache, 'packages'), 'junction');
    assert.throws(() => checkedOutputChild(cache, path.join(cache, 'packages', 'graphs', 'correlations'), config));
    assert.deepEqual(fs.readdirSync(packages), []);
  });
});
