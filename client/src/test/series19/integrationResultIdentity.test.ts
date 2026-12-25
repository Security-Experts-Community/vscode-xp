import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IntegrationTest } from '../../models/tests/integrationTest';
import { TestStatus } from '../../models/tests/testStatus';
import { Correlation } from '../../models/content/correlation';
import type { Configuration } from '../../models/configuration';
import { SdkTestReplay } from '../../models/diagnostics/sdkTestReplay';
import { SiemjExecutionResult } from '../../models/siemj/siemJOutputParser';
import { bindIntegrationOutputs } from '../../models/tests/integrationOutputIdentity';

suite('Integration result identity on transfer and reload', () => {
  function create(number: number, owner?: string): IntegrationTest {
    const test = IntegrationTest.create(number, owner);
    test.setRawEvents('{"same":"raw"}');
    test.setTestCode('expect 1 {}');
    return test;
  }

  function successful(test: IntegrationTest): IntegrationTest {
    test.setStatus(TestStatus.Success, 7);
    test.setResultFiles({
      actualEventsFilePath: 'owned-results/events.txt',
      detailedReportFilePath: 'owned-results/report.txt'
    });
    return test;
  }

  test('identical raw/assertions do not transfer results between case numbers or owners', () => {
    const previous = successful(create(1, path.resolve('Owner')));
    for (const next of [create(2, path.resolve('Owner')), create(1, path.resolve('Other'))]) {
      IntegrationTest.updateTestStatus(previous, next);
      assert.notStrictEqual(next.getStatus(), TestStatus.Success);
      assert.strictEqual(next.getResultFiles(), undefined);
    }
  });

  test('same-number SaveAll model can inherit while its owner has not yet been assigned', () => {
    const previous = successful(create(1, path.resolve('Owner')));
    const next = create(1);
    IntegrationTest.updateTestStatus(previous, next);
    assert.strictEqual(next.getStatus(), TestStatus.Success);
    assert.strictEqual(next.getResultFiles(), previous.getResultFiles());
  });

  test('Docker replay reads the verified container file and rejects a replaced event', async () => {
    const owner = path.resolve('Owner');
    const rule = new Correlation('Owner', path.dirname(owner));
    const test = successful(create(1, owner));
    rule.getIntegrationTests().push(test);
    const files = { actualEventsFilePath: '/mounted/reports/events.txt', detailedReportFilePath: '/mounted/reports/report.txt' };
    test.setResultFiles(files);
    let event = '{"id":"demo"}';
    const config = {
      shouldUseDockerToolRunner: () => true,
      isDockerContainerPath: (file: string) => file.startsWith('/mounted/'),
      readTextFile: async (file: string) => file === files.actualEventsFilePath ? event : 'report'
    } as Configuration;
    await bindIntegrationOutputs(config, [files]);
    const replay = new SdkTestReplay(config);
    const read = async () => (await replay['integrationResults']({
      rulePath: test.getRuleFullPath(), testPath: test.getTestCodeFilePath(), expectationPath: test.getTestCodeFilePath(),
      kind: 'integration', number: 1
    }, rule, new SiemjExecutionResult())).get(1);
    const passed = await read();
    assert.strictEqual(passed.status, 'passed');
    assert.deepStrictEqual(passed.actualEvents, [{ id: 'demo' }]);
    event = '{"id":"changed"}';
    assert.strictEqual((await read()).status, 'error');
  });

  test('reload matches sparse disk cases by number instead of inheriting the preceding deleted case', async () => {
    const fixture = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-result-identity-'));
    try {
      const rule = new Correlation('Owner', fixture);
      const owner = rule.getDirectoryPath();
      const first = successful(create(1, owner));
      const tenth = create(10, owner);
      tenth.setStatus(TestStatus.Failed, 7);
      rule.getIntegrationTests().push(first, tenth);
      await fs.promises.mkdir(rule.getTestsPath(), { recursive: true });
      await fs.promises.writeFile(tenth.getTestCodeFilePath(), tenth.getTestCode());
      await fs.promises.writeFile(tenth.getRawEventsFilePath(), tenth.getRawEvents());

      rule.reloadIntegrationTests();
      assert.deepStrictEqual(rule.getIntegrationTests().map(test => test.getNumber()), [10]);
      assert.strictEqual(rule.getIntegrationTests()[0].getStatus(), TestStatus.Failed);
      assert.strictEqual(rule.getIntegrationTests()[0].getResultFiles(), undefined);
    } finally {
      await fs.promises.rm(fixture, { recursive: true, force: true });
    }
  });
});
