import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const background = require('./background.js');
const content = require('./content.js');

const SAMPLE_UUID = '550e8400-e29b-41d4-a716-446655440000';

function createChromeMock(initialTabs = []) {
  const storageData = {};
  const tabs = new Map(initialTabs.map((t) => [t.id, { ...t }]));
  const sentMessages = [];
  const windowFocusCalls = [];
  const removedTabs = [];
  const updatedTabs = [];

  return {
    storageData,
    tabs,
    sentMessages,
    windowFocusCalls,
    removedTabs,
    updatedTabs,
    api: {
      storage: {
        local: {
          async get(key) {
            return { [key]: storageData[key] };
          },
          async set(obj) {
            Object.assign(storageData, obj);
          },
        },
      },
      windows: {
        async update(windowId, info) {
          windowFocusCalls.push({ windowId, info });
          return { id: windowId, ...info };
        },
      },
      tabs: {
        async get(tabId) {
          const tab = tabs.get(tabId);
          if (!tab) throw new Error(`No tab with id ${tabId}`);
          return { ...tab };
        },
        async update(tabId, info) {
          const tab = tabs.get(tabId);
          if (!tab) throw new Error(`No tab with id ${tabId}`);
          Object.assign(tab, info);
          updatedTabs.push({ tabId, info });
          return { ...tab };
        },
        async remove(tabId) {
          tabs.delete(tabId);
          removedTabs.push(tabId);
        },
        async sendMessage(tabId, msg) {
          sentMessages.push({ tabId, msg });
          return { ok: true };
        },
      },
    },
  };
}

