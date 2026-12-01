import assert from 'node:assert/strict';
import test from 'node:test';
import {
  budgetJsonArray,
  createPairing,
  decodePairing,
  encodePairing,
  EncryptedChannel,
  parsePromptAttachments,
  RemoteAgentCommands,
  RemoteClient,
  RemoteHost,
  stripAnsi,
  truncateUtf8,
  utf8ByteLength,
  type DeviceConnection,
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
