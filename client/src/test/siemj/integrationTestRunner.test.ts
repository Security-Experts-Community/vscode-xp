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
  let exitCode: number;

  setup(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-graphs-'));
    root = path.join(directory, 'packages');
    output = path.join(directory, 'output', 'packages');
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
      getBaseOutputDirectoryPath: () => path.dirname(output),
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
          execute();
          const output =
            version === '2'
              ? '1 tests found\nAll tests passed successfully'
              : 'Collected 1 tests.\nAll tests OK';
          return { output: exitCode ? 'build failed' : output, exitCode };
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
    return JSON.parse(
      fs.readFileSync(path.join(output, config.getTestPipelineConfigName()), 'utf8')
    );
  }

  function scenario() {
    return /^scenario=(.*)$/m.exec(siemj)[1].split(' ');
  }

  test('Агрегация не передаёт коррелятору заглушку и не затирает чужой граф', async () => {
    const graph = config.getCorrelationsGraphFilePath('packages');
    fs.writeFileSync(graph, 'cached');
    await runOnce(aggregation);
    assert.ok(!scenario().includes('make-crgraph'));
    assert.deepEqual(pipeline().graphs, {
      normalization: config.getNormalizationsGraphFilePath('packages'),
      aggregation: config.getAggregationsGraphFilePath('packages'),
      enrichment: config.getEnrichmentsGraphFilePath('packages')
    });
    assert.equal(fs.readFileSync(graph, 'utf8'), 'cached');
    assert.equal(pipeline().schema, config.getSchemaFullPath('packages'));
    const temp = /^temp=(.+)$/m.exec(siemj.split('[evt-tests-local]')[1])[1];
    assert.equal(path.dirname(temp), output);
  });

  test('Корреляция использует граф и при пересборке, и при попадании в кеш', async () => {
    const graph = config.getCorrelationsGraphFilePath('packages');
    execute = () => fs.writeFileSync(graph, 'compiled');
    await runOnce(correlation);
    assert.ok(scenario().includes('make-crgraph'));
    assert.ok(siemj.includes('rules_src=' + correlation.getDirectoryPath()));
    assert.equal(pipeline().graphs.correlation, graph);
    execute = () => {};
    await runOnce(aggregation);
    await runOnce(correlation);
    assert.ok(!scenario().includes('make-crgraph'));
    assert.equal(pipeline().graphs.correlation, graph);
    assert.equal(fs.readFileSync(graph, 'utf8'), 'compiled');
  });

  test('Обогащение собирает граф пакета и передаёт пути контейнера в evt-tests', async () => {
    const containerPath = (file: string) =>
      '/kb/' + path.relative(directory, file).split(path.sep).join('/');
    config.mapPathForExecution = containerPath;
    await runOnce(enrichment);
    assert.ok(scenario().includes('make-crgraph'));
    assert.ok(siemj.includes('rules_src=' + enrichment.getPackagePath(config) + '\n'));
    assert.equal(pipeline().graphs.correlation, '/kb/output/packages/corrules_graph.json');
    assert.equal(pipeline().schema, '/kb/output/packages/schema.json');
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
    assert.equal(pipeline().graphs.correlation, config.getCorrelationsGraphFilePath('packages'));
    await batch.run(enrichment);
    assert.equal(pipeline().graphs.correlation, config.getCorrelationsGraphFilePath('packages'));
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
    const separate = path.join(directory, 'results');
    for (const tmpFilesPath of [output, path.dirname(output), separate]) {
      const builder = new SiemjManager(config).getConfigBuilder(root);
      builder.addTestsRun(dir, { tmpFilesPath, includeCorrelation: false });
      const temp = /^temp=(.+)$/m.exec(builder.build().split('[evt-tests-local]')[1])[1];
      if (tmpFilesPath === separate) {
        assert.equal(temp, separate);
      } else {
        assert.equal(path.dirname(temp), output);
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
      const schema = config.getSchemaFullPath('packages');
      const defaults = config.getCorrelationDefaultsFilePath('packages');
      fs.writeFileSync(schema, 'previous');
      fs.writeFileSync(defaults, 'old');
      execute = () => {
        assert.equal(fs.readFileSync(schema, 'utf8'), 'previous');
        assert.ok(!fs.existsSync(defaults));
        throw new Error('make-nfgraph failed');
      };
      await assert.rejects(runOnce(aggregation), /make-nfgraph failed/);
      assert.equal(fs.readFileSync(schema, 'utf8'), 'previous');

      execute = () => {
        assert.ok(scenario().includes('make-tables-schema'));
        fs.writeFileSync(schema, 'updated');
        fs.writeFileSync(defaults, 'new');
      };
      await runOnce(aggregation);
      execute = () => {};
      await runOnce(aggregation);
      assert.equal(scenario().includes('make-tables-schema'), !enabled);
      assert.equal(fs.readFileSync(schema, 'utf8'), 'updated');
    });
  }
});
