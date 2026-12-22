import * as vscode from 'vscode';
import { UnitTestOutputParser } from './unitTestOutputParser';
import { TestHelper } from '../../helpers/testHelper';
import { VsCodeApiHelper } from '../../helpers/vsCodeApiHelper';
import { setUnitDiagnosticFile } from './unitTestDiagnostics';

export class CorrelationUnitTestOutputParser implements UnitTestOutputParser {
  /**
   * Legacy display API. Keep the complete SDK report, including every assertion,
   * actual event and diagnostic. Structured actuals are parsed by sdkTestResult.
   */
  public parseFailedOutput(output: string, expectation: string): string {
    return output;
  }

  public parseSuccessOutput(output: string): string {
    let m: RegExpExecArray;
    let correlations = [];
    const re = /^\{.*?\}$/gm;
    while ((m = re.exec(output))) {
      correlations = correlations.concat(m[0]);
    }
    // const pattern = /(\{.*\})(?:\s*(\{.*\}))*/m.exec(output).filter((s) => !!s);
    if (correlations && correlations.length > 0) {
      // const results = correlations.slice(1);
      const result = correlations
        .map((json) => {
          const correlation = JSON.parse(json);
          delete correlation._objects;
          delete correlation._subjects;
          return TestHelper.formatTestCodeAndEvents(JSON.stringify(correlation));
        })
        .join('\n');
      return result;
    }

    // очищаем сообщение от неинтересных строк в начале
    const success_output = /.*(SUCCESS!.*)/gms.exec(output);
    if (success_output && success_output.length > 1) {
      return success_output[1];
    }
    return output;
  }

  /**
   * Разбирает ошибки из вывода модульных тестов.
   * @param testOutput вывод модульных тестов.
   * @returns список локаций ошибок.
   */
  public parse(testOutput: string): vscode.Diagnostic[] {
    const diagnostics: vscode.Diagnostic[] = [];

    // [ERROR] Compilation failed:
    // c:\Work\-=SIEM=-\Content\knowledgebase\packages\esc\correlation_rules\active_directory\Active_Directory_Snapshot\rule.co:27:29: syntax error, unexpected '='
    const pattern = /^[\t ]*([^"\r\n]+?\.(?:co|en|agr|xp|flt)):(\d+):(\d+):([^\r\n]+)/gim;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(testOutput))) {
      const ruleLineNumber = parseInt(m[2]) - 1;
      const ruleCharNumber = parseInt(m[3]);
      const errorDescription = (m[4] as string).trim();

      // Выделяем строку с начала, так как в выводе координаты только одного символа.
      const diagnostic = VsCodeApiHelper.createDiagnostic(
        ruleLineNumber,
        0,
        ruleLineNumber,
        ruleCharNumber,
        errorDescription
      );
      if (errorDescription.startsWith('warning: ')) {
        diagnostic.severity = vscode.DiagnosticSeverity.Warning;
        diagnostic.message = errorDescription.substring('warning: '.length);
      } else {
        diagnostic.severity = vscode.DiagnosticSeverity.Error;
      }
      setUnitDiagnosticFile(diagnostic, m[1].trim());
      diagnostics.push(diagnostic);
    }
    return diagnostics;
  }
}
