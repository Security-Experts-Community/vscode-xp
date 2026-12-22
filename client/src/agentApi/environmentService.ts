import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

import * as vscode from 'vscode';

import { Configuration } from '../models/configuration';
import { AgentError, boundedText, OUTPUT_LIMITS } from './contracts';
import { OperationCoordinator } from './operationCoordinator';
import { TargetResolver } from './targetResolver';

export interface EnvironmentInspectResult {
  product: string;
  kbt: {
    version?: string;
    baseDirectory?: string;
    versionsDirectory?: string;
    executionMode: string;
    docker: { containerName: string; composeFile: string; serviceName: string };
  };
  output: { baseDirectoryPath: string };
  lsp: { mode: string; taxonomyPath?: string; schemaPath?: string };
  correlatorTimeoutSeconds: number;
  workspaceTrusted: boolean;
}

/**
 * Read-only environment inspection
 * (xp_environment_inspect).
 *
 * Reports the resolved paths and versions without ever changing them.
 * Mutations (KBT switch, container setup, settings writes) are a
 * separately-permissioned family and are deliberately
 * not exposed as an implicit part of test runs.
 */
export class EnvironmentService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly coordinator: OperationCoordinator
  ) {}

  public inspect(): EnvironmentInspectResult {
    this.coordinator.assertAcceptingRequests();
    let product = 'unknown';
    try {
      const contentType = this.config.getContentType();
      product = contentType === undefined ? 'unknown' : contentType;
    } catch {
      product = 'unknown';
    }
    let kbtVersion: string | undefined;
    let kbtBase: string | undefined;
    try {
      kbtVersion = this.config.resolveKbtVersion();
    } catch {
      kbtVersion = undefined;
    }
    try {
      kbtBase = this.config.getKbtBaseDirectory();
    } catch {
      kbtBase = undefined;
    }
    const workspaceConfiguration = this.config.getWorkspaceConfiguration();
    return {
      product,
      kbt: {
        ...(kbtVersion ? { version: kbtVersion } : {}),
        ...(kbtBase ? { baseDirectory: kbtBase } : {}),
        versionsDirectory: this.config.getKbtVersionsDirectory(),
        executionMode: this.config.shouldUseDockerToolRunner() ? 'docker' : 'local',
        docker: {
          containerName: workspaceConfiguration.get<string>('docker.containerName') ?? '',
          composeFile: workspaceConfiguration.get<string>('docker.composeFile') ?? '',
          serviceName: workspaceConfiguration.get<string>('docker.serviceName') ?? ''
        }
      },
      output: { baseDirectoryPath: safeOutputPath(this.config) },
      lsp: {
        mode: String(this.config.getLSPMode()),
        ...(this.config.getLSPTaxonomyPath() ? { taxonomyPath: this.config.getLSPTaxonomyPath() } : {}),
        ...(this.config.getActiveLspSchemaPath() ? { schemaPath: this.config.getActiveLspSchemaPath() } : {})
      },
      correlatorTimeoutSeconds: this.config.getСorrelatorTimeoutPerSecond(),
      workspaceTrusted: vscode.workspace.isTrusted
    };
  }
}

function safeOutputPath(config: Configuration): string {
  try {
    return config.getBaseOutputDirectoryPath();
  } catch (error) {
    return `unresolved: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Bounded reads of artifacts this API itself handed out
 * (xp_artifacts_read / release).
 *
 * An artifact reference is only ever a path inside the diagnostics output
 * tree (outside the KB) that a previous tool result reported. The registry
 * keeps the allowlist; arbitrary filesystem reads are refused.
 */
export class ArtifactsService {
  private readonly allowed = new Map<string, { absolutePath: string; identity: string }>();

  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly coordinator: OperationCoordinator
  ) {}

  /** Registers an output path reported by a tool result; returns the ref. */
  public register(absolutePath: string): string {
    const output = fs.realpathSync(this.config.getOutputRootDirectoryPath()), real = fs.realpathSync(absolutePath);
    const relative = path.relative(output, real), stat = fs.lstatSync(absolutePath);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep) || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
      throw new AgentError('PATH_ESCAPE', 'Artifact must be a regular file inside configured output.');
    const ref = 'artifact-' + crypto.createHash('sha256').update(real).digest('hex');
    this.allowed.set(ref, { absolutePath: real, identity: `${stat.dev}:${stat.ino}` });
    while (this.allowed.size > 256) this.allowed.delete(this.allowed.keys().next().value);
    return ref;
  }

  /** Only server-produced report/journal fields grant artifact references. */
  public attach(result: Record<string, unknown>): Record<string, unknown> {
    const artifacts = ['reportPath', 'journalPath'].flatMap(key => {
      const file = result[key];
      if (typeof file !== 'string' || !file) return [];
      try {return [{path: file, ref: this.register(file)}];} catch {return [];}
    });
    return artifacts.length ? {...result, artifacts} : result;
  }

  public async read(ref: string, offsetChars = 0): Promise<{ content: ReturnType<typeof boundedText>; offset: number }> {
    this.coordinator.assertAcceptingRequests();
    const entry = this.allowed.get(ref);
    if (!entry) {
      throw new AgentError('INVALID_ARGUMENT', `Unknown artifact reference: ${ref}`);
    }
    const stat = await fs.promises.lstat(entry.absolutePath).catch(() => undefined);
    const real = await fs.promises.realpath(entry.absolutePath).catch(() => undefined);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || real !== entry.absolutePath || `${stat.dev}:${stat.ino}` !== entry.identity)
      throw new AgentError('STALE_RESULT', 'Artifact identity changed after publication.');
    const bytes = await fs.promises.readFile(entry.absolutePath).catch(() => undefined);
    if (bytes === undefined) {
      throw new AgentError('STALE_RESULT', 'The artifact no longer exists.');
    }
    const text = bytes.toString('utf8');
    const window = text.slice(offsetChars, offsetChars + OUTPUT_LIMITS.fileChars);
    return {
      content: { text: window, truncated: offsetChars + window.length < text.length, totalLength: text.length, limit: OUTPUT_LIMITS.fileChars },
      offset: offsetChars
    };
  }

  public release(ref: string): boolean {
    return this.allowed.delete(ref);
  }

  public dispose(): void {
    this.allowed.clear();
  }
}
