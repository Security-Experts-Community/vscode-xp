import clsx from 'clsx';
import { forwardRef } from 'react';
import { useTranslations } from '~/hooks/use-translations';
import ActionButton from '~/ui/action-button/action-button';
import Icon from '~/ui/icon/icon';
import styles from './interactive-item.module.scss';

interface CodeItemProps {
  label: string;
  link?: string;
  isDeprecated?: boolean;
  onRemove?(): void;
}

const InteractiveItem = forwardRef<HTMLDivElement, CodeItemProps>(
  ({ label, link, isDeprecated, onRemove }, ref) => {
    const translations = useTranslations();
    const openLabel = `${translations.OpenReference}: ${label}`;
    const removeLabel = `${translations.DeleteEntry}: ${label}`;
    return (
      <div ref={ref} key={label} className={clsx(styles.root, !!link && styles.withLink)}>
        {!!link && (
          <a className={styles.link} href={link} rel="noreferrer noopener" target="_blank"
            title={openLabel} aria-label={openLabel}>
            <span aria-hidden="true"><Icon id="link-external" /></span>
          </a>
        )}
        <span className={styles.label}>{label}</span>
        {isDeprecated && <span className={styles.deprecatedMessage}>[deprecated]</span>}
        {onRemove && (
          <ActionButton className={styles.deleteButton} iconId="close" onClick={onRemove}
            title={removeLabel} aria-label={removeLabel} />
        )}
      </div>
    );
  }
);

export default InteractiveItem;
