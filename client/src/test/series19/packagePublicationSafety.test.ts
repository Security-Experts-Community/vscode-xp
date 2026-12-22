import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { publishContentFileCAS } from '../../helpers/contentFilePublisher';
import { capturePackageDestination, hasPackageDescriptor, publishPackedFile } from '../../views/contentTree/actions/packAction';

suite('Package publication safety without kbpack', () => {
  let directory: string;
  setup(async () => { directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-package-publication-')); });
  teardown(async () => { await fs.promises.rm(directory, { recursive: true, force: true }); });

  test('refuses absent or malformed package metadata before packing', async () => {
    const metadata = path.join(directory, '_meta');
    const descriptor = path.join(metadata, 'metainfo.yaml');
    assert.strictEqual(await hasPackageDescriptor(directory), false);
    await fs.promises.mkdir(metadata);
    for (const source of ['Name: [broken', '["not a package"]', 'name only']) {
      await fs.promises.writeFile(descriptor, source);
      assert.strictEqual(await hasPackageDescriptor(directory), false);
    }
    await fs.promises.writeFile(descriptor, 'Name: Example\n');
    assert.strictEqual(await hasPackageDescriptor(directory), true);
  });

  test('cancelled publication preserves the existing package and creates no scratch files', async () => {
    const target = path.join(directory, 'content.kb');
    const staged = path.join(directory, 'staged.kb');
    await fs.promises.writeFile(target, 'previous package');
    await fs.promises.writeFile(staged, 'new package');
    const cancellation = new vscode.CancellationTokenSource();
    try {
      const previous = await capturePackageDestination(target);
      cancellation.cancel();
      await assert.rejects(() => publishPackedFile(staged, target, cancellation.token, previous), vscode.CancellationError);
      assert.strictEqual(await fs.promises.readFile(target, 'utf8'), 'previous package');
      assert.deepStrictEqual((await fs.promises.readdir(directory)).sort(), ['content.kb', 'staged.kb']);
    } finally { cancellation.dispose(); }
  });

  test('the publisher refuses a stale package destination without overwriting it', async () => {
    const target = path.join(directory, 'content.kb');
    const staged = path.join(directory, 'staged.kb');
    await fs.promises.writeFile(target, 'previous package');
    await fs.promises.writeFile(staged, 'new package');
    const previous = await capturePackageDestination(target);
    await fs.promises.writeFile(target, 'external edit');
    await assert.rejects(() => publishContentFileCAS({ target, stagedPath: staged, expectedBytes: previous.bytes }));
    assert.strictEqual(await fs.promises.readFile(target, 'utf8'), 'external edit');
    assert.strictEqual(await fs.promises.readFile(staged, 'utf8'), 'new package');
  });
});
