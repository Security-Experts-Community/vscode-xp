import clsx from 'clsx';
import { memo } from 'react';
import { DefaultsKey } from '~/types';
import { useTranslations } from '~/hooks/use-translations';
import ActionButton from '~/ui/action-button/action-button';
import { useActions, useEditor } from '../../store';
import DefaultsTableCell from './defaults-table-cell';
import styles from './defaults-table.module.scss';

interface DefaultsTableRowProps {
  defaultsKey: DefaultsKey;
  recordId: string;
}

function DefaultsTableRow({ defaultsKey, recordId }: DefaultsTableRowProps) {
  const translations = useTranslations();
  const { deleteDefaultValue } = useActions();
  const {
    data: { columns }
  } = useEditor();

  const handleRowDelete = () => {
    deleteDefaultValue(defaultsKey, recordId);
  };

  return (
    <div key={recordId} className={styles.row}>
      {columns.map((column) => (
        <DefaultsTableCell
          key={column.id}
          defaultsKey={defaultsKey}
          recordId={recordId}
          columnId={column.id}
          isPrimary={column.data.primaryKey}
        />
      ))}
      <div className={clsx(styles.cell, styles.controlsCell)}>
        <ActionButton iconId="trash" aria-label={translations.DeleteRow} title={translations.DeleteRow}
          tabIndex={0} onClick={handleRowDelete} />
      </div>
    </div>
  );
}

export default memo(DefaultsTableRow);
