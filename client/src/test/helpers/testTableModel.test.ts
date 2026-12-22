import * as assert from 'assert';
import {
  addTestTable, isBlockingTestTableIssue, parseTestTables, readTestTableNumber, removeTestTable, TestTableSchema,
  updateTestTable, validateTestTables
} from '../../helpers/testTableModel';

suite('Lossless test table model', () => {
  test('multiple tables are added into one JSON directive per phase, not duplicate SDK inputs', () => {
    const original = '# header\ntable_list { "First": [{"value":"keep"}] }\nexpect 1 {}\nexpect table_list {"First":[{"value":"keep"}]}\n';
    const input = addTestTable(original, 'input', 'Second', [{ value: 'independent' }]);
    const both = addTestTable(input, 'expectation', 'Second', [{ value: 'independent' }]);
    const parsed = parseTestTables(both);
    assert.strictEqual(parsed.blocks.length, 2);
    assert.deepStrictEqual(Object.keys(parsed.blocks[0].tables), ['First', 'Second']);
    assert.deepStrictEqual(Object.keys(parsed.blocks[1].tables), ['First', 'Second']);
    assert.ok(both.includes('"First": [{"value":"keep"}] '));
    const removed = removeTestTable(both, 0, 'Second');
    assert.deepStrictEqual(parseTestTables(removed).blocks[0].tables, { First: [{ value: 'keep' }] });
    assert.strictEqual(addTestTable('table_list {}\nexpect 1 {}', 'input', 'Empty'), 'table_list {"Empty":[]}\nexpect 1 {}');
    assert.throws(() => addTestTable('table_list custom_mode\nexpect 1 {}', 'input', 'New'), /unsupported-table-directive/);
  });
  test('numeric cell input never silently rounds a freshly typed value', () => {
    for (const literal of ['9007199254740993', '0.1234567890123456789', '1e400', '1e-400', '', '0x10']) {
      assert.strictEqual(readTestTableNumber(literal), literal);
    }
    assert.strictEqual(readTestTableNumber('0'), 0);
    assert.strictEqual(readTestTableNumber('1e2'), 100);
    assert.strictEqual(readTestTableNumber(' 12.5 '), 12.5);
  });
  const schema: TestTableSchema = { name: 'T', columns: [
    { name: 'key', type: 'String', nullable: false },
    { name: 'count', type: 'Number', nullable: false },
    { name: 'optional', type: 'String', nullable: true },
    { name: 'complex_key', type: 'composite', nullable: false, primaryKey: true }
  ] };

  test('parses real input/expectation directives, BOM, Unicode and escaped JSON braces', () => {
    const code = '\uFEFF# 😀 table_list {"Fake":[]}\r\n' +
      'table_list default # standard setup\r\n' +
      'table_list {\r\n "T": [{"key":"😀 \\\" } {", "count": 1}]\r\n} # keep\r\n' +
      '{"message":"table_list {\\\"Fake\\\":[]}"}\r\n' +
      'expect table_list {"T":[{"key":"x"}]}\r\n';
    const parsed = parseTestTables(code);
    assert.deepStrictEqual(parsed.issues, []);
    assert.strictEqual(parsed.blocks.length, 2);
    assert.deepStrictEqual(parsed.blocks.map(block => block.phase), ['input', 'expectation']);
    for (const block of parsed.blocks) assert.deepStrictEqual(JSON.parse(code.slice(block.jsonStart, block.jsonEnd)), block.tables);
    assert.ok(code.slice(parsed.blocks[0].start, parsed.blocks[0].end).startsWith('table_list'));
  });

  test('comments and multiline quoted content cannot create fake directives', () => {
    const parsed = parseTestTables('# expect table_list {"No":[]}\n"opaque\ntable_list {\"No\":[]}\n"\ntable_list {}');
    assert.strictEqual(parsed.blocks.length, 1);
    assert.deepStrictEqual(parsed.blocks[0].tables, {});
  });

  test('canonical defaults are silent while unsupported DSL and malformed JSON are explicit', () => {
    assert.deepStrictEqual(parseTestTables('table_list default\ntable_list {}').issues, []);
    assert.strictEqual(parseTestTables('table_list custom_mode').issues[0].code, 'unsupported-table-directive');
    assert.strictEqual(parseTestTables('table_list {"T": [}').issues[0].code, 'invalid-json');
    assert.strictEqual(parseTestTables('table_list {"T": null}').issues[0].code, 'invalid-table-rows');
    assert.strictEqual(parseTestTables('table_list {"T": [], "T": []}').issues[0].code, 'duplicate-table-name');
  });

  test('an unchanged table update preserves every original byte', () => {
    const code = '\uFEFF# before\r\ntable_list { "T" : [ { "count":1, "key":"x" } ] } # after\r\nexpect not {}\r\n';
    assert.strictEqual(updateTestTable(code, 0, 'T', [{ key: 'x', count: 1 }]), code);
    assert.strictEqual(addTestTable(code, 'input', 'T', [{ key: 'x', count: 1 }]), code);
  });

  test('editing/renaming one table does not rewrite its neighbors or unrelated assertions', () => {
    const code = '# before\ntable_list { "A": [ {"keep": 2} ], "T" : [] } # after\nexpect not {"x":1}\n';
    const changed = updateTestTable(code, 0, 'T', [{ key: 'value' }], 'Renamed');
    assert.strictEqual(changed, code.replace('"T" : []', '"Renamed" : [{"key":"value"}]'));
    assert.throws(() => updateTestTable(code, 0, 'T', [], 'A'), /table-already-exists/);
    assert.throws(() => updateTestTable(code, 3, 'T', []), /table-block-not-found/);
  });

  test('removes first, middle and last properties without damaging neighboring JSON', () => {
    const code = 'table_list {"A": [], "B": [], "C": []} # retained';
    for (const name of ['A', 'B', 'C']) {
      const changed = removeTestTable(code, 0, name);
      assert.ok(changed.endsWith('# retained'));
      assert.deepStrictEqual(Object.keys(parseTestTables(changed).blocks[0].tables), ['A', 'B', 'C'].filter(value => value !== name));
    }
    assert.strictEqual(removeTestTable('# before\ntable_list {"T":[]} # after\nexpect 1 {}', 0, 'T'), '# before\n # after\nexpect 1 {}');
  });

  test('add respects phase, newline convention, BOM and opaque instructions', () => {
    const code = '\uFEFF# header\r\ntable_list default\r\n{"value":1}\r\nexpect 1 {}\r\n';
    const input = addTestTable(code, 'input', 'T');
    assert.strictEqual(input, code.replace('{"value":1}', 'table_list {"T":[]}\r\n{"value":1}'));
    const expected = addTestTable(input, 'expectation', 'T', [{ key: 'x' }]);
    assert.ok(expected.endsWith('expect table_list {"T":[{"key":"x"}]}\r\n'));
    assert.throws(() => addTestTable('table_list custom_mode\n', 'input', 'Added'), /unsupported-table-directive/);
  });

  test('mutation rejects non-JSON row values instead of silently replacing them', () => {
    for (const rows of [[{ key: undefined }], [{ key: NaN }], [{ key: Infinity }], [{ key: Number.MAX_SAFE_INTEGER + 1 }], new Array(1)]) assert.throws(() => addTestTable('', 'input', 'T', rows), /invalid-table-rows/);
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    assert.throws(() => addTestTable('', 'input', 'T', [cyclic]), /invalid-table-rows/);
  });

  test('unsafe, overflowing and precision-losing source numbers remain opaque without rewriting siblings', () => {
    for (const number of ['9007199254740993', '1e400', '1e-400', '0.10000000000000001', '9007199254740991.1']) {
      const original = '# Keep exact literal\r\ntable_list {"T":[{"key":"before","id":' + number + '}]} # untouched\r\n';
      const parsed = parseTestTables(original);
      assert.deepStrictEqual(parsed.blocks, [], number);
      assert.strictEqual(parsed.issues[0].code, 'unsupported-table-directive', number);
      assert.ok(!parsed.issues.some(isBlockingTestTableIssue));
      const source = original + 'table_list {"Other":[{"key":"before"}]}';
      const changed = updateTestTable(source, 0, 'Other', [{ key: 'after' }]);
      assert.ok(changed.startsWith(original), number);
      assert.ok(changed.endsWith('table_list {"Other":[{"key":"after"}]}'));
    }
  });

  test('safe numeric spelling changes and numeric-looking strings do not make tables opaque', () => {
    const source = 'table_list {"T":[{"count":1e2,"fraction":0.25,"zero":0.0,"id":"9007199254740993"}]}';
    assert.deepStrictEqual(parseTestTables(source).issues, []);
    assert.strictEqual(parseTestTables(source).blocks.length, 1);
  });

  test('only input rows require omitted non-nullable physical columns', () => {
    const input = validateTestTables('table_list {"T":[{"key":"x"}]}', [schema]);
    assert.deepStrictEqual(input.map(issue => [issue.code, issue.column]), [['required-column', 'count']]);
    assert.deepStrictEqual(validateTestTables('expect table_list {"T":[{}]}', [schema]), []);
    assert.deepStrictEqual(validateTestTables('table_list {"T":[{"key":"x","count":0}]}', [schema]), []);
  });

  test('explicit null and wrong scalar types remain blocking in both phases', () => {
    for (const prefix of ['table_list', 'expect table_list']) {
      const issues = validateTestTables(`${prefix} {"T":[{"key":null,"count":"1","optional":null}]}`, [schema]);
      assert.deepStrictEqual(issues.map(issue => issue.code), ['null-not-allowed', 'wrong-type']);
      assert.ok(issues.every(isBlockingTestTableIssue));
    }
  });

  test('Datetime uses numeric Unix seconds, Regex remains SDK syntax, reserved columns are optional', () => {
    const types: TestTableSchema = { name: 'T', columns: [
      { name: 'time', type: 'Datetime', nullable: false }, { name: 'pattern', type: 'Regex', nullable: false }
    ] };
    assert.deepStrictEqual(validateTestTables('table_list {"T":[{"time":1657641341,"pattern":"(?i)^x","_id":1,"_last_changed":0}]}', [types]), []);
    const issue = validateTestTables('expect table_list {"T":[{"time":"2026-01-01T00:00:00Z"}]}', [types])[0];
    assert.strictEqual(issue.code, 'unsupported-datetime-format');
    assert.strictEqual(isBlockingTestTableIssue(issue), false);
  });

  test('the DateTime spelling used by real KB tables follows Datetime validation without changing the schema', () => {
    const alias: TestTableSchema = { name: 'T', columns: [{ name: 'time', type: 'DateTime', nullable: false }] };
    assert.deepStrictEqual(validateTestTables('table_list {"T":[{"time":1657641341}]}', [alias]), []);
    assert.strictEqual(validateTestTables('table_list {"T":[{}]}', [alias])[0].code, 'required-column');
    assert.strictEqual(validateTestTables('expect table_list {"T":[{"time":true}]}', [alias])[0].code, 'wrong-type');
    assert.strictEqual(validateTestTables('expect table_list {"T":[{"time":"2026-01-01"}]}', [alias])[0].code, 'unsupported-datetime-format');
    assert.strictEqual(alias.columns[0].type, 'DateTime');
  });

  test('unsupported types, virtual values and unknown schema/columns warn without guessing', () => {
    const unsupported = { name: 'T', columns: [{ name: 'ip', type: 'IPv4', nullable: false }, ...schema.columns] };
    const issues = validateTestTables('expect table_list {"T":[{"complex_key":"opaque","extra":1}]}', [unsupported]);
    assert.deepStrictEqual(issues.map(issue => issue.code), ['unsupported-column-type', 'unsupported-virtual-column', 'unknown-column']);
    assert.ok(!issues.some(isBlockingTestTableIssue));
    assert.strictEqual(validateTestTables('table_list {"T":[]}', [])[0].code, 'unknown-schema');
    assert.strictEqual(validateTestTables('table_list {"T":[]}', [schema, schema])[0].code, 'ambiguous-schema');
  });
});
