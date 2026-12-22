import clsx from 'clsx';
import { memo } from 'react';
import { useTranslations } from '~/hooks/use-translations';
import { useActions, useEditor } from '../../store';
import styles from './metadata.module.scss';

interface MetadataProps {
  className?: string;
}

function Metadata({ className }: MetadataProps) {
  const translations = useTranslations();
  const { data, profile, dateIssues } = useEditor();
  const { updateDate, validateDates } = useActions();

  return (
    <div className={clsx(styles.root, className)}>
      {profile.dates.map(key => {
        const field = key === 'Created' ? 'createdAt' : 'updatedAt';
        const error = dateIssues[key];
        const id = 'metadata-' + key;
        return <div key={key} className={styles.item}>
          <label htmlFor={id}>{translations[key]}</label>
          <input id={id} aria-label={translations[key]} className={styles.date}
            aria-invalid={!!error} aria-describedby={error ? id + '-error' : undefined}
            placeholder={translations.DateFormat} value={data[field]} onBlur={() => validateDates()}
            onChange={event => updateDate(field, event.target.value)} />
          {error && <span id={id + '-error'} className={styles.error} role="status">{translations[error]}</span>}
        </div>;
      })}
      {data.objectId && <div className={styles.item}><span>{translations.Id}</span><code>{data.objectId}</code></div>}
    </div>
  );
}

export default memo(Metadata);
