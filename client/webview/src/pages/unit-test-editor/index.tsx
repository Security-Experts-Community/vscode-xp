import { useCallback, useEffect, useState } from 'react';
import { subscribe } from 'valtio';
import { editorSync, vscode } from '~/api/vscode';
import { useMessage } from '~/hooks/use-message';
import Editor from './components/editor/editor';
import { state, useActions } from './store';

function UnitTestEditor() {
  useEffect(() => editorSync.track(
    () => state.tests.map(({ number, inputData, expectationData }) => ({ number, inputData, expectationData })),
    (changed: () => void) => subscribe(state, changed)
  ), []);
  const [isDataReady, setIsDataReady] = useState(false);
  const {
    setData,
    setRuleType,
    setRuleData,
    setDefaultInputData,
    setDefaultExpectationData,
    applyTestResult,
    finishOperation,
    setTableIssues
  } = useActions();

  useMessage(
    useCallback((message) => {
      switch (message.command) {
        case 'UnitTestEditor.setState':
          setRuleType(message.payload.ruleType);
          setRuleData(message.payload.ruleData);
          setDefaultInputData(message.payload.defaultInputData);
          setDefaultExpectationData(message.payload.defaultExpectationData);
          setData(message.payload.tests, message.payload.reservedTestNumbers);
          editorSync.reset();
          setIsDataReady(true);
          break;

        case 'UnitTestEditor.updateTest':
          if(message.payload.expectationSaved)editorSync.acceptSavedChange(()=>applyTestResult(message.payload));
          else applyTestResult(message.payload);
          break;
        case 'UnitTestEditor.operationFinished':
          finishOperation(message.operationId);
          break;
        case 'UnitTestEditor.tableIssues':
          setTableIssues(message.payload.drafts);
          break;
      }
    }, []) // eslint-disable-line react-hooks/exhaustive-deps
  );

  useEffect(() => { vscode.postMessage({ command: 'documentIsReady' }); }, []);
  return isDataReady && <Editor />;
}

export default UnitTestEditor;
