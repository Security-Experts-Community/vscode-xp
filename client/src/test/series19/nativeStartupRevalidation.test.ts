import { strict as assert } from 'assert';
import type { LanguageClient } from 'vscode-languageclient/node';
import type { Diagnostic, TextDocument, Uri } from 'vscode';
import { NativeStartupRevalidation } from '../../tools/nativeStartupRevalidation';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const fault = { message: "Filter 'Fixture_Gate' not defined" } as Diagnostic;
const unknownTable = { message: "Table 'Missing' not defined in schema" } as Diagnostic;
const syntax = { message: 'Unexpected token' } as Diagnostic;

function fixture(acknowledge = true) {
  const documents = new Map<string, TextDocument>();
  const errors: unknown[] = [];
  const analyzer = new NativeStartupRevalidation(uri => documents.get(uri.toString()), error => errors.push(error), 10, 25);
  const sent: { method: string; uri: string; text?: string; version?: number }[] = [];
  const published: Diagnostic[][] = [];
  let beforeOpen: (() => void) | undefined;
  const diagnostic = (uri: Uri, items: Diagnostic[]) =>
    analyzer.middleware.handleDiagnostics(uri, items, (_uri, forwarded) => published.push(forwarded));
  const add = (name: string) => {
    const uri = { toString: () => 'file:///fixture/' + name } as Uri;
    const state = { text: 'Original editor buffer', version: 1 };
    const document = { uri, languageId: 'co', isClosed: false, get version() { return state.version; },
      getText: () => state.text } as TextDocument;
    documents.set(uri.toString(), document);
    return { document, state };
  };
  analyzer.attach({
    isRunning: () => true,
    code2ProtocolConverter: {
      asCloseTextDocumentParams: (document: TextDocument) => ({ textDocument: { uri: document.uri.toString() } }),
      asOpenTextDocumentParams: (document: TextDocument) => ({ textDocument: { uri: document.uri.toString(),
        languageId: document.languageId, version: document.version, text: document.getText() } })
    },
    sendNotification: async (method: string, params: { textDocument: typeof sent[number] }) => {
      if (method === 'textDocument/didOpen') beforeOpen?.();
      await analyzer.middleware.sendNotification(method, (_type, wired) => {
        sent.push({ ...wired.textDocument, method });
        if (method === 'textDocument/didOpen' && acknowledge) {
          const document = documents.get(wired.textDocument.uri);
          diagnostic(document.uri, [unknownTable]);
        }
        return Promise.resolve();
      }, params);
    }
  } as unknown as LanguageClient);
  const progress = (token: string, kind: 'begin' | 'end', title = 'Parsing workspace...') =>
    analyzer.middleware.handleWorkDoneProgress(token, kind === 'begin' ? { kind, title } : { kind }, () => {});
  return { analyzer, add, progress, diagnostic, sent, errors, published,
    setWriterBoundary: (update: () => void) => { beforeOpen = update; } };
}

suite('Native XPLang startup revalidation', () => {
  test('waits for real indexing and reopens only affected buffers with their latest text, once', async () => {
    const state = fixture();
    const first = state.add('one.co');
    const unaffected = state.add('two.co');
    try {
      // The SDK can publish its first diagnostics before it announces indexing.
      state.diagnostic(first.document.uri, [fault, syntax]);
      state.diagnostic(unaffected.document.uri, [syntax]);
      assert.deepEqual(state.published, [[fault, syntax], [syntax]]);
      state.progress('unrelated', 'begin', 'Other task');
      state.progress('unrelated', 'end');
      assert.deepEqual(state.sent, []);
      state.progress('index-1', 'begin');
      state.progress('index-1', 'end');
      state.progress('index-2', 'begin');
      await wait(20);
      assert.deepEqual(state.sent, []);
      state.setWriterBoundary(() => {
        first.state.text = 'Latest unsaved editor buffer';
        first.state.version++;
      });
      state.progress('index-2', 'end');
      await wait(45);
      assert.deepEqual(state.sent.map(message => message.method), ['textDocument/didClose', 'textDocument/didOpen']);
      assert.deepEqual(state.sent.map(message => message.uri), Array(2).fill(first.document.uri.toString()));
      assert.equal(state.sent[1].version, 2);
      assert.equal(state.sent[1].text, 'Latest unsaved editor buffer');
      assert.deepEqual(state.published[state.published.length - 1], [unknownTable]);
      state.progress('index-from-did-open', 'begin');
      state.progress('index-from-did-open', 'end');
      await wait(20);
      assert.equal(state.sent.length, 2);
      assert.deepEqual(state.errors, []);
    } finally { state.analyzer.dispose(); }
  });

  test('stops after one unacknowledged replay and leaves genuine diagnostics visible', async () => {
    const state = fixture(false);
    const first = state.add('one.co'), second = state.add('two.co');
    try {
      state.diagnostic(first.document.uri, [fault]);
      state.diagnostic(second.document.uri, [unknownTable]);
      state.progress('startup', 'begin');
      state.progress('startup', 'end');
      await wait(55);
      assert.equal(state.sent.length, 2);
      assert.deepEqual(state.sent.map(message => message.uri), Array(2).fill(first.document.uri.toString()));
      assert.deepEqual(state.published, [[fault], [unknownTable]]);
    } finally { state.analyzer.dispose(); }
  });
});
