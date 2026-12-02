import * as vscode from 'vscode';

export type ChatRole =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'system'
  | 'tool'
  | 'permission';

export interface ChatMessage {
  id: string;
  role: ChatRole;
  text: string;
  createdAt: number;
  toolUseId?: string;
  toolName?: string;
  toolStatus?: 'running' | 'done' | 'error' | 'denied';
  toolInput?: string;
  toolArgs?: string;
  toolResult?: string;
  permissionId?: string;
  permissionStatus?: 'pending' | 'allowed' | 'denied';
  permissionCanAlwaysAllow?: boolean;
}

export interface Conversation {
  id: string;
  title: string;
  /** Claude Code session id, once the first turn has run. */
  sessionId?: string;
  /** On the first run, resume this session with `forkSession: true`. */
  forkFromSessionId?: string;
  createdAt: number;
  messages: ChatMessage[];
  /** Imported from the CLI's session store rather than started in this window. */
  imported?: boolean;
  /** Whether imported history has been loaded into `messages`. */
  historyLoaded?: boolean;
}

export function titleFromQuestion(question: string): string {
  const oneLine = question.replace(/\s+/g, ' ').trim();
  if (!oneLine) {
    return 'Conversation';
  }
  return oneLine.length > 48 ? `${oneLine.slice(0, 48)}…` : oneLine;
}

/**
 * Conversations are independent of comment threads.
 * A thread holds a binding to the conversation it currently talks to; the
 * binding can be changed, replaced, or forked without losing the conversation.
 */
export class ConversationStore implements vscode.Disposable {
  private readonly conversations = new Map<string, Conversation>();
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly messageChanged = new vscode.EventEmitter<{
    conversationId: string;
    message: ChatMessage;
  }>();
  private counter = 0;
  private messageCounter = 0;

  readonly onDidChange = this.changed.event;
  readonly onDidChangeMessages = this.messageChanged.event;

  create(title: string): Conversation {
    this.counter++;
    const conversation: Conversation = {
      id: `conv-${Date.now().toString(36)}-${this.counter}`,
      title: title.trim() || `Conversation ${this.counter}`,
      createdAt: Date.now(),
      messages: [],
    };
    this.conversations.set(conversation.id, conversation);
    this.changed.fire();
    return conversation;
  }

  get(id: string): Conversation | undefined {
    return this.conversations.get(id);
  }

  findBySessionId(sessionId: string): Conversation | undefined {
    for (const conversation of this.conversations.values()) {
      if (conversation.sessionId === sessionId) {
        return conversation;
      }
    }
    return undefined;
  }

  importSessionInfo(sessionId: string, title: string, updatedAt: number): Conversation {
    const existing = this.findBySessionId(sessionId);
    if (existing) {
      return existing;
    }

    const conversation: Conversation = {
      id: `conv-session-${sessionId}`,
      title: title || `Session ${sessionId.slice(0, 8)}`,
      sessionId,
      createdAt: updatedAt,
      messages: [],
      imported: true,
      historyLoaded: false,
    };
    this.conversations.set(conversation.id, conversation);
    this.changed.fire();
    return conversation;
  }

  setImportedMessages(
    sessionId: string,
    messages: { role: 'user' | 'assistant'; text: string }[],
  ): void {
    const conversation = this.findBySessionId(sessionId);
    if (!conversation || conversation.historyLoaded) {
      return;
    }

    const imported: ChatMessage[] = messages.map((message, index) => ({
      id: `msg-session-${sessionId}-${index}`,
      role: message.role,
      text: message.text,
      createdAt: conversation.createdAt + index,
    }));

    conversation.messages = [...imported, ...conversation.messages];
    conversation.historyLoaded = true;
    this.changed.fire();
  }

  markHistoryLoaded(sessionId: string): void {
    const conversation = this.findBySessionId(sessionId);
    if (!conversation) {
      return;
    }
    conversation.historyLoaded = true;
    this.changed.fire();
  }

  list(): Conversation[] {
    return [...this.conversations.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  setSessionId(conversationId: string, sessionId: string): void {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) {
      return;
    }
    conversation.sessionId = sessionId;
    conversation.forkFromSessionId = undefined;
    this.changed.fire();
  }

  appendMessage(
    conversationId: string,
    role: ChatRole,
    text: string,
    extras?: Partial<ChatMessage>,
  ): ChatMessage | undefined {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) {
      return undefined;
    }
    this.messageCounter++;
    const message: ChatMessage = {
      ...extras,
      id: `msg-${Date.now().toString(36)}-${this.messageCounter}`,
      role,
      text,
      createdAt: Date.now(),
    };
    conversation.messages.push(message);
    this.messageChanged.fire({ conversationId, message });
    return message;
  }

  updateMessage(
    conversationId: string,
    messageId: string,
    text: string,
    extras?: Partial<ChatMessage>,
  ): void {
    const conversation = this.conversations.get(conversationId);
    const message = conversation?.messages.find((item) => item.id === messageId);
    if (!conversation || !message) {
      return;
    }
    message.text = text;
    if (extras) {
      Object.assign(message, extras);
    }
    this.messageChanged.fire({ conversationId, message });
  }

  messages(conversationId: string): ChatMessage[] {
    return this.conversations.get(conversationId)?.messages ?? [];
  }

  fork(source: Conversation): Conversation {
    const fork = this.create(`${source.title} (fork)`);
    fork.forkFromSessionId = source.sessionId ?? source.forkFromSessionId;
    this.changed.fire();
    return fork;
  }

  delete(conversationId: string): void {
    this.conversations.delete(conversationId);
    this.changed.fire();
  }

  dispose(): void {
    this.conversations.clear();
    this.changed.dispose();
    this.messageChanged.dispose();
  }
}
