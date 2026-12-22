import clsx from 'clsx';
import { forwardRef } from 'react';
import styles from './editable.module.scss';

interface EditableProps {
  className?: string;
  value: string;
  searchString?: string;
  isInvalid?: boolean;
  onChange(value: string): void;
}

// A native controlled input preserves selections, IME and mid-token edits. The former
// contenteditable rebuilt text nodes and moved the caret on every space/prop update.
const Editable = forwardRef<HTMLInputElement, EditableProps>(
  ({ className, value, searchString, isInvalid = false, onChange }, ref) => (
    <input ref={ref} type="text" value={value}
      className={clsx(styles.root, className, isInvalid && styles.isInvalid)}
      aria-invalid={isInvalid} spellCheck={false}
      title={value}
      data-search-match={!!searchString && value.toLowerCase().includes(searchString.toLowerCase())}
      onChange={event => onChange(event.target.value)} />
  )
);

export default Editable;
