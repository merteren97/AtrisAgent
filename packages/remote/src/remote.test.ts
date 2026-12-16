import assert from 'node:assert/strict';
import test from 'node:test';
import {
  budgetJsonArray,
  createPairing,
  decodePairing,
  encodePairing,
  EncryptedChannel,
  hasMobileCapability,
  MOBILE_V1_CAPABILITIES,
  parsePromptAttachments,
  redactPublicText,
  RemoteAgentCommands,
  RemoteClient,
  RemoteHost,
  sanitizePublicLabelKey,
  sanitizePublicToolName,
  stripAnsi,
  truncateUtf8,
  utf8ByteLength,
  type DeviceConnection,
  type MobileCapability,
  type MobileEffectivePermissionV1,
  type MobileThreadActivityV1,
  type MobileWorkerApprovalDecisionResultV1,
  type MobileWorkerApprovalsV1,
  type MobileWorkersSummaryV1,
  type SocketLike,
} from './index';

test('pairing rejects expired codes and unexpected relay addresses', () => {
  const pairing = createPairing('wss://agent.atrishub.com/remote/v1/ws');
  assert.deepEqual(decodePairing(encodePairing(pairing), pairing.relay), pairing);
  assert.throws(() => decodePairing(encodePairing(pairing), 'wss://other.example/remote/v1/ws'));
  assert.throws(() => decodePairing(encodePairing({ ...pairing, expiresAt: Date.now() - 1 }), pairing.relay));
  const expired = { ...pairing, expiresAt: Date.now() - 60_000 };
  assert.deepEqual(decodePairing(encodePairing(expired), pairing.relay, { allowExpired: true }), expired);
  assert.deepEqual(decodePairing(encodePairing(expired), undefined, { allowExpired: true }), expired);
  assert.throws(() => decodePairing(encodePairing(expired), 'wss://other.example/remote/v1/ws', { allowExpired: true }));
  assert.throws(() => createPairing('ws://public.example/remote/v1/ws'));
  assert.throws(() => createPairing('wss://user:password@public.example'));
});

test('encrypted channel rejects replay, tampering, wrong direction, and wrong pairing secret', async () => {
  const pairing = createPairing('ws://127.0.0.1/remote/v1/ws');
  const host = new EncryptedChannel(pairing.secret, 'session-a', 'host');
  const device = new EncryptedChannel(pairing.secret, 'session-a', 'device');
  const first = await device.seal({ prompt: 'private' });
  assert.ok(!first.data.includes('private'));
  assert.deepEqual(await host.open(first), { prompt: 'private' });
  await assert.rejects(host.open(first));
  await assert.rejects(device.open(first));
  const wrong = new EncryptedChannel(createPairing(pairing.relay).secret, 'session-a', 'host');
  await assert.rejects(wrong.open(first));
  const next = await device.seal({ prompt: 'next' });
  await assert.rejects(host.open({ ...next, sessionId: 'session-b' }));
  assert.deepEqual(await host.open(next), { prompt: 'next' });
  const anotherConnection = new EncryptedChannel(pairing.secret, 'session-a', 'host', 'fresh-endpoint-nonces');
  await assert.rejects(anotherConnection.open(next), 'Endpoint nonces isolate keys even if a relay reuses a session ID');
});

class MockSocket implements SocketLike {
  readyState = 0;
  sent: string[] = [];
  private listeners = new Map<string, Array<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event: any = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close', { code: 1000, reason: 'closed' });
  }
}

test('RemoteHost unexpected socket close preserves approved devices and passes close code', async () => {
  const pairing = createPairing('ws://127.0.0.1/remote/v1/ws');
  const initialApproved: DeviceConnection[] = Array.from({ length: 8 }, (_, idx) => ({
    id: `old-${idx}`,
    username: `phone-${idx}`,
    approved: true,
    online: false,
    deviceId: `dev-${idx}`,
  }));

  const socket = new MockSocket();
  const events: string[] = [];
  let latestDevices: DeviceConnection[] = [];
  let disconnectArgs: [number | undefined, string | undefined] | undefined;

  const host = new RemoteHost(
    pairing,
    async () => ({ ok: true }),
    devices => {
      events.push('changed');
      latestDevices = devices;
    },
    () => socket,
    (code, reason) => {
      events.push('disconnected');
      disconnectArgs = [code, reason];
    },
    initialApproved,
  );

  const connectPromise = host.connect('token-1');
  socket.readyState = 1;
  socket.emit('open');
  socket.emit('message', { data: JSON.stringify({ type: 'registered' }) });
  await connectPromise;

  // 8 offline approved devices should not block a new device from pairing.
  socket.emit('message', {
    data: JSON.stringify({ type: 'device', sessionId: 'new-session', username: 'new-phone', deviceId: 'dev-new' }),
  });
  assert.equal(
    socket.sent.some(msg => msg.includes('"type":"disconnect"') && msg.includes('new-session')),
    false,
  );

  // Unexpected close with code 4009 preserves approvedDevices and invokes disconnected BEFORE notify.
  socket.readyState = 3;
  socket.emit('close', { code: 4009, reason: 'replaced' });

  assert.deepEqual(disconnectArgs, [4009, 'replaced']);
  assert.deepEqual(events, ['disconnected', 'changed']);
  assert.equal(latestDevices.length, 8);
  assert.ok(latestDevices.every(d => d.approved && d.online === false));

  // Explicit disconnectDevice removes the revoked device.
  host.disconnectDevice('old-0');
  assert.equal(latestDevices.length, 7);
  assert.equal(latestDevices.some(d => d.id === 'old-0'), false);
});

