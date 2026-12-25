import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EDRPathHelper } from '../../models/locator/EDRPathLocator';
import { SIEMPathHelper } from '../../models/locator/SIEMPathLocator';
import { isOpenWorkspacePath, resolveWorkspaceKbRoot } from '../../models/locator/workspaceKnowledgebase';
import { contentRootFor } from '../../models/locator/contentRoot';

suite('Knowledge base selection for the tree and Event Processing', () => {
  let temp: string, parent: string, kb: string, other: string;

  function createKb(root: string) {
    fs.mkdirSync(path.join(root, 'packages'), {recursive: true});
    fs.mkdirSync(path.join(root, 'common', 'rules_filters'), {recursive: true});
  }

  setup(() => {
    temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xp-workspace-'));
    parent = path.join(temp, 'projects');
    kb = path.join(parent, 'knowledgebase');
    other = path.join(parent, 'unrelated');
    createKb(kb);
    fs.mkdirSync(path.join(other, 'packages'), {recursive: true});
  });
  teardown(() => fs.rmSync(temp, {recursive: true, force: true}));

  test('direct, nested and non-first KBs have the same content, filters and rule paths', async () => {
    for (const folders of [[kb], [parent], [other, kb], [other, parent]]) {
      const selected = await resolveWorkspaceKbRoot(folders);
      assert.equal(selected, kb);
      const locator = SIEMPathHelper.get(selected);
      assert.ok(locator.isKbOpened());
      assert.equal(locator.getRulesDirFilters(), path.join(kb, 'common', 'rules_filters'));
      assert.deepEqual(locator.getContentRoots(), [path.join(kb, 'packages')]);
      assert.equal(contentRootFor(path.join(kb, 'packages', 'demo', 'rule'), locator.getContentRoots()),
        path.join(kb, 'packages'));
      assert.throws(() => contentRootFor(path.join(other, 'packages', 'demo'), locator.getContentRoots()));
    }
  });

  test('prefers a configured checkout only inside an open folder', async () => {
    const second = path.join(parent, 'checkout');
    createKb(second);
    assert.equal(await resolveWorkspaceKbRoot([parent], second), second);
    assert.equal(await resolveWorkspaceKbRoot([kb], second), kb);
    assert.equal(await resolveWorkspaceKbRoot([kb, second]), kb);
    assert.equal(await resolveWorkspaceKbRoot([kb, second], second), second);
    assert.ok(!isOpenWorkspacePath([kb], second));
    assert.ok(!isOpenWorkspacePath([], kb));
  });

  test('a uniquely identifiable checkout can have a custom name, ambiguous siblings stay unselected', async () => {
    const custom = path.join(parent, 'checkout');
    fs.renameSync(kb, custom);
    fs.mkdirSync(path.join(parent, 'packages'));
    assert.equal(await resolveWorkspaceKbRoot([parent]), custom);
    fs.rmdirSync(path.join(parent, 'packages'));
    createKb(path.join(parent, 'other-checkout'));
    assert.equal(await resolveWorkspaceKbRoot([parent]), parent);
    assert.equal(SIEMPathHelper.get(parent).isKbOpened(), false);
    assert.equal(await resolveWorkspaceKbRoot([]), undefined);
  });

  test('does not follow a nested KB symlink or reuse a previous root', async () => {
    const external = path.join(temp, 'outside');
    fs.renameSync(kb, external);
    fs.symlinkSync(external, kb, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(await resolveWorkspaceKbRoot([parent], kb), parent);
    assert.equal(isOpenWorkspacePath([parent], kb), false);
    assert.equal(SIEMPathHelper.get(external).isKbOpened(), true);
    assert.equal(SIEMPathHelper.get(parent).isKbOpened(), false);
  });

  test('EDR follows the selected root and requires a real rules directory', async () => {
    const edr = path.join(temp, 'edr');
    fs.mkdirSync(path.join(edr, 'resources'), {recursive: true});
    fs.mkdirSync(path.join(edr, 'rules', 'windows'), {recursive: true});
    const locator = EDRPathHelper.get(await resolveWorkspaceKbRoot([other, edr]));
    assert.ok(locator.isKbOpened());
    assert.deepEqual(locator.getContentRoots(), [path.join(edr, 'rules', 'windows')]);
    assert.equal(EDRPathHelper.get(parent).isKbOpened(), false);
  });
});
