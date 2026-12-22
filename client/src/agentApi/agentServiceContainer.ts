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

/**
 * Shared agent service container with one Configuration, one job
 * registry, one coordinator - the same stores, queues and guarded writers the
 * UI uses, so a UI run and an MCP run never become two engines.
 *
 * The container is intentionally transport-agnostic: the MCP controller owns
 * start/stop of the transport, while readiness, identity and services live
 * here and are disposed exactly once.
 */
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

  constructor(private readonly config: Configuration, private readonly log?: Logger) {
    this.identity = new WorkspaceIdentity(config);
    this.readiness = new ReadinessTracker(config, this.identity, AgentServiceContainer.lspStateReader());
    this.resolver = new TargetResolver(config, this.identity);
    this.jobs = new AgentJobRegistry();
    this.coordinator = new OperationCoordinator();
    this.plans = new PlanRegistry(this.coordinator);
    this.content = new ContentService(config, this.identity, this.resolver, this.coordinator, this.readiness);
    this.localization = new LocalizationService(config, this.resolver, this.coordinator);
    this.tests = new TestsService(config, this.resolver, this.jobs, this.coordinator);
    this.changes = new ChangesService(config, this.identity, this.resolver, this.jobs, this.coordinator);
    this.expectations = new ExpectationsService(config, this.resolver, this.plans, this.coordinator);
    this.metadata = new MetadataService(config, this.resolver, this.coordinator);
    this.tables = new TableService(config, this.resolver, this.jobs, this.coordinator);
    this.authoring = new ContentAuthoringService(config, this.resolver, this.coordinator);
    this.build = new BuildService(config, this.resolver, this.jobs, this.coordinator);
    this.packaging = new PackagingService(config, this.resolver, this.jobs, this.plans, this.coordinator);
    this.diagnostics = new DiagnosticsService(config, this.resolver, this.jobs, this.plans, this.coordinator);
    this.language = new LanguageService(config, this.resolver, this.readiness, this.coordinator);
    this.environment = new EnvironmentService(config, this.resolver, this.coordinator);
    this.artifacts = new ArtifactsService(config, this.resolver, this.coordinator);

    // Reconfiguration fences running jobs/plans.
    this.coordinator.onInvalidated((reason) => {
      this.changes.invalidateRelations();
      this.jobs.markAllStale(reason);
      this.plans.invalidateAll();
      this.log?.warn(`Agent operations marked stale: ${reason}`);
    });
    watchAgentReconfiguration(this.coordinator, this.disposables);
    this.disposables.push(config.onDidChangeContentType(() => this.coordinator.invalidate('content-type-changed')));
  }

  /**
   * During shutdown, reject new requests, cancel jobs,
   * wait for their drain (SDK processes and writers settle inside the
   * seams), then dispose the services.
   */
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

  /** The LSP client state is owned by extension.ts; injected, not duplicated. */
  private static lspStateReader(): () => ReadinessState {
    return () => globalLspState.state ?? 'unknown';
  }
}

/**
 * Minimal LSP state bridge set by extension.ts after the client starts.
 * Kept module-local: the container must not reach into extension internals.
 */
const globalLspState: { state?: ReadinessState } = {};

export function reportAgentLspState(state: ReadinessState): void {
  globalLspState.state = state;
}
