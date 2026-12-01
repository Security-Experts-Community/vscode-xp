import * as assert from 'assert';

import { HostPathOutputChannel } from '../../tools/hostPathOutputChannel';
import { PathMapper } from '../../tools/pathMapper';

suite('HostPathOutputChannel', () => {
  const mapper = new PathMapper({
    workspaceHostPath: '/Users/alice/Work/knowledgebase',
    workspaceContainerPath: '/workspaces/knowledgebase'
  });

  test('maps a path split between output chunks', () => {
    let shown = '';
    const output = new HostPathOutputChannel({ append: (value) => (shown += value) }, mapper);

    output.append('Actual events: /workspaces/know');
    output.append('ledgebase/tmp/test_conds_1_events.txt\nTest end');
    output.flush();

    assert.strictEqual(
      shown,
      'Actual events: /Users/alice/Work/knowledgebase/tmp/test_conds_1_events.txt\nTest end'
    );
  });
});
