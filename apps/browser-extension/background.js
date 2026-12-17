'use strict';

const BINDINGS_STORAGE_KEY = 'atris_mcp_bindings_v1';
const PENDING_WAKEUPS_STORAGE_KEY = 'atris_mcp_pending_wakeups_v1';
const PENDING_WAKEUP_TTL_MS = 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROVIDERS = {
  gemini: {
    origin: 'https://gemini.google.com',
    hostname: 'gemini.google.com',
    launchPaths: ['/app', '/app/'],
    conversationPrefixes: ['/app/'],
  },
  chatgpt: {
    origin: 'https://chatgpt.com',
    hostname: 'chatgpt.com',
    launchPaths: ['/'],
    conversationPrefixes: ['/c/', '/g/'],
  },
  claude: {
    origin: 'https://claude.ai',
    hostname: 'claude.ai',
    launchPaths: ['/new', '/new/'],
    conversationPrefixes: ['/chat/'],
  },
};

function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isValidKind(value) {
  return value === 'chat' || value === 'worker';
}

function resolveProvider(urlString) {
  if (typeof urlString !== 'string' || !urlString) return null;
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  for (const [name, cfg] of Object.entries(PROVIDERS)) {
    if (!parsed.username && !parsed.password && parsed.origin === cfg.origin) return name;
  }
  return null;
}

function isLaunchPath(provider, pathname) {
  const cfg = PROVIDERS[provider];
  if (!cfg || typeof pathname !== 'string') return false;
  return cfg.launchPaths.includes(pathname);
}

function sanitizeConversationUrl(urlString, expectedProvider) {
  if (typeof urlString !== 'string' || !urlString) return null;
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const actualProvider = resolveProvider(parsed.toString());
  if (!actualProvider || (expectedProvider && actualProvider !== expectedProvider)) {
    return null;
  }
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString();
}

function isSpecificConversationUrl(urlString, provider) {
  const sanitized = sanitizeConversationUrl(urlString, provider);
  if (!sanitized) return false;
  const cfg = PROVIDERS[provider];
  if (!cfg) return false;
  const parsed = new URL(sanitized);
  return cfg.conversationPrefixes.some(
    (prefix) => parsed.pathname.startsWith(prefix) && parsed.pathname.length > prefix.length
  );
}

function makeBindingKey(provider, sessionId) {
  return `${provider}:${sessionId.toLowerCase()}`;
}

