import * as assert from 'assert';
import { readFile } from 'fs/promises';
import * as path from 'path';

import { TestFixture } from '../../helper';
import { Correlation } from '../../../models/content/correlation';
import { CorrelationUnitTest } from '../../../models/tests/correlationUnitTest';
import { TestScenario } from '../../../helpers/testScenario';

suite('Модульный тест корреляции', () => {
  test('Нет базовой директории для тестов', async () => {
    const rulePath = TestFixture.getCorrelationPath('without_tests');
    const rule = await Correlation.parseFromDirectory(rulePath);
    const actualTests = rule.getUnitTests();

    assert.strictEqual(actualTests.length, 0);
  });

  test('Проверка пути до теста', async () => {
    const rulePath = TestFixture.getCorrelationPath('without_tests');
    const rule = await Correlation.parseFromDirectory(rulePath);
    const unitTest = rule.createNewUnitTest();

    const expectTestPath = path.join(rulePath, 'tests', 'test_1.sc');
    const actualTestPath = unitTest.getTestExpectationPath();
    assert.strictEqual(actualTestPath, expectTestPath);
  });

  test('Проверка пути до правила', async () => {
    const rulePath = TestFixture.getCorrelationPath('without_tests');
    const rule = await Correlation.parseFromDirectory(rulePath);
    const unitTest = rule.createNewUnitTest();

    const expectRulePath = path.join(rulePath, 'rule.co');
    const actualRulePath = unitTest.getRuleFullPath();
    assert.strictEqual(actualRulePath, expectRulePath);
  });

  test('Проверка парсинга модульного теста', async () => {
    const rulePath = TestFixture.getCorrelationPath('with_unit_test');
    const rule = await Correlation.parseFromDirectory(rulePath);

    const unitTests = rule.getUnitTests();
    assert.strictEqual(unitTests.length, 1);

    const unitTest = unitTests[0];
    assert.ok(unitTest instanceof CorrelationUnitTest);

    const bytes = await readFile(unitTest.getTestExpectationPath());
    const source = bytes.toString('utf8');
    const expectedCondition = `expect 1 {"correlation_name":"with_unit_test","subject.account.name":"username"}`;
    const conditionStart = source.indexOf(expectedCondition);
    assert.ok(conditionStart > 0);
    const eventStart = source.lastIndexOf('{"msgid"');
    assert.ok(eventStart > conditionStart);
    assert.strictEqual(unitTest.getTestExpectation(), expectedCondition);
    const inputData = unitTest.getTestInputData();
    assert.ok(inputData.includes('#Comment 3'));
    assert.ok(inputData.includes('#Comment input2'));
    assert.ok(inputData.includes('table_list default'));
    assert.ok(inputData.includes('table_list {"tl_name":[{"rule":"with_unit_test","specific_value": "pushkin|172.16.222.132"}]}'));
    assert.ok(inputData.endsWith(source.slice(eventStart).trimEnd()));
    assert.deepStrictEqual(Buffer.from(unitTest.prepareSave().content), bytes);
    unitTest.setTestExpectation(expectedCondition.replace('"username"', '"updated"'));
    const edited = unitTest.prepareSave().content;
    assert.strictEqual(edited, source.replace('"username"', '"updated"'));
    assert.deepStrictEqual(new TestScenario(edited).directives.map(directive => directive.kind),
      ['input', 'input', 'expectation', 'input']);
  });

  for (const [label, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
    test(`Сохранение ${label} между директивами .sc при показе и редактировании`, () => {
      const input = [
        '# Подготовка таблиц',
        'table_list default',
        'table_list {"allowed":[{"value":"sample"}]}'
      ].join(eol);
      const expectation = [
        'expect 1 {"status":"before"}',
        '# Независимая проверка',
        'expect not {"status":"drop"}'
      ].join(eol);
      const source = [input, '', expectation, ''].join(eol);
      const scenario = new TestScenario(source, true);

      assert.strictEqual(scenario.getInput(), input);
      assert.strictEqual(scenario.getExpectation(), expectation);
      assert.strictEqual(scenario.compose(scenario.getInput(), scenario.getExpectation()), source);

      const updatedExpectation = expectation.replace('"before"', '"after"');
      const edited = scenario.compose(scenario.getInput(), updatedExpectation);
      assert.strictEqual(edited, source.replace('"before"', '"after"'));

      const reopened = new TestScenario(edited, true);
      assert.strictEqual(reopened.getInput(), input);
      assert.strictEqual(reopened.getExpectation(), updatedExpectation);
      assert.strictEqual(reopened.compose(reopened.getInput(), reopened.getExpectation()), edited);
    });
  }

  test('Проверка пересборки содержания модульного теста', async () => {
    const rulePath = TestFixture.getCorrelationPath('with_unit_test');
    const templateRule = await Correlation.parseFromDirectory(rulePath);
    const originalFile = templateRule.getUnitTests()[0].getTestExpectationPath();
    const original = await readFile(originalFile);
    const newName = 'modified_test';
    const rule = await templateRule.duplicate(newName, TestFixture.getTmpPath());
    await rule.save();

    const unitTests = rule.getUnitTests();
    assert.strictEqual(unitTests.length, 1);

    const unitTest = unitTests[0];
    await unitTest.save();
    const filePath = path.join(rule.getTestsPath(), 'test_1.sc');
    const actual = await readFile(filePath);
    const oldName = templateRule.getName();
    const pieces = original.toString('utf8').split(`"${oldName}"`);
    assert.strictEqual(pieces.length, 3);
    assert.deepStrictEqual(actual, Buffer.from(pieces.join(`"${newName}"`)));
    assert.deepStrictEqual(await readFile(originalFile), original);
  });
});
