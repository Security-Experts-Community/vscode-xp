import * as assert from 'assert';
import type { ReplayCaseResult } from '../../models/diagnostics/sdkTestReplay';
import { summarizeTestResult, prettyTestResultCode } from '../../models/tests/testResultPresentation';

suite('Semantic saved test result presentation', () => {
  const sample = (change: Partial<ReplayCaseResult> = {}): ReplayCaseResult => ({
    rulePath: 'C:/kb/packages/sample/correlation_rules/Owner/rule.co',
    testPath: 'C:/kb/packages/sample/correlation_rules/Owner/tests/test_conds_1.tc',
    kind: 'integration', status: 'failed', inputHash: 'fixture',
    expected: 'expect 1 {"correlation_name":"Owner","reason":"before"}',
    actualEvents: [{ correlation_name: 'Owner', reason: 'after', uuid: 'volatile', system_id: 'volatile' }],
    ...change
  });

  test('passed, cancelled and execution-error statuses take priority over SDK words or candidate differences', () => {
    for (const status of ['passed', 'cancelled', 'error'] as const) {
      const summary = summarizeTestResult(sample({ status, output: 'Different:\nreason: "before" => "after"' }));
      assert.strictEqual(summary.kind, status === 'error' ? 'error' : status);
      assert.deepStrictEqual(summary.fields, []);
      assert.strictEqual(summary.fieldCount, 0);
    }
  });

  test('Expect 1 got 0 is a failed field assertion, not a missing emit, when a same-owner candidate exists', () => {
    const summary = summarizeTestResult(sample({
      error: 'Browse only: old result has no freshness binding',
      output: 'The expected results for the events were not obtained.\nExpect 1, got 0 for\n'+
        '{"correlation_name":"Owner","reason":"before"}\nEvent {"correlation_name":"Owner","reason":"after"}:\n'+
        'Different:\nreason: "before" => "after"'
    }));
    assert.strictEqual(summary.kind, 'differences');
    assert.deepStrictEqual(summary.fields, [{ field: 'reason', before: '"before"', after: '"after"' }]);
    assert.strictEqual(summary.expectedCount, 1);
    assert.strictEqual(summary.actualCount, 0, 'SDK matched-count zero is retained, but is not emit-count zero');
  });

  test('passing tests warn about unasserted fields without reclassifying the SDK outcome as failed', () => {
    for (const kind of ['normalization', 'correlation-unit', 'integration'] as const) {
      const value = { correlation_name: 'Owner', reason: 'before', datafield1: 'new',
        _applied_enrichment_rules: ['ESC_Correlation_Enrichment'], system_id: 'runtime',
        'subject.process.system_id': 'runtime', uuid: 'runtime' };
      const result = sample({ kind, status: 'passed', expected: kind === 'normalization' ?
        '{"correlation_name":"Owner","reason":"before"}' : 'expect 1 {"correlation_name":"Owner","reason":"before"}',
        actualEvents: [value] });
      const summary = summarizeTestResult(result);
      assert.strictEqual(result.status, 'passed');
      assert.strictEqual(summary.kind, 'warning');
      assert.deepStrictEqual(summary.fields, [{ field: 'datafield1', before: '<missing>', after: '"new"' }]);
    }
  });

  test('an expected drop passes without a warning about the discarded event payload', () => {
    const result = sample({
      rulePath: 'C:/kb/packages/sample/enrichment_rules/Filter/rule.en',
      status: 'passed',
      expected: 'expect 1 {"correlation_name":"Owner","_dropped":true}',
      actualEvents: [
        { action: 'start' },
        { correlation_name: 'Owner', _dropped: true, action: 'start', 'alert.key': 'extra' }
      ]
    });
    assert.deepStrictEqual(summarizeTestResult(result), { kind: 'passed', fields: [], fieldCount: 0 });
    const unassertedDrop = summarizeTestResult({ ...result, expected: 'expect 1 {"correlation_name":"Owner"}' });
    assert.strictEqual(unassertedDrop.kind, 'warning');
    assert.ok(unassertedDrop.fields.some(field => field.field === '_dropped'));
  });

  test('drop tests still report mismatches in asserted fields and a missing drop', () => {
    const expected = 'expect 1 {"correlation_name":"Owner","_dropped":true,"reason":"before"}';
    const actual = { correlation_name: 'Owner', _dropped: true, reason: 'after', action: 'start' };
    const result = sample({ expected, actualEvents: [actual] });
    assert.deepStrictEqual(summarizeTestResult(result).fields,
      [{ field: 'reason', before: '"before"', after: '"after"' }]);

    const notDropped = sample({ expected, actualEvents: [{ ...actual, _dropped: false, reason: 'before' }] });
    const summary = summarizeTestResult(notDropped);
    assert.strictEqual(summary.kind, 'differences');
    assert.ok(summary.fields.some(field => field.field === '_dropped' && field.before === 'true' && field.after === 'false'));
  });

  test('authored _rule metadata is ignored without hiding real business-field differences or additions', () => {
    for (const kind of ['normalization', 'correlation-unit', 'integration'] as const) {
      const expected = { correlation_name: 'Owner', reason: 'before', _rule: 'authored metadata' };
      for (const metadata of [{}, { _rule: 'runtime metadata' }]) {
        const actual = { correlation_name: 'Owner', reason: 'before', ...metadata };
        const result = sample({ kind, status: 'passed', expected: (kind === 'normalization' ? '' : 'expect 1 ') +
          JSON.stringify(expected), actualEvents: [actual] });
        assert.strictEqual(summarizeTestResult(result).kind, 'passed');
        const warning = summarizeTestResult({ ...result, actualEvents: [{ ...actual, extra: 'allowed' }] });
        assert.strictEqual(warning.kind, 'warning');
        assert.deepStrictEqual(warning.fields, [{ field: 'extra', before: '<missing>', after: '"allowed"' }]);
        const failed = summarizeTestResult({ ...result, status: 'failed', actualEvents: [{ ...actual, reason: 'after' }] });
        assert.strictEqual(failed.kind, 'differences');
        assert.deepStrictEqual(failed.fields, [{ field: 'reason', before: '"before"', after: '"after"' }]);
      }
    }
  });

  test('_rule filtering never upgrades a failed SDK assertion or hides count, ambiguity and no-event failures', () => {
    const result = sample({ expected: 'expect 1 {"correlation_name":"Owner","_rule":"authored"}',
      actualEvents: [{ correlation_name: 'Owner' }], output: 'Different:\n_rule: "authored" => <missing>' });
    assert.strictEqual(summarizeTestResult(result).kind, 'assertion');
    assert.deepStrictEqual(summarizeTestResult(result).fields, []);
    assert.strictEqual(summarizeTestResult({ ...result, output: 'Expect 1, got 2' }).reason, 'count-mismatch');
    assert.strictEqual(summarizeTestResult({ ...result, actualEvents: [{ correlation_name: 'Owner' },
      { correlation_name: 'Owner' }] }).reason, 'ambiguous-events');
    assert.strictEqual(summarizeTestResult({ ...result, actualEvents: [], output: '' }).kind, 'no-event');
    assert.strictEqual(summarizeTestResult({ ...result, status: 'error' }).kind, 'error');
    const report = summarizeTestResult({ ...result, actualEvents: [], output:
      'Different:\n_rule: "authored" => <missing>\nevent_src.rule: "before" => "after"' });
    assert.deepStrictEqual(report.fields, [{ field: 'event_src.rule', before: '"before"', after: '"after"' }]);
  });

  test('integration enrichment label order is neither a new-field warning nor an added diff, while unit label coverage remains', () => {
    for (const labels of ['pre_whitelisted_1|CheckWL_NAD_Alert', 'CheckWL_NAD_Alert|pre_whitelisted_1']) {
      const result=sample({rulePath:'C:/kb/packages/E/rule.en',status:'passed',expected:'expect 1 {"action":"login"}',
        actualEvents:[{action:'login',labels}]});
      assert.strictEqual(summarizeTestResult(result).kind,'passed');
      assert.deepStrictEqual(summarizeTestResult({...result,actualEvents:[{action:'login',labels,datafield1:'new'}]}).fields,
        [{field:'datafield1',before:'<missing>',after:'"new"'}]);
      assert.deepStrictEqual(summarizeTestResult({...result,status:'failed',actualEvents:[{action:'logout',labels}]}).fields,
        [{field:'action',before:'"login"',after:'"logout"'}]);
      const unit=summarizeTestResult({...result,kind:'correlation-unit'});
      assert.strictEqual(unit.kind,'warning');assert.strictEqual(unit.fields[0].field,'labels');
    }
  });

  test('an explicitly asserted labels mismatch stays a real failed assertion until the user replaces it', () => {
    const result=sample({rulePath:'C:/kb/packages/E/rule.en',expected:'expect 1 {"action":"login","labels":"before"}',
      actualEvents:[{action:'login',labels:'after'}]});
    assert.notStrictEqual(summarizeTestResult(result).kind,'passed');
    assert.deepStrictEqual(summarizeTestResult(result).fields,[{field:'labels',before:'"before"',after:'"after"'}]);
    assert.strictEqual(result.status,'failed');
    assert.strictEqual(summarizeTestResult({...result,status:'passed',actualEvents:[{action:'login',labels:'before'}]}).kind,'passed');
  });

  test('normalization appendix host aliases do not become new-field warnings, unlike integration output', () => {
    const expected = { id: 'NF', 'src.ip': '192.0.2.10', 'event_src.hostname': 'iam.amazonaws.com' };
    const actual = { ...expected, 'src.host': expected['src.ip'], 'event_src.host': expected['event_src.hostname'] };
    const normalization = sample({ kind: 'normalization', status: 'passed', rulePath: 'C:/kb/N/formula.xp',
      expected: JSON.stringify(expected), actualEvents: [actual] });
    assert.strictEqual(summarizeTestResult(normalization).kind, 'passed');
    const domain = summarizeTestResult({ ...normalization, actualEvents: [{ ...actual, datafield1: 'new' }] });
    assert.deepStrictEqual(domain.fields, [{ field: 'datafield1', before: '<missing>', after: '"new"' }]);
    const integration = summarizeTestResult(sample({ status: 'passed', expected: 'expect 1 ' + JSON.stringify(expected),
      actualEvents: [{ ...actual, correlation_name: 'Owner' }] }));
    assert.ok(integration.fields.some(field => field.field === 'src.host'));
    assert.ok(integration.fields.some(field => field.field === 'event_src.host'));
    assert.deepStrictEqual(actual, { ...expected, 'src.host': '192.0.2.10', 'event_src.host': 'iam.amazonaws.com' });
  });

  test('a normalization event without a valid mandatory status warns without changing outcome or Replace scope', () => {
    const nf = (actual: Record<string, unknown>, status: 'passed' | 'failed' = 'passed') => summarizeTestResult(sample({
      kind: 'normalization', status, rulePath: 'C:/kb/packages/N/formula.xp', expected: '{"id":"NF","action":"start"}',
      actualEvents: [{ id: 'NF', ...actual }] }));
    const missing = nf({ action: 'start' });
    assert.strictEqual(missing.kind, 'passed');
    assert.strictEqual(missing.statusIssue, 'missing');
    assert.deepStrictEqual(missing.fields, [], 'status must not be offered as an expectation to Replace');
    for (const blank of [null, '', '  ']) assert.strictEqual(nf({ action: 'start', status: blank }).statusIssue, 'missing');
    const invalid = nf({ action: 'start', status: 'Success' });
    assert.strictEqual(invalid.statusIssue, 'invalid');
    assert.strictEqual(invalid.statusValue, '"Success"');
    assert.strictEqual(nf({ action: 'stop' }, 'failed').statusIssue, 'missing', 'a failed expectation still reports the rule contract');
    for (const ok of ['success', 'failure', 'ongoing']) assert.strictEqual(nf({ action: 'start', status: ok }).statusIssue, undefined);
    const correlation = summarizeTestResult(sample({ status: 'passed', expected: 'expect 1 {"correlation_name":"Owner"}',
      actualEvents: [{ correlation_name: 'Owner' }] }));
    assert.strictEqual(correlation.statusIssue, undefined, 'only normalizations carry the mandatory status contract');
    const ambiguous = summarizeTestResult(sample({ kind: 'normalization', status: 'passed', expected: '{"id":"NF"}',
      actualEvents: [{ id: 'NF' }, { id: 'NF' }] }));
    assert.strictEqual(ambiguous.statusIssue, undefined, 'no single event, no guess');
    assert.strictEqual(summarizeTestResult(sample({ kind: 'normalization', status: 'error', actualEvents: [{ id: 'NF' }] })).statusIssue, undefined);
  });

  test('ambiguous passing emits and negative/table assertions never advertise automatic additions', () => {
    assert.strictEqual(summarizeTestResult(sample({status:'passed',actualEvents:[
      {correlation_name:'Owner', extra:1},{correlation_name:'Owner',extra:2}]})).kind,'passed');
    assert.strictEqual(summarizeTestResult(sample({status:'passed',expected:'expect not {}'})).kind,'passed');
  });

  test('passed field coverage uses the saved actual event without rescanning a potentially large SDK log', () => {
    const result=sample({status:'passed',actualEvents:[{correlation_name:'Owner',reason:'before',extra:1}]});
    Object.defineProperty(result,'output',{get(){throw new Error('Unnecessary SDK log scan');}});
    assert.strictEqual(summarizeTestResult(result).kind,'warning');
  });
  test('explicit all-fields inspection reveals every field and value without changing outcome or candidate selection', () => {
    const expected=Object.fromEntries(Array.from({length:75},(_,index)=>['field'+index,'old']));
    const actual={...Object.fromEntries(Object.keys(expected).map(key=>[key,'new'])),field0:'x'.repeat(6000)};
    const result=sample({kind:'normalization',expected:JSON.stringify(expected),actualEvents:[actual]});
    const compact=summarizeTestResult(result),full=summarizeTestResult(result,{allFields:true});
    assert.strictEqual(compact.fields.length,50);assert.strictEqual(compact.truncated,true);
    assert.strictEqual(full.fields.length,75);assert.strictEqual(full.truncated,undefined);
    assert.strictEqual(full.fields[0].after,JSON.stringify(actual.field0));assert.strictEqual(result.status,'failed');
  });

  test('an explicitly marked Event candidate remains useful when SDK produced no separate actual-events file', () => {
    const summary = summarizeTestResult(sample({ actualEvents: [], output:
      'TEST_PIPELINE :: Expect 1, got 0 for\nTEST_PIPELINE :: {"correlation_name":"Owner","reason":"before"}\n'+
      'TEST_PIPELINE :: Event {\nTEST_PIPELINE ::   "correlation_name":"Owner",\nTEST_PIPELINE ::   "reason":"after"\nTEST_PIPELINE :: }:\n'+
      'TEST_PIPELINE :: Different:\nTEST_PIPELINE :: reason: "before" => "after"'
    }));
    assert.strictEqual(summary.kind, 'differences');
    assert.strictEqual(summary.fields[0].after, '"after"');
  });

  test('expected JSON or normalized pipeline inputs cannot masquerade as actual candidate events', () => {
    const summary = summarizeTestResult(sample({ actualEvents: [], output:
      'Expect 1, got 0 for\n{"correlation_name":"Owner","reason":"before"}\n'+
      '[FromNormalizer] {"correlation_name":"Owner","reason":"after"}\nGot no resulting events'
    }));
    assert.strictEqual(summary.kind, 'no-event');
    assert.strictEqual(summary.reason, 'event-not-produced');
  });

  test('one normalization JSON compares only asserted fields, ignoring extra volatile output fields', () => {
    const summary = summarizeTestResult(sample({ kind: 'normalization', rulePath: 'C:/kb/packages/N/formula.xp',
      expected: '{"id":"NF","subject.account.name":"Before","optional":null}',
      actualEvents: [{ id: 'NF', 'subject.account.name': 'after', optional: null, system_id: 'extra',
        uuid: 'extra', unassertedLargeNumber: Number.MAX_SAFE_INTEGER + 1 }]
    }));
    assert.strictEqual(summary.kind, 'differences');
    assert.deepStrictEqual(summary.fields, [{ field: 'subject.account.name', before: '"Before"', after: '"after"' },
      { field: 'unassertedLargeNumber', before: '<missing>', after: '<unsafe number>' }]);
  });

  test('missing, explicit null, string null and undefined remain visibly distinct', () => {
    const summary = summarizeTestResult(sample({ kind: 'normalization', expected: '{"absent":null,"nil":"null","undef":null}',
      actualEvents: [{ nil: null, undef: undefined }]
    }));
    assert.deepStrictEqual(summary.fields, [
      { field: 'absent', before: 'null', after: '<missing>' },
      { field: 'nil', before: '"null"', after: 'null' },
      { field: 'undef', before: 'null', after: '<undefined>' }
    ]);
  });

  test('an absent expected owner is no-event even when unrelated downstream events exist', () => {
    const summary = summarizeTestResult(sample({ actualEvents: [{ correlation_name: 'Other', reason: 'after' }] }));
    assert.strictEqual(summary.kind, 'no-event');
    assert.deepStrictEqual(summary.fields, []);
  });

  test('explicit owner selectors and Windows owner fallback select one owner, never a closest-scoring event', () => {
    const windows = sample({ rulePath: 'C:\\kb\\packages\\P\\correlation_rules\\Owner\\rule.co', expected: 'expect 1 {"reason":"before"}',
      actualEvents: [{ correlation_name: 'Other', reason: 'before' }, { correlation_name: 'Owner', reason: 'after' }] });
    assert.strictEqual(summarizeTestResult(windows).kind, 'differences');
    for (const selector of ['event_src.rule', 'aggregation_name']) {
      assert.strictEqual(summarizeTestResult(sample({ expected: `expect 1 {"${selector}":"Chosen","reason":"before"}`,
        actualEvents: [{ [selector]: 'Other', reason: 'before' }, { [selector]: 'Chosen', reason: 'after' }]
      })).kind, 'differences');
    }
  });

  test('two same-owner candidates require manual review even if one is a much closer match', () => {
    const summary = summarizeTestResult(sample({ actualEvents: [
      { correlation_name: 'Owner', reason: 'after' }, { correlation_name: 'Owner', reason: 'before' }
    ] }));
    assert.strictEqual(summary.kind, 'assertion');
    assert.strictEqual(summary.reason, 'ambiguous-events');
  });

  test('stable correlation identity does not hide a changed event_src.rule or select a different owner', () => {
    const summary = summarizeTestResult(sample({
      expected: 'expect 1 {"correlation_name":"Owner","event_src.rule":"old"}',
      actualEvents: [
        { correlation_name: 'Other', 'event_src.rule': 'old' },
        { correlation_name: 'Owner', 'event_src.rule': 'new' }
      ]
    }));
    assert.strictEqual(summary.kind, 'differences');
    assert.deepStrictEqual(summary.fields, [{ field: 'event_src.rule', before: '"old"', after: '"new"' }]);
    assert.strictEqual(summarizeTestResult(sample({
      expected: 'expect 1 {"correlation_name":"Owner","event_src.rule":"old"}',
      actualEvents: [{ correlation_name: 'Other', 'event_src.rule': 'old' }]
    })).kind, 'no-event');
  });

  test('aggregation identity takes priority over a changed event_src.rule when correlation_name is not asserted', () => {
    const summary = summarizeTestResult(sample({
      expected: 'expect 1 {"aggregation_name":"Aggregate","event_src.rule":"old"}',
      actualEvents: [
        { aggregation_name: 'Other', 'event_src.rule': 'old' },
        { aggregation_name: 'Aggregate', 'event_src.rule': 'new' }
      ]
    }));
    assert.strictEqual(summary.kind, 'differences');
    assert.deepStrictEqual(summary.fields, [{ field: 'event_src.rule', before: '"old"', after: '"new"' }]);
  });

  test('negative, any, table and multi-expect assertions never become an automatic field-only classification', () => {
    for (const expected of ['expect not {"reason":"before"}', 'expect 0 {"reason":"before"}',
      'expect any {}', 'expect table_list {"T":[]}',
      'expect 1 {"reason":"before"}\nexpect 1 {"status":"success"}']) {
      const summary = summarizeTestResult(sample({ expected, output: 'Different:\nreason: "before" => "after"' }));
      assert.strictEqual(summary.kind, 'assertion', expected);
      assert.strictEqual(summary.fields.length, 1, 'Explicit SDK differences may be displayed without pretending the whole assertion is field-only');
    }
  });

  test('count mismatches stay manual; a matching candidate is not enough to explain the whole failure', () => {
    for (const change of [{ expected: 'expect 2 {"correlation_name":"Owner"}' },
      { output: 'Expected 2, got 1\nDifferent:\nreason: "before" => "after"' },
      { output: 'Expect 1, got 2' }, { output: 'Expect 1, got 0\nExpected 1, got 0' }]) {
      const summary = summarizeTestResult(sample(change));
      assert.strictEqual(summary.kind, 'assertion');
      assert.strictEqual(summary.reason, 'count-mismatch');
    }
  });

  test('a failed but fully matching asserted event stays an assertion failure, not a fabricated PASS', () => {
    assert.strictEqual(summarizeTestResult(sample({ actualEvents: [{ correlation_name: 'Owner', reason: 'before', extra: true }] })).reason,
      'no-field-differences');
  });

  test('NF failures follow the runner policy: implicit importance is a difference, time and host aliases are not', () => {
    const nf = (expected: string, actual: Record<string, unknown>) => summarizeTestResult(sample({
      kind: 'normalization', rulePath: 'C:/kb/packages/N/formula.xp', expected, actualEvents: [actual] }));
    // The runner compares a missing importance as "info"; the summary used to say "no differences" and Replace refused.
    const importance = nf('{"id":"NF","action":"start","status":"success"}', { id: 'NF', action: 'start', status: 'success', importance: 'low' });
    assert.strictEqual(importance.kind, 'differences');
    assert.deepStrictEqual(importance.fields, [{ field: 'importance', before: '<missing>', after: '"low"' }]);
    // A real difference does not drag in time/recv_time/event_src.host, which the runner never compares.
    const real = nf('{"id":"NF","action":"start","status":"success"}', { id: 'NF', action: 'stop', status: 'success',
      time: '2026-11-09T00:00:00Z', recv_time: '2026-11-09T00:00:01Z', 'event_src.hostname': 'h', 'event_src.host': 'h' });
    assert.deepStrictEqual(real.fields.map(field => field.field).filter(field => ['time', 'recv_time', 'event_src.host'].includes(field)), []);
    assert.ok(real.fields.some(field => field.field === 'action'));
  });

  test('unsafe asserted JSON numbers are not rounded into trustworthy field differences', () => {
    assert.strictEqual(summarizeTestResult(sample({ kind: 'normalization', expected: '{"n":9007199254740993}',
      actualEvents: [{ n: 9007199254740992 }] })).reason, 'unsafe-numbers');
    assert.strictEqual(summarizeTestResult(sample({ kind: 'normalization', expected: '{"n":1}',
      actualEvents: [{ n: Number.MAX_SAFE_INTEGER + 1 }] })).reason, 'unsafe-numbers');
  });

  test('SDK Different values preserve arrows in quoted strings and multiline JSON without splitting on them', () => {
    const summary = summarizeTestResult(sample({ expected: 'expect 2 {}', output:
      'Different:\nsubject.process.cmdline: "a => b" => "c => d"\n'+
      'datafield1: {\n  "token": "=>",\n  "n": 9007199254740993\n} => {\n  "token": "x",\n  "n": 9007199254740995\n}\n\nStatistics:\n'
    }));
    assert.strictEqual(summary.kind, 'assertion');
    assert.deepStrictEqual(summary.fields, [
      { field: 'subject.process.cmdline', before: '"a => b"', after: '"c => d"' },
      { field: 'datafield1', before: '{"token":"=>","n":9007199254740993}', after: '{"token":"x","n":9007199254740995}' }
    ]);
  });

  test('JSON literals containing protocol words are data, not SDK Different/count markers', () => {
    const output = JSON.stringify({ value: 'Different:\nreason: "a" => "b"\nExpect 1, got 0' }, null, 2);
    const summary = summarizeTestResult(sample({ expected: 'expect not {}', output }));
    assert.deepStrictEqual(summary.fields, []);
    assert.strictEqual(summary.expectedCount, undefined);
    assert.strictEqual(summary.actualCount, undefined);
  });

  test('summary transport caps field rows at 50 but retains the total count', () => {
    const before = Object.fromEntries(Array.from({ length: 70 }, (_, index) => ['field' + index, 'old']));
    const after = Object.fromEntries(Object.keys(before).map(field => [field, 'new']));
    const summary = summarizeTestResult(sample({ kind: 'normalization', expected: JSON.stringify(before), actualEvents: [after] }));
    assert.strictEqual(summary.kind, 'differences');
    assert.strictEqual(summary.fields.length, 50);
    assert.strictEqual(summary.fieldCount, 70);
  });

  test('malformed or missing expectations remain manual without leaking long SDK/provenance errors as reasons', () => {
    for (const expected of ['', 'expect 1 {broken', 'sleep 100']) {
      const summary = summarizeTestResult(sample({ expected, error: 'SDK? '.repeat(10000) }));
      assert.strictEqual(summary.kind, 'assertion');
      assert.strictEqual(summary.reason, 'unreadable-expectation');
      assert.ok(summary.reason.length < 250);
    }
  });
});

