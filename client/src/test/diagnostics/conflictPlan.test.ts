import * as assert from 'assert';
import * as path from 'path';

import {
  buildConflictPlan,
  canonicalEvent,
  conflictHash,
  ProducerCapture
} from '../../models/diagnostics/conflictPlan';

suite('Provenance-bound conflict plans', () => {
  const root = path.resolve('test-repository');
  const capture = (events: Record<string, unknown>[], extra = {}): ProducerCapture => ({
    producerPath: path.join(root, 'formula.xp'),
    samplePath: path.join(root, 'raw_1.txt'),
    inputHash: conflictHash('original raw'),
    events,
    ...extra
  });
  const plan = (
    source: string,
    previous = capture([{ id: 'A', value: 1 }]),
    current = capture([{ id: 'A', value: 2 }])
  ) =>
    buildConflictPlan({
      repositoryRoot: root,
      contextHash: 'context',
      previous: [previous],
      current: [current],
      scenarios: [{ path: path.join(root, 'test_1.sc'), source }]
    });

  test('changes input JSON only, preserving every assertion/table/comment/cardinality', () => {
    const source =
      '# input\r\n{"id":"A","value":1}\r\ntable_list {"name":"T","rows":[{"id":"A","value":1}]}\r\nexpect 2 {"id":"A","value":1}\r\nexpect not {"value":1}\r\n# end\r\n';
    const result = plan(source);
    assert.strictEqual(result.changes.length, 1);
    assert.strictEqual(
      result.changes[0].after,
      source.replace('{"id":"A","value":1}', '{"id":"A","value":2}')
    );
    assert.ok(result.changes[0].diff.includes('-{"id":"A","value":1}'));
    assert.strictEqual(result.changes[0].sourceHash, conflictHash(source));
  });

  test('canonical structural equality permits different JSON property ordering', () => {
    const result = plan('{"value":1,"id":"A"}');
    assert.strictEqual(result.changes.length, 1);
    assert.strictEqual(
      canonicalEvent(JSON.parse(result.changes[0].after)),
      canonicalEvent({ id: 'A', value: 2 })
    );
  });

  test('id/uuid/body alone never establishes provenance', () => {
    assert.strictEqual(plan('{"id":"A"}').changes.length, 0);
    assert.strictEqual(plan('{"id":"A","value":1,"extra":"consumer"}').changes.length, 0);
    assert.strictEqual(
      plan('{"id":"A","value":1,"subject.process.system_id":"different"}').changes.length,
      0
    );
  });

  test('correlation replay UUIDs are not provenance and existing consumer links remain unchanged', () => {
    const old = capture([
      {
        correlation_name: 'Producer',
        value: 1,
        uuid: 'baseline-id',
        subevents: ['baseline-parent']
      }
    ]);
    const next = capture([
      { correlation_name: 'Producer', value: 2, uuid: 'new-run-id', subevents: ['new-run-parent'] }
    ]);
    const result = plan(
      '{"correlation_name":"Producer","value":1,"uuid":"fixture-id","subevents":["fixture-parent"]}',
      old,
      next
    );
    assert.strictEqual(result.changes.length, 1);
    assert.deepStrictEqual(JSON.parse(result.changes[0].after), {
      correlation_name: 'Producer',
      value: 2,
      uuid: 'fixture-id',
      subevents: ['fixture-parent']
    });
    assert.strictEqual(
      plan('{"correlation_name":"Producer","value":999,"uuid":"fixture-id"}', old, next).changes
        .length,
      0
    );
    assert.strictEqual(
      plan('{"correlation_name":"Producer","value":1,"extra":"unproven"}', old, next).changes
        .length,
      0
    );
    assert.strictEqual(
      plan('{"correlation_name":"Producer","value":1}', old, old).changes.length,
      0
    );
  });

  test('missing baseline/current raw hash pair is unfixable', () => {
    const result = plan(
      '{"id":"A","value":1}',
      capture([{ id: 'A', value: 1 }]),
      capture([{ id: 'A', value: 2 }], { inputHash: 'changed raw' })
    );
    assert.strictEqual(result.changes.length, 0);
    assert.deepStrictEqual(result.diagnostics.map((item) => item.code).sort(), [
      'missing-baseline',
      'missing-current',
      'unmapped-input'
    ]);
  });

  test('same previous event from different producers is ambiguous even with same new result', () => {
    const result = buildConflictPlan({
      repositoryRoot: root,
      contextHash: 'context',
      previous: [
        capture([{ id: 'A', value: 1 }]),
        capture([{ id: 'A', value: 1 }], { producerPath: path.join(root, 'other.co') })
      ],
      current: [
        capture([{ id: 'A', value: 2 }]),
        capture([{ id: 'A', value: 2 }], { producerPath: path.join(root, 'other.co') })
      ],
      scenarios: [{ path: path.join(root, 'test_1.sc'), source: '{"id":"A","value":1}' }]
    });
    assert.strictEqual(result.changes.length, 0);
    assert.strictEqual(result.diagnostics[0].code, 'ambiguous-event');
  });

  test('multi-emits without stable identity are rejected, never paired by ordinal', () => {
    const result = plan(
      '{"id":"A","value":1}',
      capture([
        { id: 'A', value: 1 },
        { id: 'A', value: 3 }
      ]),
      capture([
        { id: 'A', value: 2 },
        { id: 'A', value: 4 }
      ])
    );
    assert.strictEqual(result.changes.length, 0);
    assert.strictEqual(result.diagnostics[0].code, 'ambiguous-emits');
  });

  test('multi-emits with explicit stable keys can reorder safely', () => {
    const result = plan(
      '{"id":"A","value":1}',
      capture(
        [
          { id: 'A', value: 1 },
          { id: 'A', value: 3 }
        ],
        { emitKeys: ['one', 'two'] }
      ),
      capture(
        [
          { id: 'A', value: 4 },
          { id: 'A', value: 2 }
        ],
        { emitKeys: ['two', 'one'] }
      )
    );
    assert.strictEqual(result.changes[0].after, '{"id":"A","value":2}');
  });

  test('malformed scenario is a diagnostic, never a partial proposal', () => {
    const result = plan('{"id":"A","value":1}\nexpect 1 {broken}');
    assert.strictEqual(result.changes.length, 0);
    assert.strictEqual(result.diagnostics[0].code, 'invalid-source');
  });

  test('unmapped ID hint is explicit and unrelated inputs do not produce diagnostics', () => {
    const result = plan('{"id":"A","value":999}\n{"id":"unrelated","value":1}');
    assert.strictEqual(result.changes.length, 0);
    assert.strictEqual(result.diagnostics.length, 1);
    assert.strictEqual(result.diagnostics[0].code, 'unmapped-input');
  });

  test('normalization subset shape is preserved, without accepting new fields', () => {
    const previous = capture([
      { id: 'A', status: 'success', nested: { count: 1, hidden: 'old' }, added: false }
    ]);
    const current = capture([
      { id: 'A', status: 'failure', nested: { count: 2, hidden: 'new' }, added: true }
    ]);
    const result = buildConflictPlan({
      repositoryRoot: root,
      contextHash: 'context',
      previous: [previous],
      current: [current],
      scenarios: [],
      normalizationExpectations: [
        {
          path: path.join(root, 'norm_1.js'),
          source: '{\n  "status": "success",\n  "nested": { "count": 1 }\n}\n',
          ...previous
        }
      ]
    });
    assert.strictEqual(result.changes.length, 1);
    assert.deepStrictEqual(JSON.parse(result.changes[0].after), {
      status: 'failure',
      nested: { count: 2 }
    });
    assert.ok(result.changes[0].after.endsWith('\n'));
  });

  test('missing new normalization assertion field cannot be auto-removed', () => {
    const previous = capture([{ id: 'A', value: 1 }]);
    const result = buildConflictPlan({
      repositoryRoot: root,
      contextHash: 'context',
      previous: [previous],
      current: [capture([{ id: 'A' }])],
      scenarios: [],
      normalizationExpectations: [
        { path: path.join(root, 'norm_1.js'), source: '{"value":1}', ...previous }
      ]
    });
    assert.strictEqual(result.changes.length, 0);
    assert.strictEqual(result.diagnostics[0].code, 'missing-field');
  });

  test('unchanged subset assertions do not generate cosmetic replacement proposals', () => {
    const previous = capture([{ id: 'A', value: 1 }]);
    const result = buildConflictPlan({
      repositoryRoot: root,
      contextHash: 'context',
      previous: [previous],
      current: [capture([{ id: 'A', value: 2 }])],
      scenarios: [],
      normalizationExpectations: [
        { path: path.join(root, 'norm_1.js'), source: '{  "id" : "A" }\n', ...previous }
      ]
    });
    assert.strictEqual(result.changes.length, 0);
  });
});
