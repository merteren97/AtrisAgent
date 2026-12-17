import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export type TunnelState = {
  status: 'starting' | 'ready' | 'reconnecting' | 'error';
  url?: string;
  error?: string;
};

// SHA-256 from https://github.com/cloudflare/cloudflared/releases/tag/2026.12.0.
// Avoid loading executables from the workspace, shell, or a mutable "latest" URL.
const VERSION = '2026.12.0';
const ASSETS: Record<string, [string, string]> = {
  'win32-x64': ['cloudflared-windows-amd64.exe', 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba'],
  'linux-x64': ['cloudflared-linux-amd64', '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef'],
  'linux-arm64': ['cloudflared-linux-arm64', '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373'],
};
const MAX_BYTES = 100 * 1024 * 1024;
const RESTART_BACKOFF = [1_000, 2_000, 5_000, 10_000, 20_000];
const PROBE_BACKOFF = [500, 1_000, 2_000, 5_000, 10_000];
const PROVISION_RETRIES = 2;
const OFFLINE_RETRY_MS = 3_000;
const HEALTH_POLL_MS = 20_000;
const URL_TIMEOUT_MS = 45_000;

class NonRetryableProvisionError extends Error {}

async function verified(file: string, expected: string): Promise<boolean> {
  const info = await lstat(file).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_BYTES) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === expected;
}

async function provisionOnce(asset: string, hash: string, binary: string, signal: AbortSignal): Promise<string> {
  const partial = binary + '.' + randomUUID() + '.part';
  try {
    const res = await fetch('https://github.com/cloudflare/cloudflared/releases/download/' + VERSION + '/' + asset, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    });
    if (!res.ok || !res.body || Number(res.headers.get('content-length')) > MAX_BYTES) {
      await res.body?.cancel();
      const transient = res.status >= 500 || res.status === 429 || res.status === 408;
      if (res.ok || !transient) throw new NonRetryableProvisionError('Download unavailable');
      throw new Error('Download unavailable');
    }
    const reader = res.body.getReader();
    await pipeline(async function* () {
      let bytes = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > MAX_BYTES) throw new NonRetryableProvisionError('Cloudflared download too large');
          yield chunk.value;
        }
      } finally { await reader.cancel().catch(() => {}); }
    }, createWriteStream(partial, { flags: 'wx', mode: 0o700 }), { signal });
    if (!await verified(partial, hash)) throw new NonRetryableProvisionError('Invalid Cloudflared checksum');
    // Another session may have finished and started the same binary on Windows.
    await rename(partial, binary).catch(async error => {
      if (!await verified(binary, hash)) throw error;
    });
    return binary;
  } finally {
    await unlink(partial).catch(() => {});
  }
}

async function provision(asset: string, hash: string, signal: AbortSignal) {
  const dir = join(homedir(), '.atrisagent', 'tools', 'cloudflared', VERSION);
  const binary = join(dir, asset);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  if (await verified(binary, hash)) return binary;
  return provisionOnce(asset, hash, binary, signal);
}

