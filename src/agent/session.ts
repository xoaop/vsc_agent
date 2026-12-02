import * as vscode from 'vscode';
import type {
  PermissionUpdate,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk' with {
  'resolution-mode': 'import',
};

export type AgentPermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'plan'
  | 'auto'
  | 'dontAsk'
  | 'bypassPermissions';

export type PermissionDecision = 'allow' | 'allow-session' | 'deny';

export interface ToolPermissionRequest {
  toolName: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
  toolUseID: string;
  title?: string;
  displayName?: string;
  description?: string;
  suggestions?: PermissionUpdate[];
}

export interface RunAgentOptions {
  prompt: string;
  cwd: string;
  /** Absolute path to the user's Claude Code CLI. */
  claudeExecutable: string;
  /** Emit token-level `stream_event` messages in addition to block-level ones. */
  includePartialMessages?: boolean;
  /** Tools exposed to the model. Defaults to Read only. */
  tools?: string[];
  /** UI-level permission policy. The SDK mode is mapped separately. */
  permissionMode?: AgentPermissionMode;
  /** Asked before Edit/Write/Bash unless the mode auto-allows them. */
  requestPermission?: (request: ToolPermissionRequest) => Promise<PermissionDecision>;
  /** Model round-trips allowed in this run. */
  maxTurns?: number;
  /** Custom title for a new session; ignored when resuming. */
  title?: string;
  /** Resume an existing Claude Code session instead of starting a new one. */
  resumeSessionId?: string;
  /** Fork the resumed session instead of continuing it. */
  forkSession?: boolean;
  /** Called once when the SDK reports the session id for this run. */
  onSessionId?: (sessionId: string) => void;
  token?: vscode.CancellationToken;
  onMessage: (message: SDKMessage) => void;
}

/**
 * Runs one Agent turn and forwards every SDK message to the caller.
 * This is deliberately thin: normalization and UI mapping belong to adapters.
 */
export async function runAgent(options: RunAgentOptions): Promise<void> {
  const abortController = new AbortController();
  const cancellation = options.token?.onCancellationRequested(() => abortController.abort());

  try {
    // The SDK is ESM-only; a dynamic import keeps the extension bundle CommonJS.
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const requestedMode = options.permissionMode ?? 'default';
    const sdkMode =
      requestedMode === 'auto'
        ? 'auto'
        : requestedMode === 'dontAsk'
          ? 'dontAsk'
          : requestedMode === 'bypassPermissions'
            ? 'bypassPermissions'
            : 'default';

    const stream = query({
      prompt: options.prompt,
      options: {
        cwd: options.cwd,
        pathToClaudeCodeExecutable: options.claudeExecutable,
        abortController,
        includePartialMessages: options.includePartialMessages ?? false,
        permissionMode: sdkMode,
        ...(sdkMode === 'bypassPermissions'
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        tools: options.tools ?? ['Read'],
        canUseTool: async (toolName, input, permissionOptions) => {
          const { signal, toolUseID } = permissionOptions;

          if (requestedMode === 'bypassPermissions') {
            return { behavior: 'allow', updatedInput: input, toolUseID };
          }
          if (toolName === 'Read' || toolName === 'Glob' || toolName === 'Grep') {
            return { behavior: 'allow', updatedInput: input, toolUseID };
          }
          if (requestedMode === 'dontAsk') {
            return {
              behavior: 'deny',
              message: 'This mode does not ask for permission.',
              toolUseID,
            };
          }

          const editTool = toolName === 'Edit' || toolName === 'Write';
          if (requestedMode === 'plan' && (editTool || toolName === 'Bash')) {
            return {
              behavior: 'deny',
              message: 'Plan mode does not allow file changes or commands.',
              toolUseID,
            };
          }
          if (requestedMode === 'acceptEdits' && editTool) {
            return { behavior: 'allow', updatedInput: input, toolUseID };
          }
          if (!options.requestPermission || signal.aborted) {
            return {
              behavior: 'deny',
              message: `Tool "${toolName}" is not available in this mode.`,
              toolUseID,
            };
          }

          const decision = await options.requestPermission({
            toolName,
            input,
            signal,
            toolUseID,
            title: permissionOptions.title,
            displayName: permissionOptions.displayName,
            description: permissionOptions.description,
            suggestions: permissionOptions.suggestions,
          });

          if (decision === 'deny') {
            return {
              behavior: 'deny',
              message: 'The user denied this tool call.',
              toolUseID,
            };
          }

          const allowResult = {
            behavior: 'allow' as const,
            updatedInput: input,
            toolUseID,
          };
          return decision === 'allow-session' &&
            permissionOptions.suggestions &&
            permissionOptions.suggestions.length > 0
            ? { ...allowResult, updatedPermissions: permissionOptions.suggestions }
            : allowResult;
        },
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append:
            'You are embedded in a VS Code extension. Answer concisely in the user language. ' +
            'Think and write your reasoning summary in Chinese. ' +
            'The selected code is included in the prompt; avoid exploring the repository unless the question requires it.',
        },
        thinking: { type: 'adaptive', display: 'summarized' },
        maxTurns: options.maxTurns ?? 12,
        ...(options.title ? { title: options.title } : {}),
        ...(options.resumeSessionId ? { resume: options.resumeSessionId } : {}),
        ...(options.forkSession ? { forkSession: true } : {}),
      },
    });

    let reportedSession = false;
    for await (const message of stream) {
      if (!reportedSession && 'session_id' in message && message.session_id) {
        reportedSession = true;
        options.onSessionId?.(message.session_id);
      }
      options.onMessage(message);
    }
  } finally {
    cancellation?.dispose();
  }
}
