import { VscodeButton } from '@vscode-elements/react-elements';
import clsx from 'clsx';
import styles from './button.module.scss';

interface ButtonProps extends React.PropsWithChildren {
  className?: string;
  variant?: 'primary' | 'secondary';
  isDisabled?: boolean;
  onClick?(): void;
  title?: string;
  isEditorSave?: boolean;
}

function Button({ children, className, variant = 'primary', isDisabled, onClick, title, isEditorSave }: ButtonProps) {
  const isSecondary = variant == 'secondary';

  return (
    <VscodeButton
      className={clsx(styles.root, className)}
      secondary={isSecondary}
      disabled={isDisabled}
      title={title}
      data-editor-save={isEditorSave ? '' : undefined}
      onClick={isDisabled ? undefined : onClick}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        if (!isDisabled && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey)
          event.currentTarget.click();
      }}
    >
      {children}
    </VscodeButton>
  );
}

export default Button;
