# VSC Agent

A VSCode extension that embeds the Claude Agent SDK in the Extension Host and
presents the Agent as a native sidebar chat.

## Current state

- **Chat** webview in the activity bar: streaming answers, thinking summaries,
  tool cards, permission prompts, fragment quotes and context attachments.
- Messages render limited Markdown (code fences, inline code, bold, links,
  headings, blockquotes).
- Tool calls appear as collapsible cards in stream order. Arguments and results
  are plain selectable text.
- Permission modes: **Ask before edits**, **Accept edits**, **Plan**, **Auto**,
  **Don't ask**, and **Bypass permissions**.
- Edit/Write/Bash create a permission card with **Allow**, **Always allow**
  (when the SDK offers a session rule), and **Deny**.
- Slash commands: typing `/` opens completion; the list comes from the SDK's
  `system:init` and `commands_changed` messages. `/context`, `/compact`, skills
  and other commands run locally and their output is written to the transcript.
- Claude Code session history is imported into the Conversations list and
  resumes the original session when you continue it.
- **VSC Agent: Explain Selection (Minimal Loop)** remains as a raw-event debug
  command that logs to the **VSC Agent** output channel.
- Reuses the user's installed Claude Code CLI (no 400 MB binary in the VSIX).
- Authentication is delegated to the CLI; no API key is stored by the extension.

## Architecture

```
src/
├── extension.ts          # activation, commands, orchestration
├── agent/
│   ├── session.ts        # runAgent(): query() + canUseTool + AbortController
│   ├── conversations.ts  # ConversationStore: sessions, messages, forks
│   ├── sessionHistory.ts # import listSessions / getSessionMessages
│   ├── commands.ts       # slash command registry
│   ├── context.ts        # workspace root + CLI resolution
│   ├── claudeCli.ts      # find the installed `claude` executable
│   ├── prompt.ts         # build prompts around a code range
│   └── format.ts         # SDKMessage -> readable log line
├── chat/
│   └── chatService.ts    # one chat turn: session, streaming, tools, permissions
└── ui/
    ├── chatView.ts          # sidebar webview host + HTML/CSS
    └── conversationTree.ts  # sidebar listing

media/
└── chatClient.js        # webview: markdown, tool cards, permissions, slash menu
```

Design rule: `session.ts` only produces SDK messages. UI layers consume those
messages; they do not live inside the Agent loop.

### Thinking

`runAgent()` enables adaptive thinking with `display: 'summarized'`. The raw
stream delivers `thinking_delta` events, which are accumulated into a separate
**Thinking** message every 80 ms. The API returns a summary of the reasoning, not
the raw chain of thought.

To request Chinese reasoning, the system prompt append includes: "Think and
write your reasoning summary in Chinese." This is an instruction, not a hard
guarantee.

### Chat panel, tools and permissions

The sidebar **Chat** view is a webview so text is selectable. Selecting a
fragment shows a **引用** button; the fragment becomes a chip above the composer
and is sent as `quote` with the next message.

Tool calls become `tool` messages in the order they occur. Read is auto-allowed;
Edit/Write/Bash create a `permission` message. The permission result includes
`updatedInput`, which the SDK requires. Modes:

- **Ask before edits** — every edit/command asks.
- **Accept edits** — Edit/Write are auto-allowed; Bash still asks.
- **Plan mode** — Edit/Write/Bash are denied; Read still works.
- **Auto** — the SDK classifier approves or denies; uncertain calls fall back to
  the permission card.
- **Don't ask** — anything not pre-approved is denied without a prompt.
- **Bypass permissions** — every tool is allowed. Dangerous; intended for
  sandboxes.

The open file and current selection are sent as context attachments. File
attachments include the path; selection attachments include the text and line
range.

### Slash commands

A message that starts with `/name` is sent to the SDK verbatim, so the CLI runs
it as a local command. The webview shows a completion menu while the input is a
single slash token; ArrowUp/Down move, Enter completes, Escape closes.

The command list comes from `CommandRegistry`: common built-ins are seeded, then
`system:init.slash_commands` and `system:commands_changed` add the rest. Command
output is captured from assistant text, `system/local_command_output`, and the
final result.

### Claude Code history

On activation, `SessionHistoryService` calls `listSessions({ dir })` and imports
the workspace's Claude Code sessions into the Conversations list. Selecting an
imported session calls `getSessionMessages()` and loads the transcript lazily.
Imported sessions keep their `sessionId`, so sending a new message resumes the
same Claude Code session.

Only text blocks are imported for now; tool calls and thinking blocks from the
history are omitted. Sessions are read from the CLI's store; the extension does
not copy or modify the JSONL files.

### Conversations

A `Conversation` owns a `sessionId` (plus an optional fork source) and its
message list. The sidebar list shows live and imported sessions; clicking one
opens it in the Chat panel. Fork creates a branch with `resume` + `forkSession`.

Conversations live in memory for now; imported history is reloaded from the CLI
store on the next activation.

## Develop

```bash
npm install
npm run compile      # bundle to dist/extension.js
npm run watch        # rebuild on change
npm run typecheck    # tsc --noEmit
npm run package      # produce a .vsix (~1.6 MB)
```

Press `F5` in VS Code to launch the Extension Development Host. Open a folder and
use the **VSC Agent** activity-bar view:

- **Chat** — ask questions; the open file and selection are attached as chips.
- **Conversations** — open, fork, or delete conversations; imported Claude Code
  sessions appear here.

## Claude Code CLI

The SDK is kept `external` and loaded with a dynamic `import()`, so the extension
bundle stays CommonJS and small. The SDK's platform binary is **not** shipped.
Instead, `runAgent()` passes `pathToClaudeCodeExecutable` pointing at the user's
installed CLI.

Resolution order:

1. Setting `vscAgent.claudeCodeExecutable` (absolute path, `~` allowed).
2. `claude` found on `PATH` (on Windows: `claude.exe`, `claude.cmd`, `claude.bat`).

If neither exists, the command fails with an actionable message. Install Claude
Code or set the path explicitly.

Tested with CLI 2.1.197 against SDK 0.3.334; the SDK did not require an exact
version match.

## Authentication

Authentication is owned by the Claude Code CLI. If you already ran `claude` and
logged in, the extension inherits that login. A process-level
`ANTHROPIC_API_KEY` is also inherited. The extension does not store credentials
itself; if a query fails with an auth error, run `claude` once in a terminal to
log in.

## Packaging note

The VSIX contains `dist/extension.js`, `media/chatClient.js`, and the SDK's
JavaScript package (`node_modules/@anthropic-ai/claude-agent-sdk`). Platform
binary packages (`@anthropic-ai/claude-agent-sdk-*`) are excluded by
`.vscodeignore`. The resulting artifact is about 1.6 MB.
