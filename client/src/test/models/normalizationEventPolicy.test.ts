import * as assert from 'assert';
import { normalizationComparableEvent } from '../../models/tests/normalizationEventPolicy';
import { unassertedEventFields } from '../../models/tests/expectationFieldCoverage';
import { losslessJsonTruthy, parseLosslessJson } from '../../helpers/losslessJson';
import { TestHelper } from '../../helpers/testHelper';

suite('Normalization appendix field policy', () => {
  const aliases = {
    'event_src.host': ['event_src.fqdn', 'event_src.hostname', 'event_src.ip', 'recv_ipv4', 'recv_ipv6', 'recv_host'],
    'src.host': ['src.fqdn', 'src.hostname', 'src.ip', 'src.mac'],
    'dst.host': ['dst.fqdn', 'dst.hostname', 'dst.ip', 'dst.mac'],
    'external_src.host': ['external_src.fqdn', 'external_src.hostname', 'external_src.ip'],
    'external_dst.host': ['external_dst.fqdn', 'external_dst.hostname', 'external_dst.ip']
  };

  for (const [host, inputs] of Object.entries(aliases)) for (const input of inputs) {
    test(`${host} from ${input}: comparison, warning and NF Replace agree without changing actuals`, () => {
      const expected = { id: 'NF', [input]: 'source' }, actual = { ...expected, [host]: 'alias' };
      Object.freeze(actual);
      assert.ok(!(host in normalizationComparableEvent(actual)));
      assert.deepStrictEqual(unassertedEventFields(expected, actual, false), []);
      assert.deepStrictEqual(JSON.parse(TestHelper.cleanNormalizationExpectedEvent(JSON.stringify(actual), JSON.stringify(expected))), expected);
      assert.deepStrictEqual(unassertedEventFields(expected, actual, true), [host], 'integration must retain the field');
      assert.strictEqual(actual[host], 'alias');
    });
  }

  test('an explicit standalone host is checked even when SDK returns its source components', () => {
    for (const [host, inputs] of Object.entries(aliases)) {
      const expected = normalizationComparableEvent({ id: 'NF', [host]: 'explicit' });
      const incoming = { id: 'NF', [host]: 'explicit', [inputs[0]]: 'derived' };
      assert.strictEqual(normalizationComparableEvent(incoming, Boolean, expected)[host], 'explicit');
      assert.strictEqual(normalizationComparableEvent({ ...incoming, [host]: 'wrong' }, Boolean, expected)[host], 'wrong');
      assert.ok(!(host in normalizationComparableEvent(incoming)));
    }
  });

  test('host fields without nonempty source components remain domain fields', () => {
    for (const host of Object.keys(aliases)) {
      const expected = { id: 'NF' }, actual = { ...expected, [host]: 'explicit host' };
      assert.deepStrictEqual(unassertedEventFields(expected, actual, false), [host]);
      assert.strictEqual(normalizationComparableEvent(actual)[host], 'explicit host');
      assert.strictEqual(JSON.parse(TestHelper.cleanNormalizationExpectedEvent(JSON.stringify(actual)))[host], 'explicit host');
    }
    for (const value of [null, '', false, 0]) {
      assert.deepStrictEqual(unassertedEventFields({ 'src.ip': value }, { 'src.ip': value, 'src.host': 'direct' }, false), ['src.host']);
    }
  });

  test('explicit existing assertions are never removed by the NF expectation cleaner', () => {
    const actual = { 'src.ip': '1.2.3.4', 'src.host': '1.2.3.4', time: '2026-10-27T00:00:00Z', recv_time: 'now', importance: 'info' };
    assert.deepStrictEqual(JSON.parse(TestHelper.cleanNormalizationExpectedEvent(JSON.stringify(actual), JSON.stringify(actual))), actual);
    assert.deepStrictEqual(JSON.parse(TestHelper.cleanNormalizationExpectedEvent(JSON.stringify(actual), '{"src.ip":"1.2.3.4"}')),
      { 'src.ip': '1.2.3.4' });
  });

  test('implicit time and default importance do not warn, but explicit nondefault importance does', () => {
    assert.deepStrictEqual(unassertedEventFields({id:'NF'}, {id:'NF',time:'now',recv_time:'now',importance:'info'}, false), []);
    assert.deepStrictEqual(unassertedEventFields({id:'NF'}, {id:'NF',importance:'high'}, false), ['importance']);
    assert.deepStrictEqual(normalizationComparableEvent({id:'NF'}), {id:'NF',importance:'info'});
  });

  test('lossless false-like numeric components keep the original unit comparison behavior', () => {
    assert.strictEqual(normalizationComparableEvent(parseLosslessJson('{"src.ip":0,"src.host":"direct"}') as Record<string, unknown>, losslessJsonTruthy)['src.host'], 'direct');
    assert.ok(!('src.host' in normalizationComparableEvent(parseLosslessJson('{"src.ip":1,"src.host":"alias"}') as Record<string, unknown>, losslessJsonTruthy)));
    assert.throws(() => TestHelper.cleanNormalizationExpectedEvent('{"src.ip":1,"large":9223372036854775807}'));
  });
});
