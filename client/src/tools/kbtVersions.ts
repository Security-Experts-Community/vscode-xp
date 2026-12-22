import * as fs from 'fs';
import * as path from 'path';

const KBT_VERSION_DIRECTORY_NAME = /^kbt(?:\.\d+)+(-[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/;

interface InstalledKbtVersion {
  name: string;
  hasSuffix: boolean;
}

export function listInstalledKbtVersions(directory: string): InstalledKbtVersion[] {
  const versions: InstalledKbtVersion[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const name = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
    const match = KBT_VERSION_DIRECTORY_NAME.exec(name);
    if (!match) {
      continue;
    }

    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDirectory = fs.statSync(path.join(directory, entry.name)).isDirectory();
      } catch {
        // Недоступная ссылка не должна скрывать остальные версии.
        continue;
      }
    }
    if (isDirectory) {
      versions.push({ name: entry.name, hasSuffix: match[1] !== undefined });
    }
  }
  return versions;
}
