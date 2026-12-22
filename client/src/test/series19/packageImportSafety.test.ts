import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  containedImportPath, ImportValidationError, inspectUnpackedTree, readImportDestination
} from '../../helpers/kbImportSafety';

suite('Package import validation without kbpack', () => {
  test('rejects links anywhere in the staging tree', async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-package-import-'));
    try {
      const root = path.join(directory, 'content');
      const unrelated = path.join(directory, 'unrelated');
      const outside = path.join(unrelated, 'table.tl');
      const other = path.join(root, 'unrecognized-root');
      const junction = path.join(other, 'link');
      await fs.promises.mkdir(other, { recursive: true });
      await fs.promises.mkdir(unrelated);
      await fs.promises.writeFile(outside, 'outside');

      await fs.promises.symlink(unrelated, junction, process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(() => inspectUnpackedTree(root), ImportValidationError);
      await fs.promises.unlink(junction);
      await fs.promises.link(outside, path.join(other, 'table.tl'));
      await assert.rejects(() => inspectUnpackedTree(root), ImportValidationError);
      assert.strictEqual(await fs.promises.readFile(outside, 'utf8'), 'outside');
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });

  test('the scanner preserves bytes on cancellation and the destination reader refuses outside paths', async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-package-import-'));
    try {
      const root = path.join(directory, 'kb');
      const staged = path.join(root, 'staged.txt');
      const outside = path.join(directory, 'elsewhere.txt');
      await fs.promises.mkdir(root);
      await fs.promises.writeFile(staged, 'staged');
      await fs.promises.writeFile(outside, 'outside');
      assert.deepStrictEqual(await inspectUnpackedTree(root), [staged]);
      const interrupted = new Error('Cancel package inspection');
      await assert.rejects(() => inspectUnpackedTree(root, () => { throw interrupted; }), error => error === interrupted);
      assert.throws(() => containedImportPath(root, path.relative(root, outside)), ImportValidationError);
      await assert.rejects(() => readImportDestination(root, outside), ImportValidationError);
      assert.strictEqual((await readImportDestination(root, staged))?.toString(), 'staged');
      assert.strictEqual(await fs.promises.readFile(outside, 'utf8'), 'outside');
      assert.strictEqual(await readImportDestination(root, path.join(root, 'not-created.txt')), undefined);
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });
});
