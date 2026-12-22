import * as vscode from 'vscode';
import type {BaseUnitTest} from './baseUnitTest';
import {TestStatus} from './testStatus';
import {NormalizationUnitTestOutputParser} from './normalizationUnitTestOutputParser';
import {getUnitDiagnosticFile} from './unitTestDiagnostics';
import {summarizeTestResult} from './testResultPresentation';
import type {UnitTestFeedback} from './testResultTypes';
export type {UnitTestFeedback} from './testResultTypes';
import {analyzableSdkEvents} from './sdkTestResult';
import {parseSiemj2Events} from '../../helpers/siemj2EventsParser';
import {normalizationComparableEvent} from './normalizationEventPolicy';
import {hasLosslessJsonNumbers} from '../../helpers/jsonNumberSafety';
import {eventAssertionFields} from './eventAssertionPolicy';

function errorText(error:unknown):string|undefined {
  if(!error)return undefined;
  const outer=(error instanceof Error?error.message:String(error)).replace(/\[([^\]]+)\]\(command:[^)]+\)/g,'$1');
  const inner=(error as {getInnerException?:()=>Error}).getInnerException?.();
  return inner?.message&&!outer.includes(inner.message)?`${outer}\n${inner.message}`:outer;
}

export function unitTestFeedback(test:BaseUnitTest, executionError?:unknown):UnitTestFeedback {
  const output=test.getOutput?.()||'', status=test.getStatus();
  // Both compiler protocols use file:line:column; retain diagnostics even when no actual was emitted.
  const diagnostics=new NormalizationUnitTestOutputParser().parse(output).map(diagnostic=>{
    const file=getUnitDiagnosticFile(diagnostic);
    return {message:diagnostic.message,severity:diagnostic.severity===vscode.DiagnosticSeverity.Warning?'warning' as const:'error' as const,
      ...(file?{file,line:diagnostic.range.start.line+1,column:diagnostic.range.start.character+1}:{})};
  });
  let error=errorText(executionError);
  let actual:ReturnType<typeof analyzableSdkEvents>={actualEvents:[]};
  try{actual=analyzableSdkEvents(parseSiemj2Events(test.getActualData?.()||''));}
  catch(cause){error??=errorText(cause);}
  error??=actual.error;
  if(diagnostics.some(diagnostic=>diagnostic.severity==='error'))
    error??=diagnostics.filter(diagnostic=>diagnostic.severity==='error').map(diagnostic=>diagnostic.message).join('\n');
  const normalization=/\.xp$/i.test(test.getRuleFullPath());
  let expected=test.getTestExpectation(),events=actual.actualEvents;
  const inner=(executionError as {getInnerException?:()=>Error}|undefined)?.getInnerException?.();
  if(normalization&&inner instanceof SyntaxError&&executionError instanceof Error&&
    executionError.message.startsWith('Ожидаемый результат содержит некорректный JSON')){
    const position=/\bposition (\d+)/.exec(inner.message);
    if(position&&Number(position[1])<=expected.length){
      const lines=expected.slice(0,Number(position[1])).split(/\r\n|\r|\n/);
      diagnostics.push({file:test.getTestExpectationPath(),line:lines.length,column:lines.at(-1).length+1,
        severity:'error',message:inner.message});
    }
  }
  // Failed NF fields follow the same appendix/time/default-importance policy as the unit runner.
  // Passed additions keep the original expected subset (including an empty subset).
  if(normalization&&status===TestStatus.Failed&&events.length===1&&hasLosslessJsonNumbers(expected))try{
    const value=JSON.parse(expected);
    if(value&&typeof value==='object'&&!Array.isArray(value)){
      const checked=eventAssertionFields(value).length?normalizationComparableEvent(value,Boolean,value):{};
      expected=JSON.stringify(checked);
      events=[normalizationComparableEvent(events[0],Boolean,checked)];
    }
  }catch{/* An invalid expectation is shown as an assertion/parse error, never repaired here. */}
  if(status===TestStatus.Failed&&!events.length&&!error)
    error='SDK не вернул пригодное фактическое событие. Подробности - в диагностике и выводе SDK.';
  const summary=summarizeTestResult({kind:normalization?'normalization':'correlation-unit',rulePath:test.getRuleFullPath(),
    testPath:test.getTestExpectationPath(),inputHash:'',expected,appendixFqdn:test.appendixFqdn,actualEvents:events,actualEventJson:actual.actualEventJson,output,
    status:error?'error':status===TestStatus.Success?'passed':status===TestStatus.Failed?'failed':'cancelled'}, {allFields:true});
  return {summary,error,diagnostics,output};
}
