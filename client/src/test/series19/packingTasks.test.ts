import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ContentType } from '../../contentType/contentType';
import { Configuration } from '../../models/configuration';
import { CustomBuildTaskTerminal, XPPackingTaskProvider } from '../../providers/xpCustomTaskProvider';
import { PackSIEMAllPackagesAction } from '../../views/contentTree/actions/packSIEMAllPackagesAction';

suite('XP packing task provider without SDK', () => {
  const originalSaveDialog = vscode.window.showSaveDialog;
  const originalRun = PackSIEMAllPackagesAction.prototype.run;
  let mode: ContentType;
  let roots: string[];
  let config: Configuration;

  setup(() => {
    mode = ContentType.SIEM;
    roots = ['packages', 'must-not-run'];
    const stub: Pick<Configuration, 'getContentType' | 'getContentRoots' | 'getMessage'> = {
      getContentType: () => mode,
      getContentRoots: () => roots,
      getMessage: (key, ...args) => [key, ...args].join(' ')
    };
    config = stub as Configuration;
  });

  teardown(() => {
    vscode.window.showSaveDialog = originalSaveDialog;
    PackSIEMAllPackagesAction.prototype.run = originalRun;
  });

  function observe(terminal: CustomBuildTaskTerminal) {
    const messages: string[] = [];
    const exitCodes: number[] = [];
    terminal.onDidWrite(message => messages.push(message.trimEnd()));
    const finished = new Promise<number>(resolve => terminal.onDidClose(code => {
      exitCodes.push(code);
      resolve(code);
    }));
    return { messages, exitCodes, finished };
  }

  test('resolves the original task definition and refuses a different mode', async () => {
    const provider = new XPPackingTaskProvider(config);
    const task = new vscode.Task({ type: 'XP', mode, package: 'demo' }, vscode.TaskScope.Workspace, 'demo', 'XP');
    const resolved = provider.resolveTask(task);
    assert.ok(resolved);
    assert.strictEqual(resolved.definition, task.definition);
    assert.strictEqual(resolved.definition.package, 'demo');
    assert.strictEqual((await provider.provideTasks()).length, 1);
    mode = ContentType.EDR;
    assert.strictEqual(provider.resolveTask(task), undefined);
  });

  test('cancelling Save As ends the task with 130 and skips the next root', async () => {
    let prompts = 0;
    vscode.window.showSaveDialog = async () => { prompts++; return undefined; };
    const terminal = new CustomBuildTaskTerminal(config, mode);
    const { messages, exitCodes, finished } = observe(terminal);
    terminal.open(undefined);
    terminal.open(undefined);
    assert.strictEqual(await finished, 130);
    assert.strictEqual(prompts, 1);
    assert.deepStrictEqual(exitCodes, [130]);
    assert.deepStrictEqual(messages, ['Tasks.Started SIEM', 'Tasks.Cancelled']);
  });

  test('a rejected packing action reports the error and exits with 1', async () => {
    let prompts = 0;
    vscode.window.showSaveDialog = async () => { prompts++; throw new Error('Save dialog failed'); };
    const terminal = new CustomBuildTaskTerminal(config, mode);
    const { messages, finished } = observe(terminal);
    terminal.open(undefined);
    assert.strictEqual(await finished, 1);
    assert.strictEqual(prompts, 1);
    assert.deepStrictEqual(messages, ['Tasks.Started SIEM', 'Tasks.Failed Save dialog failed']);
  });

  test('passes the requested package to the SIEM action', async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-task-pack-'));
    try {
      roots = [directory];
      const metadata = path.join(directory, 'demo', '_meta');
      await fs.promises.mkdir(metadata, { recursive: true });
      await fs.promises.writeFile(path.join(metadata, 'metainfo.yaml'), 'Name: Demo\n');
      let defaultName: string | undefined;
      vscode.window.showSaveDialog = async options => {
        defaultName = path.basename(options?.defaultUri?.fsPath ?? '');
        return undefined;
      };
      const terminal = new CustomBuildTaskTerminal(config, mode, 'demo');
      const { finished } = observe(terminal);
      terminal.open(undefined);
      assert.strictEqual(await finished, 130);
      assert.strictEqual(defaultName, 'demo');
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });

  test('Stop cancels the action token and waits for the action to finish', async () => {
    let actionToken: vscode.CancellationToken | undefined;
    let finishAction: () => void;
    const pending = new Promise<void>(resolve => { finishAction = resolve; });
    const visited: string[] = [];
    PackSIEMAllPackagesAction.prototype.run = async (root, _emitter, token) => {
      visited.push(root);
      actionToken = token;
      await pending;
    };
    const terminal = new CustomBuildTaskTerminal(config, mode);
    const { messages, exitCodes, finished } = observe(terminal);
    terminal.open(undefined);
    try {
      assert.ok(actionToken);
      assert.strictEqual(actionToken.isCancellationRequested, false);
      terminal.close();
      assert.strictEqual(actionToken.isCancellationRequested, true);
      assert.deepStrictEqual(exitCodes, []);
    } finally {
      finishAction();
      await finished;
    }
    assert.strictEqual(await finished, 130);
    assert.deepStrictEqual(visited, ['packages']);
    assert.deepStrictEqual(messages, ['Tasks.Started SIEM', 'Tasks.Cancelled']);
  });
});
