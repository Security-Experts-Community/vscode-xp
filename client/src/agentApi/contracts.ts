import * as crypto from 'crypto';

import { XpException } from '../models/xpException';
import { ContentFileConflictError } from '../helpers/contentFilePublisher';
import { ContentWriteConflictError } from '../helpers/resourceWriteCoordinator';

/**
 * Structured error codes of the agent API.
 *
 * These codes are part of the MCP tool contract: a tool failure must map to one
 * of them instead of leaking an arbitrary exception text as an infrastructure error.
 */
export type XpErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_CONTENT_TYPE'
  | 'ROOT_NOT_ALLOWED'
  | 'PATH_ESCAPE'
  | 'WORKSPACE_CHANGED'
  | 'CAPABILITY_NOT_READY'
  | 'TOOLCHAIN_UNAVAILABLE'
  | 'RECONFIGURATION_REQUIRED'
  | 'DIRTY_DOCUMENT'
  | 'CONTENT_CONFLICT'
  | 'WRITE_BUSY'
  | 'RECOVERY_REQUIRED'
  | 'STALE_RESULT'
  | 'STALE_PLAN'
  | 'UNKNOWN_MEMBERSHIP'
  | 'OUTPUT_LIMIT'
  | 'PARTIAL_RESULT'
  | 'CANCELLED'
  | 'SDK_EXECUTION_ERROR'
  | 'INTERNAL_ERROR';

/** A domain-level failure with a stable, machine-readable code. */
export class AgentError extends Error {
  constructor(
    public readonly code: XpErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AgentError';
  }

  public toJSON(): { code: XpErrorCode; message: string; details?: Record<string, unknown> } {
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}

/** Output limits for every agent-facing payload. Truncation is always explicit. */
export const OUTPUT_LIMITS = {
  /** Bounded read of a single source/test file, in characters. */
  fileChars: 256 * 1024,
  /** Bounded read of a raw test input file, in characters. */
  rawFileChars: 128 * 1024,
  /** Default and maximum page sizes for list/search tools. */
  pageDefault: 100,
  pageMax: 500,
  /** Maximum test events inlined into a result detail. */
  detailEvents: 8,
  /** Maximum characters of a single inlined event. */
  detailEventChars: 16 * 1024,
  /** Maximum completed jobs kept in the registry. */
  jobHistory: 100
} as const;

/** Text with an explicit truncation flag. Never silently cut a payload. */
export interface BoundedText {
  text: string;
  truncated: boolean;
  totalLength: number;
  limit: number;
}

export function boundedText(text: string, limit: number): BoundedText {
  return {
    text: text.length > limit ? text.slice(0, limit) : text,
    truncated: text.length > limit,
    totalLength: text.length,
    limit
  };
}

/** A single page of a larger list. `nextCursor` is opaque to the client. */
export interface Page<T> {
  items: T[];
  total: number;
  limit: number;
  nextCursor: string | null;
}

/** Cursor is a plain index; parsing validates it so bad cursors are INVALID_ARGUMENT. */
export function parseCursor(cursor: string | null | undefined): number {
  if (cursor === null || cursor === undefined || cursor === '') {
    return 0;
  }
  if (!/^\d+$/.test(cursor)) {
    throw new AgentError('INVALID_ARGUMENT', `Invalid list cursor: ${cursor}`);
  }
  const index = Number(cursor);
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new AgentError('INVALID_ARGUMENT', `Invalid list cursor: ${cursor}`);
  }
  return index;
}

export function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || limit === null) {
    return fallback;
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new AgentError('INVALID_ARGUMENT', `Invalid limit: ${limit}`);
  }
  return Math.min(limit, max);
}

export function paginate<T>(items: readonly T[], cursor: number, limit: number): Page<T> {
  const page = items.slice(cursor, cursor + limit);
  const nextIndex = cursor + page.length;
  return {
    items: page,
    total: items.length,
    limit,
    nextCursor: nextIndex < items.length ? String(nextIndex) : null
  };
}

/** ETag of file bytes; recomputed on every read, never cached across requests. */
export function etagOf(bytes: Buffer): string {
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

/**
 * Maps any thrown value onto the agent error contract.
 *
 * Cancellation keeps its own code; known Xp domain failures become
 * TOOLCHAIN_UNAVAILABLE/CAPABILITY_NOT_READY when their message says so,
 * everything else is INTERNAL_ERROR with the original text preserved.
 */
export function toAgentError(error: unknown): AgentError {
  if (error instanceof AgentError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/^Git ref does not resolve to a commit: /.test(message)) return new AgentError('INVALID_ARGUMENT', message);
  if (/^Файл изменился после предпросмотра: /.test(message)) return new AgentError('CONTENT_CONFLICT', message);
  if (/^Invalid metadata list: /.test(message)) return new AgentError('INVALID_ARGUMENT', message);
  if (error instanceof ContentFileConflictError) return new AgentError('CONTENT_CONFLICT', message);
  if (error instanceof ContentWriteConflictError) return new AgentError(error.kind === 'recovery' ? 'RECOVERY_REQUIRED' : 'WRITE_BUSY', message);
  if (/changed since the preview|changed since the read/i.test(message)) return new AgentError('CONTENT_CONFLICT', message);
  if (/newer result exists|Sources or SDK changed after this test run|File changed after this test run|rerun it before updating expectations/i.test(message)) return new AgentError('STALE_RESULT', message);
  if (isCancellationError(error) || /cancel/i.test(message)) {
    return new AgentError('CANCELLED', message);
  }
  if (error instanceof XpException) {
    return new AgentError('CAPABILITY_NOT_READY', message);
  }
  if (/Exact integration test selection requires SDK 2/i.test(message)) {
    return new AgentError('TOOLCHAIN_UNAVAILABLE', message);
  }
  if (/База знаний не открыта|WorkspaceMissing|knowledgebase\/packages/i.test(message)) {
    return new AgentError('ROOT_NOT_ALLOWED', message);
  }
  return new AgentError('INTERNAL_ERROR', message, {
    name: error instanceof Error ? error.name : typeof error
  });
}

export function isCancellationError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'OperationCanceledException' || name === 'CanceledError' || name === 'AbortError';
}
