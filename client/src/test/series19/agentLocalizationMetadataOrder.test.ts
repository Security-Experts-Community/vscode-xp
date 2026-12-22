import * as assert from 'assert';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { YamlHelper } from '../../helpers/yamlHelper';

const fixture = '\uFEFF' + [
  '# metadata header',
  'EventDescriptions:',
  '- LocalizationId: one',
  '  Criteria: first # criteria one',
  '  AuditCustom: one # manual one',
  '- LocalizationId: "two"',
  '  Criteria: second # criteria two',
  '  AuditCustom: two # manual two',
  'Other: ignored # unrelated',
  ''
].join('\r\n');

function checkComments(text: string, ids: string[]): void {
  const sequence = parseDocument(text).get('EventDescriptions', true);
  assert.ok(isSeq(sequence));
  for (const [index, id] of ids.entries()) {
    const node = sequence.items[index];
    assert.ok(isMap(node));
    assert.strictEqual(node.get('LocalizationId'), id);
    const custom = node.get('AuditCustom', true);
    const criteria = node.get('Criteria', true);
    assert.ok(isScalar(custom) && isScalar(criteria));
    assert.strictEqual(custom.comment?.trim(), 'manual ' + id);
    assert.strictEqual(criteria.comment?.trim(), 'criteria ' + id);
  }
}

suite('Agent localization metadata roundtrip', () => {
  test('moves authored metadata comments and scalar styles with each LocalizationId', () => {
    const before = YamlHelper.parse(fixture);
    const [one, two] = before.EventDescriptions;
    const next = { ...before, EventDescriptions: [{ ...two, Criteria: 'updated' }, one] };
    const after = YamlHelper.patchPreservingComments(next, fixture, 'metadata');
    assert.deepStrictEqual(YamlHelper.parse(after), next);
    assert.ok(after.startsWith('\uFEFF'));
    assert.match(after, /\r\n/);
    assert.doesNotMatch(after, /(?<!\r)\n/);
    assert.match(after, /LocalizationId: "two"/);
    assert.match(after, /# metadata header/);
    assert.match(after, /Other: ignored # unrelated/);
    checkComments(after, ['two', 'one']);
    assert.strictEqual(YamlHelper.patchPreservingComments(next, after, 'metadata'), after);
  });

  test('preserves retained entries when deleting one LocalizationId and inserting another', () => {
    const before = YamlHelper.parse(fixture);
    const [,two] = before.EventDescriptions;
    const next = { ...before, EventDescriptions: [{ LocalizationId: 'new', Criteria: 'new criterion' }, two] };
    const after = YamlHelper.patchPreservingComments(next, fixture, 'metadata');
    assert.deepStrictEqual(YamlHelper.parse(after), next);
    const sequence = parseDocument(after).get('EventDescriptions', true);
    assert.ok(isSeq(sequence) && isMap(sequence.items[1]));
    const custom = sequence.items[1].get('AuditCustom', true);
    assert.ok(isScalar(custom));
    assert.strictEqual(custom.comment?.trim(), 'manual two');
    assert.doesNotMatch(after, /# manual one|# criteria one/);
    assert.match(after, /Other: ignored # unrelated/);
  });
});
