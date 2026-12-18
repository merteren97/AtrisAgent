'use strict';

(function initAtrisMcpContent() {
  const ATRIS_HASH_PREFIX = '#atris-mcp=';
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const FRAGMENT_VALUE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(chat|worker)$/i;
  const BANNER_HOST_ID = 'atris-mcp-connector-root';

  const PROVIDER_SELECTORS = {
    gemini: [
      '.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'textarea[aria-label]',
    ],
    chatgpt: [
      '#prompt-textarea',
      'div[contenteditable="true"]#prompt-textarea',
      'textarea#prompt-textarea',
      'div[role="textbox"][contenteditable="true"]',
    ],
    claude: [
      'div.ProseMirror[contenteditable="true"]',
      'fieldset [contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
    ],
  };

  function resolveProvider(urlString) {
    if (typeof urlString !== 'string' || !urlString) return null;
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname === 'gemini.google.com') return 'gemini';
    if (parsed.hostname === 'chatgpt.com') return 'chatgpt';
    if (parsed.hostname === 'claude.ai') return 'claude';
    return null;
  }

  function hasAtrisFragmentPrefix(hash) {
    return typeof hash === 'string' && hash.toLowerCase().startsWith(ATRIS_HASH_PREFIX);
  }

  function parseAtrisFragment(hash) {
    if (!hasAtrisFragmentPrefix(hash)) return null;
    const rawValue = hash.slice(ATRIS_HASH_PREFIX.length);
    const match = FRAGMENT_VALUE_RE.exec(rawValue);
    if (!match) return null;
    const uuid = match[1];
    const kind = match[2];
    // Require literal lowercase .chat or .worker suffix.
    if (kind !== 'chat' && kind !== 'worker') return null;
    if (!UUID_RE.test(uuid)) return null;
    return {
      sessionId: uuid.toLowerCase(),
      kind,
    };
  }

  function buildFixedPrompt(sessionId, kind) {
    if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) {
      throw new Error('Invalid sessionId UUID');
    }
    if (kind !== 'chat' && kind !== 'worker') {
      throw new Error('Invalid session kind');
    }
    const normalizedId = sessionId.toLowerCase();
    const tail =
      kind === 'worker'
        ? 'Check worker_next for the assignment. If blocked, discover agent_ask and agent_wait_answer. Submit the result via worker_complete.'
        : 'Read chat_history for instructions and send updates and the final reply via chat_send. If delegation is requested, discover agent_list_models and agent_spawn. Check agent_await and agent_questions, resolve questions via agent_answer, use agent_escalate only if the user must decide, and check task_status for queued operations.';
    return (
      `Use the AtrisAgent MCP app. Call session_list and select only session ${normalizedId}. ` +
      `Use tools_search, tools_describe and session_call for this session. ${tail}`
    );
  }

  function stripAtrisFragment(win) {
    if (!win || !win.location || !hasAtrisFragmentPrefix(win.location.hash)) {
      return null;
    }
    const rawHash = win.location.hash;
    const cleanUrl = `${win.location.pathname || '/'}${win.location.search || ''}`;
    if (win.history && typeof win.history.replaceState === 'function') {
      win.history.replaceState(win.history.state ?? null, '', cleanUrl);
    }
    return rawHash;
  }

  function readComposerText(el) {
    if (!el) return '';
    if (typeof el.value === 'string') return el.value;
    if (typeof el.innerText === 'string') return el.innerText;
    if (typeof el.textContent === 'string') return el.textContent;
    return '';
  }

  function isAlreadyPrefilled(existingText, promptText) {
    const existing = (existingText || '').trim();
    const target = (promptText || '').trim();
    return existing.length > 0 && existing === target;
  }

  function hasNonEmptyDraft(existingText, promptText) {
    const existing = (existingText || '').trim();
    if (existing.length === 0) return false;
    return !isAlreadyPrefilled(existing, promptText);
  }

  function isVisibleElement(el) {
    if (!el) return false;
    if (el.disabled || el.readOnly) return false;
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width === 0 && rect.height === 0) return false;
    }
    return true;
  }

  function findComposer(provider, doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    const selectors = [
      ...(PROVIDER_SELECTORS[provider] || []),
      'div[role="textbox"][contenteditable="true"]',
      'textarea:not([disabled]):not([readonly])',
    ];
    for (const selector of selectors) {
      const el = doc.querySelector(selector);
      if (el && isVisibleElement(el)) {
        return el;
      }
    }
    return null;
  }

  function prefillComposer(el, promptText, win) {
    if (!el) {
      return { status: 'no_composer', message: 'Chat input not found yet. Copy the prompt below.' };
    }
    const existing = readComposerText(el);
    if (isAlreadyPrefilled(existing, promptText)) {
      return { status: 'already_prefilled', message: 'Prompt is already in the composer.' };
    }
    if (hasNonEmptyDraft(existing, promptText)) {
      return {
        status: 'draft_preserved',
        message: 'Existing draft detected. Your draft was preserved—copy the prompt or clear the input first.',
      };
    }

    if (typeof el.focus === 'function') {
      el.focus();
    }

    if (typeof el.value === 'string' && el.tagName && el.tagName.toLowerCase() === 'textarea') {
      el.value = promptText;
    } else if (typeof el.value === 'string' && !el.isContentEditable) {
      el.value = promptText;
    } else {
      el.textContent = promptText;
    }

    const EventCtor = (win && win.InputEvent) || (win && win.Event) || (typeof Event !== 'undefined' ? Event : null);
    if (EventCtor && typeof el.dispatchEvent === 'function') {
      try {
        el.dispatchEvent(new EventCtor('input', { bubbles: true }));
      } catch {
        if (win && win.Event) {
          el.dispatchEvent(new win.Event('input', { bubbles: true }));
        }
      }
    }

    return {
      status: 'prefilled',
      message: 'Prompt prefilled. Review it in the composer and submit manually when ready.',
    };
  }

  function createRuntimeAgent(win, doc, chromeApi) {
    let activeBannerKey = null;
    let lastReportedUrl = null;
    let processingWakeup = false;

    function whenBodyReady(fn) {
      if (doc.body) {
        fn();
        return;
      }
      doc.addEventListener('DOMContentLoaded', fn, { once: true });
    }

    function removeBanner() {
      const existing = doc.getElementById(BANNER_HOST_ID);
      if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }
      activeBannerKey = null;
    }

    function renderConfirmationBanner({ provider, sessionId, kind, isRepeatWakeup }) {
      const launchPath = win.location.pathname;
      const bannerKey = `${provider}:${sessionId}:${kind}`;
      if (activeBannerKey === bannerKey && doc.getElementById(BANNER_HOST_ID)) {
        return;
      }
      removeBanner();
      activeBannerKey = bannerKey;

      const promptText = buildFixedPrompt(sessionId, kind);
      const host = doc.createElement('div');
      host.id = BANNER_HOST_ID;
      const shadow = host.attachShadow({ mode: 'open' });

      const style = doc.createElement('style');
      style.textContent = `
        :host {
          all: initial;
          position: fixed;
          right: 16px;
          bottom: 16px;
          z-index: 2147483647;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        .card {
          box-sizing: border-box;
          max-height: calc(100dvh - 32px);
          overflow: auto;
          overflow-wrap: anywhere;
          width: min(440px, calc(100vw - 32px));
          background: #111827;
          color: #f9fafb;
          border: 1px solid #374151;
          border-radius: 12px;
          box-shadow: 0 18px 40px rgba(0, 0, 0, 0.45);
          padding: 14px 16px;
          font-size: 13px;
          line-height: 1.45;
        }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          margin-bottom: 8px;
        }
        .title {
          font-weight: 600;
          font-size: 14px;
          color: #f9fafb;
        }
        .badge {
          font-size: 11px;
          font-weight: 600;
          padding: 2px 8px;
          border-radius: 999px;
          background: #1f2937;
          color: #93c5fd;
          border: 1px solid #3b82f6;
          white-space: nowrap;
        }
        .warn {
          margin: 0 0 8px 0;
          color: #fde68a;
          font-size: 12px;
        }
        .meta {
          display: grid;
          grid-template-columns: auto 1fr;
          gap: 2px 10px;
          font-size: 12px;
          color: #d1d5db;
          margin-bottom: 10px;
        }
        .meta code {
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          color: #f3f4f6;
          word-break: break-all;
        }
        .preview-label {
          font-size: 11px;
          text-transform: uppercase;
          letter-spacing: 0.04em;
          color: #9ca3af;
          margin-bottom: 4px;
        }
        .preview {
          margin: 0 0 10px 0;
          padding: 8px 10px;
          background: #030712;
          border: 1px solid #374151;
          border-radius: 8px;
          color: #e5e7eb;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: 12px;
          white-space: pre-wrap;
          word-break: break-word;
          max-height: 140px;
          overflow-y: auto;
        }
        .status {
          font-size: 12px;
          margin-bottom: 10px;
          color: #93c5fd;
          min-height: 16px;
        }
        .status.error {
          color: #fca5a5;
        }
        .actions {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          justify-content: flex-end;
        }
        button {
          cursor: pointer;
          border-radius: 8px;
          padding: 7px 12px;
          font-size: 12px;
          font-weight: 600;
          border: 1px solid #4b5563;
          background: #1f2937;
          color: #f9fafb;
        }
        button.primary {
          background: #2563eb;
          border-color: #3b82f6;
          color: #ffffff;
        }
        button:hover {
          filter: brightness(1.1);
        }
      `;

      const card = doc.createElement('div');
      card.className = 'card';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-label', 'AtrisAgent MCP Launch Confirmation');

      const header = doc.createElement('div');
      header.className = 'header';
      const title = doc.createElement('div');
      title.className = 'title';
      title.textContent = 'AtrisAgent MCP Launch';
      const badge = doc.createElement('span');
      badge.className = 'badge';
      badge.textContent = isRepeatWakeup ? 'Bound Chat Wakeup' : 'New Launch';
      header.append(title, badge);

      const warn = doc.createElement('p');
      warn.className = 'warn';
      warn.textContent =
        'Untrusted URL fragment detected and stripped. Confirm before prefilling; nothing is auto-submitted.';

      const meta = doc.createElement('div');
      meta.className = 'meta';
      const rows = [
        ['Provider', provider],
        ['Mode', kind],
        ['Session ID', sessionId],
      ];
      for (const [label, value] of rows) {
        const k = doc.createElement('span');
        k.textContent = label;
        const v = doc.createElement('code');
        v.textContent = value;
        meta.append(k, v);
      }

      const previewLabel = doc.createElement('div');
      previewLabel.className = 'preview-label';
      previewLabel.textContent = 'Fixed Prompt Preview';

      const preview = doc.createElement('pre');
      preview.className = 'preview';
      preview.textContent = promptText;

      const status = doc.createElement('div');
      status.className = 'status';
      status.setAttribute('role', 'status');

      const actions = doc.createElement('div');
      actions.className = 'actions';

      const dismissBtn = doc.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.textContent = 'Dismiss';
      dismissBtn.addEventListener('click', removeBanner);

      const copyBtn = doc.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = 'Copy Prompt';
      copyBtn.addEventListener('click', async () => {
        try {
          if (win.navigator && win.navigator.clipboard && win.navigator.clipboard.writeText) {
            await win.navigator.clipboard.writeText(promptText);
            status.className = 'status';
            status.textContent = 'Prompt copied to clipboard.';
          } else {
            status.className = 'status error';
            status.textContent = 'Clipboard API unavailable; select and copy from preview.';
          }
        } catch {
          status.className = 'status error';
          status.textContent = 'Clipboard write denied; select and copy from preview.';
        }
      });

      const confirmBtn = doc.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'primary';
      confirmBtn.textContent = 'Confirm & Prefill';
      confirmBtn.addEventListener('click', event => {
        if (!event.isTrusted || win.location.pathname !== launchPath) {
          removeBanner();
          return;
        }
        const composer = findComposer(provider, doc);
        const result = prefillComposer(composer, promptText, win);
        if (result.status === 'draft_preserved' || result.status === 'no_composer') {
          status.className = 'status error';
        } else {
          status.className = 'status';
        }
        status.textContent = result.message;
      });

      const sendBtn = doc.createElement('button');
      sendBtn.type = 'button';
      sendBtn.textContent = 'Send prepared prompt';
      sendBtn.disabled = true;
      confirmBtn.addEventListener('click', event => {
        if (event.isTrusted && win.location.pathname === launchPath) {
          const composer = findComposer(provider, doc);
          sendBtn.disabled = !composer || readComposerText(composer).trim() !== promptText;
        }
      });
      sendBtn.addEventListener('click', event => {
        if (!event.isTrusted || sendBtn.disabled) return;
        sendBtn.disabled = true;
        const composer = findComposer(provider, doc);
        const selector = {
          gemini: 'button.send-button',
          chatgpt: 'button[data-testid="send-button"]',
          claude: 'button[aria-label="Send message"]',
        }[provider];
        const targets = Array.from(doc.querySelectorAll(selector)).filter(isVisibleElement);
        if (win.location.pathname !== launchPath || !composer ||
            readComposerText(composer).trim() !== promptText ||
            targets.length !== 1 || targets[0].disabled || targets[0].getAttribute('aria-disabled') === 'true') {
          status.textContent = 'Check the conversation and send manually.';
          return;
        }
        targets[0].click();
        removeBanner();
      });
      actions.append(dismissBtn, copyBtn, confirmBtn, sendBtn);
      card.append(header, warn, meta, previewLabel, preview, status, actions);
      shadow.append(style, card);
      doc.body.appendChild(host);
    }

    async function handleLaunchFromHash() {
      if (processingWakeup) return;
      const rawHash = stripAtrisFragment(win);
      if (!rawHash) return;

      const parsed = parseAtrisFragment(rawHash);
      if (!parsed) return;

      const provider = resolveProvider(win.location.href);
      if (!provider) return;

      const key = `${provider}:${parsed.sessionId}:${parsed.kind}`;
      if (activeBannerKey === key && doc.getElementById(BANNER_HOST_ID)) {
        return;
      }

      processingWakeup = true;
      try {
        const cleanUrl = win.location.href.split('#')[0];
        const response = await chromeApi.runtime.sendMessage({
          type: 'ATRIS_REGISTER_LAUNCH',
          provider,
          sessionId: parsed.sessionId,
          kind: parsed.kind,
          currentUrl: cleanUrl,
        });

        if (response && response.ok && response.action === 'show_confirmation') {
          whenBodyReady(() => {
            renderConfirmationBanner({
              provider,
              sessionId: parsed.sessionId,
              kind: parsed.kind,
              isRepeatWakeup: Boolean(response.isRepeatWakeup),
            });
          });
        }
      } finally {
        processingWakeup = false;
      }
    }

    async function checkPendingWakeup() {
      const provider = resolveProvider(win.location.href);
      if (!provider) return;
      try {
        const response = await chromeApi.runtime.sendMessage({
          type: 'ATRIS_CONSUME_PENDING_WAKEUP',
        });
        if (response && response.ok && response.wakeup) {
          const w = response.wakeup;
          if (w.provider === provider && new URL(w.boundConversationUrl).pathname === win.location.pathname) {
            whenBodyReady(() => {
              renderConfirmationBanner({
                provider: w.provider,
                sessionId: w.sessionId,
                kind: w.kind,
                isRepeatWakeup: true,
              });
            });
          }
        }
      } catch {
        // Ignore transient messaging errors on unload/navigation.
      }
    }

    function reportUrlIfChanged() {
      if (!win.location || hasAtrisFragmentPrefix(win.location.hash)) return;
      const cleanUrl = win.location.href.split('#')[0];
      if (!resolveProvider(cleanUrl) || cleanUrl === lastReportedUrl) return;
      lastReportedUrl = cleanUrl;
      try {
        void chromeApi.runtime.sendMessage({
          type: 'ATRIS_URL_UPDATED',
          currentUrl: cleanUrl,
        });
      } catch {
        // Ignore if extension context is invalidated.
      }
    }

    function start() {
      void handleLaunchFromHash();
      void checkPendingWakeup();

      win.addEventListener('hashchange', () => {
        void handleLaunchFromHash();
      });
      win.addEventListener('popstate', () => {
        void handleLaunchFromHash();
        reportUrlIfChanged();
      });

      if (chromeApi.runtime && chromeApi.runtime.onMessage) {
        chromeApi.runtime.onMessage.addListener((message) => {
          if (message && message.type === 'ATRIS_WAKEUP_CONFIRM') {
            const currentProvider = resolveProvider(win.location.href);
            if (currentProvider && message.provider === currentProvider &&
                new URL(message.boundConversationUrl).pathname === win.location.pathname) {
              whenBodyReady(() => {
                renderConfirmationBanner({
                  provider: message.provider,
                  sessionId: message.sessionId,
                  kind: message.kind,
                  isRepeatWakeup: true,
                });
              });
            }
          }
        });
      }

      if (typeof win.setInterval === 'function') {
        win.setInterval(reportUrlIfChanged, 1500);
      }
    }

    return {
      start,
      handleLaunchFromHash,
      checkPendingWakeup,
      renderConfirmationBanner,
      removeBanner,
    };
  }

  if (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof chrome !== 'undefined' &&
    chrome.runtime
  ) {
    const agent = createRuntimeAgent(window, document, chrome);
    agent.start();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      ATRIS_HASH_PREFIX,
      resolveProvider,
      hasAtrisFragmentPrefix,
      parseAtrisFragment,
      buildFixedPrompt,
      stripAtrisFragment,
      readComposerText,
      isAlreadyPrefilled,
      hasNonEmptyDraft,
      findComposer,
      prefillComposer,
      createRuntimeAgent,
    };
  }
})();
