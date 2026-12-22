import * as assert from 'assert';
import { IntegrationTest } from '../../models/tests/integrationTest';
import { TestStatus } from '../../models/tests/testStatus';

suite('Integration Replace explains why the last run is unusable', () => {
  const create = (code = 'table_list default\nexpect 1 {"x":1}') => {
    const test = IntegrationTest.create(1, 'C:/kb/packages/p/correlation_rules/R');
    test.setRawEvents('{"a":1}'); test.setTestCode(code); return test;
  };
  const files = { actualEventsFilePath: 'C:/out/actual.jsonl', detailedReportFilePath: 'C:/out/report.txt' };

  test('not run, usable mismatch, SDK error (as the runner applies it) and stale results are distinguished', () => {
    const test = create();
    assert.strictEqual(test.describeActualResult(5), 'not-run');
    assert.ok(test.applyRunResult(test.createRunSnapshot(5), TestStatus.Failed, 5, files, true));
    assert.strictEqual(test.describeActualResult(5), 'usable');
    assert.strictEqual(test.describeActualResult(6), 'stale', 'a later KB content revision invalidates the actual');
    // integrationTestRunner applies an SDK error as Unknown.
    const errored = create();
    assert.ok(errored.applyRunResult(errored.createRunSnapshot(5), TestStatus.Unknown, 5));
    assert.strictEqual(errored.describeActualResult(5), 'no-actual');
    assert.strictEqual(errored.describeActualResult(6), 'stale');
    const edited = create();
    assert.ok(edited.applyRunResult(edited.createRunSnapshot(5), TestStatus.Success, 5, files));
    edited.setTestCode('expect 1 {"x":2}');
    assert.strictEqual(edited.describeActualResult(5), 'not-run', 'a manual edit resets the result');
  });

  test('Update expected keeps the run replaceable with a neutral status; other edits still invalidate', () => {
    const test = create();
    assert.ok(test.applyRunResult(test.createRunSnapshot(5), TestStatus.Failed, 5, files, true));
    test.setReplacedExpectation('table_list default\nexpect 1 {"x":2,"y":3}');
    assert.strictEqual(test.getStatus(), TestStatus.Unknown, 'no stale failure mark after Replace');
    assert.strictEqual(test.hasCurrentResult(5), false);
    assert.strictEqual(test.hasCurrentActualResult(5), true, 'Replace and Save may reuse the same run');
    assert.deepStrictEqual(test.getResultFiles(), files);
    assert.strictEqual(test.hasCurrentActualResult(6), false, 'still bound to the run revision');
    test.setReplacedExpectation('table_list default\nexpect 1 {"x":3}');
    assert.strictEqual(test.hasCurrentActualResult(5), true, 'a repeated Replace keeps the binding');
    test.setReplacedExpectation('table_list {"T":[{"a":1}]}\nexpect 1 {"x":3}');
    assert.strictEqual(test.describeActualResult(5), 'not-run', 'a changed table_list affects events and invalidates');
    const never = create();
    never.setReplacedExpectation('table_list default\nexpect 1 {"x":9}');
    assert.strictEqual(never.describeActualResult(5), 'not-run', 'nothing to keep without a run');
    const errored = create();
    assert.ok(errored.applyRunResult(errored.createRunSnapshot(5), TestStatus.Failed, 5, files, false));
    errored.setReplacedExpectation('table_list default\nexpect 1 {"x":9}');
    assert.strictEqual(errored.hasCurrentActualResult(5), false, 'an SDK-error run never becomes replaceable');
  });
});
