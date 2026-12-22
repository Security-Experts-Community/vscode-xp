import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { AgentServiceContainer } from '../agentApi/agentServiceContainer';

/**
 * A started job returns its jobId in a regular
 * completed response, so the request's progress token cannot be reused for
 * later notifications. Clients poll `xp://status` and `xp://jobs` instead.
 */
export function registerXpResources(server: McpServer, container: AgentServiceContainer): void {
  server.registerResource(
    'status',
    'xp://status',
    {
      description: 'Workspace status of the XP extension: root, product, toolchain, readiness, capabilities.',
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
