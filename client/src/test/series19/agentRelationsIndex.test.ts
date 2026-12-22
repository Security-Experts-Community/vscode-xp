import { strict as assert } from 'assert';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentRelationsIndex } from '../../agentApi/agentRelationsIndex';
import { AgentError } from '../../agentApi/contracts';
import {
  ContentRelationsBuildOptions, ContentRelationsIndex, isContentRelationsSourcePath
} from '../../models/contentRelations';

const root = path.join(os.tmpdir(), 'relations-root');
const rule = path.join(root, 'packages', 'Owner', 'rule.co');
const failure = (code: string) => (error: unknown) => error instanceof AgentError && error.code === code;

function fixture() {
  const builds: Array<{
    token: vscode.CancellationToken;
    options: ContentRelationsBuildOptions;
    set: (index: ContentRelationsIndex) => void;
  }> = [];
  const watchers: Array<{ change: (file: string) => void; remove: (file: string) => void; closed: () => boolean }> = [];
  let revision = 0;
  const cache = new AgentRelationsIndex(() => revision,
    (_root, token, options) => new Promise(set => builds.push({ token, options, set })),
    () => {
      const created = new vscode.EventEmitter<vscode.Uri>();
      const changed = new vscode.EventEmitter<vscode.Uri>();
      const removed = new vscode.EventEmitter<vscode.Uri>();
      let closed = false;
      watchers.push({ change: file => changed.fire(vscode.Uri.file(file)), remove: file => removed.fire(vscode.Uri.file(file)),
        closed: () => closed });
      return { ignoreCreateEvents: false, ignoreChangeEvents: false, ignoreDeleteEvents: false,
        onDidCreate: created.event, onDidChange: changed.event, onDidDelete: removed.event,
        dispose() { closed = true; created.dispose(); changed.dispose(); removed.dispose(); } };
    });
  const result = (complete = true) => ({ root, items: [], warnings: [], completed: complete,
    findConsumers: () => ({ selected: [], correlations: [], warnings: [], completed: complete }) });
  return { cache, builds, watchers, result, changed: () => revision++ };
}

suite('MCP Relations isolates ownership and invalidation', () => {
  test('cancelling the first reader does not interrupt the next reader sharing the same scan', async () => {
    const { cache, builds, result } = fixture();
    const first = new vscode.CancellationTokenSource();
    const second = new vscode.CancellationTokenSource();
    try {
      const cancelled = assert.rejects(cache.read(root, first.token), failure('CANCELLED'));
      const other = cache.read(root, second.token);
      await Promise.resolve();
      assert.equal(builds.length, 1);
      first.cancel();
      await cancelled;
      assert.equal(builds[0].token.isCancellationRequested, false);
      const index = result();
      builds[0].set(index);
      assert.equal((await other).index, index);
      assert.equal((await cache.read(root)).index, index);
      assert.equal(builds.length, 1);
    } finally { first.dispose(); second.dispose(); cache.dispose(); }
  });

  test('cancels the scan after the final reader leaves and retries independently', async () => {
    const { cache, builds, result } = fixture();
    const caller = new vscode.CancellationTokenSource();
    try {
      const cancelled = assert.rejects(cache.read(root, caller.token), failure('CANCELLED'));
      await Promise.resolve();
      caller.cancel();
      await cancelled;
      assert.ok(builds[0].token.isCancellationRequested);
      const next = cache.read(root);
      await Promise.resolve();
      assert.equal(builds.length, 2);
      builds[0].set(result());
      builds[1].set(result());
      await next;
    } finally { caller.dispose(); cache.dispose(); }
  });

  test('rejects a completed graph after source revision and after directory deletion', async () => {
    const { cache, builds, result, watchers, changed } = fixture();
    try {
      const stale = assert.rejects(cache.read(root), failure('WORKSPACE_CHANGED'));
      await Promise.resolve();
      changed();
      builds[0].set(result());
      await stale;
      const second = cache.read(root);
      await Promise.resolve();
      watchers[0].change(path.join(root, 'packages', 'Owner', 'tests', 'input.co'));
      assert.equal(builds[1].token.isCancellationRequested, false);
      builds[1].set(result());
      const snapshot = await second;
      watchers[0].remove(path.dirname(rule));
      assert.throws(snapshot.assertCurrent, failure('WORKSPACE_CHANGED'));
      const next = cache.read(root);
      await Promise.resolve();
      assert.equal(builds.length, 3);
      builds[2].set(result());
      await next;
    } finally { cache.dispose(); }
  });

  test('dirty overrides never populate the saved cache and are rechecked after the asynchronous build', async () => {
    const { cache, builds, result } = fixture();
    const dirty = new Map<string, string>([[rule, 'dirty source']]);
    try {
      assert.equal(isContentRelationsSourcePath(root, path.join(root, 'packages', 'Owner', 'tests', 'sample.co')), false);
      assert.equal(isContentRelationsSourcePath(root, path.join(root, '..', 'other', 'rule.co')), false);
      assert.equal(isContentRelationsSourcePath(root, path.join(root, 'packages', 'Owner', 'metainfo.yaml')), true);
      const saved = cache.read(root);
      await Promise.resolve();
      const dirtyResult = assert.rejects(cache.read(root, undefined, () => dirty), failure('WORKSPACE_CHANGED'));
      assert.equal(builds[0].options, undefined);
      assert.equal(builds[1].options.sourceOverrides.get(rule), 'dirty source');
      dirty.set(rule, 'new dirty source');
      builds[1].set(result());
      await dirtyResult;
      const index = result();
      builds[0].set(index);
      assert.equal((await saved).index, index);
      assert.equal((await cache.read(root)).index, index);
    } finally { cache.dispose(); }
  });

  test('reconfiguration cancels both scopes and closes the old root watcher', async () => {
    const { cache, builds, result, watchers } = fixture();
    try {
      const saved = assert.rejects(cache.read(root), failure('WORKSPACE_CHANGED'));
      await Promise.resolve();
      const dirty = assert.rejects(cache.read(root, undefined, () => new Map([[rule, 'dirty']])), failure('WORKSPACE_CHANGED'));
      await Promise.resolve();
      cache.clear();
      assert.equal(watchers[0].closed(), true);
      assert.ok(builds.every(build => build.token.isCancellationRequested));
      builds.forEach(build => build.set(result()));
      await Promise.all([saved, dirty]);
    } finally { cache.dispose(); }
  });
});
