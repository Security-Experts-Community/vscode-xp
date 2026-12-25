import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { checkedOutputChild } from '../helpers/outputLocation';
import type { Configuration } from '../models/configuration';

const session = ownedDirectoryName();
const resultKinds = ['normalization', 'correlation', 'localization', 'integration'] as const;
export type ResultKind = (typeof resultKinds)[number];
export type CleanupTarget = 'runs' | 'results' | 'cache';

function ownedDirectoryName(): string {
  return `${process.pid}-${randomBytes(8).toString('hex')}`;
}

function isFinished(name: string): boolean {
  const match = /^([1-9]\d{0,9})-[a-f0-9]{16}$/.exec(name);
  if (!match) {
    return false;
  }
  try {
    // Сигнал 0 только проверяет существование процесса другого окна VS Code.
    process.kill(Number(match[1]), 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function isDirectory(directory: string): Promise<boolean> {
  // Не переходим по ссылкам даже внутри каталога XP.
  return fs.promises.lstat(directory).then(
    (stat) => stat.isDirectory(),
    (error) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  );
}

/** У нескольких баз знаний может быть один и тот же xpConfig.outputDirectoryPath. */
export class RuntimeDirectories {
  public readonly root: string;
  public readonly lsp: string;
  public readonly runs: string;
  public readonly cache: string;

  constructor(private readonly output: string, workspace: string, private readonly config?: Configuration) {
    const key = createHash('sha256')
      .update(workspace || '')
      .digest('hex')
      .slice(0, 12);
    this.root = path.join(output, 'xp-' + key);
    this.lsp = path.join(this.root, 'lsp');
    this.runs = path.join(this.root, 'runs', session);
    this.cache = path.join(this.root, 'cache');
  }

  public newRun(rootFolder?: string): string {
    const directory = path.join(this.runs, rootFolder ?? '', randomBytes(8).toString('hex'));
    return checkedOutputChild(this.output, directory, this.config);
  }

  public newResult(kind: ResultKind): string {
    const directory = path.join(this.root, 'results', kind, ownedDirectoryName());
    return checkedOutputChild(this.output, directory, this.config);
  }

  public async clean(target: CleanupTarget, automatic = false): Promise<number> {
    const base = path.join(this.root, target);
    if (!(await isDirectory(this.root)) || !(await isDirectory(base))) {
      return 0;
    }
    if (target === 'cache') {
      await fs.promises.rm(base, { recursive: true, force: true });
      return 1;
    }

    const parents = target === 'runs' ? [base] : resultKinds.map((kind) => path.join(base, kind));
    const expiry = Date.now() - 7 * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const parent of parents) {
      if (!(await isDirectory(parent))) continue;
      for (const entry of await fs.promises.readdir(parent, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isFinished(entry.name)) continue;
        const directory = path.join(parent, entry.name);
        if (
          automatic &&
          target === 'results' &&
          (await fs.promises.stat(directory)).mtimeMs > expiry
        ) {
          continue;
        }
        await fs.promises.rm(directory, { recursive: true, force: true });
        removed++;
      }
    }
    return removed;
  }
}
