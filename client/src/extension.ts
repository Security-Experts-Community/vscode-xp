import * as path from 'path';
import * as vscode from 'vscode';
import * as os from 'os';
import { spawn } from 'child_process';

import { workspace, ExtensionContext } from 'vscode';

import {
  DidChangeConfigurationNotification,
  InitializeParams,
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  StreamInfo,
  TransportKind
} from 'vscode-languageclient/node';

import { XpSignatureHelpProvider } from './providers/function/xpSignatureHelpProvider';
import { XpRenameProvide } from './providers/xpRenameProvider';
import { UnitTestContentEditorViewProvider } from './views/unitTestEditor/unitTestEditorViewProvider';
import { IntegrationTestEditorViewProvider } from './views/integrationTests/integrationTestEditorViewProvider';
import { MetainfoViewProvider } from './views/metaInfo/metainfoViewProvider';
import { Configuration, LspTaxonomyPaths } from './models/configuration';
import { XpCompletionItemProvider } from './providers/xpCompletionItemProvider';
import { ContentTreeProvider } from './views/contentTree/contentTreeProvider';
import { RunningCorrelationGraphProvider } from './views/correlationGraph/runningCorrelationGraphProvider';
import { TableListsEditorViewProvider } from './views/tableListsEditor/tableListsEditorViewProvider';
import { XpDocumentHighlightProvider } from './providers/function/xpDocumentHighlightProvider';
import { SetContentTypeCommand } from './contentType/setContentTypeCommand';
import { YamlHelper } from './helpers/yamlHelper';
import { InitKBRootCommand } from './views/contentTree/commands/initKnowledgebaseRootCommand';
import { XPPackingTaskProvider } from './providers/xpCustomTaskProvider';
import { ExceptionHelper } from './helpers/exceptionHelper';
import { FileSystemHelper } from './helpers/fileSystemHelper';
import { XpEnumValuesCompletionItemProvider } from './providers/xpEnumValuesCompletionItemProvider';
import { Logger } from './logger';
import { RetroCorrelationViewController } from './views/retroCorrelation/retroCorrelationViewProvider';
import { XpHoverProvider } from './providers/xpHoverProvider';
import { UserSettingsManager as UserSettingsManager } from './models/content/userSettingsManager';
import { LocalizationEditorViewProvider } from './views/localization/localizationEditorViewProvider';
import { showActiveToolPaths } from './models/command/showActiveToolPaths';
import { ClearRuntimeFilesCommand } from './models/command/clearRuntimeFilesCommand';
import { CommonCommands } from './models/command/commonCommands';
import { ToolsManager } from './models/content/toolsManager';
import { SetKBTVersionCommand } from './models/siemj/setKBTVersionCommand';
import {
  dockerTaxonomyPaths,
  dockerUriConverters,
  prepareDockerInitializeParams,
  resolveLanguageServer
} from './tools/languageServer';
import type { PathMapper } from './tools/pathMapper';
import { MacOSContainerSetup } from './tools/macosContainerSetup';
import { XpDocumentFormattingProvider } from './providers/xpDocumentFormattingProvider';
import { TestResultsCommands } from './views/testResults/testResultsCommands';
import { AgentServiceContainer, reportAgentLspState } from './agentApi/agentServiceContainer';
import { McpServerController } from './mcp/mcpServerController';
import { RepositoryDiagnosticsCommands } from './views/diagnostics/repositoryDiagnosticsCommands';
import { MetadataMergeCommands } from './views/diagnostics/metadataMergeCommands';
import { EditorDocumentSession } from './views/editorDocumentSession';
import { SiemjManager } from './models/siemj/siemjManager';
import { NativeLspPaths, prepareNativeLspSchema, withNativeLspPaths } from './tools/nativeLspSchema';
import { NativeStartupRevalidation } from './tools/nativeStartupRevalidation';

export let Log: Logger;
export let agentServices: AgentServiceContainer | undefined;
let mcpController: McpServerController | undefined;
let client: LanguageClient | undefined;
let nativeLspCancellation: vscode.CancellationTokenSource | undefined;
let siemCustomPackingTaskProvider: vscode.Disposable | undefined;

