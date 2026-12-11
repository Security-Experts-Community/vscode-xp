import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { CommandHelper } from '../../helpers/commandHelper';
import { DialogHelper } from '../../helpers/dialogHelper';
import { ExceptionHelper } from '../../helpers/exceptionHelper';
import { TestHelper } from '../../helpers/testHelper';
import { Configuration } from '../../models/configuration';
import { EvtxConverter } from '../../models/content/evtxConverter';
import { OperationCanceledException } from '../../models/operationCanceledException';
import { SiemJOutputParser } from '../../models/siemj/siemJOutputParser';
import { GetSIEMJVersion } from '../../models/siemj/siemjManager';
import {
  NormalizationResult,
  NormalizeEventsFromFilesCommand
} from '../contentTree/commands/normalizeEventsFromFilesCommand';
import { MustacheFormatter } from '../mustacheFormatter';
import { CorrGraphRunner } from './corrGraphRunner';
import { EVENT_MIME_TYPES, EventInput, prepareEventInput } from './eventInput';

type ResultFile = 'raw' | 'normalized' | 'unmatched';

type PanelMessage =
  | { command: 'chooseFiles' }
  | { command: 'openResult'; file: ResultFile }
  | { command: 'normalize' | 'correlate'; source: 'text' | 'files'; text?: string; mime?: string };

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
  'FormatLabel',
  'FormatEnvelope',
  'FormatOther',
  'CustomMimeLabel',
  'CustomMimePlaceholder',
  'NormalizeButton',
  'CorrelateButton',
  'NormalizationResultHeading',
  'OpenRawButton',
  'OpenNormalizedButton',
  'OpenUnmatchedButton',
  'CorrelationResultHeading',
  'WordWrapLabel'
];

export class RunningCorrelationGraphProvider {
  public static viewId = 'RunningEventsOnCorrelationGraphView';
  private selectedPaths: string[] = [];
  private result?: NormalizationResult;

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
        webview.onDidReceiveMessage((message: PanelMessage) =>
          provider.handleMessage(message).catch((error) => ExceptionHelper.show(error))
        );
        webview.html = formatter.format({
          ExtensionBaseUri: webview.asWebviewUri(config.getExtensionUri()),
          CspSource: webview.cspSource,
          Language: vscode.env.language,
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
          this.selectedPaths = files.map((uri) => uri.fsPath);
          await this.webview.postMessage({
            command: 'selectedFiles',
            paths: this.selectedPaths,
            evtxOnly: this.selectedPaths.every(EvtxConverter.isEvtxFile)
          });
        }
        break;
      }
      case 'openResult':
        if (this.result && ['raw', 'normalized', 'unmatched'].includes(message.file)) {
          await vscode.commands.executeCommand(
            'vscode.open',
            vscode.Uri.file(this.result[message.file]),
            {
              preview: false
            }
          );
        }
        break;
      case 'normalize':
      case 'correlate': {
        const input: EventInput =
          message.source === 'files'
            ? { kind: 'files', paths: this.selectedPaths, mime: message.mime }
            : { kind: 'text', text: message.text ?? '', mime: message.mime };
        this.result = undefined;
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

  private async normalize(input: EventInput): Promise<void> {
    const parser = new SiemJOutputParser(this.config, GetSIEMJVersion(this.config));
    this.result = await new NormalizeEventsFromFilesCommand(this.config, parser).normalize(input);
    if (this.result) {
      await this.webview.postMessage({
        command: 'normalizedEvents',
        summary: this.config.getMessage(
          'View.NormalizeEventsFromFiles.Message.Result',
          this.result.normalizedCount,
          this.result.unmatchedCount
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
              const correlated = await runner.run(rootPath, rawFile, token);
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
              await this.webview.postMessage({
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
