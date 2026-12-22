import * as fs from 'fs';
import locale, { ILocale } from 'locale-codes';

export abstract class BaseLocaleFileLocator {
  public readonly locale: ILocale;

  constructor(
    currentLanguageTag: string,
    private defaultLanguageTag = 'en'
  ) {
    // An unknown VS Code display language must fall back instead of crashing on locale.tag.
    this.locale = locale.getByTag(currentLanguageTag) ?? locale.getByTag(defaultLanguageTag);
  }

  public getLocaleFilePath(): string {
    const localeFunctionsFilePath = this.getLocaleFilePathImpl(this.locale.tag);
    if (fs.existsSync(localeFunctionsFilePath)) {
      return localeFunctionsFilePath;
    }

    const language = this.locale.tag.split('-')[0];
    if (language && language !== this.locale.tag) {
      const base = this.getLocaleFilePathImpl(language);
      if (fs.existsSync(base)) return base;
    }
    return this.getLocaleFilePathImpl(this.defaultLanguageTag);
  }

  protected abstract getLocaleFilePathImpl(tag: string): string;
}
