import * as assert from 'assert';
import * as path from 'path';
import type * as vscode from 'vscode';
import type { IndexedRuleKind, IndexedTestCase, RepositoryInventory } from '../../models/diagnostics/repositoryIndex';
import {
  evaluateTestInputMembership,
  normalizationInputIdentifiers,
  scenarioInputEvents,
  TestInputMembershipProgress
} from '../../models/diagnostics/testInputMembership';

suite('Affected test input membership', () => {
  const root = path.resolve('/membership-kb');
  function fixture() {
    const inventory: RepositoryInventory = { root, files: [], rules: [], tests: [], warnings: [], completed: true };
    const source = (name: string, code: string, kind: IndexedRuleKind = 'normalization') => {
      const file = path.join(root, 'packages', 'A', name, kind === 'normalization' ? 'formula.xp' : 'rule.co');
      inventory.files.push({ path: file, code, size: code.length, hash: 'fixture' });
      inventory.rules.push({ path: file, directory: path.dirname(file), kind });
      return file;
    };
    const testCase = (name: string, code: string, number = 1, kind: IndexedTestCase['kind'] = 'correlation-unit') => {
      const rulePath = path.join(root, 'packages', 'A', name, 'rule.co');
      const testPath = path.join(path.dirname(rulePath), 'tests',
        kind === 'integration' ? `test_conds_${number}.tc` : `test_${number}.sc`);
      const test: IndexedTestCase = {
        rulePath, testPath, expectationPath: testPath, number, kind,
        ...(kind === 'integration' ? { rawPath: path.join(path.dirname(testPath), `raw_events_${number}.json`) } : {})
      };
      inventory.files.push({ path: testPath, code, size: code.length, hash: 'fixture' });
      inventory.tests.push(test);
      return test;
    };
    return { inventory, source, testCase };
  }

  test('retains all literal ID branches and ignores comments, strings, predicates and local IDs', () => {
    const parsed = normalizationInputIdentifiers(`
# id = "Comment"
/* id = "BlockComment" */
$description = 'id = "String"'
if id == "Predicate" then
    id = "First" # actual branch
else
    id = 'Second'
endif
$id = "Local"
event_src.id = "OtherField"
`);
    assert.deepStrictEqual(parsed, { identifiers: ['First', 'Second'], unresolved: false });
  });

  test('does not present concatenated or dynamic IDs as complete literal identity', () => {
    assert.deepStrictEqual(normalizationInputIdentifiers('id = "Prefix" + $suffix'), { identifiers: [], unresolved: true });
    assert.deepStrictEqual(normalizationInputIdentifiers('id = "Prefix"\n + "Suffix"'), { identifiers: [], unresolved: true });
    assert.deepStrictEqual(normalizationInputIdentifiers('id = $computed'), { identifiers: [], unresolved: true });
    assert.deepStrictEqual(normalizationInputIdentifiers('# no identity'), { identifiers: [], unresolved: true });
    assert.deepStrictEqual(normalizationInputIdentifiers('id = "Unterminated'), { identifiers: [], unresolved: true });
    assert.deepStrictEqual(normalizationInputIdentifiers('id = "Known"\nid = $computed'), { identifiers: ['Known'], unresolved: true });
  });

  test('reads only actual .sc events, never expectations, tables or commented JSON', () => {
    const events = scenarioInputEvents(`# {"id":"LineComment"}
/*
{"id":"BlockComment"}
*/
table_list default
table_list {
  "id": "TableRoot",
  "Rows": [{"id":"TableRow"}]
}
{"id":"Actual","text":"🙂 # not a comment /* either */"}
expect 1 {"id":"Expected"}
expect table_list {"id":"ExpectedTable"}
{"correlation_name":"Subrule"}
`);
    assert.deepStrictEqual(events, [
      { id: 'Actual', text: '🙂 # not a comment /* either */' }, { correlation_name: 'Subrule' }
    ]);
  });

  test('selects exactly five real-input cases out of ten candidate correlations', async () => {
    const data = fixture();
    const selected = data.source('Sysmon1', 'id = "Sysmon1"');
    for (let index = 0; index < 10; index++)
      data.testCase(`Consumer${index}`, `{"id":"${index % 2 ? 'Sysmon22' : 'Sysmon1'}"}\nexpect 1 {"id":"Sysmon1"}`);
    const progress: TestInputMembershipProgress[] = [];
    const result = await evaluateTestInputMembership({
      inventory: data.inventory, selectedPaths: [selected], tests: data.inventory.tests,
      onProgress: (item) => progress.push(item)
    });
    assert.strictEqual(result.matchedTests.length, 5);
    assert.strictEqual(result.skippedTests.length, 5);
    assert.strictEqual(result.unknownTests.length, 0);
    assert.strictEqual(result.errors.length, 0);
    assert.deepStrictEqual(result.matchedTests.map((item) => path.basename(path.dirname(item.rulePath))),
      ['Consumer0', 'Consumer2', 'Consumer4', 'Consumer6', 'Consumer8']);
    assert.strictEqual(progress[0].completed, 0);
    assert.strictEqual(progress[progress.length - 1].completed, 10);
    assert.strictEqual(progress[progress.length - 1].total, 10);
  });

  test('Git HEAD identities cover renamed normalization IDs and correlation names in inputs', async () => {
    const data = fixture();
    const normalization = data.source('N', 'id = "NewId"');
    const correlation = data.source('C', 'rule NewRule: E', 'correlation');
    const oldInput = data.testCase('OldInput', '{"id":"OldId"}\n{"correlation_name":"OldRule"}\nexpect 1 {}');
    const unrelated = data.testCase('Other', '{"id":"Other"}\nexpect 1 {"id":"OldId"}');
    const result = await evaluateTestInputMembership({
      inventory: data.inventory, selectedPaths: [normalization, correlation], tests: [oldInput, unrelated],
      previousSources: new Map([[normalization, 'id = "OldId"'], [correlation, 'rule OldRule: E']])
    });
    assert.deepStrictEqual(result.cases[0].producerPaths, [normalization, correlation]);
    assert.deepStrictEqual(result.matchedTests, [oldInput]);
    assert.deepStrictEqual(result.skippedTests, [unrelated]);
  });

  test('integration membership uses actual normalization output, not .tc assertions or static relations', async () => {
    const data = fixture();
    const selected = data.source('N', 'id = "ActualProducer"');
    const first = data.testCase('Owner', 'expect 1 {"id":"Other"}', 3, 'integration');
    const second = data.testCase('Owner', 'expect 1 {"id":"ActualProducer"}', 9, 'integration');
    const calls: IndexedTestCase[] = [];
    const result = await evaluateTestInputMembership({
      inventory: data.inventory, selectedPaths: [selected], tests: [first, second],
      normalize: async (test) => {
        calls.push(test);
        return { events: [{ id: test.number === 3 ? 'ActualProducer' : 'Other' }] };
      }
    });
    assert.deepStrictEqual(calls, [first, second]);
    assert.deepStrictEqual(result.matchedTests, [first]);
    assert.deepStrictEqual(result.skippedTests, [second]);
  });

  test('subrule emits in pipeline trace establish correlation membership', async () => {
    const data = fixture();
    const selected = data.source('Subrule', 'rule Subrule: E', 'correlation');
    const first = data.testCase('Main', 'expect 1 {"correlation_name":"Main"}', 1, 'integration');
    let normalizations = 0;
    const result = await evaluateTestInputMembership({
      inventory: data.inventory, selectedPaths: [selected], tests: [first],
      normalize: async () => { normalizations++; return { events: [] }; },
      probePipeline: async () => ({ events: [{ correlation_name: 'Subrule' }, { correlation_name: 'Main' }] })
    });
    assert.deepStrictEqual(result.matchedTests, [first]);
    assert.strictEqual(normalizations, 0);
  });

  test('missing/incomplete SDK evidence and dynamic identities stay unknown, not falsely skipped', async () => {
    const data = fixture();
    const normalization = data.source('N', 'id = "N"');
    const correlation = data.source('C', 'rule C: E', 'correlation');
    const pipeline = data.testCase('Main', 'expect 1 {}', 1, 'integration');
    const noProbe = await evaluateTestInputMembership({
      inventory: data.inventory, selectedPaths: [normalization, correlation], tests: [pipeline]
    });
    assert.deepStrictEqual(noProbe.unknownTests, [pipeline]);
    const incomplete = await evaluateTestInputMembership({
      inventory: data.inventory, selectedPaths: [correlation], tests: [pipeline],
      probePipeline: async () => ({ events: [], complete: false, message: 'No intermediate trace' })
    });
    assert.strictEqual(incomplete.cases[0].status, 'unknown');
    assert.strictEqual(incomplete.cases[0].message, 'No intermediate trace');
    const dynamic = data.source('Dynamic', 'id = $computed');
    const unit = data.testCase('Unit', '{"id":"Other"}\nexpect 1 {}');
    const unknownIdentity = await evaluateTestInputMembership({
      inventory: data.inventory, selectedPaths: [dynamic], tests: [unit]
    });
    assert.deepStrictEqual(unknownIdentity.unknownTests, [unit]);
  });

  test('deduplicates candidate cases and reports malformed inputs/probe failures without aborting the scan', async () => {
    const data = fixture();
    const selected = data.source('N', 'id = "N"');
    const broken = data.testCase('Broken', '{"id":');
    const error = data.testCase('SdkFailure', 'expect 1 {}', 1, 'integration');
    const valid = data.testCase('Valid', '{"id":"N"}\nexpect 1 {}');
    const result = await evaluateTestInputMembership({
      inventory: data.inventory, selectedPaths: [selected, selected], tests: [broken, broken, error, valid],
      normalize: async () => { throw new Error('SDK failure'); }
    });
    assert.strictEqual(result.cases.length, 3);
    assert.deepStrictEqual(result.errors.map((item) => item.test), [broken, error]);
    assert.deepStrictEqual(result.matchedTests, [valid]);
    assert.strictEqual(result.errors[1].message, 'SDK failure');
  });

  test('cancellation stops discovery immediately and does not publish incomplete membership', async () => {
    const data = fixture();
    const selected = data.source('N', 'id = "N"');
    const first = data.testCase('First', 'expect 1 {}', 1, 'integration');
    const second = data.testCase('Second', 'expect 1 {}', 1, 'integration');
    const token = { isCancellationRequested: false } as vscode.CancellationToken;
    let calls = 0;
    const result = await evaluateTestInputMembership({
      inventory: data.inventory, selectedPaths: [selected], tests: [first, second], token,
      normalize: async () => {
        calls++;
        (token as { isCancellationRequested: boolean }).isCancellationRequested = true;
        return { events: [{ id: 'N' }] };
      }
    });
    assert.strictEqual(calls, 1);
    assert.strictEqual(result.cancelled, true);
    assert.deepStrictEqual(result.cases, []);
  });
});
