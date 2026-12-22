import type { FormEvent } from 'react';
import { usePostMessage } from '~/hooks/use-post-message';
import { useTranslations } from '~/hooks/use-translations';
import { MetaInfoDependency } from '~/types';
import ActionButton from '~/ui/action-button/action-button';
import CodeSpan from '~/ui/code-span/code-span';
import SettingBox from '~/ui/setting-box/setting-box';
import Subheader from '~/ui/subheader/subheader';
import { useActions, useEditor } from '../../store';
import styles from './dependencies.module.scss';

const rowsOf = (dependencies: Record<string, Record<string, string>>) => Object.entries(dependencies).flatMap(
  ([category, entries]) => Object.entries(entries).map(([objectId, name]) => ({ category, objectId, name })));

function Dependencies() {
  const translations = useTranslations();
  const postMessage = usePostMessage();
  const { data, profile, dependencyInput, dependencyIssue, savedDependencyIds, saving } = useEditor();
  const { addManualDependency, removeManualDependency, updateDependencyInput } = useActions();
  const { category, objectId, name } = dependencyInput;
  const categories = profile.manualCategories;
  const selected = categories.find(item => item.category === category) ?? categories[0];
  const automatic = rowsOf(data.dependencies);
  const manual = [...rowsOf(data.manualDependencies), ...data.manualDependencyAdditions];
  const inputError = (field: keyof MetaInfoDependency) =>
    dependencyIssue?.field === field && !dependencyIssue.dependencyId ? dependencyIssue.code : undefined;
  const fieldAttributes = (field: keyof MetaInfoDependency) => ({
    'aria-invalid': !!inputError(field),
    'aria-describedby': inputError(field) ? 'manual-dependency-' + field + '-error' : undefined
  });
  const fieldError = (field: keyof MetaInfoDependency) => {
    const code = inputError(field);
    return code && <span id={'manual-dependency-' + field + '-error'} className={styles.error} role="status">{translations[code]}</span>;
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    addManualDependency();
  };

  const renderRows = (rows: readonly MetaInfoDependency[], manualMode = false) => {
    const sections = new Map<string, MetaInfoDependency[]>();
    for (const row of rows) {
      if (!sections.has(row.category)) sections.set(row.category, []);
      sections.get(row.category)?.push(row);
    }
    return [...sections].map(([section, entries]) => <SettingBox key={section} className={styles.section}>
      <h3>{section}</h3>
      <ul className={styles.dependencies}>
        {entries.map(entry => <li key={entry.objectId} className={styles.dependency} data-dependency-id={entry.objectId}>
          <CodeSpan>{entry.objectId}</CodeSpan>
          <button type="button" className={styles.dependencyLink}
            onClick={() => postMessage({ command: 'MetaInfoEditor.openFileByObjectId', payload: { objectId: entry.objectId, name: entry.name } })}>
            {entry.name}
          </button>
          {manualMode && !savedDependencyIds.includes(entry.objectId) &&
            data.manualDependencyAdditions.some(row => row.objectId === entry.objectId) &&
            <ActionButton iconId="trash" isDisabled={saving} title={translations.Delete}
              aria-label={translations.Delete + ' ' + entry.name} onClick={() => removeManualDependency(entry.objectId)} />}
          {manualMode && dependencyIssue?.dependencyId === entry.objectId &&
            <span className={styles.rowError} role="status">{translations[dependencyIssue.code]}</span>}
        </li>)}
      </ul>
    </SettingBox>);
  };

  return (
    <div className={styles.root}>
      <div className={styles.content}>
        {!!automatic.length && <>
          <Subheader>{translations.AutomaticDependencies}</Subheader>
          {renderRows(automatic)}
        </>}
        {(!!manual.length || selected) && <>
          <Subheader>{translations.ManualDependencies}</Subheader>
          {selected && <SettingBox>
            <form className={styles.addForm} onSubmit={add} data-manual-dependency-form noValidate>
              <label>{translations.DependencyCategory}
                <select data-dependency-category value={selected.category} {...fieldAttributes('category')}
                  onChange={event => updateDependencyInput({ category: event.target.value })}>
                  {categories.map(option => <option key={option.category}>{option.category}</option>)}
                </select>
                {fieldError('category')}
              </label>
              <label>{translations.Id}
                <input data-dependency-object-id value={objectId} placeholder={selected.prefix} {...fieldAttributes('objectId')}
                  onChange={event => updateDependencyInput({ objectId: event.target.value })} required />
                {fieldError('objectId')}
              </label>
              <label>{translations.DependencyName}
                <input data-dependency-name value={name} maxLength={200} {...fieldAttributes('name')}
                  onChange={event => updateDependencyInput({ name: event.target.value })} required />
                {fieldError('name')}
              </label>
              <div className={styles.actions}>
                <button type="button" className={styles.findButton} data-dependency-find
                  onClick={() => postMessage({ command: 'MetaInfoEditor.pickDependency',
                    payload: { category: selected.category, query: name, previousId: objectId } })}>
                  {translations.FindDependency}
                </button>
                <button type="submit">{translations.Add}</button>
              </div>
            </form>
          </SettingBox>}
          {renderRows(manual, true)}
        </>}
      </div>
    </div>
  );
}

export default Dependencies;
