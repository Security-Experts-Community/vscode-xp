import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Configuration } from '../../models/configuration';
import { InitKBRootCommand } from '../../views/contentTree/commands/initKnowledgebaseRootCommand';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';

const required = ['packages', path.join('_extra', 'tabular_lists'), path.join('resources', 'build-resources')];
const config = { getRequiredRootDirectories: () => required } as Configuration;

suite('Knowledge base root initialization', () => {
  test('awaits the entire root layout before refresh and preserves a populated root on retry', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-kb-initialize-'));
    const refresh = ContentTreeProvider.refresh;
    const mkdir = fs.promises.mkdir;
    const snapshots: string[][] = [];
    const operations: Promise<unknown>[] = [];
    let release: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const existing = () => required.filter(relative => fs.existsSync(path.join(root, relative)));
    const keep = path.join(root, 'README.md');
    const original = Buffer.from([35, 32, 75, 66, 13, 10]);
    ContentTreeProvider.refresh = async () => { snapshots.push(existing()); };
    fs.promises.mkdir = ((target, options) => {
      if (typeof target !== 'string' || !path.resolve(target).startsWith(root + path.sep)) {
        return mkdir(target, options);
      }
      const operation = wait.then(() => mkdir(target, options));
      operations.push(operation);
      return operation;
    }) as typeof fs.promises.mkdir;
    try {
      await fs.promises.writeFile(keep, original);
      const initialization = InitKBRootCommand.execute(config, root);
      const whilePending = snapshots.length;
      release();
      await initialization;
      await Promise.all(operations);
      await InitKBRootCommand.execute(config, root);
      assert.equal(whilePending, 0, 'refresh must wait for mkdir');
      assert.deepEqual(snapshots, [required, required]);
      assert.deepEqual(await fs.promises.readFile(keep), original);
    } finally {
      release();
      ContentTreeProvider.refresh = refresh;
      fs.promises.mkdir = mkdir;
      await Promise.allSettled(operations);
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test('reports a blocking file and preserves it and an already existing package', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-kb-initialize-conflict-'));
    const refresh = ContentTreeProvider.refresh;
    let refreshes = 0;
    ContentTreeProvider.refresh = async () => { refreshes++; };
    const blocker = path.join(root, '_extra');
    const collateral = path.join(root, 'packages', 'rule.co');
    try {
      await fs.promises.mkdir(path.dirname(collateral));
      await fs.promises.writeFile(blocker, 'do not overwrite');
      await fs.promises.writeFile(collateral, 'keep this rule');
      await assert.rejects(InitKBRootCommand.execute(config, root), (error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' || error.code === 'EEXIST' || error.code === 'ENOTDIR');
      assert.equal(refreshes, 0);
      assert.equal(await fs.promises.readFile(blocker, 'utf8'), 'do not overwrite');
      assert.equal(await fs.promises.readFile(collateral, 'utf8'), 'keep this rule');
    } finally {
      ContentTreeProvider.refresh = refresh;
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
