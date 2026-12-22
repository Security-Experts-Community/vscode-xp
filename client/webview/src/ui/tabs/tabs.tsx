import clsx from 'clsx';
import { useCallback, useMemo, useState, type ReactElement } from 'react';
import styles from './tabs.module.scss';

interface TabsProps<T> {
  data: {
    id: T;
    label: string;
    isInvalid?: boolean;
    isDisabled?: boolean;
    element: ReactElement;
  }[];
}

function Tabs<T extends string>({ data }: TabsProps<T>) {
  const [openedTab, setOpenedTab] = useState(0);
  const selectedTab = data[openedTab] && !data[openedTab].isDisabled
    ? openedTab : Math.max(0, data.findIndex(tab => !tab.isDisabled));

  const handleTabOpen = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    setOpenedTab(Number(e.currentTarget.dataset.index));
  }, []);

  const renderedButtons = useMemo(
    () =>
      data.map(({ label, isInvalid, isDisabled }, i) => {
        const isSelected = i === selectedTab;
        return (
          <button
            key={i}
            data-index={i}
            type="button"
            role="tab"
            aria-selected={isSelected}
            disabled={isDisabled}
            className={clsx(
              styles.button,
              isSelected && styles.isSelected,
              isDisabled && styles.isDisabled,
              isInvalid && styles.isInvalid
            )}
            onClick={isDisabled ? undefined : handleTabOpen}
          >
            {label}
          </button>
        );
      }),
    [selectedTab, data, handleTabOpen]
  );

  return (
    <div className={styles.root}>
      <div className={styles.buttons} role="tablist">{renderedButtons}</div>
      <div className={styles.content} role="tabpanel">{data[selectedTab]?.element}</div>
    </div>
  );
}

export default Tabs;
