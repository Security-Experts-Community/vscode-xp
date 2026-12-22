import { useTranslations } from '~/hooks/use-translations';
import { useActions, useEditor } from '../../store';
import CodeSection from '../code-section/code-section';

function ExpectationEditor() {
  const translations = useTranslations();
  const { ruleType, openedTest, openedTestIndex, openedTestNumber, tableIssues } = useEditor();
  const { updateTest } = useActions();
  if (!openedTest) return null;

  return (
    <CodeSection
      title={translations.ConditionForPassingTheTest}
      language={ruleType == 'correlation' ? 'xp-test-code' : 'json'}
      code={openedTest.expectationData}
      tablePhase={ruleType === 'normalization' ? undefined : 'expectation'}
      testNumber={openedTestNumber}
      tableIssues={tableIssues[openedTestNumber]?.expectationIssues}
      setCode={(expectationData) => {
        updateTest(openedTestIndex, { expectationData });
      }}
    />
  );
}

export default ExpectationEditor;
