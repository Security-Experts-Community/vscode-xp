import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { isDeepStrictEqual } from 'util';
import type * as vscode from 'vscode';
import type { Configuration } from '../configuration';
import { RuntimeQueue } from '../siemj/runtimeQueue';
import { diagnosticOutputDirectory, ensureDiagnosticOutput } from './diagnosticsConfiguration';
import { createPrivateTempDirectory } from '../../helpers/privateTempDirectory';
import { createOutputRuntime } from '../runtime/configurationRuntime';

export type DiagnosticLanguage = 'ru' | 'en';

export interface LocalizationDiagnosticInput {
  testPath: string;
  eventIndex: number;
  event: Record<string, unknown>;
}

export interface LocalizationDiagnostic {
  rule: string;
  testPath: string;
  eventIndex: number;
  language: DiagnosticLanguage;
  status: 'selected' | 'fallback' | 'missing-text' | 'sdk-error';
  localizationId?: string;
  renderedText?: string;
  missingFields: string[];
  message?: string;
}

export interface LocalizationCoverage {
  language: DiagnosticLanguage;
  localizationId: string;
  criteria: string;
  hitCount: number;
}

export interface LocalizationFileIssue {
  language?: DiagnosticLanguage;
  localizationId?: string;
  code:
    | 'missing-language'
    | 'missing-text'
    | 'orphan-id'
    | 'duplicate-id'
    | 'invalid-metadata'
    | 'no-criteria';
  message: string;
}

export interface LocalizationInspection {
  diagnostics: LocalizationDiagnostic[];
  coverage: LocalizationCoverage[];
  issues: LocalizationFileIssue[];
}

interface EventDescription {
  LocalizationId: string;
  Criteria?: string;
  EventDescription?: string;
}

interface LocalizationDocument {
  EventDescriptions?: EventDescription[];
  [field: string]: unknown;
}

