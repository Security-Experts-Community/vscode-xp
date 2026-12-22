import * as assert from 'assert';
import { readFile } from 'fs/promises';
import * as path from 'path';

import { TestFixture } from '../../helper';
import { Enrichment } from '../../../models/content/enrichment';
import { RuleBaseItem } from '../../../models/content/ruleBaseItem';
import { CorrelationUnitTest } from '../../../models/tests/correlationUnitTest';
import { TestScenario } from '../../../helpers/testScenario';

suite('Модульный тест обогащения', () => {
  test('Нет базовой директории для тестов', async () => {
    const rulePath = TestFixture.getEnrichmentPath('without_tests');
    const rule = await Enrichment.parseFromDirectory(rulePath);
    const actualTests = rule.getUnitTests();

    assert.strictEqual(actualTests.length, 0);
  });

  test('Проверка пути до теста', async () => {
    const rulePath = TestFixture.getEnrichmentPath('without_tests');
    const rule = await Enrichment.parseFromDirectory(rulePath);
    const unitTest = rule.createNewUnitTest();

    const expectTestPath = path.join(rulePath, RuleBaseItem.TESTS_DIRNAME, 'test_1.sc');
    const actualTestPath = unitTest.getTestExpectationPath();
    assert.strictEqual(actualTestPath, expectTestPath);
  });

  test('Проверка пути до правила', async () => {
    const rulePath = TestFixture.getEnrichmentPath('without_tests');
    const rule = await Enrichment.parseFromDirectory(rulePath);
    const unitTest = rule.createNewUnitTest();

    const expectRulePath = path.join(rulePath, 'rule.en');
    const actualRulePath = unitTest.getRuleFullPath();
    assert.strictEqual(actualRulePath, expectRulePath);
  });

  test('Проверка парсинга модульного теста с правильным порядком инструкций', async () => {
    const rulePath = TestFixture.getEnrichmentPath('with_unit_test');
    const rule = await Enrichment.parseFromDirectory(rulePath);
    const unitTests = rule.getUnitTests();
    assert.strictEqual(unitTests.length, 1);
    const unitTest = unitTests[0];
    assert.ok(unitTest instanceof CorrelationUnitTest);
    const bytes = await readFile(unitTest.getTestExpectationPath());
    const source = bytes.toString('utf8');
    const lines = source.split(/\r?\n/);
    const inputData = unitTest.getTestInputData();
    const inputLines = inputData.split(/\r?\n/);
    assert.deepStrictEqual(inputLines.filter(line => line.startsWith('{')), lines.filter(line => line.startsWith('{')));
    assert.strictEqual(inputLines.filter(line => line.startsWith('{')).length, 2);
    assert.ok(inputLines.includes('table_list default'));
    const tableSetup = inputLines.find(line => line.startsWith('table_list {'));
    assert.ok(tableSetup);
    assert.deepStrictEqual(Object.keys(JSON.parse(tableSetup.slice('table_list '.length))),
      ['Windows_Logon_Sessions', 'Active_External_Sessions']);
    assert.ok(inputLines.includes('#Some comment'));
    assert.ok(inputLines.includes('#Этот комментарий не будет удалён'));
    const expected = unitTest.getTestExpectation();
    assert.deepStrictEqual(expected.split(/\r?\n/), [
      '#ExpectedComment Here',
      'expect 1 {"logon_type":3,"assigned_src_ip":"8.8.8.8","src.geo.org":"Susp provider"}'
    ]);
    assert.deepStrictEqual(Buffer.from(unitTest.prepareSave().content), bytes);
    unitTest.setTestExpectation(expected.replace('"logon_type":3', '"logon_type":4'));
    const edited = unitTest.prepareSave().content;
    assert.strictEqual(edited, source.replace('expect 1 {"logon_type":3', 'expect 1 {"logon_type":4'));
    assert.deepStrictEqual(new TestScenario(edited).directives.map(directive => directive.kind),
      ['input', 'input', 'input', 'input', 'expectation']);
  });
});
