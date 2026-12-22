import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';

import { IValidator } from './IValidator';
import { sourceFor } from './sourceMask';
import { findBlocks } from './sourceMask';

export class FilterEqualsValidator extends IValidator {
  constructor(locale?: string) {
    super(['co', 'en'], locale);
  }

  protected validateImpl(textDocument: TextDocument, limit: number): Diagnostic[] {

    const diagnostics: Diagnostic[] = [];
    const source = sourceFor(textDocument);
    for (const block of findBlocks(source, /(?<![\w.$:])filter\s*\{/g, true)) {
      const body = source.code.slice(block.bodyStart, block.bodyEnd);
      const assignments = /(?<![=!<>])=(?!=)/g;
      let assignment: RegExpExecArray | null;
      while ((assignment = assignments.exec(body))) {
        if (diagnostics.length >= limit) return diagnostics;
        diagnostics.push(
          this.getDiagnosticsByOffset(
            '=',
            block.bodyStart + assignment.index,
            textDocument,
            this.message('В filter используйте == для сравнения.', 'Use == to compare values in filter.'),
            DiagnosticSeverity.Error
          )
        );
      }
    }

    return diagnostics;
  }
}
