import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk' with {
  'resolution-mode': 'import',
};

function preview(value: string, maxLength = 300): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength)}…` : oneLine;
}

/**
 * Turns an SDK message into a readable log line for the output channel.
 * Returns undefined for messages that would only add noise at this stage.
 */
export function formatSdkMessage(message: SDKMessage): string | undefined {
  switch (message.type) {
    case 'system':
      if (message.subtype === 'init') {
        return `[system:init] model=${message.model} session=${message.session_id} tools=${message.tools.join(', ')}`;
      }
      return `[system:${message.subtype}]`;

    case 'assistant': {
      const lines: string[] = [];
      for (const block of message.message.content) {
        switch (block.type) {
          case 'text':
            if (block.text.trim()) {
              lines.push(`[assistant:text] ${block.text.trim()}`);
            }
            break;
          case 'thinking':
            if (block.thinking.trim()) {
              lines.push(`[assistant:thinking] ${preview(block.thinking)}`);
            }
            break;
          case 'tool_use':
            lines.push(`[assistant:tool_use] ${block.name} ${preview(JSON.stringify(block.input))}`);
            break;
          default:
            break;
        }
      }
      return lines.length > 0 ? lines.join('\n') : undefined;
    }

    case 'user': {
      const content = message.message.content;
      if (typeof content === 'string') {
        return `[user:text] ${content}`;
      }
      const lines: string[] = [];
      for (const block of content) {
        if (block.type === 'tool_result') {
          const previewText = typeof block.content === 'string' ? preview(block.content) : '(structured)';
          lines.push(`[user:tool_result] ${previewText}`);
        }
      }
      return lines.length > 0 ? lines.join('\n') : undefined;
    }

    case 'result':
      if (message.subtype === 'success') {
        return `[result:success] turns=${message.num_turns} duration=${message.duration_ms}ms cost=$${message.total_cost_usd.toFixed(4)}`;
      }
      return `[result:${message.subtype}] ${message.errors.join('; ')}`;

    case 'stream_event':
      return undefined;

    default:
      return `[${message.type}]`;
  }
}
