import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { Guid } from 'guid-typescript';
import * as vscode from 'vscode';

import { AgentError } from './contracts';
import { isOpenWorkspacePath } from '../models/locator/workspaceKnowledgebase';

/** The KB root resolved fresh for every request. Never cached across calls. */
export interface ResolvedRoot {
  /** Opaque id of the root within this extension host instance. */
  rootId: string;
  /** Real (symlink-resolved) absolute path of the KB root. */
  rootPath: string;
  /** The selected KB path before resolving links. */
  workspacePath: string;
}

/** Root IDs are valid only for the current Extension Host session. */
export class WorkspaceIdentity {
  /** Fresh GUID per Extension Host; two windows of one KB never share it. */
  public readonly instanceId: string = Guid.create().toString();

  constructor(private readonly selectedRoot?: string) {}

  /** Never widen a nested KB to its parent, or keep granting access to a closed folder. */
  private workspacePath(): string | undefined {
    const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
    const root = this.selectedRoot ?? folders[0];
    return isOpenWorkspacePath(folders, root) ? root : undefined;
  }

  public resolveRoot(expectedRootId?: string): ResolvedRoot {
    const workspacePath = this.workspacePath();
    if (!workspacePath) {
      throw new AgentError('ROOT_NOT_ALLOWED', 'The knowledge base is not in an open workspace folder.');
    }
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
    const workspacePath = this.workspacePath();
    if (!workspacePath) return undefined;
    try {
      return fs.realpathSync(workspacePath);
    } catch {
      return workspacePath;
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
