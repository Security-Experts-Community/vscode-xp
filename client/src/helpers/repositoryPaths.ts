import * as path from 'path';

/** Lexical containment, including the root. Resolve links separately at the caller. */
export function isWithinRepositoryPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/** Agent targets also disallow relative names beginning with two dots. */
export function isWithinAgentRoot(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

const nonProductionSegments = new Set(['tests', 'i18n', 'fixtures', '__fixtures__', 'testfixture', 'testfixtures']);

/** Shared by inventories and dependency indexes: fixtures never declare production objects. */
export function isProductionRepositoryPath(root: string, file: string): boolean {
  return !path.relative(root, file).split(path.sep).some(segment => nonProductionSegments.has(segment.toLowerCase()));
}
