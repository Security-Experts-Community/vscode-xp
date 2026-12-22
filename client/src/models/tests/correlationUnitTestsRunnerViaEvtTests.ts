import * as path from 'path';

import { DialogHelper } from '../../helpers/dialogHelper';
import { Configuration } from '../configuration';
import { TestStatus } from './testStatus';
import { BaseUnitTest } from './baseUnitTest';
import { UnitTestOptions, UnitTestRunner, UNIT_TEST_TIMEOUT_MS } from './unitTestsRunner';
import { UnitTestOutputParser } from './unitTestOutputParser';
import { SiemjManager } from '../siemj/siemjManager';
import { applyCorrelationTestResult } from './applyCorrelationTestResult';
import { withSdkAssertionScenario } from './sdkAssertionScenario';

export class CorrelationUnitTestsRunnerViaEvtTests implements UnitTestRunner {
  constructor(
    private config: Configuration,
    private _outputParser: UnitTestOutputParser,
    private readonly mode: 'correlate' | 'enrich' = 'correlate'
  ) {}

  public async run(test: BaseUnitTest, options?: UnitTestOptions): Promise<BaseUnitTest> {
    test.setStatus(TestStatus.Unknown);
    test.setActualEvent('');
    if (!this.config.isKbOpened()) {
      DialogHelper.showError('Не выбрана база знаний');
      return;
    }

    const rule = test.getRule();
    const ruleFilePath = test.getRuleFullPath();
    const taxonomyFilePath = this.config.getTaxonomyFullPath();
    const testFilepath = test.getTestExpectationPath();
    const ruleFiltersDirPath = this.config.getRulesDirFiltersByContentRoot(
      rule.getContentRootPath(this.config)
    );

    const manager = new SiemjManager(this.config, options?.cancellationToken);
    const output = await manager.withTablesSchema(rule, async (workingDirPath) => {
      const fptDefaults = path.join(workingDirPath, this.config.getCorrelationDefaultsFileName());
      const schemaFilePath = path.join(workingDirPath, this.config.getSchemaFileName());
      return withSdkAssertionScenario(testFilepath, workingDirPath, (sdkTestFilepath) => this.config
        .getToolRunner()
        .runTool(
          this.config.getEvtTestsFullPath(),
          [
            'run',
            this.mode,
            ruleFilePath,
            '-c',
            sdkTestFilepath,
            '-t',
            taxonomyFilePath,
            '--schema',
            schemaFilePath,
            '-f',
            fptDefaults,
            '-r',
            ruleFiltersDirPath
          ],
          {
            encoding: 'utf-8',
            outputChannel: this.config.getOutputChannel(),
            cwd: workingDirPath,
            cancellationToken: options?.cancellationToken,
            timeoutMs: UNIT_TEST_TIMEOUT_MS
          }
        ));
    });

    return applyCorrelationTestResult(test, output, this._outputParser, this.config);
  }
}
