import * as vscode from 'vscode';
import type { Conversation } from '../agent/conversations';
import { ConversationStore } from '../agent/conversations';

/**
 * Sidebar list of conversations. Clicking an item attaches it to the current
 * selection; the title bar and item context menus add/fork/delete.
 */
export class ConversationTreeProvider
  implements vscode.TreeDataProvider<Conversation>, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<Conversation | undefined | void>();
  private readonly subscription: vscode.Disposable;

  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly conversations: ConversationStore) {
    this.subscription = conversations.onDidChange(() => this.changed.fire());
  }

  getTreeItem(conversation: Conversation): vscode.TreeItem {
    const item = new vscode.TreeItem(
      conversation.title,
      vscode.TreeItemCollapsibleState.None,
    );
    item.description = conversation.imported
      ? 'history'
      : conversation.sessionId
        ? 'active session'
        : 'no session yet';
    item.tooltip = [
      conversation.title,
      `id: ${conversation.id}`,
      `session: ${conversation.sessionId ?? 'none'}`,
      conversation.imported ? 'source: Claude Code history' : undefined,
      conversation.forkFromSessionId
        ? `fork from: ${conversation.forkFromSessionId}`
        : undefined,
    ]
      .filter((line): line is string => Boolean(line))
      .join('\n');
    item.contextValue = 'vscAgent.conversation';
    item.iconPath = new vscode.ThemeIcon(
      conversation.sessionId ? 'comment-discussion' : 'comment',
    );
    item.command = {
      command: 'vscAgent.conversations.open',
      title: 'Open in Chat',
      arguments: [conversation],
    };
    return item;
  }

  getChildren(): Conversation[] {
    return this.conversations.list();
  }

  dispose(): void {
    this.subscription.dispose();
    this.changed.dispose();
  }
}
