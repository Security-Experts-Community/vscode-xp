import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveHostPath, resolveKbtHostPath, storeHostPath } from '../../tools/hostStoragePaths';

suite('portable host storage paths', () => {
  let temporaryDirectory: string;
  let storage: string;

  setup(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-storage-'));
    storage = path.join(
      temporaryDirectory,
      'current',
      'globalStorage',
      'securityexpertscommunity.xp'
    );
    fs.mkdirSync(storage, { recursive: true });
  });

  teardown(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));

  test('stores native paths relative to extension storage and resolves them on another host', () => {
    const relative = ['kbt', 'kbt.1.2', 'xp-sdk', 'cli', 'evt-xp-language-server'];
    const stored = storeHostPath(path.join(storage, ...relative), storage);
    assert.equal(stored, '${xpGlobalStorage}/' + relative.join('/'));
    const newStorage = path.join(temporaryDirectory, 'another-profile');
    assert.equal(resolveHostPath(stored, newStorage), path.join(newStorage, ...relative));
    assert.equal(storeHostPath(storage, storage), '${xpGlobalStorage}');
    assert.equal(resolveHostPath('${xpGlobalStorage}', newStorage), newStorage);
  });

  test('leaves external paths untouched and keeps the token within extension storage', () => {
    const external = path.join(storage + '-backup', 'kbt');
    assert.equal(storeHostPath(external, storage), external);
    assert.equal(resolveHostPath(external, storage), external);
    assert.equal(storeHostPath(undefined, storage), undefined);
    assert.equal(storeHostPath('kbt', storage), 'kbt');
    assert.equal(
      resolveHostPath('${xpGlobalStorage}/../outside', storage),
      '${xpGlobalStorage}/../outside'
    );
  });

  test('rejects an unresolvable storage token for a KBT path', () => {
    assert.equal(resolveKbtHostPath('${xpGlobalStorage}/../outside', storage), undefined);
    assert.equal(resolveKbtHostPath('${xpGlobalStorage}unsupported', storage), undefined);
  });

  test('recovers a missing legacy KBT path only when its corresponding target exists', () => {
    const oldStorage = path.join(
      temporaryDirectory,
      'old',
      'globalStorage',
      'securityexpertscommunity.xp'
    );
    const relative = path.join('kbt', 'kbt.1.2', 'xp-sdk', 'cli', 'evt-xp-language-server');
    const oldPath = path.join(oldStorage, relative);
    const newPath = path.join(storage, relative);
    assert.equal(resolveKbtHostPath(oldPath, storage), oldPath);

    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    fs.writeFileSync(newPath, '');
    assert.equal(resolveKbtHostPath(oldPath, storage), newPath);
    const relativeLegacyPath = path.relative(temporaryDirectory, oldPath);
    assert.equal(resolveKbtHostPath(relativeLegacyPath, storage), relativeLegacyPath);
    assert.equal(resolveKbtHostPath(oldPath.replace(/\//g, '\\'), storage), newPath);
    assert.equal(resolveHostPath(oldPath, storage), oldPath);
    assert.equal(
      storeHostPath(resolveKbtHostPath(oldPath, storage), storage),
      '${xpGlobalStorage}/' + relative.split(path.sep).join('/')
    );

    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, '');
    assert.equal(resolveKbtHostPath(oldPath, storage), oldPath);
  });
});
