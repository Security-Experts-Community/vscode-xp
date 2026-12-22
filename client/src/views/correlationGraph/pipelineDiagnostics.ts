import * as vscode from 'vscode';
import { subprocessExitCodes } from '../../models/siemj/subprocessExitCodes';
import { extractJsonObjects } from '../../helpers/siemj2EventsParser';

export function hasPipelineSdkErrors(
  output: string,
  diagnostics: { diagnostics: vscode.Diagnostic[] }[]
): boolean {
  let status = output;
  for (const event of extractJsonObjects(output, undefined, true))
    status = status.replace(event, '');
  return (
    subprocessExitCodes(status).some(code => code !== 0) ||
    /\[(?:ERROR|FATAL|ERR|FTL)\]|\b(?:ERROR|FATAL)\s+[\w.]+:|^\s*(?:ERROR|FATAL):/m.test(status) ||
    diagnostics.some((file) =>
      file.diagnostics.some((item) => item.severity === vscode.DiagnosticSeverity.Error)
    )
  );
}
