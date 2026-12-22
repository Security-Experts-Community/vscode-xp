import * as crypto from 'crypto';

import * as vscode from 'vscode';

import type { Logger } from '../logger';
import type { Configuration } from '../models/configuration';
import type { AgentServiceContainer } from '../agentApi/agentServiceContainer';
import type { McpHttpTransportHandle, startMcpHttpTransport } from './transport/httpAuth';

// The locked Streamable HTTP adapter (@hono/node-server 2.x) requires Node 20.
const minimumNodeMajor = 20;

async function loadMcpRuntime() {
  const runtime = await import('./mcpRuntime.js');
  const [{ registerXpTools }, { registerXpResources }] = await Promise.all([
    import('./toolDefinitions'), import('./resources')
  ]);
  return { ...runtime, registerXpTools, registerXpResources };
}

export interface McpServerStatus {
  enabled: boolean;
  running: boolean;
  port?: number;
  endpoint?: string;
  /** Why an enabled server is not running, when that is the case. */
  cause?: string;
}

/**
 * Owns the MCP transport lifecycle.
 *
 * - The server is disabled by default (`xpConfig.mcp.enabled`); nothing
 *   listens until the user opts in.
 * - Loopback-only Streamable HTTP with a per-start random bearer token. The
 *   token lives in memory and is revealed only by the explicit
 *   `xp.mcp.showEndpoint` command - never logged, never written to the KB.
 * - Untrusted workspaces never get a server even though the manifest allows
 *   the extension itself to run untrusted.
 * - Shutdown runs before the LSP early-return in deactivate.
 */
export class McpServerController implements vscode.Disposable {
  public static readonly showEndpointCommand = 'xp.mcp.showEndpoint';

  private transport: McpHttpTransportHandle | undefined;
  private authToken: string | undefined;
  private tokenSource: 'setting' | 'random' = 'random';
  private settingsWatcher: vscode.Disposable | undefined;
  private trustWatcher: vscode.Disposable | undefined;
  private settingsTail: Promise<void> = Promise.resolve();
  private stopPromise?: Promise<void>;
  private startFailure?: 'runtime-load-failed' | 'server-start-failed';
  private revision = 0;
  private disposed = false;

  constructor(
    private readonly config: Configuration,
    private readonly container: AgentServiceContainer,
    private readonly log?: Logger,
    private readonly openTransport?: typeof startMcpHttpTransport,
    private readonly loadRuntime = loadMcpRuntime,
    private readonly nodeVersion = process.versions.node
  ) {}

