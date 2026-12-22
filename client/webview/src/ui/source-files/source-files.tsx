import { usePostMessage } from '~/hooks/use-post-message';
import { useTranslations } from '~/hooks/use-translations';
import Icon from '../icon/icon';
import styles from './source-files.module.scss';

type SourceFile = { id: string; label: string; filename: string };

/**
 * Small "open the source file" buttons (metainfo.yaml, rule, table): a click opens the file in an
 * editor beside the form, the next click closes it. The list comes from the host (existing files).
 */
export default function SourceFiles({ className }: { className?: string }) {
  const translations = useTranslations();
  const postMessage = usePostMessage();
  let files: SourceFile[] = [];
  try {
    const parsed: unknown = JSON.parse(translations.SourceFilesJson || '[]');
    if (Array.isArray(parsed)) files = parsed.filter(file => typeof file?.id === 'string' &&
      typeof file.label === 'string' && typeof file.filename === 'string');
  } catch { /* Missing or malformed optional source list. */ }
  if (!files.length) return null;
  return (
    <div className={`${styles.root} ${className ?? ''}`} role="group" aria-label={translations.SourceFilesLabel} data-source-files>
      {files.map(file => (
        <button key={file.id} type="button" className={styles.file} title={[file.filename, translations.SourceFileHint].filter(Boolean).join(' · ')}
          data-source-file={file.id}
          onClick={() => postMessage({ command: 'XpEditor.toggleSourceFile', payload: { file: file.id } })}>
          <Icon id="go-to-file" size={13} />
          <span className={styles.label}>{file.label}</span>
        </button>
      ))}
    </div>
  );
}
