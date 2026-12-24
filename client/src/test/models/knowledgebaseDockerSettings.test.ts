import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { parse } from 'jsonc-parser';
import { KnowledgebaseDockerSettings } from '../../models/locator/knowledgebaseDockerSettings';

suite('Docker settings of the nested knowledge base', () => {
  let parent: string, root: string, file: string;
  let trusted: boolean, dirty: boolean, changes: number;
  let base: vscode.WorkspaceConfiguration;
  let workspace: typeof vscode.workspace;
  let subscriptions: vscode.Disposable[];
  let changed: vscode.EventEmitter<vscode.Uri>, granted: vscode.EventEmitter<void>;

  setup(() => {
    parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xp-settings-'));
    root = path.join(parent, 'custom-kb');
    file = path.join(root, '.vscode', 'settings.json');
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, `{
      // preserve this comment
      "xpConfig.toolExecutionMode": "docker",
      "xpConfig.docker.workspaceHostPath": ${JSON.stringify(root)},
      "xpConfig.docker.containerName": "nested",
      "xpConfig.docker.outputDirectoryPath": "/mnt/custom-output",
      "xpConfig.outputDirectoryPath": ${JSON.stringify(path.join(root, 'custom-output'))},
      "xpConfig.lspServerExecutablePath": "/child/server",
      "editor.wordWrap": "off",
    }`);
    const values = {
      toolExecutionMode: 'docker', 'docker.containerName': 'parent', 'docker.serviceName': 'tools',
      docker: {containerName: 'parent', serviceName: 'tools'}, lspServerExecutablePath: '/host/server'
    };
    base = {
      get: (key: string) => values[key],
      has: (key: string) => key in values,
      inspect: (key: string) => ({key, workspaceValue: values[key]}),
      update: () => assert.fail('Unexpected write to parent')
    } as vscode.WorkspaceConfiguration;
    trusted = true;
    dirty = false;
    changes = 0;
    changed = new vscode.EventEmitter<vscode.Uri>();
    granted = new vscode.EventEmitter<void>();
    const saved = new vscode.EventEmitter<vscode.TextDocument>();
    const folders = new vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>();
    subscriptions = [changed, granted, saved, folders];
    let updated: string;
    workspace = {
      get isTrusted() { return trusted; },
      workspaceFolders: [{uri: vscode.Uri.file(parent)}],
      onDidChangeWorkspaceFolders: folders.event,
      onDidGrantWorkspaceTrust: granted.event,
      onDidSaveTextDocument: saved.event,
      createFileSystemWatcher: () => ({
        onDidChange: changed.event, onDidCreate: changed.event, onDidDelete: changed.event, dispose() {}
      }),
      openTextDocument: async () => ({
        getText: () => fs.readFileSync(file, 'utf8'), isDirty: dirty, eol: vscode.EndOfLine.LF,
        positionAt: (offset: number) => new vscode.Position(0, offset),
        save: async () => { fs.writeFileSync(file, updated); return true; }
      }),
      applyEdit: async (edit: vscode.WorkspaceEdit) => {
        updated = edit.get(vscode.Uri.file(file))[0].newText;
        return true;
      }
    } as unknown as typeof vscode.workspace;
  });

  teardown(() => {
    subscriptions.forEach(disposable => disposable.dispose());
    fs.rmSync(parent, {recursive: true, force: true});
  });

  const load = () => new KnowledgebaseDockerSettings(root, subscriptions, () => changes++, workspace);

  test('uses the child container and paired output, leaving unrelated host settings alone', () => {
    const settings = load().configuration(base);
    assert.equal(settings.get('docker.containerName'), 'nested');
    assert.equal(settings.inspect('docker.containerName').workspaceFolderValue, 'nested');
    assert.equal(settings.get('docker.serviceName'), 'tools');
    assert.equal(settings.get('docker')['containerName'], 'nested');
    assert.equal(settings.get('outputDirectoryPath'), path.join(root, 'custom-output'));
    assert.equal(settings.inspect('docker.outputDirectoryPath').workspaceFolderValue, '/mnt/custom-output');
    assert.equal(settings.get('lspServerExecutablePath'), '/host/server');
    assert.equal(base.get('docker.containerName'), 'parent');
  });

  test('refreshes after trust, settings changes and deletion', () => {
    trusted = false;
    const profile = load();
    assert.equal(profile.configuration(base), base);
    trusted = true;
    granted.fire();
    assert.equal(profile.configuration(base).get('docker.containerName'), 'nested');
    fs.writeFileSync(file, '{"xpConfig.docker.containerName":"new"}');
    changed.fire(vscode.Uri.file(file));
    assert.equal(profile.configuration(base).get('docker.containerName'), 'new');
    fs.unlinkSync(file);
    changed.fire(vscode.Uri.file(file));
    assert.equal(profile.configuration(base), base);
    assert.equal(changes, 3);
  });

  test('uses the child mode only with a Docker profile and keeps the selected host on a different setup', async () => {
    const profile = load();
    const local = { ...base, get: (key: string) => key === 'toolExecutionMode' ? 'local' : base.get(key) } as vscode.WorkspaceConfiguration;
    assert.equal(profile.configuration(local).get('toolExecutionMode'), 'docker');
    assert.equal(profile.source(local, 'docker.containerName'), file);
    assert.equal(profile.source(local, 'lspServerExecutablePath'), undefined);
    assert.equal(await profile.save(local, {'docker.workspaceHostPath': parent}, 'wrong target'), false);
    fs.writeFileSync(file, '{"xpConfig.outputDirectoryPath":"/other"}');
    changed.fire(vscode.Uri.file(file));
    assert.equal(profile.configuration(local), local);
  });

  test('ignores malformed JSON', () => {
    fs.writeFileSync(file, '{"xpConfig.docker.containerName":"bad",');
    assert.equal(load().configuration(base), base);
  });

  test('ignores settings for another knowledge base', () => {
    fs.writeFileSync(file, JSON.stringify({
      'xpConfig.docker.workspaceHostPath': parent, 'xpConfig.docker.containerName': 'wrong'
    }));
    assert.equal(load().configuration(base), base);
  });

  test('ignores settings that put output in the source directory', () => {
    fs.writeFileSync(file, JSON.stringify({
      'xpConfig.docker.containerName': 'bad', 'xpConfig.outputDirectoryPath': path.join(root, 'packages')
    }));
    assert.equal(load().configuration(base), base);
  });

  test('reads a regular settings file and rejects it once it has a hard link', () => {
    assert.equal(load().configuration(base).get('docker.containerName'), 'nested');
    fs.linkSync(file, path.join(parent, 'other.json'));
    assert.equal(load().configuration(base), base);
  });

  test('ignores a symbolic link to a settings file', function () {
    const outside = path.join(parent, 'other.json');
    fs.renameSync(file, outside);
    try {
      fs.symlinkSync(outside, file, 'file');
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') return this.skip();
      throw error;
    }
    assert.equal(load().configuration(base), base);
  });

  test('does not save a Docker setting shadowed by a duplicate key', async () => {
    const original = `{
      "xpConfig.docker.containerName": "old",
      "xpConfig.docker.containerName": "active"
    }`;
    fs.writeFileSync(file, original);
    const profile = load();
    assert.equal(profile.configuration(base).get('docker.containerName'), 'active');
    await assert.rejects(profile.save(base, { 'docker.containerName': 'selected' }, 'duplicate'), /duplicate/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(changes, 0);
  });

  test('saves setup choices in the same JSONC file without overwriting unsaved edits', async () => {
    const profile = load();
    dirty = true;
    const save = () => profile.save(base, {'docker.containerName': 'selected', 'docker.kbtBaseDirectory': '/kbt'}, 'dirty');
    await assert.rejects(save(), /dirty/);
    dirty = false;
    assert.ok(await save());
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('// preserve this comment'));
    assert.equal(parse(text)['editor.wordWrap'], 'off');
    assert.equal(parse(text)['xpConfig.docker.kbtBaseDirectory'], '/kbt');
    assert.equal(profile.configuration(base).get('docker.containerName'), 'selected');
    assert.equal(changes, 1);
  });
});
