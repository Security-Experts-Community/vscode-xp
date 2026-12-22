import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { PathMapper } from '../../tools/pathMapper';

suite('PathMapper', () => {
  const tempRoot = fs.realpathSync.native(os.tmpdir());
  const workspaceHostPath = path.join(tempRoot, 'xp-path-mapper', 'knowledgebase');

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
      workspaceHostPath,
      workspaceContainerPath: '/workspaces/knowledgebase'
    });

    assert.strictEqual(
      mapper.containerToHost('/workspaces/knowledgebase/packages/demo/rule.co'),
      path.join(workspaceHostPath, 'packages', 'demo', 'rule.co')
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
      workspaceHostPath,
      workspaceContainerPath: '/workspaces/knowledgebase'
    });

    const mappedOutput = mapper.mapTextToHost(
      'TEST_PIPELINE :: Detailed report: /workspaces/knowledgebase/tmp/xp-output/reports/tests/test_conds_4_result.txt\n' +
        'TEST_PIPELINE :: Temporary directory: /workspaces/knowledgebase\n'
    );
    const reportPath = path.join(
      workspaceHostPath,
      'tmp',
      'xp-output',
      'reports',
      'tests',
      'test_conds_4_result.txt'
    );
    assert.strictEqual(
      mappedOutput.replace(
        /^(TEST_PIPELINE :: Detailed report: )([^\r\n]+)/,
        (_line, prefix: string, filePath: string) => prefix + path.normalize(filePath)
      ),
      `TEST_PIPELINE :: Detailed report: ${reportPath}\n` +
        `TEST_PIPELINE :: Temporary directory: ${workspaceHostPath}\n`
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
    const outputHostPath = path.join(tempRoot, 'xp-path-mapper-output');
    const mapper = new PathMapper({
      workspaceHostPath,
      workspaceContainerPath: '/workspaces/knowledgebase',
      extraMappings: [
        {
          hostPath: outputHostPath,
          containerPath: '/workspaces/knowledgebase/tmp/xp-output'
        }
      ]
    });

    const mappedOutput = mapper.mapTextToHost(
      'Temporary directory: /workspaces/knowledgebase/tmp/xp-output/guid'
    );
    assert.strictEqual(
      mappedOutput.replace(
        /^(Temporary directory: )([^\r\n]+)/,
        (_line, prefix: string, filePath: string) => prefix + path.normalize(filePath)
      ),
      `Temporary directory: ${path.join(outputHostPath, 'guid')}`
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
