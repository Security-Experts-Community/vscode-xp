import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { resolveOutputPath } from '../../helpers/outputLocation';

export type OwnedRuntimeKind = 'sdk-config' | 'sdk-cache' | 'integration-results' | 'event-results' | 'template' | 'git-snapshot';
export interface OwnedRuntimeLease { directory: string; isOwned(): boolean; release(remove?: boolean): Promise<void>; }
interface Entry {
  version: 1; id: string; directory: string; kind: OwnedRuntimeKind; created: number; used: number;
  pid: number; cacheKey?: string;
  /** Workspace exceptions belong to the exact output that granted them. */
  output?: string;
  /** A copied marker cannot transfer ownership to a replacement directory. */
  identity?: string;
  /** Set while a removal is in progress: the directory was atomically moved here and is being deleted. */
  trash?: string;
}
interface OwnerReference { deref(): object | undefined; }
type RuntimeTarget = Partial<Pick<Entry, 'kind' | 'output' | 'directory' | 'identity'>>;
const MARKER = '.xp-owned-runtime.json', LOCK = '.xp-runtime-use.json';
const KINDS = ['sdk-config','sdk-cache','integration-results','event-results','template','git-snapshot'];
const registries = new Set<OwnedRuntimeRegistry>();
const activeRemovals = new Set<string>();
const pins = new Map<string, Set<OwnerReference>>();
const ownerPins = new WeakMap<object, Set<string>>();
const canonical = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const inside = (root: string, file: string) => {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return !relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };

function isRuntimePath(output: string, directory: string, kind?: OwnedRuntimeKind): boolean {
  const parts = path.relative(output, directory).split(path.sep);
  if (parts[0] === 'xp-runtime' && /^[a-f0-9]{12}$/.test(parts[1])) parts.splice(0, 2, 'runtime');
  if (parts[0] === 'sdk-work') parts.splice(0, 1, 'runtime', 'sdk-cache');
  if (parts[0] !== 'runtime' || !KINDS.includes(parts[1])) return false;
  if (kind && parts[1] !== kind) return false;
  return parts.length === 2 && !kind || parts.length === 3 && /^[A-Za-z0-9-]+[a-f0-9]{12}$/.test(parts[2]);
}

function directoryIdentity(directory: string): string {
  const stat = fs.lstatSync(directory, { bigint: true });
  return stat.dev + ':' + stat.ino;
}

/**
 * Delete a validated owned tree with bounded parallelism over its subtrees: a full-KB branch
 * snapshot (~124k files) took ~5 minutes with one sequential fs.rm.
 */
async function removeTree(directory: string): Promise<void> {
  const units: string[] = [];
  let level = [directory];
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const next: string[] = [];
    for (const current of level) {
      for (const entry of await fs.promises.readdir(current, { withFileTypes: true })) {
        const child = path.join(current, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink()) next.push(child); else units.push(child);
      }
    }
    level = next;
  }
  units.push(...level);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(16, units.length) }, async () => {
    while (index < units.length) await fs.promises.rm(units[index++], { recursive: true, force: true, maxRetries: 3 });
  }));
  await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 });
}

/** Pins are weak: abandoned editor/test models must not themselves become a retention leak. */
export function pinOwnedRuntimePaths(owner: object, paths: string[]): void {
  for (const id of ownerPins.get(owner) || []) {
    const references = pins.get(id);
    if (references) for (const reference of references) if (reference.deref() === owner || !reference.deref()) references.delete(reference);
  }
  const ids = new Set<string>();
  const WeakReference = (globalThis as unknown as { WeakRef: new (value: object) => OwnerReference }).WeakRef;
  for (const registry of registries) for (const entry of registry.entries.values()) {
    if (!paths.some(file => typeof file === 'string' && inside(entry.directory, file))) continue;
    const references = pins.get(entry.id) || new Set<OwnerReference>();
    references.add(WeakReference ? new WeakReference(owner) : { deref: () => owner });
    pins.set(entry.id, references); ids.add(entry.id);
  }
  ownerPins.set(owner, ids);
}

