import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

async function readSchema(file: string, allowEmpty = false): Promise<string | undefined> {
  try {
    const text = await fs.promises.readFile(file, 'utf8');
    const schema = JSON.parse(text);
    if (
      schema &&
      typeof schema === 'object' &&
      !Array.isArray(schema) &&
      (allowEmpty || Object.keys(schema).length)
    ) {
      return text;
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
}

async function replaceSchema(target: string, text: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = target + '.' + randomBytes(8).toString('hex');
  try {
    await fs.promises.writeFile(tmp, text, { flag: 'wx' });
    await fs.promises.rename(tmp, target);
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
}

export async function ensureSchema(target: string, legacyFiles: string[]): Promise<void> {
  if (await readSchema(target, true)) return;
  for (const file of legacyFiles) {
    const text = await readSchema(file);
    if (text) {
      await replaceSchema(target, text);
      return;
    }
  }
  // Другое окно могло уже опубликовать схему после нашей проверки.
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.promises.writeFile(target, '{}', { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!(await readSchema(target, true))) await replaceSchema(target, '{}');
  }
}

export async function publishSchema(
  source: string,
  target: string,
  restoreOnly = false,
  beforeWrite?: () => Promise<void>
): Promise<boolean> {
  let current = await readSchema(target);
  if (restoreOnly && current) return true;
  if (beforeWrite) {
    await beforeWrite();
    // Another window may have restored or replaced the schema during the fence.
    current = await readSchema(target);
    if (restoreOnly && current) return true;
  }
  const text = await readSchema(source);
  // SIEMJ создаёт пустой объект и при отсутствии исходных ТС.
  if (!text) return false;
  if (text !== current) await replaceSchema(target, text);
  return true;
}
