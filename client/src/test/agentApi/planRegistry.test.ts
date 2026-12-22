import * as assert from 'assert';
import {PlanRegistry} from '../../agentApi/planRegistry';
import {OperationCoordinator} from '../../agentApi/operationCoordinator';

suite('MCP preview lifetime', () => {
  test('concurrent apply is rejected and invalidation retains scratch until the writer settles', () => {
    const coordinator = new OperationCoordinator(), plans = new PlanRegistry(coordinator);
    let cleaned = 0;
    const id = plans.register({dispose: () => {cleaned++;}}, {kind: 'import', rootId: 'root'});
    const lease = plans.acquire(id, {kind: 'import', rootId: 'root'});
    assert.throws(() => plans.acquire(id, {}), /already being applied/);
    plans.invalidateAll();
    assert.strictEqual(cleaned, 0);
    assert.throws(() => plans.resolve(id, {}), /Unknown or expired/);
    lease.release(); lease.release();
    assert.strictEqual(cleaned, 1);
    plans.dispose(); coordinator.dispose();
  });
  test('failed apply releases the plan for a corrected retry; consume is one-shot', () => {
    const coordinator = new OperationCoordinator(), plans = new PlanRegistry(coordinator);
    const id = plans.register({}, {kind: 'expectations', rootId: 'root'});
    plans.acquire(id, {}).release();
    const lease = plans.acquire(id, {});
    plans.consume(id); lease.release();
    assert.throws(() => plans.acquire(id, {}), /Unknown or expired/);
    plans.dispose(); coordinator.dispose();
  });
  test('rejected asynchronous cleanup is contained', async () => {
    const coordinator = new OperationCoordinator(), plans = new PlanRegistry(coordinator);
    plans.register({dispose: async () => {throw new Error('cleanup failure');}}, {kind: 'test', rootId: 'root'});
    plans.dispose(); await new Promise(resolve => setImmediate(resolve)); coordinator.dispose();
  });
});
