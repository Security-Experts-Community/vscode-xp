import * as path from 'path';
import * as vscode from 'vscode';
import {Configuration} from '../configuration';
import {isWithinDirectory} from '../diagnostics/diagnosticsConfiguration';

/** Match the selected native NF source scope, without relaxing unknown/full graph runs. */
export function unsavedTestDependency(config: Configuration, root: string, normalizationSources?: readonly string[]): string | undefined {
  let owners: string[] | undefined, shared: string[] = [];
  if (normalizationSources?.length) {
    try {
      const useAppendix = config.useAppendixInUnitTests?.() ?? true;
      const appendix = useAppendix
        ? (config.getOptionalAppendixFullPath ? config.getOptionalAppendixFullPath() : config.getAppendixFullPath())
        : undefined;
      shared = [config.getTaxonomyFullPath(), ...(appendix ? [appendix] : [])].map(file=>path.resolve(file));
      owners = normalizationSources.map(file=>path.dirname(path.resolve(file)));
    } catch { /* Unknown configuration retains the conservative repository-wide guard. */ }
  }
  const same=(a:string,b:string)=>process.platform==='win32'?path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase():path.resolve(a)===path.resolve(b);
  return vscode.workspace.textDocuments.find(document=>document.isDirty&&document.uri.scheme==='file'&&(
    owners ? owners.some(owner=>isWithinDirectory(owner,document.uri.fsPath))||shared.some(file=>same(file,document.uri.fsPath))
      : isWithinDirectory(root,document.uri.fsPath)))?.uri.fsPath;
}