async function launch(origin: string, signal: AbortSignal): Promise<ChildProcess> {
  const asset = ASSETS[process.platform + '-' + process.arch];
  if (!asset) throw new Error('Quick Tunnel requires Windows x64 or Linux x64/arm64. Use Local MCP on this platform.');
  const binary = await provision(...asset, signal);
  // Isolate Quick Tunnel from named tunnel configuration and inherited gateway credentials.
  const cwd = dirname(binary);
  const config = join(cwd, randomUUID() + '.yml');
  await writeFile(config, '{}\n', { flag: 'wx', mode: 0o600 });
  const cleanup = () => { void unlink(config).catch(() => {}); };
  try {
    signal.throwIfAborted();
    const env: NodeJS.ProcessEnv = { HOME: cwd, USERPROFILE: cwd };
    for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = spawn(binary, [
      'tunnel', '--config', config, '--no-autoupdate', '--metrics', '127.0.0.1:0', '--url', origin,
    ], { shell: false, windowsHide: true, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.once('close', cleanup);
    return child;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function offline(): boolean {
  try {
    return !Object.values(networkInterfaces()).some(links => links?.some(link => !link.internal));
  } catch {
    return false;
  }
}

async function health(origin: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(origin + '/health', {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('Health check failed');
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks).toString();
      length += chunk.value.byteLength;
      if (length > 512) throw new Error('Invalid health response');
      chunks.push(Buffer.from(chunk.value));
    }
  } finally { await reader.cancel().catch(() => {}); }
}

/** One isolated origin per chat. A stopped generation cannot publish a late URL. */
export class QuickTunnel {
  private active = false;
  private retries = 0;
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;
  private child?: ChildProcess;

  constructor(
    private readonly origin: string,
    private readonly onState: (state: TunnelState) => void,
    private readonly deps: { launch: typeof launch; health: typeof health; offline?: () => boolean } = { launch, health },
  ) {
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || Number(origin.split(':')[2]) > 65535) {
      throw new Error('Quick Tunnel requires a loopback origin');
    }
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.retries = 0;
    this.onState({ status: 'starting' });
    void this.open();
  }

  stop(): void {
    this.active = false;
    this.closeChild();
  }

  private closeChild() {
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = undefined;
    this.child?.kill('SIGKILL');
    this.child = undefined;
  }

  private fail(error: string) {
    this.stop();
    this.onState({ status: 'error', error });
  }

  private restart(cause: string) {
    this.closeChild();
    const delay = RESTART_BACKOFF[this.retries++];
    if (!delay) {
      return this.fail(`Quick Tunnel could not reconnect (${cause}). Check the network and restart the tunnel.`);
    }
    this.timer = setTimeout(() => void this.open(), delay);
    this.onState({ status: 'reconnecting' });
  }

  private async open() {
    if (!this.active) return;
    if ((this.deps.offline ?? offline)()) {
      this.timer = setTimeout(() => void this.open(), OFFLINE_RETRY_MS);
      this.onState({ status: 'reconnecting' });
      return;
    }
    this.controller = new AbortController();
    const { signal } = this.controller;
    let child: ChildProcess;
    try {
      child = await this.deps.launch(this.origin, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Error && error.message.startsWith('Quick Tunnel requires')) {
        this.fail(error.message);
        return;
      }
      if (error instanceof NonRetryableProvisionError || this.retries >= PROVISION_RETRIES) {
        return this.fail('Could not prepare cloudflared. Check GitHub access and the local tool cache.');
      }
      this.restart('cloudflared provisioning failed');
      return;
    }
    child.once('error', () => {
      if (!signal.aborted) this.fail('Could not run cloudflared. Check permissions and antivirus settings.');
    });
    if (signal.aborted) { child.kill('SIGKILL'); return; }
    this.child = child;
    child.once('exit', (code, sig) => {
      if (signal.aborted) return;
      const cause = code !== null
        ? `cloudflared exited with code ${code}`
        : sig
          ? `cloudflared exited with signal ${String(sig).replace(/[^A-Za-z0-9_-]/g, '')}`
          : 'cloudflared exited unexpectedly';
      this.restart(cause);
    });
    this.timer = setTimeout(() => this.restart('tunnel URL timeout'), URL_TIMEOUT_MS);
    let found = false;
    for (const stream of [child.stdout, child.stderr]) {
      let tail = '';
      stream?.on('data', chunk => {
        if (found || signal.aborted) return;
        const lines = (tail + chunk.toString()).split(/[\r\n]/);
        tail = lines.pop()!.slice(-1024);
        for (const line of lines) {
          const url = line.match(/https:\/\/[a-z0-9-]{1,63}\.trycloudflare\.com(?=\s|$)/)?.[0];
          if (!url) continue;
          found = true;
          clearTimeout(this.timer);
          void this.monitor(url, signal);
          break;
        }
      });
    }
  }

  private async monitor(url: string, signal: AbortSignal) {
    let failures = 0;
    let consecutiveSuccesses = 0;
    let hadReady = false;
    let reportedReconnecting = false;
    while (!signal.aborted) {
      const local = await this.deps.health(this.origin, signal).catch(() => '');
      const remote = local && await this.deps.health(url, signal).catch(() => '');
      if (signal.aborted) return;
      let delay: number;
      if (local && remote === local) {
        // Do not keep generating new URLs if a child repeatedly dies after one check.
        if (++consecutiveSuccesses >= 3) this.retries = 0;
        failures = 0;
        if (!hadReady || reportedReconnecting) {
          hadReady = true;
          reportedReconnecting = false;
          this.onState({ status: 'ready', url });
        }
        delay = HEALTH_POLL_MS;
      } else {
        consecutiveSuccesses = 0;
        const isOffline = Boolean(local && (this.deps.offline ?? offline)());
        if (isOffline) {
          // Keep the child alive through adapter changes so cloudflared can recover its URL.
          if (hadReady && !reportedReconnecting) {
            reportedReconnecting = true;
            this.onState({ status: 'reconnecting', url });
          }
          delay = OFFLINE_RETRY_MS;
        } else {
          if (++failures > PROBE_BACKOFF.length) {
            if (!local) return this.fail('The local MCP service is unavailable. Restart the session.');
            return this.restart(remote ? 'remote health mismatch' : 'remote health check failed');
          }
          if (hadReady && failures >= 2 && !reportedReconnecting) {
            reportedReconnecting = true;
            this.onState({ status: 'reconnecting', url });
          }
          delay = (hadReady && failures > 2 ? RESTART_BACKOFF : PROBE_BACKOFF)[failures - 1];
        }
      }
      if (signal.aborted) return;
      await new Promise<void>(resolve => {
        const done = () => { signal.removeEventListener('abort', done); resolve(); };
        this.timer = setTimeout(done, delay);
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }
}
