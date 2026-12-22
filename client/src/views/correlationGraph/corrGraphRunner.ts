import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { randomUUID } from 'crypto';

import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { Configuration } from '../../models/configuration';
import { XpException } from '../../models/xpException';
import { SiemjManager } from '../../models/siemj/siemjManager';
import { RuntimeQueue } from '../../models/siemj/runtimeQueue';
import { OperationCanceledException } from '../../models/operationCanceledException';
import {
  PipelineRunResult,
  PipelineStageResult,
  buildPipelineChain,
  readPipelineEvents,
  readPipelineReport
} from './pipelineResult';
import { AbstractSiemjConfBuilder } from '../../models/siemj/siemjConfigBuilder';
import { RegExpHelper } from '../../helpers/regExpHelper';
import { PipelineInputError, preparePipelineInput, normalizationCoverage } from './pipelineInput';

import { hasPipelineSdkErrors } from './pipelineDiagnostics';

export class CorrGraphRunner {
  constructor(private config: Configuration) {}

  public async run(
    correlationsFullPath: string,
    rawEventsFilePath: string,
    token?: vscode.CancellationToken
  ): Promise<string> {
    if (!fs.existsSync(rawEventsFilePath)) {
      throw new XpException(`Файл сырых событий '${rawEventsFilePath}' не доступен`);
    }

    if (!fs.existsSync(correlationsFullPath)) {
      throw new XpException(`Директория контента '${correlationsFullPath}' не существует`);
    }

    const rootPath = this.config.getRootByPath(correlationsFullPath);

    const siemjManager = new SiemjManager(this.config, token);
    const configBuilder = siemjManager.getConfigBuilder(rootPath);
    const resultDirPath = this.config.getResultDirectoryPath('correlation');
    let keepResults = false;
    try {
      await fs.promises.mkdir(resultDirPath, { recursive: true });
      const cache = await siemjManager.prepareNormalization(configBuilder);
      configBuilder.addTablesSchemaBuilding();
      configBuilder.addTablesDbBuilding();
      configBuilder.addCorrelationsGraphBuilding();
      configBuilder.addEnrichmentsGraphBuilding();

      configBuilder.addEventsNormalization({ rawEventsFilePath: rawEventsFilePath });
      configBuilder.addEventsEnrichment();
      configBuilder.addCorrelateEnrichedEvents();

      const execution = await siemjManager.executeSiemjConfig(configBuilder, cache);
      if (execution.exitCode !== 0) {
        throw new XpException(
          this.config.getMessage('View.ProcessEvents.CorrelationFailed', path.basename(rootPath))
        );
      }

      const corrEventFilePath = path.join(
        configBuilder.outputFolder,
        this.config.getCorrelatedEventsFileName()
      );
      if (!fs.existsSync(corrEventFilePath)) {
        throw new XpException(
          'Корреляционные события не получены. [Смотри Output](command:xp.commonCommands.showOutputChannel)'
        );
      }

      const resultFile = path.join(resultDirPath, this.config.getCorrelatedEventsFileName());
      await fs.promises.rename(corrEventFilePath, resultFile);
      keepResults = true;
      return resultFile;
    } finally {
      if (!keepResults) await fs.promises.rm(resultDirPath, { recursive: true, force: true });
      await configBuilder.dispose();
    }
  }

  public async runDetailed(
    correlationsFullPath: string,
    rawEventsFilePath: string,
    includeLocalizations = true,
    token?: vscode.CancellationToken
  ): Promise<PipelineRunResult> {
    return RuntimeQueue.run(this.config.getBaseOutputDirectoryPath(), () =>
      this.runCore(correlationsFullPath, rawEventsFilePath, includeLocalizations, token)
    );
  }

