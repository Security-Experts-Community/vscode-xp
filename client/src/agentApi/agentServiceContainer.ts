import * as vscode from 'vscode';

import { Logger } from '../logger';
import { Configuration } from '../models/configuration';
import { ContentService } from './contentService';
import { LocalizationService } from './localizationService';
import { AgentJobRegistry } from './jobs';
import { watchAgentReconfiguration, OperationCoordinator } from './operationCoordinator';
import { ReadinessTracker, ReadinessState } from './readiness';
import { TargetResolver } from './targetResolver';
import { TestsService } from './testsService';
import { WorkspaceIdentity } from './workspaceIdentity';
import { PlanRegistry } from './planRegistry';
import { ChangesService } from './changesService';
import { ExpectationsService } from './expectationsService';
import { MetadataService } from './metadataService';
import { TableService } from './tableService';
import { ContentAuthoringService } from './contentAuthoringService';
import { BuildService } from './buildService';
import { PackagingService } from './packagingService';
import { DiagnosticsService } from './diagnosticsService';
import { LanguageService } from './languageService';
import { ArtifactsService, EnvironmentService } from './environmentService';

/** Services share one workspace, job registry and write coordinator across MCP sessions. */
export class AgentServiceContainer implements vscode.Disposable {
  public readonly identity: WorkspaceIdentity;
  public readonly readiness: ReadinessTracker;
  public readonly resolver: TargetResolver;
  public readonly jobs: AgentJobRegistry;
  public readonly coordinator: OperationCoordinator;
  public readonly plans: PlanRegistry;
  public readonly content: ContentService;
  public readonly localization: LocalizationService;
  public readonly tests: TestsService;
  public readonly changes: ChangesService;
  public readonly expectations: ExpectationsService;
  public readonly metadata: MetadataService;
  public readonly tables: TableService;
  public readonly authoring: ContentAuthoringService;
  public readonly build: BuildService;
  public readonly packaging: PackagingService;
  public readonly diagnostics: DiagnosticsService;
  public readonly language: LanguageService;
  public readonly environment: EnvironmentService;
  public readonly artifacts: ArtifactsService;

  private readonly disposables: vscode.Disposable[] = [];
  private shutdownPromise?: Promise<void>;

  constructor(config: Configuration, private readonly log?: Logger) {
    this.identity = new WorkspaceIdentity(config.getKbFullPath());
    this.readiness = new ReadinessTracker(config, this.identity, () => lspState);
    this.resolver = new TargetResolver(this.identity);
    this.jobs = new AgentJobRegistry();
    this.coordinator = new OperationCoordinator();
    this.plans = new PlanRegistry(this.coordinator);
    this.content = new ContentService(config, this.identity, this.resolver, this.coordinator, this.readiness);
    this.localization = new LocalizationService(this.resolver, this.coordinator);
    this.tests = new TestsService(config, this.resolver, this.jobs, this.coordinator);
    this.changes = new ChangesService(config, this.resolver, this.jobs, this.coordinator);
    this.expectations = new ExpectationsService(config, this.resolver, this.plans, this.coordinator);
    this.metadata = new MetadataService(this.resolver, this.coordinator);
    this.tables = new TableService(config, this.resolver, this.jobs, this.coordinator);
    this.authoring = new ContentAuthoringService(config, this.resolver, this.coordinator);
    this.build = new BuildService(config, this.resolver, this.jobs, this.coordinator);
    this.packaging = new PackagingService(config, this.resolver, this.jobs, this.plans, this.coordinator);
    this.diagnostics = new DiagnosticsService(config, this.resolver, this.jobs, this.plans, this.coordinator);
    this.language = new LanguageService(config, this.resolver, this.readiness, this.coordinator);
    this.environment = new EnvironmentService(config, this.coordinator);
    this.artifacts = new ArtifactsService(config, this.coordinator);

    this.coordinator.onInvalidated((reason) => {
      this.changes.invalidateRelations();
      this.jobs.markAllStale(reason);
      this.plans.invalidateAll();
      this.log?.warn(`Agent operations marked stale: ${reason}`);
    });
    watchAgentReconfiguration(this.coordinator, this.disposables);
    this.disposables.push(config.onDidChangeContentType(() => this.coordinator.invalidate('content-type-changed')));
  }

  /** Stop accepting work before waiting for jobs and writers to finish. */
  public shutdown(timeoutMs = 10000): Promise<void> {
    return this.shutdownPromise ??= this.shutdownCore(timeoutMs);
  }

  private async shutdownCore(timeoutMs: number): Promise<void> {
    this.coordinator.dispose();
    this.plans.invalidateAll();
    try {
      await Promise.all([this.jobs.drain(timeoutMs), this.coordinator.drain()]);
    } catch (error) {
      this.log?.warn('Agent job drain did not complete cleanly.', error as Error);
    }
    this.disposeResources();
  }

  public dispose(): void {
    void this.shutdown().catch(error => this.log?.warn('Agent shutdown failed.', error));
  }

  private disposeResources(): void {
    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // Shutdown must be best effort.
      }
    }
    this.content.dispose();
    this.changes.dispose();
    this.artifacts.dispose();
    this.plans.dispose();
    this.jobs.dispose();
    this.coordinator.dispose();
  }
}

let lspState: ReadinessState = 'unknown';

export function reportAgentLspState(state: ReadinessState): void {
  lspState = state;
}
