import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createMobileRelay } from './relay';
import { createPairing, RemoteClient, RemoteHost, type DeviceConnection, type SocketLike } from '../../../packages/remote/src/index';

const factory = (url: string) => new WebSocket(url) as unknown as SocketLike;
test('real relay requires the same account, encrypted pairing proof, approval, and revocation', async () => {
  const relay = createMobileRelay({ authorize: async token => {
    if (token === 'owner') return { id: 'owner-id', username: 'owner' };
    if (token === 'other') return { id: 'other-id', username: 'other' };
    throw new Error('invalid');
  } });
  relay.server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => relay.server.once('listening', resolve));
  const url = `ws://127.0.0.1:${(relay.server.address() as AddressInfo).port}/remote/v1/ws`;
  const pairing = createPairing(url);
  let devices: DeviceConnection[] = [];
  let writes = 0;
  const host = new RemoteHost(pairing, async method => { if (method === 'session') return { connected: true }; writes++; return { accepted: true }; }, next => { devices = next; }, factory);
  const client = new RemoteClient(factory);
  const other = new RemoteClient(factory);
  const invalid = new RemoteClient(factory);
  const wrongSecret = new RemoteClient(factory);
  try {
    await host.connect('owner');
    await assert.rejects(other.connect(pairing, 'other'));
    await assert.rejects(invalid.connect(pairing, 'invalid'));
    await wrongSecret.connect({ ...pairing, secret: createPairing(url).secret }, 'owner');
    await assert.rejects(wrongSecret.request('session'));
    assert.equal(devices.length, 0, 'A caller without the pairing key must not appear for approval');
    await client.connect(pairing, 'owner');
    assert.deepEqual(await client.request('session'), { connected: false, pendingApproval: true });
    await assert.rejects(client.request('send'), /Approve/);
    assert.equal(writes, 0);
    assert.equal(devices.length, 1);
    host.approve(devices[0].id);
    assert.deepEqual(await client.request('session'), { connected: true });
    assert.deepEqual(await client.request('send'), { accepted: true });
    assert.equal(writes, 1);
    host.disconnectDevice(devices[0].id);
    await new Promise(resolve => setTimeout(resolve, 40));
    await assert.rejects(client.request('send'));
    assert.equal(writes, 1);
  } finally { client.close(); other.close(); invalid.close(); wrongSecret.close(); host.close(); await relay.close(); }
});

test('mobile disconnect preserves desktop approval and allows reconnect after pairing expiresAt', async () => {
  const relay = createMobileRelay({ authorize: async token => {
    if (token === 'owner') return { id: 'owner-id', username: 'owner' };
    throw new Error('invalid');
  } });
  relay.server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => relay.server.once('listening', resolve));
  const url = `ws://127.0.0.1:${(relay.server.address() as AddressInfo).port}/remote/v1/ws`;
  const pairing = createPairing(url);
  let devices: DeviceConnection[] = [];
  const host = new RemoteHost(pairing, async method => (method === 'session' ? { connected: true } : { ok: true }), next => { devices = next; }, factory);
  const firstClient = new RemoteClient(factory);
  const secondClient = new RemoteClient(factory);
  const unapprovedExpiredClient = new RemoteClient(factory);
  try {
    await host.connect('owner');
    await firstClient.connect(pairing, 'owner', 'phone-1');
    assert.deepEqual(await firstClient.request('session'), { connected: false, pendingApproval: true });
    assert.equal(devices.length, 1);
    host.approve(devices[0].id);
    assert.deepEqual(await firstClient.request('session'), { connected: true });
    assert.equal(devices[0].online, true);

    firstClient.close();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(devices.length, 1, 'Approved device must stay listed on desktop after mobile closes');
    assert.equal(devices[0].approved, true);
    assert.equal(devices[0].online, false);

    // Expire the QR pairing window; previously approved device must still reconnect.
    pairing.expiresAt = Date.now() - 1000;
    await secondClient.connect(pairing, 'owner', 'phone-1');
    assert.deepEqual(await secondClient.request('session'), { connected: true });
    assert.equal(devices.length, 1);
    assert.equal(devices[0].approved, true);
    assert.equal(devices[0].online, true);

    // Unapproved devices must still be rejected after expiresAt.
    await assert.rejects(async () => {
      await unapprovedExpiredClient.connect(pairing, 'owner', 'phone-2');
      await unapprovedExpiredClient.request('session');
    });

    // Explicit desktop revoke removes the device and blocks further reconnects.
    host.disconnectDevice(devices[0].id);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(devices.length, 0);
  } finally { firstClient.close(); secondClient.close(); unapprovedExpiredClient.close(); host.close(); await relay.close(); }
});