interface LspStartupResult {
  client?: LanguageClient;
  startNative?: (token: vscode.CancellationToken) => Promise<boolean>;
  updateNativeTaxonomy?: (paths: LspTaxonomyPaths) => Promise<void>;
  builtInLspDisabled: boolean;
}

class XpLanguageClient extends LanguageClient {
  public constructor(
    id: string,
    name: string,
    serverOptions: ServerOptions,
    clientOptions: LanguageClientOptions,
    private readonly dockerMapper?: PathMapper
  ) {
    super(id, name, serverOptions, clientOptions);
  }

  protected fillInitializeParams(params: InitializeParams): void {
    super.fillInitializeParams(params);

    const capabilities = (params.capabilities ??= {} as InitializeParams['capabilities']);
    const workspaceCapabilities = ((capabilities as any).workspace ??= {});
    if (workspaceCapabilities.workspaceFolders === undefined) {
      workspaceCapabilities.workspaceFolders = true;
    }

    if (this.dockerMapper) {
      prepareDockerInitializeParams(params, this.dockerMapper);
    }

    const textDocumentCapabilities = ((capabilities as any).textDocument ??= {});
    const semanticTokens = (textDocumentCapabilities.semanticTokens ??= {});
    semanticTokens.dynamicRegistration ??= false;
    semanticTokens.requests ??= { range: false, full: { delta: false } };
    semanticTokens.tokenTypes ??= [];
    semanticTokens.tokenModifiers ??= [];
    semanticTokens.formats ??= ['relative'];
    semanticTokens.multilineTokenSupport ??= true;
    semanticTokens.overlappingTokenSupport ??= true;
  }
}

function startAgentServices(config: Configuration, context: ExtensionContext): void {
  agentServices = new AgentServiceContainer(config, Log);
  mcpController = new McpServerController(config, agentServices, Log);
  context.subscriptions.push(agentServices, mcpController);
  mcpController.initialize(context.subscriptions);
}

