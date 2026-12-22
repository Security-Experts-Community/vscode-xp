import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import type { API, Change, Repository, RepositoryState } from '../../@types/vscode.git';
import { Status } from '../../@types/vscode.git.enums';
import type { Configuration } from '../../models/configuration';
import { ContentFolder, ContentFolderType } from '../../models/content/contentFolder';
import { ContentTreeProvider } from '../../views/contentTree/contentTreeProvider';
import { ContentTreeGitDecorations } from '../../views/contentTree/contentTreeGitDecorations';

suite('Content tree Git decorations', () => {
  const repositoryPath = path.resolve('repository');
  const knowledgebasePath = path.join(repositoryPath, 'kb');
  const mainRule = 'kb/packages/Rule';
  const otherRule = 'kb/packages/Other';
  const subscriptions: vscode.Disposable[] = [];

  function emitter<T>(): vscode.EventEmitter<T> {
    const result = new vscode.EventEmitter<T>();
    subscriptions.push(result);
    return result;
  }

  function uri(relativePath: string): vscode.Uri {
    return vscode.Uri.file(path.join(repositoryPath, relativePath));
  }

  function ruleUri(relativePath: string): vscode.Uri {
    return ContentTreeGitDecorations.ruleUri(uri(relativePath).fsPath);
  }

  function change(relativePath: string, status: Status, originalPath?: string): Change {
    const changedUri = uri(relativePath);
    return {
      status,
      uri: changedUri,
      originalUri: originalPath ? uri(originalPath) : changedUri,
      renameUri: originalPath ? changedUri : undefined
    };
  }

  function createFixture() {
    const statusChanged = emitter<void>();
    const repositoryOpened = emitter<Repository>();
    const repositoryClosed = emitter<Repository>();
    const enablementChanged = emitter<boolean>();
    const state = {
      mergeChanges: [],
      indexChanges: [],
      workingTreeChanges: [],
      untrackedChanges: [],
      onDidChange: statusChanged.event
    } satisfies Pick<
      RepositoryState,
      'mergeChanges' | 'indexChanges' | 'workingTreeChanges' | 'untrackedChanges' | 'onDidChange'
    >;
    const repository = { rootUri: vscode.Uri.file(repositoryPath), state } as Repository;
    const api = {
      repositories: [repository],
      onDidOpenRepository: repositoryOpened.event,
      onDidCloseRepository: repositoryClosed.event
    } as API;
    const git = {
      enabled: true,
      onDidChangeEnablement: enablementChanged.event,
      getAPI: () => api
    };
    const provider = new ContentTreeGitDecorations(knowledgebasePath, Promise.resolve(git));
    subscriptions.push(provider);

    return {
      provider,
      state,
      statusChanged,
      api,
      repository,
      repositoryClosed,
      repositoryOpened,
      git,
      enablementChanged
    };
  }

  teardown(() => {
    for (const subscription of subscriptions.splice(0).reverse()) {
      subscription.dispose();
    }
  });

  test('uses the directory for Git even when the rule name comes from its source', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-git-tree-'));
    try {
      const packages = path.join(root, 'packages');
      const directory = path.join(packages, 'OnDisk');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'rule.co'), 'rule DisplayName:');
      const config = { getContentRoots: () => [packages] } as Configuration;
      const tree = new ContentTreeProvider(root, config);
      const folder = await ContentFolder.create(packages, ContentFolderType.ContentRoot);
      const [rule] = await tree.getChildren(folder);
      assert.ok(rule);
      assert.equal(rule.getName(), 'DisplayName');
      const item = tree.getTreeItem(rule);
      assert.equal(item.id, directory);
      assert.equal(
        item.resourceUri.toString(),
        ContentTreeGitDecorations.ruleUri(directory).toString()
      );
      assert.equal(tree.getTreeItem(folder).resourceUri.query, '');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('colors changed rule files, nested files, and staged or untracked content', async () => {
    const { provider, state } = createFixture();
    state.workingTreeChanges = [
      change(`${mainRule}/tests/test_1.tc`, Status.MODIFIED),
      change('kb/packages/Deleted/i18n/en.yaml', Status.DELETED),
      change('kb-other/packages/Rule/rule.co', Status.MODIFIED)
    ];
    state.indexChanges = [change('kb/packages/Staged/table.tl', Status.INDEX_ADDED)];
    state.untrackedChanges = [change('kb/packages/New/filter.flt', Status.UNTRACKED)];
    await Promise.resolve();

    const getColor = (rule: string) => provider.provideFileDecoration(ruleUri(rule))?.color?.id;
    assert.equal(getColor(mainRule), 'gitDecoration.modifiedResourceForeground');
    assert.equal(getColor('kb/packages/Deleted'), 'gitDecoration.deletedResourceForeground');
    assert.equal(getColor('kb/packages/Staged'), 'gitDecoration.addedResourceForeground');
    assert.equal(getColor('kb/packages/New'), 'gitDecoration.untrackedResourceForeground');
    assert.equal(getColor(otherRule), undefined);
    assert.equal(getColor('kb-other/packages/Rule'), undefined);
    assert.equal(provider.provideFileDecoration(uri(mainRule)), undefined);
  });

  test('updates and clears the same rule URI as Git status changes', async () => {
    const { provider, state, statusChanged } = createFixture();
    await Promise.resolve();

    const rule = ruleUri(mainRule);
    const events: (vscode.Uri[] | undefined)[] = [];
    subscriptions.push(provider.onDidChangeFileDecorations((uris) => events.push(uris)));

    assert.equal(provider.provideFileDecoration(rule), undefined);
    state.workingTreeChanges = [change(`${mainRule}/rule.co`, Status.MODIFIED)];
    statusChanged.fire();
    assert.equal(
      provider.provideFileDecoration(rule)?.color?.id,
      'gitDecoration.modifiedResourceForeground'
    );
    if (process.platform === 'win32') {
      assert.equal(
        provider.provideFileDecoration(ruleUri(mainRule.toLowerCase()))?.color?.id,
        'gitDecoration.modifiedResourceForeground'
      );
    }

    state.workingTreeChanges = [];
    state.indexChanges = [change(`${mainRule}/rule.co`, Status.INDEX_MODIFIED)];
    statusChanged.fire();
    assert.equal(
      provider.provideFileDecoration(rule)?.color?.id,
      'gitDecoration.stageModifiedResourceForeground'
    );

    state.indexChanges = [];
    statusChanged.fire();
    assert.equal(provider.provideFileDecoration(rule), undefined);
    statusChanged.fire();
    assert.equal(events.length, 3);
    for (const changedUris of events) {
      assert.ok(changedUris?.some((changedUri) => changedUri.toString() === rule.toString()));
    }
  });

  test('colors both ends of a rename and gives conflicts priority', async () => {
    const { provider, state } = createFixture();
    state.indexChanges = [
      change(`${otherRule}/tests/test.tc`, Status.INDEX_RENAMED, `${mainRule}/tests/test.tc`)
    ];
    state.mergeChanges = [change(`${otherRule}/rule.co`, Status.BOTH_MODIFIED)];
    await Promise.resolve();

    assert.equal(provider.provideFileDecoration(ruleUri(mainRule))?.badge, 'R');
    assert.equal(provider.provideFileDecoration(ruleUri(otherRule))?.badge, '!');
  });

  test('tracks repository discovery, closure and Git enablement', async () => {
    const {
      provider,
      state,
      repository,
      api,
      repositoryOpened,
      repositoryClosed,
      git,
      enablementChanged
    } = createFixture();
    state.workingTreeChanges = [change(`${mainRule}/rule.co`, Status.UNTRACKED)];
    api.repositories.pop();
    await Promise.resolve();

    const badge = () => provider.provideFileDecoration(ruleUri(mainRule))?.badge;
    assert.equal(badge(), undefined);
    api.repositories.push(repository);
    repositoryOpened.fire(repository);
    assert.equal(badge(), 'U');
    api.repositories.pop();
    repositoryClosed.fire(repository);
    assert.equal(badge(), undefined);

    api.repositories.push(repository);
    repositoryOpened.fire(repository);
    git.enabled = false;
    enablementChanged.fire(false);
    await Promise.resolve();
    assert.equal(badge(), undefined);
    git.enabled = true;
    enablementChanged.fire(true);
    await Promise.resolve();
    assert.equal(badge(), 'U');
  });
});
