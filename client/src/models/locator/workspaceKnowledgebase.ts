import * as fs from 'fs';
import * as path from 'path';
import { isWithinRepositoryPath } from '../../helpers/repositoryPaths';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';

/** A nested KB must still belong to an open folder, even after a link replacement. */
export function isOpenWorkspacePath(folders: readonly string[], candidate: string): boolean {
  return !!candidate && path.isAbsolute(candidate) && folders.some(folder => {
    if (!isWithinRepositoryPath(folder, candidate)) return false;
    if (!path.relative(folder, candidate)) return true;
    try {
      const expected = path.resolve(fs.realpathSync(folder), path.relative(folder, candidate));
      return !path.relative(expected, fs.realpathSync(candidate));
    } catch { return false; }
  });
}

async function directory(root: string, name: string): Promise<boolean> {
  try { return (await fs.promises.lstat(path.join(root, name))).isDirectory(); }
  catch { return false; }
}

// An unrelated monorepo may also contain packages/. Require both KB markers
// for automatic discovery, but keep support for explicitly opened minimal KBs.
async function looksLikeKb(root: string, minimal = false): Promise<boolean> {
  return await directory(root, 'packages') && (minimal || await directory(root, 'common')) ||
    await directory(root, 'rules') && await directory(root, 'resources');
}

/** Select one stable root for the tree, SDK and editors when the extension activates. */
export async function resolveWorkspaceKbRoot(folders: readonly string[], dockerHost?: string): Promise<string | undefined> {
  if (!folders.length) return undefined;
  if (dockerHost && isOpenWorkspacePath(folders, dockerHost) && await looksLikeKb(dockerHost, true)) {
    return path.resolve(dockerHost);
  }
  for (const folder of folders) if (await looksLikeKb(folder)) return folder;
  for (const folder of folders) {
    const nested = path.join(folder, 'knowledgebase');
    if (isOpenWorkspacePath([folder], nested) && await looksLikeKb(nested, true)) return nested;
  }
  // Inspect only direct children. Never choose between arbitrary sibling checkouts.
  const matches = new Set<string>();
  for (const folder of folders) {
    const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => []);
    await runWithConcurrency(entries, 8, async entry => {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') return;
      const child = path.join(folder, entry.name);
      if (await looksLikeKb(child) && isOpenWorkspacePath([folder], child)) matches.add(child);
    });
  }
  if (matches.size === 1) return [...matches][0];
  for (const folder of folders) if (await looksLikeKb(folder, true)) return folder;
  // An empty workspace folder can still be initialized from the tree.
  return folders[0];
}