export async function activate(context: ExtensionContext): Promise<void> {
  try {
    // Инициализация реестр глобальных параметров.
    const config = await Configuration.init(context);
    Log = Logger.init(config);
    new TestResultsCommands(config, context);
    new RepositoryDiagnosticsCommands(config, context);
    new MetadataMergeCommands(config, context);
    context.subscriptions.push(
      vscode.commands.registerCommand('xp.commonCommands.showActiveToolPaths', () =>
        showActiveToolPaths(config)
      )
    );

    let extensionVersion;
    try {
      const packageFilePath = path.resolve(__dirname, '../../package.json');
      const packageFileContent = await FileSystemHelper.readContentFile(packageFilePath);
      extensionVersion = JSON.parse(packageFileContent).version;
    } catch (error) {
      Log.warn(`Failed to get the extension version`, error);
    }

    Log.info(
      `Extension activation ${extensionVersion ?? ''} has started '${Configuration.getExtensionDisplayName()}'`
    );

    // Информация по ОС
    Log.info(`OS Platform: ${os.platform()}`);
    Log.info(`OS Type: ${os.type()}`);
    Log.info(`OS Release: ${os.release()}`);

    if (!vscode.workspace.workspaceFolders?.length) {
      CommonCommands.init(config);
      ClearRuntimeFilesCommand.init(config);
      await InitKBRootCommand.init(config);
      await ContentTreeProvider.init(config, undefined);
      reportAgentLspState('unavailable');
      startAgentServices(config, context);
      return;
    }

    await UserSettingsManager.init(config);
    // await ToolsManager.init(config);

    await config.autoSelectKbtVersionIfNeeded();

    try {
      await config.checkUserSetting();
    } catch (error) {
      ExceptionHelper.show(error);
    }

    await MacOSContainerSetup.maybePrompt(config);

    ClearRuntimeFilesCommand.init(config);
    try {
      await config.clearRuntimeFiles('runs', true);
      await config.clearRuntimeFiles('results', true);
    } catch (error) {
      Log.warn('Failed to clean up previous XP sessions', error);
    }

    // Конфигурирование LSP.
    const lspStartupResult = await configureLSPClient(context, config);
    client = lspStartupResult.client;
    const refreshAgentLsp = () => reportAgentLspState(client?.isRunning() ? 'available' : 'unavailable');
    refreshAgentLsp();
    if (client) context.subscriptions.push(client.onDidChangeState(refreshAgentLsp));

    const rootPath =
      vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
        ? vscode.workspace.workspaceFolders[0].uri.fsPath
        : undefined;

    YamlHelper.configure(
      {
        lineWidth: -1,
        indent: 4,
        noArrayIndent: true,
        quotingType: "'"
      },
      undefined,
      async (text: string) => text
    );

    await ContentTreeProvider.init(config, rootPath);
    LocalizationEditorViewProvider.init(config);
    UnitTestContentEditorViewProvider.init(config);
    IntegrationTestEditorViewProvider.init(config);
    await MetainfoViewProvider.init(config);
    RunningCorrelationGraphProvider.init(config);
    TableListsEditorViewProvider.init(config);
    if (!config.shouldUseDockerToolRunner() && config.getKbtVersionsDirectory()) {
      try {
        await SetKBTVersionCommand.init(config, lspStartupResult.updateNativeTaxonomy);
      } catch (error) {
        Log.warn(`Failed to initialize the KBT version selection: ${error.message}`);
      }
    } else {
      try {
        await config.setSIEMJVersion();
      } catch (error) {
        Log.warn(`Failed to determine SIEMJ version: ${error.message}`);
        if (!config.isLocalMacOS()) {
          // Keep the settings commands and MCP available after a failed KBT probe.
          void ExceptionHelper.show(error);
        }
      }
    }
    SetContentTypeCommand.init(config);
    InitKBRootCommand.init(config);
    await RetroCorrelationViewController.init(config);
    CommonCommands.init(config);
    startAgentServices(config, context);
    subscribeToKbtSettingsChanges(context, config);
    siemCustomPackingTaskProvider = vscode.tasks.registerTaskProvider(
      XPPackingTaskProvider.Type,
      new XPPackingTaskProvider(config)
    );

    const registerFormatter = (usesKbtFormatter: boolean) => {
      if (usesKbtFormatter) {
        Log.info('Skipping fallback XP formatter registration because KBT LSP formatting is active.');
      } else {
        XpDocumentFormattingProvider.init(config);
        Log.info('Registered fallback XP formatter because KBT LSP formatting is not active.');
      }
    };
    if (lspStartupResult.startNative) {
      // Prepare and verify the schema after the editor commands are registered.
      const cancellation = new vscode.CancellationTokenSource();
      nativeLspCancellation = cancellation;
      context.subscriptions.push({ dispose: () => cancellation.cancel() });
      void lspStartupResult.startNative(cancellation.token).then(started => {
        if (!cancellation.token.isCancellationRequested) registerFormatter(started);
      }).catch(error => Log.warn('Failed to finish native LSP startup.', error));
    } else {
      registerFormatter(false);
    }

    if (lspStartupResult.builtInLspDisabled) {
      Log.info('Built-in XP language providers are disabled.');
    } else {
      await XpSignatureHelpProvider.init(context);
      await XpCompletionItemProvider.init(config);
      await XpEnumValuesCompletionItemProvider.init(config);

      context.subscriptions.push(
        vscode.languages.registerRenameProvider(
          {
            scheme: 'file',
            language: 'co'
          },
          new XpRenameProvide()
        )
      );

      const tokenModifiers = ['declaration', 'documentation'];
      const tokenTypes = ['function', 'variable'];
      const legend = new vscode.SemanticTokensLegend(tokenTypes, tokenModifiers);
      await XpDocumentHighlightProvider.init(config, legend);
    }

    Log.info(`Extension '${Configuration.getExtensionDisplayName()}' is activated`);
  } catch (error) {
    ExceptionHelper.show(
      error,
      `Extension '${Configuration.getExtensionDisplayName()}' failed to activate`
    );
  }
}

