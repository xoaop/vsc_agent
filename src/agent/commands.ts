import * as vscode from 'vscode';

export interface SlashCommandInfo {
  name: string;
  description?: string;
  argumentHint?: string;
  aliases?: string[];
  builtin?: boolean;
}

const SEED_COMMANDS: SlashCommandInfo[] = [
  { name: 'compact', description: 'Compact the conversation context', builtin: true },
  { name: 'clear', description: 'Clear the conversation context', builtin: true },
  { name: 'context', description: 'Show context usage', builtin: true },
  { name: 'usage', description: 'Show plan usage', builtin: true },
  { name: 'config', description: 'Open Claude Code configuration', builtin: true },
  { name: 'init', description: 'Initialize CLAUDE.md for this project', builtin: true },
];

/**
 * Collects slash commands from the SDK's init and commands_changed messages.
 * Seeded with common built-ins so the composer can offer completion before the
 * first run.
 */
export class CommandRegistry implements vscode.Disposable {
  private readonly commands = new Map<string, SlashCommandInfo>();
  private readonly changed = new vscode.EventEmitter<SlashCommandInfo[]>();

  readonly onDidChange = this.changed.event;

  constructor() {
    for (const command of SEED_COMMANDS) {
      this.commands.set(command.name, command);
    }
  }

  update(commands: SlashCommandInfo[]): void {
    let didChange = false;

    for (const command of commands) {
      if (!command.name || !/^[A-Za-z0-9_-]+$/.test(command.name)) {
        continue;
      }

      const existing = this.commands.get(command.name);
      const merged: SlashCommandInfo = existing
        ? {
            ...existing,
            ...command,
            description: command.description || existing.description,
            argumentHint: command.argumentHint || existing.argumentHint,
            aliases: command.aliases?.length ? command.aliases : existing.aliases,
          }
        : command;

      if (!existing || JSON.stringify(existing) !== JSON.stringify(merged)) {
        this.commands.set(command.name, merged);
        didChange = true;
      }
    }

    if (didChange) {
      this.changed.fire(this.list());
    }
  }

  list(): SlashCommandInfo[] {
    return [...this.commands.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  dispose(): void {
    this.commands.clear();
    this.changed.dispose();
  }
}
