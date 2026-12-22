import * as assert from 'assert';
import * as path from 'path';
import { IntegrationTestEditorViewProvider } from '../../views/integrationTests/integrationTestEditorViewProvider';
import { inspectRepositoryStructure } from '../../models/diagnostics/staticDiagnostics';
import { TestScenario } from '../../helpers/testScenario';

suite('Integration preflight keeps exact SDK test files', () => {
  const saved = 'table_list default\r\nexpect 1 {"correlation_name":"R",}';
  const check = (code: string, raw = 'raw') => {
    const view = Object.assign(Object.create(IntegrationTestEditorViewProvider.prototype), {
      config: { getMessage: () => 'Save or reload' },
      rule: { getIntegrationTests: () => [{ getNumber: () => 1,
        getRawEvents: () => 'raw', getTestCode: () => saved }] }
    });
    return view.assertSavedTestsForRun({tests: [{ number: 1, rawEvents: raw, testCode: code }]});
  };
  test('the exact saved TC reaches the SDK even with a non-standard assertion', async () => {
    await check(saved);
    await check(saved.replace('\r\n','\n'));
  });
  test('value, scenario, raw and punctuation changes require a save', async () => {
    await assert.rejects(check(saved.replace('R','R2')));
    await assert.rejects(check(saved.replace('default','{}')));
    await assert.rejects(check(saved.replace(',}', '}')));
    await assert.rejects(check(saved, 'other'));
    await assert.rejects(check(saved + '\n# note'));
  });
  test('automatic modification remains strict', () => {
    assert.throws(() => new TestScenario(saved).replaceExpectedEvent('{}'));
    assert.strictEqual(TestScenario.canonical(saved), saved.replace('\r\n', '\n'));
    assert.notStrictEqual(TestScenario.canonical(saved), TestScenario.canonical(saved.replace(',}', '}')));
    assert.throws(() => new TestScenario(saved).getSinglePositiveExpectation());
  });
  test('one trailing object comma in a TC is a compatibility warning, not a syntax failure', async () => {
    const reports = await inspectRepositoryStructure([], [{ path: path.join('tests', 'test_conds_1.tc'), code: saved }]);
    assert.deepStrictEqual(reports.map(r => [r.code, r.severity]), [['nonstandard-test-json','warning']]);
  });
  test('unrelated malformed JSON and other file kinds still fail', async () => {
    const reports = await inspectRepositoryStructure([], [
      { path: path.join('tests', 'test_conds_2.tc'), code: 'expect 1 {"x":,}' },
      { path: path.join('tests', 'test_conds_3.tc'), code: 'expect 1 {"x":0,,}' },
      { path: path.join('tests', 'test_conds_4.tc'), code: 'expect 1 {"x":0' },
      { path: path.join('tests', 'test_1.sc'), code: saved },
      { path: path.join('tests', 'norm_1.js'), code: '{"x":0,}' }
    ]);
    assert.strictEqual(reports.length, 5);
    assert.ok(reports.every(r => r.severity === 'error' && r.code === 'invalid-test-syntax'));
  });
  test('a literal ending with a comma and curly brace is not a syntax error', async () => {
    assert.deepStrictEqual(await inspectRepositoryStructure([], [{ path: path.join('tests', 'test_conds_1.tc'), code: 'expect 1 {"value":",}"}' }]), []);
  });
});
