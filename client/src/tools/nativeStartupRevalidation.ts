import type { Diagnostic, Disposable, TextDocument, Uri } from 'vscode';
import type { LanguageClient, Middleware } from 'vscode-languageclient/node';

const missingDependency = /^(?:Filter|Table) ['"][^'"\r\n]+['"] not defined(?: in schema)?\.?$/i;
const parsing = /^Parsing workspace\.{0,3}$/i;

interface PendingOpen {
  readonly document: TextDocument;
  readonly params: ReturnType<LanguageClient['code2ProtocolConverter']['asOpenTextDocumentParams']>;
  version?: number;
  done(acknowledged: boolean): void;
}

/** One replay of affected open buffers after the native server's real initial indexing. */
export class NativeStartupRevalidation implements Disposable {
  private client?: LanguageClient;
  private readonly tokens = new Set<string | number>();
  private readonly affected = new Map<string, { document: TextDocument; version: number }>();
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: PendingOpen;
  private finished = false;
  private disposed = false;

  constructor(private readonly openDocument: (uri: Uri) => TextDocument | undefined,
    private readonly reportError: (error: unknown) => void, private readonly calmMs = 220,
    private readonly acknowledgeMs = 5000) {}

  readonly middleware: Pick<Middleware, 'handleDiagnostics' | 'handleWorkDoneProgress' | 'sendNotification'> = {
    handleDiagnostics: (uri, diagnostics, next) => {
      next(uri, diagnostics);
      this.observeDiagnostics(uri, diagnostics);
    },
    handleWorkDoneProgress: (token, progress, next) => {
      next(token, progress);
      this.observeProgress(token, progress);
    },
    sendNotification: (type, next, params) => {
      const pending = this.pending;
      if (!pending || params !== pending.params) return next(type, params);
      const document = this.openDocument(pending.document.uri);
      if (this.disposed || document !== pending.document || document.isClosed) {
        pending.done(false);
        return Promise.resolve();
      }
      // The client may await pending text sync before entering this hook.
      pending.version = document.version;
      return next(type, this.client.code2ProtocolConverter.asOpenTextDocumentParams(document) as typeof params);
    }
  };

  attach(client: LanguageClient): void { this.client = client; }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.tokens.clear();
    this.affected.clear();
    this.pending?.done(false);
  }

  private observeDiagnostics(uri: Uri, diagnostics: readonly Diagnostic[]): void {
    if (this.disposed) return;
    const document = this.openDocument(uri), key = uri.toString();
    const pending = this.pending;
    if (pending && document === pending.document && pending.version === document.version) pending.done(true);
    if (this.finished) return;
    this.affected.delete(key);
    if (document && !document.isClosed && diagnostics.some(diagnostic => missingDependency.test(diagnostic.message))) {
      this.affected.set(key, { document, version: document.version });
    }
  }

  private observeProgress(token: string | number, progress: { kind: string; title?: string }): void {
    if (this.disposed || this.finished) return;
    if (progress.kind === 'begin' && parsing.test(progress.title?.trim() ?? '')) {
      this.tokens.add(token);
      clearTimeout(this.timer);
    } else if (progress.kind === 'end' && this.tokens.delete(token) && this.tokens.size === 0) {
      // The SDK can emit several indexing tokens back-to-back. Start only
      // after a real end and a brief gap without a matching new begin.
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.replay().catch(this.reportError), this.calmMs);
    }
  }

  private async replay(): Promise<void> {
    if (this.disposed || this.finished || this.tokens.size) return;
    this.finished = true;
    const affected = [...this.affected.values()];
    this.affected.clear();
    const client = this.client;
    for (const { document, version } of affected) {
      if (this.disposed || !client?.isRunning()) return;
      if (this.openDocument(document.uri) !== document || document.isClosed || document.version !== version) continue;
      const converter = client.code2ProtocolConverter;
      await client.sendNotification('textDocument/didClose', converter.asCloseTextDocumentParams(document));
      if (this.disposed || !client.isRunning()) return;
      const live = this.openDocument(document.uri);
      // A real close/reopen has its own language-client notifications.
      if (live !== document || live.isClosed) continue;
      const params = converter.asOpenTextDocumentParams(live);
      let done: (value: boolean) => void;
      const acknowledgment = new Promise<boolean>(resolve => { done = resolve; });
      const timeout = setTimeout(() => done(false), this.acknowledgeMs);
      this.pending = { document, params, done };
      try {
        await client.sendNotification('textDocument/didOpen', params);
        // Avoid piling requests onto an SDK that did not answer the first replay.
        if (!await acknowledgment) return;
      } finally {
        clearTimeout(timeout);
        this.pending = undefined;
      }
    }
  }
}
