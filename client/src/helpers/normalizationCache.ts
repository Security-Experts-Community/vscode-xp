import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { Configuration } from '../models/configuration';
import { RuleBaseItem } from '../models/content/ruleBaseItem';
import { compactJsonLiterals, hasLosslessJsonNumbers, preservesJsonMembers } from './jsonNumberSafety';
import { JsonNumberLiteral, parseLosslessJson, stringifyLosslessJson } from './losslessJson';

export type NormalizationStage = 'normalized' | 'enriched';

export interface NormalizationProvenance {
  rawFingerprint: string;
  stage: NormalizationStage;
  contextFingerprint?: string;
}

function sortJson(value: unknown): unknown {
  if (value instanceof JsonNumberLiteral) return value;
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortJson((value as Record<string, unknown>)[key])])
  );
}

function canonicalJson(text: string): string {
  const sorted = hasLosslessJsonNumbers(text) ? JSON.stringify(sortJson(JSON.parse(text)))
    : stringifyLosslessJson(sortJson(parseLosslessJson(text)));
  return preservesJsonMembers(text, sorted) ? sorted : compactJsonLiterals(text);
}

/** Ignore JSON presentation/line endings, but never reorder raw events or alter string values. */
export function fingerprintRawEvents(rawEvents: string): string {
  const text = (rawEvents ?? '').replace(/\r\n/g, '\n').trim();
  let canonical: string;
  try {
    canonical = canonicalJson(text);
  } catch {
    try {
      canonical = text
        .split('\n')
        .map(canonicalJson)
        .join('\n');
    } catch {
      canonical = text;
    }
  }
  return createHash('sha256').update(canonical).digest('hex');
}

/** Cheap same-session provenance. Source edits are covered by the workspace content revision. */
export async function getNormalizationCacheContext(
  config: Configuration,
  rule: RuleBaseItem
): Promise<string> {
  const rootFolder = path.basename(rule.getContentRootPath(config));
  const files = [
    config.getTaxonomyFullPath(),
    config.getAppendixFullPath('graph'),
    config.getNormalizationsGraphFilePath(rootFolder),
    config.getEnrichmentsGraphFilePath(rootFolder),
    config.getSchemaFullPath(rootFolder),
    config.getCorrelationDefaultsFilePath(rootFolder),
    path.join(config.getKbtBaseDirectory(), 'xp-sdk', 'cli')
  ];
  const fileStates = await Promise.all(
    files.map(async (filePath) => {
      try {
        const stat = await fs.promises.stat(filePath);
        return [filePath, stat.size, stat.mtimeMs, stat.ctimeMs, stat.dev, stat.ino];
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return [filePath, 'missing'];
      }
    })
  );
  const settings = config.getWorkspaceConfiguration();
  return createHash('sha256')
    .update(
      JSON.stringify({
        revision: config.getContentRevision(),
        ruleCode: await rule.getRuleCode(),
        kbtVersion: config.getKbtVersion(),
        mode: config.getToolExecutionMode(),
        docker: settings.get('docker'),
        contentType: config.getContentType(),
        files: fileStates
      })
    )
    .digest('hex');
}
