import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';

import { IValidator } from './IValidator';
import { groupedSpan, nextNonspace, previousNonspace, sourceFor, stringLiterals } from './sourceMask';

// Scalar Number fields in KBT 28.0.658. The native SDK validates actual types.
const numbers = /(?<![\w.$:])\$?(?:dst\.port|src\.port|assigned_dst_port|assigned_src_port|count|dst\.geo\.asn|src\.geo\.asn|duration|external_dst\.geo\.asn|external_src\.geo\.asn|logon_type|numfield[1-5]|bad\.clustering\.cluster_size|bad\.risk_score(?:_raw)?|bad\.triggered_rule_score_raw|count\.bytes(?:_in|_out)?|count\.packets(?:_in|_out)?|count\.subevents|incident\.aggregation\.timeout|object\.num_value)(?![\w.])/g;

export class TypeToStringConversionValidator extends IValidator {
  constructor(locale?: string) {
    super(['co', 'en'], locale);
  }

  protected validateImpl(document: TextDocument, limit: number): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const source = sourceFor(document);
    const { code, visible } = source;
    const starts = new Map<number, number>();
    const ends = new Map<number, number>();
    for (const literal of stringLiterals(source)) {
      const { start, end } = groupedSpan(source, literal.start, literal.end);
      starts.set(start, end);
      ends.set(end, start);
    }
    const report = (start: number, end: number) => diagnostics.push(this.getDiagnosticsByOffset(
      visible.slice(start, end), start, document,
      this.message('Преобразуйте число через string перед конкатенацией.', 'Use string to convert the number before concatenating.'),
      DiagnosticSeverity.Warning
    ));
    for (const match of code.matchAll(numbers)) {
      if (diagnostics.length >= limit) break;
      const field = groupedSpan(source, match.index, match.index + match[0].length);
      const left = previousNonspace(visible, field.start);
      const right = nextNonspace(visible, field.end);
      const before = code[left] === '+' ? ends.get(previousNonspace(visible, left) + 1) : undefined;
      const after = code[right] === '+' ? starts.get(nextNonspace(visible, right + 1)) : undefined;
      if (before !== undefined) report(before, field.end);
      if (after !== undefined && diagnostics.length < limit) report(field.start, after);
    }
    return diagnostics;
  }
}
