#!/usr/bin/env node
/**
 * XP MCP smoke check - verifies the embedded server end to end.
 *
 *   XP_MCP_URL=http://127.0.0.1:3939/mcp XP_MCP_TOKEN=<token> node e2e-smoke.js
 *
 * Optional: XP_MCP_PATH=packages/<pkg>/correlation_rules/<Rule>/rule.co
 *   - additionally reads an owner and lists its saved tests.
 *
 * Exit code 0 = all checks passed.
 */
const URL_ = process.env.XP_MCP_URL || 'http://127.0.0.1:3939/mcp';
const TOKEN = process.env.XP_MCP_TOKEN || '';
const OWNER = process.env.XP_MCP_PATH || '';

let sessionId;
let nextId = 1;
const results = [];

function report(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
}

async function rpc(method, params, notification = false) {
  const body = { jsonrpc: '2.0', method };
  if (params !== undefined) body.params = params;
  if (!notification) body.id = nextId++;
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const response = await fetch(URL_, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!sessionId) sessionId = response.headers.get('mcp-session-id');
  if (notification) {
    await response.text();
    return undefined;
  }
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        try { return JSON.parse(line.slice(5).trim()); } catch {}
      }
    }
    throw new Error(`Unparseable response (${response.status}): ${text.slice(0, 200)}`);
  }
}

async function call(name, args) {
  const response = await rpc('tools/call', { name, arguments: args ?? {} });
  const result = response.result ?? response.error;
  return { isError: result?.isError === true, structured: result?.structuredContent ?? {}, protocolError: response.error };
}

async function main() {
  if (!TOKEN) {
    console.log('XP_MCP_TOKEN is required');
    process.exit(2);
  }

  // 1. Auth: without a token the server must answer 401.
  const unauth = await fetch(URL_, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } })
  }).catch(() => undefined);
  report('auth-401', unauth?.status === 401, `status ${unauth?.status ?? 'unreachable'}`);
  await unauth?.text();

  // 2. Initialize.
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'xp-smoke', version: '1' } });
  const info = init.result?.serverInfo;
  report('initialize', Boolean(info?.name), `${info?.name} v${info?.version}, session ${String(sessionId).slice(0, 8)}…`);
  await rpc('notifications/initialized', {}, true);

  // 3. Tool catalog.
  const tools = await rpc('tools/list', {});
  const names = (tools.result?.tools ?? []).map((tool) => tool.name);
  report('tools-list', names.length > 0, `${names.length} tools`);
  const required = ['xp_workspace_status', 'xp_content_search', 'xp_content_read', 'xp_tests_list', 'xp_tests_run', 'xp_tests_results', 'xp_jobs_status', 'xp_jobs_cancel', 'xp_jobs_results', 'xp_expectations_preview', 'xp_changes_discover', 'xp_metadata_read', 'xp_localization_quick_check', 'xp_build'];
  const missing = required.filter((name) => !names.includes(name));
  report('tools-required', missing.length === 0, missing.length ? 'missing: ' + missing.join(',') : 'all present');

  // 4. Status.
  const status = await call('xp_workspace_status');
  const s = status.structured;
  report('workspace-status', Boolean(s.rootId), `root ${String(s.rootId).slice(0, 14)}… product=${s.product} toolchain=${s.toolchain?.executionMode} content=${s.readiness?.contentResolver?.state}`);

  // 5. Optional owner read + tests listing.
  if (OWNER) {
    const read = await call('xp_content_read', { path: OWNER, rootId: s.rootId });
    report('content-read', read.structured.type !== undefined, `type=${read.structured.type} files=${read.structured.files?.length} etag=${String(read.structured.etag).slice(0, 14)}…`);
    const tests = await call('xp_tests_list', { path: OWNER, rootId: s.rootId });
    const items = tests.structured.items ?? [];
    report('tests-list', Array.isArray(items), `${items.length} test(s)`);
  }

  // 6. Jobs.
  const jobs = await call('xp_jobs_status');
  report('jobs-status', Array.isArray(jobs.structured.jobs), `${jobs.structured.jobs?.length ?? 0} job(s)`);

  // 7. Domain error stays in-band.
  const bad = await call('xp_content_read', { path: '../outside', rootId: s.rootId });
  report('inband-error', bad.isError && ['PATH_ESCAPE', 'INVALID_ARGUMENT'].includes(bad.structured.error?.code), `code=${bad.structured.error?.code}`);

  const passed = results.filter((result) => result.ok).length;
  console.log(`\nSMOKE RESULT: ${passed}/${results.length} passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

main().catch((error) => {
  console.error('SMOKE FAILED:', error?.message ?? error);
  process.exitCode = 1;
}).finally(async () => {
  if (!sessionId) return;
  await fetch(URL_, {method: 'DELETE', headers: {Authorization: `Bearer ${TOKEN}`, 'mcp-session-id': sessionId}}).catch(() => undefined);
});
