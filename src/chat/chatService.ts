import * as vscode from 'vscode';
import { resolveAgentContext } from '../agent/context';
import type { ChatMessage } from '../agent/conversations';
import { ConversationStore } from '../agent/conversations';
import { formatSdkMessage } from '../agent/format';
import type {
  AgentPermissionMode,
  PermissionDecision,
  ToolPermissionRequest,
} from '../agent/session';
import { runAgent } from '../agent/session';
import { CommandRegistry } from '../agent/commands';

export interface ChatAttachment {
  kind: 'file' | 'selection';
  path: string;
  language?: string;
  text?: string;
  startLine?: number;
  endLine?: number;
}

export interface ChatAskOptions {
  mode?: AgentPermissionMode;
  attachments?: ChatAttachment[];
}

interface PendingPermission {
  conversationId: string;
  messageId?: string;
  description: string;
  resolve: (decision: PermissionDecision) => void;
}

function describeTool(name: string, input: Record<string, unknown>): string {
  const filePath = typeof input.file_path === 'string' ? input.file_path : undefined;
  switch (name) {
    case 'Read':
      return `Read ${filePath ?? ''}`.trim();
    case 'Edit':
      return `Edit ${filePath ?? ''}`.trim();
    case 'Write':
      return `Write ${filePath ?? ''}`.trim();
    case 'Bash':
      return `Bash: ${typeof input.command === 'string' ? input.command : ''}`.trim();
    default:
      return `${name} ${JSON.stringify(input).slice(0, 160)}`.trim();
  }
}

function buildPrompt(
  text: string,
  quote: string | undefined,
  attachments: ChatAttachment[],
  hasContext: boolean,
): string {
  const parts: string[] = [];

  if (quote) {
    parts.push(
      `The user selected this fragment from the conversation:\n> ${quote.replace(/\n/g, '\n> ')}`,
    );
  }

  if (attachments.length > 0) {
    parts.push('The user attached these context items:');
    for (const attachment of attachments) {
      if (attachment.kind === 'selection' && attachment.text) {
        const start = attachment.startLine ?? 0;
        const end = attachment.endLine ?? start;
        parts.push(
          `--- ${attachment.path}:${start + 1}-${end + 1} ---\n` +
            '```' + (attachment.language ?? '') + '\n' +
            attachment.text +
            '\n```',
        );
      } else {
        parts.push(`--- file: ${attachment.path} ---`);
      }
    }
  }

  if (hasContext) {
    parts.push(`The user's message: ${text}`);
  } else {
    parts.push(
      'You are a coding assistant embedded in VS Code. Answer concisely in the user language.',
      text,
    );
  }

  return parts.join('\n\n');
}

function attachmentLabels(attachments: ChatAttachment[]): string[] {
  return attachments.map((attachment) => {
    if (attachment.kind === 'selection' && attachment.startLine != null) {
      const end = attachment.endLine ?? attachment.startLine;
      return `[context] ${attachment.path}:${attachment.startLine + 1}-${end + 1}`;
    }
    return `[context] ${attachment.path}`;
  });
}

/**
 * Runs one chat turn for a conversation and streams the result into the
 * conversation's message list. UI layers subscribe to ConversationStore and
 * ChatService events; this class knows nothing about webviews or comments.
 */
export class ChatService implements vscode.Disposable {
  private readonly running = new Map<string, vscode.CancellationTokenSource>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly runningChanged = new vscode.EventEmitter<{
    conversationId: string;
    running: boolean;
  }>();
  private permissionCounter = 0;

  readonly onDidChangeRunning = this.runningChanged.event;

  constructor(
    private readonly conversations: ConversationStore,
    private readonly commands: CommandRegistry,
    private readonly output: vscode.OutputChannel,
  ) {}

  isRunning(conversationId: string): boolean {
    return this.running.has(conversationId);
  }

  cancel(conversationId: string): void {
    this.running.get(conversationId)?.cancel();
    for (const [permissionId, pending] of [...this.pendingPermissions]) {
      if (pending.conversationId === conversationId) {
        this.resolvePermission(permissionId, 'deny');
      }
    }
  }

  resolvePermission(permissionId: string, decision: PermissionDecision): void {
    const pending = this.pendingPermissions.get(permissionId);
    if (!pending) {
      return;
    }
    this.pendingPermissions.delete(permissionId);
    this.output.appendLine(`[permission] ${permissionId} -> ${decision}`);

    if (pending.messageId) {
      const suffix =
        decision === 'deny'
          ? ' — denied'
          : decision === 'allow-session'
            ? ' — allowed for this session'
            : ' — allowed';
      this.conversations.updateMessage(
        pending.conversationId,
        pending.messageId,
        `${pending.description}${suffix}`,
        { permissionStatus: decision === 'deny' ? 'denied' : 'allowed' },
      );
    }
    pending.resolve(decision);
  }

