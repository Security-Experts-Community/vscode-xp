import * as vscode from 'vscode';

import { DialogHelper } from '../../../helpers/dialogHelper';
import { Command, RuleCommandParams } from '../../../models/command/command';
import { SiemjManager } from '../../../models/siemj/siemjManager';
import { IntegrationTest } from '../../../models/tests/integrationTest';
import { ExceptionHelper } from '../../../helpers/exceptionHelper';
import { getNormalizationCacheContext } from '../../../helpers/normalizationCache';

export interface NormalizeRawEventsParams extends RuleCommandParams {
  isEnrichmentRequired: boolean;
  test: IntegrationTest;
}

export class NormalizeRawEventsCommand extends Command {
  constructor(private params: NormalizeRawEventsParams) {
    super();
  }

  public async execute(): Promise<boolean> {
    const rawEventsFilePath = this.params.test.getRawEventsFilePath();
    let updated = false;

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        cancellable: true
      },
      async (progress, cancellationToken: vscode.CancellationToken) => {
        try {
          const revision = this.params.config.getContentRevision();
          const snapshot = this.params.test.createRunSnapshot(revision);
          const siemjManager = new SiemjManager(this.params.config, cancellationToken);
          let normEvents: string;
          if (this.params.isEnrichmentRequired) {
            const progressMessage = this.params.config.getMessage(
              'View.IntegrationTests.Progress.NormalizationAndEnrichment',
              this.params.test.getNumber()
            );
            progress.report({ message: progressMessage });

            normEvents = await siemjManager.normalizeAndEnrich(this.params.rule, rawEventsFilePath);
          } else {
            const progressMessage = this.params.config.getMessage(
              'View.IntegrationTests.Progress.Normalization',
              this.params.test.getNumber()
            );
            progress.report({ message: progressMessage });

            normEvents = await siemjManager.normalize(this.params.rule, rawEventsFilePath);
          }

          const context = await getNormalizationCacheContext(this.params.config, this.params.rule);
          const currentTest = this.params.rule.getIntegrationTests().find(
            (test) => test.getNumber() === snapshot.number
          );
          if (
            currentTest !== this.params.test ||
            !this.params.test.matchesRunSnapshot(snapshot, this.params.config.getContentRevision())
          ) {
            throw new Error(vscode.env.language.startsWith('ru')
              ? 'Входные данные изменились во время нормализации. Устаревший результат не применён; текущие данные сохранены. Повторите действие.'
              : 'Inputs changed during normalization. The stale result was not applied; current data is kept. Try again.');
          }
          this.params.test.setNormalizedEvents(
            normEvents,
            this.params.isEnrichmentRequired ? 'enriched' : 'normalized',
            context
          );
        } catch (error) {
          const handled = await ExceptionHelper.showToolBackendUnavailableError(
            error,
            this.params.config
          );
          if (!handled) {
            await ExceptionHelper.show(
              error,
              this.params.config.getMessage(
                'View.IntegrationTests.Message.DefaultErrorEventsNormalization'
              )
            );
          }
          return;
        }

        // Обновление теста.
        const tests = this.params.rule.getIntegrationTests();
        const ruleTestIndex = tests.findIndex(
          (it) => it.getNumber() == this.params.test.getNumber()
        );
        if (ruleTestIndex == -1) {
          DialogHelper.showError(vscode.env.language.startsWith('ru') ? 'Не удалось обновить интеграционный тест' : 'Could not update the integration test');
          return;
        }

        // Выводим статус.
        let statusMessage: string;
        if (this.params.isEnrichmentRequired) {
          statusMessage = this.params.config.getMessage(
            'View.IntegrationTests.Message.SuccessfulNormalizationAndEnrichment',
            this.params.test.getNumber()
          );
        } else {
          statusMessage = this.params.config.getMessage(
            'View.IntegrationTests.Message.SuccessfulNormalization',
            this.params.test.getNumber()
          );
        }

        progress.report({ message: statusMessage });
        DialogHelper.showInfo(statusMessage);

        // Обновляем правило.
        tests[ruleTestIndex] = this.params.test;
        updated = true;
      }
    );

    return updated;
  }
}
