import { useTranslations } from '~/hooks/use-translations';
import { useActions, useEditor } from '../../store';
import CodeSection from '../code-section/code-section';

function InputEditor() {
  const translations = useTranslations();
  const { ruleType, openedTest, openedTestIndex, openedTestNumber, tableIssues } = useEditor();
  const { updateTest } = useActions();
  if (!openedTest) return null;

  return (
    <CodeSection
      title={
        ruleType == 'correlation'
          ? translations.CorrelationNormalizedEvents
          : translations.NormalizationRawEvents
      }
      language={ruleType === 'normalization' ? 'json-lines' : 'xp-test-code'}
      code={openedTest.inputData}
      tablePhase={ruleType === 'normalization' ? undefined : 'input'}
      testNumber={openedTestNumber}
      tableIssues={tableIssues[openedTestNumber]?.inputIssues}
      setCode={(inputData) => {
        updateTest(openedTestIndex, { inputData });
      }}
    />
  );
}

export default InputEditor;
