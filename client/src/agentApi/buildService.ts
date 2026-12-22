import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { publishOwnedDiagnostics } from '../models/tests/unitTestDiagnostics';

import { Configuration } from '../models/configuration';
import { SiemjManager, GetSIEMJVersion } from '../models/siemj/siemjManager';
import { SiemJOutputParser } from '../models/siemj/siemJOutputParser';
import { BuildArtifactsCache } from '../models/siemj/buildArtifactsCache';
import { hasPipelineSdkErrors } from '../views/correlationGraph/pipelineDiagnostics';
import { RuntimeQueue } from '../models/siemj/runtimeQueue';
import { createOutputRuntime } from '../models/runtime/configurationRuntime';
import { CorrGraphRunner } from '../views/correlationGraph/corrGraphRunner';
import { PipelineRunResult } from '../views/correlationGraph/pipelineResult';
import { AgentError, boundedText, OUTPUT_LIMITS } from './contracts';
import { AgentJobHandle, AgentJobRegistry, AgentJobSnapshot } from './jobs';
import { OperationCoordinator } from './operationCoordinator';
import { TargetResolver, TargetRequest } from './targetResolver';

export type BuildStage = 'all' | 'normalizations' | 'localizations' | 'wld';

export interface BuildRequest {
  rootId?: string;
  stage: BuildStage;
}

export interface PipelineRunRequest extends TargetRequest {
  /** Raw events as JSONL text (bounded) or a path to an existing file. */
  rawEvents?: string;
  rawEventsFilePath?: string;
  /** Owner rule path that determines the content root. */
  correlationsPath: string;
  includeLocalizations?: boolean;
}

/**
 * SDK compilation stages and the interactive full pipeline
 * (xp_build / xp_pipeline_run).
 *
 * Builds mirror the manifest commands (same config builder order, same
 * siemj execution and output publishing through SiemjManager) but report
 * machine-readable diagnostics instead of dialogs. The pipeline runner is
 * the `runDetailed` seam: stages, chain, warnings, notNormalized and trace
 * - a pipeline exploration, never a saved-test assertion.
 */