/** Only nonce-marked directories created by this service are eligible. No global-temp or legacy sweep. */
export class OwnedRuntimeRegistry {
  readonly entries = new Map<string, Entry>();
  private loaded = false;
  private lastPrune = 0;
  constructor(readonly root: string, private readonly protectedPaths: () => string[],
    private readonly limits = { maxEntries: 64, maxBytes: 1024 ** 3, maxAgeMs: 7 * 24 * 60 * 60 * 1000 },
    private readonly refreshReaders: () => void = () => {},
    private readonly isActiveOutput?: (directory: string) => boolean,
    private readonly workspaceOutput?: () => string | undefined) {
    this.root = path.resolve(root); registries.add(this);
  }
  private safe(directory: string, runtime?: RuntimeTarget): boolean {
    const target = path.resolve(directory);
    const index = path.join(this.root, 'index');
    if (runtime && (inside(index, target) || inside(target, index))) return false;
    const protectedRoots=this.protectedPaths().flatMap(root=>{
      try{return[path.resolve(root),fs.realpathSync(root)];}catch{return[path.resolve(root)];}
    });
    const overlaps = protectedRoots.filter(root => inside(root, target) || inside(target, root));
    if (overlaps.length || runtime?.output) {
      const output = runtime && this.workspaceOutput?.();
      if (!output || overlaps.some(root => !inside(root, output) || canonical(root) === canonical(output))) return false;
      if (runtime.directory && (!runtime.output || canonical(runtime.output) !== canonical(output))) return false;
      if (!isRuntimePath(output, runtime.directory ?? target, runtime.kind)) return false;
    }
    try {
      if (canonical(resolveOutputPath(target)) !== canonical(target)) return false;
      return !runtime?.output || directoryIdentity(target) === runtime.identity;
    }
    catch { return false; }
  }
  private async initialize(): Promise<void> {
    if (!this.safe(this.root)) throw new Error('Owned runtime storage must be outside KB and must not traverse links.');
    if (!this.safe(path.join(this.root, 'index'))) throw new Error('Owned runtime index traverses a link.');
    await fs.promises.mkdir(path.join(this.root, 'index'), { recursive: true });
    if (this.loaded) return;
    this.loaded = true;
    for (const name of await fs.promises.readdir(path.join(this.root, 'index'))) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
      const file = path.join(this.root, 'index', name);
      try {
        const stat = await fs.promises.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 8192) continue;
        const entry = JSON.parse(await fs.promises.readFile(file, 'utf8')) as Entry;
        if (entry.version === 1 && name === entry.id + '.json' && path.isAbsolute(entry.directory) &&
          KINDS.includes(entry.kind) && (entry.output === undefined || typeof entry.output === 'string' && typeof entry.identity === 'string') &&
          Number.isFinite(entry.created) && Number.isFinite(entry.used) && Number.isSafeInteger(entry.pid)) this.entries.set(entry.id, entry);
      } catch { /* An incomplete/unrelated index file grants no deletion authority. */ }
    }
  }
  canUse(directory: string): boolean { return this.safe(directory, {}); }
  private async save(entry: Entry): Promise<void> {
    if (!this.safe(path.join(this.root, 'index'))) throw new Error('Owned runtime index traverses a link.');
    const file = path.join(this.root, 'index', entry.id + '.json');
    const temporary = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    try { await fs.promises.writeFile(temporary, JSON.stringify(entry), { flag: 'wx' }); await fs.promises.rename(temporary, file); }
    finally { await fs.promises.rm(temporary, { force: true }); }
  }
  private async valid(entry: Entry): Promise<boolean> {
    if (!this.safe(entry.directory, entry)) return false;
    try {
      const directory = await fs.promises.lstat(entry.directory), file = path.join(entry.directory, MARKER);
      const marker = await fs.promises.lstat(file);
      return directory.isDirectory() && !directory.isSymbolicLink() && marker.isFile() && marker.nlink === 1 && !marker.isSymbolicLink() &&
        await fs.promises.readFile(file, 'utf8') === entry.id;
    } catch { return false; }
  }
  private pinned(entry: Entry): boolean {
    const references = pins.get(entry.id);
    if (references) for (const reference of references) if (!reference.deref()) references.delete(reference);
    return Boolean(references?.size);
  }
  private async lock(entry: Entry): Promise<string | undefined> {
    if (!await this.valid(entry)) return undefined;
    const file = path.join(entry.directory, LOCK), token = crypto.randomBytes(16).toString('hex');
    try { await fs.promises.writeFile(file, JSON.stringify({ pid: process.pid, token }), { flag: 'wx' }); return token; }
    catch (error) {
      if (error.code !== 'EEXIST') return undefined;
      try {
        const stat = await fs.promises.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink() || stat.size > 1024) return undefined;
        const prior = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        if (!Number.isSafeInteger(prior.pid) || alive(prior.pid)) return undefined;
        await fs.promises.unlink(file);
      } catch { return undefined; }
      try { await fs.promises.writeFile(file, JSON.stringify({ pid: process.pid, token }), { flag: 'wx' }); return token; }
      catch { return undefined; }
    }
  }
  private async unlock(entry: Entry, token: string): Promise<void> {
    if (!this.safe(entry.directory, entry)) return;
    const file = path.join(entry.directory, LOCK);
    try {
      const stat=await fs.promises.lstat(file);
      if (!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1) return;
      if (JSON.parse(await fs.promises.readFile(file, 'utf8')).token === token) await fs.promises.unlink(file);
    }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  private repurposed(entry: Entry): boolean {
    return entry.kind === 'integration-results' && this.isActiveOutput?.(entry.directory) === true;
  }
  private owns(entry: Entry, token: string): boolean {
    if (!this.safe(entry.directory, entry)) return false;
    const marker = path.join(entry.directory, MARKER), lock = path.join(entry.directory, LOCK);
    const isReceipt = (file: string, maxSize: number) => {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      return stat?.isFile() && stat.nlink === 1 && stat.size <= maxSize;
    };
    try {
      if (!isReceipt(marker, 32) || !isReceipt(lock, 1024) || fs.readFileSync(marker, 'utf8') !== entry.id) return false;
      const owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
      return owner.pid === process.pid && owner.token === token;
    } catch { return false; }
  }
  private retireIfRepurposed(entry: Entry, token: string): boolean {
    if (!this.repurposed(entry)) return false;
    if (!this.owns(entry, token)) return true;

    // Revoke deletion authority while holding the writer lock. An older in-memory index also needs this marker.
    fs.unlinkSync(path.join(entry.directory, MARKER));
    const index = path.join(this.root, 'index');
    if (this.safe(index)) fs.rmSync(path.join(index, entry.id + '.json'), { force: true });
    for (const registry of registries) if (canonical(registry.root) === canonical(this.root)) registry.entries.delete(entry.id);
    pins.delete(entry.id);
    return true;
  }
  private lease(entry: Entry, token: string): OwnedRuntimeLease {
    let released = false;
    return { directory: entry.directory, isOwned: () => !released && this.owns(entry, token), release: async (remove = false) => {
      if (released) { if (remove && !this.pinned(entry)) await this.remove(entry); return; }
      released = true; entry.used = Date.now(); entry.pid = process.pid;
      try {
        if (this.retireIfRepurposed(entry, token)) return;
        await this.save(entry);
      } finally { await this.unlock(entry, token); }
      if (remove && !this.pinned(entry)) await this.remove(entry);
      const now = Date.now(), elapsed = now - this.lastPrune;
      if (elapsed > 60000 || this.entries.size > this.limits.maxEntries && elapsed > 1000) {
        this.lastPrune = now;
        await this.prune(now);
      }
    } };
  }
  private async register(directory: string, kind: OwnedRuntimeKind, cacheKey?: string): Promise<OwnedRuntimeLease> {
    const entry: Entry = { version: 1, id: crypto.randomBytes(16).toString('hex'), directory: path.resolve(directory), kind,
      created: Date.now(), used: Date.now(), pid: process.pid, cacheKey };
    if (!this.safe(directory)) {
      entry.output = this.workspaceOutput?.();
      entry.identity = directoryIdentity(directory);
      if (!entry.output || !this.safe(directory, entry)) throw new Error('Unsafe owned runtime directory.');
    }
    await fs.promises.writeFile(path.join(directory, MARKER), entry.id, { flag: 'wx' });
    // Neither this registry nor another one reading the persisted index may
    // observe a reusable lane before its creator has acquired the writer lock.
    const token = await this.lock(entry);
    if (!token) throw new Error('Cannot exclusively own the new runtime directory.');
    try {
      await this.save(entry);
      this.entries.set(entry.id, entry);
      return this.lease(entry, token);
    } catch (error) {
      try {
        await this.unlock(entry, token);
        // Reuse the existing fail-closed deletion checks, including a fresh
        // lock, marker validation, reader pins and link/hardlink rejection.
        await this.remove(entry);
      } catch { /* Cleanup cannot replace the original registration failure. */ }
      throw error;
    }
  }
  async create(kind: OwnedRuntimeKind, options: { parent?: string; prefix?: string; cacheKey?: string } = {}): Promise<OwnedRuntimeLease> {
    await this.initialize();
    if (options.prefix && !/^[A-Za-z0-9-]+$/.test(options.prefix)) throw new Error('Invalid owned runtime prefix.');
    const parent = options.parent && this.canUse(options.parent) ? path.resolve(options.parent) : path.join(this.root, 'data');
    const directory = path.join(parent, (options.prefix || 'xp-') + crypto.randomBytes(6).toString('hex'));
    if (!this.safe(directory, {kind})) throw new Error('Cannot select a safe owned runtime directory.');
    await fs.promises.mkdir(parent, { recursive: true });
    if (!this.safe(directory, {kind})) throw new Error('Unsafe owned runtime directory.');
    await fs.promises.mkdir(directory);
    return this.register(directory, kind, options.cacheKey);
  }
  /** An existing directory is never adopted, even if its name looks like a UUID. */
  async createExact(kind: OwnedRuntimeKind, directory: string): Promise<OwnedRuntimeLease | undefined> {
    await this.initialize();
    if (!this.safe(directory, {kind}) || fs.existsSync(directory)) return undefined;
    await fs.promises.mkdir(path.dirname(directory), { recursive: true });
    if (!this.safe(directory, {kind})) return undefined;
    try { await fs.promises.mkdir(directory); } catch (error) { if (error.code === 'EEXIST') return undefined; throw error; }
    return this.register(directory, kind);
  }
  async acquireCache(cacheKey: string, parent?: string): Promise<OwnedRuntimeLease> {
    await this.initialize();
    if (parent && !this.canUse(parent)) throw new Error('Unsafe SDK cache directory.');
    for (const entry of [...this.entries.values()].filter(value => value.kind === 'sdk-cache' && value.cacheKey === cacheKey &&
      (!parent || inside(parent,value.directory))).sort((a,b) => b.used-a.used)) {
      if (entry.pid !== process.pid && alive(entry.pid)) continue;
      const token = await this.lock(entry);
      if (token) { entry.pid = process.pid; entry.used = Date.now(); await this.save(entry); return this.lease(entry, token); }
    }
    return this.create('sdk-cache', { parent, prefix: 'sc-', cacheKey });
  }
  private async treeBytes(directory: string, kind: OwnedRuntimeKind): Promise<number | undefined> {
    // A complete KB snapshot legitimately exceeds the legacy scratch budget.
    // This opt-in does not grant ownership or weaken any ordinary-file checks.
    const maxNodes = kind === 'git-snapshot' ? 1000000 : 100000;
    const pending = [directory];
    let bytes = 0, count = 0, unsafe = false;
    while (pending.length && !unsafe) {
      // Drain the entire bounded batch on any failure before allowing removal
      // or another registry operation to proceed. Never spawn a subtree worker.
      await Promise.all(pending.splice(-16).map(async current => {
        if (unsafe) return;
        if (++count > maxNodes) { unsafe = true; return; }
        try {
          const stat = await fs.promises.lstat(current);
          if (stat.isSymbolicLink()) { unsafe = true; return; }
          if (stat.isFile()) {
            if (stat.nlink !== 1) { unsafe = true; return; }
            bytes += stat.size; return;
          }
          if (!stat.isDirectory()) { unsafe = true; return; }
          const names = await fs.promises.readdir(current);
          // Count already-visited/in-flight nodes plus queued children before
          // allocating a very wide directory's paths into the pending queue.
          if (count + pending.length + names.length > maxNodes) { unsafe = true; return; }
          for (const name of names) {
            if (name === '.git') { unsafe = true; return; }
            pending.push(path.join(current, name));
          }
        } catch { unsafe = true; }
      }));
    }
    return unsafe ? undefined : bytes;
  }
  private async remove(entry: Entry): Promise<boolean> {
    this.refreshReaders();
    if (entry.pid !== process.pid && alive(entry.pid)) return false;
    if (this.repurposed(entry)) {
      const token = await this.lock(entry);
      if (token) try { this.retireIfRepurposed(entry, token); } finally { await this.unlock(entry, token); }
      return false;
    }
    if (this.pinned(entry)) return false;
    for (const registry of registries) for (const child of registry.entries.values()) {
      if (child.id===entry.id || !inside(entry.directory,child.directory)) continue;
      if (registry.pinned(child) || child.pid!==process.pid && alive(child.pid)) return false;
      try {
        const file=path.join(child.directory,LOCK),stat=await fs.promises.lstat(file);
        if(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1){
          const lock=JSON.parse(await fs.promises.readFile(file,'utf8'));
          if(Number.isSafeInteger(lock.pid)&&alive(lock.pid))return false;
        }
      }catch{ /* A missing child lock does not imply an active writer. */ }
    }
    const token = await this.lock(entry);
    if (!token) return false;
    activeRemovals.add(entry.id);
    let moved = false;
    try {
      if (this.retireIfRepurposed(entry, token)) return false;
      if (!await this.valid(entry) || this.pinned(entry) || await this.treeBytes(entry.directory, entry.kind) === undefined) return false;
      // Move the validated tree out of its place atomically and record where, before deleting: an
      // interrupted delete (window closed mid-way) used to leave a half tree whose ownership marker
      // could already be gone, so no later prune would ever touch it again.
      const trash = entry.directory + '.xp-trash-' + crypto.randomBytes(6).toString('hex');
      let recorded = false;
      try { entry.trash = trash; entry.pid = process.pid; await this.save(entry); recorded = true; }
      catch { entry.trash = undefined; /* No index write (e.g. a failed registration): delete in place. */ }
      if (this.retireIfRepurposed(entry, token)) return false;
      const guardedMove = Boolean(entry.output) || entry.kind === 'integration-results' && this.isActiveOutput !== undefined;
      if (guardedMove && !this.owns(entry, token)) return false;
      if (recorded) {
        try {
          // A configured output can change during any await. Check and move in the same turn.
          if (guardedMove) fs.renameSync(entry.directory, trash);
          else await fs.promises.rename(entry.directory, trash);
          moved = true;
        }
        catch { entry.trash = undefined; await this.save(entry).catch(() => undefined); }
      }
      if (!moved) {
        if (guardedMove) { this.retireIfRepurposed(entry, token); return false; }
        await fs.promises.rm(entry.directory, { recursive: true, force: false });
        await fs.promises.rm(path.join(this.root, 'index', entry.id + '.json'), { force: true });
        this.entries.delete(entry.id); pins.delete(entry.id); return true;
      }
      return await this.removeTrash(entry, false);
    } finally {
      try { if (!moved) await this.unlock(entry, token); }
      finally { activeRemovals.delete(entry.id); }
    }
  }

  /** Finish a recorded removal; `verify` re-checks the moved tree when resuming another session's delete. */
  private async removeTrash(entry: Entry, verify: boolean): Promise<boolean> {
    const trash = entry.trash;
    const prefix = entry.directory + '.xp-trash-';
    if (!trash || !trash.startsWith(prefix) || !/^[a-f0-9]{12}$/.test(trash.slice(prefix.length)))
      return false;
    try {
      const stat = await fs.promises.lstat(trash);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !this.safe(trash, entry)) return false;
      if (verify && await this.treeBytes(trash, entry.kind) === undefined) return false;
      await removeTree(trash);
    } catch (error) { if (error.code !== 'ENOENT') return false; }
    await fs.promises.rm(path.join(this.root, 'index', entry.id + '.json'), { force: true });
    this.entries.delete(entry.id); pins.delete(entry.id); return true;
  }
  async prune(now = Date.now()): Promise<string[]> {
    await this.initialize(); this.lastPrune = now;
    this.refreshReaders();
    const candidates: { entry: Entry; bytes: number }[] = [];
    for (const entry of [...this.entries.values()]) {
      if (activeRemovals.has(entry.id)) continue;
      // Resume a removal that a closed window or crash interrupted (never one still running here).
      if (entry.trash) {
        if (entry.pid === process.pid || !alive(entry.pid)) {
          activeRemovals.add(entry.id);
          try { await this.removeTrash(entry, true); }
          finally { activeRemovals.delete(entry.id); }
        }
        continue;
      }
      if (this.repurposed(entry)) { await this.remove(entry); continue; }
      if (!await this.valid(entry)) {
        try { await fs.promises.lstat(entry.directory); }
        catch(error) { if(error.code==='ENOENT' && !activeRemovals.has(entry.id) && !entry.trash){
          await fs.promises.rm(path.join(this.root,'index',entry.id+'.json'),{force:true});this.entries.delete(entry.id);pins.delete(entry.id);
        }}
        continue;
      }
      const bytes = await this.treeBytes(entry.directory, entry.kind);
      if (bytes !== undefined) candidates.push({ entry, bytes });
    }
    let total = candidates.reduce((sum, value) => sum + value.bytes, 0), count = candidates.length;
    const removed: string[] = [];
    // Keep the two newest cache lanes warm unless they alone exceed the byte limit.
    const warm = new Set(candidates.filter(value => value.entry.kind === 'sdk-cache').sort((a,b) => b.entry.used-a.entry.used).slice(0,2).map(value => value.entry.id));
    for (const { entry, bytes } of candidates.sort((a,b) => a.entry.used-b.entry.used)) {
      if (warm.has(entry.id) && total <= this.limits.maxBytes) continue;
      const age = entry.kind === 'sdk-config' ? Math.min(this.limits.maxAgeMs, 24*60*60*1000) : this.limits.maxAgeMs;
      // A branch snapshot is disposable: once its session is gone, nobody can reuse it.
      const orphanSnapshot = entry.kind === 'git-snapshot' && entry.pid !== process.pid && !alive(entry.pid);
      if (!orphanSnapshot && now-entry.used <= age && count <= this.limits.maxEntries && total <= this.limits.maxBytes) continue;
      if (await this.remove(entry)) { total -= bytes; count--; removed.push(entry.directory); }
    }
    return removed;
  }
}
