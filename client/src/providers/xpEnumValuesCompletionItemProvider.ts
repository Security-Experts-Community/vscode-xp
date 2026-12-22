import * as vscode from 'vscode';

import { Configuration } from '../models/configuration';
import { TaxonomyHelper } from '../helpers/taxonomyHelper';
import { Log } from '../extension';
import { getXpStringAtOffset, maskXpSource } from '../helpers/xpSource';

/**
 * Позволяет сформировать необходимые списки автодополнения одинаковые для всех типов контента.
 */
export class XpEnumValuesCompletionItemProvider implements vscode.CompletionItemProvider {
  constructor(private _taxonomySignatures: any[]) {}

  /**
   * Считывает в память список автодополнения функций и полей таксономии.
   * @param context контекст расширения
   * @returns возвращает настроенный провайдер.
   */
  public static async init(
    configuration: Configuration
  ): Promise<XpEnumValuesCompletionItemProvider> {
    let taxonomySignatures: any[] = [];
    try {
      // Добавляем поля таксономии.
      taxonomySignatures = await TaxonomyHelper.getTaxonomySignaturesPlain(configuration);

      if (taxonomySignatures.length == 0) {
        Log.warn('Не было считано ни одного поля таксономии');
      }
    } catch (error) {
      Log.warn(
        `Не удалось считать описания полей таксономии. Автодополнение значений enum работать не будет.`,
        error
      );
    }

    const literalItemProvider = new XpEnumValuesCompletionItemProvider(taxonomySignatures);
    configuration.getContext().subscriptions.push(
      vscode.languages.registerCompletionItemProvider(
        ['co', 'xp', 'en', 'agr', 'flt'].map(language => ({ scheme: 'file', language })),
        literalItemProvider,
        '"', "'"
      )
    );

    return literalItemProvider;
  }

  public provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    context: vscode.CompletionContext
  ): vscode.ProviderResult<vscode.CompletionItem[] | vscode.CompletionList<vscode.CompletionItem>> {
    if (position.line >= document.lineCount || token.isCancellationRequested) {
      return [];
    }

    const text = document.getText();
    const literal = getXpStringAtOffset(text, document.offsetAt(position));
    if (!literal) return [];
    const start = document.positionAt(literal.start + 1);
    if (start.line !== position.line) return [];
    // Only the assignment immediately before this literal selects its enum. Earlier
    // assignments, strings and commented examples on the same line cannot win.
    const beforeLiteral = maskXpSource(text.slice(0, literal.start));
    const field = /\$?([A-Za-z_][A-Za-z0-9_.]*)\s*(?:==|!=|=)\s*$/.exec(beforeLiteral)?.[1];
    const selected = field && Object.prototype.hasOwnProperty.call(this._taxonomySignatures, field)
      ? this._taxonomySignatures[field]
      : undefined;
    if (!selected?.enum || typeof selected.enum !== 'object') {
      return [];
    }

    const line = document.lineAt(position.line).text;
    let end = start.character;
    let escaped = false;
    for (; end < line.length; end++) {
      if (escaped) escaped = false;
      else if (line[end] === '\\') escaped = true;
      else if (line[end] === literal.quote) break;
    }
    const range = new vscode.Range(start, new vscode.Position(position.line, end));
    return Object.keys(selected.enum).map(value => {
      const item = new vscode.CompletionItem(value, vscode.CompletionItemKind.Enum);
      item.insertText = value.replace(/\\/g, '\\\\').split(literal.quote).join('\\' + literal.quote);
      item.range = range;
      return item;
    });
  }
}
