import { useCallback, useEffect, useState } from 'react';
import { subscribe } from 'valtio';
import { editorSync, vscode } from '~/api/vscode';
import { useMessage } from '~/hooks/use-message';
import Editor from './components/editor/editor';
import { state, useActions } from './store';

function MetaInfoEditor() {
  useEffect(() => editorSync.track(() => {
    const data = state.data;
    const { objectId, name, category } = state.dependencyInput;
    return [data.createdAt, data.updatedAt, data.usecases, data.knowledgeHolders, data.falsepositives, data.improvements,
      data.references, data.contentLabels, data.tags, data.filter, data.args, data.dataSources, data.attacks,
      data.manualDependencyAdditions, objectId || name ? [category, objectId, name] : null];
  }, (changed: () => void) => subscribe(state, changed)), []);
  const [isDataReady, setIsDataReady] = useState(false);
  const { setAuthor, setData, finishSave, updateDependencyInput } = useActions();

  useMessage(
    useCallback((message) => {
      switch (message.command) {
        case 'MetaInfoEditor.setState':
          const { author, metaInfo, profile } = message.payload;
          setAuthor(author);
          setData(metaInfo, profile);
          editorSync.reset();
          setIsDataReady(true);
          break;
        case 'MetaInfoEditor.saveFinished':
          finishSave(message.payload.saved, message.payload.validationIssue);
          break;
        case 'MetaInfoEditor.dependencyPicked': {
          const { dependency, query, previousId } = message.payload;
          const input = state.dependencyInput;
          if (input.category === dependency.category && input.name === query && input.objectId === previousId)
            updateDependencyInput(dependency);
          break;
        }
      }
    }, []) // eslint-disable-line react-hooks/exhaustive-deps
  );

  useEffect(() => { vscode.postMessage({ command: 'documentIsReady' }); }, []);
  return isDataReady && <Editor />;
}

export default MetaInfoEditor;
