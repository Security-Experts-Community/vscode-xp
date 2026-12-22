import * as vscode from 'vscode';

import { TestHelper } from '../../helpers/testHelper';
import { Configuration } from '../configuration';
import { XpException } from '../xpException';
import { BaseUnitTest } from './baseUnitTest';
import { parseSdkTestResult, SdkTestExecution } from './sdkTestResult';
import { TestStatus } from './testStatus';
import { UnitTestOutputParser } from './unitTestOutputParser';
import { publishUnitTestDiagnostics } from './unitTestDiagnostics';

/** Common outcome handling for ecatest and evt-tests; neither backend owns the UI status. */
export async function applyCorrelationTestResult(
  test: BaseUnitTest,
  execution: SdkTestExecution,
  outputParser: UnitTestOutputParser,
  config: Configuration
): Promise<BaseUnitTest> {
  test.setActualEvent('');
  test.setOutput(execution.output || '');
  const expectation = test.getTestExpectation();
  const allowEmpty = TestHelper.isNegativeTest(expectation);
  const result = parseSdkTestResult(execution, 'correlation', allowEmpty);
  const ruleFilePath = test.getRuleFullPath();
  const diagnostics = outputParser.parse(execution.output || '');
  await publishUnitTestDiagnostics(config.getDiagnosticCollection(), ruleFilePath, diagnostics);

  if (result.kind === 'cancelled') {
    test.setStatus(TestStatus.Unknown);
    return test;
  }
  test.setStatus(TestStatus.Failed);
  if (result.kind === 'backend-error' || result.kind === 'parse-error') {
    throw new XpException(
      `${result.message}. [Смотри Output](command:xp.commonCommands.showOutputChannel)`
    );
  }

  const actual = result.events.map((event) => TestHelper.cleanModularTestResult(event, /\.en$/i.test(ruleFilePath), true)).join('\n');
  if (actual) {
    // Preserve each actual event; expected-update separately rejects ambiguous multi-events.
    test.setActualEvent(actual);
    if (result.kind === 'success') {
      test.setOutput(actual);
    }
  }
  if (
    result.kind === 'success' &&
    !diagnostics.some((d) => d.severity === vscode.DiagnosticSeverity.Error)
  ) {
    test.setStatus(TestStatus.Success);
  }
  return test;
}
