import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeFolderMetadata } from '../../views/contentTree/nativeFolderMetadata';

suite('Native folder metadata after an external edit', () => {
  test('observes a changed YAML with preserved mtime and does not share mutable drafts', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-folder-metadata-'));
    try {
      const file = path.join(root, 'metainfo.yaml');
      const source = 'Name: Old\nATTACK:\n  TA0001: [T1234]\n';
      await fs.promises.writeFile(file, source);
      const store = new NativeFolderMetadata();
      const first = await store.read(root);
      first.setName('Unsaved draft');
      first.getAttacks()[0].Techniques.push('T9999');

      const sameSource = await store.read(root);
      assert.notStrictEqual(sameSource, first);
      assert.strictEqual(sameSource.getName(), 'Old');
      assert.deepStrictEqual(sameSource.getAttacks()[0].Techniques, ['T1234']);

      const previous = await fs.promises.stat(file);
      await fs.promises.writeFile(file, source.replace('Old', 'New'));
      await fs.promises.utimes(file, previous.atime, previous.mtime);
      assert.strictEqual((await store.read(root)).getName(), 'New');
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
