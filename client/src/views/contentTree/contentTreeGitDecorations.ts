import * as path from 'path';
import * as vscode from 'vscode';

import type { API, Change, GitExtension, Repository } from '../../@types/vscode.git';
import { Status } from '../../@types/vscode.git.enums';
import { isWithinHostPath } from '../../tools/hostStoragePaths';

// Порядок задает приоритет статуса для правила с несколькими измененными файлами.
const enum Mark {
  Untracked,
  Added,
  StagedModified,
  Modified,
  StagedDeleted,
  Deleted,
  Copied,
  Renamed,
  Conflict
}

interface MarkedDirectory {
  path: string;
  mark: Mark;
}

function decoration(badge: string, color: string): vscode.FileDecoration {
  return new vscode.FileDecoration(
    badge,
    undefined,
    new vscode.ThemeColor(`gitDecoration.${color}ResourceForeground`)
  );
}

const decorations: Record<Mark, vscode.FileDecoration> = {
  [Mark.Untracked]: decoration('U', 'untracked'),
  [Mark.Added]: decoration('A', 'added'),
  [Mark.StagedModified]: decoration('M', 'stageModified'),
  [Mark.Modified]: decoration('M', 'modified'),
  [Mark.StagedDeleted]: decoration('D', 'stageDeleted'),
  [Mark.Deleted]: decoration('D', 'deleted'),
  [Mark.Copied]: decoration('C', 'renamed'),
  [Mark.Renamed]: decoration('R', 'renamed'),
  [Mark.Conflict]: decoration('!', 'conflicting')
};

function getMark(change: Change): Mark | undefined {
  switch (change.status) {
    case Status.IGNORED:
      return undefined;
    case Status.UNTRACKED:
      return Mark.Untracked;
    case Status.INDEX_ADDED:
    case Status.INTENT_TO_ADD:
      return Mark.Added;
    case Status.INDEX_MODIFIED:
      return Mark.StagedModified;
    case Status.MODIFIED:
      return Mark.Modified;
    case Status.INDEX_DELETED:
      return Mark.StagedDeleted;
    case Status.DELETED:
      return Mark.Deleted;
    case Status.INDEX_COPIED:
      return Mark.Copied;
    case Status.INDEX_RENAMED:
      return Mark.Renamed;
    default:
      return change.renameUri ? Mark.Renamed : Mark.Modified;
  }
}

export class ContentTreeGitDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private static readonly ruleQuery = 'xp-content-tree-rule';
  private static readonly maxChangedUris = 250;

  static ruleUri(directoryPath: string): vscode.Uri {
    // Отдельный URI для правила сохраняет стандартную подсветку папки в проводнике.
    return vscode.Uri.file(directoryPath).with({ query: this.ruleQuery });
  }

  static register(context: vscode.ExtensionContext, knowledgebasePath: string): void {
    const git = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!git) {
      return;
    }

    const provider = new ContentTreeGitDecorations(knowledgebasePath, git.activate());
    context.subscriptions.push(vscode.window.registerFileDecorationProvider(provider), provider);
  }

  private readonly changes = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.changes.event;

  private readonly configSubscription = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('git.decorations.enabled')) {
      this.changes.fire(undefined);
    }
  });
  private marks = new Map<string, MarkedDirectory>();
  private enablementSubscription?: vscode.Disposable;
  private apiSubscriptions?: vscode.Disposable;
  private repositorySubscriptions?: vscode.Disposable;
  private disposed = false;

  constructor(
    private readonly knowledgebasePath: string,
    gitActivation: Thenable<GitExtension>
  ) {
    void this.connect(gitActivation);
  }

  private async connect(gitActivation: Thenable<GitExtension>): Promise<void> {
    let git: GitExtension;
    try {
      git = await gitActivation;
    } catch {
      return;
    }
    if (!git || this.disposed) {
      return;
    }

    const syncEnablement = () => {
      if (!this.disposed) {
        this.watchRepositories(git.enabled ? git.getAPI(1) : undefined);
      }
    };
    // При включении Git событие может прийти до готовности getAPI.
    this.enablementSubscription = git.onDidChangeEnablement(() => queueMicrotask(syncEnablement));
    syncEnablement();
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file' || uri.query !== ContentTreeGitDecorations.ruleQuery) {
      return undefined;
    }

    const mark = this.marks.get(this.pathKey(uri.fsPath))?.mark;
    if (
      mark === undefined ||
      !vscode.workspace.getConfiguration('git').get('decorations.enabled', true)
    ) {
      return undefined;
    }
    return decorations[mark];
  }

  private watchRepositories(api?: API): void {
    this.apiSubscriptions?.dispose();
    const syncRepositories = () => {
      this.repositorySubscriptions?.dispose();
      const repositories = (api?.repositories ?? []).filter(({ rootUri }) => {
        const root = rootUri.fsPath;
        return (
          isWithinHostPath(this.knowledgebasePath, root) ||
          isWithinHostPath(root, this.knowledgebasePath)
        );
      });

      this.repositorySubscriptions = vscode.Disposable.from(
        ...repositories.map(({ state }) => state.onDidChange(() => this.update(repositories)))
      );
      this.update(repositories);
    };

    this.apiSubscriptions =
      api &&
      vscode.Disposable.from(
        api.onDidOpenRepository(syncRepositories),
        api.onDidCloseRepository(syncRepositories)
      );
    syncRepositories();
  }

  private update(repositories: Repository[]): void {
    const next = new Map<string, MarkedDirectory>();
    const add = (filePath: string, mark: Mark) => {
      if (!isWithinHostPath(filePath, this.knowledgebasePath)) {
        return;
      }

      for (
        let directory = path.dirname(path.relative(this.knowledgebasePath, filePath));
        directory !== '.';
        directory = path.dirname(directory)
      ) {
        const directoryPath = path.join(this.knowledgebasePath, directory);
        const key = this.pathKey(directoryPath);
        const previous = next.get(key);
        if (previous === undefined || mark > previous.mark) {
          next.set(key, { path: directoryPath, mark });
        }
      }
    };

    for (const { state } of repositories) {
      const changes = [
        ...state.indexChanges,
        ...state.workingTreeChanges,
        ...(state.untrackedChanges ?? [])
      ];
      for (const change of changes) {
        const mark = getMark(change);
        if (mark !== undefined) {
          add(change.uri.fsPath, mark);
          if (mark === Mark.Renamed) {
            add(change.originalUri.fsPath, mark);
          }
        }
      }
      for (const conflict of state.mergeChanges) {
        add(conflict.uri.fsPath, Mark.Conflict);
      }
    }

    const changed = new Set<string>();
    for (const key of new Set([...this.marks.keys(), ...next.keys()])) {
      const previous = this.marks.get(key);
      const current = next.get(key);
      if (previous?.mark === current?.mark && previous?.path === current?.path) {
        continue;
      }
      if (previous) changed.add(previous.path);
      if (current) changed.add(current.path);
    }
    this.marks = next;
    if (changed.size) {
      // Для больших списков VS Code ограничивает число URI в событии.
      this.changes.fire(
        changed.size > ContentTreeGitDecorations.maxChangedUris
          ? undefined
          : [...changed].map((directory) => ContentTreeGitDecorations.ruleUri(directory))
      );
    }
  }

  private pathKey(filePath: string): string {
    const normalized = path.normalize(filePath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  }

  dispose(): void {
    this.disposed = true;
    this.configSubscription.dispose();
    this.enablementSubscription?.dispose();
    this.apiSubscriptions?.dispose();
    this.repositorySubscriptions?.dispose();
    this.changes.dispose();
  }
}
