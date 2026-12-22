import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { containsOutputPath } from '../../helpers/outputLocation';
import type { Configuration } from '../configuration';
import { OwnedRuntimeRegistry, OwnedRuntimeLease, OwnedRuntimeKind, pinOwnedRuntimePaths } from './ownedRuntime';

const stores = new Map<string, { registry: OwnedRuntimeRegistry; protected: Set<string> }>();
const documentReaders = new Set<{ deref(): vscode.TextDocument | undefined }>();
function refreshOpenDocumentPins(): void {
  const documents = new Set((vscode.workspace?.textDocuments || []).filter(document=>document.uri.scheme==='file'));
  for(const reference of documentReaders){
    const document=reference.deref();
    if(!document||!documents.has(document)){
      if(document)pinOwnedRuntimePaths(document,[]);
      documentReaders.delete(reference);
    }
  }
  const WeakReference=(globalThis as unknown as {WeakRef:new(value:vscode.TextDocument)=>{deref():vscode.TextDocument|undefined}}).WeakRef;
  for(const document of documents){
    pinOwnedRuntimePaths(document,[document.uri.fsPath]);
    if(![...documentReaders].some(reference=>reference.deref()===document))
      documentReaders.add(WeakReference?new WeakReference(document):{deref:()=>document});
  }
}
const within = (root: string, file: string) => { const value = path.relative(path.resolve(root), path.resolve(file));
  return !value || !path.isAbsolute(value) && value !== '..' && !value.startsWith('..'+path.sep); };
function protectedPaths(config: Configuration): string[] {
  const paths: string[] = [];
  try { paths.push(...config.getContentRoots()); } catch { /* Headless facades may have no workspace. */ }
  try { const kb = config.getKbFullPath(); if (kb) paths.push(kb); } catch { /* Not initialized yet. */ }
  for (const folder of vscode.workspace?.workspaceFolders || []) paths.push(folder.uri.fsPath);
  return paths.filter(value => typeof value === 'string' && value.length > 0).flatMap(value=>{
    try{return[path.resolve(value),fs.realpathSync(value)];}catch{return[path.resolve(value)];}
  });
}
export function ownedRuntime(config: Configuration): OwnedRuntimeRegistry {
  let storage: string;
  try { storage = config.getContext?.()?.globalStorageUri?.fsPath; } catch { /* Use application-owned OS scratch. */ }
  const roots = protectedPaths(config);
  const choices = [storage && path.join(storage,'owned-runtime-v1'), path.join(os.tmpdir(),'eXtractionAndProcessing','owned-runtime-v1')].filter(Boolean);
  const root = choices.find(value => !roots.some(kb => within(kb,value) || within(value,kb)));
  if (!root) throw new Error('Cannot select owned runtime storage outside knowledgebase.');
  const identity = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  // A diagnostic facade's disposable KB snapshot must not become a permanent
  // protected root of its creator's registry, blocking the owner's cleanup.
  const key = identity(root) + '|' + crypto.createHash('sha256').update(
    JSON.stringify([...new Set(roots.map(identity))].sort())).digest('hex');
  let entry = stores.get(key);
  if (!entry) {
    const protectedSet = new Set(roots);
    entry = { registry: new OwnedRuntimeRegistry(root,()=>[...protectedSet,...protectedPaths(config)],undefined,refreshOpenDocumentPins,
      directory => {
        try { return containsOutputPath(directory, [config.getOutputRootDirectoryPath?.(), config.getBaseOutputDirectoryPath()]); }
        catch { return false; /* No valid configured output at this path. */ }
      }), protected: protectedSet };
    stores.set(key,entry);
  }
  roots.forEach(value=>entry.protected.add(value));
  const registry = entry.registry;
  // A visible file URI is another legitimate reader, independent of model/store pins.
  refreshOpenDocumentPins();
  return registry;
}

interface OutputRuntimeOptions {
  prefix?: string;
  nativeReserve?: number;
  registry?: OwnedRuntimeRegistry;
  baseDirectory?: string;
}

function outputCandidates(config: Configuration, kind: OwnedRuntimeKind, options: OutputRuntimeOptions): string[] {
  const base = path.resolve(options.baseDirectory ?? config.getBaseOutputDirectoryPath());
  const candidates = [path.join(base, 'runtime', kind)];
  // Shorten only below the same configured output, never to profile/system TEMP.
  // A hash retains workspace/session/worker isolation when their long prefix is omitted.
  if (typeof config.getOutputRootDirectoryPath === 'function') {
    const root = path.resolve(config.getOutputRootDirectoryPath());
    if (within(root, base)) {
      const identity = process.platform === 'win32' ? base.toLowerCase() : base;
      candidates.push(path.join(root, 'xp-runtime', crypto.createHash('sha256').update(identity).digest('hex').slice(0, 12), kind));
    }
  }
  const native = process.platform === 'win32' && !config.shouldUseDockerToolRunner?.();
  return [...new Set(candidates)].filter(parent => !native || !options.nativeReserve ||
    parent.length + 1 + (options.prefix ?? 'xp-').length + 12 + options.nativeReserve < 240);
}

function outputUnavailable(): Error {
  return new Error('Cannot create a safe SDK runtime inside XP Output Directory Path. Choose a shorter output directory outside the KB, without junctions/symlinks.');
}

