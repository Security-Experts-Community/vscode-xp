import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SortHelper } from '../../helpers/sortHelper';
import { ContentFolder, ContentFolderType } from '../../models/content/contentFolder';

suite('Названия пакетов в дереве объектов', () => {
  const guid = '8F14E45F-ceea-167a-5a36-ded4bea2543a';
  let root: string;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-xp-label-'));
  });

  teardown(() => fs.rmSync(root, { recursive: true, force: true }));

  function createPackage(name: string, ru?: string, en?: string) {
    const directory = path.join(root, name);
    const meta = path.join(directory, '_meta');
    const i18n = path.join(meta, 'i18n');
    fs.mkdirSync(i18n, { recursive: true });
    fs.writeFileSync(path.join(meta, 'metainfo.yaml'), 'ObjectId: LOC-PKG-1');
    if (ru !== undefined) fs.writeFileSync(path.join(i18n, 'i18n_ru.yaml'), ru);
    if (en !== undefined) fs.writeFileSync(path.join(i18n, 'i18n_en.yaml'), en);
    return directory;
  }

  function folder(directory: string, language: string) {
    return ContentFolder.create(directory, ContentFolderType.PackageFolder, language);
  }

  test('язык меняет только подпись, путь и системное имя сохраняются', async () => {
    const dir = createPackage(guid, 'Name: Базовый пакет Windows', 'Name: Windows Base Package');
    const ru = await folder(dir, 'ru');
    const en = await folder(dir, 'en');
    assert.equal(ru.label, 'Базовый пакет Windows');
    assert.equal(en.label, 'Windows Base Package');
    for (const item of [ru, en]) {
      assert.equal(item.getName(), guid);
      assert.equal(item.getDirectoryPath(), dir);
      assert.equal(item.description, 'LOC-PKG-1');
      assert.equal(item.tooltip, dir);
    }
    assert.deepEqual(fs.readdirSync(root), [guid]);
  });

  test('использует вторую локализацию, если первая отсутствует или повреждена', async () => {
    const dir = createPackage(guid, undefined, 'Name: "  Security / Network  "');
    assert.equal((await folder(dir, 'ru-RU')).label, 'Security / Network');
    createPackage(guid, 'Name: Сеть', 'Name: [');
    assert.equal((await folder(dir, 'en')).label, 'Сеть');
  });

  test('сохраняет GUID без подходящей локализации', async () => {
    const dir = createPackage(guid);
    assert.equal((await folder(dir, 'ru')).label, guid);
    for (const yaml of [
      '',
      'Name: 42',
      'Name: [test]',
      'Name: "  "',
      'Name: ../outside',
      'Name: ['
    ]) {
      createPackage(guid, yaml);
      assert.equal((await folder(dir, 'ru')).label, guid, yaml);
    }
  });

  test('не заменяет имя обычной папки, пакета с префиксом или невалидным GUID', async () => {
    for (const name of ['windows', 'prefix-' + guid, guid + '-suffix', 'Z' + guid.slice(1)]) {
      const dir = createPackage(name, 'Name: Название');
      assert.equal((await folder(dir, 'ru')).label, name);
    }
    const dir = createPackage(guid, 'Name: Название');
    const ordinary = await ContentFolder.create(dir, ContentFolderType.AnotherFolder, 'ru');
    assert.equal(ordinary.label, guid);
  });

  test('сортирует пакеты по подписям и различает одноимённые пакеты по пути', async () => {
    const dir = createPackage(guid, 'Name: Alpha');
    const other = createPackage('11111111-1111-1111-1111-111111111111', 'Name: Zulu');
    const alpha = await folder(dir, 'ru');
    const zulu = await folder(other, 'ru');
    assert.ok(SortHelper.contentItemComparer(alpha, zulu) < 0);
    createPackage(path.basename(other), 'Name: Alpha');
    const same = await folder(other, 'ru');
    assert.equal(same.label, alpha.label);
    assert.notEqual(same.getDirectoryPath(), alpha.getDirectoryPath());
    assert.notEqual(SortHelper.contentItemComparer(alpha, same), 0);
  });

  test('распознаёт изменения локализации пакета отдельно от локализации правил', () => {
    const isLabel = ContentFolder.isPackageLocalizationFile.bind(ContentFolder);
    for (const file of ['i18n_en.yaml', 'i18n_ru.yaml']) {
      assert.ok(isLabel(path.join(root, guid, '_meta', 'i18n', file)));
      assert.ok(!isLabel(path.join(root, 'windows', '_meta', 'i18n', file)));
      assert.ok(!isLabel(path.join(root, guid, 'rule', 'i18n', file)));
    }
  });
});
