import * as assert from 'assert';

import { PathMapper } from '../../tools/pathMapper';

suite('PathMapper', () => {
  test('maps host paths to container paths', () => {
    const mapper = new PathMapper({
      workspaceHostPath: '/Users/alice/Work/knowledgebase',
      workspaceContainerPath: '/workspaces/knowledgebase'
    });

    assert.strictEqual(
      mapper.hostToContainer('/Users/alice/Work/knowledgebase/packages/demo/rule.co'),
      '/workspaces/knowledgebase/packages/demo/rule.co'
    );
  });

  test('maps container paths to host paths', () => {
    const mapper = new PathMapper({
      workspaceHostPath: '/Users/alice/Work/knowledgebase',
      workspaceContainerPath: '/workspaces/knowledgebase'
    });

    assert.strictEqual(
      mapper.containerToHost('/workspaces/knowledgebase/packages/demo/rule.co'),
      '/Users/alice/Work/knowledgebase/packages/demo/rule.co'
    );
  });

  test('maps --name=/path arguments', () => {
    const mapper = new PathMapper({
      workspaceHostPath: '/Users/alice/Work/knowledgebase',
      workspaceContainerPath: '/workspaces/knowledgebase'
    });

    assert.strictEqual(
      mapper.mapCommandArgument(
        '--schema=/Users/alice/Work/knowledgebase/tmp/xp-output/schema.json'
      ),
      '--schema=/workspaces/knowledgebase/tmp/xp-output/schema.json'
    );
  });

  test('does not map non-path command arguments', () => {
    const mapper = new PathMapper({
      workspaceHostPath: '/Users/alice/Work/knowledgebase',
      workspaceContainerPath: '/workspaces/knowledgebase'
    });

    assert.strictEqual(mapper.mapCommandArgument('main'), 'main');
    assert.strictEqual(mapper.mapCommandArgument('--lang'), '--lang');
  });

  test('maps container paths in text to host paths', () => {
    const mapper = new PathMapper({
      workspaceHostPath: '/Users/alice/Work/knowledgebase',
      workspaceContainerPath: '/workspaces/knowledgebase'
    });

    assert.strictEqual(
      mapper.mapTextToHost(
        'TEST_PIPELINE :: Detailed report: /workspaces/knowledgebase/tmp/xp-output/reports/tests/test_conds_4_result.txt\n' +
          'TEST_PIPELINE :: Temporary directory: /workspaces/knowledgebase\n'
      ),
      'TEST_PIPELINE :: Detailed report: /Users/alice/Work/knowledgebase/tmp/xp-output/reports/tests/test_conds_4_result.txt\n' +
        'TEST_PIPELINE :: Temporary directory: /Users/alice/Work/knowledgebase\n'
    );
  });

  test('does not map container path prefix of another directory in text', () => {
    const mapper = new PathMapper({
      workspaceHostPath: '/Users/alice/Work/knowledgebase',
      workspaceContainerPath: '/workspaces/knowledgebase'
    });

    assert.strictEqual(
      mapper.mapTextToHost('/workspaces/knowledgebase2/rule.co'),
      '/workspaces/knowledgebase2/rule.co'
    );
  });

  test('does not map container path found in the middle of another path in text', () => {
    const mapper = new PathMapper({
      workspaceHostPath: '/Users/alice/Work/knowledgebase',
      workspaceContainerPath: '/workspaces/knowledgebase'
    });

    assert.strictEqual(
      mapper.mapTextToHost('/home/alice/workspaces/knowledgebase/rule.co'),
      '/home/alice/workspaces/knowledgebase/rule.co'
    );
  });

  test('maps nested container path in text by the most specific mapping', () => {
    const mapper = new PathMapper({
      workspaceHostPath: '/Users/alice/Work/knowledgebase',
      workspaceContainerPath: '/workspaces/knowledgebase',
      extraMappings: [
        {
          hostPath: '/Users/alice/xp-output',
          containerPath: '/workspaces/knowledgebase/tmp/xp-output'
        }
      ]
    });

    assert.strictEqual(
      mapper.mapTextToHost('Temporary directory: /workspaces/knowledgebase/tmp/xp-output/guid'),
      'Temporary directory: /Users/alice/xp-output/guid'
    );
  });

  test('leaves text unchanged without mappings', () => {
    const mapper = new PathMapper({});

    assert.strictEqual(
      mapper.mapTextToHost('Test end: /workspaces/knowledgebase'),
      'Test end: /workspaces/knowledgebase'
    );
  });

  test('reports missing mapping', () => {
    const mapper = new PathMapper({});
    const validation = mapper.validateMapping();

    assert.strictEqual(validation.isValid, false);
    assert.ok(validation.message.includes('workspaceHostPath'));
  });
});
