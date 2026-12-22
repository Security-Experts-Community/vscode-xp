import * as assert from 'assert';
import * as path from 'path';
import { parseIntegrationBatchOutput } from '../../models/tests/integrationBatchOutput';

suite('Integration batch status without an SDK', () => {
  const root = path.resolve('synthetic-content');
  const scenarios = ['tests/test_conds_1.tc', 'tests/test_conds_2.tc', 'tests/test_conds_3.tc'];
  const records = [
    'Event {"text":"Invalid conds file cannot be parsed: notes.tc"}\nTest SUCCESS',
    'Invalid conds file cannot be parsed: ' + path.join(root, scenarios[1]) + '\nTest FAIL',
    'The expected results for the events were not obtained.\nExpect 2, got 1 for \n{"id":"Example"}\nTest FAIL'
  ];

  for (const [prefix, eol] of [['', '\n'], ['TEST_PIPELINE :: ', '\r\n']]) {
    test('malformed conditions affect one case with ' + (prefix ? 'prefixed CRLF' : 'plain LF') + ' output', () => {
      const output = records.flatMap((record, i) => [
        '[12:00:00] <' + (i + 1) + '/3> Test start: ' + scenarios[i],
        ...record.split('\n'),
        'Detailed report: report' + i + '.txt',
        'Actual events: actual' + i + '.txt',
        '[12:00:01] <' + (i + 1) + '/3> Test end'
      ]).map(line => prefix + line).join(eol);
      const cases = scenarios.map(file => path.join(root, file));
      const result = [...parseIntegrationBatchOutput(output, root, cases, 1).values()];
      assert.deepStrictEqual(result.map(item => item.status), ['passed', 'error', 'failed']);
      assert.ok(result[1].error);
      assert.equal(result[1].files, undefined);
      assert.ok(result[2].files);
      const backendFailure = [...parseIntegrationBatchOutput(output, root, cases, 3).values()];
      assert.deepStrictEqual(backendFailure.map(item => item.status), ['error', 'error', 'error']);
    });
  }
});
