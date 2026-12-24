import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { ContentAuthoringService, ContentMutationRequest } from '../../agentApi/contentAuthoringService';
import { OperationCoordinator } from '../../agentApi/operationCoordinator';
import { TargetResolver } from '../../agentApi/targetResolver';
import { WorkspaceIdentity } from '../../agentApi/workspaceIdentity';
import { contentWriteLockPath } from '../../helpers/resourceWriteCoordinator';
import { Configuration } from '../../models/configuration';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';

suite('MCP content deletion', () => {
  const request: ContentMutationRequest = { operation: 'delete', path: 'Rule', rootId: 'root' };
  const refresh = ContentTreeProvider.refresh;
  let root: string;
  let owner: string;
  let source: string;
  let service: ContentAuthoringService;
  let resolver: TargetResolver;
  let coordinator: OperationCoordinator;
  let calls: unknown[];

  setup(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xp-delete-'));
    owner = path.join(root, 'Rule');
    source = path.join(owner, 'rule.co');
    fs.mkdirSync(owner);
    fs.writeFileSync(source, 'rule Rule:');
    const identity = new WorkspaceIdentity();
    identity.resolveRoot = () => ({ rootId: 'root', rootPath: root, workspacePath: root });
    const config = { getContentRoots: () => [root] } as Configuration;
    coordinator = new OperationCoordinator();
    calls = [];
    resolver = new TargetResolver(identity);
    service = new ContentAuthoringService(config, resolver, coordinator, {
      delete: async (uri, options) => {
        assert.ok(fs.existsSync(contentWriteLockPath(owner)));
        calls.push({ path: uri.fsPath, options });
      }
    });
    ContentTreeProvider.refresh = async () => {};
  });

  teardown(() => {
    ContentTreeProvider.refresh = refresh;
    coordinator.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const preview = () => coordinator.run(() => service.mutationPreview(request));
  const apply = (expectedEtag?: string) => coordinator.run(() => service.mutationApply({ ...request, expectedEtag }));

  test('lists every file and issues one trash request for the confirmed snapshot', async () => {
    for (let index = 0; index < 500; index++) fs.writeFileSync(path.join(owner, index + '.txt'), '');
    const snapshot = await preview();
    assert.strictEqual(snapshot.total, 501);
    assert.strictEqual(snapshot.affected.length, 501);
    assert.ok(snapshot.affected.some(file => file.path === 'Rule/rule.co'));
    assert.ok(snapshot.etag);
    await assert.rejects(apply(), { code: 'INVALID_ARGUMENT' });
    assert.deepStrictEqual(calls, []);
    assert.strictEqual((await apply(snapshot.etag)).result, 'deleted');
    assert.deepStrictEqual(calls, [{ path: vscode.Uri.file(owner).fsPath, options: { recursive: true, useTrash: true } }]);
  });

  test('rejects additions, same-size edits, removals and new empty directories', async () => {
    const late = path.join(owner, 'late.txt');
    for (const change of [
      () => fs.writeFileSync(late, 'one'),
      () => fs.writeFileSync(late, 'two'),
      () => fs.unlinkSync(late),
      () => fs.mkdirSync(path.join(owner, 'empty'))
    ]) {
      const { etag } = await preview();
      change();
      await assert.rejects(apply(etag), { code: 'CONTENT_CONFLICT' });
    }
    assert.deepStrictEqual(calls, []);
  });

  test('checks the snapshot after acquiring the write lock', async () => {
    const { etag } = await preview();
    const resolve = resolver.resolveExisting.bind(resolver);
    const late = path.join(owner, 'late.txt');
    resolver.resolveExisting = target => {
      if (fs.existsSync(contentWriteLockPath(owner)) && !fs.existsSync(late)) {
        fs.writeFileSync(late, 'late');
      }
      return resolve(target);
    };
    await assert.rejects(apply(etag), { code: 'CONTENT_CONFLICT' });
    assert.ok(fs.existsSync(late));
    assert.deepStrictEqual(calls, []);
  });

  test('rejects another owner, content roots and paths outside the workspace', async () => {
    const { etag: expectedEtag } = await preview();
    fs.mkdirSync(path.join(root, 'Other'));
    fs.copyFileSync(source, path.join(root, 'Other', 'rule.co'));
    const remove = (path: string) => service.mutationApply({ ...request, path, expectedEtag });
    await assert.rejects(remove('Other'), { code: 'CONTENT_CONFLICT' });
    await assert.rejects(remove('.'), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(remove('..'), { code: 'PATH_ESCAPE' });
    assert.deepStrictEqual(calls, []);
  });
});
