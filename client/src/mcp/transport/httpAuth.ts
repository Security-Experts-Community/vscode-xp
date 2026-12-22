import * as crypto from 'crypto';
import * as http from 'http';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

/**
 * Loopback Streamable HTTP transport.
 *
 * Security properties:
 * - binds to 127.0.0.1 only, never 0.0.0.0;
 * - bearer-token authentication (timing-safe compare);
 * - Host header must be loopback (DNS-rebinding protection per the MCP spec);
 * - Origin, when present, must be loopback;
 * - bounded request bodies.
 *
 * Sessions are stateful: one transport + one McpServer per session id, routed
 * by the `mcp-session-id` header. Unknown session ids get 404 per spec.
 * The token is only ever compared here and shown by the controller command -
 * never logged and never written into the KB or ordinary Output.
 */
export interface McpHttpTransportOptions {
  /** 0 lets the OS assign an ephemeral port. */
  port: number;
  authToken: string;
  /** Factory building a fresh server per session. */
  createServer: () => McpServer;
  endpointPath?: string;
  maxBodyBytes?: number;
  maxSessions?: number;
  log?: (message: string) => void;
}

export interface McpHttpTransportHandle {
  readonly port: number;
  readonly endpointPath: string;
  stop(): Promise<void>;
}

const DEFAULT_ENDPOINT_PATH = '/mcp';
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

export async function startMcpHttpTransport(options: McpHttpTransportOptions): Promise<McpHttpTransportHandle> {
  const endpointPath = options.endpointPath ?? DEFAULT_ENDPOINT_PATH;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const servers = new Map<StreamableHTTPServerTransport, McpServer>();
  let stopping = false;
  let stopPromise: Promise<void> | undefined;

  const server = http.createServer((request, response) => {
    handleHttpRequest(request, response).catch((error) => {
      options.log?.(`MCP HTTP handler failure: ${error instanceof Error ? error.message : String(error)}`);
      if (response.destroyed || response.writableEnded) return;
      if (!response.headersSent) {
        response.writeHead(500, { 'Content-Type': 'application/json' });
      }
      response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
    });
  });

  async function handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (stopping) { response.writeHead(503); response.end(); return; }
    // Loopback-only: the endpoint belongs to this Extension Host instance.
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      response.writeHead(403, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'Forbidden: loopback clients only.' }));
      return;
    }
    if (!isLoopbackHostHeader(request.headers.host)) {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'Bad Request: non-loopback Host header.' }));
      return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && !isLoopbackOrigin(origin)) {
      response.writeHead(403, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'Forbidden: non-loopback Origin.' }));
      return;
    }
    if (!isAuthorized(request.headers.authorization, options.authToken)) {
      response.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="vscode-xp-mcp"'
      });
      response.end(JSON.stringify({ error: 'Unauthorized.' }));
      return;
    }

    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (requestUrl.pathname !== endpointPath) {
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: `Not Found: use POST ${endpointPath}.` }));
      return;
    }

    if (request.method === 'POST') {
      const body = await readJsonBody(request, response, maxBodyBytes);
      if (body === undefined) {
        return; // readJsonBody already responded (413/400).
      }
      const sessionId = headerAsString(request.headers['mcp-session-id']);
      if (sessionId) {
        const transport = sessions.get(sessionId);
        if (!transport) {
          respondJsonRpcError(response, 404, `Session not found: ${sessionId}`);
          return;
        }
        await transport.handleRequest(request, response, body);
        return;
      }
      if (!isInitializeRequest(body)) {
        respondJsonRpcError(
          response,
          400,
          'Missing mcp-session-id: only InitializeRequest may start a session.'
        );
        return;
      }
      if (servers.size >= (options.maxSessions ?? 32)) {
        respondJsonRpcError(response, 429, 'Too many MCP sessions; close an existing session before reconnecting.'); return;
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
        // Publish the routing entry before the initialize response reaches a fast client.
        onsessioninitialized: id => { if (!stopping) sessions.set(id, transport); }
      });
      transport.onclose = () => {
        servers.delete(transport);
        const id = transport.sessionId;
        if (id && sessions.get(id) === transport) {
          sessions.delete(id);
        }
      };
      transport.onerror = (error) => {
        options.log?.(`MCP session transport error: ${error.message}`);
      };
      const mcpServer = options.createServer();
      servers.set(transport, mcpServer);
      try {
      await mcpServer.connect(transport);
      if (stopping) { await mcpServer.close(); return; }
      // The SDK assigns the session id while handling InitializeRequest,
      // so the session can only be registered after handleRequest returns.
      await transport.handleRequest(request, response, body);
      if (!transport.sessionId) { servers.delete(transport); await mcpServer.close(); }
      } catch (error) { servers.delete(transport); await mcpServer.close().catch(() => {}); throw error; }
      return;
    }

    if (request.method === 'GET' || request.method === 'DELETE') {
      const sessionId = headerAsString(request.headers['mcp-session-id']);
      if (!sessionId) {
        response.writeHead(request.method === 'GET' ? 405 : 400, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            error:
              request.method === 'GET'
                ? 'Standalone SSE streams are not offered; poll xp_jobs_status or the xp://jobs resource.'
                : 'Missing mcp-session-id.'
          })
        );
        return;
      }
      const transport = sessions.get(sessionId);
      if (!transport) {
        respondJsonRpcError(response, 404, `Session not found: ${sessionId}`);
        return;
      }
      await transport.handleRequest(request, response);
      return;
    }

    response.writeHead(405, { Allow: 'GET, POST, DELETE', 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: `Method Not Allowed: ${request.method}.` }));
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  const boundPort = typeof address === 'object' && address !== null ? address.port : options.port;

  return {
    port: boundPort,
    endpointPath,
    stop: () => stopPromise ??= (async () => {
      stopping = true;
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections?.();
      for (const instance of [...servers.values()]) {
        try {
          await instance.close();
        } catch {
          // Best-effort session shutdown.
        }
      }
      sessions.clear();
      servers.clear();
      await closed;
    })()
  };
}

