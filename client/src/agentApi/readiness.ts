import * as fs from 'fs';

import { Configuration } from '../models/configuration';
import { WorkspaceIdentity } from './workspaceIdentity';

export type ReadinessState = 'available' | 'unavailable' | 'unknown';

/** One readiness component with an explicit cause; never a single global ready=true. */
export interface ReadinessComponent {
  state: ReadinessState;
  cause?: string;
  detail?: string;
  fingerprint?: string;
}

/** Component-wise readiness: content resolver, SDK, schema, localization runtime, LSP. */
export interface WorkspaceReadiness {
  contentResolver: ReadinessComponent;
  toolchain: ReadinessComponent;
  sdk: ReadinessComponent;
  schema: ReadinessComponent;
  localizationRuntime: ReadinessComponent;
  lsp: ReadinessComponent;
}

/**
 * Cheap, snapshot-only readiness.
 *
 * Status must not run SDK binaries, scan the KB or build graphs: an empty
 * Problems list during indexing is not "checked and clean", and
 * `siemj -v` is never spawned here just to answer a status request.
 */
export class ReadinessTracker {
  constructor(
    private readonly config: Configuration,
    private readonly identity: WorkspaceIdentity,
    private readonly lspState: () => ReadinessState = () => 'unknown'
  ) {}

  public snapshot(): WorkspaceReadiness {
    return {
      contentResolver: this.contentResolver(),
      toolchain: this.toolchain(),
      sdk: this.sdk(),
      schema: this.schema(),
      localizationRuntime: this.localizationRuntime(),
      lsp: { state: this.lspState() }
    };
  }

  private contentResolver(): ReadinessComponent {
    const rootPath = this.identity.currentRootPath();
    if (rootPath === undefined) {
      return { state: 'unavailable', cause: 'no-workspace-folder' };
    }
    let kbOpened: boolean;
    try {
      kbOpened = this.config.isKbOpened();
    } catch {
      return { state: 'unavailable', cause: 'kb-not-opened' };
    }
    if (!kbOpened) {
      return { state: 'unavailable', cause: 'kb-not-opened' };
    }
    return { state: 'available', detail: rootPath };
  }

  private toolchain(): ReadinessComponent {
    try {
      const kbtDirectory = this.config.getKbtBaseDirectory();
      if (this.config.shouldUseDockerToolRunner()) {
        // In Docker mode getKbtBaseDirectory() returns the container path without checks.
        const dockerName = this.config.getWorkspaceConfiguration().get<string>('docker.containerName') ?? '';
        if (!dockerName) {
          return { state: 'unknown', cause: 'docker-container-not-configured', detail: kbtDirectory };
        }
        return { state: 'available', detail: `docker:${dockerName}` };
      }
      return { state: 'available', detail: kbtDirectory };
    } catch (error) {
      return {
        state: 'unavailable',
        cause: 'kbt-not-configured',
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private sdk(): ReadinessComponent {
    if (this.config.shouldUseDockerToolRunner()) {
      // The toolchain lives inside the container; no local binary to stat.
      return { state: 'unknown', cause: 'docker-mode' };
    }
    try {
      const siemjPath = this.config.getSiemjPath();
      return fs.existsSync(siemjPath)
        ? { state: 'available', detail: siemjPath }
        : { state: 'unavailable', cause: 'siemj-not-found', detail: siemjPath };
    } catch (error) {
      return {
        state: 'unavailable',
        cause: 'kbt-not-configured',
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private schema(): ReadinessComponent {
    const schemaPath = this.config.getActiveLspSchemaPath();
    if (schemaPath) {
      return {
        state: 'available',
        detail: schemaPath,
        fingerprint: this.config.getActiveLspSchemaFingerprint()
      };
    }
    return { state: 'unavailable', cause: 'schema-not-published' };
  }

  private localizationRuntime(): ReadinessComponent {
    const toolchain = this.toolchain();
    // Full localization checks run through the SDK; quick checks never do.
    return toolchain.state === 'available'
      ? { state: 'available', detail: 'sdk-required-for-full-check' }
      : { state: toolchain.state, cause: toolchain.cause };
  }
}
