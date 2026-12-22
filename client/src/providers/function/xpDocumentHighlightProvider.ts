import * as vscode from 'vscode';
import * as fs from 'fs';
import * as classTransformer from 'class-transformer';

import { Configuration } from '../../models/configuration';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { CompleteSignature } from './completeSignature';
import { RegExpHelper } from '../../helpers/regExpHelper';
import { FunctionsLocalePathLocator } from '../../models/locator/functionsLocalePathLocator';
import { Log } from '../../extension';

export class XpDocumentHighlightProvider implements vscode.DocumentSemanticTokensProvider {
  public static async init(
    config: Configuration,
    legend: vscode.SemanticTokensLegend
  ): Promise<XpDocumentHighlightProvider> {
    // Считываем автодополнение функций
    const locator = new FunctionsLocalePathLocator(
      vscode.env.language,
      config.getContext().extensionPath
    );
    const signaturesFilePath = locator.getLocaleFilePath();
    if (!fs.existsSync(signaturesFilePath)) {
      Log.warn(`Function description file at path ${signaturesFilePath} not found`);
      return;
    }

    const signaturesFileContent = await FileSystemHelper.readContentFile(signaturesFilePath);
    const functionSignaturesPlain = JSON.parse(signaturesFileContent);

    const functionNames = Array.from(functionSignaturesPlain)
      .map((s) => classTransformer.plainToInstance(CompleteSignature, s))
      .map((s) => s.name);

    const xpDocumentHighlightProvider = new XpDocumentHighlightProvider(functionNames, legend);
    config.getContext().subscriptions.push(
      vscode.languages.registerDocumentSemanticTokensProvider(
        [
          {
            scheme: 'file',
            language: 'xp'
          },
          {
            scheme: 'file',
            language: 'co'
          },
          {
            scheme: 'file',
            language: 'en'
          },
          {
            scheme: 'file',
            language: 'agr'
          },
          {
            scheme: 'file',
            language: 'flt'
          }
        ],
        xpDocumentHighlightProvider,
        legend
      )
    );

    return xpDocumentHighlightProvider;
  }

  constructor(
    private functionNames: string[],
    private legend: vscode.SemanticTokensLegend
  ) {}

  provideDocumentSemanticTokens(
    document: vscode.TextDocument,
    token: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.SemanticTokens> {
    if (token?.isCancellationRequested) return undefined;
    const tokensBuilder = new vscode.SemanticTokensBuilder(this.legend);
    const ranges = RegExpHelper.parseFunctionCalls(
      document.getText(), 0, this.functionNames, offset => document.positionAt(offset)
    );
    for (const range of ranges) {
      if (token?.isCancellationRequested) return undefined;
      tokensBuilder.push(range, 'function', []);
    }
    return tokensBuilder.build();
  }

  onDidChangeSemanticTokens?: vscode.Event<void>;
}