  private async runCore(
    correlationsFullPath: string,
    rawEventsFilePath: string,
    includeLocalizations: boolean,
    token?: vscode.CancellationToken
  ): Promise<PipelineRunResult> {
    if (token?.isCancellationRequested)
      throw new OperationCanceledException(this.config.getMessage('View.CorrelateEvents.Message.Cancelled'));
    if (!fs.existsSync(rawEventsFilePath)) {
      throw new XpException(this.config.getMessage('View.CorrelateEvents.Message.InputUnavailable', rawEventsFilePath));
    }

    if (!fs.existsSync(correlationsFullPath)) {
      throw new XpException(this.config.getMessage('View.CorrelateEvents.Message.ContentMissing', correlationsFullPath));
    }

    const rootPath = this.config.getRootByPath(correlationsFullPath);

    const siemjManager = new SiemjManager(this.config, token);
    const configBuilder = siemjManager.getConfigBuilder(rootPath);
    const outputFolder = configBuilder.outputFolder;
    try {
      const usePipeline = this.config.getCurrentSIEMJVersion() === '2';
      // This interactive runner must not reuse a graph just because its file exists.
      configBuilder.addNormalizationsGraphBuilding();
      configBuilder.addTablesSchemaBuilding();
      configBuilder.addCorrelationsGraphBuilding();
      configBuilder.addEnrichmentsGraphBuilding();
      if (usePipeline) configBuilder.addAggregationGraphBuilding();

      const stageFiles: Array<{ stage: PipelineStageResult['stage']; file: string }> = [
        { stage: 'normalization', file: path.join(outputFolder, this.config.getNormalizedEventsFileName()) },
        { stage: 'enrichment', file: path.join(outputFolder, this.config.getEnrichedEventsFileName()) },
        { stage: 'correlation', file: path.join(outputFolder, this.config.getCorrelatedEventsFileName()) }
      ];
      const notNormalizedFile = path.join(outputFolder, this.config.getNotNormalizedEventsFileName());
      const result: PipelineRunResult = { stages: [], chain: [], warnings: [], notNormalized: [] };
      if (usePipeline) {
        const pipeline = await this.runSdkPipeline(
          rawEventsFilePath,
          configBuilder,
          siemjManager,
          token
        );
        Object.assign(result, pipeline);
        if (result.stages.every(stage => !stage.events.length)) {
          // TEST_PIPELINE omits unmatched raw events from its stage report.
          result.notNormalized = readPipelineEvents(await FileSystemHelper.readContentFile(rawEventsFilePath));
          result.warnings.push(this.config.getMessage('View.CorrelateEvents.NoNormalizedOutput'));
        }
        for (const [index, stage] of result.stages.entries())
          await FileSystemHelper.writeContentFile(stageFiles[index].file, stage.events.join('\n'));
      } else {
        // Legacy SDK has no TEST_PIPELINE. Keep its old one-pass mode but disclose its limitation.
        configBuilder.addTablesDbBuilding();
        configBuilder.addEventsNormalization({ rawEventsFilePath });
        configBuilder.addEventsEnrichment();
        configBuilder.addCorrelateEnrichedEvents();
        const execution = await siemjManager.executeSiemjConfig(configBuilder);
        if (execution.isInterrupted || token?.isCancellationRequested)
          throw new OperationCanceledException(this.config.getMessage('View.CorrelateEvents.Message.Cancelled'));
        const parsed = execution.parsed;
        if (
          execution.exitCode !== 0 ||
          hasPipelineSdkErrors(execution.output, parsed.fileDiagnostics)
        )
          throw new XpException(this.config.getMessage('View.CorrelateEvents.Message.RunFailed'));
        result.notNormalized = readPipelineEvents(
          fs.existsSync(notNormalizedFile)
            ? await FileSystemHelper.readContentFile(notNormalizedFile)
            : ''
        );
        for (const stage of stageFiles) {
          const content = fs.existsSync(stage.file)
            ? await FileSystemHelper.readContentFile(stage.file)
            : '';
          result.stages.push({
            stage: stage.stage,
            events: readPipelineEvents(content),
            ru: [],
            en: []
          });
        }
        result.warnings.push(
          this.config.getMessage('View.CorrelateEvents.Message.LegacySdk')
        );
      }

      if (includeLocalizations && result.stages.some((stage) => stage.events.length)) {
        // A broken localization must not hide otherwise useful normalization/correlation results.
        try {
          const builder = siemjManager.getConfigBuilder(rootPath, outputFolder);
          builder.addLocalizationsBuilding();
          const built = await siemjManager.executeSiemjConfig(builder);
          if (built.isInterrupted || token?.isCancellationRequested)
            throw new OperationCanceledException(this.config.getMessage('View.CorrelateEvents.Message.Cancelled'));
          if (
            built.exitCode !== 0 ||
            hasPipelineSdkErrors(
              built.output,
              built.parsed.fileDiagnostics
            )
          )
            throw new XpException(this.config.getMessage('View.CorrelateEvents.Message.LocalizationBuildFailed'));

          for (const [index, stage] of result.stages.entries()) {
            if (!stage.events.length) continue;
            const ruPath = path.join(outputFolder, this.config.getRuRuleLocalizationFileName());
            const enPath = path.join(outputFolder, this.config.getEnRuleLocalizationFileName());
            await fs.promises.rm(ruPath, { force: true });
            await fs.promises.rm(enPath, { force: true });
            const frontend = siemjManager.getConfigBuilder(rootPath, outputFolder);
            frontend.addLocalizationForCorrelatedEvents(stageFiles[index].file);
            const localized = await siemjManager.executeSiemjConfig(frontend);
            if (localized.isInterrupted || token?.isCancellationRequested)
              throw new OperationCanceledException(this.config.getMessage('View.CorrelateEvents.Message.Cancelled'));
            if (
              localized.exitCode !== 0 ||
              hasPipelineSdkErrors(
                localized.output,
                localized.parsed.fileDiagnostics
              )
            )
              throw new XpException(this.config.getMessage(
                'View.CorrelateEvents.Message.StageLocalizationFailed',
                this.config.getMessage({
                  normalization: 'View.IntegrationTests.NormalizedEvents',
                  enrichment: 'View.CorrelateEvents.EnrichedEvents',
                  correlation: 'View.CorrelateEvents.CorrelateEventsLabel'
                }[stage.stage])
              ));
            stage.ru = readPipelineEvents(
              fs.existsSync(ruPath) ? await FileSystemHelper.readContentFile(ruPath) : ''
            );
            stage.en = readPipelineEvents(
              fs.existsSync(enPath) ? await FileSystemHelper.readContentFile(enPath) : ''
            );
          }
        } catch (error) {
          if (error instanceof OperationCanceledException || token?.isCancellationRequested)
            throw error;
          result.warnings.push(error instanceof Error ? error.message : String(error));
        }
      }
      result.chain = buildPipelineChain(result.stages);
      return result;
    } finally {
      await configBuilder.dispose();
    }
  }

