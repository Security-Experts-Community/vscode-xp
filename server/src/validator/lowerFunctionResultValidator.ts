import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';

import { IValidator } from './IValidator';
import { findCalls, groupedSpan, nextNonspace, previousNonspace, sourceFor, stringLiterals } from './sourceMask';

export class LowerFunctionResultValidator extends IValidator {
  constructor(locale?: string) {
    super(['co'], locale);
  }

  protected validateImpl(document: TextDocument, limit: number): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];

    const source = sourceFor(document);
    const { visible } = source;
    const starts = new Map<number, { start: number; end: number; uppercase: boolean }>();
    const ends = new Map<number, { start: number; end: number; uppercase: boolean }>();
    for (const literal of stringLiterals(source)) {
      const span = { ...groupedSpan(source, literal.start, literal.end), uppercase: /\p{Lu}/u.test(literal.text) };
      starts.set(span.start, span);
      ends.set(span.end, span);
    }
    const compare = (start: number, end: number) => diagnostics.push(this.getDiagnosticsByOffset(
      visible.slice(start, end), start, document,
      this.message('В сравнении с lower есть заглавные буквы.', 'The comparison with lower contains uppercase letters.'),
      DiagnosticSeverity.Warning
    ));
    const equality = (pos: number) => ['==', '!='].includes(visible.slice(pos, pos + 2));
    for (const inner of findCalls(source, /(?<![\w.$:])lower\s*\(/g)) {
      if (diagnostics.length >= limit) break;
      const call = groupedSpan(source, inner.start, inner.end);
      const right = nextNonspace(visible, call.end);
      const left = previousNonspace(visible, call.start);
      if (equality(right) && visible[left] !== '+') {
        let start = nextNonspace(visible, right + 2);
        let uppercase = false;
        for (let literal = starts.get(start); literal; literal = starts.get(start)) {
          uppercase ||= literal.uppercase;
          const plus = nextNonspace(visible, literal.end);
          if (visible[plus] !== '+') {
            if (uppercase) compare(call.start, literal.end);
            break;
          }
          start = nextNonspace(visible, plus + 1);
        }
      } else if (equality(left - 1) && visible[right] !== '+') {
        let end = previousNonspace(visible, left - 1) + 1;
        let uppercase = false;
        for (let literal = ends.get(end); literal; literal = ends.get(end)) {
          uppercase ||= literal.uppercase;
          const plus = previousNonspace(visible, literal.start);
          if (visible[plus] !== '+') {
            if (uppercase) compare(literal.start, call.end);
            break;
          }
          end = previousNonspace(visible, plus) + 1;
        }
      }
    }
    return diagnostics;
  }
}
