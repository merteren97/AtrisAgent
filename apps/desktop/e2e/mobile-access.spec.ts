import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { test, expect, type Page } from '@playwright/test';
import { WebSocket } from 'ws';
import { createMobileRelay } from '../../../services/mobile-relay/src/relay';
import { decodePairing, RemoteClient, type SocketLike } from '../../../packages/remote/src/index';

const RELAY_PORT = 4192;
const RELAY_URL = `ws://127.0.0.1:${RELAY_PORT}/remote/v1/ws`;
const OWNER_TOKEN = 'e2e-owner-token';
const OWNER_USER = {
  id: 'test-owner',
  email: 'owner@example.test',
  username: 'tester',
  name: 'Test Owner',
};

type RelayInstance = ReturnType<typeof createMobileRelay>;

async function startRelay(port = RELAY_PORT): Promise<RelayInstance> {
  const relay = createMobileRelay({
    authorize: async (token) => {
      if (token !== OWNER_TOKEN) throw new Error('Unauthorized');
      return { id: OWNER_USER.id, username: OWNER_USER.username };
    },
  });
  await new Promise<void>((resolve, reject) => {
    relay.server.once('error', reject);
    relay.server.listen(port, '127.0.0.1', () => {
      relay.server.off('error', reject);
      resolve();
    });
  });
  return relay;
}

function createMockGateway() {
  const sseClients = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;

    if (path === '/api/events/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    res.setHeader('Content-Type', 'application/json');

    if (path === '/api/health') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (path === '/api/auth/me') {
      res.end(JSON.stringify({
        user: OWNER_USER,
        membership: { status: 'active', plan: 'Premium' },
        entitlement: { product: 'AtrisAgent', status: 'active', plan: 'Premium' },
        appAccess: { appId: 'agent', allowed: true, mode: 'active', announcement: '', version: 1 },
      }));
      return;
    }
    if (path === '/api/auth/activity') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (path === '/api/workspaces') {
      res.end(JSON.stringify([
        {
          id: 'w1',
          name: 'AtrisAgent',
          path: 'D:/Mert/Mert/Projects/MCorp/AtrisUniverse/AtrisAgent',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ]));
      return;
    }
    if (
      path === '/api/manual/conversations'
      || path === '/api/workspaces/w1/plans'
      || path === '/api/missions'
      || path === '/api/accounts'
      || path === '/api/models'
      || path.startsWith('/api/commands')
    ) {
      res.end(JSON.stringify([]));
      return;
    }
    if (path === '/api/planning-shares') {
      res.end(JSON.stringify({ plans: [] }));
      return;
    }

    res.end(JSON.stringify({}));
  });

  return {
    server,
    async start(): Promise<string> {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      const address = server.address() as AddressInfo;
      return `http://127.0.0.1:${address.port}`;
    },
    async close(): Promise<void> {
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}

async function installTauriAndAuthInit(page: Page, gatewayOrigin: string): Promise<void> {
  await page.addInitScript(({ origin, token }) => {
    const secrets: Record<string, string> = {
      'session:atris-token': token,
    };
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        if (command === 'get_runtime_config') {
          return {
            origin,
            runtimeToken: 'e2e-runtime-token',
            transportProtected: true,
          };
        }
        if (command === 'read_local_secret') {
          const ref = typeof args?.secretRef === 'string' ? args.secretRef : '';
          return secrets[ref] ?? null;
        }
        if (command === 'store_local_secret') {
          const ref = typeof args?.secretRef === 'string' ? args.secretRef : '';
          const value = typeof args?.value === 'string' ? args.value : '';
          if (ref) secrets[ref] = value;
          return null;
        }
        if (command === 'delete_local_secret') {
          const ref = typeof args?.secretRef === 'string' ? args.secretRef : '';
          if (ref) delete secrets[ref];
          return null;
        }
        if (command === 'manual_terminal_snapshot') {
          return { status: 'closed', inputReady: false };
        }
        return null;
      },
      transformCallback: () => 0,
    };
  }, { origin: gatewayOrigin, token: OWNER_TOKEN });
}

