import { TestHelper } from '../../../helpers/testHelper';
import type { IntegrationTestParams } from '../../../models/command/command';

export function integrationResultFilePath(params: IntegrationTestParams, ruleName: string): string | undefined {
  const resultFiles = params.test.getResultFiles();
  return resultFiles?.actualEventsFilePath || resultFiles?.detailedReportFilePath ||
    TestHelper.getEnrichedCorrEventFilePath(params.config, params.tmpDirPath, ruleName, params.testNumber);
}
