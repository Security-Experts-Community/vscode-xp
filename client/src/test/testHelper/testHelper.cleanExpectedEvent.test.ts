import * as assert from 'assert';
import { TestHelper } from '../../helpers/testHelper';

suite('testHelper.cleanSortFormatExpectedEventTestCode', async () => {
  test('Удаляет только изменчивые идентификаторы процессов в обоих видах тестов', () => {
    const stable = { 'subject.process.id': 12, 'object.system_id': 'source' };
    const event = JSON.stringify({
      ...stable,
      'subject.process.system_id': 'a',
      'object.process.system_id': 'b'
    });

    assert.deepStrictEqual(JSON.parse(TestHelper.cleanSortFormatExpectedEventTestCode(event)), stable);
    assert.deepStrictEqual(JSON.parse(TestHelper.cleanModularTestResult(event)), stable);
  });

  test('Удаление списка сработавших правил обогащения из ожидаемого события', async () => {
    const event = `{"src.ip": "::1", "_applied_enrichment_rules": ["rule_1", "rule_2"], "action": "login"}`;

    const actual = TestHelper.cleanSortFormatExpectedEventTestCode(event);
    assert.deepStrictEqual(JSON.parse(actual), { action: 'login', 'src.ip': '::1' });
  });
});
