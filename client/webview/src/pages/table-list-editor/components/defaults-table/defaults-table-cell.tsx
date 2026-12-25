import { memo, useContext } from 'react';
import { useSnapshot } from 'valtio';
import { DefaultsKey } from '~/types';
import { useTranslations } from '~/hooks/use-translations';
import Icon from '~/ui/icon/icon';
import Editable from '~/ui/editable/editable';
import Tooltip from '~/ui/tooltip/tooltip';
import { state, useActions, useEditor } from '../../store';
import styles from './defaults-table.module.scss';
import { DefaultsRegexContext } from './defaults-regex-context';

interface DefaultsTableCellProps {
  defaultsKey: DefaultsKey;
  recordId: string;
  columnId: string;
  isPrimary: boolean;
}

function DefaultsTableCell({
  defaultsKey,
  recordId,
  columnId,
  isPrimary
}: DefaultsTableCellProps) {
  const { searchString, data: { columns } } = useEditor();
  const translations = useTranslations();
  const checkRegex = useContext(DefaultsRegexContext);
  const column = columns.find(item => item.id === columnId);
  const { updateDefaultValue } = useActions();
  const { values } = useSnapshot(state.data.defaults[defaultsKey].get(recordId)!);
  const errors = useSnapshot(state.errors.defaults[defaultsKey]);
  const duplicatedMessage = errors[`duplicated/${recordId}`];
  const validationError = errors[`${recordId}/${columnId}`];
  const duplicatedPrimaryKeyMessage = isPrimary ? duplicatedMessage : '';
  const isInvalid = !!(duplicatedPrimaryKeyMessage || validationError);

  const handleChange = (value: string) => {
    updateDefaultValue(defaultsKey, recordId, columnId, value);
  };

  return (
    <Tooltip title={validationError || duplicatedPrimaryKeyMessage} variant="error">
      <div className={styles.cell} style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
        <Editable
          className={styles.cell}
          value={values[columnId] ?? ''}
          searchString={searchString}
          isInvalid={isInvalid}
          onChange={handleChange}
        />
        {column?.data.type === 'Regex' && values[columnId] != null &&
          <button type="button" className={styles.regexCheck} title={translations.RegexOpenCell}
            aria-label={`${translations.RegexOpenCell}: ${column.name} (${defaultsKey})`}
            data-regex-column={columnId} data-regex-record={recordId} data-regex-origin={defaultsKey}
            onClick={() => checkRegex({ columnId, origin: defaultsKey, recordId })}><Icon id="regex" size={14} /></button>}
        <button type="button" className={styles.nullToggle} title={values[columnId] === undefined ? translations.OmittedValueHelp : translations.NullToggleHelp}
          aria-label={`${values[columnId] === null ? translations.SetEmpty : translations.SetNull}: ${column?.name ?? columnId}`}
          aria-pressed={values[columnId] === null}
          onClick={() => updateDefaultValue(defaultsKey, recordId, columnId, values[columnId] === null ? '' : null)}>
          {values[columnId] === null ? 'NULL ✓' : values[columnId] === undefined ? translations.OmittedValue : 'NULL'}
        </button>
      </div>
    </Tooltip>
  );
}

export default memo(DefaultsTableCell);
