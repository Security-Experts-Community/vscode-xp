import { ContentFileAdmission } from '../../helpers/contentFileAdmission';
import * as fs from 'fs';
import * as path from 'path';
import { DateHelper } from '../../helpers/dateHelper';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { YamlHelper } from '../../helpers/yamlHelper';
import { XPObjectType } from '../../models/content/xpObjectType';
import { MetaInfo } from '../../models/metaInfo/metaInfo';
import { MetaInfoUpdater } from './metaInfoUpdater';
import { withContentWriteLock } from '../../helpers/resourceWriteCoordinator';
import { contentMutationMessage } from '../../helpers/contentMutationMessages';
import type { DataSource } from '../../models/metaInfo/dataSource';
import { MetadataEditorInputError, metadataDateFields, metadataDateChanges, validateMetadataDates,
  validateManualDependency } from './metadataEditorValidation';

const expertFields = {
  knowledgeHolders: 'KnowledgeHolders', usecases: 'Usecases', falsepositives: 'Falsepositives',
  improvements: 'Improvements', references: 'References'
} as const;

/** The owner, not a webview payload or ObjectId prefix, determines editable metadata. */
export function metadataProfile(kind: string) {
  const expert = kind === XPObjectType.Correlation || kind === XPObjectType.Enrichment;
  return {
    kind,
    generalFields: [
      ...(expert ? Object.keys(expertFields) : []),
      ...([XPObjectType.Normalization, XPObjectType.Correlation, XPObjectType.Enrichment, XPObjectType.Table].includes(kind as XPObjectType)
        ? ['contentLabels'] : []),
      ...(kind === XPObjectType.Macro ? ['tags'] : [])
    ],
    dataSources: expert,
    attacks: kind === XPObjectType.Correlation,
    macro: kind === XPObjectType.Macro
  };
}

