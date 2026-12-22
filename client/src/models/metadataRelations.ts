import { finishIndex } from '../helpers/indexProgress';
import * as path from 'path';
import * as yaml from 'js-yaml';
import type { ContentRelationItem, ContentRelationSource, ContentRelationEvidence, ContentRelationMatch, ContentRelationKind } from './contentRelations';

const key = (item: ContentRelationItem) => (process.platform === 'win32' ? item.path.toLowerCase() : item.path) + ':' + item.kind + ':' + item.id;
const categories: Record<string, ContentRelationKind> = {
  NormalizationRules: 'normalization', CorrelationRules: 'correlation', EnrichmentRules: 'enrichment',
  AggregationRules: 'aggregation', RulesFilters: 'macro', TabularLists: 'table'
};
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Declarations are kept separate from executable-code evidence; never inspect ATT&CK/DataSources. */
export function indexMetadataRelations(items: ContentRelationItem[], sources: ContentRelationSource[]) {
  return finishIndex(metadataRelationSteps(items, sources));
}

export function* metadataRelationSteps(items: ContentRelationItem[], sources: ContentRelationSource[]) {
  const warnings: string[] = [];
  const directoryKey = (directory: string) => process.platform === 'win32' ? directory.toLowerCase() : directory;
  const directories = new Map<string, ContentRelationItem[]>(), names = new Map<string, Set<ContentRelationItem>>();
  for (const item of items) {
    yield;
    const directory = directoryKey(item.directory);
    directories.set(directory, [...directories.get(directory) ?? [], item]);
    for (const name of [item.id, item.name]) {
      const id = item.kind + ':' + name;
      if (!names.has(id)) names.set(id, new Set());
      names.get(id).add(item);
    }
  }
  const metadata: {source: ContentRelationSource; value: Record<string, any>; owners: ContentRelationItem[]}[] = [];
  const byId = new Map<string, ContentRelationItem[]>();
  for (const source of sources.filter(source => /^metainfo\.ya?ml$/i.test(path.basename(source.path)))) {
    yield;
    const owners = directories.get(directoryKey(path.dirname(source.path))) ?? [];
    if (!owners.length) continue;
    try {
      const value = yaml.load(source.code);
      if (!object(value)) continue;
      const identified = owners.length === 1 ? owners : owners.filter(owner => owner.id === value.ContentAutoName);
      metadata.push({source, value, owners: identified});
      if (typeof value.ObjectId === 'string' && value.ObjectId) byId.set(value.ObjectId, [...byId.get(value.ObjectId) ?? [], ...identified]);
    } catch (error) { warnings.push(`Cannot parse relation metadata: ${source.path}: ${error.message}`); }
  }
  const reverse = new Map<string, {consumer: ContentRelationItem; evidence: ContentRelationEvidence}[]>();
  const reverseKeys = new Map<string, Set<string>>();
  for (const {source, value, owners} of metadata) {
    yield;
    const uses = value.ContentRelations?.Uses?.SIEMKB;
    if (!object(uses)) continue;
    const lines = source.code.split(/\r?\n/);
    const linesById = new Map<string, number[]>();
    for (const [index, line] of lines.entries()) {
      const text = line.trim(), colon = text.indexOf(':');
      if (colon < 0) continue;
      const id = text.slice(0, colon);
      const entries = linesById.get(id);
      if (entries) entries.push(index); else linesById.set(id, [index]);
    }
    const visited = new Set<object>();
    const visit = (block: Record<string, any>) => {
      if (visited.has(block)) return;
      visited.add(block);
      for (const [category, references] of Object.entries(block)) {
        const kind = categories[category];
        if (!kind) { if (object(references)) visit(references); continue; }
        if (!object(references)) continue;
        for (const [id, name] of Object.entries(references)) {
          if (typeof name !== 'string') continue;
          const byName = [...names.get(kind + ':' + name) ?? []];
          const identified = (byId.get(id) ?? []).filter(item => item.kind === kind);
          const matches = identified.length ? identified : byName;
          if (matches.length !== 1 || identified.length && !byName.includes(identified[0])) {
            warnings.push(`Ambiguous or inconsistent metadata reference ${id}: ${name}: ${source.path}`); continue;
          }
          const producer = matches[0];
          // Preserve first matching evidence, including repeated IDs in distinct Uses blocks.
          // Unusual IDs containing ':' keep the original exact-prefix lookup semantics.
          const line = id.includes(':')
            ? lines.findIndex(line => line.trim().startsWith(id + ':') && line.includes(name))
            : (linesById.get(id) ?? []).find(index => lines[index].includes(name)) ?? -1;
          const evidence: ContentRelationEvidence = {kind: 'metadata', path: source.path,
            line: Math.max(0, line) + 1, text: lines[Math.max(0, line)]?.trim() ?? `${id}: ${name}`};
          const producerKey = key(producer);
          if (!reverse.has(producerKey)) {
            reverse.set(producerKey, []);
            reverseKeys.set(producerKey, new Set());
          }
          const links = reverse.get(producerKey), identities = reverseKeys.get(producerKey);
          for (const consumer of owners) {
            const edgeKey = key(consumer) + '\0' + evidence.line;
            if (!identities.has(edgeKey)) {
              identities.add(edgeKey);
              links.push({consumer, evidence});
            }
          }
        }
      }
    };
    visit(uses);
  }
  return {warnings, find(selected: ContentRelationItem[]): ContentRelationMatch[] {
    const found = new Map<string, ContentRelationMatch>();
    for (const producer of selected) for (const link of reverse.get(key(producer)) ?? []) {
      if (link.consumer.kind !== 'correlation' || selected.includes(link.consumer)) continue;
      found.set(key(link.consumer), {item: link.consumer, origin: 'metadata', confidence: 'exact', direct: true,
        chain: [producer, link.consumer], evidence: [link.evidence]});
    }
    return [...found.values()];
  }};
}
