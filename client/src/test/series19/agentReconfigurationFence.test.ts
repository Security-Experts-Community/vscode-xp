import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OperationCoordinator } from '../../agentApi/operationCoordinator';
import { noteAgentWrite } from '../../helpers/agentWriteTracking';
import { mutateContentDirectory } from '../../helpers/contentDirectoryTransaction';

suite('Agent request reconfiguration around a write', () => {
  let directory: string;
  let coordinator: OperationCoordinator;
  setup(async () => {
    directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-agent-reconfigure-'));
    coordinator = new OperationCoordinator();
  });
  teardown(async () => {
    coordinator.dispose();
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  const isReconfigured = (error: { code?: string }) => error.code === 'RECONFIGURATION_REQUIRED';

  for (const duplicate of [true, false]) {
    test(`reconfiguration during preparation prevents a directory ${duplicate ? 'copy' : 'rename'}`, async () => {
      const source = path.join(directory, 'Source');
      await fs.promises.mkdir(source);
      await fs.promises.writeFile(path.join(source, 'rule.co'), 'original');
      await assert.rejects(() => coordinator.run(() => mutateContentDirectory({
        source, newName: 'Destination', duplicate,
        transform: async () => coordinator.invalidate('configuration-changed')
      })), isReconfigured);
      assert.deepStrictEqual(await fs.promises.readdir(directory), ['Source']);
      assert.strictEqual(await fs.promises.readFile(path.join(source, 'rule.co'), 'utf8'), 'original');
    });
  }

  test('reconfiguration after publishing a copy preserves the applied warning', async () => {
    const source = path.join(directory, 'Source');
    await fs.promises.mkdir(source);
    const result = await coordinator.run(async () => {
      const copy = await mutateContentDirectory({
        source, newName: 'Destination', duplicate: true, transform: async () => {}
      });
      coordinator.invalidate('configuration-changed');
      return { ...copy, reconfigured: false, warnings: [] as string[] };
    });
    assert.strictEqual(result.reconfigured, true);
    assert.match(result.warnings[0], /WAS applied/);
    assert.deepStrictEqual((await fs.promises.readdir(directory)).sort(), ['Destination', 'Source']);
  });

  test('a reconfiguration before the writer publishes changes refuses the write', async () => {
    const file = path.join(directory, 'content.txt');
    await assert.rejects(() => coordinator.run(async () => {
      coordinator.invalidate('configuration-changed');
      noteAgentWrite();
      await fs.promises.writeFile(file, 'data');
    }), isReconfigured);
    assert.ok(!fs.existsSync(file));
  });

  test('a reconfiguration after a write reports that the operation was applied', async () => {
    const file = path.join(directory, 'content.txt');
    const result = await coordinator.run(async () => {
      noteAgentWrite();
      await fs.promises.writeFile(file, 'data');
      coordinator.invalidate('configuration-changed');
      return { written: true, reconfigured: false, warnings: [] as string[] };
    });
    assert.strictEqual(result.written, true);
    assert.strictEqual(result.reconfigured, true);
    assert.match(result.warnings[0], /WAS applied/);
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), 'data');
  });

  test('a stale read-only request returns the reconfiguration error', async () => {
    await assert.rejects(() => coordinator.run(() => {
      coordinator.invalidate('configuration-changed');
      return { read: true };
    }), isReconfigured);
  });
});
