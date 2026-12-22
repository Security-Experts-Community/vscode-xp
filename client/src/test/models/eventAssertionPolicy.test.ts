import * as assert from 'assert';
import { TestHelper } from '../../helpers/testHelper';
import { eventAssertionFields, preserveServiceExpectationFields } from '../../models/tests/eventAssertionPolicy';

suite('Exact event service metadata policy', () => {
  test('only exact top-level _rule is ignored; other names remain assertions', () => {
    assert.deepStrictEqual(eventAssertionFields({ _rule: 'metadata', 'event_src.rule': 'business',
      _rule_extra: 'business', nested: { _rule: 'business' } }), ['event_src.rule', '_rule_extra', 'nested']);
  });

  test('service preservation neither mutates inputs nor imports actual _rule', () => {
    const expected = { _rule: 'authored', action: 'old' }, actual = { _rule: 'runtime', action: 'new' };
    assert.deepStrictEqual(preserveServiceExpectationFields(expected, actual), { _rule: 'authored', action: 'new' });
    assert.deepStrictEqual(expected, { _rule: 'authored', action: 'old' });
    assert.deepStrictEqual(actual, { _rule: 'runtime', action: 'new' });
    assert.deepStrictEqual(preserveServiceExpectationFields({}, actual), { action: 'new' });
  });

  test('all direct Replace cleaners preserve authored _rule while updating real fields', () => {
    const cleaners = [TestHelper.cleanGeneratedExpectedEvent, TestHelper.cleanNormalizationExpectedEvent,
      TestHelper.cleanSortFormatExpectedEventTestCode];
    const expected = { action: 'old', _rule: { name: 'authored' }, 'event_src.rule': 'before' };
    for (const cleaner of cleaners) {
      for (const metadata of [{}, { _rule: { name: 'runtime' } }]) {
        const actual = { action: 'new', 'event_src.rule': 'after', ...metadata };
        const changed = JSON.parse(cleaner(JSON.stringify(actual), JSON.stringify(expected)));
        assert.deepStrictEqual(changed, { action: 'new', _rule: expected._rule, 'event_src.rule': 'after' });
        const generated = JSON.parse(cleaner(JSON.stringify({ ...actual, _rule: 'runtime' }), '{"action":"old"}'));
        assert.ok(!Object.prototype.hasOwnProperty.call(generated, '_rule'));
      }
    }
  });

  test('service metadata does not choose a closest event among otherwise equal candidates', () => {
    const events = ['{"action":"login","_rule":"authored"}', '{"action":"login","_rule":"runtime"}'];
    assert.deepStrictEqual(TestHelper.selectEventsClosestToExpected(events, '{"action":"login","_rule":"authored"}'), events);
  });
});
