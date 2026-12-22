import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ContentWriteConflictError, withContentWriteLock } from '../../helpers/resourceWriteCoordinator';
import { Configuration } from '../../models/configuration';
import { Macros } from '../../models/content/macros';
import type { RuleBaseItem } from '../../models/content/ruleBaseItem';
import { CreateMacroCommand } from '../../views/contentTree/commands/createMacrosCommand';

suite('Macro creation conflicts', () => {
  let root: string;
  let config: Configuration;
  let command: CreateMacroCommand;

  setup(async () => {
    root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-macro-creation-')));
    config = {
      getKbFullPath: () => root,
      getMessage: (name: string) => name,
      getContentPrefix: () => ''
    } as Configuration;
    const parent = { getDirectoryPath: () => root } as RuleBaseItem;
    command = new CreateMacroCommand(config, parent);
  });

  teardown(async () => {
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test('another writer in the parent directory blocks creation before reservation', async () => {
    let entered: () => void;
    let release: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const writing = withContentWriteLock(root, async () => { entered(); await wait; });
    try {
      await Promise.race([ready, writing]);
      await assert.rejects(command.create('Concurrent_Filter'), error =>
        error instanceof ContentWriteConflictError && error.kind === 'busy');
      assert.deepEqual(await fs.promises.readdir(root), []);
    } finally {
      release();
      await writing;
    }
  });

  test('retains metadata created by another writer inside the reservation', async () => {
    const getConfiguration = Configuration.get;
    const createMacro = Macros.create;
    const target = path.join(root, 'Concurrent_Filter');
    const metadata = path.join(target, 'metainfo.yaml');
    const foreign = Buffer.from('# Created by another writer\nFilter: { UseAsEventName: false }\n');
    Configuration.get = () => config;
    Macros.create = async (name, parentPath) => {
      await fs.promises.writeFile(metadata, foreign, { flag: 'wx' });
      return createMacro(name, parentPath);
    };
    try {
      await assert.rejects(command.create('Concurrent_Filter'), /metainfo\.yaml/);
      assert.deepEqual(await fs.promises.readFile(metadata), foreign);
      assert.deepEqual(await fs.promises.readdir(target), ['metainfo.yaml']);
    } finally {
      Macros.create = createMacro;
      Configuration.get = getConfiguration;
    }
  });
});
