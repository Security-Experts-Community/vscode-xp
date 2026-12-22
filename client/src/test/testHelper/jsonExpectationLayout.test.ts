import * as assert from 'assert';
import { preserveJsonExpectationLayout as replace } from '../../helpers/jsonExpectationLayout';
import { TestScenario } from '../../helpers/testScenario';
import { TestHelper } from '../../helpers/testHelper';

suite('Expectation replacement preserves source layout', () => {
  test('tabs, CRLF, order, escapes, alignment and unchanged numeric spellings survive', () => {
    const before = '{\r\n\t"z" :  "old",\r\n\t"a" :  "\\u0061",\r\n\t"number" :  1e2\r\n}\r\n';
    assert.strictEqual(replace(before, '{"a":"a","z":"new","number":100,"new":false}'),
      before.replace('"old"', '"new"').replace('1e2\r\n', '1e2,\r\n\t"new" :  false\r\n'));
  });
  test('one-line spacing and outer whitespace stay one-line', () => {
    assert.strictEqual(replace('  { "b":1, "a":2 }\n', '{"a":3,"b":1,"c":4}'), '  { "b":1, "a":3, "c":4 }\n');
  });
  test('populating a new empty NF expectation uses readable multiline JSON', () => {
    const actual = '{"object":"resource","action":"access","nested":{"flag":true},"values":[1,2]}';
    for (const [source, eol, prefix, suffix] of [
      ['{}', '\n', '', ''],
      ['{}\n', '\n', '', '\n'],
      ['\t{ }\r\n', '\r\n', '\t', '\r\n']
    ]) {
      const result = TestHelper.cleanNormalizationExpectedEvent(actual, source);
      assert.ok(result.includes(eol + '    "action": "access",'));
      assert.ok(result.startsWith(prefix + '{' + eol));
      assert.ok(result.endsWith('}' + suffix));
      assert.deepStrictEqual(JSON.parse(result), JSON.parse(actual));
      assert.strictEqual(result.replace(/\r\n/g, '').includes('\n'), eol === '\n');
      assert.strictEqual(TestHelper.cleanNormalizationExpectedEvent(actual, result), result,
        'a repeated update must retain exactly the generated layout');
    }
  });
  test('populated compact NF expectations retain their existing one-line layout', () => {
    assert.strictEqual(TestHelper.cleanNormalizationExpectedEvent('{"a":1,"b":2}', '{ "a":1 }\r\n'),
      '{ "a":1, "b":2 }\r\n');
    assert.strictEqual(TestHelper.cleanNormalizationExpectedEvent('{}', '  { }\r\n'), '  { }\r\n');
    assert.strictEqual(new TestScenario('expect 1 {}').replaceExpectedEvent('{"a":1}'), 'expect 1 {"a": 1}',
      'SC/TC replacement still uses the default layout-preserving behavior');
  });
  test('formatting an empty NF placeholder preserves exact numeric and escaped string tokens', () => {
    const result = replace('{}\r\n', '{"n":9223372036854775807,"text":"line\\nnext\\r\\nlast","nested":{"x":1e2}}',
      { multilineEmptyObject: true });
    assert.strictEqual(result, '{\r\n    "n": 9223372036854775807,\r\n    "text": "line\\nnext\\r\\nlast",\r\n' +
      '    "nested": {\r\n        "x": 1e2\r\n    }\r\n}\r\n');
  });
  test('deleting first, middle, last or sole member keeps valid JSON and closing layout', () => {
    for (const key of ['a','b','c']) {
      const before = '{\n    "a": 1,\n    "b": 2,\n    "c": 3\n}', next = JSON.parse(before); delete next[key];
      const result = replace(before, JSON.stringify(next)); assert.deepStrictEqual(JSON.parse(result), next);
      assert.ok(result.endsWith('\n}')); assert.ok(!/,\s*}/.test(result));
    }
    assert.strictEqual(replace('{\n\t"a": 1\n}', '{}'), '{\n}');
  });
  test('nested object and array element changes preserve their original layout', () => {
    const before = '{\n    "obj": { "b":1, "a":2 },\n    "arr": [ {"x": 1}, 2 ]\n}';
    assert.strictEqual(replace(before, '{"arr":[{"x":3},2],"obj":{"a":2,"b":4,"c":5}}'),
      before.replace('"b":1', '"b":4').replace('"a":2 }','"a":2, "c":5 }').replace('"x": 1','"x": 3'));
  });
  test('new nested values follow the existing indentation and line endings', () => {
    assert.strictEqual(replace('{\r\n\t"a": 1\r\n}', '{"a":1,"new":{"x":[1,2]}}'),
      '{\r\n\t"a": 1,\r\n\t"new": {\r\n\t\t"x": [\r\n\t\t\t1,\r\n\t\t\t2\r\n\t\t]\r\n\t}\r\n}');
  });
  test('unsafe numeric tokens and dangerous-looking property names are never interpreted or rounded', () => {
    const next = '{"n":9223372036854775808,"__proto__":{"polluted":true}}';
    const result = replace('{"n":9223372036854775807}', next);
    assert.ok(result.includes('9223372036854775808')); assert.ok(result.includes('"__proto__"'));
    assert.strictEqual(Reflect.get({}, 'polluted'), undefined);
    assert.throws(() => replace('{"a":1,"a":2}', '{"a":3}'));
  });
  test('SC/TC replace updates only the expected literal and preserves surrounding directives', () => {
    const source = '# title\r\ntable_list default\r\n{"input": 1}\r\nexpect 1 {\r\n\t"z": "old",\r\n\t"a": 1\r\n} # end\r\n';
    assert.strictEqual(new TestScenario(source).replaceExpectedEvent('{"a":1,"z":"new"}'), source.replace('"old"','"new"'));
  });
  test('legacy InfoWatch-style NF expectations remain byte-identical on a no-op Replace, for LF and CRLF', () => {
    const expected={subject:'account',action:'create',object:'account',status:'success',datafield1:'Офицер безопасности',
      datafield3:'Malicious Mister',datafield4:'user@example.invalid',time:'2017-06-20T08:27:23.853Z',
      'subject.name':'officer','object.id':'8','object.name':'random_chel',importance:'medium',
      id:'PT_InfoWatch_Traffic_Monitor_6_odbc_Audit_User_created','event_src.vendor':'infowatch',
      'event_src.title':'traffic_monitor','event_src.subsys':'audit','event_src.category':'DLP'};
    const actual=JSON.stringify(Object.fromEntries(Object.entries(expected).reverse()));
    for(const eol of ['\n','\r\n']){
      const source=(JSON.stringify(expected,null,4)+'\n').replace(/\n/g,eol);
      assert.strictEqual(TestHelper.cleanNormalizationExpectedEvent(actual,source),source);
    }
  });
});
