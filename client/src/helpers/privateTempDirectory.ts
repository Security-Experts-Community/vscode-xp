import * as fs from 'fs';
import {randomUUID} from 'crypto';

/** Own one exclusive leaf in the requested parent; never adopt or remove collisions. */
export async function createPrivateTempDirectory(prefix: string): Promise<string> {
  if (process.platform !== 'win32' || prefix.length + 6 < 240) {
    try {return await fs.promises.mkdtemp(prefix);}
    catch (error) {if (process.platform !== 'win32' || error.code !== 'ENAMETOOLONG') throw error;}
  }
  let collision: Error;
  for (let attempt = 0; attempt < 8; attempt++) {
    const directory = prefix + randomUUID();
    try {await fs.promises.mkdir(directory, {mode: 0o700}); return directory;}
    catch (error) {if (error.code !== 'EEXIST') throw error; collision = error;}
  }
  throw collision;
}
