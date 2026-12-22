import clsx from 'clsx';
import { useHighlightedString } from '~/hooks/use-highlighted-string';
import styles from './select.module.scss';

interface SelectItemProps {
  id: string;
  value: string;
  label: string;
  isSelected: boolean;
  isActive: boolean;
  onMouseEnter(): void;
  searchString?: string;
  onClick(e: React.MouseEvent): void;
  onMouseDown(e: React.MouseEvent): void;
}

function SelectItem({
  id,
  label,
  value,
  isSelected,
  isActive,
  onMouseEnter,
  searchString,
  onClick,
  onMouseDown
}: SelectItemProps) {
  return (
    <li
      id={id}
      role="option"
      title={label}
      aria-selected={isSelected}
      className={clsx(styles.item, isSelected && styles.isSelected, isActive && styles.isActive)}
      data-value={value}
      onClick={onClick}
      onMouseDown={onMouseDown}
      onMouseEnter={onMouseEnter}
    >
      <span>{useHighlightedString(label, searchString?.toLowerCase())}</span>
    </li>
  );
}

export default SelectItem;
