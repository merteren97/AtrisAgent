import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ManualOpenCodeV2Sessions,
  buildOpenCodeV2ConfigContent,
  openCodeChildEnvironment,
} from './manual-opencode-v2-session';

// 1. Env sanitization & config merge
{
  const env = openCodeChildEnvironment({
    ATRIS_RUNTIME_TOKEN: 'secret-token',
    ATRIS_PARENT_PID: '999',
    PORT: '4000',
    XDG_DATA_HOME: '/tmp/xdg-data',
    ANTHROPIC_API_KEY: 'sk-ant-test',
  });
  assert.equal(env.ATRIS_RUNTIME_TOKEN, undefined);
  assert.equal(env.ATRIS_PARENT_PID, undefined);
  assert.equal(env.PORT, undefined);
  assert.equal(env.XDG_DATA_HOME, '/tmp/xdg-data');
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-test');

  const merged = JSON.parse(
    buildOpenCodeV2ConfigContent(
      JSON.stringify({ theme: 'dark', mcp: { servers: { existing: { type: 'local', command: ['echo'] } } } }),
      { script: '/tmp/bridge.mjs' },
      { atris_chrome_devtools: { command: process.execPath, args: ['chrome-devtools-mcp.js', '--autoConnect'] } },
    )!,
  );
  assert.equal(merged.theme, 'dark');
  assert.deepEqual(merged.mcp.servers.existing, { type: 'local', command: ['echo'] });
  assert.equal(merged.mcp.servers.atris_workspace.type, 'local');
  assert.deepEqual(merged.mcp.servers.atris_workspace.command, [process.execPath, '/tmp/bridge.mjs']);
  assert.equal(merged.mcp.servers.atris_workspace.disabled, false);
  assert.equal(merged.mcp.servers.atris_workspace.codemode, false);
  assert.deepEqual(merged.mcp.servers.atris_chrome_devtools, {
    type: 'local',
    command: [process.execPath, 'chrome-devtools-mcp.js', '--autoConnect'],
    disabled: false,
    codemode: false,
  });

  const browserOnly = JSON.parse(
    buildOpenCodeV2ConfigContent(
      undefined,
      undefined,
      { atris_chrome_devtools: { command: process.execPath, args: ['chrome-devtools-mcp.js', '--autoConnect'] } },
    )!,
  );
  assert.equal(browserOnly.mcp.servers.atris_workspace, undefined);
  assert.equal(browserOnly.mcp.servers.atris_chrome_devtools.disabled, false);

  const withPermission = JSON.parse(
    buildOpenCodeV2ConfigContent(
      undefined,
      { script: '/tmp/bridge.mjs' },
      undefined,
      { '*': 'allow', bash: { '*': 'allow', 'sudo *': 'deny' }, external_directory: 'deny' },
    )!,
  );
  assert.equal(withPermission.permission['*'], 'allow');
  assert.equal(withPermission.permission.bash['sudo *'], 'deny');
  assert.equal(withPermission.permission.external_directory, 'deny');
  assert.equal(withPermission.mcp.servers.atris_workspace.disabled, false);
}

// 2. Mock OpenCode v2 HTTP+SSE server script
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-opencode-v2-test-'));
const dataDir = path.join(root, 'data');
const cwd = path.join(root, 'workspace');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(cwd, { recursive: true });

const mockServerScript = path.join(root, 'mock-opencode-v2.cjs');
const stateLogFile = path.join(root, 'server-state.jsonl');
const snapshotFile = path.join(root, 'snapshot-messages.json');

