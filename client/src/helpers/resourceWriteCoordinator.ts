import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AsyncLocalStorage } from 'async_hooks';
import { noteAgentWrite } from './agentWriteTracking';

interface WriteLease { token: string; file: string; references: number }
export class ContentWriteConflictError extends Error {
  constructor(message: string, public readonly kind: 'busy' | 'recovery' = 'busy', public readonly recoveryPaths: string[] = []) {
    super(message); this.name = 'ContentWriteConflictError';
  }
}
const ownership = new AsyncLocalStorage<ReadonlyMap<string, WriteLease>>();
// TEMP may differ between windows, development hosts or tool invocations.
const lockDirectory = path.join(os.homedir(), '.vscode-xp', 'writer-locks-v1');
const contains = (parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};
const overlaps = (left: string, right: string) => contains(left, right) || contains(right, left);

/** Resolve existing ancestors, including junctions, before assigning a writer owner. */
export function canonicalWriteResource(resource: string): string {
  let current = path.resolve(resource);
  const tail: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current)); current = parent;
  }
  const resolved = path.join(fs.realpathSync.native(current), ...tail);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function contentWriteLockPath(resource: string): string {
  return path.join(lockDirectory, crypto.createHash('sha256').update(canonicalWriteResource(resource)).digest('hex') + '.lock');
}

/**
 * Cross-window/process exclusion for cooperating XP writers. No waiting behind a
 * UI save: the second form reports Busy and must retry/reload its baseline.
 * An abandoned lock is retained for explicit recovery, never stolen by a timer.
 * This is not a lock on arbitrary external editors; publication still needs its
 * own byte/version fence and non-overwriting recovery.
 */
/**
 * A live PID alone is not proof: after a crash/reload the PID can be reused by an unrelated
 * process and the lock read "busy" forever. Writers hold locks for one save/apply, so a lock far
 * older than any write is reported for recovery (never removed automatically).
 */
const STALE_WRITER_LOCK_MS = 30 * 60 * 1000;
function writerLooksActive(record: { pid?: unknown; created?: unknown } | undefined): boolean {
  if (!Number.isInteger(record?.pid) || (record.pid as number) <= 0) return true; // fail closed
  try { process.kill(record.pid as number, 0); } catch (probe) { if (probe.code === 'ESRCH') return false; }
  const created = typeof record.created === 'string' ? Date.parse(record.created) : NaN;
  return !(Number.isFinite(created) && Date.now() - created > STALE_WRITER_LOCK_MS);
}

export async function withContentWriteLocks<T>(roots: readonly string[], action: () => Promise<T>): Promise<T> {
  // An agent request must not start writing after its runtime was reconfigured.
  noteAgentWrite();
  const resources = [...new Set(roots.map(canonicalWriteResource))].sort();
  const inherited = new Map([...(ownership.getStore() || [])].filter(([, lease]) => lease.references > 0));
  const acquired: WriteLease[] = [];
  const reused = new Set<WriteLease>();
  fs.mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
  const directory = fs.lstatSync(lockDirectory);
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new ContentWriteConflictError('Invalid XP writer lock directory', 'recovery', [lockDirectory]);
  try {
    // The gate is held only while registering claims (no await, no content I/O).
    // This makes ancestor/descendant exclusion atomic across independent hosts.
    const gate = path.join(lockDirectory, 'registry.gate');
    let gateFd: number;
    for (let attempt = 0; gateFd === undefined; attempt++) {
      try { gateFd = fs.openSync(gate, 'wx', 0o600); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (attempt >= 100) throw new ContentWriteConflictError(`XP: writer registration requires recovery if its process has exited: ${gate}`, 'recovery', [gate]);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    const gateToken = crypto.randomBytes(24).toString('hex');
    const gateIdentity = fs.fstatSync(gateFd);
    let gateFailure: Error | undefined;
    try {
      fs.writeFileSync(gateFd, JSON.stringify({ token: gateToken, pid: process.pid }));
      // ALS can outlive the operation that created it (detached promise/timer).
      // Only live shared lease objects grant reentrancy, never a copied token.
      for (const [resource, lease] of inherited) if (lease.references <= 0) inherited.delete(resource);
      const inheritedTokens = new Set([...inherited.values()].map(lease => lease.token));
      for (const name of fs.readdirSync(lockDirectory).filter(name => name.endsWith('.lock'))) {
        const file = path.join(lockDirectory, name);
        let record: any;
        try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') continue; throw new ContentWriteConflictError(`XP: invalid writer lock requires recovery: ${file}`, 'recovery', [file]); }
        if (inheritedTokens.has(record.token)) continue;
        if (typeof record.resource !== 'string' || !Number.isInteger(record.pid)) throw new ContentWriteConflictError(`XP: invalid writer lock requires recovery: ${file}`, 'recovery', [file]);
        if (!resources.some(resource => overlaps(resource, record.resource))) continue;
        const active = writerLooksActive(record);
        throw new ContentWriteConflictError(active
          ? 'XP: another operation is writing this content. Wait for it to finish and retry.'
          : `XP: an interrupted writer requires recovery. Verify no operation is active before removing its lock: ${file}`, active ? 'busy' : 'recovery', [file]);
      }
    for (const resource of resources) {
      if ([...inherited.keys()].some(parent => contains(parent, resource))) continue;
      const file = contentWriteLockPath(resource);
      const token = crypto.randomBytes(24).toString('hex');
      let fd: number;
      try { fd = fs.openSync(file, 'wx', 0o600); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let record: any;
        try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* fail closed */ }
        const active = writerLooksActive(record);
        throw new ContentWriteConflictError(active
          ? 'XP: another operation is writing this content. Wait for it to finish and retry.'
          : `XP: an interrupted writer requires recovery. Verify no operation is active before removing its lock: ${file}`, active ? 'busy' : 'recovery', [file]);
      }
      try { fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, resource, created: new Date().toISOString() })); }
      catch (error) { fs.closeSync(fd); fs.unlinkSync(file); throw error; }
      fs.closeSync(fd);
      acquired.push({ file, token, references: 1 });
    }
    for (const [resource, lease] of inherited) if (resources.some(root => overlaps(resource, root))) {
      lease.references++; reused.add(lease);
    }
    } catch (error) { gateFailure = error; throw error; }
    finally {
      // A failed write may have left an empty/partial record. Ownership is the
      // exclusively opened inode, not successfully parsed JSON. Keep the original
      // ENOSPC/permission error instead of masking it with JSON.parse/cleanup.
      try {
        fs.closeSync(gateFd);
        const current = fs.lstatSync(gate);
        if (current.dev === gateIdentity.dev && current.ino === gateIdentity.ino) fs.unlinkSync(gate);
        else throw new ContentWriteConflictError(`XP writer registry changed; recovery required: ${gate}`, 'recovery', [gate]);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          if (gateFailure) gateFailure.message += `; registry cleanup: ${error.message}`;
          else throw error;
        }
      }
    }
    const context = new Map(inherited);
    for (const lease of acquired) context.set(JSON.parse(fs.readFileSync(lease.file, 'utf8')).resource, lease);
    return await ownership.run(context, action);
  } finally {
    for (const lease of [...acquired.reverse(), ...reused]) {
      if (--lease.references > 0) continue;
      const { file, token } = lease;
      // Never remove a different owner's lock, even during error cleanup.
      try {
        if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

export function withContentWriteLock<T>(root: string, action: () => Promise<T>): Promise<T> {
  return withContentWriteLocks([root], action);
}