test('RemoteClient.request supports custom timeoutMs and cleans up on close', async () => {
  const pairing = createPairing('ws://127.0.0.1/remote/v1/ws');
  const socket = new MockSocket();
  const client = new RemoteClient(() => socket);

  assert.equal(client.isSocketOpen(), false);

  const connectPromise = client.connect(pairing, 'tok', 'dev-1');
  socket.readyState = 1;
  socket.emit('open');
  const auth = JSON.parse(socket.sent[0]);
  assert.equal(auth.type, 'auth');

  socket.emit('message', { data: JSON.stringify({ type: 'ready', sessionId: 'sess-1' }) });
  await new Promise(resolve => setTimeout(resolve, 0));
  const hello = JSON.parse(socket.sent[1]);
  const hostNonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
  socket.emit('message', {
    data: JSON.stringify({ type: 'hello', sessionId: 'sess-1', deviceNonce: hello.deviceNonce, hostNonce }),
  });
  await connectPromise;

  assert.equal(client.isSocketOpen(), true);

  await assert.rejects(
    client.request('ping', {}, { timeoutMs: 20 }),
    /Desktop did not confirm the operation/,
  );

  const pendingOnClose = client.request('ping', {}, { timeoutMs: 10_000 });
  client.close();
  assert.equal(client.isSocketOpen(), false);
  await assert.rejects(pendingOnClose, /Connection lost; delivery is not confirmed/);
});

test('RemoteAgentCommands supports delivery modes, rejects invalid delivery, and preserves idempotency', async () => {
  const delivered: Array<{ id: string; delivery?: string }> = [];
  let shouldThrow = false;
  const commands = new RemoteAgentCommands({
    async deliver(command) {
      if (shouldThrow) throw new Error('transport error');
      delivered.push({ id: command.id, delivery: command.delivery });
      return 'delivered';
    },
  });

  for (const mode of ['auto', 'queue', 'steer'] as const) {
    const res = await commands.send({
      id: `cmd-${mode}`,
      workspaceId: 'ws-1',
      conversationId: 'conv-1',
      agentId: 'agent-1',
      text: `hello ${mode}`,
      delivery: mode,
    });
    assert.deepEqual(res, { status: 'delivered' });
  }
  assert.deepEqual(delivered, [
    { id: 'cmd-auto', delivery: 'auto' },
    { id: 'cmd-queue', delivery: 'queue' },
    { id: 'cmd-steer', delivery: 'steer' },
  ]);

  // Invalid delivery rejected
  const invalid = await commands.send({
    id: 'cmd-bad',
    workspaceId: 'ws-1',
    conversationId: 'conv-1',
    agentId: 'agent-1',
    text: 'hello',
    delivery: 'immediate',
  });
  assert.deepEqual(invalid, { status: 'rejected', reason: 'invalid' });

  // Same ID with different delivery is a conflict
  const conflict = await commands.send({
    id: 'cmd-steer',
    workspaceId: 'ws-1',
    conversationId: 'conv-1',
    agentId: 'agent-1',
    text: 'hello steer',
    delivery: 'queue',
  });
  assert.deepEqual(conflict, { status: 'rejected', reason: 'conflict' });

  // Unknown status is never auto-retried
  shouldThrow = true;
  const unknownRes = await commands.send({
    id: 'cmd-unknown',
    workspaceId: 'ws-1',
    conversationId: 'conv-1',
    agentId: 'agent-1',
    text: 'maybe',
    delivery: 'steer',
  });
  assert.deepEqual(unknownRes, { status: 'unknown' });
  shouldThrow = false;
  const replayUnknown = await commands.send({
    id: 'cmd-unknown',
    workspaceId: 'ws-1',
    conversationId: 'conv-1',
    agentId: 'agent-1',
    text: 'maybe',
    delivery: 'steer',
  });
  assert.deepEqual(replayUnknown, { status: 'unknown' });
});