fs.writeFileSync(
  mockServerScript,
  `
const http = require('node:http');
const fs = require('node:fs');

const args = process.argv.slice(2);
if (args[0] !== 'serve') process.exit(2);
const host = args[args.indexOf('--hostname') + 1] || '127.0.0.1';
const port = Number(args[args.indexOf('--port') + 1]);
const expectedAuth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_SERVER_PASSWORD).toString('base64');
const logFile = ${JSON.stringify(stateLogFile)};
const snapFile = ${JSON.stringify(snapshotFile)};
const record = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');

let sessionId = 'ses_v2_initial_123';
let sseClients = new Set();
const inbox = [];
const permissionReplies = [];
let pendingPermissionsSnapshot = [];
let delayNextPermissionsGetMs = 0;
let failNextPermissionsGet = false;
let emitReplayOnNextSseConnect = [];
const readSnapshots = () => {
  try { return JSON.parse(fs.readFileSync(snapFile, 'utf8')); } catch { return []; }
};

function emit(type, data) {
  const frame = 'data: ' + JSON.stringify({ type, data }) + '\\n\\n';
  for (const res of sseClients) res.write(frame);
}

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.writeHead(401).end('Unauthorized');
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.4.2' }));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/event') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\\n\\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    if (emitReplayOnNextSseConnect.length > 0) {
      const toEmit = emitReplayOnNextSseConnect.splice(0);
      setTimeout(() => {
        for (const item of toEmit) {
          emit(item.type, item.data);
        }
      }, 20);
    }
    return;
  }

  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const parsed = body ? JSON.parse(body) : {};
    if (req.method === 'POST' && pathname === '/api/session') {
      record({ op: 'create_session', body: parsed, config: process.env.OPENCODE_CONFIG_CONTENT, atrisToken: process.env.ATRIS_CONTROL_PLANE_TOKEN });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: sessionId } }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/session/' + sessionId) {
      record({ op: 'get_session', sessionId });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: sessionId } }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/session/' + sessionId + '/message') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: readSnapshots(), cursor: null }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/session/' + sessionId + '/inbox') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: inbox }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/session/' + sessionId + '/permission') {
      const sendPermissions = () => {
        record({ op: 'get_permissions', sessionId });
        if (failNextPermissionsGet) {
          failNextPermissionsGet = false;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'temporary failure' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: pendingPermissionsSnapshot }));
      };
      if (delayNextPermissionsGetMs > 0) {
        const delay = delayNextPermissionsGetMs;
        delayNextPermissionsGetMs = 0;
        setTimeout(sendPermissions, delay);
      } else {
        sendPermissions();
      }
      return;
    }
    if (req.method === 'POST' && pathname === '/api/session/' + sessionId + '/model') {
      record({ op: 'switch_model', body: parsed });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && pathname === '/api/session/' + sessionId + '/prompt') {
      record({ op: 'prompt', body: parsed });
      if (parsed.text === '__trigger_sse_flow__') {
        emit('session.execution.started', { sessionID: sessionId });
        emit('session.text.delta', { sessionID: sessionId, messageID: 'msg_1', delta: 'Hello ' });
        emit('session.text.delta', { sessionID: sessionId, messageID: 'msg_1', delta: 'v2!' });
        emit('session.tool.called', { sessionID: sessionId, id: 'tool_1', tool: 'write_file', input: { file_path: 'src/app.ts' } });
        emit('file.edited', { sessionID: sessionId, file: 'src/other.ts' });
        emit('session.execution.succeeded', { sessionID: sessionId });
      } else if (parsed.text === '__trigger_turn_1_no_id__') {
        emit('session.execution.started', { sessionID: sessionId });
        emit('session.text.delta', { sessionID: sessionId, delta: 'Turn 1 reply' });
        emit('session.execution.succeeded', { sessionID: sessionId });
      } else if (parsed.text === '__trigger_turn_2_no_id__') {
        emit('session.execution.started', { sessionID: sessionId });
        emit('session.text.delta', { sessionID: sessionId, delta: 'Turn 2 reply' });
        emit('session.execution.succeeded', { sessionID: sessionId });
      } else if (parsed.text === '__seed_snapshot_tools__') {
        const seeded = [
          {
            info: { id: 'msg_snap_tools', role: 'assistant' },
            parts: [
              {
                type: 'tool',
                id: 'part_tool_1',
                tool: 'read_file',
                state: {
                  status: 'completed',
                  input: { filePath: '/abs/private/src/server.ts', secret: 'PRIVATE_RAW_INPUT' },
                  output: 'PRIVATE_RAW_OUTPUT',
                },
              },
              {
                type: 'tool',
                id: 'part_tool_2',
                tool: 'bash',
                state: {
                  status: 'error',
                  title: 'demo --password PRIVATE_ARG',
                  input: { command: 'demo --password PRIVATE_ARG Authorization: Bearer super_secret_token_999' },
                },
              },
              { type: 'text', text: 'Hydrated reply' },
            ],
          },
          {
            info: { id: 'msg_snap_tool_only', role: 'assistant' },
            parts: [
              {
                type: 'tool',
                id: 'part_tool_3',
                tool: 'update_plan',
                state: { status: 'completed', input: { steps: [{ title: 'PRIVATE_PLAN', status: 'done' }] } },
              },
            ],
          },
        ];
        fs.writeFileSync(snapFile, JSON.stringify(seeded));
      } else if (parsed.text === '__trigger_hydrated_delta__') {
        emit('session.execution.started', { sessionID: sessionId });
        emit('session.text.delta', { sessionID: sessionId, messageID: 'msg_snap_tools', delta: ' continued with Bearer ' });
        emit('session.text.delta', { sessionID: sessionId, messageID: 'msg_snap_tools', delta: 'abc12345' });
      } else if (parsed.text === '__trigger_tool_only_update__') {
        emit('session.message.updated', {
          sessionID: sessionId,
          message: {
            info: { id: 'msg_snap_tools', role: 'assistant' },
            parts: [
              {
                type: 'tool',
                id: 'part_tool_4',
                tool: 'read_file',
                state: { status: 'completed', input: { filePath: 'src/next.ts' } },
              },
            ],
          },
        });
      } else if (parsed.text === '__trigger_permission__') {
        emit('permission.asked', { sessionID: sessionId, id: 'perm_1', action: 'bash', message: 'Run npm test?' });
      } else if (parsed.text === '__trigger_permission_2__') {
        emit('permission.asked', { sessionID: sessionId, id: 'perm_2', action: 'edit', message: 'Edit file?' });
      } else if (parsed.text === '__trigger_reconnect_hydrated_permission__') {
        pendingPermissionsSnapshot = [{ id: 'perm_reconnect_1', action: 'bash', message: 'Pre-existing permission across reconnect' }];
        for (const client of [...sseClients]) {
          client.end();
        }
      } else if (parsed.text === '__trigger_permission_3_live__') {
        emit('permission.asked', { sessionID: sessionId, id: 'perm_reconnect_1', action: 'bash', message: 'Replayed pre-existing permission' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_3_live', action: 'edit', message: 'Fresh live permission after reconnect' });
      } else if (parsed.text === '__trigger_reconnect_race__') {
        pendingPermissionsSnapshot = [{ id: 'perm_race_hydrated', action: 'edit', path: 'src/old.ts', message: 'Pre-existing edit across slow reconnect' }];
        delayNextPermissionsGetMs = 250;
        emitReplayOnNextSseConnect = [
          { type: 'permission.asked', data: { sessionID: sessionId, id: 'perm_race_hydrated', action: 'edit', path: 'src/old.ts', message: 'Replayed BEFORE hydration finishes' } },
          { type: 'permission.asked', data: { sessionID: sessionId, id: 'perm_race_new_safe', action: 'edit', path: 'src/new.ts', message: 'Brand new safe edit during reconnect' } },
        ];
        for (const client of [...sseClients]) {
          client.end();
        }
      } else if (parsed.text === '__trigger_reconnect_fail_closed__') {
        pendingPermissionsSnapshot = [];
        delayNextPermissionsGetMs = 150;
        failNextPermissionsGet = true;
        emitReplayOnNextSseConnect = [
          { type: 'permission.asked', data: { sessionID: sessionId, id: 'perm_fail_closed', action: 'edit', path: 'src/during-failed-hydration.ts', message: 'Edit during failed hydration' } },
        ];
        for (const client of [...sseClients]) {
          client.end();
        }
      } else if (parsed.text === '__trigger_p1_10_safety__') {
        emit('permission.asked', { sessionID: sessionId, id: 'perm_safe_edit', permission: 'edit', patterns: ['src/safe.ts'], metadata: { filePath: 'src/safe.ts' }, title: 'Edit src/safe.ts' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_safe_cmd', permission: 'bash', command: 'npm test', title: 'Run npm test' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_env_edit', permission: 'edit', patterns: ['.env'], metadata: { filePath: '.env' }, title: 'Edit .env' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_rm_rf', permission: 'bash', command: 'rm -rf ./src', title: 'Delete src' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_git_cfg', permission: 'edit', path: '.git/config', title: 'Edit .git/config' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_ssh_key', permission: 'read', path: 'keys/id_rsa', title: 'Read id_rsa' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_traversal', permission: 'edit', path: '../outside.ts', title: 'Edit outside workspace' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_sudo', permission: 'bash', command: 'sudo ls', title: 'Run sudo' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_chain', permission: 'bash', command: 'echo ok && whoami', title: 'Chained command' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_pwsh_rm', permission: 'bash', command: 'Remove-Item -Recurse -Force ./build', title: 'PowerShell remove' });
        emit('permission.asked', { sessionID: sessionId, id: 'perm_webfetch', permission: 'webfetch', title: 'Fetch external URL' });
      } else if (parsed.text === '__trigger_form__') {
        emit('form.created', {
          form: {
            id: 'form_1',
            sessionID: sessionId,
            title: 'Deploy',
            fields: [
              { key: 'env', type: 'string', title: 'Environment', options: [{ value: 'prod', label: 'Production' }] },
            ],
          },
        });
      } else {
        const item = { id: 'inb_1', text: parsed.text, delivery: parsed.delivery || 'queue', createdAt: Date.now() };
        inbox.push(item);
        emit('session.inbox.enqueued', { sessionID: sessionId, item });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'PATCH' && pathname.startsWith('/api/session/' + sessionId + '/inbox/')) {
      const inboxId = pathname.split('/').pop();
      record({ op: 'steer_inbox', inboxId, body: parsed });
      const item = inbox.find((i) => i.id === inboxId);
      if (item) item.delivery = parsed.delivery;
      emit('session.inbox.delivery.changed', { sessionID: sessionId, id: inboxId, delivery: parsed.delivery });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'DELETE' && pathname.startsWith('/api/session/' + sessionId + '/inbox/')) {
      const inboxId = pathname.split('/').pop();
      record({ op: 'cancel_inbox', inboxId });
      emit('session.inbox.cancelled', { sessionID: sessionId, id: inboxId });
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'POST' && pathname.includes('/permission/') && pathname.endsWith('/reply')) {
      const requestId = pathname.split('/')[5];
      permissionReplies.push({ requestId, body: parsed });
      record({ op: 'permission_reply', requestId, body: parsed });
      emit('permission.replied', { sessionID: sessionId, id: requestId });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && pathname.includes('/form/') && pathname.endsWith('/reply')) {
      const formId = pathname.split('/')[5];
      record({ op: 'form_reply', formId, body: parsed });
      emit('form.replied', { sessionID: sessionId, id: formId });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end('Not Found');
  });
});

server.listen(port, host);
`,
);