async function bootIntoWorkspace(page: Page): Promise<void> {
  await page.goto('/');
  const welcome = page.getByRole('dialog', { name: 'Welcome to AtrisAgent' });
  const workspaceHome = page.getByRole('region', { name: 'Workspace home' });
  await expect(welcome.or(workspaceHome).first()).toBeVisible({ timeout: 20_000 });
  if (await welcome.isVisible()) {
    await welcome.getByRole('button', { name: 'Get Started' }).click();
    await expect(welcome).toBeHidden({ timeout: 10_000 });
  }
  await expect(workspaceHome).toBeVisible({ timeout: 20_000 });
}

async function openMobileSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'AtrisAgent preferences' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Mobile access', { exact: true })).toBeVisible();
}

async function enableMobileAccessAndGetCode(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Enable mobile access' }).click();
  await expect(page.getByRole('status', { name: 'Mobile access status: Online' })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('svg[aria-label="Private mobile pairing QR code"], svg title:has-text("Private mobile pairing QR code")').first()).toBeAttached();
  await page.getByText('Use a pairing code instead').click();
  const codeBox = page.locator('#pairing-code');
  await expect(codeBox).toBeVisible();
  const code = await codeBox.inputValue();
  expect(code).toMatch(/^atrisagent:/);
  return code;
}