  async ask(
    conversationId: string,
    text: string,
    quote?: string,
    options?: ChatAskOptions,
  ): Promise<void> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || this.running.has(conversationId)) {
      return;
    }

    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      this.conversations.appendMessage(conversationId, 'system', 'Open a workspace folder first.');
      return;
    }

    const context = resolveAgentContext(folder.uri);
    if (!context) {
      this.conversations.appendMessage(
        conversationId,
        'system',
        'Claude Code CLI or workspace is unavailable.',
      );
      return;
    }

    const mode: AgentPermissionMode = options?.mode ?? 'default';
    const attachments = options?.attachments ?? [];
    const isSlashCommand = /^\/[A-Za-z0-9_-]+(?:\s|$)/.test(text);
    const userText = isSlashCommand
      ? text
      : [
          quote ? `> ${quote.replace(/\n/g, '\n> ')}` : '',
          ...attachmentLabels(attachments),
          text,
        ]
          .filter(Boolean)
          .join('\n\n');

    this.conversations.appendMessage(conversationId, 'user', userText);

    const hasContext = Boolean(conversation.sessionId || conversation.forkFromSessionId);
    const prompt = isSlashCommand
      ? text
      : buildPrompt(text, quote, attachments, hasContext);

    const source = new vscode.CancellationTokenSource();
    this.running.set(conversationId, source);
    this.runningChanged.fire({ conversationId, running: true });

    let answer: ChatMessage | undefined;
    let answerText = '';
    let lastAnswerFlush = 0;

    let thinking: ChatMessage | undefined;
    let thinkingText = '';
    let lastThinkingFlush = 0;

    let currentBlock: 'text' | 'thinking' | 'tool_use' | undefined;
    let producedText = false;
    let sawStreamText = false;

    const toolMessages = new Map<string, string>();

    const updateAnswer = () => {
      if (!answerText.trim()) {
        return;
      }
      if (!answer) {
        answer = this.conversations.appendMessage(conversationId, 'assistant', answerText);
      } else {
        this.conversations.updateMessage(conversationId, answer.id, answerText);
      }
    };

    const finishAnswer = () => {
      if (answerText.trim()) {
        updateAnswer();
      }
      answer = undefined;
      answerText = '';
      lastAnswerFlush = 0;
    };

    const updateThinking = () => {
      if (!thinkingText.trim()) {
        return;
      }
      if (!thinking) {
        thinking = this.conversations.appendMessage(conversationId, 'thinking', thinkingText);
      } else {
        this.conversations.updateMessage(conversationId, thinking.id, thinkingText);
      }
    };

    const finishThinking = () => {
      if (thinkingText.trim()) {
        updateThinking();
      }
      thinking = undefined;
      thinkingText = '';
      lastThinkingFlush = 0;
    };

    this.output.appendLine('');
    this.output.appendLine(`=== chat ${new Date().toISOString()} ===`);
    this.output.appendLine(`[config] claude=${context.claudeExecutable}`);
    this.output.appendLine(`[config] cwd=${context.workspaceRoot}`);
    this.output.appendLine(`[config] mode=${mode}`);
    this.output.appendLine(`[conversation] ${conversation.id} "${conversation.title}"`);
    this.output.appendLine(`[question] ${text}`);

    try {
      await vscode.workspace.saveAll(false);
    } catch {
      // Saving is best-effort; the agent can still read what is on disk.
    }

    try {
      await runAgent({
        prompt,
        cwd: context.workspaceRoot,
        claudeExecutable: context.claudeExecutable,
        includePartialMessages: true,
        tools: ['Read', 'Edit', 'Write', 'Bash'],
        permissionMode: mode,
        requestPermission: (request: ToolPermissionRequest) =>
          this.requestPermission(conversationId, request),
        title:
          !isSlashCommand && !conversation.sessionId && !conversation.forkFromSessionId
            ? conversation.title
            : undefined,
        resumeSessionId: conversation.sessionId ?? conversation.forkFromSessionId,
        forkSession: Boolean(!conversation.sessionId && conversation.forkFromSessionId),
        onSessionId: (sessionId) => this.conversations.setSessionId(conversationId, sessionId),
        token: source.token,
        onMessage: (message) => {
          if (message.type === 'system') {
            if (message.subtype === 'init') {
              this.commands.update(message.slash_commands.map((name) => ({ name })));
            } else if (message.subtype === 'commands_changed') {
              this.commands.update(message.commands);
            } else if (message.subtype === 'local_command_output') {
              this.conversations.appendMessage(conversationId, 'assistant', message.content);
              producedText = true;
            } else if (message.subtype === 'compact_boundary') {
              this.conversations.appendMessage(
                conversationId,
                'system',
                '_Conversation compacted._',
              );
            }
          }

          if (message.type === 'stream_event') {
            const event = message.event;

            if (event.type === 'content_block_start') {
              const type = event.content_block.type;
              currentBlock =
                type === 'text' || type === 'thinking' || type === 'tool_use'
                  ? type
                  : undefined;

              if (type === 'text') {
                answer = undefined;
                answerText = '';
              }
              if (type === 'thinking') {
                thinking = undefined;
                thinkingText = '';
              }
              return;
            }

            if (
              event.type === 'content_block_delta' &&
              event.delta.type === 'thinking_delta'
            ) {
              thinkingText += event.delta.thinking;
              const now = Date.now();
              if (!thinking || now - lastThinkingFlush > 80) {
                lastThinkingFlush = now;
                updateThinking();
              }
              return;
            }

            if (
              event.type === 'content_block_delta' &&
              event.delta.type === 'text_delta'
            ) {
              producedText = true;
              sawStreamText = true;
              answerText += event.delta.text;
              const now = Date.now();
              if (!answer || now - lastAnswerFlush > 80) {
                lastAnswerFlush = now;
                updateAnswer();
              }
              return;
            }

            if (event.type === 'content_block_stop') {
              if (currentBlock === 'text') {
                finishAnswer();
              } else if (currentBlock === 'thinking') {
                finishThinking();
              }
              currentBlock = undefined;
              return;
            }
          }

          if (message.type === 'assistant') {
            for (const block of message.message.content) {
              if (block.type === 'text' && !sawStreamText && block.text.trim()) {
                this.conversations.appendMessage(
                  conversationId,
                  'assistant',
                  block.text.trim(),
                );
                producedText = true;
              }
              if (block.type === 'tool_use') {
                const input = (block.input ?? {}) as Record<string, unknown>;
                const description = describeTool(block.name, input);
                const toolMessage = this.conversations.appendMessage(
                  conversationId,
                  'tool',
                  description,
                  {
                    toolUseId: block.id,
                    toolName: block.name,
                    toolInput: description,
                    toolArgs: JSON.stringify(input, null, 2),
                    toolStatus: 'running',
                  },
                );
                if (toolMessage) {
                  toolMessages.set(block.id, toolMessage.id);
                }
              }
            }
          }

          if (message.type === 'user') {
            const content = message.message.content;
            if (Array.isArray(content)) {
              for (const block of content) {
                if (block.type === 'tool_result') {
                  const messageId = toolMessages.get(block.tool_use_id);
                  if (!messageId) {
                    continue;
                  }
                  const result =
                    typeof block.content === 'string'
                      ? block.content
                      : '(structured result)';
                  const existing = this.conversations
                    .messages(conversationId)
                    .find((item) => item.id === messageId);
                  this.conversations.updateMessage(
                    conversationId,
                    messageId,
                    existing?.text ?? block.tool_use_id,
                    {
                      toolStatus: block.is_error ? 'error' : 'done',
                      toolResult: result.slice(0, 4000),
                    },
                  );
                }
              }
            }
          }

          if (
            message.type === 'result' &&
            message.subtype === 'success' &&
            !sawStreamText &&
            !producedText &&
            message.result.trim()
          ) {
            this.conversations.appendMessage(
              conversationId,
              'assistant',
              message.result.trim(),
            );
            producedText = true;
          }

          const line = formatSdkMessage(message);
          if (line) {
            this.output.appendLine(line);
          }
        },
      });

      finishThinking();
      finishAnswer();
      if (!producedText) {
        this.conversations.appendMessage(conversationId, 'assistant', '_No text output._');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[error] ${message}`);
      finishThinking();
      if (answerText.trim()) {
        updateAnswer();
      }

      if (answer) {
        const reason = source.token.isCancellationRequested ? 'Cancelled' : 'Stopped';
        this.conversations.updateMessage(
          conversationId,
          answer.id,
          `${answerText}\n\n_(${reason}: ${message})_`,
        );
        answer = undefined;
        answerText = '';
      } else {
        this.conversations.appendMessage(
          conversationId,
          'assistant',
          `⚠️ ${source.token.isCancellationRequested ? 'Cancelled.' : message}`,
        );
      }
    } finally {
      for (const [permissionId, pending] of [...this.pendingPermissions]) {
        if (pending.conversationId === conversationId) {
          this.resolvePermission(permissionId, 'deny');
        }
      }
      this.running.delete(conversationId);
      this.runningChanged.fire({ conversationId, running: false });
      source.dispose();
    }
  }

  private requestPermission(
    conversationId: string,
    request: ToolPermissionRequest,
  ): Promise<PermissionDecision> {
    this.permissionCounter++;
    const permissionId = `perm-${Date.now().toString(36)}-${this.permissionCounter}`;
    const description =
      request.title || request.description || describeTool(request.toolName, request.input);

    this.output.appendLine(`[permission] ${request.toolName}: ${description}`);

    const message = this.conversations.appendMessage(
      conversationId,
      'permission',
      description,
      {
        permissionId,
        permissionStatus: 'pending',
        permissionCanAlwaysAllow: Boolean(request.suggestions?.length),
        toolName: request.toolName,
        toolInput: description,
      },
    );

    return new Promise<PermissionDecision>((resolve) => {
      this.pendingPermissions.set(permissionId, {
        conversationId,
        messageId: message?.id,
        description,
        resolve,
      });

      request.signal.addEventListener(
        'abort',
        () => this.resolvePermission(permissionId, 'deny'),
        { once: true },
      );
    });
  }

  dispose(): void {
    for (const source of this.running.values()) {
      source.cancel();
      source.dispose();
    }
    this.running.clear();
    for (const [permissionId] of [...this.pendingPermissions]) {
      this.resolvePermission(permissionId, 'deny');
    }
    this.runningChanged.dispose();
  }
}
