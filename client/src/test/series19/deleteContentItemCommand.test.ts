import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Uri } from 'vscode';
import { ContentWriteConflictError, withContentWriteLock } from '../../helpers/resourceWriteCoordinator';
import type { Configuration } from '../../models/configuration';
import type { ContentTreeBaseItem } from '../../models/content/contentTreeBaseItem';
import { DeleteContentItemCommand } from '../../views/contentTree/commands/deleteContentItemCommand';

suite('Content deletion conflicts', () => {
  test('an active write blocks trashing an ancestor directory', async () => {
    const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-content-delete-')));
    const directory = path.join(root, 'Target');
    const file = path.join(directory, 'filter.flt');
    const config = { getKbFullPath: () => root, getContentRoots: () => [root] } as Configuration;
    const item = { contextValue: 'Macros', getDirectoryPath: () => directory } as ContentTreeBaseItem;
    const command = new DeleteContentItemCommand(config, [item]);
    const calls: unknown[] = [];
    const trash = async (uri: Uri, options: { recursive: boolean; useTrash: boolean }) => {
      calls.push({ target: uri.fsPath, ...options });
    };

    try {
      await fs.promises.mkdir(directory);
      await fs.promises.writeFile(file, 'original filter');
      let entered: () => void;
      let release: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const wait = new Promise<void>(resolve => { release = resolve; });
      const writing = withContentWriteLock(file, async () => { entered(); await wait; });
      try {
        await Promise.race([ready, writing]);
        await assert.rejects(command.deleteConfirmedTargets([directory], trash), error =>
          error instanceof ContentWriteConflictError && error.kind === 'busy');
        assert.deepEqual(calls, []);
        assert.equal(await fs.promises.readFile(file, 'utf8'), 'original filter');
      } finally {
        release();
        await writing;
      }

      await command.deleteConfirmedTargets([directory], trash);
      const expectedPath = process.platform === 'win32'
        ? directory.replace(/^[A-Z](?=:)/, drive => drive.toLowerCase())
        : directory;
      assert.deepEqual(calls, [{ target: expectedPath, recursive: true, useTrash: true }]);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
