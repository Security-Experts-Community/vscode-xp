import type { IndexedTestKind } from './repositoryIndex';

export type DiagnosticCheckCategory = 'structure' | 'unit' | 'integration';
export const diagnosticCheckCategories: readonly DiagnosticCheckCategory[] = ['structure','unit','integration'];

/** Undefined means invalid, not "all"; an explicit selection must never become an empty run. */
export function parseDiagnosticCheckCategories(value:unknown):DiagnosticCheckCategory[]|undefined {
  if(!Array.isArray(value)||!value.length||value.some(category=>!diagnosticCheckCategories.includes(category)))return;
  return diagnosticCheckCategories.filter(category=>value.includes(category));
}

export function diagnosticCategoryOptions(checks:readonly DiagnosticCheckCategory[]):{
  checkStructure:boolean;runSdk:boolean;testKinds:IndexedTestKind[];
} {
  return {checkStructure:checks.includes('structure'),runSdk:checks.includes('unit')||checks.includes('integration'),
    testKinds:[...(checks.includes('unit')?['normalization','correlation-unit'] as IndexedTestKind[]:[]),
      ...(checks.includes('integration')?['integration'] as IndexedTestKind[]:[])]};
}

export function categoriesFromLegacyOptions(options:{checkStructure?:boolean;runSdk?:boolean;localizations?:boolean;testKinds?:IndexedTestKind[]}):DiagnosticCheckCategory[] {
  const tests=options.runSdk||options.localizations===true;
  return diagnosticCheckCategories.filter(category=>category==='structure'?options.checkStructure!==false:
    tests&&(category==='unit'?options.testKinds===undefined||options.testKinds.some(kind=>kind!=='integration'):
      options.testKinds===undefined||options.testKinds.includes('integration')));
}
