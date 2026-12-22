import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';

import { IValidator } from './IValidator';
import { sourceFor } from './sourceMask';
import { actionBlocks, conditionToken, quotedValue, readExpression } from './sourceMask';

export class ImportanceAndSeverityValidator extends IValidator {
  constructor(locale?: string) {
    super(['co'], locale);
  }

  protected validateImpl(textDocument: TextDocument): Diagnostic[] {
    const source = sourceFor(textDocument);
    const { text, code } = source;
    const importanceAssignments = [...code.matchAll(/\$importance\s*=(?!=)/g)];
    const severityAssignments = [...code.matchAll(/\$incident\.severity\s*=(?!=)/g)];
    // A textual comparison cannot establish branch-dependent runtime values.
    if (importanceAssignments.length !== 1 || severityAssignments.length !== 1) return [];
    const importanceAssignment = importanceAssignments[0];
    const severityAssignment = severityAssignments[0];
    // Compare constants only when the two assignments belong to the same conditional path.
    const pathAt = (offset: number) => {
      const stack: number[] = [];
      for (const token of code.slice(0, offset).matchAll(conditionToken)) {
        if (token[0] === 'endif') stack.pop();
        else if (token[0] === 'if') stack.push(token.index);
        else if (stack.length) stack[stack.length - 1] = token.index;
      }
      return stack.join('/');
    };
    if (pathAt(importanceAssignment.index) !== pathAt(severityAssignment.index)) return [];
    const owners = [importanceAssignment, severityAssignment].map(assignment =>
      actionBlocks(source).find(block => block.bodyStart <= assignment.index && assignment.index < block.bodyEnd)?.name);
    if (owners.every(owner => owner?.startsWith('on ')) && owners[0] !== owners[1]) return [];
    const importance = readExpression(
      source, importanceAssignment.index + importanceAssignment[0].length
    );
    const severity = readExpression(source, severityAssignment.index + severityAssignment[0].length);
    const importanceValue = quotedValue(importance.text);
    const severityValue = quotedValue(severity.text);
    if (importanceValue === undefined || severityValue === undefined) return [];

    if (importanceValue === severityValue) {
      return [];
    }

    const diagnostic = this.getDiagnosticsByOffset(
      text.slice(severityAssignment.index, severity.end),
      severityAssignment.index,
      textDocument,
      this.message('Значения $importance и $incident.severity различаются.', '$importance and $incident.severity have different values.'),
      DiagnosticSeverity.Warning
    );

    return [diagnostic];
  }
}