test('mobile-types helpers strip ANSI, parse attachments, and budget/truncate UTF-8', () => {
  const ansi = '\x1b[32mStarting...\x1b[0m\r\x1b[36mProgress 50%\x1b[0m\rDone!\r\n\x1b]0;Title\x07Next line';
  assert.equal(stripAnsi(ansi), 'Done!\nNext line');

  const prompt = 'Fix the bug\n\nAttached files (2):\n- "index.ts": "src/index.ts"\n- "log.txt": "C:\\temp\\log.txt"';
  assert.deepEqual(parsePromptAttachments(prompt), {
    text: 'Fix the bug',
    attachments: [
      { name: 'index.ts', path: 'src/index.ts' },
      { name: 'log.txt', path: 'C:\\temp\\log.txt' },
    ],
  });
  assert.deepEqual(parsePromptAttachments('Plain prompt'), { text: 'Plain prompt', attachments: [] });

  assert.equal(utf8ByteLength('a€'), 4);
  assert.deepEqual(truncateUtf8('a€', 3), { text: 'a', truncated: true });
  assert.deepEqual(truncateUtf8('a€', 4), { text: 'a€', truncated: false });

  const items = ['alpha', 'bravo', 'charlie', 'delta'];
  const fromStart = budgetJsonArray(items, 20, false);
  assert.equal(fromStart.truncated, true);
  assert.ok(fromStart.byteLength <= 20);
  assert.deepEqual(fromStart.items, ['alpha', 'bravo']);

  const fromEnd = budgetJsonArray(items, 22, true);
  assert.equal(fromEnd.truncated, true);
  assert.ok(fromEnd.byteLength <= 22);
  assert.deepEqual(fromEnd.items, ['charlie', 'delta']);
});

test('mobile-types v1 capabilities, DTO shapes, and redactPublicText preserve backward compatibility', () => {
  const legacyCaps: MobileCapability[] = [
    'chatSnapshot',
    'steer',
    'swarm',
    'changes',
    'missionGraph',
    'planningBoard',
    'planChat',
    'planHandoff',
    'createConversation',
  ];
  assert.equal(legacyCaps.length, 9);
  assert.deepEqual(
    [...MOBILE_V1_CAPABILITIES],
    ['thread.activity.v1', 'workers.summary.v1', 'permissions.effective.v1', 'workers.approval.v1'],
  );

  const negotiated = [...legacyCaps, ...MOBILE_V1_CAPABILITIES];
  for (const cap of negotiated) {
    assert.equal(hasMobileCapability(negotiated, cap), true);
  }
  assert.equal(hasMobileCapability(legacyCaps, 'thread.activity.v1'), false);
  assert.equal(hasMobileCapability(undefined, 'workers.summary.v1'), false);
  assert.equal(hasMobileCapability(null, 'permissions.effective.v1'), false);

  const redacted = redactPublicText(
    '\x1b[31mcurl -H "Authorization: Bearer tok_super_secret" https://user:pw123@api.example.com api_key=sk-1234567890abcdef token: secret_val\x1b[0m',
    512,
  );
  assert.ok(!redacted.includes('tok_super_secret'));
  assert.ok(!redacted.includes('pw123'));
  assert.ok(!redacted.includes('sk-1234567890abcdef'));
  assert.ok(!redacted.includes('secret_val'));
  assert.ok(redacted.includes('Bearer [REDACTED]'));
  assert.ok(redacted.includes('https://user:[REDACTED]@api.example.com'));

  const activity: MobileThreadActivityV1 = {
    scope: 'manual',
    targetId: 'agent-1',
    items: [
      {
        id: 'act-1',
        sequence: 1,
        kind: 'read',
        labelKey: 'tool.read',
        labelParams: { target: 'app.ts' },
        target: 'app.ts',
        status: 'completed',
      },
    ],
  };
  assert.equal(activity.items[0].kind, 'read');

  const workers: MobileWorkersSummaryV1 = {
    scope: 'mission',
    targetId: 'mission-1',
    workers: [
      {
        id: 'w-1',
        name: 'Builder',
        role: 'builder',
        runtimeType: 'codex',
        modelDisplayName: 'GPT-5',
        origin: 'managed',
        authority: 'controlled',
        status: 'working',
        isolation: 'worktree',
        cleanedUp: false,
      },
    ],
  };
  assert.equal(workers.workers[0].origin, 'managed');

  const permission: MobileEffectivePermissionV1 = {
    scopeKey: 'manual:agent-1',
    runtimeType: 'codex',
    requestedMode: 'supervised',
    effectiveMode: 'supervised',
    enforcement: 'verified',
    files: 'workspace-write',
    commands: 'restricted',
    approvals: 'user',
    remoteApproval: true,
    limitations: [],
  };
  assert.equal(permission.remoteApproval, true);

  const approvals: MobileWorkerApprovalsV1 = {
    parentAgentId: 'agent-1',
    approvals: [
      {
        approvalId: 'apr-1',
        workerId: 'w-1',
        workerName: 'Builder',
        runtimeType: 'codex',
        workspaceId: 'ws-1',
        parentAgentId: 'agent-1',
        attemptId: 'att-1',
        policyRevision: 1,
        approvalType: 'command',
        summary: 'Run unit tests',
        requestedAt: '2026-12-16T00:00:00Z',
        expiresAt: '2026-12-16T00:05:00Z',
      },
    ],
  };
  assert.equal(approvals.approvals[0].approvalId, 'apr-1');

  const decisionResult: MobileWorkerApprovalDecisionResultV1 = {
    ok: true,
    approvalId: 'apr-1',
    decision: 'approved',
  };
  assert.equal(decisionResult.decision, 'approved');
});

