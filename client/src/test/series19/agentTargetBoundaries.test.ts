import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TargetResolver } from '../../agentApi/targetResolver';
import type { WorkspaceIdentity } from '../../agentApi/workspaceIdentity';
import type { Configuration } from '../../models/configuration';

suite('Agent saved target boundaries', () => {
  let root: string;
  let resolver: TargetResolver;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-agent-boundary-'));
    fs.writeFileSync(path.join(root, 'formula.xp'), 'id = "test"');
    const identity = {
      resolveRoot(id?: string) {
        if (id && id !== 'fixture') throw new Error('WORKSPACE_CHANGED');
        return { rootPath: root, rootId: 'fixture', workspacePath: root };
      }
    } as WorkspaceIdentity;
    resolver = new TargetResolver({} as Configuration, identity);
  });
  teardown(() => { fs.rmSync(root, { recursive: true, force: true }); });

  test('resolves a saved rule and refuses a draft or an old root', () => {
    const file = path.join(root, 'formula.xp');
    assert.strictEqual(resolver.resolveExisting({ path: 'formula.xp' }).absolutePath, file);
    assert.strictEqual(resolver.resolveExisting({ path: file, rootId: 'fixture' }).absolutePath, file);
    assert.throws(() => resolver.resolveExisting({ path: file, inputMode: 'draft-snapshot' }), /only saved/);
    assert.throws(() => resolver.resolveExisting({ path: file, rootId: 'stale' }), /WORKSPACE_CHANGED/);
  });

  test('refuses traversal and sibling roots without creating directories', () => {
    for (const candidate of ['../other/formula.xp', path.join(root + '-sibling', 'formula.xp')]) {
      assert.throws(() => resolver.resolveForCreation({ path: candidate }), /outside/);
    }
    const target = resolver.resolveForCreation({ path: 'new/folder/formula.xp' });
    assert.strictEqual(target.exists, false);
    assert.ok(!fs.existsSync(path.join(root, 'new')));
  });
});
