import { memo, useEffect, useRef } from 'react';
import { vscode } from '~/api/vscode';
import { useTranslations } from '~/hooks/use-translations';
import styles from './unsaved-indicator.module.scss';

/** One saved-form baseline, shared with the guarded save protocol. */
function UnsavedIndicator() {
  const translations = useTranslations();
  const element = useRef<HTMLSpanElement>(null);
  useEffect(() => vscode.bindDirtyIndicator?.(element.current), []);
  return <span ref={element} data-editor-unsaved="" className={styles.root}
    hidden role="status" aria-live="polite">{translations.Unsaved || 'Unsaved'}</span>;
}

export default memo(UnsavedIndicator);
