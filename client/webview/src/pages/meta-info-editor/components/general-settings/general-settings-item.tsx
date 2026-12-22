import { memo } from 'react';
import { useSnapshot } from 'valtio';
import { usePostMessage } from '~/hooks/use-post-message';
import { useTranslations } from '~/hooks/use-translations';
import ActionButton from '~/ui/action-button/action-button';
import Textarea from '~/ui/textarea/textarea';
import Textfield from '~/ui/textfield/textfield';
import Tooltip from '~/ui/tooltip/tooltip';
import { state, useActions, useEditor } from '../../store';
import { metadataReferenceUrl } from '../../../../../../src/views/metaInfo/metadataReferenceUrl';
import { GeneralSettingsGroupProps } from './general-settings-group';
import styles from './general-settings-item.module.scss';

interface GeneralSettingsItem extends Pick<GeneralSettingsGroupProps, 'dataField' | 'isMultiline'> {
  index: number;
}

function GeneralSettingsItem({ dataField, isMultiline, index }: GeneralSettingsItem) {
  const { data, author } = useEditor();
  const postMessage = usePostMessage();
  const translations = useTranslations();
  const { updateFieldValue, deleteFieldValue } = useActions();
  const errors = useSnapshot(state.errors.general);

  const isAuthor = dataField === 'knowledgeHolders';
  const isReference = dataField === 'references';
  const errorMessage = errors[`${dataField}/${index}/required`];
  const value = data[dataField][index];
  const canOpenReference = isReference && metadataReferenceUrl(value) !== undefined;
  const canCopyReference = isReference && typeof value === 'string' && value.trim() !== '';
  const fieldProps = { value: value ?? '', isInvalid: !!errorMessage,
    onChange: (text: string) => updateFieldValue(dataField, index, text) };

  return (
    <div key={index} className={styles.item} data-field={dataField} data-index={index}>
      <Tooltip title={errorMessage} variant="error" position="bottom">
        {isMultiline ? <Textarea {...fieldProps} /> : <Textfield {...fieldProps}
          aria-label={isAuthor ? translations.KnowledgeHolders : isReference ? `${translations.References} ${index + 1}` : undefined}>
          {isAuthor && <ActionButton iconId="account" size={14} className={styles.inlineButton}
            isDisabled={!author} title={translations.AuthorFromSettings}
            aria-label={translations.AuthorFromSettings} onClick={() => updateFieldValue(dataField, index, author)} />}
          {isReference && <>
            <ActionButton iconId="copy" size={14} className={styles.inlineButton} data-action="copy-reference"
              isDisabled={!canCopyReference} title={translations.CopyReference}
              aria-label={`${translations.CopyReference} ${index + 1}`}
              onClick={() => postMessage({ command: 'MetaInfoEditor.copyReference', payload: { value: state.data.references[index] } })} />
            <ActionButton iconId="link-external" size={14} className={styles.inlineButton} data-action="open-reference"
              isDisabled={!canOpenReference} title={canOpenReference ? translations.OpenReferenceInBrowser : translations.ReferenceUrlRequired}
              aria-label={`${translations.OpenReferenceInBrowser} ${index + 1}`}
              onClick={() => postMessage({ command: 'MetaInfoEditor.openReference', payload: { value: state.data.references[index] } })} />
          </>}
        </Textfield>}
      </Tooltip>
      {value !== undefined && <div className={styles.itemButtons}>
        <Tooltip title={translations.Delete} position="top">
          <ActionButton
            iconId="trash"
            title={`${translations.DeleteEntry} ${index + 1}`}
            aria-label={`${translations.DeleteEntry} ${index + 1}`}
            onClick={() => {
              deleteFieldValue(dataField!, index);
            }}
          />
        </Tooltip>
      </div>}
    </div>
  );
}

export default memo(GeneralSettingsItem);
