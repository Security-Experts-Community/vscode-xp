import { memo } from 'react';
import { useTranslations } from '~/hooks/use-translations';
import Subheader from '~/ui/subheader/subheader';
import SettingBox from '~/ui/setting-box/setting-box';
import Checkbox from '~/ui/checkbox/checkbox';
import Textfield from '~/ui/textfield/textfield';
import Textarea from '~/ui/textarea/textarea';
import { MetaInfo, StringArrayKeys } from '~/types';
import { useActions, useEditor } from '../../store';
import SettingsGroup from './general-settings-group';
import styles from './general-settings.module.scss';

function MetadataValue({ value, label }: { value: unknown; label(key: string): string }) {
  if (Array.isArray(value)) return value.length ? <ul className={styles.values}>
    {value.map((item, index) => <li key={index}><MetadataValue value={item} label={label} /></li>)}
  </ul> : <span className={styles.empty}>-</span>;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    return entries.length ? <dl className={styles.properties}>
      {entries.map(([key, item]) => <div key={key}>
        <dt>{label(key)}</dt>
        <dd><MetadataValue value={item} label={label} /></dd>
      </div>)}
    </dl> : <span className={styles.empty}>-</span>;
  }
  return value == null || value === '' ? <span className={styles.empty}>-</span> : <code>{String(value)}</code>;
}

function GeneralSettings() {
  const translations = useTranslations();
  const { data, profile } = useEditor();
  const { updateFilterText, updateFilterEventName, updateArgumentName } = useActions();
  const metadataLabel = (key: string) => {
    if (key === 'Criteria') return translations.Criteria;
    if (key === 'LocalizationId') return translations.LocalizationId;
    if (key === 'raws') return translations.RawEvents;
    return key.replace(/_/g, ' ').replace(/^Level(\d+)$/, 'Level $1');
  };
  const groups: { field: StringArrayKeys<MetaInfo>; title: string; multiline?: boolean }[] = [
    { field: 'knowledgeHolders', title: translations.KnowledgeHolders },
    { field: 'falsepositives', title: translations.Falsepositives, multiline: true },
    { field: 'improvements', title: translations.Improvements, multiline: true },
    { field: 'references', title: translations.References },
    { field: 'usecases', title: translations.Usecases, multiline: true },
    { field: 'contentLabels', title: translations.ContentLabels },
    { field: 'tags', title: translations.Tags }
  ];

  return (
    <div className={styles.root}>
      <div className={styles.content}>
        <Subheader>{translations.GeneralTab}</Subheader>
        {profile.macro && <>
          <Subheader>{translations.InlineLocalization}</Subheader>
          {(['Name', 'Description'] as const).map(field => <SettingBox key={field}>
            <h3>{field === 'Name' ? translations.FilterName : translations.FilterDescription}</h3>
            <div className={styles.languages}>
              {(['ru', 'en'] as const).map(language => <label key={language}>
                <span>{language.toUpperCase()}</span>
                <Textarea value={data.filter[field]?.[language] || ''} minRows={field === 'Description' ? 2 : 1} hideNewLineIcon
                  onChange={value => updateFilterText(field, language, value)} />
              </label>)}
            </div>
          </SettingBox>)}
          <SettingBox>
            <Checkbox label={translations.UseAsEventName} isChecked={data.filter.UseAsEventName || false}
              onChange={updateFilterEventName} />
          </SettingBox>
        </>}
        {groups.filter(group => profile.generalFields.includes(group.field)).map(group =>
          <SettingsGroup key={group.field} title={group.title} dataField={group.field} isMultiline={group.multiline} />)}
        {profile.macro && Object.keys(data.args).length > 0 && <>
          <Subheader>{translations.Arguments}</Subheader>
          {Object.entries(data.args).map(([name, argument]) => <SettingBox key={name}>
            <h3><code>{name}</code> {argument.Type && <small>({argument.Type})</small>}</h3>
            <div className={styles.languages}>
              {(['ru', 'en'] as const).map(language => <label key={language}>
                <span>{language.toUpperCase()}</span>
                <Textfield value={argument.Name?.[language] || ''}
                  onChange={value => updateArgumentName(name, language, value)} />
              </label>)}
            </div>
          </SettingBox>)}
        </>}
        {Object.entries(data.readOnly).map(([key, value]) => <SettingBox key={key}>
          <details>
            <summary>{key === 'EventDescriptions' ? translations.LocalizationCriteria
              : key === 'EventCategories' ? translations.EventCategories : key} <small>({translations.ReadOnly})</small></summary>
            <div className={styles.readOnly}><MetadataValue value={value} label={metadataLabel} /></div>
          </details>
        </SettingBox>)}
      </div>
    </div>
  );
}

export default memo(GeneralSettings);
