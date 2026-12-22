import * as path from 'path';
import { ImpactFile, normalizationLexicalDependencySignature } from './affectedTestsIndex';
import { normalizationRelationDependencySignature } from '../models/contentRelations';

const canonical = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);

/**
 * Allows sharing only a normalization's current/HEAD static-discovery graph.
 * Keep both original source texts for runtime identity aliases, SDK admission
 * and exact-byte freshness bindings; this does not prove runtime equivalence.
 */
export function hasEquivalentNormalizationDependencies(root: string, before: ImpactFile, after: ImpactFile): boolean {
  if (canonical(before.path) !== canonical(after.path)) return false;
  const relationBefore = normalizationRelationDependencySignature(root, before);
  if (relationBefore === undefined || relationBefore !== normalizationRelationDependencySignature(root, after)) return false;
  const lexicalBefore = normalizationLexicalDependencySignature(before);
  return lexicalBefore !== undefined && lexicalBefore === normalizationLexicalDependencySignature(after);
}
