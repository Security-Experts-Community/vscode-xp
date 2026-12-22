import type { TestTableIssue, TestTableSchema } from '../../helpers/testTableModel';

type Schemas = { schemas: TestTableSchema[]; issues: TestTableIssue[] };
interface TestTablesClient {
  listNames(): Promise<string[]>;
  getSchemas(names: string[]): Promise<Schemas>;
  getWhitelistingCode(): Promise<string | undefined>;
  dispose(): void;
}

let nextClientId = 0;

/** Small correlated RPC client shared by both webview implementations. */
export function createTestTablesClient(send: (message: unknown) => void): TestTablesClient {
  const prefix = `test-tables-${++nextClientId}-`;
  let sequence = 0;
  let disposed = false;
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const receive = (event: MessageEvent) => {
    const message = event.data;
    if (message?.command !== 'TestTables.response') return;
    const request = pending.get(message.requestId);
    if (!request) return;
    pending.delete(message.requestId); clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error)); else request.resolve(message.data);
  };
  window.addEventListener('message', receive);
  const request = (command: string, payload: Record<string, unknown> = {}): Promise<unknown> => {
    if (disposed) return Promise.reject(new Error('Editor closed'));
    const requestId = prefix + ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('Schema request timed out')); }, 30000);
      pending.set(requestId, { resolve, reject, timer });
      try { send({ command, requestId, ...payload }); }
      catch (error) { pending.delete(requestId); clearTimeout(timer); reject(error); }
    });
  };
  return {
    async listNames(): Promise<string[]> { return ((await request('TestTables.listNames')) as { names: string[] }).names; },
    async getSchemas(names: string[]): Promise<Schemas> {
      return request('TestTables.getSchemas', { names }) as Promise<Schemas>;
    },
    async getWhitelistingCode(): Promise<string | undefined> { return ((await request('TestTables.whitelisting')) as { code?: string }).code; },
    dispose() {
      disposed = true; window.removeEventListener('message', receive);
      for (const value of pending.values()) { clearTimeout(value.timer); value.reject(new Error('Editor closed')); }
      pending.clear();
    }
  };
}
