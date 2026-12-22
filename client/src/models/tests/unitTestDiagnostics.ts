import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { TestHelper } from '../../helpers/testHelper';
import { Log } from '../../extension';

const diagnosticFiles = new WeakMap<vscode.Diagnostic, string>();

/** Retain the compiler's source file without changing the existing Diagnostic[] parser API. */
export function setUnitDiagnosticFile(diagnostic: vscode.Diagnostic, filePath: string): void {
  diagnosticFiles.set(diagnostic, filePath);
}

export function getUnitDiagnosticFile(diagnostic: vscode.Diagnostic): string | undefined {
  return diagnosticFiles.get(diagnostic);
}

/** The compiler counts Unicode code points. VS Code expects UTF-16 and
 * the end of the range is exclusive. Never change the parser's coordinates. */
function displayCompilerRange(diagnostic: vscode.Diagnostic, lines: string[]): vscode.Diagnostic {
  const file = getUnitDiagnosticFile(diagnostic);
  if (!file) return diagnostic;
  const { start, end } = diagnostic.range;
  const source = lines[end.line];
  if (source === undefined || start.line !== end.line) return diagnostic;
  // NF parses a zero-width point. The correlation parser includes that point
  // in an interval from the beginning of the line.
  const limit = end.character + (start.isEqual(end) ? 1 : 0);
  let units = 0, points = 0;
  for (const character of source) {
    if (points++ === limit) break;
    units += character.length;
  }
  const shown = Object.assign(new vscode.Diagnostic(diagnostic.range, diagnostic.message, diagnostic.severity), diagnostic);
  shown.range = new vscode.Range(start.line, 0, end.line, units);
  setUnitDiagnosticFile(shown, file);
  return shown;
}

interface PublishedFile {
  uri: vscode.Uri;
  diagnostics: vscode.Diagnostic[];
}

interface CollectionState {
  generation: number;
  owners: Map<string, { generation: number; files: Map<string, PublishedFile> }>;
}

const collectionStates = new WeakMap<vscode.DiagnosticCollection, CollectionState>();

/** Replace only this rule run's diagnostics, including errors in dependent macros/filters. */
export async function publishUnitTestDiagnostics(
  collection: vscode.DiagnosticCollection,
  ownerFilePath: string,
  diagnostics: vscode.Diagnostic[]
): Promise<void> {
  let state = collectionStates.get(collection);
  if (!state) {
    state = { generation: 0, owners: new Map() };
    collectionStates.set(collection, state);
  }
  const owner = vscode.Uri.file(ownerFilePath).toString();
  const previous = state.owners.get(owner)?.files ?? new Map<string, PublishedFile>();
  const generation = ++state.generation;
  state.owners.set(owner, { generation, files: previous });
  const files = new Map<string, PublishedFile>();

  for (const diagnostic of diagnostics) {
    const reportedPath = getUnitDiagnosticFile(diagnostic);
    const filePath = reportedPath
      ? path.resolve(path.dirname(ownerFilePath), reportedPath)
      : ownerFilePath;
    const uri = vscode.Uri.file(filePath);
    let file = files.get(uri.toString());
    if (!file) {
      file = { uri, diagnostics: [] };
      files.set(uri.toString(), file);
    }
    file.diagnostics.push(diagnostic);
  }

  for (const file of files.values()) {
    try {
      const content = (await fs.promises.readFile(file.uri.fsPath, 'utf-8')).replace(/^\uFEFF/, '');
      const lines = content.split(/\r?\n/);
      file.diagnostics = file.diagnostics.map(diagnostic => displayCompilerRange(diagnostic, lines));
      TestHelper.correctWhitespaceCharacterFromErrorLines(content, file.diagnostics);
    } catch (error) {
      // Keep the compiler's diagnostic even if its source is no longer readable.
      Log?.warn(`Could not read diagnostic source '${file.uri.fsPath}': ${error.message}`);
    }
  }

  if (state.owners.get(owner)?.generation !== generation) return;
  const affected = new Map([...previous, ...files]);
  for (const [key, file] of affected) {
    const old = new Set(previous.get(key)?.diagnostics ?? []);
    const unrelated = (collection.get(file.uri) ?? []).filter((diagnostic) => !old.has(diagnostic));
    collection.set(file.uri, [...unrelated, ...(files.get(key)?.diagnostics ?? [])]);
  }
  if (files.size > 0) {
    state.owners.set(owner, { generation, files });
  } else {
    state.owners.delete(owner);
  }
}

/**
 * Replace only what this owner (e.g. one SDK command over one content root) published before.
 * A fixed file disappears from the next result, so a plain set() of that result would never clear it.
 */
export function publishOwnedDiagnostics(
  collection: vscode.DiagnosticCollection,
  ownerKey: string,
  published: readonly { uri: vscode.Uri; diagnostics: vscode.Diagnostic[] }[]
): void {
  let state = collectionStates.get(collection);
  if (!state) {
    state = { generation: 0, owners: new Map() };
    collectionStates.set(collection, state);
  }
  const owner = 'owner:' + ownerKey;
  const previous = state.owners.get(owner)?.files ?? new Map<string, PublishedFile>();
  const files = new Map<string, PublishedFile>();
  for (const file of published) {
    const key = file.uri.toString();
    const entry = files.get(key) ?? { uri: file.uri, diagnostics: [] };
    entry.diagnostics.push(...file.diagnostics);
    files.set(key, entry);
  }
  for (const [key, file] of new Map([...previous, ...files])) {
    const old = new Set(previous.get(key)?.diagnostics ?? []);
    const unrelated = (collection.get(file.uri) ?? []).filter((diagnostic) => !old.has(diagnostic));
    collection.set(file.uri, [...unrelated, ...(files.get(key)?.diagnostics ?? [])]);
  }
  if (files.size > 0) state.owners.set(owner, { generation: ++state.generation, files });
  else state.owners.delete(owner);
}
