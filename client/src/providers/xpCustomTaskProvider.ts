import * as vscode from 'vscode';
import { contentMutationMessage } from '../helpers/contentMutationMessages';
import { Configuration } from '../models/configuration';
import { PackSIEMAllPackagesAction } from '../views/contentTree/actions/packSIEMAllPackagesAction';
import { PackEDRAllPackagesAction } from '../views/contentTree/actions/packEDRPackageAction';
import { PackAction, throwIfPackingCanceled } from '../views/contentTree/actions/packAction';

interface XPTaskDefinition extends vscode.TaskDefinition {
  mode: string;
  package?: string;
}

export class XPPackingTaskProvider implements vscode.TaskProvider {
  static Type = 'XP';

  constructor(private config: Configuration) {}

  public async provideTasks(): Promise<vscode.Task[]> {
    const mode = this.config.getContentType();
    return this.supports(mode) ? [this.getTask(mode)] : [];
  }

  public resolveTask(task: vscode.Task): vscode.Task | undefined {
    const definition = task.definition as XPTaskDefinition;
    if (definition.type !== XPPackingTaskProvider.Type || !this.supports(definition.mode)) return undefined;
    // VS Code matches a configured task by the exact definition supplied to resolveTask.
    return this.getTask(definition.mode, definition);
  }

  private supports(mode: unknown): boolean {
    return (mode === 'SIEM' || mode === 'EDR') && mode === this.config.getContentType();
  }

  private getTask(mode: string, definition?: XPTaskDefinition): vscode.Task {
    const title = this.config.getMessage('Tasks.Name', mode);
    const kind: XPTaskDefinition = definition ?? { type: XPPackingTaskProvider.Type, mode, task: title };
    const selected = kind.package;
    const taskName = typeof selected === 'string' ? `${title} (${selected})` : title;
    const task = new vscode.Task(
      kind,
      vscode.TaskScope.Workspace,
      taskName,
      XPPackingTaskProvider.Type,
      new vscode.CustomExecution(async (): Promise<vscode.Pseudoterminal> => {
        return new CustomBuildTaskTerminal(this.config, mode, selected);
      })
    );
    task.group = vscode.TaskGroup.Build;
    return task;
  }
}

export class CustomBuildTaskTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.writeEmitter.event;
  private readonly closeEmitter = new vscode.EventEmitter<number>();
  readonly onDidClose = this.closeEmitter.event;
  private readonly cancellation = new vscode.CancellationTokenSource();
  private started = false;

  constructor(
    private readonly config: Configuration,
    private readonly mode: string,
    private readonly selected?: string
  ) {}

  open(_initialDimensions: vscode.TerminalDimensions | undefined): void {
    if (this.started) return;
    this.started = true;
    void this.doBuild();
  }

  close(): void {
    this.cancellation.cancel();
  }

  private async doBuild(): Promise<void> {
    const { config, mode, selected } = this;
    const token = this.cancellation.token;
    let exitCode = 0;
    try {
      throwIfPackingCanceled(token);
      this.writeEmitter.fire(config.getMessage('Tasks.Started', mode) + '\r\n');
      if (config.getContentType() !== mode)
        throw new Error(config.getMessage('Tasks.UnsupportedMode', mode));
      // The EDR packager builds a whole platform. A package name is not a platform name.
      if (mode === 'EDR' && selected !== undefined)
        throw new Error(contentMutationMessage(
          'Сборка отдельного пакета EDR недоступна.', 'Packing a single EDR package is not supported.'));
      let action: PackAction;
      switch (mode) {
        case 'EDR':
          action = new PackEDRAllPackagesAction(config);
          break;
        case 'SIEM':
          action = new PackSIEMAllPackagesAction(config, selected);
          break;
        default:
          throw new Error(config.getMessage('Tasks.UnsupportedMode', mode));
      }

      const roots = config.getContentRoots();
      if (!roots.length || (selected !== undefined && roots.length !== 1))
        throw new Error(contentMutationMessage(
          'Не удалось определить каталог пакетов.', 'The package directory could not be determined.'));
      for (const pack of roots) {
        throwIfPackingCanceled(token);
        await action.run(pack, this.writeEmitter, token);
        throwIfPackingCanceled(token);
      }
      this.writeEmitter.fire(config.getMessage('Tasks.Completed', mode) + '\r\n');
    } catch (error) {
      if (token.isCancellationRequested || error instanceof vscode.CancellationError) {
        exitCode = 130;
        this.writeEmitter.fire(config.getMessage('Tasks.Cancelled') + '\r\n');
      } else {
        exitCode = 1;
        this.writeEmitter.fire(config.getMessage('Tasks.Failed', error instanceof Error ? error.message : String(error)) + '\r\n');
      }
    } finally {
      // run() resolves only after its child process closes and scratch cleanup finishes.
      this.closeEmitter.fire(exitCode);
      this.cancellation.dispose();
      this.writeEmitter.dispose();
      this.closeEmitter.dispose();
    }
  }
}
