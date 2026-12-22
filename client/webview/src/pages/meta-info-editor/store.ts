import { proxy, snapshot, useSnapshot } from 'valtio';
import {
  MetaInfo,
  MetaInfoAttack,
  MetaInfoAttackData,
  MetaInfoDataSource,
  MetaInfoDependency,
  MetaInfoDto,
  MetadataProfile,
  StateErrors,
  StringArrayKeys
} from '~/types';
import { isObjectEmpty } from '~/utils';
import { validation } from './store.validation';
import { validateMetadataDates, validateManualDependency, type MetadataDateField, type MetadataValidationIssue,
  type MetadataValidationCode } from '../../../../src/views/metaInfo/metadataEditorValidation';

let MITRE_ATTACK_DATA: MetaInfoAttackData;
let MITRE_ATTACK_REQUEST: Promise<boolean> | undefined;

const DEFAULT_FIELD_VALUE = '';
export const DATA_SOURCE_PROVIDERS = [
  'Microsoft-Windows-Security-Auditing',
  'Microsoft-Windows-System',
  'Microsoft-Windows-Application',
  'Microsoft-Windows-Sysmon',
  'Microsoft-Windows-PowerShell',
  'Microsoft-Windows-IIS',
  'Microsoft-Windows-IIS-Configuration',
  'Microsoft-Windows-WMI-Activity',
  'Microsoft-Windows-Kerberos-Key-Distribution-Center',
  'Microsoft-Windows-Bits-Client',
  'Microsoft-Windows-ActiveDirectory_DomainService',
  'Microsoft-Windows-Directory-Services-SAM',
  'Microsoft-Windows-TerminalServices-RemoteConnectionManager',
  'Microsoft-Windows-RemoteDesktopServices-RdpCoreTS',
  'Microsoft-Windows-WinRM',
  'Microsoft-Windows-SMBClient',
  'Microsoft-Windows-DNS-Server-Service',
  'Microsoft-Windows-CAPI2',
  'Microsoft-Windows-TaskScheduler',
  'Microsoft-Windows-Hyper-V-Compute',
  'Microsoft-Windows-Hyper-V-Config',
  'Microsoft-Windows-Hyper-V-Guest-Drivers',
  'Microsoft-Windows-Hyper-V-Hypervisor',
  'Microsoft-Windows-Hyper-V-StorageVSP',
  'Microsoft-Windows-Hyper-V-VID',
  'Microsoft-Windows-Hyper-V-VMMS',
  'Microsoft-Windows-Hyper-V-Worker',
  'Microsoft-Windows-Hyper-V-VMSP',
  'MSExchange CmdletLogs',
  'NETLOGON',
  'User32',
  'PostgreSQL',
  'MySQL',
  'Oracle',
  'MSSQL',
  'Unix',
  'auditd',
  'syslog',
  'MacOS'
];

export type State = {
  data: MetaInfo;
  profile: MetadataProfile;
  availableProviders: string[];
  availableTactics: string[];
  author: string;
  dependencyInput: MetaInfoDependency;
  dependencyIssue?: MetadataValidationIssue;
  dateIssues: Partial<Record<MetadataDateField, MetadataValidationCode>>;
  saving: boolean;
  savedDependencyIds: string[];
  errors: {
    general: StateErrors;
  };
  isMitreAttackDataLoaded: boolean;
  isMitreAttackDataLoading: boolean;
  mitreAttackDataError: string;
  isGeneralEditorValid: boolean;
  isEditorValid: boolean;
};

export const { translations } = window.__webview;

export const defaultErrors = {
  // Errors in the general settings
  general: {}
};

const emptyDependency = (category = ''): MetaInfoDependency => ({ category, objectId: '', name: '' });
let savingDependencyIds: string[] = [];
type DateDraft = Pick<MetaInfoDto, 'Created' | 'Updated'>;
let savedDates: DateDraft = {};
let savingDates: DateDraft = {};

const editableDates = (): DateDraft => ({
  ...(state.profile.dates.includes('Created') ? { Created: state.data.createdAt } : {}),
  ...(state.profile.dates.includes('Updated') ? { Updated: state.data.updatedAt } : {})
});

export const state = proxy<State>({
  data: {} as MetaInfo,
  profile: { kind: '', generalFields: [], dataSources: false, attacks: false, macro: false, dates: [], manualCategories: [] },
  author: '',
  dependencyInput: emptyDependency(),
  dateIssues: {},
  saving: false,
  savedDependencyIds: [],
  errors: structuredClone(defaultErrors),
  isMitreAttackDataLoaded: false,
  isMitreAttackDataLoading: false,
  mitreAttackDataError: '',
  get availableProviders(): string[] {
    return DATA_SOURCE_PROVIDERS.filter(
      (provider) => !state.data.dataSources.some(({ Provider }) => Provider === provider)
    );
  },
  get availableTactics(): string[] {
    return state.isMitreAttackDataLoaded
      ? actions
          .getMitreAttackData()
          .phases.filter((tactic) => !state.data.attacks.some(({ Tactic }) => Tactic === tactic))
      : [];
  },
  get isGeneralEditorValid(): boolean {
    return isObjectEmpty(state.errors.general);
  },
  get isEditorValid(): boolean {
    return state.isGeneralEditorValid;
  }
});

