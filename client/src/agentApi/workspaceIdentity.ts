import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { Guid } from 'guid-typescript';
import * as vscode from 'vscode';

import { Configuration } from '../models/configuration';
import { AgentError } from './contracts';

/** The KB root resolved fresh for every request. Never cached across calls. */
export interface ResolvedRoot {
  /** Opaque id of the root within this extension host instance. */
  rootId: string;
  /** Real (symlink-resolved) absolute path of the KB root. */
  rootPath: string;
  /** The workspace folder path as configured (not realpath'd). */
  workspacePath: string;
}

/**
 * Per-window instance identity of the agent API.
 *
 * The instance id lives exactly as long as the Extension Host session. Every
 * root is re-resolved per request: a TreeItem id, an old rootId or a cached
 * path is never trusted as a durable domain identity.
 */
export class WorkspaceIdentity {
  /** Fresh GUID per Extension Host; two windows of one KB never share it. */
  public readonly instanceId: string = Guid.create().toString();

  constructor(private readonly config: Configuration) {}

  /**
   * Resolves the current KB root (first workspace folder).
   *
   * Throws ROOT_NOT_ALLOWED when no workspace folder is open or the folder
   * cannot be resolved on disk. Multi-root arbitrariness stays out of scope:
   * the first folder is the same root the tree and the locators use.
   */
  public resolveRoot(expectedRootId?: string): ResolvedRoot {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      throw new AgentError('ROOT_NOT_ALLOWED', 'No workspace folder is open.');
    }
    const workspacePath = folders[0].uri.fsPath;
    let rootPath: string;
    try {
      rootPath = fs.realpathSync(workspacePath);
    } catch (error) {
      throw new AgentError(
        'ROOT_NOT_ALLOWED',
        `Workspace folder is not accessible: ${workspacePath}`,
        { cause: error instanceof Error ? error.message : String(error) }
      );
    }
    const rootId = this.rootIdFor(rootPath);
    if (expectedRootId !== undefined && expectedRootId !== null && expectedRootId !== '' && expectedRootId !== rootId) {
      throw new AgentError('WORKSPACE_CHANGED', 'The knowledgebase root changed since the referenced state.', {
        expectedRootId,
        currentRootId: rootId
      });
    }
    return { rootId, rootPath, workspacePath };
  }

  /** The current root path without throwing; used by status/readiness reads. */
  public currentRootPath(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return undefined;
    }
    try {
      return fs.realpathSync(folders[0].uri.fsPath);
    } catch {
      return folders[0].uri.fsPath;
    }
  }

  /** Stable per (instance, root) pair; hides absolute paths from tool output. */
  public rootIdFor(rootPath: string): string {
    const digest = crypto
      .createHash('sha256')
      .update(`${this.instanceId}|${path.resolve(rootPath).toLowerCase()}`)
      .digest('hex');
    return `root-${digest.slice(0, 16)}`;
  }
}
