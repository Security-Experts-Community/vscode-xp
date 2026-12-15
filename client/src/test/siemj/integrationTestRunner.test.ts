import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Configuration } from '../../models/configuration';
import { Aggregation } from '../../models/content/aggregation';
import { Correlation } from '../../models/content/correlation';
import { Enrichment } from '../../models/content/enrichment';
import { RuleBaseItem } from '../../models/content/ruleBaseItem';
import { SIEMPathHelper } from '../../models/locator/SIEMPathLocator';
import { SiemjManager } from '../../models/siemj/siemjManager';
import { IntegrationTest } from '../../models/tests/integrationTest';
import {
  CompilationType,
  IntegrationTestRunner,
  IntegrationTestRunnerOptions
} from '../../models/tests/integrationTestRunner';
import { RunIntegrationTestDialog } from '../../views/runIntegrationDialog';

suite('Конфигурация интеграционных тестов', () => {
  let directory: string;
  let root: string;
  let output: string;
  let config: Configuration;
  let dialog: RunIntegrationTestDialog;
  let cancellation: vscode.CancellationTokenSource;
  let aggregation: Aggregation;
  let correlation: Correlation;
  let enrichment: Enrichment;
  let siemj: string;
  let version: string;
  let cacheEnabled: boolean;
  let execute: () => void;
  let capturedPipeline: { graphs: Record<string, string>; schema: string; root: string };
  let exitCode: number;

  setup(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-graphs-'));
    root = path.join(directory, 'packages');
    output = path.join(directory, 'output');
    fs.mkdirSync(root);
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(root, 'table.tl'), 'name: test');
    version = '2';
    cacheEnabled = true;
    exitCode = 0;
    execute = () => {};
    config = Object.create(Configuration.prototype);
    Object.assign(config, {
      pathHelper: SIEMPathHelper.get(),
      getContentRoots: () => [root],
      getRootByPath: () => root,
      getBaseOutputDirectoryPath: () => path.join(directory, 'output'),
      getKbFullPath: () => directory,
      getCurrentSIEMJVersion: () => version,
      getKbtVersion: () => 'test',
      getToolExecutionMode: () => 'local',
      shouldUseDockerToolRunner: () => false,
      getSiemkbTestsPath: () => assert.equal(version, '1'),
      getEvtTestsFullPath: () => assert.equal(version, '2'),
      getSiemSdkDirectoryPath: () => directory,
      getBuildToolsDirectoryFullPath: () => directory,
      getTaxonomyFullPath: () => path.join(directory, 'taxonomy.json'),
      getAppendixFullPath: () => path.join(directory, 'appendix.xp'),
      getTablesContract: () => path.join(directory, 'contract.yaml'),
      getWorkspaceConfiguration: () => ({
        get: (name: string) => (name === 'integrationTests.buildCache' ? cacheEnabled : 60)
      }),
      getSiemjOutputEncoding: () => 'utf-8',
      getDiagnosticCollection: () => ({ set() {} }),
      getMessage: (key: string) => key,
      resetDiagnostics() {},
      getToolRunner: () => ({
        async runSiemj(args: string[]) {
          siemj = fs.readFileSync(args[1], 'utf8');
          output = path.dirname(args[1]);
          assert.equal(/output_folder=(.*)/.exec(siemj)[1], output);
          const pipelineFile = path.join(output, config.getTestPipelineConfigName());
          if (fs.existsSync(pipelineFile)) {
            capturedPipeline = JSON.parse(fs.readFileSync(pipelineFile, 'utf8'));
          }
          execute();
          const message =
            version === '2'
              ? '1 tests found\nAll tests passed successfully'
              : 'Collected 1 tests.\nAll tests OK';
          return { output: exitCode ? 'build failed' : message, exitCode };
        }
      })
    });
    cancellation = new vscode.CancellationTokenSource();
    dialog = new RunIntegrationTestDialog(config, { cancellationToken: cancellation.token });
    const pkg = path.join(root, 'example');
    aggregation = Aggregation.create('Agg', path.join(pkg, 'aggregation_rules'));
    correlation = new Correlation('Corr', path.join(pkg, 'correlation_rules'));
    enrichment = Enrichment.create('Enrich', path.join(pkg, 'enrichment_rules'));
    for (const rule of [aggregation, correlation, enrichment]) {
      const item = IntegrationTest.create(1);
      item.setRawEvents('{}');
      item.setTestCode('expect 1 {}');
      rule.addIntegrationTests([item]);
    }
  });

  teardown(() => {
    cancellation.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function runner() {
    return new IntegrationTestRunner(config, new SiemjManager(config).getConfigBuilder(root));
  }

  async function runOnce(rule: RuleBaseItem) {
    const options = await dialog.getIntegrationTestRunOptionsForSingleRule(rule);
    return runner().runOnce(rule, options);
  }

  function pipeline() {
    return capturedPipeline;
  }

  function buildFiles() {
    if (scenario().includes('make-tables-schema')) {
      fs.writeFileSync(path.join(output, 'schema.json'), '{"Test":{}}');
      fs.writeFileSync(path.join(output, 'correlation_defaults.json'), '{}');
    }
    if (scenario().includes('make-tables-db-create')) {
      const db = path.join(output, 'fpta_db.db');
      fs.mkdirSync(db);
      fs.writeFileSync(path.join(db, 'fpta.db'), 'initial');
    }
    for (const [step, file] of [
      ['make-nfgraph', 'formulas_graph.json'],
      ['make-argraph', 'aggfilters.json'],
      ['make-crgraph', 'corrules_graph.json'],
      ['make-ergraph', 'enrules_graph.json']
    ]) {
      if (scenario().includes(step)) fs.writeFileSync(path.join(output, file), step);
    }
  }

  function scenario() {
    return /^scenario=(.*)$/m.exec(siemj)[1].split(' ');
  }

  test('Агрегация не передаёт коррелятору заглушку и не затирает чужой граф', async () => {
    const graph = config.getCorrelationsGraphFilePath('packages');
    fs.mkdirSync(path.dirname(graph), { recursive: true });
    fs.writeFileSync(graph, 'cached');
    await runOnce(aggregation);
    assert.ok(!scenario().includes('make-crgraph'));
    assert.deepEqual(pipeline().graphs, {
      normalization: path.join(output, config.getNormalizationsGraphFileName()),
      aggregation: path.join(output, config.getAggregationGraphFileName()),
      enrichment: path.join(output, config.getEnrichmentsGraphFileName())
    });
    assert.equal(fs.readFileSync(graph, 'utf8'), 'cached');
    assert.equal(pipeline().schema, path.join(output, 'schema.json'));
    const temp = /^temp=(.+)$/m.exec(siemj.split('[evt-tests-local]')[1])[1];
    assert.equal(path.dirname(temp), output);
  });

  test('Корреляция использует граф и при пересборке, и при попадании в кеш', async () => {
    execute = buildFiles;
    await runOnce(correlation);
    const first = output;
    assert.ok(scenario().includes('make-crgraph'));
    assert.ok(siemj.includes('rules_src=' + correlation.getDirectoryPath()));
    assert.equal(pipeline().graphs.correlation, path.join(output, 'corrules_graph.json'));
    await runOnce(aggregation);
    execute = () =>
      assert.equal(fs.readFileSync(pipeline().graphs.correlation, 'utf8'), 'make-crgraph');
    await runOnce(correlation);
    assert.deepEqual(scenario(), ['evt-tests-local']);
    assert.notEqual(first, output);
    assert.ok(!fs.existsSync(first) && !fs.existsSync(output));
    assert.equal(pipeline().graphs.correlation, path.join(output, 'corrules_graph.json'));
  });

  test('Обогащение собирает граф пакета и передаёт пути контейнера в evt-tests', async () => {
    const containerPath = (file: string) =>
      '/kb/' + path.relative(directory, file).split(path.sep).join('/');
    config.mapPathForExecution = containerPath;
    await runOnce(enrichment);
    assert.ok(scenario().includes('make-crgraph'));
    assert.ok(siemj.includes('rules_src=' + enrichment.getPackagePath(config) + '\n'));
    assert.equal(
      pipeline().graphs.correlation,
      containerPath(path.join(output, 'corrules_graph.json'))
    );
    assert.equal(pipeline().schema, containerPath(path.join(output, 'schema.json')));
    assert.equal(pipeline().root, containerPath(enrichment.getDirectoryPath()));
  });

  test('В смешанной папке агрегация не отменяет сборку для других правил', async () => {
    const options = new IntegrationTestRunnerOptions();
    for (const rule of [enrichment, correlation, aggregation]) {
      options.union(await dialog.getIntegrationTestRunOptionsForSingleRule(rule));
    }
    const batch = runner();
    await batch.compileArtifacts(options);
    assert.ok(scenario().includes('make-crgraph'));
    assert.ok(siemj.includes('rules_src=' + enrichment.getPackagePath(config) + '\n'));
    await batch.run(aggregation);
    assert.ok(!('correlation' in pipeline().graphs));
    await batch.run(correlation);
    assert.equal(pipeline().graphs.correlation, path.join(output, 'corrules_graph.json'));
    await batch.run(enrichment);
    assert.equal(pipeline().graphs.correlation, path.join(output, 'corrules_graph.json'));
  });

  test('Порядок правил не меняет набор пакетов и внешних зависимостей', async () => {
    const agg = await dialog.getIntegrationTestRunOptionsForSingleRule(aggregation);
    const corr = await dialog.getIntegrationTestRunOptionsForSingleRule(correlation);
    const enrich = await dialog.getIntegrationTestRunOptionsForSingleRule(enrichment);
    const another = new IntegrationTestRunnerOptions();
    another.correlationCompilation = CompilationType.CurrentPackage;
    another.currPackagePath = path.join(root, 'example2');
    const external = path.join(root, 'other', 'correlation_rules', 'External');
    corr.dependentCorrelations.push(external);
    const rules = [agg, corr, enrich, another];
    for (const order of [rules, [...rules].reverse()]) {
      const batch = new IntegrationTestRunnerOptions();
      order.forEach((options) => batch.union(options));
      assert.deepEqual(
        new Set(batch.getCorrelationSources(root)),
        new Set([enrichment.getPackagePath(config), another.currPackagePath, external])
      );
    }
  });

  test('Проверка папки останавливается, если SIEMJ не собрал графы', async () => {
    exitCode = 1;
    const options = await dialog.getIntegrationTestRunOptionsForSingleRule(correlation);
    await assert.rejects(runner().compileArtifacts(options), /Error.CommonBuilding/);
  });

  test('Нельзя использовать каталог графов или его родителя как temp', () => {
    const dir = aggregation.getDirectoryPath();
    const separate = config.getRandTmpSubDirectoryPath();
    for (const choose of [
      (dir: string) => dir,
      path.dirname,
      () => separate,
      () => config.getRuntimeDirectories().cache
    ]) {
      const builder = new SiemjManager(config).getConfigBuilder(root);
      const tmpFilesPath = choose(builder.outputFolder);
      builder.addTestsRun(dir, { tmpFilesPath, includeCorrelation: false });
      const temp = /^temp=(.+)$/m.exec(builder.build().split('[evt-tests-local]')[1])[1];
      if (tmpFilesPath === separate) {
        assert.equal(temp, separate);
      } else {
        assert.equal(path.dirname(temp), builder.outputFolder);
      }
    }
  });

  test('SIEMJ 1 передаёт corrules только при использовании графа', async () => {
    version = '1';
    await runOnce(aggregation);
    assert.ok(scenario().includes('rules-tests'));
    assert.ok(!scenario().includes('make-crgraph'));
    assert.doesNotMatch(siemj, /^corrules=/m);
    await runOnce(correlation);
    assert.ok(scenario().includes('make-crgraph'));
    assert.ok(
      siemj.includes(
        'corrules=' + path.join('${output_folder}', config.getCorrelationsGraphFileName())
      )
    );
  });

  for (const enabled of [true, false]) {
    test(`Схема ТС доступна при сбое до mktables, кеш ${enabled ? 'включён' : 'выключен'}`, async () => {
      cacheEnabled = enabled;
      const schema = config.getLspSchemaPath();
      fs.mkdirSync(path.dirname(schema), { recursive: true });
      fs.writeFileSync(schema, '{"previous":{}}');
      execute = () => {
        assert.equal(fs.readFileSync(schema, 'utf8'), '{"previous":{}}');
        assert.ok(!fs.existsSync(path.join(output, 'correlation_defaults.json')));
        throw new Error('make-nfgraph failed');
      };
      await assert.rejects(runOnce(aggregation), /make-nfgraph failed/);
      assert.equal(fs.readFileSync(schema, 'utf8'), '{"previous":{}}');
      assert.ok(!fs.existsSync(output));

      execute = buildFiles;
      await runOnce(aggregation);
      assert.ok(scenario().includes('make-tables-schema'));
      await runOnce(aggregation);
      assert.equal(scenario().includes('make-tables-schema'), !enabled);
      assert.equal(fs.readFileSync(schema, 'utf8'), '{"Test":{}}');
      assert.equal(fs.existsSync(config.getRuntimeDirectories().cache), enabled);
    });
  }

  test('После перезапуска не меняются ни рабочая схема, ни содержимое кеша FPTA', async () => {
    execute = buildFiles;
    await runOnce(correlation);
    const schema = config.getLspSchemaPath();
    const mtime = fs.statSync(schema).mtimeMs;
    await config.getRuntimeDirectories().clean('runs', true);
    config = Object.create(config);
    execute = () => {
      const db = path.join(output, 'fpta_db.db', 'fpta.db');
      assert.equal(fs.readFileSync(db, 'utf8'), 'initial');
      fs.writeFileSync(db, 'changed by test');
    };
    await runOnce(correlation);
    await runOnce(correlation);
    assert.deepEqual(scenario(), ['evt-tests-local']);
    assert.equal(fs.statSync(schema).mtimeMs, mtime);
    assert.equal(fs.readFileSync(schema, 'utf8'), '{"Test":{}}');
  });

  test('Неудачная сборка новой схемы не подменяет предыдущую и не попадает в кеш', async () => {
    execute = buildFiles;
    await runOnce(aggregation);
    const schema = config.getLspSchemaPath();
    fs.writeFileSync(path.join(root, 'more.tl'), 'name: More');
    exitCode = 1;
    execute = () => {
      buildFiles();
      fs.writeFileSync(path.join(output, 'schema.json'), '{"bad":{}}');
    };
    await runOnce(aggregation);
    assert.equal(fs.readFileSync(schema, 'utf8'), '{"Test":{}}');
    exitCode = 0;
    execute = buildFiles;
    await runOnce(aggregation);
    assert.ok(scenario().includes('make-tables-schema'));
    assert.ok(!scenario().includes('make-nfgraph'));
  });

  test('Изменение формулы и смена версии KBT инвалидируют соответствующие файлы', async () => {
    execute = buildFiles;
    await runOnce(aggregation);
    fs.writeFileSync(path.join(root, 'new.xp'), 'new');
    await runOnce(aggregation);
    assert.deepEqual(scenario(), ['make-nfgraph', 'evt-tests-local']);
    config.getKbtVersion = () => 'another';
    await runOnce(aggregation);
    assert.ok(scenario().includes('make-nfgraph'));
    assert.ok(scenario().includes('make-tables-schema'));
    assert.ok(scenario().includes('make-ergraph'));
  });

  test('Очистка кеша не удаляет схему и вызывает пересборку', async () => {
    execute = buildFiles;
    await runOnce(correlation);
    await config.getRuntimeDirectories().clean('cache');
    assert.equal(fs.readFileSync(config.getLspSchemaPath(), 'utf8'), '{"Test":{}}');
    await runOnce(correlation);
    assert.ok(scenario().includes('make-crgraph'));
  });

  test('Схема восстанавливается из кеша, если постоянный файл пропал', async () => {
    execute = buildFiles;
    await runOnce(correlation);
    const schema = config.getLspSchemaPath();
    fs.unlinkSync(schema);
    const batch = runner();
    const options = await dialog.getIntegrationTestRunOptionsForSingleRule(correlation);
    execute = () => assert.fail('Повторная сборка не нужна');
    await batch.compileArtifacts(options);
    assert.equal(fs.readFileSync(schema, 'utf8'), '{"Test":{}}');
    await batch.dispose();
  });

  test('Модульные тесты получают независимые копии одной схемы с дефолтами', async () => {
    execute = buildFiles;
    await runOnce(correlation);
    execute = () => assert.fail('Повторная сборка не нужна');
    const manager = new SiemjManager(config);
    const folders = await Promise.all(
      [1, 2].map(() =>
        manager.withTablesSchema(correlation, async (folder) => {
          assert.equal(fs.readFileSync(path.join(folder, 'schema.json'), 'utf8'), '{"Test":{}}');
          assert.equal(
            fs.readFileSync(path.join(folder, 'correlation_defaults.json'), 'utf8'),
            '{}'
          );
          fs.writeFileSync(path.join(folder, 'schema.json'), 'changed');
          return folder;
        })
      )
    );
    assert.notEqual(folders[0], folders[1]);
    assert.ok(folders.every((folder) => !fs.existsSync(folder)));
    assert.equal(fs.readFileSync(config.getLspSchemaPath(), 'utf8'), '{"Test":{}}');
  });

  test('Повреждение файла вызывает пересборку только его графа', async () => {
    execute = buildFiles;
    await runOnce(aggregation);
    const cache = path.join(
      config.getRuntimeDirectories().cache,
      'packages',
      'graphs',
      'aggregations'
    );
    const graph = path.join(cache, fs.readdirSync(cache)[0], config.getAggregationGraphFileName());
    fs.writeFileSync(graph, 'damaged');
    await runOnce(aggregation);
    assert.deepEqual(scenario(), ['make-argraph', 'evt-tests-local']);
    await runOnce(aggregation);
    assert.deepEqual(scenario(), ['evt-tests-local']);
  });

  test('Смена компилятора в Docker по прежнему пути исключает попадание в кеш', async () => {
    let compilerVersion = '1';
    const tools = config.getToolRunner();
    config.shouldUseDockerToolRunner = () => true;
    config.getRccCli = () => '/kbt/rcc';
    config.getSiemjPath = () => '/kbt/siemj';
    config.getMkTablesPath = () => '/kbt/mktables';
    config.getToolRunner = () =>
      Object.assign(tools, {
        async runTool(command: string, args: string[]) {
          assert.equal(command, 'stat');
          const output = args
            .slice(3)
            .map((file) => file + (file === '/kbt/rcc' ? compilerVersion : ''))
            .join('\n');
          return { output, exitCode: 0 };
        }
      });
    execute = buildFiles;
    await runOnce(aggregation);
    await runOnce(aggregation);
    assert.deepEqual(scenario(), ['evt-tests-local']);
    compilerVersion = '2';
    await runOnce(aggregation);
    assert.ok(scenario().includes('make-nfgraph'));
  });

  test('Отмена после mktables сохраняет схему и не публикует кеш', async () => {
    const schema = config.getLspSchemaPath();
    fs.mkdirSync(path.dirname(schema), { recursive: true });
    fs.writeFileSync(schema, '{"previous":{}}');
    execute = () => {
      buildFiles();
      cancellation.cancel();
    };
    const options = await dialog.getIntegrationTestRunOptionsForSingleRule(aggregation);
    options.cancellationToken = cancellation.token;
    await assert.rejects(runner().runOnce(aggregation, options), /OperationWasAbortedByUser/);
    assert.equal(fs.readFileSync(schema, 'utf8'), '{"previous":{}}');
    assert.ok(!fs.existsSync(config.getRuntimeDirectories().cache));
    assert.ok(!fs.existsSync(output));
  });

  test('Явная сборка оставляет граф даже при отключенном кеше', async () => {
    cacheEnabled = false;
    execute = buildFiles;
    const manager = new SiemjManager(config);
    const builder = manager.getConfigBuilder(root);
    const cache = await manager.prepareNormalization(builder, true);
    await manager.executeSiemjConfig(builder, cache);
    await manager.saveBuildOutputs(builder, true);
    await builder.dispose();
    assert.equal(
      fs.readFileSync(config.getNormalizationsGraphFilePath('packages'), 'utf8'),
      'make-nfgraph'
    );
    assert.ok(!fs.existsSync(builder.outputFolder));
    assert.ok(!fs.existsSync(config.getRuntimeDirectories().cache));
  });
});
