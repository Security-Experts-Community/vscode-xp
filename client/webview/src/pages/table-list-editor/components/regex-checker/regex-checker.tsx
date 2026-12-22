import { useCallback, useEffect, useRef, useState } from 'react';
import { useMessage } from '~/hooks/use-message';
import { usePostMessage } from '~/hooks/use-post-message';
import { useTranslations } from '~/hooks/use-translations';
import Button from '~/ui/button/button';
import { state, useEditor } from '../../store';
import { collectRegexPatterns, getRegexRecords, RegexCellSelection } from './regex-checker.utils';
import styles from './regex-checker.module.scss';

export default function RegexChecker({ selected, columnId }: { selected?: RegexCellSelection; columnId?: string }) {
  const t = useTranslations();
  const { data } = useEditor();
  const records = columnId ? getRegexRecords(state.data, columnId) : [];
  const [recordKey, setRecordKey] = useState(() => selected?.recordKey ?? records[0]?.key ?? '');
  const selectedRecord = records.find(record => record.key === recordKey);
  const [pattern, setPattern] = useState(() => selectedRecord?.pattern ?? selected?.pattern ?? '(?i)example');
  const [sample, setSample] = useState('Example');
  const [pending, setPending] = useState(false);
  const [report, setReport] = useState('');
  const active = useRef<string>();
  const previousSelection = useRef<string>();
  useEffect(() => { active.current = undefined; setPending(false); setReport(''); }, [data]);
  useEffect(() => {
    active.current = undefined;
    setPending(false);
    setReport('');
    if (columnId) setPattern(selectedRecord?.pattern ?? '');
    else if (selected) setPattern(selected.pattern);
    else if (previousSelection.current) setPattern('');
    previousSelection.current = selected?.key;
  }, [selected?.key, columnId, selectedRecord?.key, selectedRecord?.pattern]);
  const postMessage = usePostMessage();
  useMessage(useCallback(message => {
    if (message.command !== 'TableListEditor.regexResult' || message.payload.requestId !== active.current) return;
    setPending(false);
    if (message.payload.error) { setReport(message.payload.error); return; }
    const results = message.payload.results ?? [];
    setReport(results.map(result => `${result.valid ? '✓' : '✗'} ${result.pattern}\n${result.error ?? (result.match == null ? t.RegexNoMatch : `${t.RegexMatch}: ${JSON.stringify(result.match)}`)}`).join('\n\n') || t.RegexNoPatterns);
  }, [t]));
  const check = (patterns: string[]) => {
    const requestId = window.crypto.randomUUID();
    active.current = requestId;
    setPending(true);
    setReport(t.RegexChecking);
    postMessage({ command: 'TableListEditor.checkRegex', payload: { requestId, patterns, sample } });
  };
  const checkDefaults = () => {
    check(collectRegexPatterns(state.data, columnId));
  };
  const invalidate = () => { active.current = undefined; setPending(false); setReport(t.RegexChanged); };
  return <section className={styles.root}>
    {selected && <strong className={styles.column}>{selected.label}</strong>}
    <p className={styles.hint} title={t.RegexHelp}>{t.RegexHint}</p>
    {columnId && <label>{t.RegexRecord}<select aria-label={t.RegexRecord} value={selectedRecord ? recordKey : ''}
      onChange={event => { invalidate(); setRecordKey(event.target.value); }}>
      <option value="" disabled>{records.length ? t.RegexSelectRecord : t.RegexNoRecords}</option>
      {records.map(record => <option key={record.key} value={record.key}>{record.label}</option>)}
    </select></label>}
    <label>{t.RegexPattern}<textarea aria-label={t.RegexPattern} rows={2} value={pattern} spellCheck={false}
      onChange={event => { setPattern(event.target.value); invalidate(); }} /></label>
    <label>{t.RegexSample}<textarea aria-label={t.RegexSample} rows={2} value={sample} spellCheck={false}
      onChange={event => { setSample(event.target.value); invalidate(); }} /></label>
    <div className={styles.controls}>
      <Button isDisabled={pending} title={t.RegexHelp} onClick={() => check([pattern])}>{t.RegexCheckOne}</Button>
      <Button isDisabled={pending} variant="secondary" onClick={checkDefaults}>{columnId ? t.RegexCheckColumn : t.RegexCheckAll}</Button>
    </div>
    <pre role="status" className={styles.report}>{report}</pre>
  </section>;
}
