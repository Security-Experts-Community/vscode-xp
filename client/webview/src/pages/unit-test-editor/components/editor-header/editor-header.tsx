import { memo } from 'react';
import { snapshot } from 'valtio';
import { usePostMessage } from '~/hooks/use-post-message';
import { useTranslations } from '~/hooks/use-translations';
import Button from '~/ui/button/button';
import Icon from '~/ui/icon/icon';
import UnsavedIndicator from '~/ui/unsaved-indicator/unsaved-indicator';
import { RequestMessage } from '~/types';
import { state, useActions, useEditor } from '../../store';
import styles from './editor-header.module.scss';

function EditorHeader() {
  const translations = useTranslations();
  const postMessage = usePostMessage();
  const { tests, openedTestNumber, openedTest, ruleType, isBusy } = useEditor();
  const { beginOperation, finishOperation } = useActions();
  const hasTests = tests.length > 0;
  const currentTestLabel = `${translations.TestLabel}${hasTests ? ` #${openedTestNumber}` : ''}`;
  const allTestsLabel = `${translations.AllTests} (${tests.length})`;
  // Nested edits need not rerender this memoized header: the render snapshot
  // tracks only fields used for labels/controls. Read drafts/tokens at click time.
  // Diagnostics/logs are display-only; do not resend every SDK report on each Save/Run.
  const captureTests = () => JSON.parse(JSON.stringify(snapshot(state.tests)
    .map(test => ({ ...test, feedback: undefined, unrecognizedSource: undefined }))));
  const sendOperation = (message: Extract<RequestMessage, { operationId?: string }>) => {
    const operationId = beginOperation();
    if (!operationId) return;
    try { postMessage({ ...message, operationId }); }
    catch (error) { finishOperation(operationId); throw error; }
  };

  const handleRunTest = () => {
    sendOperation({
      command: 'UnitTestEditor.runTest',
      payload: {
        testNumber: state.openedTestNumber,
        tests: captureTests()
      }
    });
  };

  const handleUpdateExpectation = () => {
    sendOperation({
      command: 'UnitTestEditor.updateExpectation',
      payload: {
        testNumber: state.openedTestNumber,
        tests: captureTests()
      }
    });
  };

  const handleRunAllTests = () => {
    sendOperation({
      command: 'UnitTestEditor.runAllTests',
      payload: {
        tests: captureTests()
      }
    });
  };
  const handleSaveAllTests = () => {
    sendOperation({
      command: 'UnitTestEditor.saveAllTests',
      payload: {
        tests: captureTests()
      }
    });
  };

  return (
    <header className={styles.root}>
      <div className={styles.titlebar}>
        <h1>{translations.EditorTitle}</h1>
        <div className={styles.controls}>
          <Button variant="secondary" onClick={() => postMessage({ command: 'UnitTestEditor.showResults' })}>
            <Icon id="checklist" size={12} />
            {translations.Results}
          </Button>
          <Button className={styles.sourceAction} variant="secondary" title={translations.SourceFileHint}
            onClick={() => postMessage({ command: 'UnitTestEditor.openRuleCode' })}>
            <Icon id="file" size={12} />
            {translations.OpenRuleCode}
          </Button>
          <Button onClick={handleSaveAllTests} isDisabled={isBusy} isEditorSave>
            <Icon id="save" size={12} />
            {translations.SaveAll}
          </Button>
          <UnsavedIndicator />
        </div>
      </div>
      <div className={styles.groups}>
        <div className={styles.group} role="group" aria-label={currentTestLabel}>
          <span className={styles.groupLabel}>{currentTestLabel}</span>
          <div className={styles.controls}>
            <Button onClick={handleRunTest} isDisabled={isBusy || !hasTests}>
              <Icon id="play" size={12} />
              {translations.Run}
            </Button>
            <Button variant="secondary" title={translations.ReplaceExpectedEventWithActual}
              onClick={handleUpdateExpectation} isDisabled={isBusy || !hasTests || openedTest?.unrecognizedSource !== undefined}>
              {translations.UpdateExpected}
            </Button>
          </div>
        </div>
        <div className={styles.group} role="group" aria-label={allTestsLabel}>
          <span className={styles.groupLabel}>{allTestsLabel}</span>
          <div className={styles.controls}>
            <Button variant="secondary" onClick={handleRunAllTests} isDisabled={isBusy || !hasTests}>
              <Icon id="play" size={12} />
              {translations.RunAll}
            </Button>
            {ruleType === 'normalization' && (
              <Button variant="secondary" title={translations.ReplaceAllExpectedEventsWithActual}
                isDisabled={isBusy || !hasTests} onClick={() => sendOperation({
                  command: 'UnitTestEditor.updateAllExpectations',
                  payload: { tests: captureTests() }
                })}>
                {translations.UpdateAllExpected}
              </Button>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}

export default memo(EditorHeader);
