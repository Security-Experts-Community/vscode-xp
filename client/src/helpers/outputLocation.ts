import * as fs from 'fs';
import * as path from 'path';
import type { Configuration } from '../models/configuration';

export function contains(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export function resolveOutputPath(candidate: string): string {
  let current = path.resolve(candidate);
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...suffix);
    } catch (error) {
      const parent = path.dirname(current);
      if (parent === current || error.code !== 'ENOENT') throw error;
      // Do not turn a broken junction into a free output location.
      if (fs.lstatSync(current, { throwIfNoEntry: false })) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** A mounted output can have a physical alias, but its children must not redirect SDK writes. */
export function checkedOutputChild(root: string, child: string, config?: Configuration): string {
  const expected = path.join(resolveOutputPath(root), path.relative(root, child));
  if (!contains(root, child) || path.relative(expected, resolveOutputPath(child))) {
    throw new Error(config?.getMessage?.('Error.UnsafeSdkRuntime') ?? 'Unsafe SDK output path.');
  }
  return child;
}

/** A deletion includes a protected path if either spelling leads into the deleted tree. */
export function containsOutputPath(directory: string, candidates: readonly (string | undefined)[]): boolean {
  const target = path.toNamespacedPath(directory), physical = path.toNamespacedPath(resolveOutputPath(directory));
  return candidates.some(source => source && (contains(target, path.toNamespacedPath(source)) ||
    contains(physical, path.toNamespacedPath(resolveOutputPath(source)))));
}

/** Protect both file-watcher visibility and the source tree consumed by the SDK. */
export function overlapsContent(output: string, workspace: string, edr: boolean): boolean {
  const inputs = edr
    ? ['rules', 'resources/build-resources/common/rules_filters', 'common/rules_filters']
    : ['packages', 'common/rules_filters'];
  const roots = inputs.map(dir => path.join(workspace, dir));
  const overlaps = (out: string, root: string) => contains(root, out) || contains(out, root);
  if (contains(output, workspace) || roots.some(root => overlaps(output, root))) return true;
  const physical = resolveOutputPath(output);
  return contains(physical, resolveOutputPath(workspace)) ||
    roots.some(root => overlaps(physical, resolveOutputPath(root)));
}