suite('Lossless test result code display formatting', () => {
  test('formats TC blocks for display while preserving directives, comments and CRLF', () => {
    const source = '# Whitelisting\r\ntable_list default\r\ntable_list {"T":[{"a":null}]} # trailing comment\r\n'+
      'expect not {"correlation_name":"Owner"}\r\n';
    const result = prettyTestResultCode(source);
    assert.ok(result.startsWith('# Whitelisting\r\ntable_list default\r\ntable_list {\r\n'));
    assert.ok(result.includes('} # trailing comment\r\nexpect not {\r\n'));
    assert.ok(result.endsWith('}\r\n'));
    assert.ok(!result.replace(/\r\n/g, '').includes('\n'));
  });

  test('keeps number spellings, duplicate keys and string escaping intact, including unsafe integers', () => {
    const source = 'expect 1 {"large":9007199254740993,"decimal":1.234567890123456789,"e":1e+12,"n":-0,"x":"\\u0041 => b","dup":1,"dup":2}';
    const result = prettyTestResultCode(source);
    for (const literal of ['9007199254740993', '1.234567890123456789', '1e+12', '-0', '"\\u0041 => b"'])
      assert.ok(result.includes(literal), literal);
    assert.strictEqual((result.match(/"dup"/g) || []).length, 2);
    assert.strictEqual(new TestScenarioForTest(result).expected(), new TestScenarioForTest(source).expected());
  });

  test('formats normalization JSONL and standalone arrays without inventing conversions', () => {
    const jsonl = prettyTestResultCode('{"id":"one","value":1}\n{"id":"two","value":null}');
    assert.ok(jsonl.includes('"id": "one"'));
    assert.ok(jsonl.includes('"id": "two"'));
    assert.deepStrictEqual(JSON.parse(prettyTestResultCode('[{"n":1},{"n":2}]')), [{ n: 1 }, { n: 2 }]);
  });

  test('keeps unknown, malformed and oversized/truncated input byte-exact instead of guessing', () => {
    for (const source of ['sleep 100\n# no JSON to reformat', 'expect 1 {"x":', '{not JSON}',
      '# lone comment with { braces }', 'x'.repeat(1024 * 1024 + 1) + '{"x":'])
      assert.strictEqual(prettyTestResultCode(source), source);
  });
});

// Comparing compact tokens, not JSON.parse values, catches accidental loss of overprecision numbers.
class TestScenarioForTest {
  constructor(private readonly source: string) {}
  expected(): string { return this.source.replace(/"(?:[^"\\]|\\[\s\S])*"|\s+/g, token => token[0] === '"' ? token : ''); }
}
