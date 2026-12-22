import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Configuration } from '../../models/configuration';
import type { RuleBaseItem } from '../../models/content/ruleBaseItem';
import type { ExecutionResult } from '../../helpers/processHelper';
import { BaseUnitTest } from '../../models/tests/baseUnitTest';
import { NormalizationUnitTest } from '../../models/tests/normalizationUnitTest';
import { NormalizationUnitTestsRunner } from '../../models/tests/normalizationUnitTestRunner';
import { previewBatchExpectationUpdates } from '../../models/tests/batchExpectationUpdates';
import { TestResultsStore, testResultId } from '../../models/tests/testResultsStore';
import { summarizeTestResult } from '../../models/tests/testResultPresentation';
import { TestStatus } from '../../models/tests/testStatus';
import type { UnitTestOptions } from '../../models/tests/unitTestsRunner';

class MockNormalizationTest extends NormalizationUnitTest {
  private status = TestStatus.Unknown;
  public constructor() { super(1); }
  public setStatus(status: TestStatus): void { this.status = status; }
  public getStatus(): TestStatus { return this.status; }
  public getTestsDirPath(): string { return 'fixture/tests'; }
}

suite('MCP normalization preview appendix boundaries', () => {
  for (const thrown of [false, true]) {
    test(`retains the SDK mismatch without offering unverified FQDN when the control ${thrown ? 'throws' : 'fails'}`, async () => {
      const workspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-appendix-result-'));
      try {
        const owner = path.join(workspace, 'packages', 'Owner');
        const rulePath = path.join(owner, 'formula.xp');
        const testPath = path.join(owner, 'tests', 'norm_1.js');
        const rawPath = path.join(owner, 'tests', 'raw_1.txt');
        const fqdn = 'event_src.fqdn', pid = 'object.process.id';
        const primary = { 'event_src.hostname': 'fixture', [fqdn]: 'fixture', [pid]: '222' };
        const output = JSON.stringify(primary);
        const expected = JSON.stringify({ 'event_src.hostname': 'fixture', [pid]: '111' });
        await fs.promises.mkdir(path.dirname(testPath), { recursive: true });
        await fs.promises.writeFile(testPath, expected);
        await fs.promises.writeFile(rawPath, 'event source');
        await fs.promises.writeFile(rulePath, 'id = "Fixture"');
        const config = {
          getDiagnosticCollection: () => ({}),
          getOptionalAppendixFullPath: () => 'synthetic-appendix.xp'
        } as Configuration;
        class Runner extends NormalizationUnitTestsRunner {
          protected async getNormalizerResult(_test: BaseUnitTest, options?: UnitTestOptions): Promise<ExecutionResult> {
            if (options?.useAppendix) return { output, exitCode: 0, isInterrupted: false };
            if (thrown) throw new Error('SDK control process did not launch');
            return { output: 'SDK control error', exitCode: 1, isInterrupted: false };
          }
        }
        const runner = new Runner(config, { parse: () => [], parseFailedOutput: () => '', parseSuccessOutput: () => '' });
        const test = new MockNormalizationTest();
        test.setRule({ getFilePath: () => rulePath } as RuleBaseItem);
        test.setTestExpectation(expected);
        await runner.run(test, { useAppendix: true });
        assert.equal(test.getStatus(), TestStatus.Failed);
        assert.equal(test.getOutput(), output);
        assert.deepEqual(JSON.parse(test.getActualData()), primary);
        const kind = 'normalization';
        const plan = await previewBatchExpectationUpdates([{
          id: 'mismatch',
          test: { rulePath, testPath, rawPath, expectationPath: testPath, kind, number: 1 },
          result: { kind, status: 'failed', expected, output, rulePath, testPath, inputHash: 'synthetic',
            actualEvents: [JSON.parse(test.getActualData())], appendixFqdn: test.appendixFqdn },
          assertFresh: async () => {}
        }], { repositoryRoot: workspace });
        assert.deepEqual(plan.rejections, []);
        assert.equal(plan.changes.length, 1);
        assert.deepEqual(plan.changes[0].fieldChanges.map(change => change.field), [pid]);
      } finally {
        await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });
  }

  test('keeps the distinct FQDN assigned by the dotted formula branch', async () => {
    const actual = { 'event_src.hostname': 'fixture', 'event_src.fqdn': 'fixture.example.test', 'object.process.id': '222' };
    const expected = JSON.stringify({ 'event_src.hostname': 'fixture', 'object.process.id': '111' });
    const calls: boolean[] = [];
    class Runner extends NormalizationUnitTestsRunner {
      protected async getNormalizerResult(_test: BaseUnitTest, options?: UnitTestOptions): Promise<ExecutionResult> {
        calls.push(options?.useAppendix);
        return { output: JSON.stringify(actual), exitCode: 0, isInterrupted: false };
      }
    }
    const runner = new Runner({ getDiagnosticCollection: () => ({}) } as Configuration,
      { parse: () => [], parseFailedOutput: () => '', parseSuccessOutput: () => '' });
    const test = new MockNormalizationTest();
    test.setRule({ getFilePath: () => 'fixture/formula.xp' } as RuleBaseItem);
    test.setTestExpectation(expected);
    await runner.run(test, { useAppendix: true });
    assert.deepEqual(calls, [true]);
    const summary = summarizeTestResult({ kind: 'normalization', status: 'failed', expected,
      rulePath: 'fixture/formula.xp', testPath: 'fixture/tests/norm_1.js', inputHash: 'synthetic',
      actualEvents: [JSON.parse(test.getActualData())], appendixFqdn: test.appendixFqdn });
    assert.deepEqual(summary.fields.map(field => field.field), ['object.process.id', 'event_src.fqdn']);
  });

  test('binds a test run without a missing appendix when the setting is disabled or the file is absent', async () => {
    const workspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-appendix-optional-'));
    const formula = path.join(workspace, 'formula.xp');
    const taxonomy = path.join(workspace, 'taxonomy.json');
    let enabled = false;
    let available = false;
    const appendix = path.join(workspace, 'appendix.xp');
    const config = {
      getTaxonomyFullPath: () => taxonomy,
      getAppendixFullPath: () => {
        if (!available) throw new Error('No appendix');
        return appendix;
      },
      getOptionalAppendixFullPath: () => available ? appendix : undefined,
      getSiemSdkDirectoryPath: () => path.join(workspace, 'sdk'),
      getBuildToolsDirectoryFullPath: () => path.join(workspace, 'build-tools'),
      getSiemjPath: () => path.join(workspace, 'sdk', 'siemj'),
      getKbtVersion: () => 'fixture',
      getToolExecutionMode: () => 'local',
      getContentRevision: () => 1,
      getWorkspaceConfiguration: () => ({ get: () => undefined }),
      useAppendixInUnitTests: () => enabled
    } as unknown as Configuration;
    const store = new TestResultsStore(config);
    try {
      await fs.promises.writeFile(formula, 'id = "Fixture"');
      await fs.promises.writeFile(taxonomy, '{}');
      const disabled = await store.currentSource(workspace, [formula]);
      assert.equal(typeof disabled, 'string');
      await fs.promises.writeFile(appendix, 'status = "success"');
      available = true;
      assert.equal(await store.currentSource(workspace, [formula]), disabled);
      enabled = true;
      const withAppendix = await store.currentSource(workspace, [formula]);
      assert.notEqual(withAppendix, disabled);
      const testPath = path.join(workspace, 'tests', 'norm_1.js');
      const rawPath = path.join(workspace, 'tests', 'raw_1.txt');
      await fs.promises.mkdir(path.dirname(testPath));
      await fs.promises.writeFile(testPath, '{}');
      await fs.promises.writeFile(rawPath, 'raw input');
      const kind = 'normalization';
      const binding = await store.capture(workspace, [formula, testPath, rawPath], undefined, { sourceScope: [formula] });
      const test = { rulePath: formula, testPath, expectationPath: testPath, rawPath, kind, number: 1 } as const;
      store.publish({ root: workspace, source: 'agent', entries: [{
        test,
        result: { kind, status: 'failed', rulePath: formula, testPath, inputHash: 'synthetic', actualEvents: [] },
        binding
      }] });
      const record = store.get(testResultId(workspace, test));
      assert.ok(record);
      await store.assertFresh(record);
      const previousAppendix = await fs.promises.stat(appendix);
      await fs.promises.writeFile(appendix, 'status = "failure"');
      await fs.promises.utimes(appendix, previousAppendix.atime, previousAppendix.mtime);
      await assert.rejects(store.assertFresh(record), /Sources or SDK changed/);
      available = false;
      assert.notEqual(await store.currentSource(workspace, [formula]), withAppendix);
    } finally {
      store.dispose();
      await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