const clone = <T>(value: T): T => structuredClone(value);
const own = (value: any, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const nonempty = (value: any) => Array.isArray(value) ? value.length > 0 : value !== '' && value != null;
const mapping = (value: any) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const editableSource = (source: DataSource | string): DataSource => typeof source === 'string'
  ? { Provider: source, EventID: [] } : source;
const sourceProjection = (sources: readonly (DataSource | string)[]) => sources.map(editableSource).map(({ Provider, EventID }) =>
  ({ Provider, EventID: (EventID || []).map(String) }));

const dateFields = metadataDateFields;
const manualTypes = {
  EventSources: 'ES', NormalizationRules: 'NF', CorrelationRules: 'CR', EnrichmentRules: 'ER',
  RulesFilters: 'RF', TabularLists: 'TL'
} as const;
type ManualCategory = keyof typeof manualTypes;
const manualByOwner: Partial<Record<XPObjectType, ManualCategory[]>> = {
  [XPObjectType.Normalization]: ['EventSources'],
  [XPObjectType.Correlation]: ['NormalizationRules', 'CorrelationRules', 'EnrichmentRules', 'RulesFilters', 'TabularLists'],
  [XPObjectType.Enrichment]: ['NormalizationRules', 'CorrelationRules', 'EnrichmentRules'],
  [XPObjectType.Macro]: ['NormalizationRules']
};
const manualPath = ['ContentRelations', 'Uses', 'SIEMKB', 'Manual'];
const dateContext = (raw: any, key: typeof dateFields[number]) => {
  if (own(mapping(raw.ExpertContext), key)) return raw.ExpertContext;
  if (own(raw, key)) return raw;
  if (raw.ExpertContext) return raw.ExpertContext;
  return [...Object.values(expertFields), 'DataSources', ...dateFields].some(field => own(raw, field)) ? raw : undefined;
};
const dateText = (value: unknown) => typeof value === 'string' ? value : undefined;
const dependencyRows = (value: unknown): Record<string, Record<string, string>> => Object.fromEntries(
  Object.entries(mapping(value)).map(([category, references]) => [category, Object.fromEntries(
    Object.entries(mapping(references)).filter(([, name]) => typeof name === 'string')
  )]).filter(([, references]) => Object.keys(references).length));

function safeMappingAt(root: any, keys: string[], create = false): Record<string, any> | undefined {
  let node = root;
  for (const key of keys) {
    if (!own(node, key)) {
      if (!create) return {};
      node[key] = {};
    }
    const child = node[key];
    if (!child || typeof child !== 'object' || Array.isArray(child) || child instanceof Date) return;
    node = child;
  }
  return node;
}

/** Metadata UI patches only its own fields. It must not run the correlation-oriented serializer. */
export class MetaInfoEditorDocument {
  public static state(raw: any, kind: string) {
    const data = mapping(raw), profile = metadataProfile(kind);
    const meta = MetaInfo.create(clone(data)).toObject();
    const expert = mapping(data.ExpertContext);
    const authors = data.ExpertContext ? expert.KnowledgeHolders : data.KnowledgeHolders;
    if (Array.isArray(authors) && authors.every(author => typeof author === 'string') &&
        !profile.generalFields.includes('knowledgeHolders')) profile.generalFields.push('knowledgeHolders');
    const dates = dateFields.filter(key => {
      const current = dateContext(data, key)?.[key];
      return typeof current === 'string' || (current == null && (profile.dataSources || own(expert, key) || own(data, key)) &&
        (!own(data, 'ExpertContext') || data.ExpertContext === expert));
    });
    const siemkb = data.ContentRelations?.Uses?.SIEMKB;
    const manualCategories = (manualByOwner[kind as XPObjectType] || []).filter(category =>
      safeMappingAt(data, [...manualPath, category]) !== undefined);
    const filter = data.Filter || data.ExpertContext?.Filter || {};
    const readOnly: Record<string, unknown> = {};
    const keys = kind === XPObjectType.Normalization ? ['EventDescriptions', 'EventCategories']
      : kind === XPObjectType.Aggregation ? ['EventDescriptions']
      : kind === XPObjectType.Table ? ['Whitelisting', 'Declarations'] : [];
    for (const key of keys) if (own(data, key)) readOnly[key] = data[key];
    return {
      profile: { ...profile, dates, manualCategories: manualCategories.map(category => ({ category, prefix: `PT-${manualTypes[category]}-` })) },
      metaInfo: {
        ...meta,
        Created: dateText(dateContext(data, 'Created')?.Created),
        Updated: dateText(dateContext(data, 'Updated')?.Updated),
        DataSources: (meta.DataSources as (DataSource | string)[]).map(editableSource),
        ContentLabels: data.ContentLabels || [], Tags: data.Tags || [],
        Filter: filter,
        Args: data.Args || {},
        readOnly,
        dependencies: dependencyRows(siemkb?.Auto),
        manualDependencies: dependencyRows(siemkb?.Manual)
      }
    };
  }

  public static apply(raw: any, fields: any, kind: string, editorForm = false): any {
    const result = clone(mapping(raw));
    const supplied = mapping(fields);
    const { metaInfo: baseline, profile: formProfile } = this.state(result, kind);
    const profile = editorForm ? formProfile : metadataProfile(kind);
    const equal = (left: any, right: any) => JSON.stringify(left) === JSON.stringify(right);
    const put = (target: any, key: string, value: any) => {
      // A missing optional field remains missing on an untouched form.
      if (own(target, key) || nonempty(value)) target[key] = value;
    };
    const stringList = (value: any, name: string): string[] => {
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string'))
        throw new Error(`Invalid metadata list: ${name}`);
      return value.map(item => item.trim()).filter(Boolean);
    };
    const expertPatch: Record<string, any> = {};
    for (const [field, yamlKey] of Object.entries(expertFields)) {
      if (profile.generalFields.includes(field) && own(supplied, yamlKey) &&
          !equal(supplied[yamlKey], baseline[yamlKey] || []))
        expertPatch[yamlKey] = stringList(supplied[yamlKey], yamlKey);
    }
    if (profile.dataSources && own(supplied, 'DataSources')) {
      if (!Array.isArray(supplied.DataSources)) throw new Error('Invalid metadata list: DataSources');
      if (!equal(sourceProjection(supplied.DataSources), sourceProjection(baseline.DataSources)))
        expertPatch.DataSources = supplied.DataSources.map(editableSource);
    }
    if (profile.attacks && own(supplied, 'ATTACK') && !equal(supplied.ATTACK, baseline.ATTACK))
      expertPatch.ATTACK = supplied.ATTACK;
    // Reuse existing semantic validation; never serialize its unrestricted model.
    const model = MetaInfo.create(clone(result));
    const originalSources: (DataSource | string)[] = model.getDataSources();
    const validated = new MetaInfoUpdater().update(model, expertPatch);
    const legacyExpert = !result.ExpertContext && [...Object.values(expertFields), 'DataSources'].some(key => own(result, key));
    for (const key of Object.values(expertFields)) {
      if (!own(expertPatch, key)) continue;
      if (result.ExpertContext) put(result.ExpertContext, key, expertPatch[key]);
      else if (legacyExpert) put(result, key, expertPatch[key]);
      else if (nonempty(expertPatch[key])) (result.ExpertContext ||= {})[key] = expertPatch[key];
    }
    if (own(expertPatch, 'DataSources')) {
      const requested = validated.getDataSources();
      const sources = requested.map(source => {
        const existing = originalSources.filter(item => editableSource(item).Provider === source.Provider);
        const legacy = existing.filter(item => typeof item === 'string');
        const rows = existing.filter((item): item is DataSource => typeof item !== 'string');
        if (legacy.length && !source.EventID?.length) {
          const typedRows = requested.filter(item => item.Provider === source.Provider && item.EventID?.length);
          if (typedRows.length < rows.length || rows.some(item => !item.EventID?.length)) throw new Error(contentMutationMessage(
            'В списке есть разные источники с одинаковым именем. Уточните имя источника в metainfo.yaml.',
            'Different data sources have the same name. Clarify the source name in metainfo.yaml.'));
          return legacy[0];
        }
        const unchanged = rows.find(row => equal(sourceProjection([row]), sourceProjection([source])));
        if (unchanged) return unchanged;
        return { ...rows[0], ...source, EventID: source.EventID?.map(id =>
          typeof id === 'string' && /^(0|[1-9]\d*)$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : id) };
      });
      const target = result.ExpertContext && (own(result.ExpertContext, 'DataSources') || !own(result, 'DataSources'))
        ? result.ExpertContext : legacyExpert || own(result, 'DataSources') ? result : undefined;
      if (target) put(target, 'DataSources', sources);
      else if (sources.length) (result.ExpertContext ||= {}).DataSources = sources;
    }
    if (own(expertPatch, 'ATTACK')) {
      const attacks: Record<string, string[]> = {};
      for (const attack of validated.getAttacks())
        attacks[attack.Tactic] = [...(attacks[attack.Tactic] || []), ...attack.Techniques];
      const existing = result.ContentRelations?.Implements?.ATTACK;
      if (Object.keys(attacks).length) {
        if (!existing && own(result, 'ATTACK')) result.ATTACK = attacks;
        else ((result.ContentRelations ||= {}).Implements ||= {}).ATTACK = attacks;
      } else {
        delete result.ContentRelations?.Implements?.ATTACK;
        delete result.ATTACK;
      }
    }
    for (const [field, key] of [['contentLabels', 'ContentLabels'], ['tags', 'Tags']])
      if (profile.generalFields.includes(field) && own(supplied, key) && !equal(supplied[key], baseline[key]))
        put(result, key, stringList(supplied[key], key));
    if (profile.macro) {
      const target = result.Filter || result.ExpertContext?.Filter || {};
      if (own(supplied, 'Filter')) {
        const patch = mapping(supplied.Filter);
        for (const key of ['Name', 'Description']) {
          if (!own(patch, key)) continue;
          for (const language of ['ru', 'en']) if (own(mapping(patch[key]), language)) {
            if (typeof patch[key][language] !== 'string') throw new Error(`Invalid Filter.${key}.${language}`);
            if (own(mapping(target[key]), language) || nonempty(patch[key][language]))
              (target[key] ||= {})[language] = patch[key][language];
          }
        }
        if (own(patch, 'UseAsEventName')) {
          if (typeof patch.UseAsEventName !== 'boolean') throw new Error('Invalid Filter.UseAsEventName');
          if (own(target, 'UseAsEventName') || patch.UseAsEventName) target.UseAsEventName = patch.UseAsEventName;
        }
        if (!result.Filter && !result.ExpertContext?.Filter && Object.keys(target).length) result.Filter = target;
      }
      // Argument definitions belong to the filter signature. Edit their labels, not the signature.
      for (const [name, argument] of Object.entries(mapping(supplied.Args))) {
        if (!own(mapping(result.Args), name)) continue;
        const labels = mapping(mapping(argument).Name);
        for (const language of ['ru', 'en']) if (own(labels, language)) {
          if (typeof labels[language] !== 'string') throw new Error(`Invalid Args.${name}.Name.${language}`);
          if (own(mapping(result.Args[name].Name), language) || nonempty(labels[language]))
            (result.Args[name].Name ||= {})[language] = labels[language];
        }
      }
    }
    if (editorForm) {
      const dates = Object.fromEntries(formProfile.dates.filter(key => own(supplied, key)).map(key => [key, supplied[key]]));
      const [issue] = validateMetadataDates(baseline, dates);
      if (issue) throw new MetadataEditorInputError(issue);
      for (const key of metadataDateChanges(baseline, dates)) {
        const target = dateContext(result, key) ?? (result.ExpertContext = {});
        target[key] = supplied[key];
      }
      if (own(supplied, 'ManualDependencyAdditions')) this.addManualDependencies(result, supplied.ManualDependencyAdditions,
        formProfile.manualCategories.map(({ category }) => category));
    }
    return result;
  }

  private static addManualDependencies(result: any, additions: unknown, categories: ManualCategory[]): void {
    const unsupported = () => new MetadataEditorInputError({ field: 'category', code: 'DependencyTypeUnavailable' });
    if (!Array.isArray(additions)) throw unsupported();
    for (const input of additions) {
      const { category, objectId, name } = mapping(input);
      if (!categories.includes(category)) throw unsupported();
      const auto = safeMappingAt(result, [...manualPath.slice(0, -1), 'Auto', category]);
      const manual = safeMappingAt(result, [...manualPath, category], true);
      if (!manual) throw unsupported();
      const issue = validateManualDependency({ objectId, name }, {
        prefix: `PT-${manualTypes[category as ManualCategory]}-`, ownerId: result.ObjectId, allowExistingMatch: true,
        existingName: typeof objectId === 'string' && own(manual, objectId) ? manual[objectId] : undefined,
        automaticName: typeof objectId === 'string' && auto && own(auto, objectId) ? auto[objectId] : undefined
      });
      if (issue) throw new MetadataEditorInputError({ ...issue, dependencyId: typeof objectId === 'string' ? objectId : undefined });
      manual[objectId] = name;
    }
  }

  public static async save(directory: string, fields: any, kind: string, expectedBytes?: Buffer, assertCanSave?: () => void, admission?: ContentFileAdmission, editorForm = false): Promise<string> {
    return withContentWriteLock(directory, async () => {
    assertCanSave?.();
    const file = path.join(directory, MetaInfo.METAINFO_FILENAME);
    const existed = fs.existsSync(file);
    const current = existed ? await FileSystemHelper.readContentFile(file) : '';
    if (expectedBytes !== undefined && (!existed || !Buffer.from(current, 'utf8').equals(expectedBytes)))
      throw new Error('metainfo.yaml changed since the preview; re-read before saving.');
    const raw = current ? YamlHelper.parse(current) : {};
    const updated = this.apply(raw, fields, kind, editorForm);
    if (JSON.stringify(raw || {}) === JSON.stringify(updated)) {
      admission?.plan(file, existed ? Buffer.from(current, 'utf8') : undefined, Buffer.from(current, 'utf8'));
      await FileSystemHelper.writeContentFileIfChanged(file, current, { bytes: existed ? Buffer.from(current, 'utf8') : undefined });
      return current;
    }
    // Maintain existing dates, but do not invent ExpertContext/Created for other content types.
    const context = updated.ExpertContext || updated;
    if (!editorForm && own(context, 'Updated')) context.Updated = DateHelper.dateToString(new Date());
    const yaml = current ? YamlHelper.patchPreservingComments(updated, current, 'metadata')
      : await YamlHelper.stringify(updated);
    admission?.plan(file, existed ? Buffer.from(current, 'utf8') : undefined, Buffer.from(yaml, 'utf8'));
    await FileSystemHelper.writeContentFileIfChanged(file, yaml, { bytes: existed ? Buffer.from(current, 'utf8') : undefined });
    return yaml;
    });
  }
}
