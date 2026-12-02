import * as fs from 'node:fs';
import * as vscode from 'vscode';
import type { ChatMessage } from '../agent/conversations';
import { ConversationStore } from '../agent/conversations';
import type { AgentPermissionMode } from '../agent/session';
import type { CommandRegistry } from '../agent/commands';
import type { SessionHistoryService } from '../agent/sessionHistory';
import type { ChatAttachment } from '../chat/chatService';
import { ChatService } from '../chat/chatService';

interface ChatState {
  conversations: { id: string; title: string; sessionId?: string }[];
  activeId: string;
  messages: ChatMessage[];
  running: boolean;
}

function isAttachment(value: unknown): value is ChatAttachment {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<ChatAttachment>;
  return (
    (candidate.kind === 'file' || candidate.kind === 'selection') &&
    typeof candidate.path === 'string'
  );
}

function isMode(value: unknown): value is AgentPermissionMode {
  return (
    value === 'default' ||
    value === 'acceptEdits' ||
    value === 'plan' ||
    value === 'auto' ||
    value === 'dontAsk' ||
    value === 'bypassPermissions'
  );
}

/**
 * Sidebar chat panel. The client script lives in media/chatClient.js so the
 * webview can own rich rendering, text selection, tool cards and permission
 * prompts without template-literal escaping.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = 'vscAgent.chat';

  private view: vscode.WebviewView | undefined;
  private activeId: string | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly conversations: ConversationStore,
    private readonly chat: ChatService,
    private readonly history: SessionHistoryService,
    private readonly commands: CommandRegistry,
    private readonly extensionUri: vscode.Uri,
  ) {
    this.disposables.push(
      conversations.onDidChange(() => {
        this.refresh();
        this.loadActiveHistory();
      }),
      conversations.onDidChangeMessages(({ conversationId, message }) => {
        if (conversationId === this.activeId) {
          this.post({ type: 'message', message });
        }
      }),
      chat.onDidChangeRunning(({ conversationId, running }) => {
        if (conversationId === this.activeId) {
          this.post({ type: 'running', running });
        }
      }),
      commands.onDidChange((list) => {
        this.post({ type: 'commands', commands: list });
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.postContext()),
      vscode.window.onDidChangeTextEditorSelection(() => this.postContext()),
    );
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = getHtml(view.webview, this.readClientScript());
    this.disposables.push(
      view.webview.onDidReceiveMessage((message: unknown) => this.handleMessage(message)),
    );
    this.ensureActive();
    this.refresh();
    this.postContext();
    this.postCommands();
    this.loadActiveHistory();
  }

  private postCommands(): void {
    this.post({ type: 'commands', commands: this.commands.list() });
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  /** Selects a conversation and focuses it in the webview. */
  select(conversationId: string): void {
    if (!this.conversations.get(conversationId)) {
      return;
    }
    this.activeId = conversationId;
    this.refresh();
    this.loadActiveHistory();
  }

  private ensureActive(): void {
    if (this.activeId && this.conversations.get(this.activeId)) {
      return;
    }
    this.activeId = this.conversations.list()[0]?.id;
  }

  private refresh(): void {
    this.ensureActive();
    this.post({ type: 'state', state: this.state() });
  }

  private state(): ChatState {
    const conversation = this.activeId ? this.conversations.get(this.activeId) : undefined;
    return {
      conversations: this.conversations.list().map((item) => ({
        id: item.id,
        title: item.title,
        sessionId: item.sessionId,
      })),
      activeId: this.activeId ?? '',
      messages: conversation ? [...conversation.messages] : [],
      running: this.activeId ? this.chat.isRunning(this.activeId) : false,
    };
  }

  private post(message: unknown): void {
    try {
      void this.view?.webview.postMessage(message);
    } catch {
      // The view may have been disposed between an event and this post.
    }
  }

  private postContext(): void {
    this.post({ type: 'context', items: this.contextItems() });
  }

  private loadActiveHistory(): void {
    if (this.activeId) {
      void this.history.ensureMessages(this.activeId);
    }
  }

  private contextItems(): ChatAttachment[] {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return [];
    }

    const document = editor.document;
    const relativePath = vscode.workspace.asRelativePath(document.uri);
    const items: ChatAttachment[] = [];

    if (!editor.selection.isEmpty) {
      items.push({
        kind: 'selection',
        path: relativePath,
        language: document.languageId,
        text: document.getText(editor.selection),
        startLine: editor.selection.start.line,
        endLine: editor.selection.end.line,
      });
    }

    items.push({
      kind: 'file',
      path: relativePath,
      language: document.languageId,
    });

    return items;
  }

  private readClientScript(): string {
    try {
      return fs.readFileSync(
        vscode.Uri.joinPath(this.extensionUri, 'media', 'chatClient.js').fsPath,
        'utf8',
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `console.error(${JSON.stringify(`Failed to load chat client: ${message}`)});`;
    }
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (typeof raw !== 'object' || raw === null) {
      return;
    }
    const message = raw as Record<string, unknown>;

    switch (message.type) {
      case 'ready':
        this.ensureActive();
        this.refresh();
        this.postContext();
        this.postCommands();
        this.loadActiveHistory();
        break;

      case 'select':
        if (typeof message.id === 'string' && this.conversations.get(message.id)) {
          this.activeId = message.id;
          this.refresh();
          this.loadActiveHistory();
        }
        break;

      case 'new': {
        const conversation = this.conversations.create('New conversation');
        this.activeId = conversation.id;
        this.refresh();
        break;
      }

      case 'ask': {
        const text = typeof message.text === 'string' ? message.text.trim() : '';
        if (!text) {
          return;
        }
        let conversationId = this.activeId;
        if (!conversationId || !this.conversations.get(conversationId)) {
          conversationId = this.conversations.create('New conversation').id;
          this.activeId = conversationId;
          this.refresh();
        }
        const quote = typeof message.quote === 'string' ? message.quote : undefined;
        const mode = isMode(message.mode) ? message.mode : 'default';
        const attachments = Array.isArray(message.attachments)
          ? (message.attachments as unknown[]).filter(isAttachment)
          : undefined;
        await this.history.ensureMessages(conversationId);
        await this.chat.ask(conversationId, text, quote, { mode, attachments });
        break;
      }

      case 'permission':
        if (typeof message.id === 'string') {
          const decision =
            message.decision === 'allow-session' || message.decision === 'deny'
              ? message.decision
              : message.allow
                ? 'allow'
                : 'deny';
          this.chat.resolvePermission(message.id, decision);
        }
        break;

      case 'cancel':
        if (this.activeId) {
          this.chat.cancel(this.activeId);
        }
        break;

      default:
        break;
    }
  }
}

