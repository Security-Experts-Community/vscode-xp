import { readFile } from 'fs/promises';
import * as path from 'path';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { AgentServiceContainer } from '../agentApi/agentServiceContainer';

const documentation = {
  'SKILL.md': 'VSCode-XP workflows, prerequisites and safe editing practices.',
  'TOOLS.md': 'Tool parameters, results and side effects.',
  'TROUBLESHOOTING.md': 'Connection checks and troubleshooting.',
  'ARCHITECTURE.md': 'Server components and their responsibilities.'
};

export function registerXpDocumentation(server: McpServer, extensionPath: string): void {
  // Only serve the bundled guides. Never resolve a client-supplied path against the workspace.
  for (const [file, description] of Object.entries(documentation)) {
    const uri = `xp://docs/${file}`;
    const mimeType = 'text/markdown';
    const filePath = path.join(extensionPath, 'agent-skills', 'xp-mcp-server', file);
    server.registerResource(file, uri, { description, mimeType }, async () => {
      const text = await readFile(filePath, 'utf8').catch(() => {
        throw new Error(`VSCode-XP documentation unavailable: ${file}`);
      });
      return { contents: [{ uri, mimeType, text }] };
    });
  }
}

/**
 * MCP resources: a started job returns its jobId with a regular
 * completed response, so the request's progress token cannot be reused for
 * later notifications. Clients poll `xp://status` and `xp://jobs` instead.
 */
export function registerXpResources(server: McpServer, container: AgentServiceContainer): void {
  server.registerResource(
    'status',
    'xp://status',
    {
      description: 'Workspace status of the VSCode-XP extension: root, product, toolchain, readiness, capabilities.',
      mimeType: 'application/json'
    },
    async () => ({
      contents: [
        {
          uri: 'xp://status',
          mimeType: 'application/json',
          text: JSON.stringify(await container.content.status(), null, 2)
        }
      ]
    })
  );

  server.registerResource(
    'jobs',
    'xp://jobs',
    {
      description: 'Agent job snapshots (state, phase, progress, counts) for polling started jobs.',
      mimeType: 'application/json'
    },
    async () => ({
      contents: [
        {
          uri: 'xp://jobs',
          mimeType: 'application/json',
          text: JSON.stringify({ jobs: container.jobs.list() }, null, 2)
        }
      ]
    })
  );
}