export async function deactivate(): Promise<void> | undefined {
  const cancellation = nativeLspCancellation;
  cancellation?.cancel();
  await mcpController?.stop().catch(error => Log.warn('XP MCP server shutdown failed.', error));
  mcpController = undefined;
  await agentServices?.shutdown(10_000).catch(error => Log.warn('XP agent services shutdown failed.', error));
  agentServices = undefined;
  reportAgentLspState('unavailable');
  if (siemCustomPackingTaskProvider) {
    siemCustomPackingTaskProvider.dispose();
  }

  if (cancellation) {
    // Preparation can still be queued behind another SDK run. It observes cancellation before startup.
    nativeLspCancellation = undefined;
    cancellation.dispose();
    if (client?.needsStop()) await stopFailedLspClient(client);
    return;
  }
  return client?.stop();
}

async function configureLSPClient(
  context: vscode.ExtensionContext,
  config: Configuration
): Promise<LspStartupResult> {
  const documentSelector = [
    { scheme: 'file', language: 'xp' },
    { scheme: 'file', language: 'en' },
    { scheme: 'file', language: 'agr' },
    { scheme: 'file', language: 'co' },
    { scheme: 'file', language: 'flt' }
  ];

  const server = await resolveLanguageServer(config).catch((error) => {
    Log.warn(`Failed to locate XPLang: ${error.message}`);
    return config.getLSPMode() === 'auto'
      ? { kind: 'legacy' as const }
      : { kind: 'unavailable' as const, configuredPath: undefined };
  });
  const disabled = { builtInLspDisabled: true };
  if (server.kind === 'unavailable') {
    const message = server.configuredPath
      ? config.getMessage('LSPServer.BuiltInLspDisabled', server.configuredPath)
      : config.getMessage('LSPServer.NotFound');
    Log.warn(message);
    void vscode.window.showWarningMessage(message);
    return disabled;
  }

  if (server.kind !== 'legacy') {
    return configureNativeLspClient(context, config, documentSelector, server);
  }

  Log.info(config.getMessage('LSPServer.UsingLegacyLSPServer'));

  /**
   * Legacy LSP server
   */

  // Показывает общую информацию по наведению на конструкцию.
  await XpHoverProvider.init(config);

  const serverModule = context.asAbsolutePath(path.join('server', 'out', 'server.js'));

  const debugOptions = { execArgv: ['--nolazy', '--inspect=6009'] };
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: debugOptions
    }
  };

  const fileEvents = workspace.createFileSystemWatcher('**/.clientrc');
  context.subscriptions.push(fileEvents);
  const clientOptions: LanguageClientOptions = {
    documentSelector,
    synchronize: { fileEvents },
    outputChannel: config.getOutputChannel()
  };

  // Создаем клиент, запускаем его и сервер.
  const legacyClient = new LanguageClient(
    'languageServer',
    'Language Server',
    serverOptions,
    clientOptions
  );
  try {
    await legacyClient.start();
    notifyAboutStartedLspServer(config, legacyClient, 'Legacy XPLang LSP server');
    Log.info(`Legacy XPLang LSP server has started from '${serverModule}'.`);
  } catch (error) {
    Log.error(`Failed to start legacy XPLang LSP server from '${serverModule}'.`, error);
    await stopFailedLspClient(legacyClient);
    throw error;
  }

  return {
    client: legacyClient,
    builtInLspDisabled: false
  };
}

