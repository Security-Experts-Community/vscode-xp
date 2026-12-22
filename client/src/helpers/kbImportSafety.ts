import * as fs from 'fs';
import * as path from 'path';

export type ImportValidationReason =
  | 'unsafe-path'
  | 'empty-content';

/** An expected refusal of package content, not a failure to launch the SDK. */
export class ImportValidationError extends Error {
  public constructor(public readonly reason: ImportValidationReason, detail: string) {
    super(detail);
  }
}

/** Decode UTF-8 only when it can be written back without replacing any bytes. */
export function decodeImportText(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : undefined;
}

export function containedImportPath(root: string, relative: string): string {
  const target = path.resolve(root, relative);
  const child = path.relative(path.resolve(root), target);
  if (!child || child === '..' || child.startsWith('..' + path.sep) || path.isAbsolute(child))
    throw new ImportValidationError(
      'unsafe-path', `Imported path is outside its staging directory: ${relative}`
    );
  return target;
}

/** Validate the entire externally generated tree before any fixer reads/writes its contents. */
export async function inspectUnpackedTree(root: string, cancelled?: () => void): Promise<string[]> {
  cancelled?.();
  const rootStat = await fs.promises.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new ImportValidationError('unsafe-path', `Invalid unpacked package directory: ${root}`);
  const files: string[] = [];
  const realRoot = await fs.promises.realpath(root);
  const visit = async (entry: string): Promise<void> => {
    cancelled?.();
    const stat = await fs.promises.lstat(entry);
    if (stat.isSymbolicLink())
      throw new ImportValidationError(
        'unsafe-path',
        `Symbolic links and junctions are not supported in an imported package: ${entry}`
      );
    const real = await fs.promises.realpath(entry);
    const relative = path.relative(realRoot, real);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw new ImportValidationError(
        'unsafe-path', `Imported path resolves outside its staging directory: ${entry}`
      );
    if (stat.isDirectory()) {
      const names = await fs.promises.readdir(entry);
      const folded = new Set<string>();
      for (const name of names) {
        const key = name.toLocaleLowerCase('en-US');
        if (folded.has(key))
          throw new ImportValidationError(
            'unsafe-path', `Case-colliding paths in imported package: ${entry}`
          );
        folded.add(key);
        await visit(path.join(entry, name));
      }
    } else if (stat.isFile() && stat.nlink === 1) files.push(entry);
    else throw new ImportValidationError(
      'unsafe-path', `Unsupported imported filesystem entry: ${entry}`
    );
  };
  await visit(root);
  return files;
}

/** Read only an ordinary destination whose existing parent chain is inside this KB. */
export async function readImportDestination(
  root: string,
  file: string
): Promise<Buffer | undefined> {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  containedImportPath(root, relative);
  let current = path.resolve(root);
  const components = relative.split(path.sep);
  for (let index = -1; index < components.length; index++) {
    if (index >= 0) current = path.join(current, components[index]);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
    if (stat.isSymbolicLink())
      throw new ImportValidationError(
        'unsafe-path', `Import destination uses a symbolic link or junction: ${current}`
      );
    if (index < components.length - 1 && !stat.isDirectory())
      throw new ImportValidationError(
        'unsafe-path', `Import destination parent is not a directory: ${current}`
      );
    if (index === components.length - 1 && !stat.isFile())
      throw new ImportValidationError(
        'unsafe-path', `Import destination is not a regular file: ${current}`
      );
  }
  return fs.promises.readFile(file);
}
