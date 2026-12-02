import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

const CONFIG_SECTION = 'vscAgent';
const CONFIG_KEY = 'claudeCodeExecutable';

/**
 * Resolves the Claude Code CLI to reuse the user's installed copy.
 * Order: explicit setting, then `claude` on PATH.
 * Throws when a configured path is invalid so the user gets a precise error.
 */
export function resolveClaudeExecutable(): string | undefined {
  const configured = vscode.workspace
    .getConfiguration(CONFIG_SECTION)
    .get<string>(CONFIG_KEY)
    ?.trim();

  if (configured) {
    const expanded = expandHome(configured);
    if (!isExecutableFile(expanded)) {
      throw new Error(
        `vscAgent.claudeCodeExecutable points to a missing or non-executable file: ${expanded}`,
      );
    }
    return expanded;
  }

  return findOnPath();
}

function expandHome(value: string): string {
  if (value === '~') {
    return os.homedir();
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) {
      return false;
    }
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findOnPath(): string | undefined {
  const pathValue = process.env.PATH;
  if (!pathValue) {
    return undefined;
  }

  const names =
    process.platform === 'win32'
      ? ['claude.exe', 'claude.cmd', 'claude.bat', 'claude']
      : ['claude'];

  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return undefined;
}
