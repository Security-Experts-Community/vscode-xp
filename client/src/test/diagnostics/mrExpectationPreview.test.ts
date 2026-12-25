import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { changedContentItems } from '../../models/diagnostics/changedContent';
import { contentCheckPathKey } from '../../models/diagnostics/contentCheckPathKey';
import { GitBranchRefs, writableSourceBranch } from '../../models/diagnostics/gitBranchComparison';
import { previewMrExpectationUpdates } from '../../models/diagnostics/mrExpectationPreview';
import { BatchExpectationCandidate, previewBatchExpectationUpdates, applyBatchExpectationUpdates } from '../../models/tests/batchExpectationUpdates';

suite('MR expectation updates', () => {
  test('requires the checked-out source ref or its exact upstream at the compared commit', () => {
    const commit = 'a'.repeat(40);
    const source = { name: 'A', fullName: 'refs/heads/A', commit, kind: 'local' as const };
    const remote = { name: 'origin/A', fullName: 'refs/remotes/origin/A', commit, kind: 'remote' as const };
    const other = { ...source, name: 'B', fullName: 'refs/heads/B' };
    const listing: GitBranchRefs = { currentBranch: 'A', headCommit: commit, refs: [source, other, remote], remotes: ['origin'] };
    const writable = (sourceRef: string) => writableSourceBranch(listing, { sourceRef, sourceCommit: commit });
    assert.equal(writable(source.fullName), source.fullName);
    listing.currentBranch = 'B';
    assert.equal(writable(source.fullName), undefined);
    assert.equal(writable(remote.fullName), undefined);
    listing.refs[1].upstream = 'refs/remotes/fork/A';
    assert.equal(writable(remote.fullName), undefined);
    listing.refs[1].upstream = remote.fullName;
    assert.equal(writable(remote.fullName), other.fullName);
    listing.currentBranch = undefined;
    assert.equal(writable(remote.fullName), undefined);
    assert.equal(writable(source.fullName), undefined);
    listing.currentBranch = 'A';
    listing.headCommit = 'b'.repeat(40);
    assert.equal(writable(source.fullName), undefined);
  });

  test('preserves the case of rule and test paths on case-sensitive platforms', () => {
    const root = path.resolve('kb');
    const rules = ['RuleA', 'rulea'].map(name => {
      const directory = path.join(root, 'packages', name);
      return { path: path.join(directory, 'rule.co'), directory, kind: 'correlation' as const };
    });
    const paths = rules.map(rule => path.join(rule.directory, 'tests', 'test_1.sc'));
    const keys = paths.map(contentCheckPathKey);
    if (process.platform === 'win32') {
      assert.equal(keys[0], keys[1]);
      return;
    }
    assert.deepEqual(keys, paths);
    const items = changedContentItems({ root, rules, files: [], tests: [], warnings: [], completed: true },
      paths.map(file => ({ path: file, status: ' M' })), new Set(rules.map(rule => rule.path)));
    assert.equal(items.length, 2);
    for (const rule of rules) {
      const item = items.find(value => value.sourcePath === rule.path);
      assert.equal(item.status, 'modified');
      assert.deepEqual(item.paths, [path.join(rule.directory, 'tests', 'test_1.sc')]);
    }
  });

  test('applies the independent change and blocks stale results and shared targets', async () => {
    const folder = await fs.promises.mkdtemp(path.join(await fs.promises.realpath(os.tmpdir()), 'xp-mr-preview-'));
    const repositoryRoot = path.join(folder, 'kb');
    const expected = '{"id":"old"}';
    const candidate = async (id: string, number: number, actualEvents: Record<string, unknown>[]): Promise<BatchExpectationCandidate> => {
      const rulePath = path.join(repositoryRoot, 'RuleA', 'formula.xp');
      const testPath = path.join(path.dirname(rulePath), 'tests', `norm_${number}.js`);
      await fs.promises.mkdir(path.dirname(testPath), { recursive: true });
      await fs.promises.writeFile(rulePath, 'id = "Fixture"');
      await fs.promises.writeFile(testPath, expected);
      const kind = 'normalization';
      return { id, test: { rulePath, testPath, expectationPath: testPath, number, kind },
        result: { kind, status: 'failed', expected, rulePath, testPath, inputHash: 'fixture', actualEvents },
        assertFresh: async () => {} };
    };
    try {
      const valid = await candidate('valid', 1, [{ id: 'new' }]);
      const ambiguous = await candidate('ambiguous', 2, [{ id: 'one' }, { id: 'two' }]);
      const candidates = [valid, ambiguous];
      const snapshot = await previewBatchExpectationUpdates(candidates, { repositoryRoot });
      assert.deepEqual(snapshot.changes.map(change => change.id), ['valid']);
      assert.equal(snapshot.rejections[0].id, 'ambiguous');
      assert.match(snapshot.rejections[0].message, /получено: 2/);
      const preview = () => previewMrExpectationUpdates(snapshot, candidates, repositoryRoot, value => value);
      ambiguous.assertFresh = async () => { throw new Error('stale'); };
      await assert.rejects(preview(), /stale/);
      ambiguous.assertFresh = async () => {};
      const shared = [valid, { ...valid, id: 'duplicate' }];
      const conflicting = await previewBatchExpectationUpdates(shared, { repositoryRoot });
      assert.match(conflicting.rejections[0].message, /один файл/);
      await assert.rejects(previewMrExpectationUpdates(conflicting, shared, repositoryRoot, value => value), /один файл/);
      const working = await preview();
      assert.deepEqual(working.changes.map(change => change.id), ['valid']);
      await applyBatchExpectationUpdates(working, ['valid'], { outputDirectory: path.join(folder, 'output') });
      assert.deepEqual(JSON.parse(await fs.promises.readFile(valid.test.testPath, 'utf8')), { id: 'new' });
      assert.equal(await fs.promises.readFile(ambiguous.test.testPath, 'utf8'), expected);
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  });
});