async function listenRelay(options: Parameters<typeof createMobileRelay>[0]) {
  const relay = createMobileRelay(options);
  relay.server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => relay.server.once('listening', resolve));
  const url = `ws://127.0.0.1:${(relay.server.address() as AddressInfo).port}/remote/v1/ws`;
  return { relay, url };
}

async function openWs(url: string, options?: ConstructorParameters<typeof WebSocket>[2]): Promise<WebSocket> {
  const ws = new WebSocket(url, options);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return ws;
}

function nextJson(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      cleanup();
      resolve(JSON.parse(raw.toString()) as Record<string, unknown>);
    };
    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`Socket closed (${code})`));
    };
    const cleanup = () => {
      ws.off('message', onMessage);
      ws.off('close', onClose);
    };
    ws.on('message', onMessage);
    ws.on('close', onClose);
  });
}

function waitForClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise(resolve => {
    if (ws.readyState === WebSocket.CLOSED) return resolve({ code: 1006, reason: '' });
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

test('same-identity host replacement closes old host with 4009 and allows immediate reconnect', async () => {
  const { relay, url } = await listenRelay({
    authorize: async token => {
      if (token === 'owner') return { id: 'owner-id', username: 'owner' };
      throw new Error('invalid');
    },
  });
  const hostId = '11111111-1111-4111-8111-111111111111';
  const sockets: WebSocket[] = [];
  try {
    const oldHost = await openWs(url);
    sockets.push(oldHost);
    const oldRegPromise = nextJson(oldHost);
    oldHost.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId }));
    assert.deepEqual(await oldRegPromise, { type: 'registered' });

    const oldClosePromise = waitForClose(oldHost);

    const newHost = await openWs(url);
    sockets.push(newHost);
    const newRegPromise = nextJson(newHost);
    newHost.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId }));
    assert.deepEqual(await newRegPromise, { type: 'registered' });

    const closed = await oldClosePromise;
    assert.equal(closed.code, 4009);
    assert.equal(closed.reason, 'Host replaced');
    assert.equal(newHost.readyState, WebSocket.OPEN);
  } finally {
    for (const s of sockets) s.terminate();
    await relay.close();
  }
});

test('old host close event does not disconnect a device connected to the new host', async () => {
  const { relay, url } = await listenRelay({
    authorize: async token => {
      if (token === 'owner') return { id: 'owner-id', username: 'owner' };
      throw new Error('invalid');
    },
  });
  const hostId = '22222222-2222-4222-8222-222222222222';
  const sockets: WebSocket[] = [];
  try {
    const oldHost = await openWs(url);
    sockets.push(oldHost);
    const oldReg = nextJson(oldHost);
    oldHost.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId }));
    assert.deepEqual(await oldReg, { type: 'registered' });

    const oldClosePromise = waitForClose(oldHost);

    const newHost = await openWs(url);
    sockets.push(newHost);
    const newReg = nextJson(newHost);
    newHost.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId }));
    assert.deepEqual(await newReg, { type: 'registered' });

    // Connect device immediately to the new host, potentially racing with oldHost's close event.
    const device = await openWs(url);
    sockets.push(device);
    const deviceReady = nextJson(device);
    const hostDeviceNotif = nextJson(newHost);
    device.send(JSON.stringify({ type: 'auth', role: 'device', token: 'owner', hostId, deviceId: 'dev-1' }));
    const readyMsg = await deviceReady;
    assert.equal(readyMsg.type, 'ready');
    const notifMsg = await hostDeviceNotif;
    assert.equal(notifMsg.type, 'device');
    assert.equal(notifMsg.sessionId, readyMsg.sessionId);

    const oldClosed = await oldClosePromise;
    assert.equal(oldClosed.code, 4009);
    await new Promise(resolve => setTimeout(resolve, 40));

    assert.equal(device.readyState, WebSocket.OPEN);
    assert.equal(newHost.readyState, WebSocket.OPEN);

    // Verify routing between device and newHost still works after oldHost closed.
    const hostPacket = nextJson(newHost);
    device.send(JSON.stringify({ type: 'packet', sessionId: readyMsg.sessionId, sequence: 1, data: 'cipher' }));
    assert.deepEqual(await hostPacket, { type: 'packet', sessionId: readyMsg.sessionId, sequence: 1, data: 'cipher' });
  } finally {
    for (const s of sockets) s.terminate();
    await relay.close();
  }
});