function getNonce(): string {
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

function getHtml(webview: vscode.Webview, script: string): string {
  const nonce = getNonce();

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  :root {
    color-scheme: light dark;
    --claude: #d97757;
    --claude-deep: #c6613f;
    --claude-tint: rgba(217, 119, 87, 0.10);
    --claude-tint-strong: rgba(217, 119, 87, 0.16);
    --claude-border: rgba(217, 119, 87, 0.38);
    --radius-sm: 6px;
    --radius-md: 10px;
    --radius-lg: 14px;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    display: flex;
    flex-direction: column;
    font-family: var(--vscode-font-family);
    font-size: 13px;
    line-height: 1.55;
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
  }
  button, select, textarea { font-family: inherit; }
  .topbar {
    padding: 10px 12px 8px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .brand-row { display: flex; align-items: center; gap: 8px; }
  .brand-mark {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: linear-gradient(135deg, var(--claude), var(--claude-deep));
    box-shadow: 0 0 0 3px var(--claude-tint);
  }
  .brand-name { font-size: 13px; font-weight: 600; letter-spacing: 0.2px; }
  .topbar-actions { margin-left: auto; display: flex; align-items: center; gap: 4px; }
  .icon-button {
    min-width: 26px;
    height: 26px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0 7px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
    cursor: pointer;
  }
  .icon-button:hover { background: var(--vscode-toolbar-hoverBackground); color: var(--vscode-foreground); }
  .icon-button[aria-pressed="true"] { background: var(--claude-tint-strong); color: var(--claude); }
  .icon-button.stop { color: var(--vscode-errorForeground); }
  .conversation-select {
    width: 100%;
    padding: 5px 8px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: var(--radius-sm);
    background: var(--vscode-dropdown-background, var(--vscode-input-background));
    color: var(--vscode-dropdown-foreground, var(--vscode-foreground));
    font-size: 12px;
  }
  .messages {
    flex: 1;
    overflow-y: auto;
    padding: 14px 12px 8px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    scrollbar-width: thin;
  }
  .message { display: flex; flex-direction: column; min-width: 0; }
  .message .meta {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 4px;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    user-select: none;
  }
  .message .meta .role { font-weight: 600; letter-spacing: 0.2px; }
  .message .meta .time { opacity: 0.75; }
  .message.assistant .meta .role { color: var(--claude); }
  .message.user {
    align-self: flex-end;
    max-width: 92%;
    padding: 8px 12px;
    border-radius: 14px 14px 4px 14px;
    background: var(--claude-tint);
    border: 1px solid rgba(217, 119, 87, 0.18);
  }
  .message.user .meta { justify-content: flex-end; }
  .message.user .meta .role { color: var(--claude-deep); }
  .message.assistant { padding: 0 2px; }
  .message .body { user-select: text; overflow-wrap: anywhere; }
  .message.thinking {
    padding: 6px 10px;
    border-left: 2px solid var(--claude-border);
    background: rgba(127, 127, 127, 0.05);
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
  }
  .message.thinking .body { white-space: pre-wrap; font-style: italic; }
  .message.system { color: var(--vscode-descriptionForeground); font-size: 12px; text-align: center; font-style: italic; }
  .message.system .body { white-space: pre-wrap; }
  .body code {
    background: var(--vscode-textCodeBlock-background, rgba(127, 127, 127, 0.16));
    padding: 1px 4px;
    border-radius: 4px;
    font-family: var(--vscode-editor-font-family);
    font-size: 12px;
  }
  .body pre.code {
    background: var(--vscode-textCodeBlock-background, rgba(127, 127, 127, 0.12));
    border: 1px solid var(--vscode-panel-border);
    border-radius: var(--radius-sm);
    padding: 10px 12px;
    margin: 8px 0;
    overflow-x: auto;
    font-size: 12px;
  }
  .body pre.code code { background: transparent; padding: 0; border-radius: 0; }
  .body blockquote {
    margin: 8px 0;
    padding: 4px 10px;
    border-left: 3px solid var(--claude);
    background: var(--claude-tint);
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    color: var(--vscode-descriptionForeground);
  }
  .body h1, .body h2, .body h3 { margin: 10px 0 4px; font-size: 1.05em; line-height: 1.35; }
  .body a { color: var(--claude); text-decoration: none; }
  .body a:hover { text-decoration: underline; }
  .tool-card {
    border: 1px solid var(--vscode-panel-border);
    border-radius: var(--radius-sm);
    background: var(--vscode-editor-background);
    padding: 6px 10px;
    font-size: 12px;
  }
  .tool-card summary {
    display: flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
    user-select: text;
    color: var(--vscode-descriptionForeground);
    list-style: none;
  }
  .tool-card summary::-webkit-details-marker { display: none; }
  .tool-card summary::before {
    content: '▸';
    display: inline-block;
    width: 10px;
    transition: transform 0.12s ease;
  }
  .tool-card[open] summary::before { transform: rotate(90deg); }
  .tool-card.done summary { color: var(--vscode-foreground); }
  .tool-card.error summary { color: var(--vscode-errorForeground); }
  .tool-card pre {
    max-height: 220px;
    overflow: auto;
    white-space: pre-wrap;
    margin: 6px 0 0;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    user-select: text;
  }
  .tool-section { margin-top: 8px; user-select: text; }
  .tool-section-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 4px;
    font-size: 10px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--vscode-descriptionForeground);
    user-select: none;
  }
  .permission-card {
    border: 1px solid var(--claude-border);
    border-radius: var(--radius-md);
    background: var(--claude-tint);
    padding: 10px 12px;
  }
  .permission-text { font-weight: 500; margin-bottom: 8px; }
  .permission-actions { display: flex; gap: 8px; }
  .permission-actions button {
    border-radius: var(--radius-sm);
    padding: 4px 14px;
    font-size: 12px;
    font-weight: 500;
    border: 1px solid transparent;
    cursor: pointer;
  }
  .permission-actions .allow { background: var(--claude); color: #fff; }
  .permission-actions .allow:hover { background: var(--claude-deep); }
  .permission-actions .always { background: transparent; border-color: var(--claude-border); color: var(--claude); }
  .permission-actions .always:hover { background: var(--claude-tint); }
  .permission-actions .deny { background: transparent; border-color: var(--vscode-panel-border); color: var(--vscode-foreground); }
  .permission-actions .deny:hover { background: var(--vscode-toolbar-hoverBackground); }
  .permission-status { font-size: 12px; font-weight: 500; }
  .permission-status.allowed { color: var(--vscode-testing-iconPassed, #3fb950); }
  .permission-status.denied { color: var(--vscode-errorForeground); }
  .empty {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 24px 8px;
    color: var(--vscode-descriptionForeground);
  }
  .empty-mark { font-size: 26px; color: var(--claude); margin-bottom: 10px; }
  .empty h2 { margin: 0 0 6px; font-size: 16px; font-weight: 600; color: var(--vscode-foreground); }
  .empty p { margin: 0 0 18px; font-size: 12px; }
  .empty-suggestions { display: flex; flex-direction: column; gap: 6px; width: 100%; max-width: 260px; }
  .empty-suggestions button {
    text-align: left;
    padding: 8px 10px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: var(--radius-sm);
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
    font-size: 12px;
    cursor: pointer;
  }
  .empty-suggestions button:hover { border-color: var(--claude); background: var(--claude-tint); }
  .slash-menu {
    max-height: 220px;
    overflow-y: auto;
    margin-bottom: 6px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: var(--radius-sm);
    background: var(--vscode-editorWidget-background, var(--vscode-input-background));
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.25);
  }
  .slash-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 6px 10px;
    cursor: pointer;
  }
  .slash-row.selected,
  .slash-row:hover {
    background: var(--vscode-list-activeSelectionBackground);
    color: var(--vscode-list-activeSelectionForeground);
  }
  .slash-name {
    font-family: var(--vscode-editor-font-family);
    font-size: 12px;
    white-space: nowrap;
  }
  .slash-desc {
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .slash-row.selected .slash-desc { color: inherit; opacity: 0.8; }
  .composer-area { padding: 8px 12px 12px; border-top: 1px solid var(--vscode-panel-border); }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    max-width: 100%;
    padding: 1px 2px 1px 8px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 999px;
    background: var(--vscode-editor-background);
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
  }
  .chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chip button { background: transparent; border: none; color: inherit; padding: 0 4px; cursor: pointer; }
  .chip.disabled { opacity: 0.4; text-decoration: line-through; }
  .quote {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 6px;
    padding: 5px 8px;
    border-left: 3px solid var(--claude);
    background: var(--claude-tint);
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
  }
  .quote #quote-text { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .quote button { background: transparent; border: none; color: inherit; padding: 0 4px; cursor: pointer; }
  .composer {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 10px;
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: var(--radius-lg);
    background: var(--vscode-input-background);
    transition: border-color 0.12s ease, box-shadow 0.12s ease;
  }
  .composer:focus-within { border-color: var(--claude); box-shadow: 0 0 0 1px var(--claude-border); }
  textarea {
    width: 100%;
    min-height: 22px;
    max-height: 160px;
    resize: none;
    border: none;
    outline: none;
    background: transparent;
    color: var(--vscode-input-foreground);
    font-size: 13px;
    line-height: 1.5;
    padding: 0;
  }
  textarea::placeholder { color: var(--vscode-input-placeholderForeground); }
  .composer-bar { display: flex; align-items: center; gap: 8px; }
  .mode-select { border: none; background: transparent; color: var(--vscode-descriptionForeground); font-size: 11px; padding: 0; cursor: pointer; }
  .mode-select:hover { color: var(--vscode-foreground); }
  .shortcut { margin-left: auto; font-size: 10px; color: var(--vscode-descriptionForeground); opacity: 0.8; white-space: nowrap; }
  .send-button {
    width: 28px;
    height: 28px;
    flex: 0 0 auto;
    border: none;
    border-radius: 50%;
    background: var(--claude);
    color: #fff;
    font-size: 16px;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background 0.12s ease, opacity 0.12s ease;
  }
  .send-button:hover { background: var(--claude-deep); }
  .send-button:disabled { opacity: 0.4; cursor: default; }
  #quote-action {
    position: fixed;
    z-index: 50;
    border: none;
    border-radius: var(--radius-sm);
    padding: 4px 10px;
    font-size: 12px;
    background: var(--claude);
    color: #fff;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
    cursor: pointer;
  }
  #quote-action:hover { background: var(--claude-deep); }
  .hidden { display: none !important; }
  body.focus .message.thinking,
  body.focus .message.tool { display: none; }
  @media (max-width: 260px) {
    .shortcut { display: none; }
    .message.user { max-width: 100%; }
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="brand-row">
    <span class="brand-mark"></span>
    <span class="brand-name">VSC Agent</span>
    <div class="topbar-actions">
      <button id="new" class="icon-button" title="新建对话">＋</button>
      <button id="focus" class="icon-button" aria-pressed="false" title="隐藏思考和工具活动">聚焦</button>
      <button id="stop" class="icon-button stop hidden" title="停止">■</button>
    </div>
  </div>
  <select id="conversations" class="conversation-select" title="对话"></select>
</header>
<main id="messages" class="messages">
  <div id="empty" class="empty">
    <div class="empty-mark">✳</div>
    <h2>有什么可以帮你？</h2>
    <p>选中代码，或直接问这个项目。</p>
    <div class="empty-suggestions">
      <button data-prompt="解释这段代码的作用">解释这段代码</button>
      <button data-prompt="找出这段代码的问题">找出潜在问题</button>
      <button data-prompt="为这段代码写测试">写一个测试</button>
    </div>
  </div>
</main>
<footer class="composer-area">
  <div id="slash-menu" class="slash-menu hidden"></div>
  <div id="context-chips" class="chips hidden"></div>
  <div id="quote-chip" class="quote hidden">
    <span id="quote-text"></span>
    <button id="quote-clear" title="清除引用">×</button>
  </div>
  <div class="composer">
    <textarea id="input" rows="1" placeholder="询问代码… 输入 / 查看命令"></textarea>
    <div class="composer-bar">
      <select id="mode" class="mode-select" title="权限模式">
        <option value="default">编辑前询问</option>
        <option value="acceptEdits">自动接受编辑</option>
        <option value="plan">计划模式</option>
        <option value="auto">自动判断（分类器）</option>
        <option value="dontAsk">不询问（未批准即拒绝）</option>
        <option value="bypassPermissions">跳过权限（危险）</option>
      </select>
      <span class="shortcut">Enter 发送 · Shift+Enter 换行</span>
      <button id="send" class="send-button" title="发送">↑</button>
    </div>
  </div>
</footer>
<button id="quote-action" class="hidden">引用</button>
<script nonce="${nonce}">${script}</script>
</body>
</html>`;
}
