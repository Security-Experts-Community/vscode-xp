import { useCallback, useState } from 'react';
import { useTranslations } from '~/hooks/use-translations';
import ActionButton from '~/ui/action-button/action-button';
import Textfield from '~/ui/textfield/textfield';
import Tooltip from '~/ui/tooltip/tooltip';
import { state } from '../../../store';
import { parseEventIdInput } from '../../../event-id-input';
import styles from './event-input.module.scss';

interface EventInputProps {
  dataSourceIndex: number;
  setIsEditing(isEditing: boolean): void;
}

function EventInput({ dataSourceIndex, setIsEditing }: EventInputProps) {
  const translations = useTranslations();
  const [inputValue, setInputValue] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  const handleEventAdd = () => {
    const eventIds = parseEventIdInput(inputValue, state.data.dataSources[dataSourceIndex].EventID);
    if (!eventIds.length) {
      return;
    }
    state.data.dataSources[dataSourceIndex].EventID.push(...eventIds);
    setInputValue('');
    setErrorMessage('');
    setIsEditing(false);
  };

  const handleEventInput = (eventName: string) => {
    setInputValue(eventName);
    if (!eventName.split(',').some(id => id.trim())) {
      setErrorMessage(translations.EmptyEventValue);
      return;
    }
    if (!parseEventIdInput(eventName, state.data.dataSources[dataSourceIndex].EventID).length) {
      setErrorMessage(translations.DuplicatedEventValue);
      return;
    }
    setErrorMessage('');
  };

  const handleSelectBlur = useCallback(
    (value: string) => {
      if (!value) {
        setIsEditing(false);
      }
    },
    [setIsEditing]
  );

  return (
    <div className={styles.root}>
      <Tooltip title={errorMessage} variant="error" position="bottom">
        <Textfield
          autoFocus
          placeholder="4624, 4625, 4634"
          className={styles.textfield}
          value={inputValue}
          isInvalid={!!errorMessage}
          onChange={handleEventInput}
          onSubmit={handleEventAdd}
          onBlur={handleSelectBlur}
        />
      </Tooltip>
      <Tooltip title={translations.AddEvent} position="top">
        <ActionButton
          className={styles.addIcon}
          iconId="check"
          title={translations.AddEvent}
          aria-label={translations.AddEvent}
          isDisabled={!!errorMessage || !inputValue.trim()}
          onClick={handleEventAdd}
        />
      </Tooltip>
    </div>
  );
}

export default EventInput;
