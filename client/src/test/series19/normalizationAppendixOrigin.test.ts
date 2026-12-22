import * as assert from 'assert';
import { TestHelper } from '../../helpers/testHelper';
import type { ExecutionResult } from '../../helpers/processHelper';
import type { Configuration } from '../../models/configuration';
import type { RuleBaseItem } from '../../models/content/ruleBaseItem';
import type { BaseUnitTest } from '../../models/tests/baseUnitTest';
import { NormalizationUnitTest } from '../../models/tests/normalizationUnitTest';
import { NormalizationUnitTestsRunner } from '../../models/tests/normalizationUnitTestRunner';
import { TestStatus } from '../../models/tests/testStatus';
import { summarizeTestResult } from '../../models/tests/testResultPresentation';
import type { UnitTestOptions } from '../../models/tests/unitTestsRunner';

class FixtureUnitTest extends NormalizationUnitTest {
  private status = TestStatus.Unknown;
  public constructor() { super(1); }
  public setStatus(status: TestStatus): void { this.status = status; }
  public getStatus(): TestStatus { return this.status; }
  public getTestsDirPath(): string { return 'fixture/tests'; }
}

suite('Normalization preview and appendix origin', () => {
  const hostname = 'FIXTURE';
  const field = 'event_src.fqdn';
  const pid = 'object.process.id';
  const primary = { 'event_src.hostname': hostname, [field]: hostname, [pid]: '222' };
  const expected = { 'event_src.hostname': hostname, [pid]: '111' };

  for (const [description, explicit, authored] of [
    ['appendix alone adds fqdn', false, false],
    ['the formula explicitly produces the same fqdn', true, false],
    ['an authored fqdn assertion needs no control run', true, true]
  ] as const) {
    test(description, async () => {
      const calls: boolean[] = [];
      const config = {
        getDiagnosticCollection: () => ({}),
        getOptionalAppendixFullPath: () => 'synthetic-appendix.xp'
      } as Configuration;
      class Runner extends NormalizationUnitTestsRunner {
        protected async getNormalizerResult(_test: BaseUnitTest, options?: UnitTestOptions): Promise<ExecutionResult> {
          const appendix = options?.useAppendix === true;
          calls.push(appendix);
          const withoutAppendix = explicit ? primary : { 'event_src.hostname': hostname, [pid]: '222' };
          return { output: JSON.stringify(appendix ? primary : withoutAppendix), exitCode: 0, isInterrupted: false };
        }
      }
      const runner = new Runner(config, {
        parse: () => [], parseFailedOutput: () => '', parseSuccessOutput: () => ''
      });
      const test = new FixtureUnitTest();
      test.setRule({ getFilePath: () => 'fixture/formula.xp' } as RuleBaseItem);
      const expectation = JSON.stringify(authored ? { ...expected, [field]: hostname } : expected);
      test.setTestExpectation(expectation);
      await runner.run(test, { useAppendix: true });

      assert.deepStrictEqual(calls, authored ? [true] : [true, false]);
      assert.equal(test.getStatus(), TestStatus.Failed);
      assert.equal(test.appendixFqdn, authored ? undefined : !explicit);
      assert.deepStrictEqual(JSON.parse(test.getActualData()), primary);
      const summary = summarizeTestResult({
        kind: 'normalization', status: 'failed', expected: expectation,
        rulePath: 'fixture/formula.xp', testPath: 'fixture/tests/norm_1.js', inputHash: 'synthetic',
        actualEvents: [JSON.parse(test.getActualData())], appendixFqdn: test.appendixFqdn
      });
      assert.equal(summary.kind, 'differences');
      assert.deepStrictEqual(summary.fields.find(item => item.field === pid), {
        field: pid, before: '"111"', after: '"222"'
      });
      assert.equal(summary.fields.some(item => item.field === field), explicit && !authored);

      const replacement = TestHelper.cleanNormalizationExpectedEvent(test.getActualData(), expectation, test.appendixFqdn);
      assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(replacement), field), explicit);
    });
  }
});
