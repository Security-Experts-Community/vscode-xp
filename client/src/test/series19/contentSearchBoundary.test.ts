import * as assert from 'assert';
import * as path from 'path';
import { ContentSearchTree, contentPathKey } from '../../views/contentTree/contentSearchTree';
import type { ExplorerEntry } from '../../views/contentTree/contentExplorerUi';

suite('Search projection stays inside the content root', () => {
  const root = path.resolve('example', 'kb');
  const owner = path.join(root, 'packages', 'rule');
  const sibling = path.join(path.dirname(root), 'kb-sibling', 'packages', 'rule');
  const entries = [owner, sibling].map((directory): ExplorerEntry => ({
    path: path.join(directory, 'rule.co'), name: 'Example', kind: 'correlation', id: directory
  }));

  test('a pinned sibling with the same root prefix is excluded from list and tree', () => {
    for (const layout of ['list', 'tree'] as const) {
      const projection = new ContentSearchTree(root, entries, layout, sibling);
      assert.strictEqual(projection.nodes.size, layout === 'list' ? 1 : 3);
      assert.strictEqual(projection.nodes.get(contentPathKey(owner))?.entry, entries[0]);
      assert.ok(!projection.nodes.has(contentPathKey(sibling)));
    }
  });
});