test('different-identity duplicate hostId is still rejected', async () => {
  const { relay, url } = await listenRelay({
    authorize: async token => {
      if (token === 'owner') return { id: 'owner-id', username: 'owner' };
      if (token === 'other') return { id: 'other-id', username: 'other' };
      throw new Error('invalid');
    },
  });
  const hostId = '33333333-3333-4333-8333-333333333333';
  const sockets: WebSocket[] = [];
  try {
    const ownerHost = await openWs(url);
    sockets.push(ownerHost);
    const ownerReg = nextJson(ownerHost);
    ownerHost.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId }));
    assert.deepEqual(await ownerReg, { type: 'registered' });

    const otherHost = await openWs(url);
    sockets.push(otherHost);
    const otherClose = waitForClose(otherHost);
    otherHost.send(JSON.stringify({ type: 'auth', role: 'host', token: 'other', hostId }));
    const closed = await otherClose;
    assert.equal(closed.code, 1008);
    assert.equal(ownerHost.readyState, WebSocket.OPEN);
  } finally {
    for (const s of sockets) s.terminate();
    await relay.close();
  }
});

test('account at 12-connection limit can still replace its own stale host', async () => {
  const { relay, url } = await listenRelay({
    authorize: async token => {
      if (token === 'owner') return { id: 'owner-id', username: 'owner' };
      throw new Error('invalid');
    },
  });
  const sockets: WebSocket[] = [];
  try {
    for (let i = 1; i <= 12; i++) {
      const hostId = `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`;
      const ws = await openWs(url);
      sockets.push(ws);
      const reg = nextJson(ws);
      ws.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId }));
      assert.deepEqual(await reg, { type: 'registered' });
    }

    // 13th distinct hostId must be rejected by the 12-connection cap.
    const extraWs = await openWs(url);
    sockets.push(extraWs);
    const extraClose = waitForClose(extraWs);
    extraWs.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId: '44444444-4444-4444-8444-000000000013' }));
    assert.equal((await extraClose).code, 1008);

    // Replacing an existing hostId on the same account must succeed despite 12 active connections.
    const staleHost = sockets[0];
    const staleClose = waitForClose(staleHost);
    const replacementWs = await openWs(url);
    sockets.push(replacementWs);
    const replacementReg = nextJson(replacementWs);
    replacementWs.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId: '44444444-4444-4444-8444-000000000001' }));
    assert.deepEqual(await replacementReg, { type: 'registered' });
    assert.equal((await staleClose).code, 4009);
  } finally {
    for (const s of sockets) s.terminate();
    await relay.close();
  }
});

test('heartbeat tolerates 1 missed ping and terminates on 2 missed pings', async () => {
  const { relay, url } = await listenRelay({
    authorize: async token => {
      if (token === 'owner') return { id: 'owner-id', username: 'owner' };
      throw new Error('invalid');
    },
    heartbeatIntervalMs: 50,
  });
  const sockets: WebSocket[] = [];
  try {
    // 1. Socket that misses ping #1, responds to ping #2 with pong, then misses 2 pings and terminates.
    const ws = await openWs(url, { autoPong: false });
    sockets.push(ws);
    let pings = 0;
    ws.on('ping', () => {
      pings++;
      // Miss ping #1; respond to ping #2 to verify reset; miss pings #3 and #4.
      if (pings === 2) ws.pong();
    });
    const reg = nextJson(ws);
    ws.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId: '55555555-5555-4555-8555-555555555555' }));
    assert.deepEqual(await reg, { type: 'registered' });

    const closed = await waitForClose(ws);
    assert.equal(closed.code, 1006);
    assert.ok(pings >= 3, `Expected at least 3 pings (tolerating 1 missed ping and resetting on pong), got ${pings}`);

    // 2. Silent socket that never pongs receives 2 pings (tolerates 1st miss) and is terminated on 2nd miss.
    const silent = await openWs(url, { autoPong: false });
    sockets.push(silent);
    let silentPings = 0;
    silent.on('ping', () => { silentPings++; });
    const silentReg = nextJson(silent);
    silent.send(JSON.stringify({ type: 'auth', role: 'host', token: 'owner', hostId: '66666666-6666-4666-8666-666666666666' }));
    assert.deepEqual(await silentReg, { type: 'registered' });

    const silentClosed = await waitForClose(silent);
    assert.equal(silentClosed.code, 1006);
    assert.equal(silentPings, 2);
  } finally {
    for (const s of sockets) s.terminate();
    await relay.close();
  }
});
