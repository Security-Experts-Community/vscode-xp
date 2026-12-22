import { useTranslations } from '~/hooks/use-translations';
import { useActions, useEditor } from '../../store';
import CodeSection from '../code-section/code-section';
import { unassertedFieldsOf } from '../../test-warnings';
import ResultFeedback from './result-feedback';
import styles from './result-editor.module.scss';

function ResultEditor() {
  const translations = useTranslations();
  const { openedTest, openedTestIndex, ruleType } = useEditor();
  const { updateTest } = useActions();
  if (!openedTest) return null;
  const noActual = !openedTest.actualData && !!openedTest.feedback && openedTest.status === 'Failed';

  const unasserted = unassertedFieldsOf(openedTest, ruleType);

  return (<div className={`${styles.root} ${noActual ? styles.withoutActual : ''}`}>
    {!openedTest.feedback && unasserted.length > 0 && <p role="status" style={{ color: 'var(--vscode-editorWarning-foreground)', overflowWrap: 'anywhere' }}>
      {translations.UnassertedFields}{unasserted.join(', ')}
    </p>}
    {noActual
      ? <section className={styles.empty}><strong>{translations.ActualResult}</strong><p>{translations.NoActualResult}</p></section>
      : <div className={styles.actual}><CodeSection
      readOnly
      language="json"
      title={translations.ActualResult}
      code={openedTest.actualData}
      setCode={(actualData) => {
        updateTest(openedTestIndex, { actualData });
      }}
    /></div>}
    {openedTest.feedback && openedTest.status!=='Unknown' && <ResultFeedback
      key={`${openedTest.number}:${openedTest.clientResultToken}`} feedback={openedTest.feedback} />}
  </div>);
}

export default ResultEditor;
