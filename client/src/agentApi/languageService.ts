import * as vscode from 'vscode';
import * as path from 'path';

import { Configuration } from '../models/configuration';
import { XpDocumentFormattingProvider } from '../providers/xpDocumentFormattingProvider';
import { AgentError, boundedText, OUTPUT_LIMITS } from './contracts';
import { OperationCoordinator } from './operationCoordinator';
import { ReadinessTracker } from './readiness';
import { TargetResolver, TargetRequest } from './targetResolver';

export interface LanguageDiagnosticsRequest extends TargetRequest {
  file: string;
}

export interface LanguageDiagnosticDto {
  severity: 'error' | 'warning' | 'information' | 'hint';
  message: string;
  source?: string;
  code?: string | number;
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
}

export interface LanguageDiagnosticsResult {
  rootId: string;
  file: string;
  /** Empty during indexing is not a verified-clean verdict. */
  indexingPossible: boolean;
  /** Current editor snapshot. A diagnostic provider may still be catching up. */
  dirty: boolean;
  version?: number;
  total: number;
  truncated: boolean;
  diagnostics: LanguageDiagnosticDto[];
}

export interface FormatPreviewRequest {
  text: string;
  /** VS Code language id: xp, en, co, agr or flt. */
  language?: 'xp' | 'en' | 'co' | 'agr' | 'flt';
}

/**
 * Language-facing operations
 * (xp_language_diagnostics / status, xp_format_preview).
 *
 * Diagnostics represent the current VS Code Problems collection for the path.
 * Include the current editor state and any truncation. An empty list during
 * indexing cannot establish the validity of saved content. The format
 * preview runs the real formatter over an in-memory document facade; the
 * source file on disk is never saved by it.
 */
export class LanguageService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly readiness: ReadinessTracker,
    private readonly coordinator: OperationCoordinator
  ) {}

  public status(): { lsp: string; schema: { path?: string; fingerprint?: string } } {
    this.coordinator.assertAcceptingRequests();
    const readiness = this.readiness.snapshot();
    return {
      lsp: readiness.lsp.state,
      schema: {
        ...(this.config.getActiveLspSchemaPath() ? { path: this.config.getActiveLspSchemaPath() } : {}),
        ...(this.config.getActiveLspSchemaFingerprint() ? { fingerprint: this.config.getActiveLspSchemaFingerprint() } : {})
      }
    };
  }

  public async diagnostics(request: LanguageDiagnosticsRequest): Promise<LanguageDiagnosticsResult> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting({ ...request, path: request.file });
    const uri = vscode.Uri.file(resolved.absolutePath);
    const document = vscode.workspace.textDocuments.find(doc =>
      doc.uri.scheme === 'file' && path.relative(doc.uri.fsPath, uri.fsPath) === '');
    const all = vscode.languages.getDiagnostics(document?.uri ?? uri);
    const diagnostics: LanguageDiagnosticDto[] = all.slice(0, OUTPUT_LIMITS.pageMax).map((diagnostic) => ({
      severity: severityOf(diagnostic.severity),
      message: diagnostic.message,
      ...(diagnostic.source ? { source: diagnostic.source } : {}),
      ...(diagnostic.code !== undefined ? { code: typeof diagnostic.code === 'object' ? String((diagnostic.code as { value?: unknown }).value ?? '') : diagnostic.code } : {}),
      line: diagnostic.range.start.line + 1,
      character: diagnostic.range.start.character + 1,
      endLine: diagnostic.range.end.line + 1,
      endCharacter: diagnostic.range.end.character + 1
    }));
    return {
      rootId: resolved.root.rootId,
      file: resolved.relativePath,
      // Native servers may still be indexing: an empty list proves nothing.
      indexingPossible: all.length === 0,
      dirty: !!document?.isDirty,
      ...(document ? { version: document.version } : {}),
      total: all.length,
      truncated: diagnostics.length < all.length,
      diagnostics
    };
  }

  /** Formatter preview over the supplied text; no user file is written. */
  public async formatPreview(request: FormatPreviewRequest): Promise<{ formatted: ReturnType<typeof boundedText>; changed: boolean; edits: number }> {
    this.coordinator.assertAcceptingRequests();
    if (typeof request.text !== 'string' || request.text.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'text is required.');
    }
    if (request.text.length > OUTPUT_LIMITS.fileChars) {
      throw new AgentError('OUTPUT_LIMIT', `text is limited to ${OUTPUT_LIMITS.fileChars} characters.`);
    }
    const language = request.language ?? 'xp';
    // Do not create Untitled-N editors or publish transient parse errors to Problems.
    // The shared formatter needs only text, filename and offset-to-position mapping.
    const document = {
      fileName: `mcp-preview.${language}`, getText: () => request.text,
      positionAt: (offset: number) => {
        const lines = request.text.slice(0, offset).split(/\r\n|\r|\n/);
        return new vscode.Position(lines.length - 1, lines[lines.length - 1].length);
      }
    } as vscode.TextDocument;
    const provider = new XpDocumentFormattingProvider(this.config);
    const edits = await provider.provideDocumentFormattingEdits(document);
    if (!edits || edits.length === 0) {
      return { formatted: boundedText(request.text, OUTPUT_LIMITS.fileChars), changed: false, edits: 0 };
    }
    const formatted = document.getText().slice(0);
    // The provider returns a single full-range replacement in practice.
    const last = edits[edits.length - 1];
    const replaced = typeof last.newText === 'string' ? last.newText : '';
    void formatted;
    return { formatted: boundedText(replaced, OUTPUT_LIMITS.fileChars), changed: true, edits: edits.length };
  }
}

function severityOf(severity: vscode.DiagnosticSeverity | undefined): LanguageDiagnosticDto['severity'] {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'information';
    case vscode.DiagnosticSeverity.Hint:
      return 'hint';
    default:
      return 'information';
  }
}
