import * as fs from 'fs';
import * as path from 'path';

const XP_GLOBAL_STORAGE = '${xpGlobalStorage}';
const STORAGE_TOKENS = [XP_GLOBAL_STORAGE, '${globalStorage}'];
const LEGACY_KBT_PATH =
  /[\\/]globalStorage[\\/]securityexpertscommunity\.xp[\\/]kbt(?:[\\/](.*))?$/i;

function isWithinParent(relative: string): boolean {
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export function isWithinHostPath(value: string, parent: string): boolean {
  return isWithinParent(path.relative(parent, value));
}

function resolveWithinStorage(storage: string, suffix: string): string | undefined {
  const resolved = path.resolve(storage, ...suffix.split('/'));
  return isWithinHostPath(resolved, storage) ? resolved : undefined;
}

export function getHostStorageToken(value: string): string | undefined {
  return STORAGE_TOKENS.find((token) => value?.startsWith(token));
}

export function resolveHostPath(value: string, storage: string): string {
  const token = getHostStorageToken(value);
  if (!token) {
    return value;
  }
  if (value === token) {
    return storage;
  }
  if (value.startsWith(token + '/')) {
    return resolveWithinStorage(storage, value.slice(token.length + 1)) ?? value;
  }

  return value;
}

export function resolveKbtHostPath(value: string, storage: string): string {
  const resolved = resolveHostPath(value, storage);
  if (!resolved || resolved !== value) {
    return resolved;
  }
  if (getHostStorageToken(value)) {
    return undefined;
  }
  return recoverLegacyKbtPath(value, storage);
}

function recoverLegacyKbtPath(value: string, storage: string): string {
  if (!path.isAbsolute(value) && !path.win32.isAbsolute(value)) {
    return value;
  }
  const match = LEGACY_KBT_PATH.exec(value);
  if (!match || fs.existsSync(value)) {
    return value;
  }

  const suffix = (match[1] ?? '').replace(/\\/g, '/');
  const restoredPath = resolveWithinStorage(path.join(storage, 'kbt'), suffix);
  return restoredPath && fs.existsSync(restoredPath) ? restoredPath : value;
}

export function storeHostPath(value: string, storage: string): string {
  if (!value || !path.isAbsolute(value)) {
    return value;
  }
  const relative = path.relative(storage, value);
  if (!isWithinParent(relative)) {
    return value;
  }

  return relative ? XP_GLOBAL_STORAGE + '/' + relative.split(path.sep).join('/') : XP_GLOBAL_STORAGE;
}
