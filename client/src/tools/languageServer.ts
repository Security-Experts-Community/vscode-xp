import * as path from 'path';
import * as vscode from 'vscode';
import type { InitializeParams, LanguageClientOptions } from 'vscode-languageclient/node';
import type { Configuration } from '../models/configuration';
import { PathMapper } from './pathMapper';
import { DockerToolRunner } from './toolRunner';

type Server =
  | { kind: 'legacy' }
  | { kind: 'unavailable'; configuredPath?: string }
  | { kind: 'host'; executable: string }
  | { kind: 'docker'; container: string; executable: string; args: string[]; mapper: PathMapper };

export async function resolveLanguageServer(config: Configuration): Promise<Server> {
  const mode = config.getLSPMode();
  if (mode === 'legacy') {
    return { kind: 'legacy' };
  }

  const configuredPath = config
    .getWorkspaceConfiguration()
    .get<string>('lspServerExecutablePath')
    ?.trim();
  if (configuredPath || !config.shouldUseDockerToolRunner()) {
    const executable = config.getResolvedLSPServerExecutablePath();
    if (executable) {
      return { kind: 'host', executable };
    }
    if (configuredPath) {
      return { kind: 'unavailable', configuredPath };
    }
  } else {
    const runner = config.getToolRunner();
    if (runner instanceof DockerToolRunner) {
      const server = await runner.getLanguageServer();
      if (server) {
        return { kind: 'docker', ...server, mapper: runner.getPathMapper() };
      }
    }
  }

  return { kind: mode === 'auto' ? 'legacy' : 'unavailable' };
}

export function dockerUriConverters(mapper: PathMapper): LanguageClientOptions['uriConverters'] {
  return {
    code2Protocol(uri) {
      if (uri.scheme !== 'file') return uri.toString();
      const mapped = mapper.tryHostToContainer(uri.fsPath);
      return mapped ? uri.with({ authority: '', path: mapped }).toString() : uri.toString();
    },
    protocol2Code(value) {
      const uri = vscode.Uri.parse(value);
      if (uri.scheme !== 'file') return uri;
      const mapped = mapper.containerToHost(uri.path);
      if (mapped === uri.path) return uri;
      return vscode.Uri.file(mapped).with({ query: uri.query, fragment: uri.fragment });
    }
  };
}

export function prepareDockerInitializeParams(params: InitializeParams, mapper: PathMapper): void {
  // The host PID does not identify the client inside the container.
  params.processId = null;
  if (params.rootPath) {
    params.rootPath = mapper.tryHostToContainer(params.rootPath) ?? null;
  }
  if (params.capabilities.workspace) {
    params.capabilities.workspace.configuration = false;
  }
}

export function dockerTaxonomyPaths(baseDirectory: string) {
  const taxonomy = path.posix.join(baseDirectory, 'knowledgebase', 'contracts', 'taxonomy');
  return {
    taxonomyPath: path.posix.join(taxonomy, 'taxonomy.json'),
    taxonomyI18nPath: path.posix.join(taxonomy, 'i18n')
  };
}
