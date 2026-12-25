import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { Configuration } from '../../models/configuration';
import { ContentFolder, ContentFolderType } from '../../models/content/contentFolder';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';

suite('Обновление названия пакета при сохранении', () => {
  const guid = '11111111-1111-1111-1111-111111111111';
  let root: string;
  let packages: string;
  let tree: ContentTreeProvider;
  let saved: vscode.EventEmitter<vscode.TextDocument>;
  let changed: vscode.EventEmitter<vscode.Uri>;
  let subscriptions: vscode.Disposable[];
  let refreshes: number;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-xp-save-'));
    packages = path.join(root, 'kb', 'packages');
    const meta = path.join(packages, guid, '_meta');
    fs.mkdirSync(path.join(meta, 'i18n'), { recursive: true });
    fs.writeFileSync(path.join(meta, 'metainfo.yaml'), 'ObjectId: TEST-PKG-1');
    const config = { getContentRoots: () => [packages] } as Configuration;
    tree = new ContentTreeProvider(path.dirname(packages), config);
    saved = new vscode.EventEmitter<vscode.TextDocument>();
    changed = new vscode.EventEmitter<vscode.Uri>();
    const created = new vscode.EventEmitter<vscode.Uri>();
    const deleted = new vscode.EventEmitter<vscode.Uri>();
    subscriptions = [];
    tree.watchKnowledgebase(
      { subscriptions },
      {
        onDidSaveTextDocument: saved.event,
        createFileSystemWatcher: () => ({
          ignoreCreateEvents: false,
          ignoreChangeEvents: false,
          ignoreDeleteEvents: false,
          onDidCreate: created.event,
          onDidChange: changed.event,
          onDidDelete: deleted.event,
          dispose: () => {
            created.dispose();
            changed.dispose();
            deleted.dispose();
          }
        })
      }
    );
    refreshes = 0;
    tree.onDidChangeTreeData(() => refreshes++);
  });

  teardown(() => {
    subscriptions.forEach((s) => s.dispose());
    saved.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function save(uri: vscode.Uri) {
    saved.fire({ uri } as vscode.TextDocument);
  }

  const waitForChanges = () => new Promise((resolve) => setTimeout(resolve, 350));

  for (const locale of ['ru', 'en']) {
    test(`перечитывает i18n_${locale}.yaml без события файловой системы`, async () => {
      const directory = path.join(packages, guid);
      const file = path.join(directory, '_meta', 'i18n', `i18n_${locale}.yaml`);
      const parent = await ContentFolder.create(packages, ContentFolderType.ContentRoot);
      fs.writeFileSync(file, 'Name: Before');
      assert.equal((await tree.getChildren(parent))[0].label, 'Before');

      fs.writeFileSync(file, 'Name: After');
      save(vscode.Uri.file(file));
      await waitForChanges();

      assert.equal(refreshes, 1);
      const [item] = await tree.getChildren(parent);
      assert.equal(item.label, 'After');
      assert.equal(item.getDirectoryPath(), directory);
    });
  }

  test('объединяет сохранение и уведомление файловой системы', async () => {
    const uri = vscode.Uri.file(path.join(packages, guid, '_meta', 'i18n', 'i18n_ru.yaml'));
    save(uri);
    changed.fire(uri);
    await waitForChanges();
    assert.equal(refreshes, 1);
  });

  test('сохраняет обновление по внешнему изменению без сохранения в редакторе', async () => {
    changed.fire(vscode.Uri.file(path.join(packages, guid, '_meta', 'i18n', 'i18n_ru.yaml')));
    await waitForChanges();
    assert.equal(refreshes, 1);
  });

  test('игнорирует другие базы, обычные папки, правила и виртуальные документы', async () => {
    const file = path.join('_meta', 'i18n', 'i18n_en.yaml');
    save(vscode.Uri.file(path.join(root, 'kb-other', 'packages', guid, file)));
    save(vscode.Uri.file(path.join(packages, 'windows', file)));
    save(vscode.Uri.file(path.join(packages, guid, 'rule', 'i18n', 'i18n_en.yaml')));
    save(vscode.Uri.file(path.join(packages, guid, file)).with({ scheme: 'git' }));
    await waitForChanges();
    assert.equal(refreshes, 0);
  });

  test('отписывается от сохранений при освобождении ресурсов расширения', async () => {
    subscriptions.splice(0).forEach((s) => s.dispose());
    save(vscode.Uri.file(path.join(packages, guid, '_meta', 'i18n', 'i18n_en.yaml')));
    await waitForChanges();
    assert.equal(refreshes, 0);
  });
});
