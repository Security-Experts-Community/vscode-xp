import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { containsOutputPath, overlapsContent, resolveOutputPath } from '../../helpers/outputLocation';
import type { Configuration } from '../configuration';
import { OwnedRuntimeRegistry, OwnedRuntimeLease, OwnedRuntimeKind, pinOwnedRuntimePaths } from './ownedRuntime';

const stores = new Map<string, OwnedRuntimeRegistry>();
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
  const active = config.getWorkspaceKbRoot?.();
  if (active) paths.push(active);
  for (const folder of vscode.workspace?.workspaceFolders || []) paths.push(folder.uri.fsPath);
  return paths.filter(value => typeof value === 'string' && value.length > 0).flatMap(value=>{
    try{return[path.resolve(value),fs.realpathSync(value)];}catch{return[path.resolve(value)];}
  });
}

function outputRoot(config: Configuration): string {
  const root = config.getOutputRootDirectoryPath?.() ?? config.getBaseOutputDirectoryPath();
  if (!path.isAbsolute(root) || protectedPaths(config).some(source => within(root, source))) throw outputUnavailable(config);
  return path.resolve(root);
}

/** Only the active KB's output may cross a workspace boundary. */
function workspaceOutput(config: Configuration, output: string): boolean {
  try {
    if (outputRoot(config) !== output || path.resolve(config.getBaseOutputDirectoryPath()) !== output) return false;
    const kb = config.getKbFullPath();
    if (!kb || !path.isAbsolute(kb) || path.relative(kb, resolveOutputPath(kb)) ||
        path.relative(output, resolveOutputPath(output))) return false;
    // A diagnostic snapshot may override the KB getter, but not the activated root.
    const active = config.getWorkspaceKbRoot?.();
    if (!active || path.relative(active, kb)) return false;
    const folders = (vscode.workspace?.workspaceFolders || []).map(folder => folder.uri.fsPath);
    if (folders.some(folder => within(output, folder) || within(folder, output) && !within(folder, kb))) return false;
    if (config.getContentRoots().some(root => within(root, output) || within(output, root))) return false;
    if (within(kb, output)) {
      const parts = path.relative(kb, output).toLowerCase().split(path.sep);
      // Keep SDK scratch out of source, project metadata and shared temporary roots.
      return config.shouldUseDockerToolRunner?.() && !parts.includes('.git') && !parts.includes('.vscode') &&
        !['common', 'contracts', 'resources', 'rules', 'tests'].includes(parts[0]) &&
        !(parts.length === 1 && parts[0] === 'tmp') && !overlapsContent(output, kb, false);
    }
    // A sibling output belongs to the same parent as the selected KB.
    return !path.relative(path.dirname(kb), path.dirname(output)) && !within(output, kb) &&
      !['.git', '.vscode', 'packages', 'rules'].some(name => fs.existsSync(path.join(output, name)));
  } catch { return false; }
}

/** Only the configured Docker output of the open KB can host an in-tree test run. */
export function workspaceDockerOutput(config: Configuration, root: string): string | undefined {
  if (!config.shouldUseDockerToolRunner?.()) return;
  const output = path.resolve(config.getBaseOutputDirectoryPath());
  const active = config.getWorkspaceKbRoot?.();
  if (!within(root, output) && !(active && within(active, output))) return;
  if (!active || path.relative(root, active) || !workspaceOutput(config, output)) throw outputUnavailable(config);
  return output;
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
  let output: string | undefined;
  try {
    const configured = outputRoot(config);
    if (roots.some(source => within(source, configured)) && workspaceOutput(config, configured)) {
      output = configured;
    }
  } catch { /* The index is usable before the output is configured. */ }
  const key = JSON.stringify([identity(root), output, [...new Set(roots.map(identity))].sort()]);
  let registry = stores.get(key);
  if (!registry) {
    registry = new OwnedRuntimeRegistry(root,()=>[...roots,...protectedPaths(config)],undefined,refreshOpenDocumentPins,
      directory => {
        try { return containsOutputPath(directory, [config.getOutputRootDirectoryPath?.(), config.getBaseOutputDirectoryPath()]); }
        catch { return false; /* No valid configured output at this path. */ }
      }, () => output && workspaceOutput(config, output) ? output : undefined);
    stores.set(key, registry);
  }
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
  const root = outputRoot(config);
  const configured = path.resolve(config.getBaseOutputDirectoryPath());
  const base = path.resolve(options.baseDirectory ?? configured);
  if (!within(root, configured) || base !== configured && (kind !== 'sdk-cache' || base !== root)) throw outputUnavailable(config);
  const candidates = [path.join(base, 'runtime', kind)];
  // Shorten only below the same configured output, never to profile/system TEMP.
  // A hash retains workspace/session/worker isolation when their long prefix is omitted.
  if (typeof config.getOutputRootDirectoryPath === 'function') {
    const identity = process.platform === 'win32' ? base.toLowerCase() : base;
    candidates.push(path.join(root, 'xp-runtime', crypto.createHash('sha256').update(identity).digest('hex').slice(0, 12), kind));
  }
  const native = process.platform === 'win32' && !config.shouldUseDockerToolRunner?.();
  return [...new Set(candidates)].filter(parent => !native || !options.nativeReserve ||
    parent.length + 1 + (options.prefix ?? 'xp-').length + 12 + options.nativeReserve < 240);
}

