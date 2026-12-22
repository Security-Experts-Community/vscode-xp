import clsx from 'clsx';
import { useTranslations } from '~/hooks/use-translations';
import { UnitTest } from '~/types';
import ActionButton from '~/ui/action-button/action-button';
import Icon from '~/ui/icon/icon';
import Tooltip from '~/ui/tooltip/tooltip';
import { useActions, useEditor } from '../../store';
import styles from './test-control-item.module.scss';
import { hasPassingWarning } from '../../test-warnings';

interface TestControlItemProps {
  test: UnitTest;
  testIndex: number;
}

function TestControlItem({ test, testIndex }: TestControlItemProps) {
  const translations = useTranslations();
  const { openedTestIndex, ruleType } = useEditor();
  const { openTest, deleteTest } = useActions();
  const isTestPassed = test.status == 'Success';
  const isTestFailed = test.status == 'Failed';
  // Passed with new unasserted fields or a missing NF status: a Warning, as in shared results and the tree.
  const isTestWarning = isTestPassed && hasPassingWarning(test, ruleType);

  const handleTestOpen = () => {
    openTest(testIndex);
  };

  const handleTestDelete = (e: React.MouseEvent) => {
    deleteTest(testIndex);
    e.stopPropagation();
  };

  return (
    <div
      key={testIndex}
      className={clsx(styles.root, {
        [styles.isSelected]: testIndex === openedTestIndex,
        [styles.isSuccess]: isTestPassed && !isTestWarning,
        [styles.isWarning]: isTestWarning,
        [styles.isFailed]: isTestFailed
      })}
      onClick={handleTestOpen}
      role="tab"
      tabIndex={0}
      aria-selected={testIndex === openedTestIndex}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        handleTestOpen();
      }}
    >
      {(isTestPassed || isTestFailed) && (
        <span className={styles.icon}>
          <Tooltip
            title={isTestWarning ? translations.TestPassedWithWarnings : isTestPassed ? translations.TestPassed : translations.TestFailed}
            variant={isTestPassed ? 'info' : 'error'}
          >
            <Icon id={isTestWarning ? 'warning' : isTestPassed ? 'pass-filled' : 'error'} size={16} />
          </Tooltip>
        </span>
      )}
      <span className={styles.label}>{translations.TestLabel} #{test.number}</span>
      <div className={styles.controls}>
        <Tooltip title={translations.DeleteTest} position="top">
          <ActionButton iconId="trash" size={14} aria-label={`${translations.DeleteTest} ${test.number}`}
            tabIndex={0} onClick={handleTestDelete} />
        </Tooltip>
      </div>
    </div>
  );
}

export default TestControlItem;
