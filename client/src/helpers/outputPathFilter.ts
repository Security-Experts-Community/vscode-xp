import * as path from 'path';

/**
 * A configured XP output directory may still be inside the opened KB. A Check MR
 * branch snapshot (~124k files), SDK stages and reports created there are not KB content, but the
 * workspace-wide '**' watchers treated every created .xp/.co/tests file as a content change: tree
 * refresh, content revision bumps and macro re-checks per file, which slowed a snapshot from ~2.5 to
 * ~8 minutes and timed it out. Watchers drop events under the output roots.
 */
export function createOutputPathFilter(config: { getOutputRootDirectoryPath(): string; getBaseOutputDirectoryPath?(): string }):
  (fsPath: string) => boolean {
  const key = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  let cached: { at: number; roots: string[] } | undefined;
  const roots = () => {
    // Settings can change at runtime; re-read cheaply at most once a second.
    if (cached && Date.now() - cached.at < 1000) return cached.roots;
    const values: string[] = [];
    for (const read of [() => config.getOutputRootDirectoryPath(), () => config.getBaseOutputDirectoryPath?.()]) {
      try { const value = read(); if (value) values.push(key(value)); } catch { /* invalid output setting: filter nothing */ }
    }
    cached = { at: Date.now(), roots: values };
    return values;
  };
  return (fsPath: string) => {
    const file = key(fsPath);
    return roots().some(root => file === root || file.startsWith(root + path.sep));
  };
}