function configureNativeLspClient(
  context: vscode.ExtensionContext,
  config: Configuration,
  documentSelector: LanguageClientOptions['documentSelector'],
  server: Extract<Awaited<ReturnType<typeof resolveLanguageServer>>, { kind: 'host' | 'docker' }>
): LspStartupResult {
  const { executable } = server;
  const docker = server.kind === 'docker' ? server : undefined;
  const mapper = docker?.mapper;
  const location = docker ? `${docker.container}:${executable}` : executable;
  const useHostStreams = config.isLocalMacOS() || config.shouldUseDockerToolRunner();
  // With no explicit transport the client uses stdio without appending --stdio to XPLang.
  const options: ServerOptions = docker
    ? { command: 'docker', args: docker.args }
    : useHostStreams
      ? createHostLspServerOptions(config, executable)
      : {
          command: executable,
          args: [],
          // Windows keeps the working directory open while XPLang runs.
          options: { cwd: process.platform === 'win32' ? path.parse(process.execPath).root : __dirname }
        };
  Log.info(config.getMessage('LSPServer.ServerExecutableFoundAt', location));

  let initializationOptions: Record<string, string> = {};
  let startupSetting: string | undefined;
  let taxonomyOptions: NativeLspPaths = {};
  const taxonomySettings = ({ taxonomyPath, taxonomyI18nPath }: LspTaxonomyPaths): NativeLspPaths => ({
    taxonomy_path: taxonomyPath,
    taxonomy_i18n_path: taxonomyI18nPath
  });
  const configuredSchema = () => config.getKBTLSPConfiguration().get<string>('schema_path')?.trim();
  const mapSchema = (file: string | undefined) =>
    mapper && file ? mapper.tryHostToContainer(file) : file;
  const pathsForSettings = (): NativeLspPaths => {
    const schema = configuredSchema();
    return {
      ...taxonomyOptions,
      schema_path: (schema === startupSetting ? initializationOptions.schema_path : mapSchema(schema)) ?? ''
    };
  };

  const revalidation = new NativeStartupRevalidation(uri =>
    workspace.textDocuments.find(document => document.uri.toString() === uri.toString() && !document.isClosed),
  error => Log.warn('Failed to revalidate an opened XPLang document after startup.',
    error instanceof Error ? error : new Error(String(error))));
  context.subscriptions.push(revalidation);
  const clientOptions: LanguageClientOptions = {
    documentSelector,
    initializationOptions: {},
    outputChannel: config.getOutputChannel(),
    synchronize: {
      configurationSection: useHostStreams ? ['xplang_ls'] : [config.getExtensionSettingsPrefix(), 'xplang_ls']
    },
    middleware: {
      ...revalidation.middleware,
      workspace: {
        configuration: async (params, token, next) => {
          const values = await next(params, token);
          const paths = pathsForSettings();
          return Array.isArray(values) ? values.map((value, index) =>
            withNativeLspPaths(value, params.items[index]?.section, paths)) : values;
        }
      },
      sendNotification: (type, next, params) => {
        const method = typeof type === 'string' ? type : type.method;
        const configured = method === 'workspace/didChangeConfiguration' && params &&
          typeof params === 'object' && 'settings' in params
          ? { ...params, settings: withNativeLspPaths(params.settings, undefined, pathsForSettings()) } : params;
        return revalidation.middleware.sendNotification(type, next, configured);
      }
    }
  };

  if (mapper) clientOptions.uriConverters = dockerUriConverters(mapper);
  const externalClient = new XpLanguageClient(location, 'XP Language Server', options, clientOptions, mapper);
  revalidation.attach(externalClient);
  const sendNativeConfiguration = () => externalClient.sendNotification(DidChangeConfigurationNotification.type, {
    settings: { xplang_ls: workspace.getConfiguration().get('xplang_ls') }
  }).catch(error => Log.warn('Failed to update XPLang taxonomy paths.', error));
  const updateNativeTaxonomy = async (paths: LspTaxonomyPaths): Promise<void> => {
    taxonomyOptions = taxonomySettings(paths);
    if (externalClient.isRunning()) await sendNativeConfiguration();
  };

  const startNative = async (token: vscode.CancellationToken): Promise<boolean> => {
    context.subscriptions.push(token.onCancellationRequested(() => revalidation.dispose()));
    try {
      startupSetting = configuredSchema();
      initializationOptions = await buildKbtLspInitializationOptions(config, token);
      if (token.isCancellationRequested) return false;
      if (mapper && initializationOptions.schema_path) {
        const schema = initializationOptions.schema_path;
        const mapped = mapSchema(schema);
        if (mapped) {
          initializationOptions.schema_path = mapped;
        } else {
          delete initializationOptions.schema_path;
          Log.warn(`XPLang schema is outside the configured Docker mounts: '${schema}'.`);
        }
      }
      const previousTaxonomy = taxonomyOptions;
      try {
        const paths = await config.prepareLspTaxonomyPaths(
          docker ? dockerTaxonomyPaths(config.getKbtBaseDirectory()) : undefined
        );
        if (taxonomyOptions === previousTaxonomy) taxonomyOptions = taxonomySettings(paths);
      } catch (error) {
        Log.warn(`Failed to prepare KBT LSP taxonomy paths: ${error.message}`);
      }
      if (token.isCancellationRequested) return false;
      const startupTaxonomy = taxonomyOptions;
      initializationOptions = { ...initializationOptions, ...startupTaxonomy };
      Log.info(
        `KBT LSP initialization options: taxonomy_path='${initializationOptions.taxonomy_path ?? ''}', taxonomy_i18n_path='${initializationOptions.taxonomy_i18n_path ?? ''}', schema_path='${initializationOptions.schema_path ?? ''}'`
      );
      externalClient.clientOptions.initializationOptions = initializationOptions;
      await externalClient.start();
      if (token.isCancellationRequested) {
        if (externalClient.needsStop()) await stopFailedLspClient(externalClient);
        return false;
      }
      if (startupTaxonomy !== taxonomyOptions) await sendNativeConfiguration();
      notifyAboutStartedLspServer(config, externalClient, 'KBT XPLang LSP server', docker?.container);
      return true;
    } catch (error) {
      if (!token.isCancellationRequested) {
        void vscode.window.showErrorMessage(config.getMessage('LSPServer.FailedToStart', error.message));
        Log.error(`Failed to start XPLang at '${location}'.`, error);
      }
      if (externalClient.needsStop()) await stopFailedLspClient(externalClient);
      return false;
    }
  };
  return { client: externalClient, startNative, updateNativeTaxonomy, builtInLspDisabled: true };
}

