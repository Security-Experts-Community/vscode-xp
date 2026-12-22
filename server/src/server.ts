import {
  createConnection,
  TextDocuments,
  Diagnostic,
  ProposedFeatures,
  InitializeParams,
  DidChangeConfigurationNotification,
  CompletionItem,
  CompletionItemKind,
  TextDocumentPositionParams,
  TextDocumentSyncKind,
  InitializeResult
} from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';
import { LowerFunctionResultValidator } from './validator/lowerFunctionResultValidator';
import { IValidator } from './validator/IValidator';
import { WhitelistingAndAlertKeyValidator } from './validator/whitelistingAndAlertkeyValidator';
import { WhitelistingAndRuleNameValidator } from './validator/whitelistingAndRuleNameValidator';
import { NestedLowerValidator } from './validator/nestedLowerValidator';
import { ImportanceAndSeverityValidator } from './validator/importanceAndSeverityValidator';
import { FilterEqualsValidator } from './validator/filterEqualsValidator';
import { CorrectnessAssignmentOnBlocks } from './validator/correctnessAssignmentOnBlocks';
import { TypeToStringConversionValidator } from './validator/typeToStringConvertionValidator';

const connection = createConnection(ProposedFeatures.all);
const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);
const validators: IValidator[] = [];

let hasConfigurationCapability = false;
let hasConfigurationRegistration = false;
let hasWorkspaceFolderCapability = false;

connection.onInitialize((params: InitializeParams) => {
  validators.push(
    new FilterEqualsValidator(params.locale),
    new CorrectnessAssignmentOnBlocks(params.locale),
    new LowerFunctionResultValidator(params.locale),
    new WhitelistingAndAlertKeyValidator(params.locale),
    new WhitelistingAndRuleNameValidator(params.locale),
    new NestedLowerValidator(params.locale),
    new ImportanceAndSeverityValidator(params.locale),
    new TypeToStringConversionValidator(params.locale)
  );

  const capabilities = params.capabilities;

  hasConfigurationCapability = !!capabilities.workspace?.configuration;
  hasConfigurationRegistration = !!capabilities.workspace?.didChangeConfiguration?.dynamicRegistration;
  hasWorkspaceFolderCapability = !!capabilities.workspace?.workspaceFolders;

  const result: InitializeResult = {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: {
        resolveProvider: true
      }
    }
  };
  if (hasWorkspaceFolderCapability) {
    result.capabilities.workspace = {
      workspaceFolders: {
        supported: true
      }
    };
  }
  return result;
});

connection.onInitialized(() => {
  if (hasConfigurationRegistration) {
    void connection.client.register(DidChangeConfigurationNotification.type, {
      section: 'languageServer.maxNumberOfProblems'
    }).then(undefined, error => {
      connection.console.error('XP configuration registration failed: ' + String(error));
    });
  }
  if (hasWorkspaceFolderCapability) {
    connection.workspace.onDidChangeWorkspaceFolders((_event) => {
      connection.console.log('Workspace folder change event received.');
    });
  }
});

interface DocumentSettings {
  maxNumberOfProblems: number;
}

const defaultSettings: DocumentSettings = { maxNumberOfProblems: 1000 };
let globalSettings: DocumentSettings = defaultSettings;

const requests = new Map<string, symbol>();
const documentSettings: Map<string, Thenable<DocumentSettings>> = new Map();

connection.onDidChangeConfiguration((change) => {
  if (hasConfigurationCapability) {
    documentSettings.clear();
  } else {
    globalSettings = <DocumentSettings>(change.settings?.languageServer ?? defaultSettings);
  }

  // Revalidate all open text documents
  documents.all().forEach(validateTextDocument);
});

function getDocumentSettings(resource: string): Thenable<DocumentSettings> {
  if (!hasConfigurationCapability) {
    return Promise.resolve(globalSettings);
  }
  let result = documentSettings.get(resource);
  if (!result) {
    result = Promise.resolve(connection.workspace.getConfiguration({
      scopeUri: resource,
      section: 'languageServer'
    })).then(value => value ?? defaultSettings);
    documentSettings.set(resource, result);
  }
  return result;
}

documents.onDidClose((e) => {
  requests.delete(e.document.uri);
  documentSettings.delete(e.document.uri);
  void Promise.resolve(connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] })).catch(error => {
    connection.console.error('XP diagnostics could not be cleared: ' + String(error));
  });
});

documents.onDidChangeContent((change) => {
  validateTextDocument(change.document);
});

async function validateTextDocument(textDocument: TextDocument): Promise<void> {
  const { uri, version } = textDocument;
  const ticket = Symbol();
  requests.set(uri, ticket);
  const current = () => requests.get(uri) === ticket && version === textDocument.version;
  try {
    const settings = await getDocumentSettings(uri);
    if (!current()) return;
    const raw = settings?.maxNumberOfProblems;
    const limit = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : defaultSettings.maxNumberOfProblems;
    const diagnostics: Diagnostic[] = [];
    for (const validator of validators) {
      if (diagnostics.length >= limit) break;
      const result = validator.validate(textDocument, limit - diagnostics.length);
      for (const diagnostic of result) diagnostics.push(diagnostic);
    }
    if (current()) await connection.sendDiagnostics({ uri, version, diagnostics });
  } catch (error) {
    if (current()) {
      documentSettings.delete(uri);
      connection.console.error('XP validation failed: ' + String(error));
    }
  } finally {
    if (current()) requests.delete(uri);
  }
}

connection.onDidChangeWatchedFiles((change) => {
  connection.console.log('Получили информацию об изменении файла.');
});

connection.onCompletion((textDocumentPosition: TextDocumentPositionParams): CompletionItem[] => {
  return [];
});

connection.onCompletionResolve((item: CompletionItem): CompletionItem => {
  return item;
});

documents.listen(connection);
connection.listen();
