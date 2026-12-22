import * as vscode from 'vscode';

import { Correlation } from '../models/content/correlation';
import { RuleBaseItem } from '../models/content/ruleBaseItem';
import {
  CompilationType,
  IntegrationTestRunnerOptions
} from '../models/tests/integrationTestRunner';
import { Enrichment } from '../models/content/enrichment';
import { Configuration } from '../models/configuration';
import { OperationCanceledException } from '../models/operationCanceledException';
import { XpException } from '../models/xpException';
import { Log } from '../extension';
import { RegExpHelper } from '../helpers/regExpHelper';
import { Aggregation } from '../models/content/aggregation';
import {
  CorrelationDependencyResolver,
  CorrelationDependencyResult
} from '../models/siemj/correlationDependencyResolver';

export class RunIntegrationTestDialog {
  private dependencyIndexes = new Map<string, Promise<CorrelationDependencyResolver>>();

  constructor(
    private config: Configuration,
    private options?: { tmpFilesPath?: string; cancellationToken: vscode.CancellationToken }
  ) {}

  private checkCancellation(): void {
    if (this.options?.cancellationToken?.isCancellationRequested) {
      throw new OperationCanceledException(this.config.getMessage('OperationWasAbortedByUser'));
    }
  }

  private getResolver(rule: RuleBaseItem): Promise<CorrelationDependencyResolver> {
    const root = this.config.getRootByPath(rule.getDirectoryPath());
    if (!this.dependencyIndexes.has(root)) {
      const index = CorrelationDependencyResolver.create(
        root,
        this.config.getRulesDirFiltersByContentRoot(root),
        () => this.checkCancellation()
      );
      this.dependencyIndexes.set(root, index);
      // Failed/cancelled indexing must not poison a later attempt on this dialog.
      index.catch(() => this.dependencyIndexes.delete(root));
    }
    return this.dependencyIndexes.get(root);
  }

  public async getIntegrationTestRunOptionsForSingleRule(
    rule: RuleBaseItem
  ): Promise<IntegrationTestRunnerOptions> {
    this.checkCancellation();
    if (rule instanceof Aggregation) {
      const options = new IntegrationTestRunnerOptions();
      options.correlationCompilation = CompilationType.DontCompile;
      options.tmpFilesPath = this.options?.tmpFilesPath;
      options.cancellationToken = this.options?.cancellationToken;
      return options;
    }
    if (!(rule instanceof Correlation || rule instanceof Enrichment)) {
      throw new XpException(
        'Для заданного типа контента не поддерживается получение настроек интеграционных тестов'
      );
    }

    const revision = this.config.getContentRevision();
    const resolveOptions = (dialog: RunIntegrationTestDialog) => rule instanceof Correlation
      ? dialog.getCorrelationOptionsForSingleRule(rule) : dialog.getEnrichmentOptionsForSingleRule(rule);
    const options = await resolveOptions(this);
    if (options.correlationCompilation !== CompilationType.AllPackages) {
      options.sourceSelection = {
        revision,
        resolve: async () => {
          const current = await resolveOptions(new RunIntegrationTestDialog(this.config, this.options));
          return current.getCorrelationSources(rule.getContentRootPath(this.config),
            rule.getDirectoryPath(), rule.getPackagePath(this.config));
        }
      };
    }
    return options;
  }

  private makeOptions(
    rule: RuleBaseItem,
    dependencies: CorrelationDependencyResult
  ): IntegrationTestRunnerOptions {
    const options = new IntegrationTestRunnerOptions();
    options.tmpFilesPath = this.options?.tmpFilesPath;
    options.cancellationToken = this.options?.cancellationToken;
    options.currPackagePath = rule.getPackagePath(this.config);
    options.dependentCorrelations = dependencies.rulePaths;
    options.dependencyFallbackReasons = dependencies.fallbackReasons;
    if (dependencies.fallbackReasons.length > 0) {
      // Unknown predicates may reference producers in other packages. Do not silently narrow them.
      options.correlationCompilation = CompilationType.AllPackages;
      Log.warn(
        `Автоматический анализ зависимостей неполон; компилируются все пакеты: ${dependencies.fallbackReasons.join('; ')}`
      );
    } else {
      options.correlationCompilation =
        dependencies.rulePaths.length > 0 ? CompilationType.Auto : CompilationType.CurrentPackage;
    }
    return options;
  }

  private async getCorrelationOptionsForSingleRule(
    rule: Correlation
  ): Promise<IntegrationTestRunnerOptions> {
    const resolver = await this.getResolver(rule);
    const dependencies = resolver.resolve(
      [rule.getDirectoryPath()],
      rule.getPackagePath(this.config)
    );
    Log.info(`Зависимости корреляции ${rule.getName()}:`, dependencies.rulePaths);
    return this.makeOptions(rule, dependencies);
  }

  private async getEnrichmentOptionsForSingleRule(
    rule: Enrichment
  ): Promise<IntegrationTestRunnerOptions> {
    const names = new Set<string>();
    // Keep producer names from expected events as well as predicates/macros in the enrichment.
    for (const test of rule.getIntegrationTests()) {
      const expected = RegExpHelper.getSingleExpectEvent(test.getTestCode());
      if (!expected) {
        continue;
      }
      try {
        const name = JSON.parse(expected)?.correlation_name;
        if (typeof name === 'string' && name) {
          names.add(name);
        }
      } catch (error) {
        Log.warn('Ошибка парсинга ожидаемого события', error);
      }
    }
    const resolver = await this.getResolver(rule);
    const dependencies = resolver.resolveNames(
      [...names],
      rule.getPackagePath(this.config),
      await rule.getRuleCode()
    );
    return this.makeOptions(rule, dependencies);
  }
}
