import {Fragment, useMemo, useState} from 'react';
import type {UnitTestFeedback} from '../../../../../../src/models/tests/testResultTypes';
import {useTranslations} from '~/hooks/use-translations';
import {normalizationStatusWarning, testResultReason, testResultsTexts} from '../../../../../../src/views/testResults/testResultsTexts';
import '../../../../../../templates/shared/test-output-color.js';
import '../../../../../../templates/styles/test-result-visuals.css';
import styles from './result-editor.module.scss';

export default function ResultFeedback({feedback}:{feedback:UnitTestFeedback}) {
  const text=useTranslations(),[all,setAll]=useState(false),[copied,setCopied]=useState('');
  const {summary,error,diagnostics,output}=feedback;
  const [outputOpen,setOutputOpen]=useState(false);
  const highlighted=useMemo(() => outputOpen ? window.XpTestOutput.tokenize(output) : undefined,[output,outputOpen]);
  const language=text.ResultLanguage||'en';
  const lines=summary.kind==='error'&&!summary.fields.length&&!diagnostics.length
    ? output.slice(0,16000).split(/\r?\n/).slice(0,40) : [];
  const parsed=lines.findIndex(line=>/^\s*-?\s*Parsed data:/.test(line));
  // Keep the SDK's own failure context visible without opening its entire parsed/raw dump.
  // No file attribution is inferred from normalization execution-chain coordinates.
  const context=summary.kind==='error'&&!summary.fields.length&&!diagnostics.length
    ? (parsed<0?lines:lines.slice(0,parsed)).filter(line=>/^(?:FAIL\s*$|\s*Normalization failed at \(line:column\):|\s*-?\s*Execution chain is \(line:column\):|\s*<No debug information was found>)/.test(line)).slice(0,8).map(line=>line.slice(0,2000)).join('\n')
    : '';
  const reason=!error?testResultReason(summary.reason,language):undefined;
  // The header already says Warning; the shared text keeps its prefix for result lists.
  const statusWarning=normalizationStatusWarning(summary,language)?.replace(/^Warning:\s*/,'');
  const fields=all?summary.fields:summary.fields.slice(0,50);
  const clipped=!all&&(summary.fields.length>50||fields.some(field=>field.before.length>4096||field.after.length>4096));
  const missingField=testResultsTexts(language).missingField;
  // Only the unquoted transport marker represents an absent field. The copied report stays literal.
  const value=(source:string)=>source==='<missing>'?missingField:all?source:source.length>4096?source.slice(0,4096)+'…':source;
  const copy=async()=>{
    try{
      await navigator.clipboard.writeText([error,...diagnostics.map(issue=>`${issue.file||''}${issue.line?`:${issue.line}:${issue.column}`:''} ${issue.message}`),
        ...summary.fields.map(field=>`${field.field}: ${field.before} => ${field.after}`),output].filter(Boolean).join('\n'));
      setCopied(text.Copied);
    }catch{setCopied(text.CopyFailed);}
  };
  return <section className={styles.feedback} data-unit-feedback>
    <header><strong>{error?text.RunError:summary.kind==='warning'?text.NewFields:statusWarning?'Warning':text.ResultDiagnostics}</strong>
      <button type="button" onClick={copy}>{text.CopyFeedback}</button><span role="status">{copied}</span></header>
    {error&&error!==diagnostics.filter(issue=>issue.severity==='error').map(issue=>issue.message).join('\n')&&
      <p className={styles.error} role="status">{error}</p>}
    {reason&&<p>{reason}</p>}
    {statusWarning&&<p className={styles.warning} role="status" data-unit-status-warning>{statusWarning}</p>}
    {context&&<section data-unit-failure-context><strong>{text.FailureContext}</strong><pre>{context}</pre></section>}
    {diagnostics.length>0&&<details open={!!error}><summary>{text.ResultDiagnostics} ({diagnostics.length})</summary><ul>
      {diagnostics.map((issue,index)=><li key={index} className={issue.severity==='error'?styles.error:styles.warning}>
        {issue.file&&<code>{issue.file}{issue.line?`:${issue.line}:${issue.column}`:''}</code>}<pre>{issue.message}</pre>
      </li>)}
    </ul></details>}
    {summary.fields.length>0&&<details open={summary.kind!=='passed'} data-unit-differences>
      <summary>{text.FieldDifferences} ({summary.fieldCount})</summary>
      <table className="field-comparison"><thead><tr><th scope="col">{text.Field}</th><th scope="col">{text.ExpectedValue}</th><th scope="col">{text.ActualValue}</th></tr></thead>
        <tbody>{fields.map((field,index)=><tr key={index}><th scope="row"><code>{field.field}</code></th>
          <td className={'field-before' + (field.before==='<missing>'?' field-missing':'')}><pre>{value(field.before)}</pre></td>
          <td className={'field-after' + (field.after==='<missing>'?' field-missing':'')}><pre>{value(field.after)}</pre></td></tr>)}</tbody></table>
      {clipped&&<button type="button" onClick={()=>setAll(true)}>{text.ShowAllChanges} ({summary.fieldCount})</button>}
    </details>}
    {summary.kind==='error'&&!error&&<p>{text.NoActualResult}</p>}
    {output&&<details data-unit-sdk-output onToggle={event=>setOutputOpen(event.currentTarget.open)}>
      <summary>{text.SdkOutput}</summary><pre tabIndex={0}>{highlighted ? highlighted.map((token,index)=>token.kind
        ? <span className={'xp-output-' + token.kind} key={index}>{token.text}</span> : <Fragment key={index}>{token.text}</Fragment>) : output}</pre>
    </details>}
  </section>;
}
