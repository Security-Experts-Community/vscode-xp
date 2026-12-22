import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { Configuration } from '../../models/configuration';
import { ContentFolder, ContentFolderType } from '../../models/content/contentFolder';
import { ExplorerBackend, ExplorerFilter, explorerTypes } from '../../views/contentTree/contentExplorerUi';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';

suite('Localized packages in the native and search trees', () => {
  test('sorts by visible label and keeps GUIDs and Git paths for both search forms', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-localized-package-tree-'));
    const packages = path.join(root, 'packages');
    const zulu = path.join(packages, '11111111-1111-1111-1111-111111111111');
    const alpha = path.join(packages, '22222222-2222-2222-2222-222222222222');
    const config = { getContentRoots: () => [packages] } as Configuration;
    const tree = new ContentTreeProvider(root, config);
    const readPackageLabel = ContentFolder.readPackageLabel;

    try {
      for (const [directory, name] of [[zulu, 'Network Zulu'], [alpha, 'Network Alpha']]) {
        const meta = path.join(directory, '_meta');
        fs.mkdirSync(path.join(meta, 'i18n'), { recursive: true });
        fs.writeFileSync(path.join(meta, 'metainfo.yaml'), 'ObjectId: LOC-PKG-1');
        fs.writeFileSync(path.join(meta, 'i18n', 'i18n_en.yaml'), `Name: ${name}`);
      }

      const parent = await ContentFolder.create(packages, ContentFolderType.ContentRoot);
      const native = await tree.getChildren(parent);
      assert.deepEqual(native.map(item => item.label), ['Network Alpha', 'Network Zulu']);
      assert.equal(native[0].description, 'LOC-PKG-1');

      const backend: ExplorerBackend = {
        entries: async () => ({ items: [], folders: [packages, zulu, alpha], warnings: [], completed: true }),
        relations: async () => ({ results: [], warnings: [], completed: true })
      };
      const filter: ExplorerFilter = {
        query: 'network', types: [...explorerTypes], target: 'folders', layout: 'list'
      };
      const labelReads = new Map<string, number>();
      ContentFolder.readPackageLabel = (directory, language) => {
        labelReads.set(directory, (labelReads.get(directory) ?? 0) + 1);
        return readPackageLabel.call(ContentFolder, directory, language);
      };
      Object.assign(tree, { backend, filter });
      const byLabel = await tree.getChildren();
      assert.deepEqual(byLabel.map(item => item.label), ['Network Alpha', 'Network Zulu']);

      for (const item of [native[0], byLabel[0]]) {
        const treeItem = tree.getTreeItem(item);
        assert.equal(item.contextValue, ContentFolderType.PackageFolder);
        assert.equal(item.getName(), path.basename(alpha));
        assert.equal(item.getDirectoryPath(), alpha);
        assert.equal(treeItem.id, alpha);
        assert.equal(treeItem.resourceUri?.toString(), vscode.Uri.file(alpha).toString());
        assert.equal(treeItem.tooltip, alpha);
      }

      for (const query of [path.basename(alpha), path.relative(root, alpha)]) {
        filter.query = query;
        tree.refresh();
        const result = await tree.getChildren();
        assert.deepEqual(result.map(item => item.getDirectoryPath()), [alpha]);
        assert.equal(result[0].label, 'Network Alpha');
      }
      assert.equal(labelReads.get(alpha), 1);
      assert.equal(labelReads.get(zulu), 1);

      const localization = path.join(alpha, '_meta', 'i18n', 'i18n_en.yaml');
      fs.writeFileSync(localization, 'Name: Network Updated');
      filter.query = 'network';
      tree.invalidate([localization]);
      assert.deepEqual((await tree.getChildren()).map(item => item.label), ['Network Updated', 'Network Zulu']);
      assert.equal(labelReads.get(alpha), 2);
      assert.equal(labelReads.get(zulu), 1);
    } finally {
      ContentFolder.readPackageLabel = readPackageLabel;
      tree.refresh();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
