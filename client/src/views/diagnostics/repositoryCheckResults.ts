import * as path from 'path';
import type { RepositoryDiagnosticFinding } from '../../models/diagnostics/repositoryDiagnostics';
import type { TestResultRecord } from '../../models/tests/testResultsStore';
import { isAggregateWarning } from '../../models/tests/aggregateHash';
import { contentCheckPathKey } from '../../models/diagnostics/contentCheckPaths';
import { getDiagnosticFindingTypeLabel, localizeDiagnosticFindingMessage } from './diagnosticsTexts';

interface ContentCheckFinding extends Pick<RepositoryDiagnosticFinding,
  'testPath' | 'severity' | 'code' | 'message' | 'language' | 'localizationId' | 'eventIndex' |
  'renderedText' | 'missingFields' | 'unknownFields' | 'placeholderDifference'> {
  id: string;
  file: string;
  typeLabel: string;
  renderedTextOmitted: boolean;
}

/** Result rows carry these replay verdicts. The full report still contains every finding. */
export function visibleRepositoryFindings(
  findings:readonly RepositoryDiagnosticFinding[],
  records:readonly TestResultRecord[]
):RepositoryDiagnosticFinding[]{
  const byTest=new Map(records.map(record=>[contentCheckPathKey(record.test.testPath),record]));
  return findings.filter(finding=>{
    const record=finding.testPath&&byTest.get(contentCheckPathKey(finding.testPath));
    if(!record||contentCheckPathKey(record.test.rulePath)!==contentCheckPathKey(finding.path))return true;
    switch(finding.code){
      case 'sdk-test-conflict':return record.result.status!=='failed';
      case 'sdk-test-error':return !['error','cancelled'].includes(record.result.status);
      case 'sdk-unasserted-fields':return record.presentation?.kind!=='warning'||record.result.status!=='passed';
      case 'sdk-missing-aggregate-hash':return !isAggregateWarning(record.presentation);
      default:return true;
    }
  });
}

export function contentCheckFindings(
  root: string,
  runId: number,
  findings: readonly RepositoryDiagnosticFinding[],
  language: string
): ContentCheckFinding[] {
  let textBudget = 200000;
  return findings.map((finding, index) => {
    const renderedText = finding.renderedText?.slice(0, Math.min(4000, textBudget));
    textBudget -= renderedText?.length ?? 0;
    return {
      id: `finding-${runId}-${index}`,
      file: path.relative(root, finding.path),
      testPath: finding.testPath && path.relative(root, finding.testPath),
      severity: finding.severity,
      code: finding.code,
      typeLabel: getDiagnosticFindingTypeLabel(finding.code, language),
      message: localizeDiagnosticFindingMessage(finding, language),
      language: finding.language,
      localizationId: finding.localizationId,
      eventIndex: finding.eventIndex,
      renderedText,
      renderedTextOmitted: finding.renderedTextTruncated ||
        finding.renderedText !== undefined && renderedText.length < finding.renderedText.length,
      missingFields: finding.missingFields,
      unknownFields:finding.unknownFields,
      placeholderDifference:finding.placeholderDifference
    };
  });
}
