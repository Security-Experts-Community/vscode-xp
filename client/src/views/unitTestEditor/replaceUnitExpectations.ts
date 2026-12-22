import * as fs from 'fs';
import { BaseUnitTest } from '../../models/tests/baseUnitTest';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';

/** All validated expectations or rollback. Never overwrite an intervening external edit. */
export async function replaceUnitExpectations(
  changes: { test: BaseUnitTest; next: string }[]
): Promise<void> {
  const files = await Promise.all(
    changes.map(async ({ test, next }) => ({
      test,
      next,
      file: test.getTestExpectationPath(),
      before: await fs.promises.readFile(test.getTestExpectationPath(), 'utf8')
    }))
  );
  const published: typeof files = [];
  try {
    for (const file of files) {
      if ((await fs.promises.readFile(file.file, 'utf8')) !== file.before)
        throw new Error(`Файл изменился во время замены: ${file.file}`);
      await FileSystemHelper.writeContentFileIfChanged(file.file, file.next);
      published.push(file);
    }
  } catch (error) {
    const notRestored: string[] = [];
    for (const file of published.reverse()) {
      try {
        if ((await fs.promises.readFile(file.file, 'utf8')) !== file.next) {
          notRestored.push(file.file);
          continue;
        }
        await FileSystemHelper.writeContentFileIfChanged(file.file, file.before);
      } catch {
        notRestored.push(file.file);
      }
    }
    if (notRestored.length)
      throw new Error(`${error.message}. Не удалось откатить файлы: ${notRestored.join(', ')}`);
    throw error;
  }
  files.forEach(({ test, next }) => test.setTestExpectation(next));
}
