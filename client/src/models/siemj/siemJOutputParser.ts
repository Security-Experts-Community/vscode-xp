import { subprocessExitCodes } from './subprocessExitCodes';
import * as vscode from 'vscode';
import * as fs from 'fs';

import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { TestHelper } from '../../helpers/testHelper';
import { Log } from '../../extension';
import { Configuration } from '../configuration';
import { VsCodeApiHelper } from '../../helpers/vsCodeApiHelper';

import { XpException } from '../../models/xpException';
import { SIEMJVersion } from './siemjManager';

export class FileDiagnostics {
  public uri: vscode.Uri;
  public diagnostics: vscode.Diagnostic[] = [];
}

export class SiemjExecutionResult {
  public testsStatus: boolean;
  /** Set by graph preparation; build-only SDK output has no test-success marker. */
  public buildSucceeded?: boolean;
  /** Workspace revision at which the single-rule runner verified and applied its result. */
  public verifiedContentRevision?: number;
  public statusMessage: string;

  public fileDiagnostics: FileDiagnostics[] = [];
  public failedTestNumbers: number[] = [];
  public tmpDirectoryPath: string;
  public testCount?: number;
  public rawOutput: string;
  /** Case-local SDK blocks avoid serializing the entire owner's log for every test. */
  public caseOutputs = new Map<string, string>();
}

interface ISiemJOutputPatterns {
  buildRulesError: RegExp;
  buildLocalizationError: RegExp;
  testRulesFound: RegExp;
  testRulesFail: RegExp;
  testsSucceeded: RegExp;
}

/** Some SDK compilers label this warning [Err] without a warning: prefix.
 * Only the same uninterrupted compiler section may corroborate its severity.
 * Unknown diagnostics still fail closed, regardless of the reported totals.
 */
function successfulWarningSections(output: string): { start: number; end: number }[] {
  const sections: { start: number; end: number }[] = [];
  let section: { start: number; end: number; success: number; failed: boolean; warnings: number[]; errors: number[] };
  const finish = () => {
    if (section?.success === 1 && !section.failed && section.warnings.length === 1 &&
        Number.isSafeInteger(section.warnings[0]) && section.warnings[0] > 0 &&
        section.errors.length === 1 && section.errors[0] === 0)
      sections.push({ start: section.start, end: section.end });
    section = undefined;
  };
  for (const line of output.matchAll(/[^\n]+(?:\n|$)/g)) {
    const text = line[0].trim();
    if (!text) continue;
    if (!/^BUILD_RULES(?: \[Err\])? :: /.test(text)) { finish(); continue; }
    section ??= { start: line.index, end: 0, success: 0, failed: false, warnings: [], errors: [] };
    section.end = line.index + line[0].length;
    if (/^BUILD_RULES :: Build success\s*$/i.test(text)) section.success++;
    if (/^BUILD_RULES :: Build fail/i.test(text)) section.failed = true;
    const total = /^BUILD_RULES :: Total (warnings|errors):\s*(\d+)\s*$/i.exec(text);
    if (total) section[total[1].toLowerCase() as 'warnings' | 'errors'].push(Number(total[2]));
  }
  finish();
  return sections;
}

export class SiemJOutputParser {
  private FirstSiemjPatterns: ISiemJOutputPatterns = {
    buildRulesError: /BUILD_RULES \[Err\] :: (.+?):(\d+):(\d+):([^\r\n]+)/gm,

    // BUILD_EVENT_LOCALIZATION :: [ERROR] Each EventDescriptions entry must be a dict of 2 non-empty elements: C:\\knowledgebase\\packages\\package\\normalization_formulas\\Login_success\\i18n\\i18n_en.yaml
    buildLocalizationError: /BUILD_EVENT_LOCALIZATION :: \[ERROR\] (.*?): (.*?)$/gm,

    // TEST_RULES [Err] :: Collected 5 tests.
    // TEST_RULES :: Collected 6 tests.
    testRulesFound: /^(?:TEST_RULES(?: \[Err\])? :: )?Collected (\d+) tests\.[ \t]*$/m,

    // TEST_RULES :: Test Started: tests\\raw_events_1.json
    // TEST_RULES :: Expected results are not obtained.
    testRulesFail:
      /^TEST_RULES :: Test Started: tests[\\/]raw_events_(\d+)\.json[^\S\r\n]*\r?\nTEST_RULES :: Expected results are not obtained\.[^\S\r\n]*$/gm,

    testsSucceeded: /^(?:TEST_RULES(?: \[Err\])? :: )?All tests OK[ \t]*$/m
  };