async function buildKbtLspInitializationOptions(
  config: Configuration,
  token: vscode.CancellationToken
): Promise<Record<string, string>> {
  const initializationOptions: Record<string, string> = {
    locale: vscode.env.language
  };

  try {
    const schemaPath = await prepareNativeLspSchema(config, (root, publish) =>
      new SiemjManager(config, token).prepareNativeLspSchema(root, publish), token);
    if (schemaPath) {
      initializationOptions.schema_path = schemaPath;
    } else {
      Log.info(
        'KBT LSP schema is not available yet. Starting without schema_path; build schema to enable schema-based diagnostics and completions.'
      );
    }
  } catch (error) {
    if (!token.isCancellationRequested && !(error instanceof vscode.CancellationError)) {
      Log.warn(`Failed to prepare KBT LSP schema path: ${error.message}`);
      void vscode.window.showWarningMessage(config.getMessage('LSPServer.SchemaPreparationFailed'));
    }
  }

  return initializationOptions;
}

function createHostLspServerOptions(
  config: Configuration,
  lspServerExecutablePath: string
): ServerOptions {
  return async (): Promise<StreamInfo> => {
    const child = spawn(lspServerExecutablePath, [], {
      cwd: process.platform === 'win32' ? path.parse(process.execPath).root : path.dirname(lspServerExecutablePath),
      stdio: ['pipe', 'pipe', 'pipe']
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString().trim();
      if (text) {
        config.getOutputChannel().appendLine(text);
      }
    });

    // Без этих обработчиков ранний крах сервера (нет +x, карантин Gatekeeper, отсутствующие
    // зависимости) виден пользователю только как невнятное «Cannot call write after a stream
    // was destroyed» из LSP-клиента. Логируем реальную причину в output-канал.
    child.on('error', (error) => {
      Log.error(
        `Native XPLang language server failed to start ('${lspServerExecutablePath}').`,
        error
      );
    });

    child.on('exit', (code, signal) => {
      if (code === 0) {
        return;
      }

      const reason = signal
        ? `signal ${signal}${
            signal === 'SIGKILL'
              ? " (likely blocked by macOS Gatekeeper - clear the file's com.apple.quarantine attribute)"
              : ''
          }`
        : `exit code ${code}`;

      Log.error(
        `Native XPLang language server '${lspServerExecutablePath}' terminated with ${reason}.`
      );
    });

    const reader = child.stdout;
    const writer = child.stdin;

    if (!reader || !writer) {
      throw new Error('Failed to initialize stdio pipes for native XPLang language server.');
    }

    return {
      reader,
      writer
    };
  };
}