/** Read-only SDK probe. Criteria are evaluated by frontend-cli, never translated to JS. */
export async function inspectLocalization(
  config: Configuration,
  ruleDirectory: string,
  inputs: LocalizationDiagnosticInput[],
  token?: vscode.CancellationToken
): Promise<LocalizationInspection> {
  const absoluteRule = path.resolve(ruleDirectory);
  // Snapshot both event data and localization sources before awaiting the SDK.
  const events = inputs.map((input) => ({
    ...input,
    event: JSON.parse(JSON.stringify(input.event))
  }));
  const metadataText = await fs.promises.readFile(path.join(absoluteRule, 'metainfo.yaml'), 'utf8');
  const metadata = yaml.load(metadataText) as LocalizationDocument;
  if (metadata?.EventDescriptions !== undefined && !Array.isArray(metadata.EventDescriptions)) {
    throw new Error('Metadata EventDescriptions must be a list.');
  }
  const criteria = metadata?.EventDescriptions ?? [];
  const result: LocalizationInspection = { diagnostics: [], coverage: [], issues: [] };
  const languages: DiagnosticLanguage[] = ['ru', 'en'];
  const documents = new Map<DiagnosticLanguage, LocalizationDocument>();
  const seen = new Set<string>();

  for (const description of criteria) {
    if (
      !description?.LocalizationId ||
      typeof description.Criteria !== 'string' ||
      !description.Criteria.trim()
    ) {
      result.issues.push({
        code: 'invalid-metadata',
        message: 'LocalizationId or Criteria is missing.'
      });
      continue;
    }
    if (seen.has(description.LocalizationId)) {
      result.issues.push({
        code: 'duplicate-id',
        localizationId: description.LocalizationId,
        message: `Duplicate metadata LocalizationId: ${description.LocalizationId}`
      });
    }
    seen.add(description.LocalizationId);
    for (const language of languages) {
      result.coverage.push({
        language,
        localizationId: description.LocalizationId,
        criteria: description.Criteria,
        hitCount: 0
      });
    }
  }

  for (const language of languages) {
    const file = path.join(absoluteRule, 'i18n', `i18n_${language}.yaml`);
    try {
      const document = yaml.load(await fs.promises.readFile(file, 'utf8')) as LocalizationDocument;
      if (
        !document ||
        (document.EventDescriptions !== undefined && !Array.isArray(document.EventDescriptions))
      ) {
        throw new Error(`Invalid localization document: ${file}`);
      }
      documents.set(language, document);
      const ids = new Set<string>();
      for (const entry of document.EventDescriptions ?? []) {
        if (ids.has(entry.LocalizationId)) {
          result.issues.push({
            language,
            code: 'duplicate-id',
            localizationId: entry.LocalizationId,
            message: `Duplicate ${language} LocalizationId: ${entry.LocalizationId}`
          });
        }
        ids.add(entry.LocalizationId);
        if (!seen.has(entry.LocalizationId)) {
          result.issues.push({
            language,
            code: 'orphan-id',
            localizationId: entry.LocalizationId,
            message: `LocalizationId has no metadata criterion: ${entry.LocalizationId}`
          });
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      result.issues.push({
        language,
        code: 'missing-language',
        message: `Missing i18n_${language}.yaml`
      });
    }
    for (const id of seen) {
      const template = documents
        .get(language)
        ?.EventDescriptions?.find((entry) => entry.LocalizationId === id)?.EventDescription;
      if (typeof template !== 'string' || !template.trim()) {
        result.issues.push({
          language,
          code: 'missing-text',
          localizationId: id,
          message: `Missing ${language} event text for ${id}`
        });
      }
    }
  }
  if (criteria.length === 0 && events.length > 0) {
    result.issues.push({
      code: 'no-criteria',
      message:
        'No EventDescriptions criteria are defined; SDK branch selection was not checked. This may be intentional for technical events.'
    });
  }
  if (criteria.length === 0 || events.length === 0) return result;
  if (
    result.issues.some(
      (issue) => issue.code === 'invalid-metadata' || issue.code === 'duplicate-id'
    )
  ) {
    for (const input of events)
      for (const language of languages) {
        result.diagnostics.push({
          rule: absoluteRule,
          testPath: input.testPath,
          eventIndex: input.eventIndex,
          language,
          status: 'sdk-error',
          missingFields: [],
          message: 'Ambiguous or invalid localization metadata.'
        });
      }
    return result;
  }
  if (documents.size === 0) {
    for (const input of events)
      for (const language of languages) {
        result.diagnostics.push({
          rule: absoluteRule,
          testPath: input.testPath,
          eventIndex: input.eventIndex,
          language,
          status: 'missing-text',
          missingFields: [],
          message: `Missing i18n_${language}.yaml; no SDK branch is claimed.`
        });
      }
    return result;
  }

  const kb = path.resolve(config.getKbFullPath());
  const scratchBase = diagnosticOutputDirectory(config, kb);
  // Native localization tools use this directory as both cwd and source/output
  // root. A same-parent long-path mkdir would fix Node's mkdtemp but still make
  // Windows fail to spawn the SDK child. Docker must keep its mapped output.
  const nativeLongPath = process.platform === 'win32' && !config.shouldUseDockerToolRunner() &&
    path.join(scratchBase, 'localization-000000').length >= 220;
  const lease = nativeLongPath
    ? await createOutputRuntime(config, 'sdk-config', {prefix: 'loc-', nativeReserve: 96})
    : undefined;
  if (!lease) ensureDiagnosticOutput(kb, scratchBase);
  const scratch = lease?.directory ?? await createPrivateTempDirectory(path.join(scratchBase, 'localization-'));

  try {
    return await RuntimeQueue.run(`localization:${config.getKbtBaseDirectory()}`, async () => {
      const markerPrefix = `XPDIAG_${crypto.randomBytes(16).toString('hex')}_`;
      const markerIds = new Map(
        criteria.map((entry, index) => [`${markerPrefix}${index}`, entry.LocalizationId])
      );
      const normalSource = path.join(scratch, 'normal');
      const markerSource = path.join(scratch, 'marker');
      for (const source of [normalSource, markerSource]) {
        await fs.promises.mkdir(path.join(source, 'i18n'), { recursive: true });
        await fs.promises.writeFile(path.join(source, 'metainfo.yaml'), metadataText, 'utf8');
        // The builder discovers rule directories by their content file, but does not execute it.
        for (const filename of ['formula.xp', 'rule.co', 'rule.en', 'rule.agr', 'table.tl']) {
          try {
            await fs.promises.copyFile(
              path.join(absoluteRule, filename),
              path.join(source, filename)
            );
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      }
      const dump = (value: unknown) => yaml.dump(value, { noRefs: true, lineWidth: -1 });
      for (const language of languages) {
        const document = documents.get(language);
        if (document) {
          await fs.promises.writeFile(
            path.join(normalSource, 'i18n', `i18n_${language}.yaml`),
            dump(document)
          );
          const markers = new Map(
            criteria.map((entry, index) => [entry.LocalizationId, `${markerPrefix}${index}`])
          );
          // Preserve translation availability and order too: adding a missing translation
          // could introduce an earlier matching criterion and change the selected branch.
          const markerDocument = {
            ...document,
            EventDescriptions: (document.EventDescriptions ?? []).map((entry) => ({
              ...entry,
              EventDescription:
                typeof entry.EventDescription === 'string' && entry.EventDescription.trim()
                  ? (markers.get(entry.LocalizationId) ?? entry.EventDescription)
                  : entry.EventDescription
            }))
          };
          await fs.promises.writeFile(
            path.join(markerSource, 'i18n', `i18n_${language}.yaml`),
            dump(markerDocument)
          );
        }
      }

      const inputPath = path.join(scratch, 'events.json');
      await fs.promises.writeFile(
        inputPath,
        events.map((entry) => JSON.stringify(entry.event)).join('\n')
      );
      const runner = config.getToolRunner();
      const run = async (command: string, args: string[]) => {
        if (token?.isCancellationRequested) throw new Error('Localization diagnostics cancelled.');
        const execution = await runner.runTool(command, args, {
          encoding: 'utf-8',
          cwd: scratch,
          env: {TEMP: scratch, TMP: scratch, TMPDIR: scratch},
          cancellationToken: token
        });
        if (execution.isInterrupted || token?.isCancellationRequested)
          throw new Error('Localization diagnostics cancelled.');
        if (execution.exitCode !== 0)
          throw new Error(`SDK localization failed (${execution.exitCode}): ${execution.output}`);
      };
      const suffix =
        process.platform === 'win32' && !config.shouldUseDockerToolRunner() ? '.exe' : '';
      const joinTool = config.shouldUseDockerToolRunner() ? path.posix.join : path.join;
      const frontend = joinTool(
        config.getKbtBaseDirectory(),
        'xp-sdk',
        'cli',
        `frontend-cli${suffix}`
      );
      const outputs = new Map<string, Record<string, unknown>[]>();
      for (const [kind, source] of [
        ['normal', normalSource],
        ['marker', markerSource]
      ]) {
        const langs = path.join(scratch, `${kind}-langs`);
        await run(config.getLocalizationBuilder(), ['-o', langs, source]);
        for (const language of languages) {
          if (!documents.has(language)) continue;
          const output = path.join(scratch, `${kind}-${language}.json`);
          await run(frontend, ['-l', language, '-p', langs, '-i', inputPath, '-o', output]);
          const records = parseLocalizationOutput(
            await fs.promises.readFile(output, 'utf8'),
            events.map((entry) => entry.event)
          );
          outputs.set(`${kind}-${language}`, records);
        }
      }
      for (let index = 0; index < events.length; index++) {
        const input = events[index];
        for (const language of languages) {
          if (!documents.has(language)) {
            result.diagnostics.push({
              rule: absoluteRule,
              testPath: input.testPath,
              eventIndex: input.eventIndex,
              language,
              status: 'missing-text',
              missingFields: [],
              message: `Missing i18n_${language}.yaml; no SDK branch is claimed.`
            });
            continue;
          }
          const marker = outputs.get(`marker-${language}`)[index].text;
          const selectedId = typeof marker === 'string' ? markerIds.get(marker) : undefined;
          const text = outputs.get(`normal-${language}`)?.[index]?.text;
          const template = documents
            .get(language)
            ?.EventDescriptions?.find(
              (entry) => entry.LocalizationId === selectedId
            )?.EventDescription;
          if (selectedId)
            result.coverage.find(
              (entry) => entry.language === language && entry.localizationId === selectedId
            ).hitCount++;
          result.diagnostics.push({
            rule: absoluteRule,
            testPath: input.testPath,
            eventIndex: input.eventIndex,
            language,
            status: !selectedId
              ? 'fallback'
              : typeof template !== 'string' || !template.trim() || typeof text !== 'string' || !text.trim()
                ? 'missing-text'
                : 'selected',
            localizationId: selectedId,
            renderedText: typeof text === 'string' ? text : undefined,
            missingFields:
              selectedId && typeof template === 'string'
                ? missingLocalizationFields(template, input.event)
                : []
          });
        }
      }
      return result;
    });
  } catch (error) {
    if (token?.isCancellationRequested) throw error;
    for (const input of events)
      for (const language of languages) {
        result.diagnostics.push({
          rule: absoluteRule,
          testPath: input.testPath,
          eventIndex: input.eventIndex,
          language,
          status: 'sdk-error',
          missingFields: [],
          message: (error instanceof Error ? error.message : String(error)).slice(0, 4000)
        });
      }
    return result;
  } finally {
    // The awaited queue operation has drained all admitted tool calls here.
    if (lease) await lease.release(true);
    else await fs.promises.rm(scratch, { recursive: true, force: true });
  }
}

/** Every output record must correspond to the same input ordinal; duplicate UUIDs are valid. */
export function parseLocalizationOutput(
  output: string,
  inputs: Record<string, unknown>[]
): Record<string, unknown>[] {
  const records = output
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  if (records.length !== inputs.length)
    throw new Error(
      `SDK localization returned ${records.length} events for ${inputs.length} inputs.`
    );
  records.forEach((event, index) => {
    if (!event || typeof event !== 'object' || Array.isArray(event))
      throw new Error('SDK localization output is not an event.');
    const outputFields = { ...event };
    const inputFields = { ...inputs[index] };
    delete outputFields.text;
    delete inputFields.text;
    if (!isDeepStrictEqual(outputFields, inputFields))
      throw new Error(`SDK localization changed or reordered event ${index}.`);
  });
  return records;
}

export function missingLocalizationFields(
  template: string,
  event: Record<string, unknown>
): string[] {
  return [
    ...new Set(
      (template.match(/\{[a-zA-Z_][a-zA-Z_0-9.]*\}/g) ?? []).map((field) => field.slice(1, -1))
    )
  ].filter(
    (field) =>
      event[field] === undefined || event[field] === null || String(event[field]).trim() === ''
  );
}
