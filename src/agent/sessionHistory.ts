import * as vscode from 'vscode';
import type { SDKSessionInfo, SessionMessage } from '@anthropic-ai/claude-agent-sdk' with {
  'resolution-mode': 'import',
};
import { ConversationStore } from './conversations';

const PROMPT_PREFIXES = [
  'You are a coding assistant embedded in VS Code.',
  'You are embedded in a VS Code extension.',
  'Answer concisely in the user language.',
  'Think and write your reasoning summary in Chinese.',
  'The selected code is included in the prompt; avoid exploring the repository unless the question requires it.',
];

function stripPromptPrefixes(value: string): string {
  let text = value.replace(/\s+/g, ' ').trim();
  let changed = true;

  while (changed) {
    changed = false;
    for (const prefix of PROMPT_PREFIXES) {
      if (text.startsWith(prefix)) {
        text = text.slice(prefix.length).trim();
        changed = true;
      }
    }
  }

  return text;
}

function normalizeTitle(raw: string | undefined): string {
  const text = stripPromptPrefixes(raw ?? '');
  if (!text) {
    return '';
  }
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

function sessionTitle(info: SDKSessionInfo): string {
  return (
    normalizeTitle(info.customTitle) ||
    normalizeTitle(info.summary) ||
    normalizeTitle(info.firstPrompt) ||
    `Session ${info.sessionId.slice(0, 8)}`
  );
}

function extractText(message: unknown): string {
  if (typeof message === 'string') {
    return message;
  }
  if (!message || typeof message !== 'object') {
    return '';
  }

  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') {
      continue;
    }
    const candidate = block as { type?: string; text?: string };
    if (candidate.type === 'text' && typeof candidate.text === 'string') {
      parts.push(candidate.text);
    }
  }
  return parts.join('\n').trim();
}

function messageText(message: SessionMessage): string {
  const text = extractText(message.message);
  if (!text) {
    return '';
  }
  return message.type === 'user' ? stripPromptPrefixes(text) : text.trim();
}

/**
 * Imports the Claude Code CLI's session store into ConversationStore.
 *
 * The index is loaded once per project; messages are read lazily when a
 * session is selected so a large transcript does not block the sidebar.
 */
export class SessionHistoryService implements vscode.Disposable {
  private readonly loadedProjects = new Set<string>();
  private readonly loading = new Set<string>();

  constructor(
    private readonly conversations: ConversationStore,
    private readonly output: vscode.OutputChannel,
  ) {}

  async loadIndex(dir: string): Promise<void> {
    if (!dir || this.loadedProjects.has(dir)) {
      return;
    }
    this.loadedProjects.add(dir);

    try {
      const sdk = await import('@anthropic-ai/claude-agent-sdk');
      const sessions = await sdk.listSessions({ dir, limit: 40 });

      let imported = 0;
      for (const session of sessions) {
        if (session.archived) {
          continue;
        }
        if (this.conversations.findBySessionId(session.sessionId)) {
          continue;
        }
        this.conversations.importSessionInfo(
          session.sessionId,
          sessionTitle(session),
          session.lastModified ?? session.createdAt ?? Date.now(),
        );
        imported++;
      }

      this.output.appendLine(`[history] imported ${imported} session(s) for ${dir}`);
    } catch (error) {
      this.loadedProjects.delete(dir);
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[history] index failed: ${message}`);
    }
  }

  async ensureMessages(conversationId: string): Promise<void> {
    const conversation = this.conversations.get(conversationId);
    if (
      !conversation ||
      !conversation.imported ||
      conversation.historyLoaded ||
      !conversation.sessionId ||
      this.loading.has(conversation.sessionId)
    ) {
      return;
    }

    const dir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!dir) {
      return;
    }

    this.loading.add(conversation.sessionId);
    try {
      const sdk = await import('@anthropic-ai/claude-agent-sdk');
      const messages = await sdk.getSessionMessages(conversation.sessionId, { dir });

      const imported = messages
        .map((message) => ({
          role: message.type === 'assistant' ? ('assistant' as const) : ('user' as const),
          text: messageText(message),
        }))
        .filter((message) => message.text.length > 0);

      this.conversations.setImportedMessages(conversation.sessionId, imported);
      this.output.appendLine(
        `[history] loaded ${imported.length} message(s) for ${conversation.sessionId}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[history] load failed: ${message}`);
      this.conversations.markHistoryLoaded(conversation.sessionId);
    } finally {
      this.loading.delete(conversation.sessionId);
    }
  }

  dispose(): void {
    this.loadedProjects.clear();
    this.loading.clear();
  }
}