export class BuildService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly jobs: AgentJobRegistry,
    private readonly coordinator: OperationCoordinator
  ) {}

  /** Compilation job (Runtime-write): new SDK diagnostics, no source changes. */
  public build(request: BuildRequest): { jobId: string; state: AgentJobSnapshot['state'] } {
    this.coordinator.assertAcceptingRequests();
    const job = this.jobs.start(`xp_build:${request.stage}`, `Compile ${request.stage}`, async (handle) =>
      RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), () => this.runBuild(handle, request))
    );
    return { jobId: job.jobId, state: job.snapshot().state };
  }

  /** Full graph pipeline over supplied raw events (Runtime-write job). */
  public pipelineRun(request: PipelineRunRequest): { jobId: string; state: AgentJobSnapshot['state'] } {
    this.coordinator.assertAcceptingRequests();
    if (!request.rawEvents && !request.rawEventsFilePath) {
      throw new AgentError('INVALID_ARGUMENT', 'rawEvents or rawEventsFilePath is required.');
    }
    if (request.rawEvents && request.rawEvents.length > OUTPUT_LIMITS.rawFileChars) {
      throw new AgentError('OUTPUT_LIMIT', `rawEvents is limited to ${OUTPUT_LIMITS.rawFileChars} characters; pass a file path for larger inputs.`);
    }
    const job = this.jobs.start('xp_pipeline_run', 'Run full correlation graph', async (handle) =>
      RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), () => this.runPipeline(handle, request))
    );
    return { jobId: job.jobId, state: job.snapshot().state };
  }

  private async runBuild(handle: AgentJobHandle, request: BuildRequest): Promise<Record<string, unknown>> {
    this.resolver.resolveRoot(request.rootId);
    if (handle.isCancellationRequested()) throw new AgentError('CANCELLED', 'Build cancelled before preparation.');
    handle.update({ state: 'running', progress: { phase: 'prepare' } });
    if (!this.config.isKbOpened()) {
      throw new AgentError('CAPABILITY_NOT_READY', 'The knowledge base is not opened.');
    }
    const parser = new SiemJOutputParser(this.config, GetSIEMJVersion(this.config));
    const manager = new SiemjManager(this.config, handle.token, parser);
    handle.update({ progress: { phase: 'compile', completed: 0, total: this.config.getContentRoots().length, unit: 'root' } });

    const results: Record<string, unknown>[] = [];
    let completed = 0;
    for (const contentRootPath of this.config.getContentRoots()) {
      // getContentRoots() returns absolute paths; the output/tmp/schema helpers take the folder name
      // (as the UI build commands do), otherwise paths became "<output>\C:\<kb>\packages".
      const rootFolder = path.basename(contentRootPath);
      if (handle.isCancellationRequested()) {
        break;
      }
      const builder = manager.getConfigBuilder(contentRootPath);
      try {
        let cache: BuildArtifactsCache | undefined;
        switch (request.stage) {
          case 'normalizations':
            cache = await manager.prepareNormalization(builder, true);
            break;
          case 'localizations':
            builder.addLocalizationsBuilding({ force: true });
            break;
          case 'wld':
            builder.addTablesSchemaBuilding();
            break;
          default:
            builder.addNormalizationsGraphBuilding();
            builder.addAggregationGraphBuilding();
            builder.addTablesSchemaBuilding();
            builder.addTablesDbBuilding();
            builder.addEnrichmentsGraphBuilding();
            builder.addCorrelationsGraphBuilding();
            cache = await BuildArtifactsCache.create(this.config, contentRootPath, builder.outputFolder, {
              correlationsSrc: [contentRootPath], force: true
            });
            break;
        }
        const execution = await manager.executeSiemjConfig(builder, cache);
        const { parsed } = execution;
        let success = !execution.exitCode && !parsed.statusMessage &&
          !hasPipelineSdkErrors(execution.output, parsed.fileDiagnostics);
        let wldExit: number | undefined;
        if (success && request.stage === 'wld') {
          await fs.promises.mkdir(this.config.getOutputDirectoryPath(rootFolder), { recursive: true });
          const rcc = await this.config.getToolRunner().runTool(
            this.config.getRccCli(),
            ['--lang', 'w', `--taxonomy=${this.config.getTaxonomyFullPath()}`, `--schema=${builder.schemaPath}`,
              '-o', this.config.getWhitelistingPath(rootFolder), contentRootPath],
            { encoding: 'utf-8', outputChannel: this.config.getOutputChannel(), cancellationToken: handle.token }
          );
          wldExit = rcc.exitCode;
          success = !rcc.exitCode && !rcc.isInterrupted && !handle.isCancellationRequested();
        } else if (success && (request.stage === 'all' || request.stage === 'normalizations')) {
          await manager.saveBuildOutputs(builder, request.stage === 'normalizations');
        } else if (success && request.stage === 'localizations') {
          const source = path.join(builder.outputFolder, this.config.getLocalizationsFolder());
          const files = (await fs.promises.readdir(source).catch(error => {
            if (error.code === 'ENOENT') return [];
            throw error;
          })).filter(name => name.endsWith('.lang'));
          success = files.length > 0;
          if (success) {
            const target = this.config.getResultDirectoryPath('localization');
            await fs.promises.mkdir(target, { recursive: true });
            try {
              for (const file of files) await fs.promises.rename(path.join(source, file), path.join(target, file));
            } catch (error) {
              await fs.promises.rm(target, { recursive: true, force: true });
              throw error;
            }
          }
        }
        completed += 1;
        handle.update({ progress: { phase: 'compile', completed, total: this.config.getContentRoots().length, unit: 'root' } });
        const diagnostics = parsed.fileDiagnostics.reduce((total, file) => total + file.diagnostics.length, 0);
        // Publish like the UI build commands (Problems) and return the causes: a count alone gave
        // an agent no way to read what failed to compile.
        publishOwnedDiagnostics(this.config.getDiagnosticCollection(), `agent-build:${request.stage}:${rootFolder}`,
          parsed.fileDiagnostics);
        const kbRoot = this.config.getKbFullPath();
        results.push({
          root: rootFolder,
          success, exitCode: wldExit ?? execution.exitCode, prepareExitCode: execution.exitCode,
          // A non-zero exit or Error diagnostics without a SUBPROCESS line is still a failed build.
          status: parsed.statusMessage ??
            (!success ? 'failed'
              : diagnostics ? 'completed-with-diagnostics' : 'completed'),
          diagnostics,
          diagnosticItems: parsed.fileDiagnostics.flatMap(file => file.diagnostics.map(diagnostic => ({
            path: path.relative(kbRoot, file.uri.fsPath).replace(/\\/g, '/'),
            line: diagnostic.range.start.line + 1,
            column: diagnostic.range.start.character + 1,
            severity: diagnostic.severity === vscode.DiagnosticSeverity.Error ? 'error'
              : diagnostic.severity === vscode.DiagnosticSeverity.Warning ? 'warning' : 'info',
            message: diagnostic.message
          }))).slice(0, 200)
        });
      } finally {
        await builder.dispose();
      }
    }
    return { stage: request.stage, roots: results, completed };
  }

  private async runPipeline(handle: AgentJobHandle, request: PipelineRunRequest): Promise<Record<string, unknown>> {
    handle.update({ state: 'running', progress: { phase: 'pipeline' } });
    const resolved = this.resolver.resolveExisting({ ...request, path: request.correlationsPath });
    let lease: Awaited<ReturnType<typeof createOutputRuntime>> | undefined;
    try {

    let rawEventsFilePath = request.rawEventsFilePath
      ? this.resolver.resolveExisting({ ...request, path: request.rawEventsFilePath }).absolutePath : undefined;
    if (!rawEventsFilePath && request.rawEvents !== undefined) {
      lease = await createOutputRuntime(this.config, 'event-results', {prefix: 'mcp-raw-'});
      const tempDirectory = lease.directory;
      rawEventsFilePath = path.join(tempDirectory, 'raw_events.jsonl');
      await fs.promises.writeFile(rawEventsFilePath, request.rawEvents, 'utf8');
    }

    const runner = new CorrGraphRunner(this.config);
    const result: PipelineRunResult = await runner.runDetailed(
      resolved.absolutePath,
      rawEventsFilePath as string,
      request.includeLocalizations ?? true,
      handle.token
    );
    return {
      rootId: resolved.root.rootId,
      correlationsPath: resolved.relativePath,
      stages: result.stages.map((stage) => ({
        stage: stage.stage,
        eventCount: stage.events.length,
        events: stage.events.slice(0, 20).map((event) => boundedText(event, OUTPUT_LIMITS.detailEventChars)),
        eventsTruncated: stage.events.length > 20,
        ruCount: stage.ru.length,
        enCount: stage.en.length
      })),
      chain: result.chain.slice(0, OUTPUT_LIMITS.pageMax),
      warnings: result.warnings,
      notNormalized: result.notNormalized.slice(0, OUTPUT_LIMITS.pageMax),
      notNormalizedTruncated: result.notNormalized.length > OUTPUT_LIMITS.pageMax,
      ...(result.trace ? { trace: boundedText(result.trace, OUTPUT_LIMITS.rawFileChars) } : {})
    };
    } finally {
      await lease?.release(true);
    }
  }
}
