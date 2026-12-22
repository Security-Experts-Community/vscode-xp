import * as vscode from 'vscode';
import * as fs from 'fs';
import * as classTransformer from 'class-transformer';

import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { CompleteSignature } from './completeSignature';
import { FunctionNameParser } from './functionNameParser';
import { Log } from '../../extension';
import { FunctionsLocalePathLocator } from '../../models/locator/functionsLocalePathLocator';

export class XpSignatureHelpProvider implements vscode.SignatureHelpProvider {
  constructor(
    private parser: FunctionNameParser,
    private signatures: CompleteSignature[]
  ) {}

  public static async init(context: vscode.ExtensionContext): Promise<XpSignatureHelpProvider> {
    const locator = new FunctionsLocalePathLocator(vscode.env.language, context.extensionPath);
    const signaturesFilePath = locator.getLocaleFilePath();

    if (!fs.existsSync(signaturesFilePath)) {
      Log.warn(`Function description file at path ${signaturesFilePath} not found`);
      return;
    }

    const signaturesFileContent = await FileSystemHelper.readContentFile(signaturesFilePath);

    const parser = new FunctionNameParser();
    const signaturesPlain = JSON.parse(signaturesFileContent);
    if (!signaturesPlain) {
      Log.warn('Не было считано ни одного описания функций');
      return new XpSignatureHelpProvider(parser, []);
    }

    const signatures = Array.from(signaturesPlain).map((s) => {
      const instance = classTransformer.plainToInstance(CompleteSignature, s);

      // Не нашел другого способа сделать интервал между параметрами и примером кода.
      const lastParamIndex = instance.params.length - 1;
      if (lastParamIndex >= 0) {
        instance.params[lastParamIndex] += '\n\n';
      }

      return instance;
    });

    const signatureProvider = new XpSignatureHelpProvider(parser, signatures);
    context.subscriptions.push(
      vscode.languages.registerSignatureHelpProvider(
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
            language: 'flt'
          },
          {
            scheme: 'file',
            language: 'agr'
          }
        ],
        signatureProvider,
        '(',
        ','
      )
    );

    return signatureProvider;
  }

  public provideSignatureHelp(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.SignatureHelp> {
    if (token?.isCancellationRequested) {
      return undefined;
    }
    const prefix = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
    const call = this.parser.parseCall(prefix, prefix.length);
    if (!call) {
      return undefined;
    }

    const matches = new Map<string, CompleteSignature>();
    for (const item of this.signatures) {
      if (item.name === call.name && !matches.has(item.signature)) matches.set(item.signature, item);
    }
    if (!matches.size) return undefined;
    const help = new vscode.SignatureHelp();
    help.signatures = [...matches.values()].map(item => this.getSignature(item))
      .sort((a, b) => a.parameters.length - b.parameters.length);
    const index = help.signatures.findIndex(item => item.parameters.length > call.activeParameter);
    help.activeSignature = index < 0 ? help.signatures.length - 1 : index;
    help.activeParameter = Math.min(call.activeParameter,
      Math.max(help.signatures[help.activeSignature].parameters.length - 1, 0));
    return help;
  }

  private getSignature(sign: CompleteSignature): vscode.SignatureInformation {
    const descriptions = new vscode.MarkdownString();

    // Описание.
    descriptions.appendMarkdown(sign.description || '');

    // Строки описания параметров.
    (sign.params || []).forEach((p) => descriptions.appendCodeblock(p));

    // Строки описания примеров.
    (sign.examples || []).forEach((p) => descriptions.appendCodeblock(p));

    const information = new vscode.SignatureInformation(sign.signature || sign.name, descriptions);
    const parameters = /\((.*)\)/.exec(sign.signature || '')?.[1];
    // Commas inside a list parameter do not introduce new arguments.
    if (parameters) {
      let depth = 0, start = 0;
      for (let i = 0; i <= parameters.length; i++) {
        const c = parameters[i];
        if (c === '[') depth++;
        if (c === ']') depth = Math.max(0, depth - 1);
        if (i !== parameters.length && (c !== ',' || depth)) continue;
        information.parameters.push(new vscode.ParameterInformation(
          parameters.slice(start, i).trim(), sign.params?.[information.parameters.length]
        ));
        start = i + 1;
      }
    }
    return information;
  }
}
