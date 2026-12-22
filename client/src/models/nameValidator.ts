import * as fs from 'fs';
import * as path from 'path';

import { KbHelper } from '../helpers/kbHelper';
import { Configuration } from './configuration';

export class NameValidator {
  /**
   * Проверяет единицу контента на удовлетворение ограничением по именованию и возвращает ошибку в виде строки.
   * @param name имя item-а
   * @returns описание ошибки
   */
  public static validate(name: string, config: Configuration, parentPath: string, currentPath?: string, identifierRequired = false): string {
    const trimmed = name.trim();

    if (trimmed === '') {
      return config.getMessage('EmptyName');
    }

    // Корректность имени директории с точки зрения ОС.
    // Английский язык
    const englishAlphabet = /^[a-zA-Z0-9_]*$/;
    if (
      trimmed.includes('>') ||
      trimmed.includes('<') ||
      trimmed.includes(':') ||
      trimmed.includes('"') ||
      trimmed.includes('/') ||
      trimmed.includes('|') ||
      trimmed.includes('?') ||
      trimmed.includes('*') ||
      !englishAlphabet.test(trimmed) ||
      (identifierRequired && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed))
    )
      return config.getMessage('NameContainsInvalidCharacters');

    // Не используем штатные директории контента.
    const contentSubDirectories = KbHelper.getContentSubDirectories();
    if (contentSubDirectories.some(directory => directory.toLowerCase() === trimmed.toLowerCase()) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(trimmed)) return config.getMessage('NameReserved');

    // Невозможность создать уже созданную директорию.
    const newFolderPath = path.join(parentPath, trimmed);
    if (fs.existsSync(newFolderPath)) {
      // Electron can preserve the requested spelling of a case-only alias in realpathSync.
      if (currentPath && path.basename(currentPath).toLowerCase() === trimmed.toLowerCase()) {
        try {
          const from = fs.lstatSync(currentPath, { bigint: true });
          const to = fs.lstatSync(newFolderPath, { bigint: true });
          if (from.isDirectory() && to.isDirectory() && !from.isSymbolicLink() && !to.isSymbolicLink() &&
            from.dev === to.dev && from.ino === to.ino && (from.ino !== BigInt(0) ||
              path.resolve(currentPath) === path.resolve(newFolderPath))) return undefined;
        } catch { /* Missing or inaccessible during validation. Never grant a replacement. */ }
      }
      return config.getMessage('AlreadyExists');
    }
  }
}
