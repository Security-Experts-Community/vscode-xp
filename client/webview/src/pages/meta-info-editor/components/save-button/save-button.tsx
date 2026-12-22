import { memo } from 'react';
import { usePostMessage } from '~/hooks/use-post-message';
import { useTranslations } from '~/hooks/use-translations';
import Button from '~/ui/button/button';
import Icon from '~/ui/icon/icon';
import UnsavedIndicator from '~/ui/unsaved-indicator/unsaved-indicator';
import { useActions, useEditor } from '../../store';

function SaveButton() {
  const postMessage = usePostMessage();
  const translations = useTranslations();
  const { isEditorValid, saving } = useEditor();
  const { beginSave, finishSave } = useActions();

  const handleSubmit = () => {
    const payload = beginSave();
    if (!payload) return;
    try { postMessage({ command: 'MetaInfoEditor.saveMetaInfo', payload }); }
    catch (error) { finishSave(false); throw error; }
  };

  return (
    <>
    <Button isDisabled={!isEditorValid || saving} onClick={handleSubmit} isEditorSave
      title={isEditorValid ? translations.Save : translations.SaveValidationHint}>
      <Icon id="save" />
      {translations.Save}
    </Button>
    <UnsavedIndicator />
    </>
  );
}

export default memo(SaveButton);
