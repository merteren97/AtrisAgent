import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { QuickTunnel, type TunnelState } from './quick-tunnel';

const origin = 'http://127.0.0.1:51465';
const url = 'https://blue-river.trycloudflare.com';

function fixture(offline = () => false) {
  const states: TunnelState[] = [];
  const children: ChildProcess[] = [];
  const probes: string[] = [];
  let remote = 'session-secret-free-nonce';
  let killed = 0;
  const tunnel = new QuickTunnel(origin, state => states.push(state), {
    offline,
    async launch() {
      const child = new ChildProcess();
      Object.assign(child, { stderr: new PassThrough(), stdout: new PassThrough(), kill() { killed++; } });
      children.push(child);
      return child;
    },
    async health(address) {
      probes.push(address);
      return address === origin ? 'session-secret-free-nonce' : remote;
    },
  });
  return {
    tunnel, states, children, probes,
    latest: () => states.at(-1),
    killCount: () => killed,
    setRemote(value: string) { remote = value; },
    announce(endpoint = url) {
      children.at(-1)!.stderr!.emit('data', '2026 INF | ' + endpoint + '   |\n');
    },
  };
}

test('requires a dedicated loopback port and rejects path, credential, and LAN origins', () => {
  for (const value of ['http://example.org:14', origin + '/api', 'http://127.0.0.1:3001@evil', 'http://127.0.0.1:99999']) {
    assert.throws(() => new QuickTunnel(value, () => {}));
  }
});

test('accepts only the complete Quick Tunnel origin, verifies the session, and ignores stale output', async t => {
  const f = fixture();
  t.after(() => f.tunnel.stop());
  f.tunnel.start();
  f.tunnel.start();
  await flush();
  assert.equal(f.children.length, 1);
  f.announce(url + '.evil.com');
  f.announce(url + '/foo');
  assert.deepEqual(f.probes, []);
  f.children[0].stderr!.emit('data', 'INFO | https://blue-river.try');
  f.children[0].stderr!.emit('data', 'cloudflare.com |\n');
  await flush();
  assert.deepEqual(f.probes, [origin, url]);
  assert.deepEqual(f.latest(), { status: 'ready', url });
  f.tunnel.stop();
  f.children[0].emit('exit', 1);
  assert.equal(f.killCount(), 1);
  assert.equal(f.states.length, 2);
});

test('keeps the URL during a temporary failure and recovers without spawning', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  t.after(() => f.tunnel.stop());
  f.tunnel.start();
  await flush();
  f.announce();
  await flush();
  f.setRemote('different');
  // First transient probe failure preserves ready state and re-probes quickly.
  t.mock.timers.tick(20_000);
  await flush();
  assert.deepEqual(f.latest(), { status: 'ready', url });
  // Second consecutive failure moves to reconnecting while preserving the URL.
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(f.latest(), { status: 'reconnecting', url });
  f.setRemote('session-secret-free-nonce');
  t.mock.timers.tick(1_000);
  await flush();
  assert.deepEqual(f.latest(), { status: 'ready', url });
  assert.equal(f.children.length, 1);
});

test('a crashed child gets a fresh URL and a mismatched health response can never set ready', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  t.after(() => f.tunnel.stop());
  f.tunnel.start();
  await flush();
  f.setRemote('wrong session');
  f.announce();
  await flush();
  assert.equal(f.latest()?.status, 'starting');
  f.children[0].emit('exit', 1);
  assert.deepEqual(f.latest(), { status: 'reconnecting' });
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(f.children.length, 2);
  f.setRemote('session-secret-free-nonce');
  const next = 'https://next.trycloudflare.com';
  f.announce(next);
  await flush();
  assert.deepEqual(f.latest(), { status: 'ready', url: next });
});

test('startup retries stop after the bounded backoff and can be explicitly retried', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  t.after(() => f.tunnel.stop());
  f.tunnel.start();
  await flush();
  for (const delay of [1, 2, 5, 10, 20]) {
    f.children.at(-1)!.emit('exit', 1);
    t.mock.timers.tick(delay * 1000);
    await flush();
  }
  f.children.at(-1)!.emit('exit', 42);
  t.mock.timers.tick(300_000);
  await flush();
  assert.equal(f.latest()?.status, 'error');
  assert.match(f.latest()?.error ?? '', /cloudflared exited with code 42/);
  assert.equal(f.children.length, 6);
  f.tunnel.start();
  await flush();
  f.announce();
  await flush();
  assert.equal(f.latest()?.status, 'ready');
});

test('stop during launch kills the late process without publishing its URL', async () => {
  const f = fixture();
  f.tunnel.start();
  f.tunnel.stop();
  await flush();
  f.announce();
  assert.equal(f.killCount(), 1);
  assert.deepEqual(f.states, [{ status: 'starting' }]);
});