  /** Registers the endpoint command and starts if enabled+trusted. */
  public initialize(subscriptions: vscode.Disposable[]): void {
    const command = vscode.commands.registerCommand(McpServerController.showEndpointCommand, async () => {
      await this.showEndpoint();
    });
    subscriptions.push(command);

    this.settingsWatcher = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('xpConfig.mcp')) {
        this.applySettings();
      }
    });
    subscriptions.push(this.settingsWatcher);

    this.trustWatcher = vscode.workspace.onDidGrantWorkspaceTrust(() => {
      this.applySettings();
    });
    subscriptions.push(this.trustWatcher);

    this.applySettings();
  }

  public status(): McpServerStatus {
    const enabled = this.isEnabled();
    return {
      enabled,
      running: this.transport !== undefined,
      ...(this.transport ? { port: this.transport.port, endpoint: this.endpointUrl() } : {}),
      ...(!this.transport && enabled ? { cause: this.notRunningCause() ?? this.startFailure ?? 'not-started' } : {})
    };
  }

  public stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.disposed = true;
    this.revision++;
    this.settingsWatcher?.dispose();
    this.trustWatcher?.dispose();
    // Both an in-flight module load and a late listener must settle before shutdown returns.
    return this.stopPromise = this.settingsTail.then(() => this.closeTransport());
  }

  private async closeTransport(): Promise<void> {
    const transport = this.transport;
    this.transport = undefined;
    this.authToken = undefined;
    if (transport) {
      await transport.stop();
      this.log?.info('XP MCP server stopped.');
    }
  }

  public dispose(): void {
    void this.stop().catch(error => this.log?.warn('XP MCP server shutdown failed.', error));
  }

  private isEnabled(): boolean {
    return this.config.getWorkspaceConfiguration().get<boolean>('mcp.enabled') ?? false;
  }

  private requestedPort(): number {
    const port = this.config.getWorkspaceConfiguration().get<number>('mcp.port') ?? 0;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      return 0;
    }
    return port;
  }

  /**
   * A user-configured token (>= 16 chars) makes the endpoint stable for
   * persistent external clients; anything shorter is ignored in favor of a
   * fresh random token per start. The token is never logged either way.
   */
  private resolveAuthToken(): { token: string; source: 'setting' | 'random' } {
    const configured = (this.config.getWorkspaceConfiguration().get<string>('mcp.token') ?? '').trim();
    if (configured.length >= 16) {
      return { token: configured, source: 'setting' };
    }
    if (configured.length > 0) {
      this.log?.warn('xpConfig.mcp.token is shorter than 16 characters; using a random per-start token instead.');
    }
    return { token: crypto.randomBytes(32).toString('base64url'), source: 'random' };
  }

  private notRunningCause(): string | undefined {
    if (!vscode.workspace.isTrusted) {
      return 'workspace-not-trusted';
    }
    if (!(Number(this.nodeVersion.split('.')[0]) >= minimumNodeMajor)) {
      return 'incompatible-node-version';
    }
    return undefined;
  }

  private runtimeRequirement(): string {
    if (vscode.env.language?.startsWith('ru')) {
      return `Для XP MCP нужен Node.js ${minimumNodeMajor} или новее в Extension Host. В этом окне используется Node.js ${this.nodeVersion}. Обновите VS Code, чтобы включить MCP.`;
    }
    return `XP MCP requires Node.js ${minimumNodeMajor} or later in the VS Code Extension Host. This window uses Node.js ${this.nodeVersion}. Update VS Code to enable MCP.`;
  }

  private shouldStart(revision: number): boolean {
    return !this.disposed && revision === this.revision && this.isEnabled() && !this.notRunningCause();
  }

  /** Coalesce settings bursts, including disable/rotate/dispose during listen. */
  private applySettings(): void {
    if (this.disposed) return;
    const revision = ++this.revision;
    this.settingsTail = this.settingsTail.then(async () => {
      if (this.disposed || revision !== this.revision) return;
      this.startFailure = undefined;
      await this.closeTransport();
      if (this.disposed || revision !== this.revision || !this.isEnabled()) return;
      const cause = this.notRunningCause();
      if (cause) {
        this.log?.warn(cause === 'incompatible-node-version' ? this.runtimeRequirement()
          : `XP MCP server is enabled but will not start: ${cause}.`);
        return;
      }
      await this.startTransport(revision);
    }).catch(error => {
      if (this.disposed || this.revision !== revision) return;
      this.startFailure ??= 'server-start-failed';
      this.log?.warn('XP MCP server could not start: ' + (error instanceof Error ? error.message : String(error)));
    });
  }

  public whenSettled(): Promise<void> { return this.settingsTail; }

  private async startTransport(revision: number): Promise<void> {
    if (!this.shouldStart(revision)) return;
    let runtime: Awaited<ReturnType<typeof loadMcpRuntime>>;
    try {
      runtime = await this.loadRuntime();
    } catch (error) {
      if (this.shouldStart(revision)) this.startFailure = 'runtime-load-failed';
      throw error;
    }
    if (!this.shouldStart(revision)) return;
    // Stable configured token or a fresh random one; never logged.
    const auth = this.resolveAuthToken();
    const version = this.extensionVersion();
    const transport = await (this.openTransport ?? runtime.startMcpHttpTransport)({
      port: this.requestedPort(),
      authToken: auth.token,
      createServer: () => {
        const server = new runtime.McpServer({ name: 'vscode-xp', version });
        runtime.registerXpTools(server, this.container);
        runtime.registerXpResources(server, this.container);
        return server;
      },
      log: (message) => this.log?.info(message)
    });
    if (!this.shouldStart(revision)) {
      await transport.stop();
      return;
    }
    this.transport = transport;
    this.authToken = auth.token;
    this.tokenSource = auth.source;
    this.log?.info(
      `XP MCP server is listening on 127.0.0.1:${transport.port} (POST ${transport.endpointPath}); use the '${McpServerController.showEndpointCommand}' command to connect a client.`
    );
  }

  private endpointUrl(): string | undefined {
    if (!this.transport) {
      return undefined;
    }
    return `http://127.0.0.1:${this.transport.port}${this.transport.endpointPath}`;
  }

  /** Reveals endpoint + token on explicit user action only. */
  private async showEndpoint(): Promise<void> {
    await this.whenSettled();
    const status = this.status();
    if (!status.running || !status.endpoint || !this.authToken) {
      const enabled = status.enabled;
      const cause = status.cause ?? (enabled ? 'not-started' : 'disabled');
      void vscode.window.showInformationMessage(
        cause === 'incompatible-node-version' ? this.runtimeRequirement()
          : `XP MCP server is not running (${cause}). ${enabled ? '' : 'Enable it with the xpConfig.mcp.enabled setting.'}`
      );
      return;
    }
    const payload = {
      endpoint: status.endpoint,
      token: this.authToken,
      note:
        this.tokenSource === 'setting'
          ? 'Streamable HTTP, loopback only. The token comes from the xpConfig.mcp.token setting.'
          : 'Streamable HTTP, loopback only. Pass the token as a Bearer header. The token changes on every server restart; set xpConfig.mcp.token for a stable one.'
    };
    const copy = vscode.l10n.t('Copy');
    const selected = await vscode.window.showInformationMessage(
      `XP MCP endpoint: ${payload.endpoint}`,
      copy
    );
    if (selected === copy) {
      if (this.authToken !== payload.token || this.endpointUrl() !== payload.endpoint) return;
      await vscode.env.clipboard.writeText(JSON.stringify(payload, null, 2));
    }
  }

  private extensionVersion(): string {
    try {
      const packageJson = this.config.getContext().extension.packageJSON as { version?: string };
      return packageJson.version ?? '0.0.0';
    } catch {
      return '0.0.0';
    }
  }
}
