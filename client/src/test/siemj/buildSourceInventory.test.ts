import { strict as assert } from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runInNewContext } from 'vm';
import * as vscode from 'vscode';
import { collectBuildSourceInventory } from '../../helpers/buildSourceInventory';
import type { Configuration } from '../../models/configuration';
import { BuildArtifactsCache } from '../../models/siemj/buildArtifactsCache';

const extensionPath = process.env.XP_SOURCE_INVENTORY_TEST_EXTENSION ?? path.resolve(__dirname, '../../../..');

suite('Build source inventory worker', () => {
  let scratch: string;
  let root: string;
  let sdk: string;
  let context: vscode.ExtensionContext;
  let config: Configuration;

  const file = (name: string, value: string): string => {
    const destination = path.join(root, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, value);
    return destination;
  };

  setup(() => {
    scratch = fs.mkdtempSync(path.join(process.env.XP_TEST_TEMP_DIR ?? os.tmpdir(), 'xp-source-inventory-'));
    root = path.join(scratch, 'packages');
    sdk = path.join(scratch, 'sdk');
    fs.mkdirSync(root);
    fs.mkdirSync(sdk);
    for (const name of ['taxonomy.json', 'appendix.xp', 'contract.json', 'siemj']) fs.writeFileSync(path.join(sdk, name), '{}');
    context = { extensionPath, subscriptions: [] } as vscode.ExtensionContext;
    config = {
      getContext: () => context, getKbtVersion: () => 'fixture', getCurrentSIEMJVersion: () => '2',
      getToolExecutionMode: () => 'local', shouldUseDockerToolRunner: () => false,
      getSiemSdkDirectoryPath: () => sdk, getBuildToolsDirectoryFullPath: () => sdk, getSiemjPath: () => path.join(sdk, 'siemj'),
      getTaxonomyFullPath: () => path.join(sdk, 'taxonomy.json'), getAppendixFullPath: () => path.join(sdk, 'appendix.xp'),
      getTablesContract: () => path.join(sdk, 'contract.json'), getRulesDirFiltersByContentRoot: () => path.join(scratch, 'filters'),
      getWorkspaceConfiguration: () => ({ get: () => false })
    } as unknown as Configuration;
  });

  teardown(() => {
    for (const handle of context.subscriptions) handle.dispose();
    // This directory is exclusively owned by this test fixture.
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  test('projects full, empty, absent and narrow scopes from the same observation', async () => {
    const left = path.dirname(file('one/rule.co', 'first'));
    const right = path.dirname(file('two/rule.co', 'second'));
    file('one/metainfo.yaml', 'Name: first');
    file('two/formula.xp', 'formula');
    file('one/tests/extra.en', 'nested source remains part of the graph');
    file('three/table.tl', 'table');
    file('three/i18n/en.yaml', 'table dependency');
    const scopes = [[root], [left], undefined, [], [right], [left]] as const;
    const all = await BuildArtifactsCache.sourceFingerprints(config, root, scopes);
    for (const [index, scope] of scopes.entries())
      assert.equal(all[index], await BuildArtifactsCache.sourceFingerprint(config, root, scope));
    assert.equal(new Set(all).size, 5);
    const prepared = await BuildArtifactsCache.create(config, root, path.join(scratch, 'out'), {
      correlationsSrc: [left], additionalCorrelationScopes: [[root], [], undefined], fenceSources: true
    });
    assert.equal(prepared.getPreparedSourceFingerprint(), all[1]);
    assert.deepEqual(prepared.getAdditionalSourceFingerprints(), [all[0], all[3], all[2]]);
  });

  test('reads fresh bytes after restoring size and modification time, including chunk boundaries', async () => {
    const value = 'a'.repeat(256 * 1024) + 'b';
    const filename = file('sub/formula.xp', value);
    file('sub/empty.txt', '');
    const times = fs.statSync(filename);
    const before = await collectBuildSourceInventory(context, root, true);
    fs.writeFileSync(filename, value.slice(0, -1) + 'c');
    fs.utimesSync(filename, times.atime, times.mtime);
    const after = await collectBuildSourceInventory(context, root, true);
    const result = after.normalizations.find(line => line.includes('formula.xp|'));
    assert.equal(after.normalizations.length, 2);
    assert.match(result, new RegExp(crypto.createHash('sha256').update(value.slice(0, -1) + 'c').digest('hex') + '$'));
    assert.notDeepEqual(before.normalizations, after.normalizations);
  });

  test('checks link topology and rejects a physical ancestor cycle', async () => {
    const worker = path.join(extensionPath, 'tools', 'xp-build-source-inventory.cjs');
    const entered = path.join(root, 'content');
    const link = path.join(entered, 'cycle');
    file('content/formula.xp', 'source');
    const nativeRealpath = Object.assign((entry: string) => fs.realpathSync(entry), {
      native: (entry: string) => entry === link ? root : fs.realpathSync.native(entry)
    });
    const symlink = { name: 'cycle', isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true };
    const mockedFs = {
      ...fs,
      readdirSync: (entry: string) => [...fs.readdirSync(entry, { withFileTypes: true }), ...(entry === entered ? [symlink] : [])],
      realpathSync: nativeRealpath,
      lstatSync: (entry: string) => fs.lstatSync(entry === link ? entered : entry),
      statSync: (entry: string) => fs.statSync(entry === link ? root : entry)
    };
    const workerModules = new Map<string, unknown>([
      ['node:crypto', crypto], ['node:fs', mockedFs], ['node:path', path], ['node:worker_threads', {
        parentPort: { postMessage() {} }, workerData: { root, includeRules: true, parallelism: 6, abort: new SharedArrayBuffer(4) }
      }]
    ]);
    assert.throws(() => runInNewContext(fs.readFileSync(worker, 'utf8'), {
      require: (name: string) => {
        assert.ok(workerModules.has(name), `Unexpected inventory worker import: ${name}`);
        return workerModules.get(name);
      },
      Buffer, process
    }), /Directory cycle/);
    await assert.rejects(collectBuildSourceInventory(context, path.join(root, 'missing'), true), /ENOENT/);
    assert.equal((await collectBuildSourceInventory(context, root, true)).normalizations.length, 1);
  });

  test('checks a native directory junction when the test environment can create one', async function () {
    file('inside/formula.xp', 'source');
    const link = path.join(root, 'inside', 'cycle');
    try { fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      if (['EPERM', 'EACCES'].includes(error.code)) { this.skip(); return; }
      throw error;
    }
    try { await assert.rejects(collectBuildSourceInventory(context, root, true), /Directory cycle/); }
    finally { fs.unlinkSync(link); }
  });

  test('preserves a native directory junction and rejects cycles below the worker frontier', async function () {
    for (let i = 0; i < 28; i++) file(`package-${i}/kind/owner/formula.xp`, String(i));
    const target = path.dirname(file('target/kind/owner/formula.xp', 'separate owner'));
    const owner = path.join(root, 'package-0', 'kind', 'owner');
    const alias = path.join(owner, 'alias');
    const cycle = path.join(owner, 'cycle');
    const junctionType = process.platform === 'win32' ? 'junction' : 'dir';
    try { fs.symlinkSync(target, alias, junctionType); }
    catch (error) {
      if (['EPERM', 'EACCES'].includes(error.code)) { this.skip(); return; }
      throw error;
    }
    try {
      const observed = await collectBuildSourceInventory(context, root, true);
      const aliasPath = process.platform === 'win32' ? alias.toLowerCase() : alias;
      assert.equal(observed.normalizations.length, 30);
      assert.ok(observed.normalizations.some(row => row.startsWith(path.join(aliasPath, 'formula.xp') + '|')));
      assert.ok(observed.tableLinks.some(row => row.startsWith(`link|${aliasPath}|`)));
      fs.symlinkSync(root, cycle, junctionType);
      try { await assert.rejects(collectBuildSourceInventory(context, root, true), /Directory cycle/); }
      finally { fs.unlinkSync(cycle); }
    } finally { fs.unlinkSync(alias); }
  });

  test('drains parallel subtrees, and cancellation of one queued request is independent', async () => {
    for (let i = 0; i < 24; i++) file(`package-${i}/rule/formula.xp`, String(i));
    const leader = collectBuildSourceInventory(context, root, true);
    const cancel = new vscode.CancellationTokenSource();
    try {
      const abandoned = collectBuildSourceInventory(context, root, true, undefined, cancel.token);
      cancel.cancel();
      await assert.rejects(abandoned, vscode.CancellationError);
      const later = collectBuildSourceInventory(context, root, true);
      const [first, second] = await Promise.all([leader, later]);
      assert.equal(first.normalizations.length, 24);
      assert.deepEqual(first, second);
    } finally { cancel.dispose(); }
  });

  test('disposing the owner cancels active and waiting inventory work', async () => {
    file('content/formula.xp', 'source');
    const first = collectBuildSourceInventory(context, root, true);
    const second = collectBuildSourceInventory(context, root, true);
    const drained = Promise.allSettled([first, second]);
    context.subscriptions[0].dispose();
    for (const result of await drained) {
      assert.equal(result.status, 'rejected');
      if (result.status === 'rejected') assert.ok(result.reason instanceof vscode.CancellationError);
    }
    await assert.rejects(collectBuildSourceInventory(context, root, true), vscode.CancellationError);
  });

  test('disposing one context during a KB change preserves a different context request', async () => {
    file('content/formula.xp', 'first KB');
    const nextRoot = path.join(scratch, 'next-kb');
    fs.mkdirSync(nextRoot);
    fs.writeFileSync(path.join(nextRoot, 'next-enrichment.en'), 'second KB');
    const waiting = path.join(scratch, 'old-worker-entered');
    const outer = path.join(scratch, 'active-extension');
    fs.mkdirSync(path.join(outer, 'tools'), { recursive: true });
    const worker = 'xp-build-source-inventory.cjs';
    const source = fs.readFileSync(path.join(extensionPath, 'tools', worker), 'utf8');
    fs.writeFileSync(path.join(outer, 'tools', worker), source.replace('function inventory(data) {', `function inventory(data) {
      fs.writeFileSync(${JSON.stringify(waiting)}, 'started');
      const flag = new Int32Array(data.abort);
      while (!Atomics.load(flag, 0)) Atomics.wait(flag, 0, 0, 10);`));
    context = { extensionPath: outer, subscriptions: [] } as vscode.ExtensionContext;
    const nextContext = { extensionPath, subscriptions: [] } as vscode.ExtensionContext;
    const first = collectBuildSourceInventory(context, root, true);
    const second = collectBuildSourceInventory(nextContext, nextRoot, true);
    const results = Promise.allSettled([first, second]);
    try {
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(waiting) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(fs.existsSync(waiting), 'the first worker must enter its scan before disposal');
      context.subscriptions[0].dispose();
      const [old, current] = await results;
      assert.equal(old.status, 'rejected');
      assert.equal(current.status, 'fulfilled');
      if (current.status === 'fulfilled') assert.equal(current.value.enrichments.length, 1);
    } finally {
      context.subscriptions[0].dispose();
      for (const handle of nextContext.subscriptions) handle.dispose();
      await results;
    }
  });

  test('a failed optional full observation does not fabricate history or stop a narrow preparation', async () => {
    const left = path.dirname(file('one/rule.co', 'first'));
    const outer = path.join(scratch, 'isolated-extension');
    fs.mkdirSync(path.join(outer, 'tools'), { recursive: true });
    const worker = 'xp-build-source-inventory.cjs';
    const source = fs.readFileSync(path.join(extensionPath, 'tools', worker), 'utf8');
    fs.writeFileSync(path.join(outer, 'tools', worker), source.replace('function inventory(data) {', `function inventory(data) {
      if (data.correlationRoots.includes(${JSON.stringify(root)})) throw new Error('inaccessible history input');`));
    context = { extensionPath: outer, subscriptions: [] } as vscode.ExtensionContext;
    await assert.rejects(BuildArtifactsCache.sourceFingerprints(config, root, [[left], [root]]), /inaccessible history input/);
    const expected = await BuildArtifactsCache.sourceFingerprint(config, root, [left]);
    const prepared = await BuildArtifactsCache.create(config, root, path.join(scratch, 'out'), {
      correlationsSrc: [left], additionalCorrelationScopes: [[root]], fenceSources: true
    });
    assert.equal(prepared.getPreparedSourceFingerprint(), expected);
    assert.deepEqual(prepared.getAdditionalSourceFingerprints(), [undefined]);
  });

  test('reuses the resident thread on small KBs, recovers from exit and disposes it when idle', async function () {
    this.timeout(18000);
    file('content/formula.xp', 'first KB');
    const outer = path.join(scratch, 'observed-extension');
    fs.mkdirSync(path.join(outer, 'tools'), { recursive: true });
    const worker = 'xp-build-source-inventory.cjs';
    const starts = path.join(scratch, 'threads.txt');
    const count = () => fs.readFileSync(starts, 'utf8').length;
    const failingRoot = path.join(scratch, 'fail');
    const source = fs.readFileSync(path.join(extensionPath, 'tools', worker), 'utf8');
    fs.writeFileSync(path.join(outer, 'tools', worker), source.replace("const { parentPort, workerData }", `fs.appendFileSync(${JSON.stringify(starts)}, 'x');
      const { parentPort, workerData }`).replace('function inventory(data) {', `function inventory(data) {
      if (data.root === ${JSON.stringify(failingRoot)}) process.exit(17);`));
    context = { extensionPath: outer, subscriptions: [] } as vscode.ExtensionContext;
    await collectBuildSourceInventory(context, root, true);
    for (let i = 0; i < 3; i++) {
      const cancel = new vscode.CancellationTokenSource();
      try {
        const stopped = collectBuildSourceInventory(context, root, true, undefined, cancel.token);
        cancel.cancel();
        await assert.rejects(stopped, vscode.CancellationError);
      } finally { cancel.dispose(); }
      assert.equal((await collectBuildSourceInventory(context, root, true)).normalizations.length, 1);
      assert.equal(count(), 1);
    }
    await assert.rejects(collectBuildSourceInventory(context, failingRoot, true), /exited without a result \(17\)/);
    await collectBuildSourceInventory(context, root, true);
    assert.equal(count(), 2);
    await new Promise(resolve => setTimeout(resolve, 8300));
    await collectBuildSourceInventory(context, root, true);
    assert.equal(count(), 3);
  });
});
