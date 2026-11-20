import * as fs from 'fs';
import * as path from 'path';

const GLOBAL_STORAGE = '${globalStorage}';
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

export function resolveHostPath(value: string, storage: string): string {
  if (!value || value === GLOBAL_STORAGE) {
    return value ? storage : value;
  }
  if (value.startsWith(GLOBAL_STORAGE + '/')) {
    return resolveWithinStorage(storage, value.slice(GLOBAL_STORAGE.length + 1)) ?? value;
  }

  return value;
}

export function resolveKbtHostPath(value: string, storage: string): string {
  const resolved = resolveHostPath(value, storage);
  if (!resolved || resolved !== value) {
    return resolved;
  }
  if (value.startsWith(GLOBAL_STORAGE)) {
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

  return relative ? GLOBAL_STORAGE + '/' + relative.split(path.sep).join('/') : GLOBAL_STORAGE;
}
