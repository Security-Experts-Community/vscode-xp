import * as vscode from 'vscode';

/** Transaction failures retain actionable filesystem paths in either UI language. */
export function contentMutationMessage(ru: string, en: string): string {
  return vscode.env.language.toLowerCase().startsWith('ru') ? ru : en;
}