function isAuthorized(header: string | string[] | undefined, token: string): boolean {
  const value = headerAsString(header);
  if (!value) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  if (!match) {
    return false;
  }
  const provided = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(token, 'utf8');
  if (provided.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(provided, expected);
}

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) {
    return false;
  }
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1' ||
    remoteAddress.startsWith('::ffff:127.')
  );
}

function isLoopbackHostHeader(host: string | string[] | undefined): boolean {
  const value = headerAsString(host);
  if (!value) {
    return false;
  }
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(value);
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return ['http:', 'https:'].includes(parsed.protocol) && isLoopbackHostHeader(parsed.host);
  } catch {
    return false;
  }
}

function headerAsString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

/** Reads and parses a JSON body with a hard size cap; responds on failure. */
function readJsonBody(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  maxBodyBytes: number
): Promise<unknown | undefined> {
  // Pre-check well-formed clients before reading anything.
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBodyBytes) {
    response.writeHead(413, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'Payload Too Large.' }));
    setTimeout(() => request.destroy(), 100).unref();
    return Promise.resolve(undefined);
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let rejected = false;

    const cleanup = (): void => {
      request.removeListener('data', onData);
      request.removeListener('end', onEnd);
      request.removeListener('error', onError);
      request.removeListener('close', onClose);
    };
    const settle = (value: unknown | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    };
    const rejectBody = (): void => {
      rejected = true;
      response.writeHead(413, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'Payload Too Large.' }));
      // Stop buffering; a hostile stream is cut after a short grace period so
      // benign clients that finish uploading can still receive the 413.
      request.removeListener('data', onData);
      setTimeout(() => request.destroy(), 1000).unref();
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total > maxBodyBytes) {
        rejectBody();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      if (rejected) {
        // The 413 response has already been sent; do not write again.
        settle(undefined);
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.length === 0) {
        respondJsonRpcError(response, 400, 'Empty request body.');
        settle(undefined);
        return;
      }
      try {
        settle(JSON.parse(text));
      } catch (error) {
        respondJsonRpcError(
          response,
          400,
          `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`
        );
        settle(undefined);
      }
    };
    const onError = (): void => {
      settle(undefined);
    };
    const onClose = (): void => {
      settle(undefined);
    };

    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.on('close', onClose);
  });
}

function respondJsonRpcError(response: http.ServerResponse, httpCode: number, message: string): void {
  response.writeHead(httpCode, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}
