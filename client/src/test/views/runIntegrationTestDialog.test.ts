import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { Configuration } from '../../models/configuration';
import { Correlation } from '../../models/content/correlation';
import { contentRootFor } from '../../models/locator/contentRoot';
import { CompilationType } from '../../models/tests/integrationTestRunner';
import { RunIntegrationTestDialog } from '../../views/runIntegrationDialog';

suite('RunIntegrationTestDialog', () => {
  let kb: string;
  let packages: string;
  let config: Configuration;
  let wildcard: Correlation;
  let exact: Correlation;
  let independent: Correlation;
  let producer: Correlation;

  async function writeCorrelation(packageName: string, name: string, filter: string) {
    const directory = path.join(packages, packageName, 'correlation_rules', name);
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.writeFile(
      path.join(directory, 'rule.co'),
      [
        'event Input:',
        'key:',
        '    event_src.host',
        'filter {',
        '    ' + filter,
        '}',
        '',
        'rule ' + name + ': Input {',
        '    emit {}',
        '}',
        ''
      ].join('\n'),
      'utf8'
    );
    return Correlation.parseFromDirectory(directory);
  }

  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension('SecurityExpertsCommunity.xp');
    assert.ok(extension);
    await extension.activate();

    kb = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-integration-scope-'));
    packages = path.join(kb, 'packages');
    await fs.promises.mkdir(path.join(kb, 'common', 'rules_filters'), { recursive: true });
    const rootOverrides: Pick<Configuration, 'getContentRoots' | 'getRootByPath'> = {
      getContentRoots: () => [packages],
      getRootByPath: (directory) => contentRootFor(directory, [packages])
    };
    config = Object.assign(Object.create(Configuration.get()) as Configuration, rootOverrides);

    wildcard = await writeCorrelation('Consumer', 'Wildcard', 'match(correlation_name, "*_Brute")');
    exact = await writeCorrelation('Consumer', 'Exact', 'correlation_name == "Example_Brute"');
    independent = await writeCorrelation('Consumer', 'Independent', 'event_src.vendor == "demo"');
    producer = await writeCorrelation('Producer', 'Example_Brute', 'event_src.vendor == "demo"');
  });

  suiteTeardown(async () => {
    if (kb) {
      await fs.promises.rm(kb, { recursive: true, force: true });
    }
  });

  test('Компилирует все пакеты для wildcard по correlation_name', async () => {
    const options = await new RunIntegrationTestDialog(config)
      .getIntegrationTestRunOptionsForSingleRule(wildcard);

    assert.strictEqual(options.correlationCompilation, CompilationType.AllPackages);
    assert.strictEqual(options.currPackagePath, path.join(packages, 'Consumer'));
    assert.deepStrictEqual(options.dependentCorrelations, [wildcard.getDirectoryPath()]);
    assert.deepStrictEqual(options.getCorrelationSources(packages, wildcard), [packages]);
    assert.strictEqual(options.sourceSelection, undefined);
    assert.strictEqual(options.dependencyFallbackReasons.length, 1);
    assert.ok(options.dependencyFallbackReasons[0].includes(wildcard.getRuleFilePath()));
    assert.match(options.dependencyFallbackReasons[0], /correlation_name/);
  });

  test('Добавляет только явно указанную зависимость из другого пакета', async () => {
    const options = await new RunIntegrationTestDialog(config)
      .getIntegrationTestRunOptionsForSingleRule(exact);
    const expected = [exact.getDirectoryPath(), producer.getDirectoryPath()];
    const sources = options.getCorrelationSources(packages, exact);

    assert.strictEqual(options.correlationCompilation, CompilationType.Auto);
    assert.deepStrictEqual(options.dependentCorrelations, expected);
    assert.ok(sources);
    assert.deepStrictEqual(sources.sort(), expected.sort());
    assert.deepStrictEqual(options.dependencyFallbackReasons, []);
    assert.ok(options.sourceSelection);
    const refreshed = await options.sourceSelection.resolve();
    assert.ok(refreshed);
    assert.deepStrictEqual(refreshed.sort(), expected);
  });

  test('Компилирует только выбранную корреляцию без зависимостей', async () => {
    const options = await new RunIntegrationTestDialog(config)
      .getIntegrationTestRunOptionsForSingleRule(independent);
    const expected = [independent.getDirectoryPath()];

    assert.strictEqual(options.correlationCompilation, CompilationType.Auto);
    assert.deepStrictEqual(options.dependentCorrelations, expected);
    assert.deepStrictEqual(options.getCorrelationSources(packages, independent), expected);
    assert.deepStrictEqual(options.dependencyFallbackReasons, []);
    assert.ok(options.sourceSelection);
    assert.deepStrictEqual(await options.sourceSelection.resolve(), expected);
  });
});