// Helper executable wrapper that runs mockServerScript with node
const fakeOpenCode = process.platform === 'win32'
  ? path.join(root, 'opencode.cmd')
  : path.join(root, 'opencode');
if (process.platform === 'win32') {
  fs.writeFileSync(fakeOpenCode, `@echo off\r\n"${process.execPath}" "${mockServerScript}" %*\r\n`);
} else {
  fs.writeFileSync(fakeOpenCode, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockServerScript}" "$@"\n`, { mode: 0o755 });
}

const sessions = new ManualOpenCodeV2Sessions();
const agentId = '11111111-1111-4111-8111-111111111111';

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

try {
  const endpoint = await sessions.create(agentId, {
    agentId,
    dataDir,
    executable: fakeOpenCode,
    cwd,
    env: { XDG_DATA_HOME: path.join(root, 'xdg') },
    model: 'openai/gpt-5',
    reasoning: 'medium',
    coordination: { endpoint: 'http://127.0.0.1:4444', script: '/tmp/coord.mjs', token: 'coord-tok' },
    startupTimeoutMs: 10_000,
  });

  assert.equal(endpoint.sessionId, 'ses_v2_initial_123');
  assert.ok(endpoint.url.startsWith('http://127.0.0.1:'));
  assert.ok(endpoint.password.length >= 20);

  // Duplicate-launch 409 guard
  await assert.rejects(
    sessions.create(agentId, {
      agentId,
      dataDir,
      executable: fakeOpenCode,
      cwd,
      env: {},
    }),
    (err: any) => err.status === 409,
  );

  const session = sessions.get(agentId)!;
  assert.equal(session.activity().state, 'ready');
  assert.deepEqual(session.autoApprove(), { available: true, enabled: false });

  // History file persisted atomically with sessionId
  const historyPath = path.join(dataDir, 'manual-sessions', agentId, 'opencode-history.json');
  const savedHistory = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
  assert.equal(savedHistory.sessionId, 'ses_v2_initial_123');

  // SSE messages, activity, and file touches
  await session.sendPrompt('__trigger_sse_flow__', 'queue');
  await waitFor(
    () => session.activity().state === 'completed' && session.messages().messages.some((m) => m.text === 'Hello v2!'),
    'SSE text delta and completion',
  );

  const fileEventsPath = path.join(dataDir, 'manual-sessions', agentId, 'opencode-file-events.jsonl');
  await waitFor(() => fs.existsSync(fileEventsPath), 'file events log');
  const fileEventsRaw = fs.readFileSync(fileEventsPath, 'utf8');
  assert.ok(fileEventsRaw.includes('src/app.ts'));
  assert.ok(fileEventsRaw.includes('src/other.ts'));

  // Auto-approve toggle applies ONLY to future permission requests (never retroactively approves pending ones)
  await session.sendPrompt('__trigger_permission__');
  await waitFor(() => session.activity().state === 'attention' && session.activity().attentionKind === 'approval', 'permission attention');
  session.setAutoApprove(true);
  assert.equal(session.autoApprove().enabled, true);
  await session.sendPrompt('__trigger_permission_2__');
  await waitFor(
    () => fs.readFileSync(stateLogFile, 'utf8').includes('"requestId":"perm_2"'),
    'auto-approve reply for future permission',
  );
  const logAfterToggle = fs.readFileSync(stateLogFile, 'utf8');
  assert.ok(!logAfterToggle.includes('"requestId":"perm_1"'), 'pending permission perm_1 must NOT be retroactively auto-approved');
  assert.equal(session.activity().state, 'attention', 'pending permission perm_1 still awaits explicit user decision');
  assert.equal(session.activity().attentionKind, 'approval');

  // Explicit user decision resolves perm_1 and returns the session to idle
  const userReplyRes = await fetch(`${endpoint.url}/api/session/${endpoint.sessionId}/permission/perm_1/reply`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`opencode:${endpoint.password}`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ decision: 'once' }),
  });
  assert.equal(userReplyRes.status, 200);
  await waitFor(() => session.activity().state !== 'attention', 'explicit user permission reply clears perm_1');

  // Live model switch
  await session.switchModel('anthropic/claude-sonnet-4-6', 'high');
  assert.ok(fs.readFileSync(stateLogFile, 'utf8').includes('"providerID":"anthropic","id":"claude-sonnet-4-6","variant":"high"'));

  // Form questions & reply
  await session.sendPrompt('__trigger_form__');
  await waitFor(() => session.pendingQuestions().length === 1, 'form question');
  assert.equal(session.activity().attentionKind, 'question');
  await session.replyQuestion('form_1', [['Production']]);
  assert.equal(session.pendingQuestions().length, 0);
  assert.ok(fs.readFileSync(stateLogFile, 'utf8').includes('"env":"prod"'));

  // Native inbox list, steer, cancel, and try-send-first (auto)
  const autoIdleRes = await session.sendPrompt('__trigger_sse_flow__');
  assert.equal(autoIdleRes.queued, false, 'auto delivery when idle does not queue');
  await waitFor(() => session.activity().state === 'completed', 'auto idle turn completed');

  const explicitQueueRes = await session.sendPrompt('Queued follow-up', 'queue');
  assert.equal(explicitQueueRes.queued, true, 'explicit queue delivery reports queued=true');
  await waitFor(() => session.inbox().length === 1, 'inbox item enqueued');
  assert.equal(session.inbox()[0].delivery, 'queue');
  await session.steerInbox('inb_1');
  assert.equal(session.inbox()[0].delivery, 'steer');
  await session.cancelInbox('inb_1');
  await waitFor(() => session.inbox().length === 0, 'inbox item cancelled');

  // SSE messages without messageID across 2 turns must not overwrite Turn 1
  await session.sendPrompt('__trigger_turn_1_no_id__', 'queue');
  await waitFor(() => session.messages().messages.some((m) => m.text === 'Turn 1 reply'), 'Turn 1 reply');
  await session.sendPrompt('__trigger_turn_2_no_id__', 'queue');
  await waitFor(() => session.messages().messages.some((m) => m.text === 'Turn 2 reply'), 'Turn 2 reply');
  assert.ok(session.messages().messages.some((m) => m.text === 'Turn 1 reply'), 'Turn 1 reply preserved after Turn 2');

  // Close and verify restart resume via opencode-history.json + model re-applied + snapshot tool hydration
  await session.sendPrompt('__seed_snapshot_tools__', 'queue');
  await sessions.closeAll();
  const resumed = await sessions.create(agentId, {
    agentId,
    dataDir,
    executable: fakeOpenCode,
    cwd,
    env: {},
    model: 'openai/gpt-5-mini',
    reasoning: 'low',
    startupTimeoutMs: 10_000,
  });
  assert.equal(resumed.sessionId, 'ses_v2_initial_123');
  const logAfterResume = fs.readFileSync(stateLogFile, 'utf8');
  assert.ok(logAfterResume.includes('"op":"get_session"'));
  assert.ok(logAfterResume.includes('"providerID":"openai","id":"gpt-5-mini","variant":"low"'));

  const resumedSession = sessions.get(agentId)!;
  const hydratedMsg = resumedSession.messages().messages.find((m) => m.id === 'ses_v2_initial_123:msg_snap_tools');
  assert.ok(hydratedMsg);
  assert.equal(hydratedMsg.text, 'Hydrated reply');
  assert.equal(hydratedMsg.tools?.length, 2);
  assert.equal(hydratedMsg.tools?.[0].toolKind, 'read');
  assert.equal(hydratedMsg.tools?.[0].summary, 'Read server.ts');
  assert.equal(hydratedMsg.tools?.[0].target, 'server.ts');
  assert.equal(hydratedMsg.tools?.[0].status, 'completed');
  assert.equal(hydratedMsg.tools?.[1].toolKind, 'command');
  assert.equal(hydratedMsg.tools?.[1].summary, 'Run command');
  assert.equal(hydratedMsg.tools?.[1].status, 'failed');
  assert.ok(!hydratedMsg.tools?.[1].summary.includes('super_secret_token_999'));
  assert.ok(!hydratedMsg.tools?.[1].summary.includes('PRIVATE_ARG'));

  const hydratedToolOnly = resumedSession.messages().messages.find((m) => m.id === 'ses_v2_initial_123:msg_snap_tool_only');
  assert.ok(hydratedToolOnly);
  assert.equal(hydratedToolOnly.tools?.length, 1);
  assert.equal(hydratedToolOnly.tools?.[0].toolKind, 'plan');
  assert.equal(hydratedToolOnly.tools?.[0].summary, 'Updated steps (1/1 done)');
  assert.ok(!JSON.stringify(resumedSession.messages()).includes('PRIVATE_'));

  // Streaming text deltas onto a hydrated message must preserve tools, append to hydrated text, and redact split Bearer tokens
  await resumedSession.sendPrompt('__trigger_hydrated_delta__', 'queue');
  await waitFor(
    () => {
      const m = resumedSession.messages().messages.find((msg) => msg.id === 'ses_v2_initial_123:msg_snap_tools');
      return Boolean(m && m.text.includes('continued with Bearer [REDACTED]'));
    },
    'hydrated message delta preserves tools and redacts split bearer token',
  );
  const afterDelta = resumedSession.messages().messages.find((msg) => msg.id === 'ses_v2_initial_123:msg_snap_tools')!;
  assert.equal(afterDelta.text, 'Hydrated reply continued with Bearer [REDACTED]');
  assert.equal(afterDelta.tools?.length, 2, 'Hydrated tools must survive subsequent streaming text deltas');
  assert.ok(!JSON.stringify(afterDelta).includes('abc12345'));

  // Tool-only message.updated snapshot must not wipe accumulated text
  await resumedSession.sendPrompt('__trigger_tool_only_update__', 'queue');
  await waitFor(
    () => {
      const m = resumedSession.messages().messages.find((msg) => msg.id === 'ses_v2_initial_123:msg_snap_tools');
      return Boolean(m && m.tools?.some((t) => t.id.endsWith('part_tool_4')));
    },
    'tool-only snapshot update preserves text',
  );
  const afterToolUpdate = resumedSession.messages().messages.find((msg) => msg.id === 'ses_v2_initial_123:msg_snap_tools')!;
  assert.equal(afterToolUpdate.text, 'Hydrated reply continued with Bearer [REDACTED]');

  // Reconnect hydration with autoApproveEnabled === true must NEVER retroactively auto-approve hydrated permissions
  resumedSession.setAutoApprove(true);
  assert.equal(resumedSession.autoApprove().enabled, true);
  const getPermCountBefore = (fs.readFileSync(stateLogFile, 'utf8').match(/"op":"get_permissions"/g) || []).length;
  await resumedSession.sendPrompt('__trigger_reconnect_hydrated_permission__', 'queue');
  await waitFor(
    () => (fs.readFileSync(stateLogFile, 'utf8').match(/"op":"get_permissions"/g) || []).length > getPermCountBefore
      && resumedSession.activity().state === 'attention',
    'reconnect hydration populates pending permission',
  );
  assert.equal(resumedSession.activity().attentionKind, 'approval');
  assert.match(resumedSession.activity().attentionPreview || '', /Pre-existing permission across reconnect/);

  // Wait for SSE reconnect + replay of perm_reconnect_1 and fresh perm_3_live
  await new Promise((r) => setTimeout(r, 650));
  await resumedSession.sendPrompt('__trigger_permission_3_live__', 'queue');
  await waitFor(
    () => fs.readFileSync(stateLogFile, 'utf8').includes('"requestId":"perm_3_live"'),
    'fresh post-reconnect permission is auto-approved',
  );
  const logAfterReconnect = fs.readFileSync(stateLogFile, 'utf8');
  assert.ok(!logAfterReconnect.includes('"requestId":"perm_reconnect_1"'), 'Hydrated pre-existing permission must NEVER be auto-approved across reconnect');
  assert.equal(resumedSession.activity().state, 'attention');
  assert.equal(resumedSession.activity().attentionKind, 'approval');

  // Clear perm_reconnect_1 via explicit user reply before testing P1-05 race & P1-10 safety
  const clearReconnectRes = await fetch(`${resumed.url}/api/session/${resumed.sessionId}/permission/perm_reconnect_1/reply`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`opencode:${resumed.password}`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ decision: 'once' }),
  });
  assert.equal(clearReconnectRes.status, 200);
  await waitFor(() => resumedSession.activity().state !== 'attention', 'clearing perm_reconnect_1');

  // P1-05: SSE permission.asked arriving BEFORE reconnect hydration resolves must buffer and NOT auto-approve hydrated IDs
  const raceGetCountBefore = (fs.readFileSync(stateLogFile, 'utf8').match(/"op":"get_permissions"/g) || []).length;
  await resumedSession.sendPrompt('__trigger_reconnect_race__', 'queue');
  await waitFor(
    () => (fs.readFileSync(stateLogFile, 'utf8').match(/"op":"get_permissions"/g) || []).length > raceGetCountBefore
      && fs.readFileSync(stateLogFile, 'utf8').includes('"requestId":"perm_race_new_safe"'),
    'P1-05 reconnect race hydration + buffered drain completes',
  );
  const logAfterRace = fs.readFileSync(stateLogFile, 'utf8');
  assert.ok(!logAfterRace.includes('"requestId":"perm_race_hydrated"'), 'Replayed permission arriving before hydration finishes must NOT be auto-approved');
  assert.equal(resumedSession.activity().state, 'attention', 'Replayed pre-existing permission remains pending for manual user decision');

  // Clear perm_race_hydrated before fail-closed hydration test
  await fetch(`${resumed.url}/api/session/${resumed.sessionId}/permission/perm_race_hydrated/reply`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`opencode:${resumed.password}`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ decision: 'once' }),
  });
  await waitFor(() => resumedSession.activity().state !== 'attention', 'clearing perm_race_hydrated');

  // P1-05: If reconnect hydration fails, buffered permissions MUST fail closed (manual decision only)
  const failGetCountBefore = (fs.readFileSync(stateLogFile, 'utf8').match(/"op":"get_permissions"/g) || []).length;
  await resumedSession.sendPrompt('__trigger_reconnect_fail_closed__', 'queue');
  await waitFor(
    () => (fs.readFileSync(stateLogFile, 'utf8').match(/"op":"get_permissions"/g) || []).length > failGetCountBefore
      && resumedSession.activity().state === 'attention',
    'P1-05 failed hydration holds buffered permissions for manual decision',
  );
  const logAfterFailedHydration = fs.readFileSync(stateLogFile, 'utf8');
  assert.ok(!logAfterFailedHydration.includes('"requestId":"perm_fail_closed"'), 'Failed hydration must fail closed and NOT auto-approve buffered permissions');

  await fetch(`${resumed.url}/api/session/${resumed.sessionId}/permission/perm_fail_closed/reply`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`opencode:${resumed.password}`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ decision: 'once' }),
  });
  await waitFor(() => resumedSession.activity().state !== 'attention', 'clearing perm_fail_closed');

  // P1-05 / P1-10: Auto-safe auto-approves ONLY safe workspace file actions while holding ALL shell commands & sensitive files for manual user approval
  await resumedSession.sendPrompt('__trigger_p1_10_safety__', 'queue');
  await waitFor(
    () => fs.readFileSync(stateLogFile, 'utf8').includes('"requestId":"perm_safe_edit"'),
    'P1-05 safe workspace file edit is auto-approved',
  );
  await new Promise((r) => setTimeout(r, 120));
  const logAfterSafety = fs.readFileSync(stateLogFile, 'utf8');
  for (const blockedId of [
    'perm_safe_cmd',
    'perm_env_edit',
    'perm_rm_rf',
    'perm_git_cfg',
    'perm_ssh_key',
    'perm_traversal',
    'perm_sudo',
    'perm_chain',
    'perm_pwsh_rm',
    'perm_webfetch',
  ]) {
    assert.ok(!logAfterSafety.includes(`"requestId":"${blockedId}"`), `P1-05 must hold ${blockedId} for manual user approval`);
  }
  assert.equal(resumedSession.activity().state, 'attention', 'Blocked sensitive/dangerous requests keep session in attention for manual approval');
  assert.equal(resumedSession.activity().attentionKind, 'approval');

  // Regression: empty scalar text falls back to parts; form.replied unwraps data.form; permission.replied accepts requestID/permissionID; hydrate prunes stale permissions
  {
    const session = resumedSession as any;
    session.ingestMessagesSnapshot([{
      id: 'msg_empty_scalar',
      role: 'assistant',
      text: '',
      parts: [{ type: 'text', text: 'From parts fallback' }],
    }]);
    assert.equal(session.messageMap.get(`${resumed.sessionId}:msg_empty_scalar`)?.text, 'From parts fallback');

    session.handleEvent({
      type: 'form.created',
      data: { form: { id: 'frm_unwrap', sessionID: resumed.sessionId, title: 'Q', fields: [{ key: 'a', title: 'A?', type: 'string' }] } },
    });
    assert.equal(session.pendingForms.has('frm_unwrap'), true);
    session.handleEvent({ type: 'form.replied', data: { form: { id: 'frm_unwrap', sessionID: resumed.sessionId } } });
    assert.equal(session.pendingForms.has('frm_unwrap'), false);

    session.pendingPermissions.set('perm_stale', { id: 'perm_stale', action: 'edit' });
    session.hydratePendingPermissions([{ id: 'perm_live', action: 'read' }]);
    assert.equal(session.pendingPermissions.has('perm_stale'), false);
    assert.equal(session.pendingPermissions.has('perm_live'), true);
    session.handleEvent({ type: 'permission.replied', data: { requestID: 'perm_live' } });
    assert.equal(session.pendingPermissions.has('perm_live'), false);

    // Ephemeral stream key preserved when snapshot only ingests a user message
    session.ephemeralStreamKeys.add(`${resumed.sessionId}:stream:99`);
    session.messageMap.set(`${resumed.sessionId}:stream:99`, { id: `${resumed.sessionId}:stream:99`, role: 'assistant', text: 'streaming...' });
    const resUserOnly = session.ingestMessagesSnapshot([{ id: 'msg_user_only', role: 'user', text: 'hello' }]);
    assert.equal(resUserOnly.ingestedAssistant, false);
  }

  console.log('OpenCode v2 managed session unit tests passed.');
} finally {
  await sessions.closeAll();
  fs.rmSync(root, { recursive: true, force: true });
}
