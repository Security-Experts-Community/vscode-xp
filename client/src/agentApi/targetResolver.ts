import * as fs from 'fs';
import * as path from 'path';

import { Configuration } from '../models/configuration';
import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { isWithinAgentRoot } from '../helpers/repositoryPaths';
import { AgentError } from './contracts';
import { ResolvedRoot, WorkspaceIdentity } from './workspaceIdentity';

/** Every request carries an explicit target; no active tab or tree selection. */
export interface TargetRequest {
  /** Path of the target, relative to the KB root (or absolute inside it). */
  path: string;
  /** Only 'saved' is supported; drafts are not a hidden save of any editor. */
  inputMode?: 'saved' | 'draft-snapshot';
  /** Optional root scoping; a mismatch means the referenced state is gone. */
  rootId?: string;
}

/** A validated on-disk target. `relativePath` uses forward slashes for stable output. */
export interface ResolvedTarget {
  root: ResolvedRoot;
  /** Real (symlink-resolved) absolute path. */
  absolutePath: string;
  /** Path relative to the KB root, forward slashes. */
  relativePath: string;
  exists: boolean;
}

/**
 * Resolves tool targets against the KB root.
 *
 * Defense in depth: lexical `..` rejection before any FS access, then realpath
 * containment so a junction/symlink cannot escape the root, and existence
 * checks that validate ancestors instead of creating them.
 */
export class TargetResolver {
  constructor(
    private readonly config: Configuration,
    private readonly identity: WorkspaceIdentity
  ) {}

  public resolveRoot(expectedRootId?: string): ResolvedRoot {
    return this.identity.resolveRoot(expectedRootId);
  }

  /**
   * Resolves a target that must already exist (read operations).
   * Throws PATH_ESCAPE/ROOT_NOT_ALLOWED/INVALID_ARGUMENT as appropriate.
   */
  public resolveExisting(target: TargetRequest): ResolvedTarget {
    const result = this.resolveLexical(target);
    if (!result.exists) {
      throw new AgentError('INVALID_ARGUMENT', `Target does not exist: ${result.relativePath}`, {
        path: result.relativePath
      });
    }
    return result;
  }

  /**
   * Resolves a target that may not exist yet, validating that its nearest
   * existing ancestor is inside the root.
   */
  public resolveForCreation(target: TargetRequest): ResolvedTarget {
    return this.resolveLexical(target);
  }

  /** Models read companion files implicitly; validate these before invoking their parsers. */
  public assertOwnerCompanions(ownerDirectory: string, rootId?: string): void {
    for (const relative of ['metainfo.yaml', 'i18n', 'i18n/i18n_ru.yaml', 'i18n/i18n_en.yaml', 'tests'])
      this.resolveForCreation({path: path.join(ownerDirectory, relative), rootId});
  }

  /** Lexical join + containment; the realpath step tolerates a missing leaf. */
  private resolveLexical(target: TargetRequest): ResolvedTarget {
    if (target.inputMode !== undefined && target.inputMode !== 'saved') {
      throw new AgentError(
        'CAPABILITY_NOT_READY',
        `Input mode '${target.inputMode}' is not supported; only saved files are available.`
      );
    }
    if (typeof target.path !== 'string' || target.path.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'Target path is required.');
    }
    const root = this.resolveRoot(target.rootId);
    const rootReal = root.rootPath;

    const candidate = path.isAbsolute(target.path)
      ? path.resolve(target.path)
      : path.resolve(rootReal, target.path);

    // Lexical containment first: no FS access for an obviously escaping path.
    if (!isWithinAgentRoot(rootReal, candidate)) {
      throw new AgentError('PATH_ESCAPE', 'Target lies outside the knowledgebase root.', {
        path: target.path
      });
    }

    // Realpath of the deepest existing ancestor; a missing leaf is allowed here.
    const { realPath, exists } = realpathOfDeepestExisting(candidate);
    if (realPath === undefined) {
      throw new AgentError('ROOT_NOT_ALLOWED', 'Cannot resolve the target path on disk.', {
        path: target.path
      });
    }
    if (!isWithinAgentRoot(rootReal, realPath)) {
      // A junction/symlink resolved outside the root.
      throw new AgentError('PATH_ESCAPE', 'Target resolves outside the knowledgebase root.', {
        path: target.path
      });
    }
    return {
      root,
      absolutePath: exists ? realPath : candidate,
      relativePath: toRelative(rootReal, exists ? realPath : candidate),
      exists
    };
  }

  /**
   * The owner (rule) directory of a content file: source files map to their
   * directory, files under tests/ or i18n/ map two levels up (the shared
   * helper implements the exact XP layout rules).
   */
  public ownerDirectoryOf(fileOrDirectory: string): string | undefined {
    const stat = statOrNull(fileOrDirectory);
    if (stat?.isDirectory()) {
      return fileOrDirectory;
    }
    const directory = FileSystemHelper.ruleFilePathToDirectory(fileOrDirectory);
    return directory ?? undefined;
  }
}

function toRelative(root: string, candidate: string): string {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative.split(path.sep).join('/');
}

function statOrNull(target: string): fs.Stats | undefined {
  try {
    return fs.statSync(target);
  } catch {
    return undefined;
  }
}

/**
 * Resolves the deepest existing ancestor so creation targets validate their
 * parent chain without ever creating directories.
 */
function realpathOfDeepestExisting(candidate: string): { realPath: string | undefined; exists: boolean } {
  try {
    return { realPath: fs.realpathSync(candidate), exists: true };
  } catch {
    // Not a file/dir (or unreachable): walk up to the nearest existing ancestor.
  }
  let parent = path.dirname(candidate);
  for (let depth = 0; depth < 64 && path.dirname(parent) !== parent; depth++) {
    try {
      const realParent = fs.realpathSync(parent);
      // Recompute the candidate under the real parent to keep the leaf untouched.
      const realCandidate = path.resolve(realParent, path.relative(parent, candidate));
      return { realPath: realCandidate, exists: false };
    } catch {
      parent = path.dirname(parent);
    }
  }
  return { realPath: undefined, exists: false };
}
