import { useEffect, useLayoutEffect, useRef } from 'react';
import { vscode } from '~/api/vscode';
import { useTranslations } from '~/hooks/use-translations';
import type { TestTableIssue, TestTablePhase } from '../../../../src/helpers/testTableModel';
import { createTestTablesClient } from '../../../../src/views/testTables/testTablesClient';
import { createTestTablesEditor, type TestTablesEditor } from '../../../../src/views/testTables/testTablesEditor';
import '../../../../templates/styles/test-tables.css';

export type { TestTableIssue, TestTablePhase } from '../../../../src/helpers/testTableModel';

interface TestTablesControlsProps {
  code: string;
  setCode(code: string): void;
  phase: TestTablePhase;
  testNumber: number;
  issues?: readonly TestTableIssue[];
  className?: string;
  onModeChange(mode: 'text' | 'tables'): void;
}

/** Keep the shared DOM widget independent of React's batched state publication. */
export default function TestTablesControls({
  code, setCode, phase, testNumber, issues, className, onModeChange
}: TestTablesControlsProps) {
  const translations = useTranslations();
  const container = useRef<HTMLDivElement>(null);
  const widget = useRef<TestTablesEditor>();
  const source = useRef(code);
  const lastWidgetSource = useRef<string>();
  const shownHostIssues = useRef(false);
  const write = useRef(setCode);
  const changeMode = useRef(onModeChange);
  source.current = code;
  write.current = setCode;
  changeMode.current = onModeChange;

  useLayoutEffect(() => {
    if (!container.current) return;
    lastWidgetSource.current = source.current;
    const client = createTestTablesClient(message => vscode.postMessage(message));
    const editor = createTestTablesEditor(container.current, {
      getCode: () => source.current,
      setCode: next => {
        // The widget reads getCode again synchronously after this callback.
        source.current = next;
        lastWidgetSource.current = next;
        write.current(next);
      },
      listNames: client.listNames,
      getSchemas: client.getSchemas,
      allowedPhases: [phase],
      translations,
      onModeChange: mode => changeMode.current(mode),
      // Whitelisting is deliberately only available in the integration editor.
    });
    widget.current = editor;
    return () => {
      if (widget.current === editor) widget.current = undefined;
      editor.dispose();
      client.dispose();
    };
  }, [phase, testNumber, translations]);

  useEffect(() => {
    // Do not rebuild the focused DOM cell after every widget keystroke.
    if (code !== lastWidgetSource.current) void widget.current?.refresh();
  }, [code]);

  useEffect(() => {
    const hadHostIssues = shownHostIssues.current;
    shownHostIssues.current = !!issues?.length;
    // A host result that is now empty clears the previous "Table checks" block without switching the view.
    // refresh() recomputes the widget's own checks, so only the host-supplied issues disappear.
    if (!issues?.length) { if (hadHostIssues) void widget.current?.refresh(); return; }
    const editor = widget.current;
    let cancelled = false;
    editor?.setMode('tables');
    void editor?.refresh().then(() => {
      if (!cancelled && widget.current === editor) editor.showIssues([...issues]);
    });
    return () => { cancelled = true; };
  }, [issues, phase, testNumber]);

  return <div ref={container} className={className} />;
}
