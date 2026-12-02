import * as vscode from 'vscode';

/**
 * Builds a prompt around a code range: instruction first, fenced code last.
 * Keeping the code last usually helps the model focus on it.
 */
export function buildSelectionPrompt(
  document: vscode.TextDocument,
  range: vscode.Range,
  instruction: string[],
): string {
  const code = document.getText(range);
  const relativePath = vscode.workspace.asRelativePath(document.uri);

  return [
    ...instruction,
    `File: ${relativePath} (${document.languageId})`,
    'Do not modify any files.',
    '',
    '```' + document.languageId,
    code,
    '```',
  ].join('\n');
}