  private SecondSiemjPatterns: ISiemJOutputPatterns = {
    buildRulesError: /BUILD_RULES \[Err\] :: (.+?):(\d+):(\d+):([^\r\n]+)/gm,

    // BUILD_EVENT_LOCALIZATION :: [ERROR] Each EventDescriptions entry must be a dict of 2 non-empty elements: C:\\knowledgebase\\packages\\package\\normalization_formulas\\Login_success\\i18n\\i18n_en.yaml
    buildLocalizationError: /BUILD_EVENT_LOCALIZATION :: \[ERROR\] (.*?): (.*?)$/gm,

    testRulesFound: /^(?:TEST_PIPELINE(?: \[Err\])? :: )?(?:\[[^\]\r\n]+\][ \t]+)?(\d+) tests found\.?[ \t]*$/m,

    testRulesFail:
      /Test start: tests.test_conds_(\d+).tc\s+TEST_PIPELINE :: The expected results for the events were not obtained./gm,
    testsSucceeded: /^(?:TEST_PIPELINE(?: \[Err\])? :: )?(?:\[[^\]\r\n]+\][ \t]+)?All tests passed successfully[.!]?[ \t]*$/m
  };

  private siemjPatterns: ISiemJOutputPatterns;

  constructor(
    private config: Configuration,
    siemjVersion: SIEMJVersion
  ) {
    switch (siemjVersion) {
      case SIEMJVersion.First:
        this.siemjPatterns = this.FirstSiemjPatterns;
        break;
      case SIEMJVersion.Second:
        this.siemjPatterns = this.SecondSiemjPatterns;
        break;
      default:
        throw new XpException('Unknown SIEMJ version.');
    }
  }
  /**
   * Разбирает ошибки из вывода SIEMJ.
   * @param siemjOutput вывод SIEMJ.
   * @returns список локаций ошибок.
   */
  public async parse(siemjOutput: string): Promise<SiemjExecutionResult> {
    const result = new SiemjExecutionResult();
    this.processSectionsExitCode(siemjOutput, result);
    this.processBuildRules(siemjOutput, result);
    this.processBuildLocalization(siemjOutput, result);
    this.processTestRules(siemjOutput, result);

    // Корректировка диагностиков (выделение конкретных токенов) по анализу файлов с ошибками
    result.fileDiagnostics = await this.correctDiagnosticBeginCharRanges(result.fileDiagnostics);
    result.rawOutput = siemjOutput;
    return result;
  }

  /**
   * Проверяет возвращаемое значение от всех утилит SDK и Build Tools
   * @param siemjOutput
   * @param result
   */
  private processSectionsExitCode(siemjOutput: string, result: SiemjExecutionResult) {
    for (const exitCode of subprocessExitCodes(siemjOutput)) {
      if (exitCode !== 0) {
        result.testsStatus = false;
        result.statusMessage = this.config.getMessage('Error.CommonBuilding');
        Log.error('The utility returned an error code ' + String(exitCode));
        return;
      }
    }

    result.testsStatus = true;
  }

  private processBuildRules(siemjOutput: string, result: SiemjExecutionResult) {
    const pattern = this.siemjPatterns.buildRulesError;
    const warningSections = successfulWarningSections(siemjOutput);
    let sectionIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(siemjOutput))) {
      if (m.length != 5) {
        continue;
      }

      if (!m?.[1] || !m?.[2] || !m?.[3] || !m?.[4]) {
        continue;
      }

      const ruleFilePath = (m[1] as string).trim();
      const fileLineNumber = parseInt(m[2]) - 1;
      const fileCharNumber = parseInt(m[3]);
      const errorDescription = (m[4] as string).trim();

      // Выделяем строку с начала, так как в выводе координаты только одного символа.
      const diagnostic = VsCodeApiHelper.createDiagnostic(
        fileLineNumber,
        0,
        fileLineNumber,
        fileCharNumber,
        errorDescription
      );

      while (sectionIndex < warningSections.length && warningSections[sectionIndex].end <= m.index) sectionIndex++;
      const section = warningSections[sectionIndex];
      const corroboratedWarning = section && section.start <= m.index && m.index < section.end &&
        /^building graph for rule '[^'\r\n]+' results in nondeterministic transition on '[^'\r\n]+'\.?$/i.test(errorDescription);
      if (/^warning:\s*/i.test(errorDescription) || corroboratedWarning) {
        diagnostic.severity = vscode.DiagnosticSeverity.Warning;
        diagnostic.message = diagnostic.message.replace(/^warning:\s*/i, '');
      } else {
        diagnostic.severity = vscode.DiagnosticSeverity.Error;
      }

      this.addFileDiagnostics(result, ruleFilePath, diagnostic);
    }
  }

  private processBuildLocalization(siemjOutput: string, result: SiemjExecutionResult) {
    const pattern = this.siemjPatterns.buildLocalizationError;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(siemjOutput))) {
      if (m.length != 3) {
        continue;
      }

      if (!m?.[1] || !m?.[2]) {
        continue;
      }

      const errorDescription = (m[1] as string).trim();
      const filePath = (m[2] as string).trim();

      // В ошибке нет информации, где именно ошибка, указываем на начало файла.
      const diagnostic = VsCodeApiHelper.createDiagnostic(0, 0, 0, 0, errorDescription);
      diagnostic.severity = vscode.DiagnosticSeverity.Error;

      this.addFileDiagnostics(result, filePath, diagnostic);
    }
  }

  private addFileDiagnostics(
    result: SiemjExecutionResult,
    filePath: string,
    diagnostic: vscode.Diagnostic
  ): void {
    diagnostic.source = 'xp';
    const fileUri = vscode.Uri.file(filePath);
    const ruleFileDiags = result.fileDiagnostics.find(
      (rfd) => rfd.uri.toString() === fileUri.toString()
    );

    if (ruleFileDiags) {
      // Файл был, добавляем в конец.
      ruleFileDiags.diagnostics.push(diagnostic);
      return;
    }

    // Такого файла еще не было, создаем и добавляем.
    const newRuleFileDiag = new FileDiagnostics();
    newRuleFileDiag.uri = fileUri;
    newRuleFileDiag.diagnostics.push(diagnostic);
    result.fileDiagnostics.push(newRuleFileDiag);
  }

  private processTestRules(siemjOutput: string, result: SiemjExecutionResult) {
    const found = this.siemjPatterns.testRulesFound.exec(siemjOutput);
    const success = result.testsStatus && !!found && this.siemjPatterns.testsSucceeded.test(siemjOutput);
    result.testsStatus = false;
    if (!found) return;
    result.testCount = Number(found[1]);

    const failedTestRegExp = this.siemjPatterns.testRulesFail;

    let t: RegExpExecArray | null;
    while ((t = failedTestRegExp.exec(siemjOutput))) {
      if (t.length != 2) {
        continue;
      }

      const failedTestNumber = parseInt(t[1]);
      result.failedTestNumbers.push(failedTestNumber);
    }
    result.testsStatus = success && result.failedTestNumbers.length === 0;
  }

  /**
   * Меняет начальное смещение ошибки на первый не пробельный символ, так как исходная ошибка возвращается в виде одного символа.
   * @param fileDiagnostics список диагностик для файлов.
   * @returns скорректированные диагностики.
   */
  private async correctDiagnosticBeginCharRanges(
    fileDiagnostics: FileDiagnostics[]
  ): Promise<FileDiagnostics[]> {
    for (const rfd of fileDiagnostics) {
      const ruleFilePath = rfd.uri.fsPath;
      if (!fs.existsSync(ruleFilePath)) {
        Log.warn(`The path to the file ${ruleFilePath} from the error does not exist`);
        continue;
      }

      const ruleContent = await FileSystemHelper.readContentFile(ruleFilePath);
      if (ruleContent) {
        rfd.diagnostics = TestHelper.correctWhitespaceCharacterFromErrorLines(
          ruleContent,
          rfd.diagnostics
        );
      }
    }

    return fileDiagnostics;
  }

  // private readonly TESTS_SUCCESS_SUBSTRING = 'All tests OK';
  // private readonly ERRORS_FOUND_SUBSTRING = 'TEST_RULES [Err] :: Errors found.';
}
