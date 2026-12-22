import type { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';

export abstract class IValidator {
  private readonly russian: boolean;

  constructor(private readonly languageIds: string[], locale?: string) {
    this.russian = /^ru(?:-|_|$)/i.test(locale ?? '');
  }

  validate(document: TextDocument, limit: number): Diagnostic[] {
    if (limit <= 0 || !this.languageIds.includes(document.languageId)) return [];
    return this.validateImpl(document, limit);
  }

  protected abstract validateImpl(document: TextDocument, limit: number): Diagnostic[];

  protected message(russian: string, english: string): string {
    return this.russian ? russian : english;
  }

  protected getDiagnosticsByOffset(
    text: string, offset: number, document: TextDocument, message: string, severity: DiagnosticSeverity
  ): Diagnostic {
    const start = offset + text.length - text.trimStart().length;
    const end = start + text.trim().length;
    return { severity, range: { start: document.positionAt(start), end: document.positionAt(end) }, message, source: 'xp' };
  }
}
