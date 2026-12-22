import { useCallback, useEffect, useState } from 'react';
import { subscribe } from 'valtio';
import { editorSync, vscode } from '~/api/vscode';
import { useMessage } from '~/hooks/use-message';
import Editor from './components/editor/editor';
import { state, useActions } from './store';

function TableListEditor() {
  // Map serializes as {}. Track the wire representation, including every defaults cell,
  // otherwise a dirty table draft can be mistaken for clean and replaced on disk refresh.
  useEffect(() => editorSync.track(() => state.data.columns ? useActions().getData() : null,
    (changed: () => void) => subscribe(state, changed)), []);
  const [isDataReady, setIsDataReady] = useState(false);
  const { setData } = useActions();

  useMessage(
    useCallback((message) => {
      switch (message.command) {
        case 'TableListEditor.setState':
          setData(message.payload);
          editorSync.reset();
          setIsDataReady(true);
          break;
      }
    }, []) // eslint-disable-line react-hooks/exhaustive-deps
  );

  useEffect(() => { vscode.postMessage({ command: 'documentIsReady' }); }, []);
  return isDataReady && <Editor />;
}

export default TableListEditor;