/**
 * Пути к KBT читаются при активации и расходятся по LSP-клиенту, статус-бару и кешу версии,
 * поэтому применить их смену на лету нельзя. Сбрасываем производные значения, чтобы новые пути
 * не смешивались со старыми, и предлагаем перезагрузить окно.
 */
function subscribeToKbtSettingsChanges(context: ExtensionContext, config: Configuration): void {
  const watchedSettings = Configuration.KBT_PATH_SETTINGS.map(
    (section) => `${config.getExtensionSettingsPrefix()}.${section}`
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration('xpConfig.showSourceFileButtons')) {
        EditorDocumentSession.refreshSourceButtons();
      }
      // LSP-клиент создаётся при активации, поэтому смена сервера тоже требует перезагрузки окна.
      if (
        [
          'lspMode',
          'toolExecutionMode',
          'docker.containerName',
          'docker.composeFile',
          'docker.serviceName',
          'docker.kbtBaseDirectory',
          'docker.workspaceHostPath',
          'docker.workspaceContainerPath',
          'docker.outputDirectoryPath'
        ].some((key) =>
          event.affectsConfiguration(`${config.getExtensionSettingsPrefix()}.${key}`)
        ) ||
        (config.shouldUseDockerToolRunner() &&
          event.affectsConfiguration('xpConfig.outputDirectoryPath'))
      ) {
        await offerWindowReload(config.getMessage('Message.LspModeChanged'), config);
        return;
      }

      if (
        config.isLocalMacOS() &&
        config.shouldUseDockerToolRunner() &&
        event.affectsConfiguration('xpConfig.docker.localKbtDirectory')
      ) {
        await offerWindowReload(
          config.getMessage('MacOS.ContainerSetup.LocalKbtPathChanged'),
          config
        );
        return;
      }

      if (!watchedSettings.some((setting) => event.affectsConfiguration(setting))) {
        return;
      }

      if (await config.refreshKbtPathsAfterSettingsChange()) {
        await offerWindowReload(config.getMessage('Message.KbtSettingsChanged'), config);
      }
    })
  );
}

async function offerWindowReload(message: string, config: Configuration): Promise<void> {
  const reloadAction = config.getMessage('Message.KbtSettingsChanged.Reload');
  const selectedAction = await vscode.window.showInformationMessage(message, reloadAction);

  if (selectedAction === reloadAction) {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

/**
 * Останавливает не запустившийся клиент, чтобы он не пытался перезапускать упавший процесс сервера.
 * Клиент в состоянии startFailed бросает исключение на stop(), поэтому ошибку просто логируем.
 */
async function stopFailedLspClient(failedClient: LanguageClient): Promise<void> {
  try {
    await failedClient.stop();
  } catch (error) {
    Log.debug(`Failed to stop the crashed XPLang LSP client: ${error.message}`);
  }
}

function notifyAboutStartedLspServer(
  config: Configuration,
  startedClient: LanguageClient,
  serverKind: string,
  container?: string
): void {
  if (container) {
    const message = config.getMessage('LSPServer.StartedInDocker', container);
    Log.info(message);
    void vscode.window.showInformationMessage(message);
    return;
  }

  const serverProcess = startedClient['_serverProcess'];
  const pid = serverProcess?.pid;

  if (pid) {
    const message = config.getMessage('LSPServer.ServerHasStarted', pid);
    Log.info(message);
    void vscode.window.showInformationMessage(message);
    return;
  }

  Log.info(`${serverKind} has started.`);
  void vscode.window.showInformationMessage(
    config.getMessage('LSPServer.ServerHasStartedWithoutPid')
  );
}
