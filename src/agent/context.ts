import * as vscode from 'vscode';
import { resolveClaudeExecutable } from './claudeCli';

export interface AgentRunContext {
  workspaceRoot: string;
  claudeExecutable: string;
}

/**
 * Resolves everything a run needs: the workspace root for `cwd` and the CLI.
 * Shows a user-facing message and returns undefined when either is missing.
 */
export function resolveAgentContext(uri: vscode.Uri): AgentRunContext | undefined {
  const workspaceRoot =
    vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ??
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  if (!workspaceRoot) {
    void vscode.window.showWarningMessage('VSC Agent: open a workspace folder first.');
    return undefined;
  }

  try {
    const claudeExecutable = resolveClaudeExecutable();
    if (!claudeExecutable) {
      void vscode.window.showErrorMessage(
        'VSC Agent: Claude Code CLI not found. Install Claude Code, or set "vscAgent.claudeCodeExecutable".',
      );
      return undefined;
    }
    return { workspaceRoot, claudeExecutable };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`VSC Agent: ${message}`);
    return undefined;
  }
}
