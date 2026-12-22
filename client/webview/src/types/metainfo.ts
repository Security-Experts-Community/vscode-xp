// The form in which the extension sends the metainfo data
export type MetaInfoDto = {
  Name: string;
  Created?: string;
  Updated?: string;
  ObjectId: string;
  Usecases?: string[];
  KnowledgeHolders?: string[];
  Falsepositives?: string[];
  Improvements?: string[];
  References?: string[];
  ContentLabels?: string[];
  Tags?: string[];
  DataSources?: MetaInfoDataSource[];
  ATTACK?: MetaInfoAttack[];
  Filter?: { Name?: LocalizedMetadata; Description?: LocalizedMetadata; UseAsEventName?: boolean };
  Args?: Record<string, { Type?: string; Name?: LocalizedMetadata; Default?: unknown }>;
  readOnly?: Record<string, unknown>;
  dependencies?: MetaInfoDependencies;
  manualDependencies?: MetaInfoDependencies;
  ManualDependencyAdditions?: MetaInfoDependency[];
};

export type LocalizedMetadata = { ru?: string; en?: string };
export type MetadataProfile = {
  kind: string;
  generalFields: string[];
  dataSources: boolean;
  attacks: boolean;
  macro: boolean;
  dates: ('Created' | 'Updated')[];
  manualCategories: { category: string; prefix: string }[];
};

export type MetaInfoDataSource = {
  Provider: string;
  EventID: string[];
};

export type MetaInfoAttack = {
  Tactic: string;
  Techniques: string[];
};

export type MetaInfo = {
  name: string;
  createdAt: string;
  updatedAt: string;
  objectId: string;
  usecases: string[];
  knowledgeHolders: string[];
  falsepositives: string[];
  improvements: string[];
  references: string[];
  contentLabels: string[];
  tags: string[];
  filter: NonNullable<MetaInfoDto['Filter']>;
  args: NonNullable<MetaInfoDto['Args']>;
  readOnly: Record<string, unknown>;
  dataSources: MetaInfoDataSource[];
  attacks: MetaInfoAttack[];
  dependencies: MetaInfoDependencies;
  manualDependencies: MetaInfoDependencies;
  manualDependencyAdditions: MetaInfoDependency[];
};

export type MetaInfoDependencies = Record<string, Record<string, string>>;
export type MetaInfoDependency = { category: string; objectId: string; name: string };

export type MetaInfoAttackData = {
  phases: string[];
  techniques: Record<string, string[]>;
  techniquesMetadata: Record<
    string,
    {
      id: string;
      url: string;
      name: string;
      description: string;
      deprecated?: boolean;
    }
  >;
};
