import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { HostPathOutputChannel } from '../../tools/hostPathOutputChannel';
import { PathMapper } from '../../tools/pathMapper';

suite('HostPathOutputChannel', () => {
  const workspaceHostPath = path.join(fs.realpathSync.native(os.tmpdir()), 'xp-output-channel');
  const mapper = new PathMapper({
    workspaceHostPath,
    workspaceContainerPath: '/workspaces/knowledgebase'
  });

  test('maps a path split between output chunks', () => {
    let shown = '';
    const output = new HostPathOutputChannel({ append: (value) => (shown += value) }, mapper);

    output.append('Actual events: /workspaces/know');
    assert.strictEqual(shown, '');
    output.append('ledgebase/tmp/test_conds_1_events.txt\nTest end');
    output.flush();

    const expectedPath = path.join(workspaceHostPath, 'tmp', 'test_conds_1_events.txt');
    assert.strictEqual(
      shown.replace(
        /^(Actual events: )([^\r\n]+)/,
        (_line, prefix: string, filePath: string) => prefix + path.normalize(filePath)
      ),
      `Actual events: ${expectedPath}\nTest end`
    );
  });
});
