import { useEffect, useRef } from 'react';
import { useTranslations } from '~/hooks/use-translations';
import ActionButton from '~/ui/action-button/action-button';
import Tooltip from '~/ui/tooltip/tooltip';
import { useActions, useEditor } from '../../store';
import TestControlItem from './test-control-item';
import styles from './tests-control-panel.module.scss';

function TestsControlPanel() {
  const translations = useTranslations();
  const { tests, openedTestIndex } = useEditor();
  const { addTest, openTest } = useActions();
  const strip = useRef<HTMLDivElement>(null);

  // In a narrow panel the tab strip overflows: a plain mouse wheel scrolls it sideways.
  useEffect(() => {
    const element = strip.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      if (element.scrollWidth <= element.clientWidth) return;
      element.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);

  // Keep the opened test visible, e.g. after Add test or opening a test from results.
  useEffect(() => {
    const selected = strip.current?.children[openedTestIndex] as HTMLElement | undefined;
    selected?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [openedTestIndex, tests.length]);

  const handleTestAdd = () => {
    addTest();
    openTest(tests.length);
  };

  return (
    <div className={styles.root}>
      <div className={styles.tests} ref={strip} role="tablist">
        {tests.map((test, index) => (
          <TestControlItem key={index} test={test} testIndex={index} />
        ))}
      </div>
      <Tooltip title={translations.AddTest} position="top">
        <ActionButton
          className={styles.addTestButton}
          iconId="add"
          aria-label={translations.AddTest}
          tabIndex={0}
          size={14}
          onClick={handleTestAdd}
        />
      </Tooltip>
    </div>
  );
}

export default TestsControlPanel;
