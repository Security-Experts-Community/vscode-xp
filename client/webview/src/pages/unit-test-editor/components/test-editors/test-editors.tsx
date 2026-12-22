import { usePostMessage } from '~/hooks/use-post-message';
import { useTranslations } from '~/hooks/use-translations';
import Button from '~/ui/button/button';
import ExpectationEditor from '../expectation-editor/expectation-editor';
import InputEditor from '../input-editor/input-editor';
import ResultEditor from '../result-editor/result-editor';
import styles from './test-editors.module.scss';
import { useEditor } from '../../store';

/* For the rule code at the left side of the editor: */
// import RuleEditor from '../rule-editor/rule-editor';

function TestEditors() {
  const { openedTest, openedTestNumber } = useEditor();
  const translations = useTranslations();
  const postMessage = usePostMessage();
  if (!openedTest) return null;
  if (openedTest.unrecognizedSource !== undefined) {
    return (
      <section className={styles.sourcePanel}>
        <p>{translations.UnrecognizedScenario}</p>
        <Button variant="secondary" onClick={() => postMessage({
          command: 'UnitTestEditor.openScenarioSource',
          payload: { testNumber: openedTestNumber }
        })}>
          {translations.OpenScenarioSource}
        </Button>
        <pre>{openedTest.unrecognizedSource}</pre>
      </section>
    );
  }
  return (
    <div className={styles.root}>
      <section className={styles.section}>
        <InputEditor />
      </section>
      <section className={`${styles.section} ${styles.comparison}`}>
        <ExpectationEditor />
        <ResultEditor />
      </section>
    </div>
    /* For the rule code at the left side of the editor: */
    // <div className={styles.root}>
    //   <section className={styles.section}>
    //     <RuleEditor />
    //   </section>
    //   <section className={styles.verticalSection}>
    //     <InputEditor />
    //     <ExpectationEditor />
    //     <ResultEditor />
    //   </section>
    // </div>
  );
}

export default TestEditors;