function outputUnavailable(config: Configuration): Error {
  return new Error(config.getMessage?.('Error.UnsafeSdkRuntime') ??
    'Cannot create a safe SDK runtime inside XP Output Directory Path.');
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
    if (lease) {
      if (lease.isOwned() && within(outputRoot(config), lease.directory)) return lease;
      await lease.release();
      throw outputUnavailable(config);
    }
  }
  throw outputUnavailable(config);
}

/** Cache reuse is constrained to this output generation, including after a setting change. */
export function outputRuntimeDirectory(config: Configuration, kind: OwnedRuntimeKind,
  options: OutputRuntimeOptions = {}): string {
  const registry = options.registry ?? ownedRuntime(config);
  const parent = outputCandidates(config, kind, options).find(candidate => registry.canUse(candidate));
  if (!parent) throw outputUnavailable(config);
  return parent;
}

/** Config files are small retained receipts; Hyperscan/enricher cwd uses exclusive reusable cache lanes. */
export async function sdkExecutionRuntime(config: Configuration, contentRoot: string, requestedFile: string): Promise<{
  configPath: string; cwd: string; release(): Promise<void>;
}> {
  const docker = config.shouldUseDockerToolRunner?.() ?? false;
  const localWindows = process.platform === 'win32' && !docker;
  const registry = ownedRuntime(config), protectedRoots = protectedPaths(config);
  const output = outputRoot(config);
  let configLease: OwnedRuntimeLease;
  const requestedDirectory = path.dirname(requestedFile);
  const safe = path.isAbsolute(requestedFile) && within(output, requestedDirectory) && path.relative(output, requestedDirectory) !== '' &&
    (!localWindows || path.resolve(requestedFile).length < 240) && registry.canUse(requestedDirectory) &&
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
    const base = path.resolve(config.getBaseOutputDirectoryPath());
    if (outputRoot(config) !== output || !within(output, base)) throw outputUnavailable(config);
    const mappedBase = /^iw-[a-z0-9]+$/i.test(path.basename(base)) && base !== output ? path.dirname(base) : base;
    // Stage/worker output is deliberately unique. Cache lanes already have
    // exclusive locks and a KB/toolchain key, so keep their parent stable across
    // stages instead of making every build's random directory a cold cache.
    const parent = docker ? path.join(mappedBase,'sdk-work')
      : outputRuntimeDirectory(config, 'sdk-cache', {prefix: 'sc-', nativeReserve: 64, registry, baseDirectory: output});
    if (!registry.canUse(parent)) throw outputUnavailable(config);
    cache=await registry.acquireCache(cacheKey,parent);
  } catch(error) { pinOwnedRuntimePaths(configReader,[]); await configLease?.release(true); throw error; }
  return { configPath, cwd:cache.directory, release: async()=>{
    refreshOpenDocumentPins();
    pinOwnedRuntimePaths(configReader,[]);
    try { await configLease?.release(); } finally { await cache.release(); }
  }};
}
