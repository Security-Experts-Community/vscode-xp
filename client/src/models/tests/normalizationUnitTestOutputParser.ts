import * as vscode from 'vscode';
import { UnitTestOutputParser } from './unitTestOutputParser';
import { XpException } from '../xpException';
import { VsCodeApiHelper } from '../../helpers/vsCodeApiHelper';
import { setUnitDiagnosticFile } from './unitTestDiagnostics';

export class NormalizationUnitTestOutputParser implements UnitTestOutputParser {
  parseFailedOutput(output: string, expectation: string): string {
    throw new XpException('Method not implemented.');
  }
  parseSuccessOutput(output: string): string {
    throw new XpException('Method not implemented.');
  }

  /**
   * Разбирает ошибки из вывода модульных тестов нормализаций.
   * @param testOutput вывод модульных тестов нормализаций.
   * @returns список локаций ошибок.
   */
  public parse(testOutput: string): vscode.Diagnostic[] {
    const diagnostics: vscode.Diagnostic[] = [];
    const located = /^[\t ]*([^"\r\n]+?\.(?:co|en|agr|xp|flt)):(\d+):(\d+):[\t ]*([^\r\n]+)/gim;
    let match: RegExpExecArray | null;
    while ((match = located.exec(testOutput))) {
      const line = Math.max(parseInt(match[2]) - 1, 0);
      const column = Math.max(parseInt(match[3]) - 1, 0);
      const warning = match[4].startsWith('warning: ');
      const message = warning ? match[4].substring('warning: '.length) : match[4];
      const diagnostic = VsCodeApiHelper.createDiagnostic(line, column, line, column, message);
      diagnostic.severity = warning
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Error;
      setUnitDiagnosticFile(diagnostic, match[1].trim());
      diagnostics.push(diagnostic);
    }
    if (diagnostics.length > 0) return diagnostics;

    const errors = /^[\t ]*(?:\[ERROR\][\t ]+|\[[^\r\n]+\][\t ]+(?:\d+[\t ]+)?(?:ERROR|FATAL)\b[\t :]*)([^\r\n]+)/gm;
    while((match=errors.exec(testOutput)))
      diagnostics.push(VsCodeApiHelper.createDiagnostic(0, 0, 0, 0, match[1].trim()));
    return diagnostics;
  }
}