function createController(chromeApi, nowFn = () => Date.now()) {
  async function readMap(key) {
    const data = await chromeApi.storage.local.get(key);
    const val = data && data[key];
    return val && typeof val === 'object' && !Array.isArray(val) ? { ...val } : {};
  }

  async function writeMap(key, map) {
    await chromeApi.storage.local.set({ [key]: map });
  }

  async function getLiveBoundTab(tabId, provider) {
    if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) {
      return null;
    }
    try {
      const tab = await chromeApi.tabs.get(tabId);
      if (!tab || resolveProvider(tab.url) !== provider) {
        return null;
      }
      return tab;
    } catch {
      return null;
    }
  }

  async function focusTab(tab) {
    if (typeof tab.windowId === 'number' && chromeApi.windows && chromeApi.windows.update) {
      try {
        await chromeApi.windows.update(tab.windowId, { focused: true });
      } catch {
        // Ignore window focus failures on unsupported platforms.
      }
    }
    await chromeApi.tabs.update(tab.id, { active: true });
  }

  async function registerLaunch(payload, senderTab) {
    if (!senderTab || typeof senderTab.id !== 'number') {
      return { ok: false, error: 'Missing sender tab' };
    }
    const provider = resolveProvider(payload && payload.currentUrl);
    if (!provider || provider !== (payload && payload.provider)) {
      return { ok: false, error: 'Unsupported provider URL' };
    }
    if (!isValidUuid(payload && payload.sessionId)) {
      return { ok: false, error: 'Invalid session UUID' };
    }
    if (!isValidKind(payload && payload.kind)) {
      return { ok: false, error: 'Invalid session kind' };
    }

    const sessionId = payload.sessionId.toLowerCase();
    const kind = payload.kind;
    const sanitizedCurrentUrl = sanitizeConversationUrl(payload.currentUrl, provider);
    const bindingKey = makeBindingKey(provider, sessionId);
    const bindings = await readMap(BINDINGS_STORAGE_KEY);
    const existing = bindings[bindingKey] || null;
    const now = nowFn();

    if (!sanitizedCurrentUrl || !isLaunchPath(provider, new URL(sanitizedCurrentUrl).pathname)) {
      return { ok: false, error: 'Open the provider’s new chat page first.' };
    }
    if (existing) {
      const liveTab = await getLiveBoundTab(existing.tabId, provider);
      if (liveTab && sanitizeConversationUrl(liveTab.url, provider) === existing.conversationUrl) {
        existing.kind = kind;
        existing.updatedAt = now;
        const liveSanitized = sanitizeConversationUrl(liveTab.url, provider);
        if (liveSanitized) {
          existing.conversationUrl = liveSanitized;
        }
        bindings[bindingKey] = existing;
        await writeMap(BINDINGS_STORAGE_KEY, bindings);

        if (liveTab.id !== senderTab.id) {
          await focusTab(liveTab);
          try {
            await chromeApi.tabs.sendMessage(liveTab.id, {
              type: 'ATRIS_WAKEUP_CONFIRM',
              provider,
              sessionId,
              kind,
              isRepeatWakeup: true,
              boundConversationUrl: existing.conversationUrl,
            });
          } catch {
            // Bound tab might not have content script ready yet; focus still succeeded.
          }
          // The launch tab may contain an unsent draft. Never close it.
          return {
            ok: true,
            action: 'focused_bound_tab',
            isRepeatWakeup: true,
            boundTabId: liveTab.id,
            boundConversationUrl: existing.conversationUrl,
          };
        }

        return {
          ok: true,
          action: 'show_confirmation',
          isRepeatWakeup: true,
          boundConversationUrl: existing.conversationUrl,
        };
      }

      if (
        existing.conversationUrl &&
        isSpecificConversationUrl(existing.conversationUrl, provider) &&
        sanitizedCurrentUrl !== existing.conversationUrl
      ) {
        existing.tabId = senderTab.id;
        existing.kind = kind;
        existing.updatedAt = now;
        bindings[bindingKey] = existing;
        await writeMap(BINDINGS_STORAGE_KEY, bindings);

        const pending = await readMap(PENDING_WAKEUPS_STORAGE_KEY);
        pending[String(senderTab.id)] = {
          provider,
          sessionId,
          kind,
          isRepeatWakeup: true,
          boundConversationUrl: existing.conversationUrl,
          expiresAt: now + PENDING_WAKEUP_TTL_MS,
        };
        await writeMap(PENDING_WAKEUPS_STORAGE_KEY, pending);

        await chromeApi.tabs.update(senderTab.id, { url: existing.conversationUrl });
        return {
          ok: true,
          action: 'navigating_to_bound',
          isRepeatWakeup: true,
          boundConversationUrl: existing.conversationUrl,
        };
      }
    }

    const nextBinding = {
      provider,
      sessionId,
      kind,
      tabId: senderTab.id,
      conversationUrl: sanitizedCurrentUrl,
      updatedAt: now,
    };
    bindings[bindingKey] = nextBinding;
    await writeMap(BINDINGS_STORAGE_KEY, bindings);

    return {
      ok: true,
      action: 'show_confirmation',
      isRepeatWakeup: Boolean(existing),
      boundConversationUrl: nextBinding.conversationUrl,
    };
  }

  async function updateBoundTabUrl(tabId, newUrl) {
    if (typeof tabId !== 'number' || !newUrl) return false;
    const urlProvider = resolveProvider(newUrl);
    if (!urlProvider) return false;
    const sanitized = sanitizeConversationUrl(newUrl, urlProvider);
    if (!sanitized) return false;

    const bindings = await readMap(BINDINGS_STORAGE_KEY);
    let changed = false;
    const now = nowFn();
    for (const key of Object.keys(bindings)) {
      const entry = bindings[key];
      if (entry && entry.tabId === tabId && entry.provider === urlProvider) {
        if (isSpecificConversationUrl(entry.conversationUrl, urlProvider) && entry.conversationUrl !== sanitized) {
          entry.tabId = null;
          changed = true;
        } else if (isSpecificConversationUrl(sanitized, urlProvider) && entry.conversationUrl !== sanitized) {
          entry.conversationUrl = sanitized;
          entry.updatedAt = now;
          changed = true;
        }
      }
    }
    if (changed) {
      await writeMap(BINDINGS_STORAGE_KEY, bindings);
    }
    return changed;
  }

  async function consumePendingWakeup(tabId) {
    if (typeof tabId !== 'number') return { ok: true, wakeup: null };
    const pending = await readMap(PENDING_WAKEUPS_STORAGE_KEY);
    const key = String(tabId);
    const entry = pending[key];
    if (!entry) return { ok: true, wakeup: null };

    delete pending[key];
    await writeMap(PENDING_WAKEUPS_STORAGE_KEY, pending);

    if (typeof entry.expiresAt !== 'number' || nowFn() > entry.expiresAt) {
      return { ok: true, wakeup: null };
    }
    return { ok: true, wakeup: entry };
  }

  async function handleTabRemoved(tabId) {
    if (typeof tabId !== 'number') return;
    const bindings = await readMap(BINDINGS_STORAGE_KEY);
    let changed = false;
    for (const key of Object.keys(bindings)) {
      const entry = bindings[key];
      if (entry && entry.tabId === tabId) {
        entry.tabId = null;
        changed = true;
      }
    }
    if (changed) {
      await writeMap(BINDINGS_STORAGE_KEY, bindings);
    }

    const pending = await readMap(PENDING_WAKEUPS_STORAGE_KEY);
    if (Object.prototype.hasOwnProperty.call(pending, String(tabId))) {
      delete pending[String(tabId)];
      await writeMap(PENDING_WAKEUPS_STORAGE_KEY, pending);
    }
  }

  async function handleMessage(message, sender) {
    if (!message || typeof message.type !== 'string') {
      return { ok: false, error: 'Invalid message' };
    }
    const senderTab = sender && sender.tab ? sender.tab : null;
    if (message.type === 'ATRIS_REGISTER_LAUNCH') {
      return registerLaunch(message, senderTab);
    }
    if (message.type === 'ATRIS_URL_UPDATED') {
      const updated = await updateBoundTabUrl(
        senderTab && senderTab.id,
        message.currentUrl
      );
      return { ok: true, updated };
    }
    if (message.type === 'ATRIS_CONSUME_PENDING_WAKEUP') {
      return consumePendingWakeup(senderTab && senderTab.id);
    }
    return { ok: false, error: 'Unknown message type' };
  }

  return {
    registerLaunch,
    updateBoundTabUrl,
    consumePendingWakeup,
    handleTabRemoved,
    handleMessage,
  };
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.tabs && chrome.storage) {
  const controller = createController(chrome);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    controller
      .handleMessage(message, sender)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo && typeof changeInfo.url === 'string') {
      void controller.updateBoundTabUrl(tabId, changeInfo.url);
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    void controller.handleTabRemoved(tabId);
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    BINDINGS_STORAGE_KEY,
    PENDING_WAKEUPS_STORAGE_KEY,
    PROVIDERS,
    isValidUuid,
    isValidKind,
    resolveProvider,
    isLaunchPath,
    sanitizeConversationUrl,
    isSpecificConversationUrl,
    makeBindingKey,
    createController,
  };
}
