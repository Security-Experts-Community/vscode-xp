import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';

import { IValidator } from './IValidator';
import { sourceFor } from './sourceMask';
import { whitelistCalls, quotedValue } from './sourceMask';

export class WhitelistingAndRuleNameValidator extends IValidator {
  constructor(locale?: string) {
    super(['co'], locale);
  }

  protected validateImpl(textDocument: TextDocument, limit: number): Diagnostic[] {
    const source = sourceFor(textDocument);
    const diagnostics: Diagnostic[] = [];

    const rules = [...source.code.matchAll(/(?<![\w.$:])rule\s+([A-Za-z_]\w*)\s*:/g)];
    if (rules.length !== 1) return diagnostics;
    const ruleName = rules[0][1];
    for (const call of whitelistCalls(source)) {
      if (diagnostics.length >= limit) break;
      const argument = call.arguments[0];
      if (!argument) continue;
      const whitelistingRuleName = quotedValue(argument.text);
      if (whitelistingRuleName === undefined) continue;

      if (ruleName === whitelistingRuleName) {
        continue;
      }

      const startPosition = argument.start + 1;
      const endPosition = argument.end - 1;

      const diagnostic: Diagnostic = {
        severity: DiagnosticSeverity.Warning,
        range: {
          start: textDocument.positionAt(startPosition),
          end: textDocument.positionAt(endPosition)
        },
        message: this.message('Первый аргумент CheckWL отличается от имени правила.', 'The first CheckWL argument differs from the rule name.'),
        source: 'xp'
      };

      diagnostics.push(diagnostic);
    }

    return diagnostics;
  }
}
