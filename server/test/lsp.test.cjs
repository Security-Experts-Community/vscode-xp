const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const path = require('node:path');
const { test } = require('node:test');
const {
  createMessageConnection,
  ResponseError,
  StreamMessageReader,
  StreamMessageWriter
} = require('vscode-languageserver/node');

const uri = 'file:///xp-tests/rule.co';
const anotherUri = 'file:///xp-tests/another.co';
const bad = 'event A:\r\n filter { src.port = 1 and dst.port = 2 and lower(src.host) == "BAD" }\r\n' +
  'rule R: A\r\non A {\r\n status = "success"\r\n}\r\nemit {}';
const good = 'event A:\n filter { action == "access" }\nrule R: A\nemit {}\n';

async function start(t, { locale = 'en', configuration = false, onConfiguration } = {}) {
  const child = spawn(process.execPath, [path.join(__dirname, 'load-source.cjs'), '--stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  const exit = once(child, 'close');
  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin)
  );
  const events = new EventEmitter();
  const publications = [];
  const registrations = [];
  const errors = [];
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  connection.onNotification('textDocument/publishDiagnostics', params => {
    publications.push(params);
    events.emit('published', params);
  });
  connection.onNotification('window/logMessage', params => {
    if (params.type !== 1) return;
    errors.push(params.message);
    events.emit('logged');
  });
  connection.onRequest('client/registerCapability', ({ registrations: supplied }) => {
    registrations.push(...supplied);
    events.emit('registered');
  });
  connection.onRequest('workspace/configuration', ({ items }) => onConfiguration(items));
  connection.listen();
  t.after(() => {
    connection.dispose();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });

  const initial = await connection.sendRequest('initialize', {
    processId: process.pid,
    locale,
    capabilities: {
      workspace: { configuration, didChangeConfiguration: { dynamicRegistration: configuration } },
      textDocument: { publishDiagnostics: { versionSupport: true } }
    }
  });
  assert.equal(initial.capabilities.textDocumentSync, 2);
  await connection.sendNotification('initialized', {});

  const wait = async (probe, event) => {
    while (!probe()) await once(events, event, { signal: t.signal });
    return probe();
  };
  return {
    publications, errors,
    open: (text, version = 1, target = uri) => connection.sendNotification('textDocument/didOpen', {
      textDocument: { uri: target, languageId: 'co', version, text }
    }),
    change: (version, edit) => connection.sendNotification('textDocument/didChange', {
      textDocument: { uri, version }, contentChanges: [edit]
    }),
    settings: (limit) => connection.sendNotification('workspace/didChangeConfiguration', {
      settings: { languageServer: { maxNumberOfProblems: limit } }
    }),
    close: () => connection.sendNotification('textDocument/didClose', { textDocument: { uri } }),
    diagnostics: (index) => wait(() => publications[index], 'published'),
    error: () => wait(() => errors[0], 'logged'),
    registration: () => wait(() => registrations[0], 'registered'),
    finish: async () => {
      await connection.sendRequest('shutdown');
      await connection.sendNotification('exit');
      const [code] = await exit;
      assert.equal(code, 0, stderr);
    }
  };
}

test('built-in LSP revalidates both open documents under one shared diagnostic limit per document',
  { timeout: 10000 }, async (t) => {
    const server = await start(t, { locale: 'ru' });
    await server.open('# 🙂\r\n' + bad);
    const initial = await server.diagnostics(0);
    assert.equal(initial.version, 1);
    assert.equal(initial.diagnostics.length, 4);
    assert.ok(initial.diagnostics.every(item => /[А-Яа-яЁё]/u.test(item.message)));
    assert.deepEqual(initial.diagnostics[0].range, {
      start: { line: 2, character: 19 }, end: { line: 2, character: 20 }
    });

    await server.change(2, {
      range: { start: { line: 1, character: 0 }, end: { line: 7, character: 7 } },
      text: good
    });
    assert.deepEqual((await server.diagnostics(1)).diagnostics, []);
    await server.open(bad, 1, anotherUri);
    assert.equal((await server.diagnostics(2)).diagnostics.length, 4);

    for (const [index, limit] of [1, 0].entries()) {
      await server.settings(limit);
      const first = 3 + 2 * index;
      await server.diagnostics(first + 1);
      const byUri = new Map(server.publications.slice(first, first + 2)
        .map(item => [item.uri, item.diagnostics.length]));
      assert.deepEqual(byUri, new Map([[uri, 0], [anotherUri, limit]]));
    }
    await server.finish();
  });

test('built-in LSP requests resource configuration and recovers after a rejected request',
  { timeout: 10000 }, async (t) => {
    let queries = 0;
    const server = await start(t, {
      configuration: true,
      onConfiguration(items) {
        assert.deepEqual(items, [{ scopeUri: uri, section: 'languageServer' }]);
        queries++;
        if (queries === 1) throw new ResponseError(-32603, 'Temporary configuration failure');
        return [null];
      }
    });
    const registration = await server.registration();
    assert.equal(registration.method, 'workspace/didChangeConfiguration');
    assert.equal(registration.registerOptions.section, 'languageServer.maxNumberOfProblems');
    await server.open(bad);
    assert.match(await server.error(), /validation failed.*Temporary configuration failure/);
    await server.change(2, { text: bad });
    const publication = await server.diagnostics(0);
    assert.equal(queries, 2);
    assert.equal(publication.version, 2);
    assert.equal(publication.diagnostics.length, 4);
    assert.ok(publication.diagnostics.every(item => !/[А-Яа-яЁё]/u.test(item.message)));
    await server.finish();
  });

test('built-in LSP ignores a pending configuration response after close and reopen at the same version',
  { timeout: 10000 }, async (t) => {
    const request = new EventEmitter();
    let respond;
    const server = await start(t, {
      configuration: true,
      onConfiguration() {
        if (respond) return [{ maxNumberOfProblems: 10 }];
        return new Promise(resolve => {
          respond = resolve;
          request.emit('pending');
        });
      }
    });
    const pending = once(request, 'pending', { signal: t.signal });
    await server.open(bad);
    await pending;
    await server.close();
    assert.deepEqual(await server.diagnostics(0), { uri, diagnostics: [] });
    await server.open(good);
    assert.deepEqual(await server.diagnostics(1), { uri, version: 1, diagnostics: [] });
    respond([{ maxNumberOfProblems: 10 }]);
    await server.finish();
    assert.equal(server.publications.length, 2);
  });

test('built-in LSP publishes only the newest edit when configuration is pending',
  { timeout: 10000 }, async (t) => {
    const request = new EventEmitter();
    let respond;
    const server = await start(t, {
      configuration: true,
      onConfiguration: () => new Promise(resolve => {
        respond = resolve;
        request.emit('pending');
      })
    });
    const pending = once(request, 'pending', { signal: t.signal });
    await server.open(bad);
    await pending;
    await server.change(2, { text: bad });
    await server.change(3, { text: good });
    respond([{ maxNumberOfProblems: 10 }]);
    assert.deepEqual(await server.diagnostics(0), { uri, version: 3, diagnostics: [] });
    await server.finish();
    assert.equal(server.publications.length, 1);
  });
