import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { StringDecoder } from 'string_decoder';

import { CommandHelper } from '../../helpers/commandHelper';
import { DialogHelper } from '../../helpers/dialogHelper';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { EVENT_MIME_TYPES, EventMimeType, TestHelper } from '../../helpers/testHelper';
import { Configuration } from '../../models/configuration';
import { EvtxConverter } from '../../models/content/evtxConverter';
import { OperationCanceledException } from '../../models/operationCanceledException';
import { SiemJOutputParser } from '../../models/siemj/siemJOutputParser';
import { GetSIEMJVersion } from '../../models/siemj/siemjManager';
import { NormalizeEventsFromFilesCommand } from '../contentTree/commands/normalizeEventsFromFilesCommand';
import { MustacheFormatter } from '../mustacheFormatter';
import { CorrGraphRunner } from './corrGraphRunner';
import { EventInput, prepareEventInput, wrapPastedEvents } from './eventInput';

type PanelMessage =
  | { command: 'chooseFiles' }
  | {
      command: 'wrapEvents';
      source: 'text' | 'files';
      mime: EventMimeType;
      text?: string;
    }
  | { command: 'openResult'; file: string }
  | { command: 'normalize' | 'correlate'; source: 'text' | 'files'; text?: string };

const LABELS = [
  'Title',
  'InputModeLabel',
  'TextTab',
  'FileTab',
  'TextInputLabel',
  'TextInputDescription',
  'TextPlaceholder',
  'FileInputDescription',
  'ChooseFilesButton',
  'SelectedFilesLabel',
  'NoFilesSelected',
  'FilePreview',
  'PartialPreview',
  'NormalizeButton',
  'CorrelateButton',
  'NormalizationResultHeading',
  'OpenNormalizedButton',
  'OpenUnmatchedButton',
  'CorrelationResultHeading',
  'OpenCorrelatedButton',
  'WordWrapLabel'
];

export class RunningCorrelationGraphProvider {
  public static viewId = 'RunningEventsOnCorrelationGraphView';
  private selectedPaths: string[] = [];
  private wrappedFile?: string;
  private readonly resultFiles = new Map<string, string>();

  private constructor(
    private readonly config: Configuration,
    private readonly webview: vscode.Webview
  ) {}

  public static init(config: Configuration): void {
    const template = fs.readFileSync(
      path.join(config.getExtensionPath(), 'client', 'templates', 'FullGraphRun.html'),
      'utf8'
    );
    const formatter = new MustacheFormatter(template);
    config.getContext().subscriptions.push(
      vscode.commands.registerCommand('KnowledgebaseTree.runningCorrelationGraph', () => {
        if (!config.isKbOpened()) {
          DialogHelper.showWarning(
            config.getMessage('View.ObjectTree.Message.NeedToOpenKnowledgeBase')
          );
          return;
        }

        const panel = vscode.window.createWebviewPanel(
          this.viewId,
          config.getMessage('View.ProcessEvents.Title'),
          vscode.ViewColumn.One,
          {
            enableScripts: true,
            retainContextWhenHidden: true,
            enableFindWidget: true,
            localResourceRoots: [
              vscode.Uri.joinPath(config.getExtensionUri(), 'client', 'templates')
            ]
          }
        );
        const webview = panel.webview;
        const provider = new RunningCorrelationGraphProvider(config, webview);
        let pending = Promise.resolve();
        webview.onDidReceiveMessage((message: PanelMessage) => {
          pending = pending
            .then(() => provider.handleMessage(message))
            .catch((error) => ExceptionHelper.show(error));
        });
        panel.onDidDispose(() =>
          pending
            .then(() => provider.clearWrappedFile())
            .catch((error) => ExceptionHelper.show(error))
        );
        webview.html = formatter.format({
          ExtensionBaseUri: webview.asWebviewUri(config.getExtensionUri()),
          CspSource: webview.cspSource,
          Language: vscode.env.language,
          WrapRawEvents: config.getMessage('View.IntegrationTests.WrapRawEventsInAnEnvelope'),
          MimeTypes: EVENT_MIME_TYPES,
          Locale: Object.fromEntries(
            LABELS.map((key) => [key, config.getMessage('View.ProcessEvents.' + key)])
          )
        });
      })
    );
  }

