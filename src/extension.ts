import * as vscode from 'vscode';
import { resolveAgentContext } from './agent/context';
import { CommandRegistry } from './agent/commands';
import { type Conversation, ConversationStore } from './agent/conversations';
import { formatSdkMessage } from './agent/format';
import { buildSelectionPrompt } from './agent/prompt';
import { runAgent } from './agent/session';
import { SessionHistoryService } from './agent/sessionHistory';
import { ChatService } from './chat/chatService';
import { ChatViewProvider } from './ui/chatView';
import { ConversationTreeProvider } from './ui/conversationTree';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('VSC Agent');
  const conversations = new ConversationStore();
  const commands = new CommandRegistry();
  const conversationTree = new ConversationTreeProvider(conversations);
  const conversationView = vscode.window.createTreeView('vscAgent.conversations', {
    treeDataProvider: conversationTree,
  });
  const chat = new ChatService(conversations, commands, output);
  const history = new SessionHistoryService(conversations, output);
  const chatView = new ChatViewProvider(
    conversations,
    chat,
    history,
    commands,
    context.extensionUri,
  );

  context.subscriptions.push(
    output,
    conversations,
    commands,
    conversationTree,
    conversationView,
    chat,
    history,
    chatView,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatView, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('vscAgent.helloWorld', () => {
      void vscode.window.showInformationMessage('Hello World from VSC Agent!');
    }),
    vscode.commands.registerCommand('vscAgent.explainSelection', () =>
      explainSelection(output),
    ),
    vscode.commands.registerCommand('vscAgent.conversations.new', () =>
      newConversationFromView(conversations, chatView),
    ),
    vscode.commands.registerCommand(
      'vscAgent.conversations.open',
      (conversation: Conversation) => openConversation(chatView, conversation),
    ),
    vscode.commands.registerCommand(
      'vscAgent.conversations.fork',
      (conversation: Conversation) => forkFromView(conversations, chatView, conversation),
    ),
    vscode.commands.registerCommand(
      'vscAgent.conversations.delete',
      (conversation: Conversation) => deleteConversation(conversations, conversation),
    ),
  );

  console.log('[vsc-agent] extension activated');

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (workspaceRoot) {
    void history.loadIndex(workspaceRoot);
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (root) {
        void history.loadIndex(root);
      }
    }),
  );
}

export function deactivate(): void {
  // All disposables live in context.subscriptions.
}

function activeEditorWithSelection(): vscode.TextEditor | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage('VSC Agent: open a file first.');
    return undefined;
  }
  if (editor.selection.isEmpty) {
    void vscode.window.showWarningMessage('VSC Agent: select some code first.');
    return undefined;
  }
  return editor;
}

async function explainSelection(output: vscode.OutputChannel): Promise<void> {
  const editor = activeEditorWithSelection();
  if (!editor) {
    return;
  }

  const context = resolveAgentContext(editor.document.uri);
  if (!context) {
    return;
  }

  const prompt = buildSelectionPrompt(editor.document, editor.selection, [
    'Explain the following code. Be concise.',
  ]);

  output.show(true);
  output.appendLine('');
  output.appendLine(`=== explainSelection ${new Date().toISOString()} ===`);
  output.appendLine(`[config] claude=${context.claudeExecutable}`);
  output.appendLine(`[config] cwd=${context.workspaceRoot}`);

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'VSC Agent: analyzing selection',
      cancellable: true,
    },
    async (_progress, token) => {
      try {
        await runAgent({
          prompt,
          cwd: context.workspaceRoot,
          claudeExecutable: context.claudeExecutable,
          token,
          onMessage: (message) => {
            const line = formatSdkMessage(message);
            if (line) {
              output.appendLine(line);
            }
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        output.appendLine(`[error] ${message}`);
        if (token.isCancellationRequested) {
          void vscode.window.showInformationMessage('VSC Agent: cancelled.');
        } else {
          void vscode.window.showErrorMessage(
            `VSC Agent failed: ${message}. Check that the Claude Code CLI is installed and logged in.`,
          );
        }
      }
    },
  );
}

function newConversationFromView(
  conversations: ConversationStore,
  chatView: ChatViewProvider,
): void {
  const conversation = conversations.create('New conversation');
  chatView.select(conversation.id);
  void vscode.commands.executeCommand('vscAgent.chat.focus');
}

function openConversation(chatView: ChatViewProvider, conversation: Conversation): void {
  chatView.select(conversation.id);
  void vscode.commands.executeCommand('vscAgent.chat.focus');
}

function forkFromView(
  conversations: ConversationStore,
  chatView: ChatViewProvider,
  conversation: Conversation,
): void {
  const fork = conversations.fork(conversation);
  chatView.select(fork.id);
  void vscode.commands.executeCommand('vscAgent.chat.focus');
}

async function deleteConversation(
  conversations: ConversationStore,
  conversation: Conversation,
): Promise<void> {
  const confirmed = await vscode.window.showWarningMessage(
    `Delete conversation "${conversation.title}"? This removes it from this window only.`,
    { modal: true },
    'Delete',
  );
  if (confirmed !== 'Delete') {
    return;
  }
  conversations.delete(conversation.id);
}
