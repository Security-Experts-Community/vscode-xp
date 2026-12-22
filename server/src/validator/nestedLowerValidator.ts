import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';

import { IValidator } from './IValidator';
import { sourceFor } from './sourceMask';
import { closingOffset, findCalls, quotedValue, ungroup } from './sourceMask';

// Remove regular-expression syntax that does not require uppercase input.
// Unknown flag sets and mixed character classes are left to the native engine.
function caseSensitiveLiterals(pattern: string): string {
  let needed = '';
  let insensitive = false;
  const stack: boolean[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const escape = /^\\(?:[pP]\{[^}]*\}|x\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|k<\w+>|.)/.exec(pattern.slice(i));
      if (!escape) return '';
      i += escape[0].length - 1;
    } else if (ch === '[') {
      const set = /^\[((?:\\.|[^\]\\])*)\]/.exec(pattern.slice(i));
      if (!set) return '';
      if (!insensitive && /^(?:[A-ZА-ЯЁ](?:-[A-ZА-ЯЁ])?)+$/.test(set[1])) needed += set[1];
      i += set[0].length - 1;
    } else if (ch === '(') {
      const rest = pattern.slice(i);
      const flags = /^\(\?([imsu]*)(?:-([imsu]+))?([:)])/.exec(rest);
      if (flags) {
        if (flags[3] === ':') stack.push(insensitive);
        if (flags[1].includes('i')) insensitive = true;
        if (flags[2]?.includes('i')) insensitive = false;
        i += flags[0].length - 1;
      } else {
        const name = /^\(\?P?<\w+>/.exec(rest);
        if (name) i += name[0].length - 1;
        else if (rest.startsWith('(?') && !/^\(\?<?[=!]/.test(rest)) return '';
        stack.push(insensitive);
      }
    } else if (ch === ')') {
      const enclosingFlags = stack.pop();
      if (enclosingFlags === undefined) return '';
      insensitive = enclosingFlags;
    } else if (!insensitive) needed += ch;
  }
  return stack.length ? '' : needed;
}

export class NestedLowerValidator extends IValidator {
  constructor(locale?: string) {
    super(['co'], locale);
  }

  protected validateImpl(textDocument: TextDocument, limit: number): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const source = sourceFor(textDocument);
    const { text } = source;
    for (const call of findCalls(source, /(?<![\w.$:])(?:find_substr|match|regex)\s*\(/g)) {
      if (diagnostics.length >= limit) break;
      const [input, pattern] = call.arguments;
      if (!input || !pattern) continue;
      const span = ungroup(source, input);
      const lower = /^lower\s*\(/.exec(span.text);
      if (!lower || closingOffset(source, span.start + lower[0].length - 1) !== span.end - 1) continue;
      let stringLiteral = quotedValue(pattern.text);
      if (stringLiteral === undefined) continue;
      if (call.name === 'regex') stringLiteral = caseSensitiveLiterals(stringLiteral);

      if (/\p{Lu}/u.test(stringLiteral)) {
        diagnostics.push(this.getDiagnosticsByOffset(
          text.slice(call.start, pattern.end), call.start, textDocument,
          this.message('Шаблон для результата lower содержит заглавные буквы.', 'The pattern for the result of lower contains uppercase letters.'),
          DiagnosticSeverity.Warning
        ));
      }
    }

    return diagnostics;
  }

}