  private async runSdkPipeline(
    rawFile: string,
    builder: AbstractSiemjConfBuilder,
    manager: SiemjManager,
    token?: vscode.CancellationToken
  ): Promise<ReturnType<typeof readPipelineReport> & { warnings: string[] }> {
    const scratch = path.join(builder.outputFolder, `stream-${randomUUID()}`);
    const input = path.join(scratch, 'stream');
    const tests = path.join(input, 'tests');
    await fs.promises.mkdir(tests, { recursive: true });
    try {
      // TEST_PIPELINE performs actual feedback of subrules and correlation enrichments.
      // A discovery marker is outside rules_src and is never compiled as product content.
      await FileSystemHelper.writeContentFile(
        path.join(input, 'rule.co'),
        '# Runtime stream probe\nrule Pipeline_Stream: Empty\n'
      );
      // The stream may legitimately produce zero events. A fresh sentinel UUID avoids
      // imposing "expect any"'s non-empty-result assertion on this exploration command.
      await FileSystemHelper.writeContentFile(
        path.join(tests, 'test_conds_1.tc'),
        `table_list default\n\nexpect not {"uuid":${JSON.stringify(randomUUID())}}\n`
      );
      let prepared: ReturnType<typeof preparePipelineInput>;
      try {
        prepared = preparePipelineInput(await FileSystemHelper.readContentFile(rawFile));
      } catch (error) {
        if (error instanceof PipelineInputError)
          throw new XpException(this.config.getMessage(`View.CorrelateEvents.Message.${error.kind}`));
        throw error;
      }
      await FileSystemHelper.writeContentFile(path.join(tests, 'raw_events_1.json'), prepared.content);
      builder.addTestsRun(input, { includeCorrelation: true });
      const pipelineConfigPath = path.join(
        builder.outputFolder,
        this.config.getTestPipelineConfigName()
      );
      const pipelineConfig = JSON.parse(await FileSystemHelper.readContentFile(pipelineConfigPath));
      // A stream is not restricted to one rule's expectation; retain every stage and autofield.
      pipelineConfig.fields = {
        'exclude-non-taxonomy-fields': false,
        exclude: [],
        include: ['_dropped', '_applied_enrichment_rules'],
        'filter-expect-events': []
      };
      await FileSystemHelper.writeContentFile(
        pipelineConfigPath,
        JSON.stringify(pipelineConfig, null, 2)
      );
      const execution = await manager.executeSiemjConfig(builder);
      if (execution.isInterrupted || token?.isCancellationRequested)
        throw new OperationCanceledException(this.config.getMessage('View.CorrelateEvents.Message.Cancelled'));
      const parsed = execution.parsed;
      if (
        execution.exitCode !== 0 ||
        hasPipelineSdkErrors(execution.output, parsed.fileDiagnostics)
      )
        throw new XpException(this.config.getMessage('View.CorrelateEvents.Message.RunFailed'));
      const report = RegExpHelper.getEnrichedCorrTestEventsFileNameNew(execution.output)
        .get('1')
        ?.detailedReportFilePath?.trim();
      if (!report || !fs.existsSync(report))
        throw new XpException(this.config.getMessage('View.CorrelateEvents.Message.ReportMissing'));
      const parsedReport = readPipelineReport(await FileSystemHelper.readContentFile(report));
      const warnings = prepared.generatedCount ? [this.config.getMessage(
        'View.CorrelateEvents.GeneratedRuntimeUuids', prepared.generatedCount
      )] : [];
      const coverage = normalizationCoverage(prepared.content,
        parsedReport.stages.find(stage => stage.stage === 'normalization')?.events ?? [],
        parsedReport.notNormalized);
      const positions = (items: number[]) =>
        items.slice(0, 12).map(n => '#' + n).join(', ') + (items.length > 12 ? ' ...' : '');
      if (coverage.unreported.length) warnings.push(this.config.getMessage(
        'View.CorrelateEvents.Unreported', coverage.unreported.length, positions(coverage.unreported)
      ));
      if (coverage.ambiguous.length) warnings.push(this.config.getMessage(
        'View.CorrelateEvents.NonUnique', coverage.ambiguous.length, positions(coverage.ambiguous)
      ));
      return { ...parsedReport, warnings };
    } finally {
      await fs.promises.rm(scratch, { recursive: true, force: true });
    }
  }
}
