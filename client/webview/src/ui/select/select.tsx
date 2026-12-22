import clsx from 'clsx';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from '~/hooks/use-translations';
import Badge from '../badge/badge';
import Icon from '../icon/icon';
import SelectItem from './select-item';
import styles from './select.module.scss';

type SelectProps<T> = {
  className?: string;
  position?: 'top' | 'bottom';
  items: { value: T; label?: string }[];
  placeholder?: React.ReactNode;
  autoFocus?: boolean;
  emptyListMessage?: React.ReactNode;
  searchLabel?: string;
  isSearchEnabled?: boolean;
  selectedMessageHandler?(selectedItemsCount: number): React.ReactNode;
  onSelect(selectedValue: T): void;
  onBlur?(): void;
} & (
  | {
      isMultiselect: true;
      selectedValue: T[];
    }
  | {
      isMultiselect?: false;
      selectedValue: T;
    }
);

function Select<T extends string>({
  className,
  selectedValue,
  position = 'bottom',
  items,
  placeholder,
  autoFocus,
  emptyListMessage,
  searchLabel,
  isSearchEnabled = false,
  isMultiselect = false,
  selectedMessageHandler,
  onSelect,
  onBlur
}: SelectProps<T>) {
  const translations = useTranslations();
  const chooseValue = placeholder ?? translations.SelectChooseValue ?? 'Choose value';
  const nothingFound = emptyListMessage ?? translations.SelectNothingFound ?? 'Nothing found';
  const searchChoices = searchLabel ?? translations.SelectSearchChoices ?? 'Search choices';
  const anchorRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [searchString, setSearchString] = useState('');
  const [isOpened, setIsOpened] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [selectedValues, setSelectedValues] = useState(selectedValue);
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = useId();
  const filteredItems = useMemo(() => searchString
    ? items.filter(({ value, label }) => (label ?? value).toLowerCase().includes(searchString.toLowerCase()))
    : items, [items, searchString]);

  useLayoutEffect(() => {
    if (!isOpened) return;
    const selected = filteredItems.findIndex(item => isMultiselect
      ? (selectedValue as T[]).includes(item.value) : item.value === selectedValue);
    setActiveIndex(Math.max(0, selected));
  }, [isOpened, searchString, items]); // Selection changes must not move a multiselect keyboard cursor.

  useLayoutEffect(() => {
    if (autoFocus) {
      setIsOpened(true);
      setIsFocused(true);
    }
  }, [autoFocus]);

  useLayoutEffect(() => {
    if (isOpened) {
      if (isSearchEnabled) searchRef.current?.focus({ preventScroll: true });
      else anchorRef.current?.focus({ preventScroll: true });
    } else {
      setSearchString('');
    }
    setSelectedValues(selectedValue);
  }, [isOpened, selectedValue]);

  useEffect(() => {
    const closeDropdown = (e: Event) => {
      if (e.target !== window && anchorRef.current?.contains(e.target as Node)) return;
      if (dropdownRef.current) {
        // If clicked inside of a dropdown
        if (e.target != window && dropdownRef.current.contains(e.target as HTMLElement)) {
          return;
        }
      }
      if (e.type === 'scroll' && e.target !== document && e.target !== window &&
        (!(e.target instanceof Element) || !e.target.contains(anchorRef.current))) return;
      setIsOpened(false);
      setIsFocused(false);
      onBlur?.();
    };

    document.addEventListener('mousedown', closeDropdown);

    if (isOpened) {
      document.addEventListener('scroll', closeDropdown, true);
      document.addEventListener('wheel', closeDropdown);
      window.addEventListener('resize', closeDropdown);
    }

    return () => {
      document.removeEventListener('mousedown', closeDropdown);
      document.removeEventListener('scroll', closeDropdown, true);
      document.removeEventListener('wheel', closeDropdown);
      window.removeEventListener('resize', closeDropdown);
    };
  }, [isMultiselect, isOpened, onBlur]);

  useLayoutEffect(() => {
    const anchorNode = anchorRef.current;
    const dropdownNode = dropdownRef.current;

    if (!isOpened || !dropdownNode || !anchorNode) {
      return;
    }

    const {
      top: anchorTop,
      left: anchorLeft,
      bottom: anchorBottom,
      width: anchorWidth,
      height: anchorHeight
    } = anchorNode.getBoundingClientRect();
    const { innerWidth: windowWidth, innerHeight: windowHeight } = window;
    const outlineWidth = 1;
    const maxDropdownHeight = 240;
    const autoPosition =
      Math.min(anchorTop, maxDropdownHeight) > windowHeight - anchorBottom ? 'top' : position;
    const maxHeight = Math.min(
      (autoPosition == 'top' ? anchorTop : windowHeight - anchorBottom) - outlineWidth,
      maxDropdownHeight
    );

    dropdownRef.current.style.minWidth = `${Math.min(anchorWidth, Math.max(0, windowWidth - 2))}px`;
    dropdownRef.current.style.maxHeight = `${maxHeight}px`;

    const { width: dropdownWidth, height: dropdownHeight } = dropdownNode.getBoundingClientRect();

    let deltaX = 0;
    let deltaY = 0;

    switch (autoPosition) {
      case 'top':
        deltaY -= dropdownHeight;
        break;
      case 'bottom':
        deltaY += anchorHeight;
        break;
    }

    const top = Math.max(0, Math.min(anchorTop + deltaY, windowHeight - dropdownHeight));
    const left = Math.max(0, Math.min(anchorLeft + deltaX, windowWidth - dropdownWidth));

    requestAnimationFrame(() => {
      if (dropdownRef.current) {
        dropdownRef.current.style.top = `${top}px`;
        dropdownRef.current.style.left = `${left}px`;
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorRef.current, dropdownRef.current, position, isOpened, searchString]);

  useLayoutEffect(() => {
    const dropdown = dropdownRef.current;
    const option = document.getElementById(`${listId}-${activeIndex}`);
    if (!isOpened || !dropdown || !option) return;
    // scrollIntoView also scrolls the document/ancestor panes. During autoFocus opening
    // that queued scroll closes the new selector via onBlur before an option can be chosen.
    // Keep keyboard scrolling local, after the dropdown's maximum height is applied.
    const bounds = dropdown.getBoundingClientRect();
    const item = option.getBoundingClientRect();
    if (item.top < bounds.top) dropdown.scrollTop -= bounds.top - item.top;
    else if (item.bottom > bounds.top + dropdown.clientHeight)
      dropdown.scrollTop += item.bottom - bounds.top - dropdown.clientHeight;
  }, [activeIndex, isOpened, listId, searchString]);

  const handleOpenToggle = () => {
    setIsFocused(!isOpened);
    setIsOpened(!isOpened);
  };

  const handleItemClick = (e: React.MouseEvent<HTMLLIElement>) => {
    selectValue(e.currentTarget.dataset.value as T);
  };

  const selectValue = (value: T) => {
    onSelect(value);
    if (!isMultiselect) {
      setIsOpened(false);
      setIsFocused(true);
      anchorRef.current?.focus({ preventScroll: true });
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const input = event.target instanceof HTMLInputElement;
    if (input && (event.key === ' ' || event.key === 'Home' || event.key === 'End')) return;
    if (event.key === 'Tab') { setIsOpened(false); return; }
    if (event.key === 'Escape') {
      if (!isOpened) return;
      event.preventDefault(); event.stopPropagation();
      setIsOpened(false); anchorRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!['Enter', ' ', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    if (!isOpened) { setIsFocused(true); setIsOpened(true); return; }
    if (event.key === 'Enter' || event.key === ' ') {
      if (filteredItems[activeIndex]) selectValue(filteredItems[activeIndex].value);
    } else if (event.key === 'Home') setActiveIndex(0);
    else if (event.key === 'End') setActiveIndex(Math.max(0, filteredItems.length - 1));
    else setActiveIndex(index => Math.max(0, Math.min(filteredItems.length - 1,
      index + (event.key === 'ArrowDown' ? 1 : -1))));
  };

  const handleItemMousedown = (e: React.MouseEvent) => {
    // Keep focus on the combobox/search input until click selects the option.
    // Otherwise the new blur handler removes a non-focusable <li> before click.
    e.preventDefault();
    if (!isMultiselect) {
      e.stopPropagation();
    }
  };

  const selectedLabel = useMemo(() => {
    if (isMultiselect) {
      if (!selectedValue.length) {
        return chooseValue;
      }
      return selectedMessageHandler
        ? selectedMessageHandler(selectedValue.length)
        : (selectedValue as T[]).map((value) => (
            <Badge key={value} className={styles.rootBadge}>
              {value}
            </Badge>
          ));
    }
    const selectedItem = items.find(({ value }) => value === selectedValue);
    if (!selectedItem) {
      return selectedValue || chooseValue;
    }
    return selectedItem.label ?? selectedItem.value;
  }, [items, selectedValue, chooseValue, isMultiselect, selectedMessageHandler]);

  const renderedSelectedItem =
    isSearchEnabled && isOpened ? (
      <div
        className={styles.rootSearchItem}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <Icon className={styles.rootSearchIcon} id="search" />
        <input
          ref={searchRef}
          aria-label={searchChoices}
          aria-controls={isOpened ? listId : undefined}
          aria-activedescendant={filteredItems[activeIndex] ? `${listId}-${activeIndex}` : undefined}
          className={styles.rootSearchInput}
          value={searchString}
          onChange={(e) => setSearchString(e.target.value)}
        />
      </div>
    ) : (
      <div className={styles.rootItem}>{selectedLabel}</div>
    );

  return (
    <>
      <div
        ref={anchorRef}
        tabIndex={0}
        role="combobox"
        aria-expanded={isOpened}
        aria-haspopup="listbox"
        aria-controls={isOpened ? listId : undefined}
        aria-activedescendant={isOpened && filteredItems[activeIndex] ? `${listId}-${activeIndex}` : undefined}
        className={clsx(styles.root, className, isFocused && styles.isFocused)}
        onClick={handleOpenToggle}
        onKeyDown={handleKeyDown}
        onFocus={() => setIsFocused(true)}
        onBlur={event => {
          if (event.currentTarget.contains(event.relatedTarget as Node) ||
            dropdownRef.current?.contains(event.relatedTarget as Node)) return;
          setIsOpened(false); setIsFocused(false); onBlur?.();
        }}
      >
        {renderedSelectedItem}
        <div className={styles.expandIcon}>
          <Icon id="chevron-down" />
        </div>
      </div>
      {isOpened &&
        createPortal(
          <div ref={dropdownRef} className={styles.dropdown}>
            <ul className={styles.items} id={listId} role="listbox" aria-multiselectable={isMultiselect || undefined}>
              {filteredItems.length == 0 && (
                <span className={styles.emptyListMessage}>{nothingFound}</span>
              )}
              {filteredItems.map(({ value, label }, index) => {
                const isSelected = isMultiselect
                  ? selectedValues.includes(value)
                  : value === selectedValues;
                return (
                  <SelectItem
                    key={value}
                    id={`${listId}-${index}`}
                    value={value}
                    label={label ?? value}
                    isSelected={isSelected}
                    isActive={index === activeIndex}
                    onMouseEnter={() => setActiveIndex(index)}
                    searchString={searchString}
                    onClick={handleItemClick}
                    onMouseDown={handleItemMousedown}
                  />
                );
              })}
            </ul>
          </div>,
          document.body
        )}
    </>
  );
}

export default Select;
