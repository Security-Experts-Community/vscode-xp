import { useState } from 'react';
import { useTranslations } from '~/hooks/use-translations';
import { Language } from '~/types';
import Checkbox from '~/ui/checkbox/checkbox';
import CodeEditor from '~/ui/code-editor/code-editor';
import TestTablesControls, { type TestTableIssue, type TestTablePhase } from '~/ui/test-tables/test-tables-controls';
import styles from './code-section.module.scss';

interface CodeSectionProps {
  title: React.ReactNode;
  code: string;
  language?: Language;
  readOnly?: boolean;
  setCode(code: string): void;
  tablePhase?: TestTablePhase;
  testNumber?: number;
  tableIssues?: readonly TestTableIssue[];
}

function CodeSection({ title, code, language, readOnly, setCode, tablePhase, testNumber, tableIssues }: CodeSectionProps) {
  const translations = useTranslations();
  const [wordWrap, setWordWrap] = useState(false);
  const [mode, setMode] = useState<'text' | 'tables'>('text');

  return (
    <section className={styles.root}>
      <header className={styles.header}>
        <span>{title}</span>
        <Checkbox label={translations.WordWrap} isChecked={wordWrap} onChange={setWordWrap} />
      </header>
      {tablePhase && testNumber !== undefined && (
        <TestTablesControls code={code} setCode={setCode} phase={tablePhase} testNumber={testNumber}
          issues={tableIssues} onModeChange={setMode}
          className={`${styles.tableControls} ${mode === 'tables' ? styles.tableControlsExpanded : ''}`} />
      )}
      <div className={styles.editor} hidden={!!tablePhase && mode === 'tables'}>
        <CodeEditor
          code={code}
          language={language}
          wordWrap={wordWrap}
          readOnly={readOnly}
          setCode={setCode}
        />
      </div>
    </section>
  );
}

export default CodeSection;
