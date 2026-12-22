import * as path from 'path';

import { XpException } from '../xpException';

/** Match a directory against declared roots. This does not authorize symlink traversal. */
export function contentRootFor(directory: string, roots: readonly string[]): string {
  if (directory && path.isAbsolute(directory)) {
    const target = path.resolve(directory);
    const parents = roots.filter(root => {
      if (!root || !path.isAbsolute(root)) return false;
      const relative = path.relative(root, target);
      return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
    });
    if (parents.length) {
      const match = parents.map(root => path.resolve(root)).sort((a, b) => b.length - a.length)[0];
      // The Windows comparison ignores case. Keep the spelling used by the document.
      return path.resolve(target, path.relative(target, match));
    }
  }
  throw new XpException(`Content path '${directory}' is outside the configured roots [${roots.map(root => path.basename(root)).join(', ')}].`);
}
