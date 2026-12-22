import * as path from 'path';
import * as crypto from 'crypto';
import { GitChange } from './gitChanges';
import { RepositoryInventory, IndexedRuleKind } from './repositoryIndex';
import { isWithinDirectory } from './diagnosticsConfiguration';
import { isProductionRepositoryPath } from '../../helpers/repositoryPaths';

export interface ChangedContentItem {
  id: string;
  sourcePath: string;
  relativePath: string;
  name: string;
  kind: IndexedRuleKind | 'table';
  status: 'added' | 'modified' | 'renamed' | 'deleted' | 'selected';
  relatedEligible: boolean;
  exists: boolean;
  paths: string[];
  previousPath?: string;
}
const gitKey = (value:string)=>path.resolve(value).toLowerCase();
const selectedPathKey = (value:string)=>process.platform==='win32'?gitKey(value):path.resolve(value);
const kinds: Record<string, ChangedContentItem['kind']> = {
  '.xp': 'normalization', '.co': 'correlation', '.en': 'enrichment', '.agr': 'aggregation', '.flt': 'filter', '.tl': 'table'
};

/** Aggregate source/tests/i18n changes into their deepest actual content owner. */
export function changedContentItems(inventory: RepositoryInventory, changes: GitChange[], headFiles: ReadonlySet<string>): ChangedContentItem[] {
  return groupContentItems(inventory,changes,headFiles,gitKey);
}

function groupContentItems(inventory:RepositoryInventory,changes:GitChange[],headFiles:ReadonlySet<string>,
  canonical:(file:string)=>string):ChangedContentItem[]{
  const sources = [...inventory.rules.map(rule => ({path: rule.path, kind: rule.kind as ChangedContentItem['kind']})),
    ...inventory.files.filter(file => /\.tl$/i.test(file.path) && isProductionRepositoryPath(inventory.root,file.path))
      .map(file => ({path: file.path, kind: 'table' as const}))];
  const byPath = new Map(sources.map(source => [canonical(source.path),source]));
  const byDirectory = new Map<string, typeof sources>();
  for (const source of sources) {
    const directory = canonical(path.dirname(source.path));
    byDirectory.set(directory,[...(byDirectory.get(directory) ?? []),source]);
  }
  const head = new Set([...headFiles].map(canonical));
  const groups = new Map<string, {source: typeof sources[number]; changes: GitChange[]}>();
  for (const change of changes) {
    if (!isWithinDirectory(inventory.root, change.path)) continue;
    // A source has its own identity even when another source shares its directory.
    // A deleted .flt must not become a change to its surviving sibling.
    const exact = byPath.get(canonical(change.path));
    const sourceKind = isProductionRepositoryPath(inventory.root,change.path)
      ? kinds[path.extname(change.path).toLowerCase()] : undefined;
    let owners = exact ? [exact] : sourceKind ? [{path:change.path,kind:sourceKind}] : [];
    if (!owners.length) {
      let directory = path.dirname(change.path);
      while (isWithinDirectory(inventory.root,directory)) {
        const matches = byDirectory.get(canonical(directory));
        if (matches) { owners = matches; break; }
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
    }
    for (const source of owners) {
      const key = canonical(source.path);
      let group = groups.get(key);
      if (!group) groups.set(key,group={source,changes:[]});
      group.changes.push(change);
    }
  }
  const items = [...groups.entries()].map(([key,group]): ChangedContentItem => {
    const {source} = group;
    // Child renames cannot supply the producer's previous path or added status.
    const sourceRecord = group.changes.find(change => canonical(change.path) === key);
    const previousPath = sourceRecord?.previousPath && /R/.test(sourceRecord.status)
      ? sourceRecord.previousPath : undefined;
    const exists = byPath.has(key);
    const existed = head.has(key) || !!previousPath && head.has(canonical(previousPath));
    const status = !exists ? 'deleted' : !existed ? 'added' : previousPath ? 'renamed' : 'modified';
    return { id: crypto.createHash('sha256').update(key).digest('hex').slice(0,24),
      sourcePath: source.path, relativePath: path.relative(inventory.root,source.path), name: path.basename(path.dirname(source.path)),
      kind: source.kind, status, exists, relatedEligible: exists && existed,
      paths: [...new Set(group.changes.map(change => change.path))], previousPath };
  });
  return items.sort((a,b)=>a.kind.localeCompare(b.kind)||a.relativePath.localeCompare(b.relativePath));
}

export function selectedContentItems(inventory: RepositoryInventory, paths: string[]): ChangedContentItem[] {
  const items = groupContentItems(inventory,paths.map(source=>({path:source,status:' M'})),new Set(paths.map(selectedPathKey)),selectedPathKey);
  return items.map(item => ({...item,status:'selected',relatedEligible:item.exists}));
}
