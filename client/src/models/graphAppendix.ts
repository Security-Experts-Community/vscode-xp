import * as fs from 'fs';
import * as path from 'path';

export type GraphAppendixSource = 'auto' | 'workspace' | 'kbt';

/** Only the trusted local SIEM graph uses the repository contract.
 * Unit normalization has a separate comparison policy and its own SDK inputs.
 */
export function graphAppendix(
  kb: string | undefined, source: GraphAppendixSource, required: (file: string) => Error
): string | undefined {
  if (source === 'kbt') return undefined;
  const parts = ['contracts', 'xp_appendix', 'appendix.xp'];
  if (!kb) {
    if (source === 'workspace') throw required(path.join(...parts));
    return undefined;
  }
  const candidate = path.join(kb, ...parts);
  let file = kb;
  for (const component of parts) {
    file = path.join(file, component);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (source === 'workspace') throw required(candidate);
        return undefined;
      }
      throw error;
    }
    // Never switch to a different contract on an unreadable or linked entry.
    if (st.isSymbolicLink() || (file === candidate ? !st.isFile() || !st.size : !st.isDirectory())) {
      throw required(file);
    }
  }
  fs.accessSync(candidate, fs.constants.R_OK);
  return candidate;
}