/** Data lives in configured output; the small ownership index may stay in globalStorage. */
export async function createOutputRuntime(config: Configuration, kind: OwnedRuntimeKind,
  options: OutputRuntimeOptions = {}): Promise<OwnedRuntimeLease> {
  const prefix = options.prefix ?? 'xp-';
  if (!/^[A-Za-z0-9-]+$/.test(prefix)) throw new Error('Invalid owned runtime prefix.');
  const registry = options.registry ?? ownedRuntime(config);
  for (const parent of outputCandidates(config, kind, options)) for (let attempt = 0; attempt < 8; attempt++) {
    const directory = path.join(parent, prefix + crypto.randomBytes(6).toString('hex'));
    if (!registry.canUse(directory)) break;
    // Check/adopt only the new leaf, not its shared parent (which may contain a
    // separate, protected MR snapshot). Existing user folders are never adopted.
    const lease = await registry.createExact(kind, directory);
    if (lease) return lease;
  }
  throw outputUnavailable();
}

/** Cache reuse is constrained to this output generation, including after a setting change. */
export function outputRuntimeDirectory(config: Configuration, kind: OwnedRuntimeKind,
  options: OutputRuntimeOptions = {}): string {
  const registry = options.registry ?? ownedRuntime(config);
  const parent = outputCandidates(config, kind, options).find(candidate => registry.canUse(candidate));
  if (!parent) throw outputUnavailable();
  return parent;
}

/** Config files are small retained receipts; Hyperscan/enricher cwd uses exclusive reusable cache lanes. */
export async function sdkExecutionRuntime(config: Configuration, contentRoot: string, requestedFile: string): Promise<{
  configPath: string; cwd: string; release(): Promise<void>;
}> {
  const docker = config.shouldUseDockerToolRunner?.() ?? false;
  const localWindows = process.platform === 'win32' && !docker;
  const registry = ownedRuntime(config), protectedRoots = protectedPaths(config);
  let configLease: OwnedRuntimeLease;
  const requestedDirectory = path.dirname(requestedFile);
  const safe = (!localWindows || path.resolve(requestedFile).length < 240) && registry.canUse(requestedDirectory) &&
    !protectedRoots.some(root=>within(root,requestedDirectory)||within(requestedDirectory,root));
  if (safe) configLease = await registry.createExact('sdk-config',requestedDirectory);
  let configPath = requestedFile;
  if (!safe) {
    configLease = await createOutputRuntime(config, 'sdk-config', {prefix: 'cfg-', nativeReserve: 64, registry});
    configPath=path.join(configLease.directory,path.basename(requestedFile));
  }
  // A fixed-path/custom config directory may already be a retained receipt from an earlier run.
  // Pin it too; createExact deliberately does not re-adopt existing folders.
  const configReader = {};
  pinOwnedRuntimePaths(configReader,[configPath]);
  // An existing worker/result folder is not reclassified as disposable configuration scratch.
  const existing = fs.existsSync(configPath) ? await fs.promises.lstat(configPath) : undefined;
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink!==1)) {
    pinOwnedRuntimePaths(configReader,[]);
    await configLease?.release(true); throw new Error('SDK configuration path aliases an existing file.');
  }
  let sdk = '';
  try { sdk = config.getKbtBaseDirectory()+'|'+config.getCurrentSIEMJVersion(); } catch { /* A headless runner still gets a root-specific lane. */ }
  for (const getter of [()=>config.getSiemjPath(),()=>config.getTaxonomyFullPath()]) {
    try { const file=getter(), stat=await fs.promises.stat(file); sdk+='|'+file+'|'+stat.size+'|'+stat.mtimeMs; } catch { /* Optional in headless tools. */ }
  }
  const cacheKey=crypto.createHash('sha256').update(path.resolve(contentRoot)+'|'+sdk+'|'+(docker?'docker':'local')).digest('hex');
  let cache: OwnedRuntimeLease;
  try {
    // Docker's mapper knows its configured output, not an arbitrary host storage folder.
    const output = config.getBaseOutputDirectoryPath();
    const mappedBase = /^iw-[a-z0-9]+$/i.test(path.basename(output)) ? path.dirname(output) : output;
    // Stage/worker output is deliberately unique. Cache lanes already have
    // exclusive locks and a KB/toolchain key, so keep their parent stable across
    // stages instead of making every build's random directory a cold cache.
    const cacheBase = typeof config.getOutputRootDirectoryPath === 'function' ? config.getOutputRootDirectoryPath() : mappedBase;
    const parent = docker ? path.join(mappedBase,'sdk-work')
      : outputRuntimeDirectory(config, 'sdk-cache', {prefix: 'sc-', nativeReserve: 64, registry, baseDirectory: cacheBase});
    if (parent && protectedRoots.some(root=>within(root,parent)||within(parent,root))) throw new Error('Docker SDK output must be configured outside knowledgebase.');
    cache=await registry.acquireCache(cacheKey,parent);
  } catch(error) { pinOwnedRuntimePaths(configReader,[]); await configLease?.release(true); throw error; }
  return { configPath, cwd:cache.directory, release: async()=>{
    refreshOpenDocumentPins();
    pinOwnedRuntimePaths(configReader,[]);
    try { await configLease?.release(); } finally { await cache.release(); }
  }};
}
