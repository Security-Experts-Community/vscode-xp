import * as assert from 'assert';
import { readFile } from 'fs/promises';
import * as path from 'path';

import type { AgentServiceContainer } from '../../agentApi/agentServiceContainer';
import { createMcpSession } from '../../mcp/session';
import { XP_MCP_TOOLS } from '../../mcp/toolDefinitions';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

suite('MCP session instructions', () => {
  const extensionPath = path.resolve(__dirname, '../../../..');
  const files = ['SKILL.md', 'TOOLS.md', 'TROUBLESHOOTING.md', 'ARCHITECTURE.md'];
  const container = {
    content: { status: async () => ({ rootId: 'test-root' }) },
    jobs: { list: () => [] },
    coordinator: { run: (operation: () => unknown) => operation() }
  } as unknown as AgentServiceContainer;
  const clients: Client[] = [];

  async function connect(instructionsEnabled?: boolean): Promise<Client> {
    const server = createMcpSession({ container, version: 'test', extensionPath, instructionsEnabled });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    clients.push(client);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }

  teardown(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()));
  });

  test('initialize sends a short guide by default and the advertised resources serve bundled Markdown', async () => {
    const client = await connect();
    const instructions = client.getInstructions();
    assert.ok(instructions?.includes('xp_workspace_status'));
    assert.ok(instructions.includes('expectedEtag'));
    const { resources } = await client.listResources();
    for (const file of files) {
      const uri = `xp://docs/${file}`;
      assert.ok(instructions.includes(uri));
      assert.ok(resources.some(resource => resource.uri === uri && resource.mimeType === 'text/markdown'));
      const text = await readFile(path.join(extensionPath, 'agent-skills', 'xp-mcp-server', file), 'utf8');
      assert.deepStrictEqual((await client.readResource({ uri })).contents, [{ uri, mimeType: 'text/markdown', text }]);
    }
    await assert.rejects(client.readResource({ uri: 'xp://docs/scripts/e2e-smoke.js' }), /not found/);
  });

  test('opting out hides guides even by URI and preserves tools, status and jobs', async () => {
    const client = await connect(false);
    assert.strictEqual(client.getInstructions(), undefined);
    const { resources } = await client.listResources();
    assert.deepStrictEqual(resources.map(resource => resource.uri).sort(), ['xp://jobs', 'xp://status']);
    for (const file of files) {
      await assert.rejects(client.readResource({ uri: `xp://docs/${file}` }), /not found/);
    }
    for (const { uri } of resources) {
      assert.strictEqual((await client.readResource({ uri })).contents[0].mimeType, 'application/json');
    }
    const { tools } = await client.listTools();
    assert.deepStrictEqual(tools.map(tool => tool.name).sort(), [...XP_MCP_TOOLS].sort());
    const status = await client.callTool({ name: 'xp_workspace_status' });
    assert.deepStrictEqual(status.structuredContent, { rootId: 'test-root' });
  });

  test('each session keeps the instructions setting it received on initialize', async () => {
    const first = await connect(true);
    const second = await connect(false);
    const third = await connect(true);
    assert.ok(first.getInstructions());
    assert.strictEqual(second.getInstructions(), undefined);
    assert.strictEqual(third.getInstructions(), first.getInstructions());
    const guide = { uri: 'xp://docs/SKILL.md' };
    await assert.rejects(second.readResource(guide), /not found/);
    assert.deepStrictEqual(await first.readResource(guide), await third.readResource(guide));
  });
});