test.describe('Desktop Mobile Access & Smoke E2E', () => {
  let gateway: ReturnType<typeof createMockGateway>;
  let gatewayOrigin: string;
  let relay: RelayInstance | null = null;

  test.beforeEach(async ({ page }) => {
    gateway = createMockGateway();
    gatewayOrigin = await gateway.start();
    relay = await startRelay(RELAY_PORT);
    await installTauriAndAuthInit(page, gatewayOrigin);
  });

  test.afterEach(async () => {
    if (relay) {
      await relay.close();
      relay = null;
    }
    await gateway.close();
  });

  test('1. Settings -> Mobile Access QR & Pairing connects online to local relay', async ({ page }) => {
    await bootIntoWorkspace(page);
    await openMobileSettings(page);

    const code = await enableMobileAccessAndGetCode(page);
    const decoded = decodePairing(code, RELAY_URL);
    expect(decoded.relay).toBe(RELAY_URL);
    expect(decoded.hostId).toMatch(/^[0-9a-f-]{36}$/i);
  });

  test('2. Phone pair, desktop approve & persist across relay disconnect/restart', async ({ page }) => {
    await bootIntoWorkspace(page);
    await openMobileSettings(page);
    const code = await enableMobileAccessAndGetCode(page);
    const pairing = decodePairing(code, RELAY_URL);

    const client1 = new RemoteClient(url => new WebSocket(url) as unknown as SocketLike);
    try {
      await client1.connect(pairing, OWNER_TOKEN, 'phone-e2e-1');
      const pending = await client1.request<{ connected: boolean; pendingApproval?: boolean }>('session');
      expect(pending).toEqual({ connected: false, pendingApproval: true });

      await expect(page.getByRole('button', { name: 'Approve phone' })).toBeVisible({ timeout: 10_000 });
      await page.getByRole('button', { name: 'Approve phone' }).click();
      await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 10_000 });
      const desktopAuditDir = path.resolve(process.cwd(), '../../.playwright-mcp/desktop-audit');
      fs.mkdirSync(desktopAuditDir, { recursive: true });
      await page.screenshot({ path: path.join(desktopAuditDir, 'desktop-mobile-access.png') });

      const approvedSession = await client1.request<{
        connected: boolean;
        desktopName: string;
        capabilities: string[];
      }>('session');
      expect(approvedSession.connected).toBe(true);
      expect(approvedSession.desktopName).toBe('AtrisAgent Desktop');
      expect(approvedSession.capabilities).toEqual(expect.arrayContaining([
        'chatSnapshot',
        'steer',
        'swarm',
        'changes',
        'missionGraph',
        'planningBoard',
        'planChat',
        'planHandoff',
      ]));

      // Forcibly drop and restart the relay.
      await relay!.close();
      relay = null;
      await expect(page.getByRole('status', { name: 'Mobile access status: Reconnecting' })).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText('tester · Phone')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Revoke' })).toBeVisible();

      relay = await startRelay(RELAY_PORT);
      await expect(page.getByRole('status', { name: 'Mobile access status: Online' })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('tester · Phone')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Revoke' })).toBeVisible();
    } finally {
      client1.close();
    }

    // Reconnect a fresh RemoteClient with the same deviceId without re-pairing.
    const client2 = new RemoteClient(url => new WebSocket(url) as unknown as SocketLike);
    try {
      await client2.connect(pairing, OWNER_TOKEN, 'phone-e2e-1');
      const resumedSession = await client2.request<{
        connected: boolean;
        desktopName: string;
        capabilities: string[];
      }>('session');
      expect(resumedSession.connected).toBe(true);
      expect(resumedSession.capabilities).toEqual(expect.arrayContaining(['planningBoard', 'planChat', 'planHandoff']));
    } finally {
      client2.close();
    }
  });

  test('3. Desktop Revoke removes phone from UI, persisted storage, and disconnects relay session', async ({ page }) => {
    await bootIntoWorkspace(page);
    await openMobileSettings(page);
    const code = await enableMobileAccessAndGetCode(page);
    const pairing = decodePairing(code, RELAY_URL);

    let closed = false;
    const client = new RemoteClient(
      url => new WebSocket(url) as unknown as SocketLike,
      () => { closed = true; },
    );
    try {
      await client.connect(pairing, OWNER_TOKEN, 'phone-e2e-revoke');
      await client.request('session');
      await page.getByRole('button', { name: 'Approve phone' }).click();
      await expect(page.getByRole('button', { name: 'Revoke' })).toBeVisible({ timeout: 10_000 });

      await page.getByRole('button', { name: 'Revoke' }).click();

      await expect(page.getByText('Paired phones')).toHaveCount(0);
      await expect.poll(() => closed || !client.isSocketOpen(), { timeout: 10_000 }).toBe(true);

      const persistedRaw = await page.evaluate(async () => {
        const legacy = localStorage.getItem('atris.desktop.mobile-host.v1');
        if (legacy !== null) throw new Error('Legacy plaintext mobile-host secret must not be in localStorage');
        const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (cmd: string, args: Record<string, unknown>) => Promise<string | null> } }).__TAURI_INTERNALS__;
        return internals ? internals.invoke('read_local_secret', { secretRef: 'session:mobile-host-v1' }) : null;
      });
      expect(persistedRaw).toBeTruthy();
      const persisted = JSON.parse(persistedRaw!);
      expect(persisted.approvedDevices).toEqual([]);
    } finally {
      client.close();
    }
  });

  test('4. Desktop Workspace / Manual / Planning navigation smoke has zero errors and zero horizontal overflow', async ({ page }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await bootIntoWorkspace(page);

    const checkNoHorizontalOverflow = async () => {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    };

    await checkNoHorizontalOverflow();

    // Navigate to Manual workspace.
    await page.getByRole('button', { name: /Start manual conversation/ }).click();
    await checkNoHorizontalOverflow();

    // Navigate back Home, then to Planning workspace.
    await page.getByRole('button', { name: 'Home' }).click();
    await expect(page.getByRole('region', { name: 'Workspace home' })).toBeVisible();
    await page.getByRole('button', { name: /Open planning workspace/ }).click();
    await expect(page.getByRole('region', { name: 'Planning workspace' })).toBeVisible({ timeout: 15_000 });
    await checkNoHorizontalOverflow();

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
