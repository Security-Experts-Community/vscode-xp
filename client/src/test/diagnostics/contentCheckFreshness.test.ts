import * as assert from 'assert';
import { ContentCheckFreshness, isContentCheckInput } from '../../views/diagnostics/contentCheckFreshness';

suite('Content checks freshness', () => {
  test('a refreshed selection does not refresh its earlier results', () => {
    const status = new ContentCheckFreshness();
    status.fileChanged('packages/owner/formula.xp', true);
    status.completeRun();
    status.fileChanged('packages/owner/tests/raw_1.txt', true);
    status.refreshInputs();
    assert.deepStrictEqual(status.state().inputFiles, []);
    assert.deepStrictEqual(status.state().resultFiles, ['packages/owner/tests/raw_1.txt']);
    assert.strictEqual(status.state().stale, true);
    status.resetResults();
    assert.strictEqual(status.state().stale, false);
  });

  test('a changed case only blocks its own replacement, while an SDK graph change can affect every case', () => {
    const status = new ContentCheckFreshness();
    status.completeRun();
    status.fileChanged('packages/one/tests/norm_2.js', true);
    assert.strictEqual(status.staleForFiles(['packages/one/tests/norm_2.js']), true);
    assert.strictEqual(status.staleForFiles(['packages/two/tests/norm_2.js']), false);
    status.fileChanged('packages/shared/macros/filter.flt', false);
    assert.strictEqual(status.staleForFiles(['packages/two/tests/norm_2.js']), true);
  });

  test('unsaved, replaced, and Git inputs have independent state', () => {
    const status = new ContentCheckFreshness();
    status.setDirtyFiles(['packages/owner/formula.xp']);
    assert.strictEqual(status.state().stale, false);
    assert.strictEqual(status.state().dirtyCount, 1);
    status.completeRun();
    status.setReplacedResults(true);
    assert.strictEqual(status.state().stale, true);
    assert.strictEqual(status.staleForFiles(['packages/other/tests/norm_2.js']), false);
    status.referenceChanged();
    status.refreshInputs();
    assert.strictEqual(status.state().referencesChanged, false);
    assert.strictEqual(status.state().referenceStale, true);
    status.reset();
    assert.strictEqual(status.state().stale, false);
    assert.strictEqual(status.state().dirtyCount, 0);
  });

  test('the watcher accepts saved tests and content without treating artifacts as inputs', () => {
    for (const file of ['packages/rule/formula.xp', 'packages/rule/i18n/i18n_ru.yaml',
      'packages/rule/metainfo.yaml', 'packages/rule/tests/test_conds_4.tc', 'common/taxonomy.json']) {
      assert.strictEqual(isContentCheckInput(file), true, file);
    }
    for (const file of ['.git/HEAD', '../outside.xp', 'out/norm_4.js', 'node_modules/common/filter.flt', 'spec.json']) {
      assert.strictEqual(isContentCheckInput(file), false, file);
    }
  });
});
