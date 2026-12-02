(function () {
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};

  const messagesEl = document.getElementById('messages');
  const inputEl = document.getElementById('input');
  const sendEl = document.getElementById('send');
  const stopEl = document.getElementById('stop');
  const selectEl = document.getElementById('conversations');
  const newEl = document.getElementById('new');
  const focusEl = document.getElementById('focus');
  const modeEl = document.getElementById('mode');
  const contextEl = document.getElementById('context-chips');
  const emptyEl = document.getElementById('empty');
  const slashMenu = document.getElementById('slash-menu');
  const quoteAction = document.getElementById('quote-action');
  const quoteChip = document.getElementById('quote-chip');
  const quoteText = document.getElementById('quote-text');
  const quoteClear = document.getElementById('quote-clear');

  let state = { conversations: [], activeId: '', messages: [], running: false };
  const nodes = new Map();
  let pendingQuote = '';
  let contextItems = [];
  let focusEnabled = Boolean(saved.focus);
  let commands = [];
  let slashMatches = [];
  let slashIndex = 0;
  let slashVisible = false;

  if (saved.mode) {
    modeEl.value = saved.mode;
  }
  applyFocus();

  function post(message) {
    vscode.postMessage(message);
  }

  function formatTime(timestamp) {
    try {
      return new Date(timestamp).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch (error) {
      return '';
    }
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderMarkdown(text) {
    let html = escapeHtml(text);
    const fences = [];

    html = html.replace(/```([A-Za-z0-9_+-]*)\n?([\s\S]*?)```/g, function (_match, _lang, code) {
      const index = fences.length;
      fences.push('<pre class="code"><code>' + code + '</code></pre>');
      return '\u0000F' + index + '\u0000';
    });

    html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    html = html.replace(
      /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
      '<a href="$2" target="_blank" rel="noreferrer">$1</a>',
    );

    html = html
      .split('\n')
      .map(function (line) {
        const heading = line.match(/^(#{1,3})\s+(.*)$/);
        if (heading) {
          const level = heading[1].length;
          return '<h' + level + '>' + heading[2] + '</h' + level + '>';
        }
        return line;
      })
      .join('\n');

    html = html.replace(/^&gt;\s?(.*)$/gm, '<blockquote>$1</blockquote>');
    html = html.replace(/\n/g, '<br>');
    html = html.replace(/\u0000F(\d+)\u0000/g, function (_match, index) {
      return fences[Number(index)] || '';
    });

    return html;
  }

  function roleLabel(role) {
    if (role === 'user') return '你';
    if (role === 'thinking') return '思考';
    if (role === 'tool') return '工具';
    if (role === 'permission') return '权限';
    if (role === 'system') return '系统';
    return 'Claude';
  }

  function updateEmpty() {
    if (emptyEl) {
      emptyEl.classList.toggle('hidden', nodes.size > 0);
    }
  }

  function messageElement(message) {
    let element = nodes.get(message.id);
    if (element) return element;

    element = document.createElement('div');
    element.className = 'message ' + message.role;
    element.dataset.id = message.id;

    const meta = document.createElement('div');
    meta.className = 'meta';

    const body = document.createElement('div');
    body.className = 'body';

    element.appendChild(meta);
    element.appendChild(body);
    messagesEl.appendChild(element);
    nodes.set(message.id, element);
    return element;
  }

  function appendToolSection(details, label, text) {
    const section = document.createElement('div');
    section.className = 'tool-section';

    const head = document.createElement('div');
    head.className = 'tool-section-head';
    const title = document.createElement('span');
    title.textContent = label;
    head.appendChild(title);

    const pre = document.createElement('pre');
    pre.textContent = text;

    section.appendChild(head);
    section.appendChild(pre);
    details.appendChild(section);
  }

  function renderTool(body, message) {
    body.textContent = '';

    const details = document.createElement('details');
    details.className = 'tool-card ' + (message.toolStatus || 'running');
    details.open = message.toolStatus === 'error';

    const summary = document.createElement('summary');
    const icon =
      message.toolStatus === 'done'
        ? '✓'
        : message.toolStatus === 'error'
          ? '✕'
          : message.toolStatus === 'denied'
            ? '⊘'
            : '…';
    summary.textContent = icon + ' ' + (message.toolInput || message.text || message.toolName || 'Tool');
    details.appendChild(summary);

    if (message.toolArgs && message.toolArgs !== '{}') {
      appendToolSection(details, 'Arguments', message.toolArgs);
    }
    if (message.toolResult) {
      appendToolSection(details, 'Result', message.toolResult);
    }

    body.appendChild(details);
  }

  function renderPermission(body, message) {
    body.textContent = '';

    const card = document.createElement('div');
    card.className = 'permission-card';

    const text = document.createElement('div');
    text.className = 'permission-text';
    text.textContent = message.text || 'Tool permission';
    card.appendChild(text);

    if (message.permissionStatus === 'pending') {
      const actions = document.createElement('div');
      actions.className = 'permission-actions';

      const allow = document.createElement('button');
      allow.className = 'allow';
      allow.textContent = 'Allow';
      allow.addEventListener('click', function () {
        post({ type: 'permission', id: message.permissionId, decision: 'allow' });
      });
      actions.appendChild(allow);

      if (message.permissionCanAlwaysAllow) {
        const always = document.createElement('button');
        always.className = 'always';
        always.textContent = 'Always allow';
        always.addEventListener('click', function () {
          post({ type: 'permission', id: message.permissionId, decision: 'allow-session' });
        });
        actions.appendChild(always);
      }

      const deny = document.createElement('button');
      deny.className = 'deny';
      deny.textContent = 'Deny';
      deny.addEventListener('click', function () {
        post({ type: 'permission', id: message.permissionId, decision: 'deny' });
      });
      actions.appendChild(deny);

      card.appendChild(actions);
    } else {
      const status = document.createElement('div');
      status.className = 'permission-status ' + (message.permissionStatus || 'denied');
      status.textContent = message.permissionStatus === 'allowed' ? 'Allowed' : 'Denied';
      card.appendChild(status);
    }

    body.appendChild(card);
  }

  function renderBody(body, message) {
    if (message.role === 'tool') {
      renderTool(body, message);
      return;
    }
    if (message.role === 'permission') {
      renderPermission(body, message);
      return;
    }
    if (message.role === 'assistant' || message.role === 'user') {
      body.innerHTML = renderMarkdown(message.text || '…');
      return;
    }
    body.textContent = message.text || '…';
  }

  function upsertMessage(message) {
    if (!message) return;

    const nearBottom =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
    const element = messageElement(message);
    const meta = element.querySelector('.meta');
    meta.textContent =
      roleLabel(message.role) +
      (message.createdAt ? ' · ' + formatTime(message.createdAt) : '');
    renderBody(element.querySelector('.body'), message);

    if (nearBottom) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    updateEmpty();
  }

  function renderState(next) {
    if (!next) return;
    state = next;
    renderConversations();

    const nearBottom =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
    const seen = new Set();

    for (const message of state.messages) {
      seen.add(message.id);
      upsertMessage(message);
    }

    for (const entry of Array.from(nodes.entries())) {
      if (!seen.has(entry[0])) {
        entry[1].remove();
        nodes.delete(entry[0]);
      }
    }

    setRunning(Boolean(state.running));
    if (nearBottom || state.messages.length === 0) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    updateEmpty();
  }

  function renderConversations() {
    selectEl.textContent = '';
    for (const conversation of state.conversations) {
      const option = document.createElement('option');
      option.value = conversation.id;
      option.textContent = conversation.title;
      if (conversation.id === state.activeId) {
        option.selected = true;
      }
      selectEl.appendChild(option);
    }
  }

  function setRunning(running) {
    state.running = running;
    stopEl.classList.toggle('hidden', !running);
    sendEl.disabled = running;
  }

  function contextId(item) {
    return (
      item.kind +
      ':' +
      item.path +
      ':' +
      (item.startLine == null ? '' : item.startLine) +
      ':' +
      (item.endLine == null ? '' : item.endLine)
    );
  }

  function contextLabel(item) {
    if (item.kind === 'selection' && item.startLine != null) {
      const end = item.endLine == null ? item.startLine : item.endLine;
      return item.path + ':' + (item.startLine + 1) + '-' + (end + 1);
    }
    return item.path;
  }

  function mergeContext(items) {
    const previous = new Map();
    for (const item of contextItems) {
      previous.set(item.id, item);
    }

    contextItems = (items || []).map(function (item) {
      const id = contextId(item);
      const old = previous.get(id);
      return {
        id: id,
        kind: item.kind,
        path: item.path,
        language: item.language,
        text: item.text,
        startLine: item.startLine,
        endLine: item.endLine,
        label: contextLabel(item),
        enabled: old ? old.enabled : true,
      };
    });

    renderContext();
  }

  function renderContext() {
    contextEl.textContent = '';
    contextEl.classList.toggle('hidden', contextItems.length === 0);

    for (const item of contextItems) {
      const chip = document.createElement('span');
      chip.className = 'chip' + (item.enabled ? '' : ' disabled');

      const label = document.createElement('span');
      label.textContent = item.label;

      const toggle = document.createElement('button');
      toggle.textContent = '×';
      toggle.title = item.enabled ? 'Remove from this message' : 'Add back';
      toggle.addEventListener('click', function () {
        item.enabled = !item.enabled;
        renderContext();
      });

      chip.appendChild(label);
      chip.appendChild(toggle);
      contextEl.appendChild(chip);
    }
  }

  function applyFocus() {
    document.body.classList.toggle('focus', focusEnabled);
    focusEl.textContent = focusEnabled ? '聚焦中' : '聚焦';
    focusEl.setAttribute('aria-pressed', String(focusEnabled));
  }

  function resizeInput() {
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 160) + 'px';
  }

  function hideSlashMenu() {
    slashVisible = false;
    slashMatches = [];
    slashIndex = 0;
    slashMenu.classList.add('hidden');
  }

  function commandMatches(query) {
    const lower = query.toLowerCase();
    return commands
      .filter(function (command) {
        if (command.name.toLowerCase().startsWith(lower)) return true;
        return (command.aliases || []).some(function (alias) {
          return alias.toLowerCase().startsWith(lower);
        });
      })
      .slice(0, 8);
  }

  function renderSlashMenu() {
    slashMenu.textContent = '';

    if (!slashMatches.length) {
      hideSlashMenu();
      return;
    }

    slashVisible = true;
    slashMenu.classList.remove('hidden');

    slashMatches.forEach(function (command, index) {
      const row = document.createElement('div');
      row.className = 'slash-row' + (index === slashIndex ? ' selected' : '');

      const name = document.createElement('span');
      name.className = 'slash-name';
      name.textContent = '/' + command.name;

      const description = document.createElement('span');
      description.className = 'slash-desc';
      description.textContent = command.description || command.argumentHint || '';

      row.appendChild(name);
      row.appendChild(description);
      row.addEventListener('mousedown', function (event) {
        event.preventDefault();
        completeSlash(command);
      });

      slashMenu.appendChild(row);
    });
  }

  function updateSlashMenu() {
    const match = inputEl.value.match(/^\/([A-Za-z0-9_-]*)$/);
    if (!match) {
      hideSlashMenu();
      return;
    }

    slashMatches = commandMatches(match[1]);
    slashIndex = 0;
    renderSlashMenu();
  }

  function completeSlash(command) {
    inputEl.value = '/' + command.name + ' ';
    hideSlashMenu();
    inputEl.focus();
    resizeInput();
  }

  function hideQuote() {
    quoteAction.classList.add('hidden');
  }

  document.addEventListener('mouseup', function () {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      hideQuote();
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      hideQuote();
      return;
    }

    const node = selection.anchorNode;
    const element = node ? (node.nodeType === 1 ? node : node.parentElement) : null;
    if (!element || !element.closest('#messages')) {
      hideQuote();
      return;
    }

    const rect = selection.getRangeAt(0).getBoundingClientRect();
    quoteAction.dataset.text = text;
    quoteAction.style.top = Math.max(4, rect.top - 30) + 'px';
    quoteAction.style.left = Math.max(4, rect.left) + 'px';
    quoteAction.classList.remove('hidden');
  });

  document.addEventListener('selectionchange', function () {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      hideQuote();
    }
  });

  document.addEventListener('scroll', hideQuote, true);

  quoteAction.addEventListener('mousedown', function (event) {
    event.preventDefault();
  });

  quoteAction.addEventListener('click', function () {
    pendingQuote = quoteAction.dataset.text || '';
    const preview = pendingQuote.replace(/\s+/g, ' ');
    quoteText.textContent = preview.length > 80 ? preview.slice(0, 80) + '…' : preview;
    quoteChip.classList.remove('hidden');
    hideQuote();
    const selection = window.getSelection();
    if (selection) selection.removeAllRanges();
    inputEl.focus();
  });

  quoteClear.addEventListener('click', function () {
    pendingQuote = '';
    quoteChip.classList.add('hidden');
  });

  function send() {
    const text = inputEl.value.trim();
    if (!text || state.running) {
      return;
    }

    const attachments = contextItems
      .filter(function (item) {
        return item.enabled;
      })
      .map(function (item) {
        return {
          kind: item.kind,
          path: item.path,
          language: item.language,
          text: item.text,
          startLine: item.startLine,
          endLine: item.endLine,
        };
      });

    post({
      type: 'ask',
      text: text,
      quote: pendingQuote || undefined,
      mode: modeEl.value,
      attachments: attachments,
    });

    inputEl.value = '';
    inputEl.style.height = 'auto';
    pendingQuote = '';
    quoteChip.classList.add('hidden');
    hideSlashMenu();
  }

  sendEl.addEventListener('click', send);

  inputEl.addEventListener('input', function () {
    resizeInput();
    updateSlashMenu();
  });

  inputEl.addEventListener('keydown', function (event) {
    if (slashVisible) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        slashIndex = (slashIndex + 1) % slashMatches.length;
        renderSlashMenu();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        slashIndex = (slashIndex - 1 + slashMatches.length) % slashMatches.length;
        renderSlashMenu();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (slashMatches[slashIndex]) {
          completeSlash(slashMatches[slashIndex]);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        hideSlashMenu();
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  });

  inputEl.addEventListener('blur', function () {
    setTimeout(hideSlashMenu, 120);
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && state.running) {
      post({ type: 'cancel' });
    }
  });

  stopEl.addEventListener('click', function () {
    post({ type: 'cancel' });
  });

  newEl.addEventListener('click', function () {
    post({ type: 'new' });
  });

  selectEl.addEventListener('change', function () {
    post({ type: 'select', id: selectEl.value });
  });

  modeEl.addEventListener('change', function () {
    const current = vscode.getState() || {};
    vscode.setState(Object.assign({}, current, { mode: modeEl.value }));
  });

  focusEl.addEventListener('click', function () {
    focusEnabled = !focusEnabled;
    applyFocus();
    const current = vscode.getState() || {};
    vscode.setState(Object.assign({}, current, { focus: focusEnabled }));
  });

  window.addEventListener('message', function (event) {
    const message = event.data;
    if (!message || !message.type) return;

    if (message.type === 'state') {
      renderState(message.state);
    } else if (message.type === 'message') {
      upsertMessage(message.message);
    } else if (message.type === 'running') {
      setRunning(message.running);
    } else if (message.type === 'context') {
      mergeContext(message.items);
    } else if (message.type === 'commands') {
      commands = Array.isArray(message.commands) ? message.commands : [];
      if (slashVisible) {
        updateSlashMenu();
      }
    }
  });

  const suggestions = document.querySelectorAll('.empty-suggestions [data-prompt]');
  for (const suggestion of suggestions) {
    suggestion.addEventListener('click', function () {
      inputEl.value = suggestion.dataset.prompt || '';
      inputEl.focus();
      resizeInput();
    });
  }

  updateEmpty();
  post({ type: 'ready' });
})();