  private async handleMessage(message: PanelMessage): Promise<void> {
    switch (message.command) {
      case 'chooseFiles': {
        const files = await vscode.window.showOpenDialog({
          canSelectMany: true,
          canSelectFolders: false,
          canSelectFiles: true,
          title: this.config.getMessage('View.NormalizeEventsFromFiles.SelectFiles')
        });
        if (files?.length) {
          await this.clearWrappedFile();
          this.selectedPaths = files.map((uri) => uri.fsPath);
          await this.webview.postMessage({
            command: 'selectedFiles',
            paths: this.selectedPaths,
            evtxOnly: this.selectedPaths.every(EvtxConverter.isEvtxFile)
          });
        }
        break;
      }
      case 'wrapEvents':
        try {
          if (!EVENT_MIME_TYPES.includes(message.mime)) {
            return;
          }
          if (message.source === 'files') {
            await this.wrapFiles(message.mime);
          } else {
            const text = wrapPastedEvents(this.config, message.text ?? '', message.mime);
            await this.webview.postMessage({ command: 'wrappedText', text });
          }
        } finally {
          await this.webview.postMessage({ command: 'finished' });
        }
        break;
      case 'openResult': {
        const file = this.resultFiles.get(message.file);
        if (file) {
          await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file), {
            preview: false
          });
        }
        break;
      }
      case 'normalize':
      case 'correlate': {
        const input: EventInput =
          message.source === 'files'
            ? { kind: 'files', paths: this.wrappedFile ? [this.wrappedFile] : this.selectedPaths }
            : { kind: 'text', text: message.text ?? '' };
        this.resultFiles.clear();
        try {
          await CommandHelper.singleExecutionCommand(
            {
              execute: () =>
                message.command === 'normalize' ? this.normalize(input) : this.correlate(input)
            },
            this.config.getMessage('View.ProcessEvents.Title')
          );
        } finally {
          await this.webview.postMessage({ command: 'finished' });
        }
        break;
      }
    }
  }

  private async clearWrappedFile(): Promise<void> {
    if (this.wrappedFile) {
      await fs.promises.rm(path.dirname(this.wrappedFile), { recursive: true, force: true });
      this.wrappedFile = undefined;
    }
  }

  private async wrapFiles(mime: string): Promise<void> {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true,
        title: this.config.getMessage('View.IntegrationTests.Progress.AddingEnvelope')
      },
      async (_progress, token) => {
        const dir = this.config.getRandTmpSubDirectoryPath();
        await fs.promises.mkdir(dir, { recursive: true });
        const file = path.join(dir, 'enveloped.jsonl');
        try {
          await prepareEventInput(
            this.config,
            { kind: 'files', paths: this.selectedPaths, mime },
            file,
            token
          );
          const preview = await readFilePreview(file);
          await this.clearWrappedFile();
          this.wrappedFile = file;
          await this.webview.postMessage({ command: 'wrappedFiles', ...preview });
        } finally {
          if (this.wrappedFile !== file) {
            await fs.promises.rm(dir, { recursive: true, force: true });
          }
        }
      }
    );
  }

  private async normalize(input: EventInput): Promise<void> {
    const parser = new SiemJOutputParser(this.config, GetSIEMJVersion(this.config));
    const result = await new NormalizeEventsFromFilesCommand(this.config, parser).normalize(input);
    if (result) {
      this.resultFiles.set('normalized', result.normalized);
      this.resultFiles.set('unmatched', result.unmatched);
      await this.webview.postMessage({
        command: 'normalizedEvents',
        summary: this.config.getMessage(
          'View.NormalizeEventsFromFiles.Message.Result',
          result.normalizedCount,
          result.unmatchedCount
        )
      });
    }
  }

  private async correlate(input: EventInput): Promise<void> {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true,
        title: this.config.getMessage('View.ProcessEvents.Correlation')
      },
      async (progress, token) => {
        const runDir = this.config.getRandTmpSubDirectoryPath();
        await fs.promises.mkdir(runDir, { recursive: true });
        try {
          const rawFile = path.join(runDir, 'raw_events.jsonl');
          await prepareEventInput(this.config, input, rawFile, token);
          const runner = new CorrGraphRunner(this.config);
          for (const rootPath of this.config.getContentRoots()) {
            if (token.isCancellationRequested) {
              throw new OperationCanceledException(
                this.config.getMessage('OperationWasAbortedByUser')
              );
            }
            const root = path.basename(rootPath);
            progress.report({ message: root });
            try {
              const resultFile = await runner.run(rootPath, rawFile, token);
              const correlated = await fs.promises.readFile(resultFile, 'utf8');
              const events = correlated.trim()
                ? TestHelper.formatTestCodeAndEvents(
                    TestHelper.removeFieldsFromJsonl(
                      correlated,
                      '_rule',
                      'generator.version',
                      'siem_id',
                      'uuid',
                      '_subjects',
                      '_objects',
                      'subevents',
                      'subevents.time'
                    )
                  )
                : this.config.getMessage('View.ProcessEvents.NoMatches');
              const count = correlated.split(/\r?\n/).filter((line) => line.trim()).length;
              const resultId = path.basename(path.dirname(resultFile));
              if (count > 0) {
                this.resultFiles.set(resultId, resultFile);
              }
              await this.webview.postMessage({
                resultId: count > 0 ? resultId : undefined,
                command: 'correlatedEvents',
                root: this.config.getMessage('View.ProcessEvents.CorrelatedCount', root, count),
                events
              });
            } catch (error) {
              if (error instanceof OperationCanceledException) {
                throw error;
              }
              await ExceptionHelper.show(error);
            }
          }
        } finally {
          await fs.promises.rm(runDir, { recursive: true, force: true });
        }
      }
    );
  }
}

async function readFilePreview(file: string): Promise<{ text: string; truncated: boolean }> {
  const limit = 16 * 1024;
  const stream = fs.createReadStream(file, { start: 0, end: limit });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  const bytes = Buffer.concat(chunks);
  return {
    text: new StringDecoder('utf8').write(bytes.subarray(0, limit)),
    truncated: bytes.length > limit
  };
}