test('offline sessions wait for connectivity and preserve a live URL through extended outages', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let offline = true;
  const f = fixture(() => offline);
  t.after(() => f.tunnel.stop());
  f.tunnel.start();
  assert.equal(f.children.length, 0);
  assert.equal(f.latest()?.status, 'reconnecting');
  offline = false;
  t.mock.timers.tick(3_000);
  await flush();
  f.announce();
  await flush();
  assert.equal(f.latest()?.status, 'ready');
  f.setRemote('');
  offline = true;
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(3_000);
    await flush();
  }
  assert.deepEqual(f.latest(), { status: 'reconnecting', url });
  assert.equal(f.killCount(), 0);
  f.setRemote('session-secret-free-nonce');
  offline = false;
  t.mock.timers.tick(3_000);
  await flush();
  assert.deepEqual(f.latest(), { status: 'ready', url });
  assert.equal(f.children.length, 1);
});

test('timeout without a URL kills the child and stop cancels the scheduled recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.tunnel.start();
  await flush();
  t.mock.timers.tick(45_000);
  assert.equal(f.killCount(), 1);
  assert.equal(f.latest()?.status, 'reconnecting');
  f.tunnel.stop();
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(f.children.length, 1);
});

test('early startup probes recover quickly when the tunnel URL propagates after 500ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  t.after(() => f.tunnel.stop());
  f.setRemote('');
  f.tunnel.start();
  await flush();
  f.announce();
  await flush();
  assert.equal(f.latest()?.status, 'starting');
  f.setRemote('session-secret-free-nonce');
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(f.latest(), { status: 'ready', url });
});

test('terminal errors classify redacted causes for URL timeout and remote health', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const timeoutFixture = fixture();
  t.after(() => timeoutFixture.tunnel.stop());
  timeoutFixture.tunnel.start();
  await flush();
  for (const delay of [1, 2, 5, 10, 20]) {
    timeoutFixture.children.at(-1)!.emit('exit', 1);
    t.mock.timers.tick(delay * 1000);
    await flush();
  }
  t.mock.timers.tick(45_000);
  await flush();
  assert.equal(timeoutFixture.latest()?.status, 'error');
  assert.match(timeoutFixture.latest()?.error ?? '', /tunnel URL timeout/);

  const healthFixture = fixture();
  t.after(() => healthFixture.tunnel.stop());
  healthFixture.setRemote('secret-token-should-not-leak');
  healthFixture.tunnel.start();
  await flush();
  for (const delay of [1, 2, 5, 10, 20]) {
    healthFixture.children.at(-1)!.emit('exit', 1);
    t.mock.timers.tick(delay * 1000);
    await flush();
  }
  healthFixture.announce();
  await flush();
  for (const delay of [500, 1_000, 2_000, 5_000, 10_000]) {
    t.mock.timers.tick(delay);
    await flush();
  }
  assert.equal(healthFixture.latest()?.status, 'error');
  assert.match(healthFixture.latest()?.error ?? '', /remote health mismatch/);
  assert.doesNotMatch(healthFixture.latest()?.error ?? '', /secret-token-should-not-leak/);
});

test('transient provisioning failures retry with bounded backoff while permanent platform errors fail immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const states: TunnelState[] = [];
  let attempts = 0;
  const tunnel = new QuickTunnel(origin, state => states.push(state), {
    offline: () => false,
    async launch() {
      attempts++;
      if (attempts < 3) throw new Error('Download unavailable');
      const child = new ChildProcess();
      Object.assign(child, { stderr: new PassThrough(), stdout: new PassThrough(), kill() {} });
      setImmediate(() => child.stderr!.emit('data', '2026 INF | ' + url + ' |\n'));
      return child;
    },
    async health() { return 'nonce'; },
  });
  t.after(() => tunnel.stop());
  tunnel.start();
  await flush();
  assert.equal(states.at(-1)?.status, 'reconnecting');
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(states.at(-1)?.status, 'reconnecting');
  t.mock.timers.tick(2_000);
  await flush();
  await flush();
  assert.equal(attempts, 3);
  assert.deepEqual(states.at(-1), { status: 'ready', url });

  const permanentStates: TunnelState[] = [];
  let permanentAttempts = 0;
  const permanent = new QuickTunnel(origin, state => permanentStates.push(state), {
    offline: () => false,
    async launch() {
      permanentAttempts++;
      throw new Error('Quick Tunnel requires Windows x64 or Linux x64/arm64. Use Local MCP on this platform.');
    },
    async health() { return 'nonce'; },
  });
  permanent.start();
  await flush();
  assert.equal(permanentAttempts, 1);
  assert.equal(permanentStates.at(-1)?.status, 'error');
  assert.match(permanentStates.at(-1)?.error ?? '', /^Quick Tunnel requires/);
});
