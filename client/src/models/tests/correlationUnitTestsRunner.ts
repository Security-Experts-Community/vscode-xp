import * as fs from 'fs';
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

export class CorrelationUnitTestsRunner implements UnitTestRunner {
  constructor(
    private config: Configuration,
    private _outputParser: UnitTestOutputParser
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

    // const ecaTestParam = `C:\\Tools\\0.22.774\\any\\any\\win\\ecatest.exe`;
    const sdkDirPath = this.config.getSiemSdkDirectoryPath();
    const taxonomyFilePath = this.config.getTaxonomyFullPath();
    const testFilepath = test.getTestExpectationPath();
    const ruleFiltersDirPath = this.config.getRulesDirFiltersByContentRoot(
      rule.getContentRootPath(this.config)
    );

    const manager = new SiemjManager(this.config, options?.cancellationToken);
    const output = await manager.withTablesSchema(rule, async (workingDirPath) => {
      const fptDefaults = path.join(workingDirPath, this.config.getCorrelationDefaultsFileName());
      const schemaFilePath = path.join(workingDirPath, this.config.getSchemaFileName());
      const tmpDirPath = path.join(workingDirPath, 'temp');
      await fs.promises.mkdir(tmpDirPath, { recursive: true });
      return withSdkAssertionScenario(testFilepath, workingDirPath, (sdkTestFilepath) => this.config
        .getToolRunner()
        .runTool(
          this.config.getEcatestFullPath(),
          [
            '--sdk',
            sdkDirPath,
            '--taxonomy',
            taxonomyFilePath,
            '--temp',
            tmpDirPath,
            '-s',
            ruleFilePath,
            '-c',
            sdkTestFilepath,
            '--schema',
            schemaFilePath,
            '--fpta-defaults',
            fptDefaults,
            '--rules-filters',
            ruleFiltersDirPath
          ],
          {
            encoding: 'utf-8',
            outputChannel: this.config.getOutputChannel(),
            cwd: workingDirPath,
            cancellationToken: options?.cancellationToken,
            timeoutMs: UNIT_TEST_TIMEOUT_MS,
            env: { PTSIEM_SDK_ROOT: sdkDirPath }
          }
        ));
    });

    return applyCorrelationTestResult(test, output, this._outputParser, this.config);
  }
}
