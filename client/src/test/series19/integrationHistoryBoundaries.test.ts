import * as assert from 'assert';
import * as crypto from 'crypto';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Configuration } from '../../models/configuration';
import { TestResultsStore, TestResultRecord } from '../../models/tests/testResultsStore';
import { restoreIntegrationEditorResults } from '../../models/tests/integrationEditorResults';
import { integrationSourcesMatch } from '../../models/tests/integrationOutputIdentity';
import { createOutputRuntime } from '../../models/runtime/configurationRuntime';
import type { RuleBaseItem } from '../../models/content/ruleBaseItem';
import type { IResultTestFiles } from '../../helpers/regExpHelper';

suite('Integration result history boundaries', () => {
  let root: string;
  let revision: number;
  let environmentReads: number;
  let store: TestResultsStore;
  let config: Configuration;
  let owner: string;
  let ruleFile: string;
  const textHash = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
  setup(async () => {
    root = await fs.promises.mkdtemp(path.join(fs.realpathSync(os.tmpdir()), 'xp-history-boundaries-'));
    owner = path.join(root, 'packages', 'audit', 'rule');
    await fs.promises.mkdir(owner, { recursive: true });
    ruleFile = path.join(owner, 'rule.co');
    await fs.promises.writeFile(ruleFile, 'Saved source');
    revision = 4;
    environmentReads = 0;
    config = { getContentRevision: () => revision } as Configuration;
    store = TestResultsStore.get(config);
    store.environment = async () => { environmentReads++; return 'current SDK'; };
  });
  teardown(async () => {
    store.dispose();
    for (const file of await fs.promises.readdir(owner)) await fs.promises.unlink(path.join(owner, file));
    await fs.promises.rmdir(owner);
    await fs.promises.rmdir(path.dirname(owner));
    await fs.promises.rmdir(path.join(root, 'packages'));
    await fs.promises.rmdir(root);
  });

  async function saveResults(): Promise<TestResultRecord[]> {
    const raw = '[]', expectations = 'expect 1 {}';
    const entries = await Promise.all([1, 2].map(async number => {
      const rawPath = path.join(owner, 'raw_' + number + '.json');
      const testPath = path.join(owner, 'test_' + number + '.tc');
      await fs.promises.writeFile(rawPath, raw);
      await fs.promises.writeFile(testPath, expectations);
      const test = { rulePath:ruleFile, testPath, rawPath, expectationPath:testPath, kind:'integration' as const, number };
      return { test, result: {rulePath:ruleFile,testPath, kind:'integration' as const,status:'passed' as const,
        actualEvents:[],inputHash:textHash(raw),expected:expectations},
      binding: { revision, environment:'current SDK', sourceFingerprint:'complete sources',
        files:{ [ruleFile]:textHash('Saved source'), [rawPath]:textHash(raw), [testPath]:textHash(expectations) } } };
    }));
    store.publish({ root, source:'integration-editor', entries });
    return store.list(root);
  }

  test('uses the prepared repository projection only for the matching initial capture', async () => {
    let sourceScans = 0;
    store['sourceFingerprint'] = async () => 'fresh-' + ++sourceScans;
    const preparedIntegration = { root, revision, fingerprint:'one preparation scan' };
    const first = await store.capture(root, [ruleFile], undefined, { preparedIntegration });
    assert.strictEqual(first.sourceFingerprint, preparedIntegration.fingerprint);
    assert.strictEqual(first.files[ruleFile], textHash('Saved source'));
    assert.strictEqual(sourceScans, 0);
    const independent = await store.capture(root, [ruleFile]);
    assert.strictEqual(independent.sourceFingerprint, 'fresh-1');
    const completion = await store.capture(root, [ruleFile], undefined, { preparedIntegration, freshSources:true });
    assert.strictEqual(completion.sourceFingerprint, 'fresh-2');
    revision++;
    const changed = await store.capture(root, [ruleFile], undefined, { preparedIntegration });
    assert.strictEqual(changed.sourceFingerprint, 'fresh-3');
  });

  test('shares concurrent restore reads and checks current bytes again even when a file stamp agrees', async () => {
    const records = await saveResults();
    const createStream = fs.createReadStream;
    let ownerReads = 0;
    fs.createReadStream = (...args) => {
      if (args[0] === ruleFile) ownerReads++;
      return createStream(...args);
    };
    try {
      const before = store.createIntegrationRestoreVerifier(root);
      const initial = await Promise.all(records.map(before));
      assert.ok(initial.every(check => check()));
      assert.strictEqual(environmentReads, 1);
      assert.strictEqual(ownerReads, 1);
      const after = store.createIntegrationRestoreVerifier(root);
      const final = await Promise.all(records.map(after));
      assert.ok(final.every(check => check()));
      assert.strictEqual(environmentReads, 2);
      assert.strictEqual(ownerReads, 2);
      await fs.promises.writeFile(ruleFile, 'Changed source and size');
      assert.ok(final.every(check => !check()));
      await assert.rejects(() => after(records[1]), /File changed after this test run/);
      assert.strictEqual(ownerReads, 3);
      await fs.promises.writeFile(ruleFile, 'Saved source');
      const repeat = store.createIntegrationRestoreVerifier(root);
      const old = fs.lstatSync(ruleFile);
      await repeat(records[0]);
      const descriptor = Object.getOwnPropertyDescriptor(fs, 'lstatSync');
      const lstat = fs.lstatSync;
      try {
        const masked = ((file, options) => file === ruleFile ? old : lstat(file, options)) as typeof fs.lstatSync;
        Object.defineProperty(fs, 'lstatSync', { ...descriptor, value: masked });
        await fs.promises.writeFile(ruleFile, 'Other source');
        await assert.rejects(() => repeat(records[1]), /File changed after this test run/);
      } finally { Object.defineProperty(fs, 'lstatSync', descriptor); }
      assert.strictEqual(ownerReads, 5);
    } finally { fs.createReadStream = createStream; }
  });

  test('restores saved reports only into the live editor directory under the mounted Docker output', async () => {
    const [record] = await saveResults();
    const output = path.join(root, 'build', 'custom-results');
    const storage = await fs.promises.mkdtemp(path.join(fs.realpathSync(os.tmpdir()), 'xp-editor-storage-'));
    Object.assign(config, {
      getWorkspaceKbRoot: () => root, getKbFullPath: () => root,
      getContentRoots: () => [path.join(root, 'packages')],
      getBaseOutputDirectoryPath: () => output,
      shouldUseDockerToolRunner: () => true,
      getContext: () => ({ globalStorageUri: {fsPath: storage}, subscriptions: [] })
    });
    store.currentSource = async () => record.binding.sourceFingerprint;
    let restored: IResultTestFiles | undefined;
    const test = {
      getTestCode: () => record.result.expected,
      getTestCodeFilePath: () => record.test.testPath,
      createRunSnapshot: () => ({number: record.test.number}),
      matchesRunSnapshot: () => true,
      applyRunResult: (_snapshot: unknown, _status: unknown, _revision: number, files: IResultTestFiles) => {
        restored = files;
        return true;
      },
      setOutput() {}
    };
    const rule = {getName: () => 'rule', getFilePath: () => ruleFile, getIntegrationTests: () => [test]} as unknown as RuleBaseItem;
    try {
      const lease = await createOutputRuntime(config, 'integration-results', {prefix: 'it-'});
      const reports = path.join(lease.directory, 't');
      await assert.rejects(restoreIntegrationEditorResults(config, rule, reports));
      await restoreIntegrationEditorResults(config, rule, lease);
      assert.ok(restored);
      assert.strictEqual(path.dirname(restored.actualEventsFilePath), reports);
      assert.ok(fs.existsSync(restored.detailedReportFilePath));
      await lease.release(true);
      await assert.rejects(restoreIntegrationEditorResults(config, rule, lease));
      assert.ok(!fs.existsSync(lease.directory));
    } finally {
      await fs.promises.rm(storage, {recursive: true, force: true});
      await fs.promises.rm(path.join(root, 'build'), {recursive: true, force: true});
    }
  });

  test('restores with the saved Windows drive spelling and keeps checking that source', async function () {
    if (process.platform !== 'win32' || !/^[a-z]:/i.test(root)) return this.skip();
    const [record] = await saveResults();
    const swapDrive = (file: string) => file.replace(/^[a-z]:/i,
      drive => drive === drive.toLowerCase() ? drive.toUpperCase() : drive.toLowerCase());
    const differentDirectoryCase = (file: string) => file.replace(root,
      path.join(path.dirname(root), path.basename(root).toUpperCase()));
    const output = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-history-reopen-'));
    const scans: string[] = [];
    let changed = false;
    store.currentSource = async scanRoot => {
      scans.push(scanRoot);
      return scanRoot === record.root && !changed ? record.binding.sourceFingerprint : 'different source';
    };
    let restored: IResultTestFiles | undefined;
    const ownerWith = (spell: (file: string) => string) => ({
      getName: () => 'rule',
      getFilePath: () => spell(record.test.rulePath),
      getIntegrationTests: () => [test]
    }) as unknown as RuleBaseItem;
    let test = {
      getTestCode: () => record.result.expected,
      getTestCodeFilePath: () => differentDirectoryCase(record.test.testPath),
      createRunSnapshot: () => ({ number: record.test.number }),
      matchesRunSnapshot: () => true,
      applyRunResult: (_snapshot: unknown, _status: unknown, _revision: number, files: IResultTestFiles) => {
        restored = files;
        return true;
      },
      setOutput() {}
    };
    try {
      // Windows can distinguish directory names by case, even when drive names alias.
      await restoreIntegrationEditorResults(config, ownerWith(differentDirectoryCase), output);
      assert.strictEqual(restored, undefined);
      assert.deepStrictEqual(scans, [differentDirectoryCase(root)]);

      scans.length = 0;
      test = { ...test, getTestCodeFilePath: () => swapDrive(record.test.testPath) };
      await restoreIntegrationEditorResults(config, ownerWith(swapDrive), output);
      assert.ok(restored);
      assert.deepStrictEqual(scans, [record.root]);
      assert.strictEqual(await integrationSourcesMatch(restored), true);
      changed = true;
      assert.strictEqual(await integrationSourcesMatch(restored), false);
      assert.deepStrictEqual(scans, [record.root, record.root, record.root]);
    } finally {
      for (const file of await fs.promises.readdir(output)) await fs.promises.unlink(path.join(output, file));
      await fs.promises.rmdir(output);
    }
  });
});
