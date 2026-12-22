import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';

import { IValidator } from './IValidator';
import { actionBlocks, sourceFor } from './sourceMask';

export class CorrectnessAssignmentOnBlocks extends IValidator {
  constructor(locale?: string) {
    super(['co'], locale);
  }

  protected validateImpl(textDocument: TextDocument, limit: number): Diagnostic[] {

    const diagnostics: Diagnostic[] = [];
    const source = sourceFor(textDocument);
    for (const block of actionBlocks(source)) {
      if (block.name === 'init') continue;
      const body = source.code.slice(block.bodyStart, block.bodyEnd);
      const assignments = /(?<![\w.$])([A-Za-z_][\w.]*)\s*=(?!=)/g;
      let assignment: RegExpExecArray | null;
      while ((assignment = assignments.exec(body))) {
        if (diagnostics.length >= limit) return diagnostics;
        const field = assignment[1];
        const offset = block.bodyStart + assignment.index + assignment[0].indexOf(field);
        diagnostics.push(
          this.getDiagnosticsByOffset(
            field,
            offset,
            textDocument,
            this.message(`Используйте $${field} для выходного поля.`, `Use $${field} for the output field.`),
            DiagnosticSeverity.Error
          )
        );
      }
    }

    return diagnostics;
  }
}