test('manifest.json enforces MV3, isolated world, minimal permissions, and exact hosts', () => {
  const manifest = JSON.parse(readFileSync(join(__dirname, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.deepEqual(manifest.host_permissions, manifest.content_scripts[0].matches);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.content_scripts.length, 1);
  const cs = manifest.content_scripts[0];
  assert.equal(cs.world, 'ISOLATED');
  assert.equal(cs.run_at, 'document_start');
  assert.deepEqual(cs.matches, [
    'https://gemini.google.com/*',
    'https://chatgpt.com/*',
    'https://claude.ai/*',
  ]);
});

test('parseAtrisFragment accepts only UUID.chat or UUID.worker and rejects secrets/messages', () => {
  assert.deepEqual(content.parseAtrisFragment(`#atris-mcp=${SAMPLE_UUID}.chat`), {
    sessionId: SAMPLE_UUID,
    kind: 'chat',
  });
  assert.deepEqual(content.parseAtrisFragment(`#atris-mcp=${SAMPLE_UUID.toUpperCase()}.worker`), {
    sessionId: SAMPLE_UUID,
    kind: 'worker',
  });

  const invalid = [
    '',
    '#other=123',
    `#atris-mcp=${SAMPLE_UUID}`,
    `#atris-mcp=${SAMPLE_UUID}.CHAT`,
    `#atris-mcp=${SAMPLE_UUID}.other`,
    `#atris-mcp=${SAMPLE_UUID}.chat&secret=abc`,
    `#atris-mcp=${SAMPLE_UUID}.worker&msg=hello`,
    '#atris-mcp=not-a-uuid.chat',
    '#atris-mcp=<script>alert(1)</script>.chat',
  ];
  for (const hash of invalid) {
    assert.equal(content.parseAtrisFragment(hash), null, `Expected null for ${hash}`);
  }
});

test('stripAtrisFragment removes valid and invalid #atris-mcp fragments immediately', () => {
  const calls = [];
  const win = {
    location: {
      pathname: '/app',
      search: '?hl=en',
      hash: `#atris-mcp=${SAMPLE_UUID}.chat`,
    },
    history: {
      replaceState(state, title, url) {
        calls.push({ state, title, url });
      },
    },
  };

  const stripped = content.stripAtrisFragment(win);
  assert.equal(stripped, `#atris-mcp=${SAMPLE_UUID}.chat`);
  assert.deepEqual(calls, [{ state: null, title: '', url: '/app?hl=en' }]);

  const invalidWin = {
    location: { pathname: '/', search: '', hash: '#atris-mcp=bad-secret' },
    history: { replaceState: (s, t, u) => calls.push({ s, t, u }) },
  };
  assert.equal(content.stripAtrisFragment(invalidWin), '#atris-mcp=bad-secret');
  assert.equal(calls.length, 2);
});

test('buildFixedPrompt produces deterministic prompts for chat and worker', () => {
  const chatPrompt = content.buildFixedPrompt(SAMPLE_UUID.toUpperCase(), 'chat');
  assert.match(chatPrompt, /session_list/);
  assert.match(chatPrompt, /session_call/);
  assert.ok(chatPrompt.includes(SAMPLE_UUID));
  assert.match(chatPrompt, /chat_history/);
  assert.match(chatPrompt, /chat_send/);

  const workerPrompt = content.buildFixedPrompt(SAMPLE_UUID, 'worker');
  assert.match(workerPrompt, /session_list/);
  assert.match(workerPrompt, /session_call/);
  assert.ok(workerPrompt.includes(SAMPLE_UUID));
  assert.match(workerPrompt, /worker_next/);
  assert.match(workerPrompt, /worker_complete/);

  assert.throws(() => content.buildFixedPrompt('invalid-id', 'chat'));
  assert.throws(() => content.buildFixedPrompt(SAMPLE_UUID, 'admin'));
});

test('prefillComposer preserves existing drafts, prevents duplicates, and inserts into empty inputs', () => {
  const prompt = content.buildFixedPrompt(SAMPLE_UUID, 'chat');
  const events = [];
  class FakeEvent {
    constructor(type, opts) {
      this.type = type;
      this.opts = opts;
    }
  }
  const fakeWin = { InputEvent: FakeEvent, Event: FakeEvent };

  const draftTextarea = {
    tagName: 'TEXTAREA',
    value: 'My unsent message',
    focus() {},
    dispatchEvent(e) {
      events.push(e.type);
    },
  };
  const draftResult = content.prefillComposer(draftTextarea, prompt, fakeWin);
  assert.equal(draftResult.status, 'draft_preserved');
  assert.equal(draftTextarea.value, 'My unsent message');
  assert.equal(events.length, 0);

  const emptyTextarea = {
    tagName: 'TEXTAREA',
    value: '',
    focus() {},
    dispatchEvent(e) {
      events.push(e.type);
    },
  };
  const okResult = content.prefillComposer(emptyTextarea, prompt, fakeWin);
  assert.equal(okResult.status, 'prefilled');
  assert.equal(emptyTextarea.value, prompt);
  assert.deepEqual(events, ['input']);

  const dupResult = content.prefillComposer(emptyTextarea, prompt, fakeWin);
  assert.equal(dupResult.status, 'already_prefilled');
  assert.equal(events.length, 1);

  const emptyContentEditable = {
    tagName: 'DIV',
    isContentEditable: true,
    textContent: '',
    focus() {},
    dispatchEvent(e) {
      events.push(e.type);
    },
  };
  const ceResult = content.prefillComposer(emptyContentEditable, prompt, fakeWin);
  assert.equal(ceResult.status, 'prefilled');
  assert.equal(emptyContentEditable.textContent, prompt);
});

test('background controller binds tab, tracks conversation URL, and handles repeat wakeups', async () => {
  let now = 1_000_000;
  const mock = createChromeMock([
    { id: 10, windowId: 1, url: 'https://gemini.google.com/app' },
    { id: 20, windowId: 2, url: 'https://gemini.google.com/app' },
    { id: 30, windowId: 2, url: 'https://gemini.google.com/app' },
  ]);
  const controller = background.createController(mock.api, () => now);

  // 1. First launch binds tab 10.
  const first = await controller.registerLaunch(
    {
      provider: 'gemini',
      sessionId: SAMPLE_UUID,
      kind: 'chat',
      currentUrl: 'https://gemini.google.com/app',
    },
    { id: 10, windowId: 1 }
  );
  assert.equal(first.ok, true);
  assert.equal(first.action, 'show_confirmation');
  assert.equal(first.isRepeatWakeup, false);

  // 2. SPA navigates to resulting conversation URL; hash is stripped.
  const updated = await controller.updateBoundTabUrl(
    10,
    'https://gemini.google.com/app/conv-123#fragment'
  );
  assert.equal(updated, true);
  mock.tabs.get(10).url = 'https://gemini.google.com/app/conv-123';

  // 3. Repeat wakeup from a new launch tab 20 focuses bound tab 10 and preserves tab 20.
  const repeat = await controller.registerLaunch(
    {
      provider: 'gemini',
      sessionId: SAMPLE_UUID,
      kind: 'chat',
      currentUrl: 'https://gemini.google.com/app',
    },
    { id: 20, windowId: 2 }
  );
  assert.equal(repeat.ok, true);
  assert.equal(repeat.action, 'focused_bound_tab');
  assert.equal(repeat.boundTabId, 10);
  assert.equal(repeat.boundConversationUrl, 'https://gemini.google.com/app/conv-123');
  assert.deepEqual(mock.removedTabs, []);
  assert.equal(mock.sentMessages.length, 1);
  assert.equal(mock.sentMessages[0].tabId, 10);
  assert.equal(mock.sentMessages[0].msg.type, 'ATRIS_WAKEUP_CONFIRM');

  // Navigating the bound tab elsewhere must not move this session.
  await controller.updateBoundTabUrl(10,'https://gemini.google.com/app/unrelated?private=1');
  mock.tabs.get(10).url='https://gemini.google.com/app/unrelated';
  // 4. Bound tab 10 closes; conversationUrl is preserved for safe reopen.
  mock.tabs.delete(10);
  await controller.handleTabRemoved(10);

  // 5. Repeat wakeup from tab 30 navigates tab 30 to saved conversationUrl and queues pending wakeup.
  const reopen = await controller.registerLaunch(
    {
      provider: 'gemini',
      sessionId: SAMPLE_UUID,
      kind: 'worker',
      currentUrl: 'https://gemini.google.com/app',
    },
    { id: 30, windowId: 2 }
  );
  assert.equal(reopen.ok, true);
  assert.equal(reopen.action, 'navigating_to_bound');
  assert.equal(reopen.boundConversationUrl, 'https://gemini.google.com/app/conv-123');
  assert.equal(mock.tabs.get(30).url, 'https://gemini.google.com/app/conv-123');

  const consumed = await controller.consumePendingWakeup(30);
  assert.equal(consumed.ok, true);
  assert.equal(consumed.wakeup.sessionId, SAMPLE_UUID);
  assert.equal(consumed.wakeup.kind, 'worker');

  const consumedAgain = await controller.consumePendingWakeup(30);
  assert.equal(consumedAgain.wakeup, null);
});

test('extension scripts contain no external network calls or credential access', () => {
  const bgSource = readFileSync(join(__dirname, 'background.js'), 'utf8');
  const contentSource = readFileSync(join(__dirname, 'content.js'), 'utf8');
  const combined = `${bgSource}\n${contentSource}`;

  const forbidden = [
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /\bWebSocket\b/,
    /\bsendBeacon\b/,
    /document\.cookie/,
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
  ];
  for (const pattern of forbidden) {
    assert.equal(pattern.test(combined), false, `Forbidden pattern found: ${pattern}`);
  }
});
