import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { Configuration } from '../../models/configuration';
import { ContentFolder, ContentFolderType } from '../../models/content/contentFolder';
import { UnpackKbCommand } from '../../views/contentTree/commands/unpackKbCommand';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';

suite(UnpackKbCommand.name, () => {
  let root: string;
  let output: string;
  let packages: string;
  const first = '11111111-1111-1111-1111-111111111111';
  const second = '22222222-2222-2222-2222-222222222222';

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-xp-unpack-'));
    output = path.join(root, 'unpacked');
    packages = path.join(root, 'kb', 'packages');
    fs.mkdirSync(packages, { recursive: true });
  });

  teardown(() => fs.rmSync(root, { recursive: true, force: true }));

  function addPackage(guid: string, name: string) {
    const meta = path.join(output, 'packages', guid, '_meta');
    fs.mkdirSync(path.join(meta, 'i18n'), { recursive: true });
    fs.writeFileSync(path.join(meta, 'i18n', 'i18n_en.yaml'), 'Name: ' + JSON.stringify(name));
    fs.writeFileSync(path.join(meta, 'metainfo.yaml'), 'ObjectId: ' + guid);
  }

  test('сохраняет оба GUID при одинаковом названии пакетов', async () => {
    addPackage(first, 'Windows Base Package');
    addPackage(second, 'Windows Base Package');

    await UnpackKbCommand.importUnpackedContent(output, packages);

    assert.deepEqual(fs.readdirSync(packages).sort(), [first, second]);
    for (const guid of [first, second]) {
      const file = path.join(packages, guid, '_meta', 'metainfo.yaml');
      assert.equal(fs.readFileSync(file, 'utf8'), 'ObjectId: ' + guid);
    }
  });

  test('повторный импорт с новым названием обновляет подпись того же пакета', async () => {
    const config = { getContentRoots: () => [packages] } as Configuration;
    const tree = new ContentTreeProvider(path.dirname(packages), config);
    const parent = await ContentFolder.create(packages, ContentFolderType.ContentRoot);
    const directory = path.join(packages, first);
    const localization = path.join('_meta', 'i18n', 'i18n_en.yaml');
    const confirmed: string[][] = [];
    for (const name of ['Windows Base Package', 'Windows Security']) {
      addPackage(first, name);
      assert.equal(await UnpackKbCommand.importUnpackedContent(output, packages, {
        confirmOverwrite: async (collisions) => {
          confirmed.push([...collisions]);
          return true;
        }
      }), true);
      tree.invalidate([path.join(directory, localization)]);
      const children = await tree.getChildren(parent);
      assert.equal(children.length, 1);
      const item = tree.getTreeItem(children[0]);
      assert.equal(item.label, name);
      assert.equal(item.id, directory);
      assert.equal(item.resourceUri.fsPath, vscode.Uri.file(directory).fsPath);
    }
    assert.deepEqual(confirmed, [[path.join('packages', first, localization)]]);
  });

  test('не использует Name как путь и сохраняет соседние каталоги', async () => {
    addPackage(first, '../outside');
    addPackage(second, 'existing');
    for (const dir of [path.join(output, 'outside'), path.join(output, 'packages', 'existing')]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'marker'), 'original');
    }

    await UnpackKbCommand.importUnpackedContent(output, packages);

    assert.equal(fs.readFileSync(path.join(output, 'outside', 'marker'), 'utf8'), 'original');
    assert.equal(fs.readFileSync(path.join(packages, 'existing', 'marker'), 'utf8'), 'original');
    assert.deepEqual(fs.readdirSync(packages).sort(), [first, second, 'existing']);
  });

  test('сохраняет системное имя, пользовательские объекты, макросы и двоичные данные', async () => {
    addPackage('WindowsBase', 'Windows Base');
    const original = Buffer.from([0xff, 0x0d, 0x0a, 0x80]);
    for (const [directory, file] of [['objects', 'payload.bin'], ['common', 'macro.txt']]) {
      fs.mkdirSync(path.join(output, directory));
      fs.writeFileSync(path.join(output, directory, file), directory === 'objects' ? original : 'macro');
    }

    assert.equal(await UnpackKbCommand.importUnpackedContent(output, packages), true);

    assert.deepEqual(fs.readdirSync(packages).sort(), ['WindowsBase', 'payload.bin']);
    assert.deepEqual(fs.readFileSync(path.join(packages, 'payload.bin')), original);
    assert.equal(fs.readFileSync(path.join(path.dirname(packages), 'common', 'macro.txt'), 'utf8'), 'macro');
  });

  test('не импортирует ни один файл без подтверждения замены и защищает более новую версию', async () => {
    addPackage(first, 'Before');
    assert.equal(await UnpackKbCommand.importUnpackedContent(output, packages), true);
    const file = path.join(packages, first, '_meta', 'i18n', 'i18n_en.yaml');
    const existing = fs.readFileSync(file);
    addPackage(first, 'After');
    addPackage(second, 'Another Package');

    assert.equal(await UnpackKbCommand.importUnpackedContent(output, packages), false);
    assert.deepEqual(fs.readFileSync(file), existing);
    assert.deepEqual(fs.readdirSync(packages), [first]);

    const newer = 'Name: Concurrent change';
    await assert.rejects(() => UnpackKbCommand.importUnpackedContent(output, packages, {
      confirmOverwrite: async () => {
        fs.writeFileSync(file, newer);
        return true;
      }
    }));
    assert.equal(fs.readFileSync(file, 'utf8'), newer);
    assert.deepEqual(fs.readdirSync(packages), [first]);
  });

  test('отклоняет одинаковый путь из packages и objects до публикации', async () => {
    addPackage(first, 'Package');
    const duplicate = path.join(output, 'objects', first, '_meta', 'metainfo.yaml');
    fs.mkdirSync(path.dirname(duplicate), { recursive: true });
    fs.writeFileSync(duplicate, 'ObjectId: another');

    await assert.rejects(() => UnpackKbCommand.importUnpackedContent(output, packages), /same destination/);
    assert.deepEqual(fs.readdirSync(packages), []);
  });
});