export const actions = {
  updateFilterText(field: 'Name' | 'Description', language: 'ru' | 'en', value: string) {
    (state.data.filter[field] ||= {})[language] = value;
  },

  updateFilterEventName(value: boolean) {
    state.data.filter.UseAsEventName = value;
  },

  updateArgumentName(name: string, language: 'ru' | 'en', value: string) {
    (state.data.args[name].Name ||= {})[language] = value;
  },

  addFieldValue(dataField: StringArrayKeys<MetaInfo>) {
    const value = DEFAULT_FIELD_VALUE;
    const valueIndex = state.data[dataField].push(value) - 1;
    validation.validateRequiredField(`${dataField}/${valueIndex}`, value);
  },

  updateFieldValue(dataField: StringArrayKeys<MetaInfo>, valueIndex: number, value: string) {
    state.data[dataField][valueIndex] = value;
    validation.validateRequiredField(`${dataField}/${valueIndex}`, value);
  },

  deleteFieldValue(dataField: StringArrayKeys<MetaInfo>, valueIndex: number) {
    state.data[dataField].splice(valueIndex, 1);
    validation.validateDataFieldErrors(dataField);
  },

  setAuthor(author: string) {
    state.author = author;
  },

  setData(data: MetaInfoDto, profile?: MetadataProfile) {
    if (profile) state.profile = profile;
    state.data.name = data.Name;
    state.data.createdAt = data.Created || '';
    state.data.updatedAt = data.Updated || '';
    state.data.objectId = data.ObjectId;
    state.data.usecases = data.Usecases || [];
    state.data.knowledgeHolders = data.KnowledgeHolders || [];
    state.data.falsepositives = data.Falsepositives || [];
    state.data.improvements = data.Improvements || [];
    state.data.references = data.References || [];
    state.data.contentLabels = data.ContentLabels || [];
    state.data.tags = data.Tags || [];
    state.data.filter = data.Filter || {};
    state.data.args = data.Args || {};
    state.data.readOnly = data.readOnly || {};
    state.data.dataSources = (data.DataSources || []).map(({ Provider, EventID }) => ({
      Provider,
      EventID: (EventID || []).map(String)
    }));
    state.data.attacks = data.ATTACK || [];
    state.data.dependencies = data.dependencies || {};
    state.data.manualDependencies = data.manualDependencies || {};
    state.data.manualDependencyAdditions = [];
    state.dependencyInput = emptyDependency(state.profile.manualCategories[0]?.category);
    state.dependencyIssue = undefined;
    state.dateIssues = {};
    savedDates = editableDates();
    savingDates = {};
    state.saving = false;
    state.savedDependencyIds = [];
    savingDependencyIds = [];
    validation.validateAll();
  },

  getData(): MetaInfoDto {
    const data = snapshot(state.data);
    const result: MetaInfoDto = {
      Name: data.name,
      ObjectId: data.objectId
    };
    if (state.profile.dates.includes('Created')) result.Created = data.createdAt;
    if (state.profile.dates.includes('Updated')) result.Updated = data.updatedAt;
    const additions = data.manualDependencyAdditions.filter(row => !state.savedDependencyIds.includes(row.objectId));
    if (additions.length) result.ManualDependencyAdditions = additions.map(row => ({ ...row }));
    const keys = { usecases: 'Usecases', knowledgeHolders: 'KnowledgeHolders', falsepositives: 'Falsepositives',
      improvements: 'Improvements', references: 'References', contentLabels: 'ContentLabels', tags: 'Tags' } as const;
    for (const [field, key] of Object.entries(keys))
      if (state.profile.generalFields.includes(field)) result[key] = [...data[field as keyof typeof keys]];
    if (state.profile.dataSources) result.DataSources = [...data.dataSources] as MetaInfoDataSource[];
    if (state.profile.attacks) result.ATTACK = [...data.attacks] as MetaInfoAttack[];
    if (state.profile.macro) {
      result.Filter = structuredClone(data.filter);
      result.Args = structuredClone(data.args);
    }
    return result;
  },

  updateDate(field: 'createdAt' | 'updatedAt', value: string) {
    state.data[field] = value;
    if (!isObjectEmpty(state.dateIssues)) actions.validateDates();
  },

  validateDates(): boolean {
    const issues = validateMetadataDates(savedDates, editableDates());
    state.dateIssues = Object.fromEntries(issues.map(({ field, code }) => [field, code]));
    return issues.length === 0;
  },

  updateDependencyInput(patch: Partial<MetaInfoDependency>) {
    Object.assign(state.dependencyInput, patch);
    if (!state.dependencyIssue?.dependencyId) state.dependencyIssue = undefined;
  },

  addManualDependency(requireInput = true): boolean {
    const { category, objectId: rawId, name: rawName } = state.dependencyInput;
    const objectId = rawId.trim(), name = rawName.trim();
    if (!requireInput && !objectId && !name) {
      if (!state.dependencyIssue?.dependencyId) state.dependencyIssue = undefined;
      return true;
    }
    const prefix = state.profile.manualCategories.find(option => option.category === category)?.prefix;
    const issue = validateManualDependency({ objectId, name }, {
      prefix, ownerId: state.data.objectId, automaticName: state.data.dependencies[category]?.[objectId],
      existingName: state.data.manualDependencies[category]?.[objectId] ??
        state.data.manualDependencyAdditions.find(row => row.objectId === objectId)?.name
    });
    if (issue) {
      state.dependencyIssue = issue;
      return false;
    }
    state.data.manualDependencyAdditions.push({ category, objectId, name });
    state.dependencyInput = emptyDependency(category);
    state.dependencyIssue = undefined;
    return true;
  },

  removeManualDependency(objectId: string) {
    if (state.saving || state.savedDependencyIds.includes(objectId)) return;
    const index = state.data.manualDependencyAdditions.findIndex(row => row.objectId === objectId);
    if (index >= 0) state.data.manualDependencyAdditions.splice(index, 1);
    if (state.dependencyIssue?.dependencyId === objectId) state.dependencyIssue = undefined;
  },

  beginSave(): MetaInfoDto | undefined {
    if (!state.isEditorValid || state.saving || !actions.validateDates() || !actions.addManualDependency(false)) return;
    const data = actions.getData();
    savingDependencyIds = data.ManualDependencyAdditions?.map(row => row.objectId) || [];
    savingDates = editableDates();
    state.saving = true;
    return data;
  },

  finishSave(saved: boolean, issue?: MetadataValidationIssue) {
    if (saved) {
      state.savedDependencyIds.push(...savingDependencyIds);
      savedDates = savingDates;
      if (!isObjectEmpty(state.dateIssues)) actions.validateDates();
    } else if (issue) {
      if (issue.field === 'Created' || issue.field === 'Updated') {
        const current = editableDates();
        if (current.Created === savingDates.Created && current.Updated === savingDates.Updated)
          state.dateIssues[issue.field] = issue.code;
      } else if (!issue.dependencyId || state.data.manualDependencyAdditions.some(row => row.objectId === issue.dependencyId)) {
        state.dependencyIssue = issue;
      }
    }
    savingDependencyIds = [];
    savingDates = {};
    state.saving = false;
  },

  fetchMitreAttackData(): Promise<boolean> {
    if (state.isMitreAttackDataLoaded) return Promise.resolve(true);
    if (MITRE_ATTACK_REQUEST) return MITRE_ATTACK_REQUEST;
    state.isMitreAttackDataLoading = true;
    state.mitreAttackDataError = '';
    MITRE_ATTACK_REQUEST = Promise.resolve()
      .then(() => fetch(`${window.__webview.extensionRootUri}/mitre_attack/data/parsed/attack.json`))
      .then((result) => {
        if (!result.ok) throw new Error(`HTTP ${result.status}`);
        return result.json();
      })
      .then((data) => {
        if (!data || !Array.isArray(data.phases) || !data.phases.every((phase: unknown) => typeof phase === 'string') ||
            !data.techniques || typeof data.techniques !== 'object' || Array.isArray(data.techniques) ||
            !data.techniquesMetadata || typeof data.techniquesMetadata !== 'object' || Array.isArray(data.techniquesMetadata) ||
            !data.phases.every((phase: string) => Array.isArray(data.techniques[phase]) &&
              data.techniques[phase].every((technique: unknown) => typeof technique === 'string'))) {
          throw new Error(translations.MitreAttackInvalidData);
        }
        // We don't want the data to be proxied, so we do not include it into the state object
        // and instead store in the global variable
        MITRE_ATTACK_DATA = data;
        state.isMitreAttackDataLoaded = true;
        return true;
      })
      .catch((error: unknown) => {
        state.mitreAttackDataError = error instanceof Error ? error.message : String(error);
        // The catalog is only a suggestion source. Never clear existing ATT&CK assignments.
        return false;
      })
      .finally(() => {
        state.isMitreAttackDataLoading = false;
        MITRE_ATTACK_REQUEST = undefined;
      });
    return MITRE_ATTACK_REQUEST;
  },

  getMitreAttackData() {
    return MITRE_ATTACK_DATA;
  },

  getMitreTechniqueMetadata(technique: string) {
    const data = MITRE_ATTACK_DATA?.techniquesMetadata[technique];
    return {
      id: data?.id || technique,
      name: data?.name || translations.MitreAttackTechniqueUnavailable,
      description: typeof data?.description === 'string' ? data.description : '',
      url: data?.url || '',
      deprecated: data?.deprecated
    };
  }
};

export const useActions = () => actions;
export const useEditor = () => useSnapshot(state);
