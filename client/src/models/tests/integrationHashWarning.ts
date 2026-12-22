import { DiagnosticSeverity } from 'vscode';
import type { Configuration } from '../configuration';
import type { RuleBaseItem } from '../content/ruleBaseItem';
import type { SiemjExecutionResult } from '../siemj/siemJOutputParser';
import { subprocessExitCodes } from '../siemj/subprocessExitCodes';
import { parseSiemj2Events } from '../../helpers/siemj2EventsParser';
import { isAggregateWarning } from './aggregateHash';
import { readIntegrationOutput } from './integrationOutputIdentity';
import { analyzableSdkEvents } from './sdkTestResult';
import { summarizeTestResult } from './testResultPresentation';
import { TestStatus } from './testStatus';

/** The tree must not report a green rule or hide a real failure alongside a warning. */
export async function onlyHashWarnings(
  config: Configuration, rule: RuleBaseItem, run: Partial<SiemjExecutionResult> | undefined
): Promise<boolean> {
  if (!run || run.testsStatus !== false || run.buildSucceeded === false) return false;
  const { failedTestNumbers, fileDiagnostics } = run;
  // An incomplete runner result cannot establish an assertion-only failure.
  if (!Array.isArray(failedTestNumbers) || !failedTestNumbers.length || !Array.isArray(fileDiagnostics) ||
      fileDiagnostics.some(file => !Array.isArray(file?.diagnostics) || file.diagnostics.some(d =>
        typeof d?.severity !== 'number' || d.severity === DiagnosticSeverity.Error))) return false;
  const exits = subprocessExitCodes(run.rawOutput);
  if (exits.some(code => code !== 0 && code !== 1)) return false;
  // The parser attaches this generic message to any nonzero subprocess exit.
  // The runner already separated complete assertion failures (exit 1) from SDK errors.
  if (run.statusMessage && (run.statusMessage !== config.getMessage('Error.CommonBuilding') || !exits.includes(1))) return false;
  const revision = config.getContentRevision();
  if (run.verifiedContentRevision !== undefined && run.verifiedContentRevision !== revision) return false;
  const cohort = rule.getIntegrationTests().map(test => ({ test, status: test.getStatus(), files: test.getResultFiles() }));
  const failed = cohort.filter(item => item.status !== TestStatus.Success);
  const failedNumbers = new Set(failedTestNumbers);
  if (failed.length !== failedNumbers.size || failed.length !== failedTestNumbers.length ||
      cohort.some(item => !item.test.hasCurrentActualResult(revision))) return false;
  try {
    for (const { test, status, files } of failed) {
      const expected = test.getTestCode();
      const output = test.getOutput();
      if (status !== TestStatus.Failed || !failedNumbers.has(test.getNumber()) || !files?.actualEventsFilePath) return false;
      const text = await readIntegrationOutput(files, files.actualEventsFilePath, config);
      const events = analyzableSdkEvents(parseSiemj2Events(text));
      if (events.error || !isAggregateWarning(summarizeTestResult({
        ...events, kind: 'integration', status: 'failed', rulePath: rule.getFilePath(),
        testPath: test.getTestCodeFilePath(), expected, output, inputHash: ''
      }))) return false;
    }
  } catch {
    return false;
  }
  const current = new Set(rule.getIntegrationTests());
  return revision === config.getContentRevision() && current.size === cohort.length &&
    cohort.every(({ test, status, files }) => current.has(test) && status === test.getStatus() &&
      files === test.getResultFiles() && test.hasCurrentActualResult(revision));
}
