import MonacoEditor, { loader, type Monaco } from '@monaco-editor/react';
import { editor } from 'monaco-editor';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from '~/hooks/use-theme';
import { Language } from '~/types';
import styles from './code-editor.module.scss';
import {
  createMonacoThemeFromCSSVariables,
  initMonaco
} from './monaco';

import { createLocalMonacoWorker } from './monaco-worker';

// In production mode we need to tell Monaco the paths to workers, otherwise
// VSCode won't load them correctly
if (!import.meta.env.DEV) {
  window.MonacoEnvironment = {
    getWorker: (_moduleId, label) => createLocalMonacoWorker(label)
  };
}

loader.config({
  paths: {
    // In development mode we load assets from the Vite dev server, in
    // production - from the assets folder inside of the .vsix archive
    vs: `${window.__webview.webviewRootUri}/node_modules/monaco-editor/${
      import.meta.env.DEV ? 'dev' : 'min'
    }/vs`
  }
});

type CodeEditorProps = {
  code: string;
  language?: Language;
  readOnly?: boolean;
  wordWrap?: boolean;
  setCode(code: string): void;
};

function CodeEditor({
  code,
  language,
  readOnly = false,
  wordWrap = false,
  setCode
}: CodeEditorProps) {
  const { themeName, themeKind } = useTheme();
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const [monacoInstance, setMonacoInstance] = useState<Monaco | null>();

  const options = useMemo(
    () => ({
      // Defined in the WebviewHtmlProvider.ts
      ...window.__webview.monacoEditorConfiguration,
      automaticLayout: true,
      lineNumbersMinChars: 3,
      wordWrap: wordWrap ? 'on' : 'off',
      readOnly
    }),
    [] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const handleChange = useCallback(
    (editorText?: string) => {
      setCode(editorText || '');
    },
    [setCode]
  );

  const handleMount = (editor: editor.IStandaloneCodeEditor, monaco: Monaco) => {
    editorRef.current = editor;
    initMonaco(monaco);
    setMonacoInstance(monaco);
  };

  useLayoutEffect(() => {
    if (!monacoInstance) {
      return;
    }
    monacoInstance.editor.defineTheme('vscode-theme', createMonacoThemeFromCSSVariables(themeKind));
    monacoInstance.editor.setTheme('vscode-theme');
  }, [monacoInstance, themeName, themeKind]);

  useEffect(() => {
    editorRef.current?.updateOptions({
      readOnly
    });
  }, [readOnly]);

  useEffect(() => {
    editorRef.current?.updateOptions({
      wordWrap: wordWrap ? 'on' : 'off'
    });
  }, [wordWrap]);

  return (
    <div className={styles.root}>
      <div className={styles.wrapper}>
        <MonacoEditor
          width="100%"
          height="100%"
          theme="vscode-theme"
          language={language}
          value={code}
          loading={null}
          options={options}
          onMount={handleMount}
          onChange={readOnly ? undefined : handleChange}
        />
      </div>
    </div>
  );
}

export default CodeEditor;
