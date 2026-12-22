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
  const { isEditorValid, data } = useEditor();
  const { getData } = useActions();

  const handleSubmit = () => {
    postMessage({
      command: 'TableListEditor.saveTableList',
      payload: getData()
    });
  };

  return (
    <>
    <Button isDisabled={!isEditorValid || !['Registry', 'CorrelationRule', 'EnrichmentRule'].includes(data.fillType)} onClick={handleSubmit} isEditorSave>
      <Icon id="save" />
      {translations.Save}
    </Button>
    <UnsavedIndicator />
    </>
  );
}

export default memo(SaveButton);