test('redactPublicText redacts multiline PEM blocks, quoted JSON secrets, and boundary-spanning credentials before truncation', () => {
  const pemInput = [
    'Failed loading key:',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEA_SUPER_SECRET_LINE_1',
    'MIIEowIBAAKCAQEA_SUPER_SECRET_LINE_2',
    '-----END RSA PRIVATE KEY-----',
    'afterwards',
  ].join('\n');
  const redactedPem = redactPublicText(pemInput, 120);
  assert.equal(redactedPem.includes('SUPER_SECRET_LINE'), false);
  assert.equal(redactedPem.includes('BEGIN RSA PRIVATE KEY'), false);
  assert.equal(redactedPem, 'Failed loading key: [REDACTED] afterwards');

  // Unclosed truncated PEM header must redact through end-of-input rather than leaking lines.
  const unclosedPem = 'Key:\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE_LEAK_BODY';
  const redactedUnclosed = redactPublicText(unclosedPem, 240);
  assert.equal(redactedUnclosed.includes('LEAK_BODY'), false);
  assert.equal(redactedUnclosed, 'Key: [REDACTED]');

  // Quoted JSON secret values across multiline whitespace
  const jsonInput = `{
    "api_key": "json-secret-api-key-val",
    "api-key": "json-hyphen-key",
    "token": "json-tok-val",
    "secret": "json-sec-val",
    "password": "json-pw-val",
    "authorization": "Bearer json-auth-val",
    "access_token": "json-access-tok",
    "refresh-token": "json-refresh-tok",
    "note": "safe-value"
  }`;
  const redactedJson = redactPublicText(jsonInput, 512);
  for (const forbidden of [
    'json-secret-api-key-val',
    'json-hyphen-key',
    'json-tok-val',
    'json-sec-val',
    'json-pw-val',
    'json-auth-val',
    'json-access-tok',
    'json-refresh-tok',
  ]) {
    assert.equal(redactedJson.includes(forbidden), false, `Leaked JSON secret: ${forbidden}`);
  }
  assert.ok(redactedJson.includes('"note": "safe-value"'));

  // Synthetic credentials positioned right across the truncation boundary must be fully redacted BEFORE truncation.
  for (const synth of [
    'sk-proj1234567890abcdef',
    'ghp_1234567890abcdefghij',
    'gho_1234567890abcdefghij',
    'AIzaSyD1234567890abcdef',
    'xoxb-1234567890-abcdef',
    'Bearer boundary_bearer_secret_999',
  ]) {
    const prefix = 'p'.repeat(42);
    const bounded = redactPublicText(`${prefix} ${synth} tail`, 50);
    assert.equal(bounded.includes(synth.slice(0, 12)), false, `Partial credential leaked at boundary for ${synth}: ${bounded}`);
    assert.equal(bounded.includes(synth), false);
  }

  // Identifier validators
  assert.equal(sanitizePublicLabelKey('tool.command'), 'tool.command');
  assert.equal(sanitizePublicLabelKey('mission.turn_1-a'), 'mission.turn_1-a');
  assert.equal(sanitizePublicLabelKey('tool Bearer sk-1234567890'), 'tool.unknown');
  assert.equal(sanitizePublicLabelKey('x'.repeat(65)), 'tool.unknown');
  assert.equal(sanitizePublicLabelKey(undefined, 'tool.read'), 'tool.read');

  assert.equal(sanitizePublicToolName('mcp:github.search_code-v1'), 'mcp:github.search_code-v1');
  assert.equal(sanitizePublicToolName('bad tool Bearer secret'), undefined);
  assert.equal(sanitizePublicToolName('tool/../../secret'), undefined);
  assert.equal(sanitizePublicToolName('t'.repeat(65)), undefined);
});
