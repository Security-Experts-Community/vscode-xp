import type { AgentServiceContainer } from '../agentApi/agentServiceContainer';
import { McpServer } from './mcpRuntime.js';
import { registerXpDocumentation, registerXpResources } from './resources';
import { registerXpTools } from './toolDefinitions';

const instructions = [
  'Start with xp_workspace_status. Check the knowledge base, readiness and capabilities, then reuse rootId. Follow the schemas from tools/list.',
  'xp_tests_run uses saved files. Poll xp_jobs_status with the returned jobId and inspect xp_jobs_results before reporting success.',
  'Preview changes first and apply only what the user authorized. Before deleting, show every affected path and the total file count, get confirmation and pass the preview etag as expectedEtag. Repeat the preview and confirmation if the data changed.',
  'Read MCP resources as needed for workflows (xp://docs/SKILL.md), tool effects (xp://docs/TOOLS.md), diagnostics (xp://docs/TROUBLESHOOTING.md) and architecture (xp://docs/ARCHITECTURE.md).'
].join('\n');

interface SessionOptions {
  version: string;
  container: AgentServiceContainer;
  extensionPath: string;
  instructionsEnabled?: boolean;
}

export function createMcpSession({ version, container, extensionPath, instructionsEnabled = true }: SessionOptions): McpServer {
  const server = new McpServer({ name: 'vscode-xp', version }, instructionsEnabled ? { instructions } : {});
  registerXpTools(server, container);
  registerXpResources(server, container);
  if (instructionsEnabled) {
    registerXpDocumentation(server, extensionPath);
  }
  return server;
}
