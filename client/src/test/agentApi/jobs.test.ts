import * as assert from 'assert';
import { AgentJobRegistry } from '../../agentApi/jobs';
import { toAgentError } from '../../agentApi/contracts';
const deferred = () => { let resolve!: (value?: unknown) => void, reject!: (error: Error) => void;
  const promise = new Promise((yes, no) => {resolve = yes; reject = no;}); return {promise, resolve, reject}; };
suite('Agent jobs cancellation and drain', () => {
  test('normal success returns its structured result', async () => {
    const registry = new AgentJobRegistry(), job = registry.start('test', 'test', async () => ({passed: 2}));
    await job.settled; assert.strictEqual(job.snapshot().state, 'completed'); assert.deepStrictEqual(job.resultSnapshot(), {passed: 2}); registry.dispose();
  });
  test('normal executor return after cancellation cannot become completed', async () => {
    const registry = new AgentJobRegistry(), pending = deferred();
    const job = registry.start('test', 'test', () => pending.promise); registry.cancel(job.jobId); pending.resolve({old: true});
    await job.settled; assert.strictEqual(job.snapshot().state, 'cancelled'); assert.strictEqual(job.resultSnapshot(), undefined); registry.dispose();
  });
  test('named cancellation is shared while free-text fallback only applies to the transport response',async()=>{
    const registry=new AgentJobRegistry();
    try {
      for(const name of ['OperationCanceledException','CanceledError','AbortError']){
        const error=new Error('The task stopped');error.name=name;
        const job=registry.start('test',name,()=>Promise.reject(error));
        await job.settled;
        assert.strictEqual(job.snapshot().state,'cancelled');
        assert.strictEqual(job.snapshot().error?.code,'CANCELLED');
        assert.strictEqual(toAgentError(error).code,'CANCELLED');
      }
      const error=new Error('A cancellation rule could not be loaded');
      const job=registry.start('test','message only',()=>Promise.reject(error));
      await job.settled;
      assert.strictEqual(job.snapshot().state,'failed');
      assert.strictEqual(job.snapshot().error?.code,'INTERNAL_ERROR');
      assert.strictEqual(toAgentError(error).code,'CANCELLED');
    } finally {registry.dispose();}
  });
  test('reconfiguration outranks a later successful executor return', async () => {
    const registry = new AgentJobRegistry(), pending = deferred();
    const job = registry.start('test', 'test', () => pending.promise); registry.markAllStale('output changed'); pending.resolve({old: true});
    await job.settled; assert.strictEqual(job.snapshot().state, 'stale'); assert.strictEqual(job.resultSnapshot(), undefined); registry.dispose();
  });
  test('stale exceptions settle and release the actual drain', async () => {
    const registry = new AgentJobRegistry(), pending = deferred();
    const job = registry.start('test', 'test', () => pending.promise); registry.markAllStale('KBT changed');
    let drained = false; const drain = registry.drain(2000).then(() => {drained = true;});
    await new Promise(resolve => setImmediate(resolve)); assert.strictEqual(drained, false);
    pending.reject(new Error('old process stopped')); await job.settled; await drain;
    assert.strictEqual(job.snapshot().state, 'stale'); registry.dispose();
  });
  test('a stale but still executing job remains addressable when history is trimmed', async () => {
    const registry = new AgentJobRegistry(), pending = deferred();
    const original = registry.start('test', 'pending', () => pending.promise); registry.markAllStale('changed');
    for (let index = 0; index < 110; index++) { const next = registry.start('test', 'done', async () => index); await next.settled; }
    assert.strictEqual(registry.get(original.jobId), original); pending.resolve(); await original.settled; registry.dispose();
  });
});
